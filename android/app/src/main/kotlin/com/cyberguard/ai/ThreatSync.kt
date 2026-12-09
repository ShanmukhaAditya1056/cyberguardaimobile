package com.cyberguard.ai

import android.content.Context
import android.util.Base64
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import com.google.firebase.auth.FirebaseAuth
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.concurrent.TimeUnit
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/// A sender as it may leave the phone.
data class MaskedSender(val masked: String, val kind: String, val key: String)

/// Turns an SMS originating address into something safe to upload.
///
/// Alphanumeric sender IDs ("VM-HDFCBK") and short codes belong to businesses
/// and are kept readable: they are what the user needs to recognise in the web
/// console. A phone number belongs to a person, so only its last two digits
/// leave the phone, and its key is an HMAC under a secret that never does.
/// The key still lets the server match "every message from this sender" for
/// blocking, without being able to recover the number.
object SenderMask {
    private const val MAX_SHORTCODE_DIGITS = 6

    fun mask(address: String, salt: ByteArray): MaskedSender {
        val trimmed = address.trim()
        val digits = trimmed.filter { it.isDigit() }
        val hasLetters = trimmed.any { it.isLetter() }

        if (hasLetters || digits.length in 1..MAX_SHORTCODE_DIGITS) {
            // Indian DLT headers arrive as "<operator>-<ID>[-<category>]"; the
            // operator prefix varies by route, so it is not part of identity.
            val id = trimmed.uppercase(Locale.ROOT)
                .replace(Regex("""^[A-Z]{2}-"""), "")
                .replace(Regex("""-[SPTG]$"""), "")
                .filter { it.isLetterOrDigit() && it.code < 128 }
                .take(40)
                .ifEmpty { "UNKNOWN" }
            return MaskedSender(trimmed.take(40).ifEmpty { id }, "shortcode", "s:$id")
        }

        // Last 10 digits, so "+91 98xxx" and "098xxx" are one sender.
        val normalized = digits.takeLast(10).ifEmpty { "0" }
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(salt, "HmacSHA256"))
        val hex = mac.doFinal(normalized.toByteArray()).joinToString("") { "%02x".format(it) }
        return MaskedSender("••••••••" + normalized.takeLast(2), "number", "h:" + hex.take(32))
    }
}

/// One flagged message waiting to upload. There is deliberately no field for
/// the message text: what is not stored here cannot be sent.
data class QueuedThreat(
    val clientId: String,
    val uid: String,
    val url: String,
    val sender: MaskedSender,
    val deviceScore: Int,
    val deviceReasons: List<String>,
    val detectedAtMillis: Long,
) {
    /// The upload shape the server's strict schema accepts, field for field.
    fun toUploadJson(): JSONObject = JSONObject()
        .put("clientId", clientId)
        .put("url", url.take(2048))
        .put(
            "sender", JSONObject()
                .put("masked", sender.masked)
                .put("kind", sender.kind)
                .put("key", sender.key)
        )
        .put("deviceScore", deviceScore.coerceIn(0, 100))
        .put("deviceReasons", JSONArray(deviceReasons.take(10).map { it.take(200) }))
        .put("detectedAt", isoUtc(detectedAtMillis))

    fun toQueueJson(): JSONObject = toUploadJson()
        .put("uid", uid)
        .put("detectedAtMillis", detectedAtMillis)

    companion object {
        fun fromQueueJson(o: JSONObject): QueuedThreat {
            val s = o.getJSONObject("sender")
            val reasons = o.optJSONArray("deviceReasons") ?: JSONArray()
            return QueuedThreat(
                clientId = o.getString("clientId"),
                uid = o.getString("uid"),
                url = o.getString("url"),
                sender = MaskedSender(s.getString("masked"), s.getString("kind"), s.getString("key")),
                deviceScore = o.getInt("deviceScore"),
                deviceReasons = (0 until reasons.length()).map { reasons.getString(it) },
                detectedAtMillis = o.getLong("detectedAtMillis"),
            )
        }

        fun isoUtc(millis: Long): String =
            SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT)
                .apply { timeZone = TimeZone.getTimeZone("UTC") }
                .format(Date(millis))

        /// Same message delivered twice gives the same id, so the server's
        /// (user, deviceId, clientId) index absorbs the duplicate.
        fun clientIdFor(senderKey: String, url: String, detectedAtMillis: Long): String {
            val d = MessageDigest.getInstance("SHA-256")
                .digest("$senderKey|$url|$detectedAtMillis".toByteArray())
            return d.joinToString("") { "%02x".format(it) }.take(32)
        }
    }
}

/// Host the way the server's getDomain reports it: lowercase, no "www.".
fun hostOf(url: String): String = url.lowercase(Locale.ROOT)
    .replace(Regex("""^https?://"""), "")
    .substringBefore('/').substringBefore('?').substringBefore('#')
    .substringAfterLast('@').substringBefore(':')
    .removePrefix("www.")

