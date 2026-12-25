package com.pane.app

import android.content.SharedPreferences
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.security.KeyStore
import java.security.KeyStoreException
import java.security.ProviderException
import java.security.SecureRandom
import java.security.UnrecoverableKeyException
import javax.crypto.AEADBadTagException
import javax.crypto.BadPaddingException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

open class TokenCryptoException(
    message: String,
    cause: Throwable? = null,
    val isPermanentCorruption: Boolean = false,
) : Exception(message, cause)

/**
 * Thrown when stored ciphertext or Keystore key material is permanently invalid
 * (tampered GCM tag, wrong/missing key, permanently invalidated key, or malformed envelope).
 * Controlled cleanup of the corrupted ciphertext is appropriate.
 */
class TokenPermanentCorruptionException(
    message: String,
    cause: Throwable? = null,
) : TokenCryptoException(message, cause, isPermanentCorruption = true)

/**
 * Thrown when Android Keystore or the crypto provider is transiently unavailable
 * (Keystore daemon hiccup, Direct Boot / locked device, transient provider/IO failure).
 * Existing encrypted tokens MUST NOT be deleted.
 */
class TokenTemporarilyUnavailableException(
    message: String,
    cause: Throwable? = null,
) : TokenCryptoException(message, cause, isPermanentCorruption = false)

interface PaneTokenCipher {
    @Throws(TokenCryptoException::class)
    fun encrypt(plaintext: String): String

    @Throws(TokenCryptoException::class)
    fun decrypt(ciphertext: String): String
}

/**
 * Pure Kotlin RFC 4648 Base64 codec that works identically across Android API 24+ and
 * standalone JVM unit tests (without relying on `android.util.Base64` stubs).
 */
internal object PaneBase64 {
    private const val ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    private val DECODE_TABLE = IntArray(128) { -1 }.apply {
        for (i in ALPHABET.indices) this[ALPHABET[i].code] = i
    }

    fun encode(bytes: ByteArray): String {
        if (bytes.isEmpty()) return ""
        val out = StringBuilder(((bytes.size + 2) / 3) * 4)
        var i = 0
        while (i < bytes.size) {
            val b0 = bytes[i].toInt() and 0xFF
            val hasB1 = i + 1 < bytes.size
            val hasB2 = i + 2 < bytes.size
            val b1 = if (hasB1) bytes[i + 1].toInt() and 0xFF else 0
            val b2 = if (hasB2) bytes[i + 2].toInt() and 0xFF else 0

            out.append(ALPHABET[b0 ushr 2])
            out.append(ALPHABET[((b0 and 0x03) shl 4) or (b1 ushr 4)])
            out.append(if (hasB1) ALPHABET[((b1 and 0x0F) shl 2) or (b2 ushr 6)] else '=')
            out.append(if (hasB2) ALPHABET[b2 and 0x3F] else '=')
            i += 3
        }
        return out.toString()
    }

    fun decode(input: String): ByteArray {
        val clean = input.trim()
        if (clean.isEmpty()) return ByteArray(0)
        if (clean.length % 4 != 0) throw IllegalArgumentException("Invalid Base64 length")
        val pad = when {
            clean.endsWith("==") -> 2
            clean.endsWith("=") -> 1
            else -> 0
        }
        val out = ByteArray((clean.length / 4) * 3 - pad)
        var outIdx = 0
        var i = 0
        while (i < clean.length) {
            val c0 = decodeChar(clean[i])
            val c1 = decodeChar(clean[i + 1])
            val c2 = if (clean[i + 2] == '=') 0 else decodeChar(clean[i + 2])
            val c3 = if (clean[i + 3] == '=') 0 else decodeChar(clean[i + 3])
            val triple = (c0 shl 18) or (c1 shl 12) or (c2 shl 6) or c3
            if (outIdx < out.size) out[outIdx++] = ((triple ushr 16) and 0xFF).toByte()
            if (outIdx < out.size) out[outIdx++] = ((triple ushr 8) and 0xFF).toByte()
            if (outIdx < out.size) out[outIdx++] = (triple and 0xFF).toByte()
            i += 4
        }
        return out
    }

    private fun decodeChar(ch: Char): Int {
        val code = ch.code
        if (code < 0 || code >= DECODE_TABLE.size) throw IllegalArgumentException("Invalid Base64 char")
        val v = DECODE_TABLE[code]
        if (v < 0) throw IllegalArgumentException("Invalid Base64 char")
        return v
    }
}

