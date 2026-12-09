package com.cyberguard.ai

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ThreatSyncTest {
    private val salt = ByteArray(32) { it.toByte() }
    private val keyPattern = Regex("""^[A-Za-z0-9:_.+-]{1,64}$""")

    @Test
    fun phoneNumberKeepsOnlyLastTwoDigits() {
        val m = SenderMask.mask("+91 98765 43210", salt)
        assertEquals("number", m.kind)
        assertEquals("••••••••10", m.masked)
        assertFalse(m.key.contains("9876543210"))
        assertTrue(m.key.startsWith("h:"))
        assertTrue(keyPattern.matches(m.key))
    }

    @Test
    fun sameNumberInAnyFormatIsOneSender() {
        assertEquals(
            SenderMask.mask("+919876543210", salt).key,
            SenderMask.mask("09876543210", salt).key,
        )
    }

    @Test
    fun numberKeyDependsOnTheDeviceSecret() {
        assertNotEquals(
            SenderMask.mask("9876543210", salt).key,
            SenderMask.mask("9876543210", ByteArray(32)).key,
        )
    }

    @Test
    fun businessSenderStaysReadableAcrossOperatorPrefixes() {
        val a = SenderMask.mask("VM-HDFCBK", salt)
        val b = SenderMask.mask("AD-HDFCBK-S", salt)
        assertEquals("shortcode", a.kind)
        assertEquals("VM-HDFCBK", a.masked)
        assertEquals("s:HDFCBK", a.key)
        assertEquals(a.key, b.key)
        assertEquals("s:56767", SenderMask.mask("56767", salt).key)
    }

    @Test
    fun uploadCarriesExactlyTheServerSchemaFields() {
        val t = QueuedThreat(
            clientId = QueuedThreat.clientIdFor("s:HDFCBK", "http://kyc-update.xyz", 1_700_000_000_000),
            uid = "firebase-uid",
            url = "http://kyc-update.xyz",
            sender = SenderMask.mask("VM-HDFCBK", salt),
            deviceScore = 65,
            deviceReasons = listOf("Suspicious TLD .xyz"),
            detectedAtMillis = 1_700_000_000_000,
        )
        val json = t.toUploadJson()
        assertEquals(
            setOf("clientId", "url", "sender", "deviceScore", "deviceReasons", "detectedAt"),
            json.keySet(),
        )
        assertEquals(setOf("masked", "kind", "key"), json.getJSONObject("sender").keySet())
        assertEquals("2023-11-14T22:13:20.000Z", json.getString("detectedAt"))
        assertTrue(Regex("""^[A-Za-z0-9_-]{8,64}$""").matches(json.getString("clientId")))

        // The uid travels in the local queue only, never to the server.
        val back = QueuedThreat.fromQueueJson(t.toQueueJson())
        assertEquals(t, back)
    }

    @Test
    fun clientIdIsStableForTheSameMessage() {
        assertEquals(
            QueuedThreat.clientIdFor("k", "u", 1),
            QueuedThreat.clientIdFor("k", "u", 1),
        )
        assertNotEquals(
            QueuedThreat.clientIdFor("k", "u", 1),
            QueuedThreat.clientIdFor("k", "u", 2),
        )
    }

    @Test
    fun hostMatchesServerDomainForm() {
        assertEquals("evil.xyz", hostOf("HTTPS://www.Evil.xyz:8080/login?x=1"))
        assertEquals("evil.xyz", hostOf("evil.xyz/path"))
        assertEquals("evil.xyz", hostOf("http://bank.com@evil.xyz/"))
    }

    @Test
    fun detectorReportsScoreAndReasons() {
        val v = NativePhishingDetector.check("Update now http://sbi-kyc-update.xyz/verify")!!
        assertTrue(v.isPhishing)
        assertTrue(v.score in 35..100)
        assertTrue(v.reasons.isNotEmpty())
    }
}