/// Opt-in upload of flagged SMS to the user's web console, and the decisions
/// the user made there coming back.
///
/// Everything lives in native prefs, not Hive, because the SMS receiver may
/// be running in a process with no Flutter engine at all.
object ThreatSync {
    private const val PREFS = "cyberguard_sync_prefs"
    private const val KEY_ENABLED = "enabled"
    private const val KEY_API_URL = "api_url"
    private const val KEY_DEVICE_ID = "device_id"
    private const val KEY_SALT = "sender_salt"
    private const val KEY_QUEUE = "queue"
    private const val KEY_BLOCKED = "blocked_senders"
    private const val KEY_FP_DOMAINS = "false_positive_domains"
    private const val MAX_QUEUE = 200
    private const val WORK_NAME = "cyberguard-threat-sync"

    private val lock = Any()

    private fun prefs(c: Context) = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun isEnabled(c: Context) = prefs(c).getBoolean(KEY_ENABLED, false)

    fun setEnabled(c: Context, enabled: Boolean) {
        prefs(c).edit().putBoolean(KEY_ENABLED, enabled).apply()
        if (enabled) schedule(c) else synchronized(lock) {
            // Turning sync off also forgets what was waiting to go.
            prefs(c).edit().remove(KEY_QUEUE).apply()
        }
    }

    fun apiUrl(c: Context): String = prefs(c).getString(KEY_API_URL, "") ?: ""

    /// Mirrored from the Dart build's --dart-define on every app start.
    fun setApiUrl(c: Context, url: String) {
        prefs(c).edit().putString(KEY_API_URL, url.trim().trimEnd('/')).apply()
    }

    fun deviceId(c: Context): String = synchronized(lock) {
        prefs(c).getString(KEY_DEVICE_ID, null) ?: randomToken(16).also {
            prefs(c).edit().putString(KEY_DEVICE_ID, it).apply()
        }
    }

    fun senderSalt(c: Context): ByteArray = synchronized(lock) {
        val stored = prefs(c).getString(KEY_SALT, null)
        if (stored != null) return Base64.decode(stored, Base64.NO_WRAP)
        val salt = ByteArray(32).also { SecureRandom().nextBytes(it) }
        prefs(c).edit().putString(KEY_SALT, Base64.encodeToString(salt, Base64.NO_WRAP)).apply()
        salt
    }

    fun isBlocked(c: Context, senderKey: String) =
        prefs(c).getStringSet(KEY_BLOCKED, emptySet())!!.contains(senderKey)

    fun isFalsePositive(c: Context, host: String) =
        prefs(c).getStringSet(KEY_FP_DOMAINS, emptySet())!!.contains(host)

    fun saveDecisions(c: Context, blocked: Set<String>, fpDomains: Set<String>) {
        prefs(c).edit()
            .putStringSet(KEY_BLOCKED, blocked)
            .putStringSet(KEY_FP_DOMAINS, fpDomains)
            .apply()
    }

    /// Signed-in Firebase user id, or null when Firebase is not configured in
    /// this build or nobody is signed in.
    fun currentUid(): String? = try {
        FirebaseAuth.getInstance().currentUser?.uid
    } catch (_: Throwable) {
        null
    }

    /// Queue one flagged message and ask WorkManager to send it.
    fun enqueue(c: Context, verdict: PhishingVerdict, sender: MaskedSender, detectedAtMillis: Long) {
        if (!isEnabled(c) || apiUrl(c).isEmpty()) return
        val uid = currentUid() ?: return
        val item = QueuedThreat(
            clientId = QueuedThreat.clientIdFor(sender.key, verdict.url, detectedAtMillis),
            uid = uid,
            url = verdict.url,
            sender = sender,
            deviceScore = verdict.score,
            deviceReasons = verdict.reasons,
            detectedAtMillis = detectedAtMillis,
        )
        synchronized(lock) {
            val queue = readQueue(c).filter { it.clientId != item.clientId } + item
            writeQueue(c, queue.takeLast(MAX_QUEUE))
        }
        schedule(c)
    }

    fun schedule(c: Context) {
        if (!isEnabled(c) || apiUrl(c).isEmpty()) return
        val request = OneTimeWorkRequestBuilder<ThreatUploadWorker>()
            .setConstraints(
                Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()
            )
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        // Append so a threat queued while an upload is mid-flight gets its own
        // run rather than being dropped as a duplicate request.
        WorkManager.getInstance(c)
            .enqueueUniqueWork(WORK_NAME, ExistingWorkPolicy.APPEND_OR_REPLACE, request)
    }

    fun readQueue(c: Context): List<QueuedThreat> = synchronized(lock) {
        val raw = prefs(c).getString(KEY_QUEUE, null) ?: return emptyList()
        try {
            val arr = JSONArray(raw)
            (0 until arr.length()).mapNotNull {
                try { QueuedThreat.fromQueueJson(arr.getJSONObject(it)) } catch (_: Exception) { null }
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    /// Drop the given ids from the queue (sent, or refused for good).
    fun removeFromQueue(c: Context, clientIds: Set<String>) = synchronized(lock) {
        writeQueue(c, readQueue(c).filter { it.clientId !in clientIds })
    }

    private fun writeQueue(c: Context, items: List<QueuedThreat>) {
        val arr = JSONArray()
        items.forEach { arr.put(it.toQueueJson()) }
        prefs(c).edit().putString(KEY_QUEUE, arr.toString()).apply()
    }

    private fun randomToken(bytes: Int): String {
        val b = ByteArray(bytes).also { SecureRandom().nextBytes(it) }
        return b.joinToString("") { "%02x".format(it) }
    }
}