/**
 * Inspects a Throwable chain (including Android 12–14 Keystore2 `UnrecoverableKeyException`
 * wrapping `android.security.KeyStoreException`) and returns `true` ONLY when the key is
 * genuinely permanently invalidated/deleted — NEVER when the device is locked (Direct Boot)
 * or Keystore2 returned a transient/daemon/system error.
 */
internal fun isKeystoreFailurePermanent(
    err: Throwable,
    isDeviceUnlocked: Boolean = true,
): Boolean {
    if (!isDeviceUnlocked) return false
    var cur: Throwable? = err
    var sawUnrecoverable = false
    while (cur != null) {
        val name = cur.javaClass.name
        val msg = cur.message.orEmpty().lowercase()
        if (name == "android.security.keystore.UserNotAuthenticatedException") {
            return false
        }
        if (name == "android.security.KeyStoreException") {
            // API 33+ exposes `isTransientFailure()` and `isSystemError()` on KeyStoreException
            val isTransient = runCatching {
                cur!!.javaClass.getMethod("isTransientFailure").invoke(cur) as? Boolean
            }.getOrNull() == true
            val isSystemErr = runCatching {
                cur!!.javaClass.getMethod("isSystemError").invoke(cur) as? Boolean
            }.getOrNull() == true
            if (isTransient || isSystemErr) return false
            if (
                msg.contains("locked") ||
                msg.contains("uninitialized") ||
                msg.contains("system error") ||
                msg.contains("temporar") ||
                msg.contains("busy")
            ) {
                return false
            }
        }
        if (name == "android.security.keystore.KeyPermanentlyInvalidatedException") {
            return true
        }
        if (cur is UnrecoverableKeyException) {
            sawUnrecoverable = true
        }
        if (
            sawUnrecoverable &&
            (msg.contains("locked") ||
                msg.contains("uninitialized") ||
                msg.contains("temporar") ||
                msg.contains("keystore not initialized") ||
                msg.contains("system error") ||
                msg.contains("busy"))
        ) {
            return false
        }
        cur = cur.cause
    }
    return sawUnrecoverable
}

private fun isKeyPermanentlyInvalidatedError(err: Throwable): Boolean =
    isKeystoreFailurePermanent(err, isDeviceUnlocked = true)

/**
 * Authenticated AES-256-GCM cipher with versioned envelope (`v1:<base64(iv || ciphertext+tag)>`)
 * and context-bound AAD. Shared by both Android Keystore production storage and JVM unit tests.
 *
 * Uses separate key providers for encrypt vs decrypt so decryption NEVER generates a new key
 * if the original key is missing from Android Keystore.
 */
