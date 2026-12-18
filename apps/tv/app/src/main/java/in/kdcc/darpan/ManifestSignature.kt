package `in`.kdcc.darpan

import java.security.KeyFactory
import java.security.PublicKey
import java.security.Signature
import java.security.spec.X509EncodedKeySpec

/**
 * Manifest signatures (docs/AUDIT.md SEC1, SEC2). The server signs the exact manifest body with
 * ECDSA P-256 / SHA-256 and sends it base64 (DER) in `X-Darpan-Signature`. The public keys are
 * built into the APK (GitHub variable DARPAN_MANIFEST_KEYS, base64 SPKI, comma-separated: the
 * live key plus an offline backup). A server without the private key, including one a TV was
 * pointed at with "Change server", cannot make a manifest this TV will play.
 *
 * Pure (no Android classes), so it is tested on the JVM.
 */
object ManifestSignature {
    const val HEADER = "X-Darpan-Signature"

    /** The built-in keys; a malformed entry is skipped, never fatal. */
    fun parseKeys(csv: String): List<PublicKey> =
        csv.split(',').map { it.trim() }.filter { it.isNotEmpty() }.mapNotNull {
            try {
                KeyFactory.getInstance("EC").generatePublic(X509EncodedKeySpec(base64(it)))
            } catch (e: Exception) {
                null
            }
        }

    /**
     * Null when the manifest may be used, else why not (shown to head office in the heartbeat).
     * [required]: release builds refuse an unsigned manifest; debug builds accept one, so a laptop
     * server without a key still works, but a signature that is present must always be good.
     * No built-in keys: nothing to check against (a build made before keys were set).
     */
    fun check(body: ByteArray, signature: String?, keys: List<PublicKey>, required: Boolean): String? {
        if (keys.isEmpty()) return null
        if (signature.isNullOrBlank()) return if (required) "Manifest refused: not signed by the server" else null
        val sig = try {
            base64(signature.trim())
        } catch (e: IllegalArgumentException) {
            return "Manifest refused: unreadable signature"
        }
        val good = keys.any { key ->
            try {
                Signature.getInstance("SHA256withECDSA").run {
                    initVerify(key)
                    update(body)
                    verify(sig)
                }
            } catch (e: Exception) {
                false
            }
        }
        return if (good) null else "Manifest refused: signature does not match this app's key"
    }

    /**
     * A signed manifest names its screen, so one TV's manifest cannot be replayed to another.
     * Checked only when signatures are checked (same [required] rule).
     */
    fun checkScreen(manifestScreenId: String?, myDeviceId: String?, keysSet: Boolean, required: Boolean): String? {
        if (!keysSet || myDeviceId == null) return null
        if (manifestScreenId == null) return if (required) "Manifest refused: it names no screen" else null
        return if (manifestScreenId == myDeviceId) null else "Manifest refused: it is for another screen"
    }

    private const val ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

    /** Standard base64 (padding optional). java.util.Base64 needs Android 8; the TVs may be older. */
    fun base64(s: String): ByteArray {
        val clean = s.trimEnd('=')
        require(clean.isNotEmpty() && clean.length % 4 != 1) { "bad base64 length" }
        val out = java.io.ByteArrayOutputStream(clean.length * 3 / 4)
        var buf = 0
        var bits = 0
        for (c in clean) {
            val v = ALPHABET.indexOf(c)
            require(v >= 0) { "bad base64 character" }
            buf = ((buf shl 6) or v) and 0x3FFF // at most 13 bits are ever pending
            bits += 6
            if (bits >= 8) {
                bits -= 8
                out.write((buf shr bits) and 0xFF)
            }
        }
        return out.toByteArray()
    }
}

/** The manifest was refused by [ManifestSignature]; the TV keeps playing its last good one. */
class ManifestRefusedException(reason: String) : java.io.IOException(reason)
