package `in`.kdcc.darpan

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.util.Base64

/** Only manifests signed by our server play on a release TV (SEC1, SEC2). */
class ManifestSignatureTest {
    private fun pair(): KeyPair = KeyPairGenerator.getInstance("EC").run {
        initialize(ECGenParameterSpec("secp256r1"))
        generateKeyPair()
    }

    private fun spki(k: KeyPair) = Base64.getEncoder().encodeToString(k.public.encoded)

    private fun sign(k: KeyPair, body: ByteArray): String = Signature.getInstance("SHA256withECDSA").run {
        initSign(k.private)
        update(body)
        Base64.getEncoder().encodeToString(sign())
    }

    private val server = pair()
    private val body = """{"version":"7","screenId":"scr-1","items":[]}""".toByteArray()

    @Test
    fun aManifestSignedByOurServer_isAccepted() {
        val keys = ManifestSignature.parseKeys(spki(server))
        assertNull(ManifestSignature.check(body, sign(server, body), keys, required = true))
    }

    @Test
    fun theBackupKey_isAcceptedToo() {
        val backup = pair()
        val keys = ManifestSignature.parseKeys("${spki(server)}, ${spki(backup)}")
        assertEquals(2, keys.size)
        assertNull(ManifestSignature.check(body, sign(backup, body), keys, required = true))
    }

    @Test
    fun aChangedManifest_isRefused() {
        val keys = ManifestSignature.parseKeys(spki(server))
        val sig = sign(server, body)
        val changed = """{"version":"7","screenId":"scr-1","items":[{"url":"https://evil.test/x.mp4"}]}""".toByteArray()
        assertNotNull(ManifestSignature.check(changed, sig, keys, required = true))
    }

    @Test
    fun anotherServersKey_isRefused_evenInDebug() {
        val rogue = pair()
        val keys = ManifestSignature.parseKeys(spki(server))
        assertNotNull(ManifestSignature.check(body, sign(rogue, body), keys, required = true))
        assertNotNull(ManifestSignature.check(body, sign(rogue, body), keys, required = false))
    }

    @Test
    fun unsigned_isRefusedInRelease_acceptedInDebug() {
        val keys = ManifestSignature.parseKeys(spki(server))
        assertNotNull(ManifestSignature.check(body, null, keys, required = true))
        assertNull(ManifestSignature.check(body, null, keys, required = false))
        assertNotNull(ManifestSignature.check(body, "not base64!", keys, required = false))
    }

    @Test
    fun noBuiltInKeys_checksNothing() {
        assertNull(ManifestSignature.check(body, null, emptyList(), required = true))
        assertEquals(0, ManifestSignature.parseKeys("").size)
        assertEquals("a broken entry is skipped", 1, ManifestSignature.parseKeys("garbage,${spki(server)}").size)
    }

    @Test
    fun aManifestForAnotherScreen_isRefused() {
        assertNull(ManifestSignature.checkScreen("scr-1", "scr-1", keysSet = true, required = true))
        assertNotNull(ManifestSignature.checkScreen("scr-2", "scr-1", keysSet = true, required = true))
        assertNotNull(ManifestSignature.checkScreen(null, "scr-1", keysSet = true, required = true))
        assertNull(ManifestSignature.checkScreen(null, "scr-1", keysSet = true, required = false))
        assertNull(ManifestSignature.checkScreen("scr-2", "scr-1", keysSet = false, required = true))
    }

    /** Signed by the server's own code (manifest-signing.ts signBody), Gujarati text included. */
    @Test
    fun aSignatureMadeByTheNodeServer_verifiesHere() {
        val key = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAErUpLoX4bduPl1cBiaQUsy+44ynHj6y8A55C1XcJce0YonjwPxK350S5m7J7DXWCZoh+zV0TU3JUIx7Ohi+CFLg=="
        val fromServer = """{"version":"v42","screenId":"scr-node","items":[{"mediaId":"m1","url":"/api/devices/media/m1","sha256":"ab","size":1,"type":"IMAGE","durationSec":10,"name":"ગુજરાતી"}]}"""
        val sig = "MEUCIQDAn+B+LLWuYPDkutVzWbBoJ1Zn2TWo9GBltJszfRditQIgaIxrzIwLA/2Hf3rQRo5AFUqUMJRoOPrss4TuSKcJJ5U="
        val keys = ManifestSignature.parseKeys(key)
        assertNull(ManifestSignature.check(fromServer.toByteArray(Charsets.UTF_8), sig, keys, required = true))
        assertNotNull(ManifestSignature.check(fromServer.replace("v42", "v43").toByteArray(), sig, keys, required = true))
    }

    @Test
    fun base64_matchesTheJavaDecoder() {
        for (n in 1..70) {
            val bytes = ByteArray(n) { (it * 37 + n).toByte() }
            val enc = Base64.getEncoder().encodeToString(bytes)
            assertArrayEquals(bytes, ManifestSignature.base64(enc))
            assertArrayEquals(bytes, ManifestSignature.base64(enc.trimEnd('=')))
        }
    }
}