class AesGcmTokenCipher(
    private val encryptKeyProvider: () -> SecretKey,
    private val decryptKeyProvider: () -> SecretKey?,
    private val useProviderGeneratedIv: Boolean = false,
) : PaneTokenCipher {

    constructor(
        keyProvider: () -> SecretKey,
        useProviderGeneratedIv: Boolean = false,
    ) : this(
        encryptKeyProvider = keyProvider,
        decryptKeyProvider = { keyProvider() },
        useProviderGeneratedIv = useProviderGeneratedIv,
    )

    companion object {
        const val ENVELOPE_PREFIX = "v1:"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_IV_BYTES = 12
        private const val GCM_TAG_BITS = 128
        private const val GCM_TAG_BYTES = GCM_TAG_BITS / 8
        private val AAD = "pane-auth-token-v1".toByteArray(Charsets.UTF_8)
        private val secureRandom = SecureRandom()
    }

    override fun encrypt(plaintext: String): String {
        if (plaintext.isEmpty()) {
            throw IllegalArgumentException("Cannot encrypt empty token")
        }
        return try {
            val key = encryptKeyProvider()
            val cipher = Cipher.getInstance(TRANSFORMATION)
            if (useProviderGeneratedIv) {
                cipher.init(Cipher.ENCRYPT_MODE, key)
            } else {
                val iv = ByteArray(GCM_IV_BYTES).also { secureRandom.nextBytes(it) }
                cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
            }
            val iv = cipher.iv ?: throw TokenTemporarilyUnavailableException("Cipher did not produce an IV")
            if (iv.size != GCM_IV_BYTES) {
                throw TokenTemporarilyUnavailableException("Unexpected GCM IV length: ${iv.size}")
            }
            cipher.updateAAD(AAD)
            val encrypted = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
            val combined = ByteArray(iv.size + encrypted.size)
            System.arraycopy(iv, 0, combined, 0, iv.size)
            System.arraycopy(encrypted, 0, combined, iv.size, encrypted.size)
            ENVELOPE_PREFIX + PaneBase64.encode(combined)
        } catch (err: TokenCryptoException) {
            throw err
        } catch (err: Exception) {
            if (isKeyPermanentlyInvalidatedError(err)) {
                throw TokenPermanentCorruptionException("Android Keystore key permanently invalidated", err)
            }
            throw TokenTemporarilyUnavailableException("Android Keystore encryption temporarily unavailable", err)
        }
    }

    override fun decrypt(ciphertext: String): String {
        if (!ciphertext.startsWith(ENVELOPE_PREFIX)) {
            throw TokenPermanentCorruptionException("Invalid encrypted token envelope")
        }
        val combined = try {
            PaneBase64.decode(ciphertext.removePrefix(ENVELOPE_PREFIX))
        } catch (err: IllegalArgumentException) {
            throw TokenPermanentCorruptionException("Malformed Base64 in encrypted token", err)
        }
        if (combined.size <= GCM_IV_BYTES + GCM_TAG_BYTES) {
            throw TokenPermanentCorruptionException("Encrypted token payload is truncated")
        }
        return try {
            val key = decryptKeyProvider()
                ?: throw TokenPermanentCorruptionException("Android Keystore key missing for stored token")
            val iv = combined.copyOfRange(0, GCM_IV_BYTES)
            val cipherBytes = combined.copyOfRange(GCM_IV_BYTES, combined.size)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
            cipher.updateAAD(AAD)
            val plainBytes = cipher.doFinal(cipherBytes)
            val result = String(plainBytes, Charsets.UTF_8)
            plainBytes.fill(0)
            result
        } catch (err: TokenCryptoException) {
            throw err
        } catch (err: AEADBadTagException) {
            throw TokenPermanentCorruptionException("Encrypted token authentication tag failed", err)
        } catch (err: BadPaddingException) {
            throw TokenPermanentCorruptionException("Encrypted token padding/integrity check failed", err)
        } catch (err: Exception) {
            if (isKeyPermanentlyInvalidatedError(err)) {
                throw TokenPermanentCorruptionException("Android Keystore key permanently invalidated", err)
            }
            throw TokenTemporarilyUnavailableException("Android Keystore decryption temporarily unavailable", err)
        }
    }
}

/**
 * Hardware-backed Android Keystore AES-256-GCM token cipher (API 24+, no deprecated
 * AndroidX Security Crypto alpha dependency).
 *
 * - Key material is generated inside `AndroidKeyStore` and never leaves Keystore.
 * - `decrypt()` strictly uses `getExistingSecretKey()` and NEVER creates a new key if
 *   the original key is absent.
 * - User-authentication gating is intentionally omitted so WorkManager/FCM background
 *   sync can refresh tokens while the screen is locked.
 */
