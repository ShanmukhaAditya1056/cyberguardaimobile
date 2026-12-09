package com.cyberguard.ai

import android.content.Context
import androidx.work.Worker
import androidx.work.WorkerParameters
import com.google.android.gms.tasks.Tasks
import com.google.firebase.auth.FirebaseAuth
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.TimeUnit

/// Sends queued threats to POST /api/mobile/threats, then pulls the user's
/// web-console decisions from GET /api/mobile/sync.
///
/// Runs under WorkManager with a network constraint and exponential backoff,
/// so a message flagged offline or while the app is closed still arrives.
class ThreatUploadWorker(context: Context, params: WorkerParameters) :
    Worker(context, params) {

    override fun doWork(): Result {
        val c = applicationContext
        if (!ThreatSync.isEnabled(c)) return Result.success()
        val base = ThreatSync.apiUrl(c).ifEmpty { return Result.success() }

        val user = try {
            FirebaseAuth.getInstance().currentUser
        } catch (_: Throwable) {
            null
        } ?: return Result.success() // signed out: keep the queue for later

        val token = try {
            Tasks.await(user.getIdToken(false), 30, TimeUnit.SECONDS).token
        } catch (_: Exception) {
            null
        } ?: return Result.retry()

        // Threats flagged under another account never go to this one.
        val queue = ThreatSync.readQueue(c)
        val foreign = queue.filter { it.uid != user.uid }.map { it.clientId }.toSet()
        if (foreign.isNotEmpty()) ThreatSync.removeFromQueue(c, foreign)
        val mine = queue.filter { it.uid == user.uid }

        try {
            for (batch in mine.chunked(50)) {
                val body = JSONObject()
                    .put("deviceId", ThreatSync.deviceId(c))
                    .put("threats", JSONArray(batch.map { it.toUploadJson() }))
                val status = request("POST", "$base/api/mobile/threats", token, body.toString()).first
                when {
                    status in 200..299 -> ThreatSync.removeFromQueue(c, batch.map { it.clientId }.toSet())
                    // Refused on content or account: resending will not change
                    // the answer, and holding it would block everything behind.
                    status == 400 || status == 409 || status == 413 || status == 422 ->
                        ThreatSync.removeFromQueue(c, batch.map { it.clientId }.toSet())
                    else -> return Result.retry()
                }
            }

            val (status, text) = request("GET", "$base/api/mobile/sync", token, null)
            if (status in 200..299 && text != null) {
                val json = JSONObject(text)
                ThreatSync.saveDecisions(
                    c,
                    json.optJSONArray("blockedSenders").toStringSet(),
                    json.optJSONArray("falsePositiveDomains").toStringSet(),
                )
            }
        } catch (_: IOException) {
            return Result.retry()
        } catch (_: org.json.JSONException) {
            // A malformed reply is the server's problem; the uploads stand.
        }
        return Result.success()
    }

    private fun request(method: String, url: String, token: String, body: String?): Pair<Int, String?> {
        val conn = URL(url).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = method
            conn.connectTimeout = 15_000
            conn.readTimeout = 20_000
            conn.setRequestProperty("Authorization", "Bearer $token")
            conn.setRequestProperty("Accept", "application/json")
            if (body != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", "application/json")
                conn.outputStream.use { it.write(body.toByteArray()) }
            }
            val status = conn.responseCode
            val text = if (status in 200..299) {
                conn.inputStream.bufferedReader().use { it.readText() }
            } else null
            return status to text
        } finally {
            conn.disconnect()
        }
    }

    private fun JSONArray?.toStringSet(): Set<String> =
        if (this == null) emptySet() else (0 until length()).map { getString(it) }.toSet()
}