class AndroidKeystoreTokenCipher(
    private val keyAlias: String = DEFAULT_KEY_ALIAS,
    private val isDeviceUnlockedProvider: () -> Boolean = { true },
) : PaneTokenCipher {
    companion object {
        const val DEFAULT_KEY_ALIAS = "pane_auth_tokens_aes_gcm_v1"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
    }

    private val delegate = AesGcmTokenCipher(
        encryptKeyProvider = { getOrCreateSecretKey() },
        decryptKeyProvider = { getExistingSecretKey() },
        useProviderGeneratedIv = true,
    )

    override fun encrypt(plaintext: String): String {
        if (!isDeviceUnlockedProvider()) {
            throw TokenTemporarilyUnavailableException("Device storage locked (Direct Boot)")
        }
        return try {
            delegate.encrypt(plaintext)
        } catch (err: TokenPermanentCorruptionException) {
            // Self-heal permanently invalidated alias on fresh sign-in / re-encryption (prevents permanent login brick!)
            deleteBrokenKeyAliasBestEffort()
            delegate.encrypt(plaintext)
        }
    }

    override fun decrypt(ciphertext: String): String {
        if (!isDeviceUnlockedProvider()) {
            throw TokenTemporarilyUnavailableException("Device storage locked (Direct Boot)")
        }
        return delegate.decrypt(ciphertext)
    }

    @Synchronized
    private fun deleteBrokenKeyAliasBestEffort() {
        runCatching {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            if (keyStore.containsAlias(keyAlias)) {
                keyStore.deleteEntry(keyAlias)
            }
        }
    }

    @Synchronized
    private fun getExistingSecretKey(): SecretKey? {
        if (!isDeviceUnlockedProvider()) {
            throw TokenTemporarilyUnavailableException("Device storage locked (Direct Boot)")
        }
        return try {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            keyStore.getKey(keyAlias, null) as? SecretKey
        } catch (err: UnrecoverableKeyException) {
            if (isKeystoreFailurePermanent(err, isDeviceUnlockedProvider())) {
                throw TokenPermanentCorruptionException("Android Keystore key is permanently unrecoverable", err)
            }
            throw TokenTemporarilyUnavailableException("Android Keystore key temporarily unavailable", err)
        } catch (err: KeyStoreException) {
            throw TokenTemporarilyUnavailableException("Android Keystore temporarily unavailable", err)
        } catch (err: ProviderException) {
            throw TokenTemporarilyUnavailableException("Android Keystore provider temporarily unavailable", err)
        } catch (err: IOException) {
            throw TokenTemporarilyUnavailableException("Android Keystore I/O temporarily unavailable", err)
        } catch (err: Exception) {
            if (isKeystoreFailurePermanent(err, isDeviceUnlockedProvider())) {
                throw TokenPermanentCorruptionException("Android Keystore key permanently invalidated", err)
            }
            throw TokenTemporarilyUnavailableException("Android Keystore access failed temporarily", err)
        }
    }

    @Synchronized
    private fun getOrCreateSecretKey(): SecretKey {
        if (!isDeviceUnlockedProvider()) {
            throw TokenTemporarilyUnavailableException("Device storage locked (Direct Boot)")
        }
        val existing = try {
            getExistingSecretKey()
        } catch (_: TokenPermanentCorruptionException) {
            // C-1 FIX: Never brick future sign-ins if the old Keystore alias was invalidated by an OS OTA!
            deleteBrokenKeyAliasBestEffort()
            null
        }
        if (existing != null) return existing

        return try {
            val spec = KeyGenParameterSpec.Builder(
                keyAlias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build()

            val keyGenerator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
            keyGenerator.init(spec)
            keyGenerator.generateKey()
        } catch (err: Exception) {
            throw TokenTemporarilyUnavailableException("Failed generating Android Keystore key", err)
        }
    }
}

/**
 * Minimal synchronous key-value persistence abstraction so `PaneTokenVault` can run
 * directly on Android `SharedPreferences` (`commit()`) and in pure JVM unit tests.
 */
interface SyncKeyValueStore {
    fun getString(key: String): String?
    fun putStringsCommit(values: Map<String, String?>): Boolean
}

class SharedPrefsSyncKeyValueStore(private val prefs: SharedPreferences) : SyncKeyValueStore {
    override fun getString(key: String): String? = prefs.getString(key, null)

    override fun putStringsCommit(values: Map<String, String?>): Boolean {
        val editor = prefs.edit()
        for ((k, v) in values) {
            if (v == null) editor.remove(k) else editor.putString(k, v)
        }
        return editor.commit()
    }
}

data class VaultTokenPair(
    val accessToken: String,
    val refreshToken: String?,
    val generation: Long = 0L,
    val userId: String? = null,
)

data class VaultLoadResult(
    val tokens: VaultTokenPair?,
    val migratedFromLegacy: Boolean = false,
    val corrupted: Boolean = false,
    val temporarilyUnavailable: Boolean = false,
    val error: String? = null,
)

/**
 * Encrypted auth-token vault with verified migration from legacy plaintext keys and
 * strict separation between permanent corruption vs transient Keystore unavailability:
 * - Pre-verifies encryption round-trip BEFORE committing/overwriting stored ciphertexts.
 * - Removes legacy plaintext keys ONLY AFTER secure persistence is committed and verified.
 * - On permanent corruption (tampered tag, missing/invalidated key, malformed envelope):
 *   clears broken keys in a controlled way and reports `corrupted = true`.
 * - On transient Keystore unavailability: retries a bounded number of times and NEVER
 *   deletes existing valid encrypted keys (`temporarilyUnavailable = true`, `corrupted = false`).
 * - Never writes or leaves plaintext tokens in storage on failure.
 */
class PaneTokenVault(
    private val kv: SyncKeyValueStore,
    private val cipher: PaneTokenCipher,
    private val maxTransientRetries: Int = DEFAULT_MAX_TRANSIENT_RETRIES,
    private val retryDelayMs: Long = DEFAULT_RETRY_DELAY_MS,
    private val singleBundleEnvelope: Boolean = false,
) {
    companion object {
        const val KEY_LEGACY_ACCESS = "access_token"
        const val KEY_LEGACY_REFRESH = "refresh_token"
        const val KEY_ENC_ACCESS = "access_token_enc"
        const val KEY_ENC_REFRESH = "refresh_token_enc"
        const val KEY_ENC_BUNDLE = "auth_bundle_enc"
        const val DEFAULT_MAX_TRANSIENT_RETRIES = 2
        const val DEFAULT_RETRY_DELAY_MS = 75L
    }

    private fun encodeBundlePayload(
        accessToken: String,
        refreshToken: String?,
        generation: Long,
        userId: String?,
    ): String {
        val obj = JSONObject()
        obj.put("v", 2)
        obj.put("a", accessToken)
        if (!refreshToken.isNullOrBlank()) {
            obj.put("r", refreshToken)
        }
        obj.put("g", generation)
        if (!userId.isNullOrBlank()) {
            obj.put("u", userId)
        }
        return obj.toString()
    }

    private fun decodeBundlePayload(raw: String): VaultTokenPair {
        val obj = try {
            JSONObject(raw)
        } catch (err: Exception) {
            throw TokenPermanentCorruptionException("Malformed decrypted auth bundle JSON", err)
        }
        val access = obj.optString("a", "").trim().takeIf { it.isNotEmpty() }
            ?: throw TokenPermanentCorruptionException("Decrypted auth bundle missing access token")
        val refresh = obj.optString("r", "").trim().takeIf { it.isNotEmpty() }
        val generation = obj.optLong("g", 0L)
        val userId = obj.optString("u", "").trim().takeIf { it.isNotEmpty() }
        return VaultTokenPair(
            accessToken = access,
            refreshToken = refresh,
            generation = generation,
            userId = userId,
        )
    }

    private fun <T> withTransientRetry(block: () -> T): T {
        var attempt = 0
        while (true) {
            try {
                return block()
            } catch (err: TokenCryptoException) {
                if (!err.isPermanentCorruption && attempt < maxTransientRetries) {
                    attempt++
                    if (retryDelayMs > 0L) {
                        try {
                            Thread.sleep(retryDelayMs * attempt)
                        } catch (_: InterruptedException) {
                            Thread.currentThread().interrupt()
                            throw err
                        }
                    }
                    continue
                }
                throw err
            }
        }
    }

    @Synchronized
    @Throws(TokenCryptoException::class)
    fun saveTokens(accessToken: String?, refreshToken: String?): Boolean =
        saveTokens(accessToken, refreshToken, generation = 0L, userId = null)

    @Synchronized
    @Throws(TokenCryptoException::class)
    fun saveTokens(
        accessToken: String?,
        refreshToken: String?,
        generation: Long,
        userId: String? = null,
    ): Boolean {
        val cleanAccess = accessToken?.trim()?.takeIf { it.isNotEmpty() }
        val cleanRefresh = refreshToken?.trim()?.takeIf { it.isNotEmpty() }

        if (cleanAccess == null) {
            clearTokens()
            return true
        }

        if (singleBundleEnvelope) {
            val payload = encodeBundlePayload(cleanAccess, cleanRefresh, generation, userId)
            val encBundle = withTransientRetry {
                val eBundle = cipher.encrypt(payload)
                val preCheck = decodeBundlePayload(cipher.decrypt(eBundle))
                if (preCheck.accessToken != cleanAccess ||
                    (cleanRefresh != null && preCheck.refreshToken != cleanRefresh) ||
                    preCheck.generation != generation
                ) {
                    throw TokenTemporarilyUnavailableException("Pre-commit encrypted auth bundle verification mismatch")
                }
                eBundle
            }

            // Single atomic commit replacing both tokens together inside one AES-256-GCM ciphertext
            val committed = kv.putStringsCommit(
                mapOf(
                    KEY_ENC_BUNDLE to encBundle,
                    KEY_ENC_ACCESS to null,
                    KEY_ENC_REFRESH to null,
                ),
            )
            if (!committed) {
                throw TokenTemporarilyUnavailableException("Failed committing encrypted auth bundle to SharedPreferences")
            }

            val verified = withTransientRetry {
                val storedRaw = kv.getString(KEY_ENC_BUNDLE)
                    ?: return@withTransientRetry false
                val decoded = decodeBundlePayload(cipher.decrypt(storedRaw))
                decoded.accessToken == cleanAccess &&
                    (cleanRefresh == null || decoded.refreshToken == cleanRefresh) &&
                    decoded.generation == generation
            }
            if (!verified) {
                throw TokenTemporarilyUnavailableException("Encrypted auth bundle post-commit read-back verification failed")
            }

            clearLegacyPlaintextOnly()
            return true
        }

        // 1. Encrypt AND pre-verify decryption round-trip BEFORE touching stored keys
        //    so a transient Keystore failure never destroys existing valid encrypted tokens.
        val (encAccess, encRefresh) = withTransientRetry {
            val eAccess = cipher.encrypt(cleanAccess)
            val eRefresh = cleanRefresh?.let { cipher.encrypt(it) }
            val preCheckAccess = cipher.decrypt(eAccess)
            val preCheckRefresh = eRefresh?.let { cipher.decrypt(it) }
            if (preCheckAccess != cleanAccess || (cleanRefresh != null && preCheckRefresh != cleanRefresh)) {
                throw TokenTemporarilyUnavailableException("Pre-commit encrypted token verification mismatch")
            }
            eAccess to eRefresh
        }

        // 2. Commit encrypted entries synchronously
        val committed = kv.putStringsCommit(
            mapOf(
                KEY_ENC_ACCESS to encAccess,
                KEY_ENC_REFRESH to encRefresh,
            ),
        )
        if (!committed) {
            throw TokenTemporarilyUnavailableException("Failed committing encrypted tokens to SharedPreferences")
        }

        // 3. Independent read-back verification BEFORE deleting legacy plaintext keys
        val verified = withTransientRetry {
            val storedAccess = kv.getString(KEY_ENC_ACCESS)?.let { cipher.decrypt(it) }
            val storedRefresh = if (cleanRefresh != null) {
                kv.getString(KEY_ENC_REFRESH)?.let { cipher.decrypt(it) }
            } else {
                null
            }
            storedAccess == cleanAccess && (cleanRefresh == null || storedRefresh == cleanRefresh)
        }
        if (!verified) {
            throw TokenTemporarilyUnavailableException("Encrypted token post-commit read-back verification failed")
        }

        // 4. ONLY remove legacy plaintext keys AFTER secure persistence is verified
        clearLegacyPlaintextOnly()
        return true
    }

    @Synchronized
    fun loadTokens(): VaultLoadResult {
        val existingBundle = kv.getString(KEY_ENC_BUNDLE)?.takeIf { it.isNotBlank() }
        if (existingBundle != null) {
            return try {
                val decoded = withTransientRetry {
                    decodeBundlePayload(cipher.decrypt(existingBundle))
                }
                if (kv.getString(KEY_LEGACY_ACCESS) != null || kv.getString(KEY_LEGACY_REFRESH) != null) {
                    clearLegacyPlaintextOnly()
                }
                VaultLoadResult(tokens = decoded)
            } catch (err: TokenCryptoException) {
                if (err.isPermanentCorruption) {
                    clearTokens()
                    VaultLoadResult(
                        tokens = null,
                        corrupted = true,
                        temporarilyUnavailable = false,
                        error = err.message ?: "Failed decrypting stored auth bundle",
                    )
                } else {
                    VaultLoadResult(
                        tokens = null,
                        corrupted = false,
                        temporarilyUnavailable = true,
                        error = err.message ?: "Android Keystore is temporarily unavailable",
                    )
                }
            } catch (err: Exception) {
                VaultLoadResult(
                    tokens = null,
                    corrupted = false,
                    temporarilyUnavailable = true,
                    error = err.message ?: "Android Keystore is temporarily unavailable",
                )
            }
        }

        val existingEncAccess = kv.getString(KEY_ENC_ACCESS)?.takeIf { it.isNotBlank() }
        val existingEncRefresh = kv.getString(KEY_ENC_REFRESH)?.takeIf { it.isNotBlank() }

        if (existingEncAccess != null) {
            return try {
                val (plainAccess, plainRefresh) = withTransientRetry {
                    val decAccess = cipher.decrypt(existingEncAccess).takeIf { it.isNotBlank() }
                        ?: throw TokenPermanentCorruptionException("Decrypted access token is empty")
                    val decRefresh = existingEncRefresh?.let {
                        cipher.decrypt(it).takeIf { dec -> dec.isNotBlank() }
                            ?: throw TokenPermanentCorruptionException("Decrypted refresh token is empty")
                    }
                    decAccess to decRefresh
                }
                if (singleBundleEnvelope) {
                    // Seamlessly upgrade v1 split ciphertexts to v2 atomic single-bundle envelope
                    runCatching { saveTokens(plainAccess, plainRefresh, generation = 0L, userId = null) }
                }
                // Clean up any leftover legacy plaintext keys now that encrypted tokens decrypted cleanly
                if (kv.getString(KEY_LEGACY_ACCESS) != null || kv.getString(KEY_LEGACY_REFRESH) != null) {
                    clearLegacyPlaintextOnly()
                }
                VaultLoadResult(tokens = VaultTokenPair(plainAccess, plainRefresh))
            } catch (err: TokenCryptoException) {
                if (err.isPermanentCorruption) {
                    // Permanent corruption or missing/invalidated Keystore key -> controlled wipe
                    clearTokens()
                    VaultLoadResult(
                        tokens = null,
                        corrupted = true,
                        temporarilyUnavailable = false,
                        error = err.message ?: "Failed decrypting stored tokens",
                    )
                } else {
                    // Transient Keystore failure -> PRESERVE existing encrypted tokens untouched!
                    VaultLoadResult(
                        tokens = null,
                        corrupted = false,
                        temporarilyUnavailable = true,
                        error = err.message ?: "Android Keystore is temporarily unavailable",
                    )
                }
            } catch (err: Exception) {
                // Unknown runtime/provider failure -> fail safe without deleting valid encrypted tokens
                VaultLoadResult(
                    tokens = null,
                    corrupted = false,
                    temporarilyUnavailable = true,
                    error = err.message ?: "Android Keystore is temporarily unavailable",
                )
            }
        }

        // Migrate legacy plaintext SharedPreferences tokens from pre-F-05 versions
        val legacyAccess = kv.getString(KEY_LEGACY_ACCESS)?.trim()?.takeIf { it.isNotEmpty() }
        val legacyRefresh = kv.getString(KEY_LEGACY_REFRESH)?.trim()?.takeIf { it.isNotEmpty() }
        if (legacyAccess != null) {
            return try {
                saveTokens(legacyAccess, legacyRefresh)
                VaultLoadResult(
                    tokens = VaultTokenPair(legacyAccess, legacyRefresh),
                    migratedFromLegacy = true,
                )
            } catch (err: TokenCryptoException) {
                // Never leave plaintext tokens behind if migration fails even after retries
                clearLegacyPlaintextOnly()
                VaultLoadResult(
                    tokens = null,
                    corrupted = err.isPermanentCorruption,
                    temporarilyUnavailable = !err.isPermanentCorruption,
                    error = err.message ?: "Secure token migration failed",
                )
            } catch (err: Exception) {
                clearLegacyPlaintextOnly()
                VaultLoadResult(
                    tokens = null,
                    corrupted = false,
                    temporarilyUnavailable = true,
                    error = err.message ?: "Secure token migration failed",
                )
            }
        }

        // Ensure orphaned legacy refresh token cannot linger alone
        if (legacyRefresh != null) {
            clearLegacyPlaintextOnly()
        }
        return VaultLoadResult(tokens = null)
    }

    @Synchronized
    fun clearLegacyPlaintextOnly() {
        kv.putStringsCommit(
            mapOf(
                KEY_LEGACY_ACCESS to null,
                KEY_LEGACY_REFRESH to null,
            ),
        )
    }

    @Synchronized
    fun clearTokens() {
        kv.putStringsCommit(
            mapOf(
                KEY_ENC_BUNDLE to null,
                KEY_ENC_ACCESS to null,
                KEY_ENC_REFRESH to null,
                KEY_LEGACY_ACCESS to null,
                KEY_LEGACY_REFRESH to null,
            ),
        )
    }
}

data class PendingLogoutEntry(
    val id: String,
    val serverUrl: String,
    val refreshToken: String,
    val deviceId: String? = null,
    val allDevices: Boolean = false,
    val createdAtMs: Long = System.currentTimeMillis(),
)

/**
 * Encrypted, app-private queue of offline logout revocations stored strictly SEPARATE from the
 * active auth token bundle (`enc_auth_bundle_v1`), so a pending logout can NEVER be read back
 * as an active session, can NEVER revive a signed-out user, and NEVER leaks plaintext refresh
 * tokens to SharedPreferences or WebView.
 */
class PanePendingLogoutQueue(
    private val kv: SyncKeyValueStore,
    private val cipher: PaneTokenCipher,
) {
    companion object {
        internal const val KEY_ENC_PENDING_LOGOUTS = "enc_pending_logout_queue_v1"
        private const val MAX_PENDING_ENTRIES = 16
        // Process-wide lock so separate PaneTrustStore instances (plugin, worker, activity)
        // never race on enqueue vs removeByIds.
        private val queueLock = Any()
    }

    fun hasPending(): Boolean = synchronized(queueLock) {
        !kv.getString(KEY_ENC_PENDING_LOGOUTS).isNullOrBlank()
    }

    /**
     * Reads queued offline logout entries strictly, propagating `TokenTemporarilyUnavailableException`
     * so callers NEVER mistake a transient Keystore hiccup for an empty queue and wipe ciphertext.
     */
    @Throws(TokenTemporarilyUnavailableException::class)
    fun listEntriesStrict(): List<PendingLogoutEntry> = synchronized(queueLock) {
        val rawEnc = kv.getString(KEY_ENC_PENDING_LOGOUTS)?.takeIf { it.isNotBlank() } ?: return@synchronized emptyList()
        return@synchronized try {
            val plain = cipher.decrypt(rawEnc)
            val arr = JSONArray(plain)
            val out = ArrayList<PendingLogoutEntry>(arr.length())
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val id = obj.optString("id", "").trim()
                val srv = obj.optString("serverUrl", "").trim()
                val rt = obj.optString("refreshToken", "").trim()
                if (id.isNotEmpty() && srv.isNotEmpty() && rt.isNotEmpty()) {
                    out.add(
                        PendingLogoutEntry(
                            id = id,
                            serverUrl = srv,
                            refreshToken = rt,
                            deviceId = obj.optString("deviceId", "").trim().ifEmpty { null },
                            allDevices = obj.optBoolean("allDevices", false),
                            createdAtMs = obj.optLong("createdAtMs", 0L),
                        ),
                    )
                }
            }
            out
        } catch (err: TokenTemporarilyUnavailableException) {
            throw err
        } catch (err: TokenCryptoException) {
            if (err.isPermanentCorruption) {
                kv.putStringsCommit(mapOf(KEY_ENC_PENDING_LOGOUTS to null))
                emptyList()
            } else {
                throw TokenTemporarilyUnavailableException(
                    err.message ?: "Pending logout queue temporarily unavailable",
                    err,
                )
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun listEntries(): List<PendingLogoutEntry> = try {
        listEntriesStrict()
    } catch (_: TokenTemporarilyUnavailableException) {
        emptyList()
    }

    fun enqueue(entry: PendingLogoutEntry): Boolean = synchronized(queueLock) {
        val existing = try {
            listEntriesStrict()
        } catch (_: TokenTemporarilyUnavailableException) {
            // Preserve existing ciphertext instead of overwriting on transient Keystore error
            return@synchronized false
        }.filterNot { it.refreshToken == entry.refreshToken }.toMutableList()
        existing.add(entry)
        val trimmed = if (existing.size > MAX_PENDING_ENTRIES) {
            existing.takeLast(MAX_PENDING_ENTRIES)
        } else {
            existing
        }
        persistLocked(trimmed)
    }

    fun removeByIds(ids: Collection<String>): Boolean = synchronized(queueLock) {
        if (ids.isEmpty()) return@synchronized true
        val current = try {
            listEntriesStrict()
        } catch (_: TokenTemporarilyUnavailableException) {
            // NEVER wipe encrypted pending logout entries when Keystore is temporarily unavailable!
            return@synchronized false
        }
        val idSet = ids.toSet()
        val remaining = current.filterNot { idSet.contains(it.id) }
        persistLocked(remaining)
    }

    private fun persistLocked(entries: List<PendingLogoutEntry>): Boolean {
        if (entries.isEmpty()) {
            return kv.putStringsCommit(mapOf(KEY_ENC_PENDING_LOGOUTS to null))
        }
        val arr = JSONArray()
        for (e in entries) {
            arr.put(
                JSONObject().apply {
                    put("id", e.id)
                    put("serverUrl", e.serverUrl)
                    put("refreshToken", e.refreshToken)
                    if (!e.deviceId.isNullOrBlank()) put("deviceId", e.deviceId)
                    put("allDevices", e.allDevices)
                    put("createdAtMs", e.createdAtMs)
                },
            )
        }
        return try {
            val enc = cipher.encrypt(arr.toString())
            kv.putStringsCommit(mapOf(KEY_ENC_PENDING_LOGOUTS to enc))
        } catch (_: Exception) {
            false
        }
    }
}
