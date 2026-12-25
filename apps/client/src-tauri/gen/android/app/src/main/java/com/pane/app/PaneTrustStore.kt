package com.pane.app

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.provider.Settings
import kotlinx.coroutines.sync.Mutex
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.security.MessageDigest
import java.util.UUID
import kotlin.math.max

/**
 * Single process-wide mutual exclusion lock shared by `PaneSyncWorker`,
 * `PaneWallpaperRevertWorker`, and manual `PaneAndroidPlugin` wallpaper mutations
 * so an incoming wallpaper update and a firing 24-hour revert can never race on
 * `WallpaperManager`, `ActiveTempWallpaperState`, or backup files.
 */
object PaneWallpaperStateLock {
    val mutex = Mutex()
}

/**
 * App-private persistence for Android native background sync, persistent one-time trust grants,
 * rotated auth tokens, cached image assets, and offline Sticky Board widget snapshots.
 *
 * Stored strictly inside app-private SharedPreferences + `context.filesDir/pane_cache`
 * (never world-readable external storage).
 */
class PaneTrustStore(
    context: Context,
    tokenCipher: PaneTokenCipher = AndroidKeystoreTokenCipher(
        isDeviceUnlockedProvider = { isDeviceUnlocked(context.applicationContext) },
    ),
) {
    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val authPrefs = appContext.getSharedPreferences(AUTH_VAULT_PREFS_NAME, Context.MODE_PRIVATE)
    private val tokenVault = PaneTokenVault(
        kv = SharedPrefsSyncKeyValueStore(authPrefs),
        cipher = tokenCipher,
        singleBundleEnvelope = true,
    )
    private val legacyPrefsVault = PaneTokenVault(
        kv = SharedPrefsSyncKeyValueStore(prefs),
        cipher = tokenCipher,
        singleBundleEnvelope = false,
    )
    private val pendingLogoutQueue = PanePendingLogoutQueue(
        kv = SharedPrefsSyncKeyValueStore(authPrefs),
        cipher = tokenCipher,
    )

    private val cacheRoot = File(appContext.filesDir, "pane_cache").apply { mkdirs() }
    private val assetsDir = File(cacheRoot, "assets").apply { mkdirs() }
    private val surfacesDir = File(cacheRoot, "surfaces").apply { mkdirs() }
    private val originalsDir = File(cacheRoot, "originals").apply { mkdirs() }

    companion object {
        private const val PREFS_NAME = "pane_native_sync_store"
        private const val AUTH_VAULT_PREFS_NAME = "pane_auth_vault_v1"
        private const val KEY_AUTH_GENERATION = "auth_generation"
        private val authGenerationLock = Any()
        private const val KEY_SERVER_URL = "server_url"
        private const val KEY_DEVICE_ID = "device_id"
        private const val KEY_USER_ID = "user_id"
        private const val KEY_TOKENS_ROTATED_BY_WORKER = "tokens_rotated_by_worker"
        private const val KEY_DEBOUNCE_MS = "debounce_ms"
        private const val KEY_LAN_SERVICE_ENABLED = "lan_service_enabled"
        private const val KEY_LAN_USER_OPT_OUT = "lan_user_opt_out"
        private const val KEY_TRUST_GRANTS_JSON = "trust_grants_json"
        private const val KEY_LAST_APPLIED_SEQ_MAP = "last_applied_seq_map"
        private const val KEY_LAST_APPLIED_SYNC_MARKER_MAP = "last_applied_sync_marker_map"
        private const val KEY_ACTIVE_WIDGET_PANE_ID = "active_widget_pane_id"
        private const val KEY_LAST_SYNC_AT = "last_sync_at"
        private const val KEY_LAST_SYNC_ERROR = "last_sync_error"
        private const val KEY_LAST_WALLPAPER_PANE_ID = "last_wallpaper_pane_id"
        private const val KEY_LAST_WALLPAPER_SEQ = "last_wallpaper_seq"
        private const val KEY_FCM_TOKEN = "fcm_token"
        private const val KEY_FCM_TOKEN_SYNCED_KEY = "fcm_token_synced_key"
        private const val KEY_SERVER_FCM_CONFIGURED = "server_fcm_configured"
        private const val KEY_ACTIVE_TEMP_WALLPAPER_JSON = "active_temp_wallpaper_json"
        private const val KEY_PENDING_APPLY_ACK_JSON = "pending_apply_ack_json"
        private const val KEY_PENDING_REVERT_ACK_JSON = "pending_revert_ack_json"
        private const val KEY_LATEST_ORIGINAL_ASSET_ID = "latest_original_asset_id"
        private const val KEY_FCM_DEPRIORITIZED_COUNT = "fcm_deprioritized_count"
        private const val KEY_FCM_LAST_DEPRIORITIZED_AT = "fcm_last_deprioritized_at"
        private const val KEY_APPLIED_DELIVERY_IDS_JSON = "applied_delivery_ids_json"
        private const val KEY_SUPERSEDED_DELIVERY_IDS_JSON = "superseded_delivery_ids_json"
        private const val KEY_SYNC_RECHECK_REQUESTED = "sync_recheck_requested"
        private const val KEY_DEBUG_LAN_LOCKOUT = "debug_lan_lockout"
        private const val KEY_CORRUPT_RETRY_MAP = "corrupt_retry_map"
        private const val KEY_WAITING_FOR_ORIGINAL = "waiting_for_original"
        private const val MAX_APPLIED_DELIVERY_IDS = 50
        private const val MAX_ASSET_BYTES = 20 * 1024 * 1024 // 20 MB cap
        private const val MAX_CACHED_ASSETS = 60
        private const val STREAM_BUFFER_BYTES = 16 * 1024

        /**
         * Direct Boot safety check: returns `false` ONLY when Android confirms the user's
         * Credential Encrypted (CE) storage has not been unlocked yet after reboot.
         */
        fun isDeviceUnlocked(context: Context): Boolean {
            if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.N) return true
            return runCatching {
                val um = context.applicationContext.getSystemService(Context.USER_SERVICE) as? android.os.UserManager
                um?.isUserUnlocked ?: true
            }.getOrDefault(true)
        }
    }

    fun getAuthGeneration(): Long = synchronized(authGenerationLock) {
        authPrefs.getLong(KEY_AUTH_GENERATION, 0L)
    }

    fun bumpAuthGeneration(): Long = synchronized(authGenerationLock) {
        val next = authPrefs.getLong(KEY_AUTH_GENERATION, 0L) + 1L
        authPrefs.edit().putLong(KEY_AUTH_GENERATION, next).commit()
        next
    }

    /**
     * Persists ONLY non-token sync metadata (`serverUrl`, `deviceId`, `userId`, `debounceMs`).
     * Never writes or clears Keystore auth tokens — token ownership stays exclusively inside
     * `saveSecureTokensOnly`, `updateTokensIfGenerationMatches`, `clearTokensOnly`, and `clearSession`.
     */
    fun saveSessionMetadata(
        serverUrl: String,
        deviceId: String,
        userId: String?,
        debounceMs: Long?,
    ) = synchronized(authGenerationLock) {
        val editor = prefs.edit()
        if (serverUrl.isNotBlank()) editor.putString(KEY_SERVER_URL, serverUrl.trim().trimEnd('/'))
        val trimmedDeviceId = deviceId.trim()
        val existingDeviceId = getDeviceId()
        // Never downgrade a canonical stable `dev-and-...` ID back to a random JS UUID
        if (trimmedDeviceId.isNotBlank() &&
            (existingDeviceId.isNullOrBlank() ||
                !existingDeviceId.startsWith("dev-and-") ||
                trimmedDeviceId.startsWith("dev-and-"))
        ) {
            editor.putString(KEY_DEVICE_ID, trimmedDeviceId)
        }
        if (!userId.isNullOrBlank()) {
            editor.putString(KEY_USER_ID, userId)
        }
        if (debounceMs != null) {
            editor.putLong(KEY_DEBOUNCE_MS, PanePolicy.clampDebounceMs(debounceMs))
        }
        editor.commit()
    }

    fun setOrClearServerUrl(serverUrl: String?) = synchronized(authGenerationLock) {
        val cleaned = serverUrl?.trim()?.trimEnd('/')?.takeIf { it.isNotBlank() }
        val editor = prefs.edit()
        if (cleaned == null) {
            editor.remove(KEY_SERVER_URL)
        } else {
            editor.putString(KEY_SERVER_URL, cleaned)
        }
        editor.commit()
    }

    /**
     * Pins refresh/logout requests strictly to the session's stored `serverUrl` origin so a
     * compromised or stale WebView caller can NEVER redirect Keystore-held `refreshToken`
     * to a foreign/attacker HTTPS server.
     */
    fun resolvePinnedSessionServerUrl(candidateOverride: String?): String? = synchronized(authGenerationLock) {
        PanePolicy.resolvePinnedSessionServerUrl(
            storedServerUrl = getServerUrl(),
            candidateOverride = candidateOverride,
        )
    }

    fun saveSession(
        serverUrl: String,
        deviceId: String,
        accessToken: String?,
        refreshToken: String?,
        userId: String?,
        debounceMs: Long?,
        allowOverwriteWorkerRotated: Boolean = false,
    ) {
        // Decoupled in Phase B Stage 1: configureSyncSession no longer mutates or wipes tokens;
        // metadata updates never race with background token rotations.
        val _unusedAccess = accessToken
        val _unusedRefresh = refreshToken
        val _unusedOverwrite = allowOverwriteWorkerRotated
        saveSessionMetadata(serverUrl, deviceId, userId, debounceMs)
    }

    fun clearWorkerRotatedFlag() {
        prefs.edit().putBoolean(KEY_TOKENS_ROTATED_BY_WORKER, false).commit()
    }

    fun saveSecureTokensOnly(
        accessToken: String,
        refreshToken: String,
        userId: String? = null,
    ): Boolean = synchronized(authGenerationLock) {
        // Persist encrypted tokens with the candidate generation FIRST, and commit the bumped
        // generation counter ONLY after Keystore encryption succeeds!
        val nextGen = authPrefs.getLong(KEY_AUTH_GENERATION, 0L) + 1L
        val ok = tokenVault.saveTokens(
            accessToken = accessToken,
            refreshToken = refreshToken,
            generation = nextGen,
            userId = userId ?: getUserId(),
        )
        if (ok) {
            authPrefs.edit().putLong(KEY_AUTH_GENERATION, nextGen).commit()
            legacyPrefsVault.clearTokens()
            prefs.edit().putBoolean(KEY_TOKENS_ROTATED_BY_WORKER, false).commit()
        }
        ok
    }

    fun loadSecureTokensDetailed(): VaultLoadResult = synchronized(authGenerationLock) {
        val primary = tokenVault.loadTokens()
        if (primary.tokens != null || primary.corrupted || primary.temporarilyUnavailable) {
            return@synchronized primary
        }
        // Seamless one-time migration from legacy `pane_native_sync_store` into dedicated `pane_auth_vault_v1`
        val legacy = legacyPrefsVault.loadTokens()
        if (legacy.tokens != null) {
            val gen = getAuthGeneration()
            return@synchronized try {
                tokenVault.saveTokens(
                    accessToken = legacy.tokens.accessToken,
                    refreshToken = legacy.tokens.refreshToken,
                    generation = gen,
                    userId = getUserId(),
                )
                val verified = tokenVault.loadTokens()
                if (verified.tokens != null && verified.tokens.accessToken == legacy.tokens.accessToken) {
                    legacyPrefsVault.clearTokens()
                    verified.copy(migratedFromLegacy = true)
                } else {
                    legacy
                }
            } catch (err: TokenCryptoException) {
                VaultLoadResult(
                    tokens = null,
                    corrupted = err.isPermanentCorruption,
                    temporarilyUnavailable = !err.isPermanentCorruption,
                    error = err.message ?: "Failed migrating encrypted tokens to dedicated vault",
                )
            }
        }
        legacy
    }

    fun clearTokensOnly() = synchronized(authGenerationLock) {
        bumpAuthGeneration()
        tokenVault.clearTokens()
        legacyPrefsVault.clearTokens()
        prefs.edit().putBoolean(KEY_TOKENS_ROTATED_BY_WORKER, false).commit()
    }

    /**
     * Atomically persists rotated tokens ONLY if `authGeneration` has not changed since the
     * refresh started (prevents an in-flight refresh from reviving tokens after logout or account switch).
     */
    fun updateTokensIfGenerationMatches(
        expectedGeneration: Long,
        accessToken: String,
        refreshToken: String,
    ): Boolean = synchronized(authGenerationLock) {
        if (getAuthGeneration() != expectedGeneration) {
            return@synchronized false
        }
        val ok = tokenVault.saveTokens(
            accessToken = accessToken,
            refreshToken = refreshToken,
            generation = expectedGeneration,
            userId = getUserId(),
        )
        if (ok) {
            legacyPrefsVault.clearTokens()
            prefs.edit()
                .putBoolean(KEY_TOKENS_ROTATED_BY_WORKER, true)
                .commit()
        }
        ok
    }

    fun clearTokensIfGenerationMatches(expectedGeneration: Long): Boolean = synchronized(authGenerationLock) {
        if (getAuthGeneration() != expectedGeneration) {
            return@synchronized false
        }
        bumpAuthGeneration()
        tokenVault.clearTokens()
        legacyPrefsVault.clearTokens()
        prefs.edit().putBoolean(KEY_TOKENS_ROTATED_BY_WORKER, false).commit()
        true
    }

    fun updateTokens(accessToken: String, refreshToken: String) = synchronized(authGenerationLock) {
        val gen = getAuthGeneration()
        tokenVault.saveTokens(
            accessToken = accessToken,
            refreshToken = refreshToken,
            generation = gen,
            userId = getUserId(),
        )
        legacyPrefsVault.clearTokens()
        prefs.edit()
            .putBoolean(KEY_TOKENS_ROTATED_BY_WORKER, true)
            .commit()
    }

    fun wasTokensRotatedByWorker(): Boolean = prefs.getBoolean(KEY_TOKENS_ROTATED_BY_WORKER, false)

    fun clearSession() = synchronized(authGenerationLock) {
        bumpAuthGeneration()
        tokenVault.clearTokens()
        legacyPrefsVault.clearTokens()
        // A-03: Purge cached widget surface and per-account sync keys on logout so the Home
        // Screen Sticky Board widget never leaks the signed-out user's private content.
        runCatching { File(surfacesDir, "widget_latest.json").delete() }
        prefs.edit()
            .putBoolean(KEY_TOKENS_ROTATED_BY_WORKER, false)
            .remove(KEY_USER_ID)
            .remove(KEY_TRUST_GRANTS_JSON)
            .remove(KEY_FCM_TOKEN_SYNCED_KEY)
            .remove(KEY_LAST_APPLIED_SEQ_MAP)
            .remove(KEY_LAST_APPLIED_SYNC_MARKER_MAP)
            .remove(KEY_LAST_WALLPAPER_PANE_ID)
            .remove(KEY_LAST_WALLPAPER_SEQ)
            .remove(KEY_ACTIVE_WIDGET_PANE_ID)
            .remove(KEY_LATEST_ORIGINAL_ASSET_ID)
            .remove(KEY_APPLIED_DELIVERY_IDS_JSON)
            .remove(KEY_SUPERSEDED_DELIVERY_IDS_JSON)
            .remove(KEY_SYNC_RECHECK_REQUESTED)
            .remove(KEY_CORRUPT_RETRY_MAP)
            .remove(KEY_WAITING_FOR_ORIGINAL)
            .putBoolean(KEY_LAN_SERVICE_ENABLED, false)
            .commit()
    }

    fun clearPerAccountPostLockState() = synchronized(authGenerationLock) {
        runCatching { File(surfacesDir, "widget_latest.json").delete() }
        clearActiveTempWallpaper()
        clearPendingApplyAck()
        clearPendingRevertAck()
        prefs.edit()
            .remove(KEY_TRUST_GRANTS_JSON)
            .remove(KEY_APPLIED_DELIVERY_IDS_JSON)
            .remove(KEY_SUPERSEDED_DELIVERY_IDS_JSON)
            .remove(KEY_LAST_APPLIED_SEQ_MAP)
            .remove(KEY_LAST_APPLIED_SYNC_MARKER_MAP)
            .remove(KEY_ACTIVE_WIDGET_PANE_ID)
            .commit()
    }

    fun markTempRecentlyReverted(tempId: String) {
        val cleaned = tempId.trim()
        if (cleaned.isEmpty()) return
        prefs.edit()
            .putString("last_reverted_temp_id", cleaned)
            .putLong("last_reverted_temp_at_ms", System.currentTimeMillis())
            .commit()
    }

    fun wasTempRecentlyReverted(tempId: String, windowMs: Long = 15_000L): Boolean {
        val cleaned = tempId.trim()
        if (cleaned.isEmpty()) return false
        val savedId = prefs.getString("last_reverted_temp_id", null) ?: return false
        val savedAt = prefs.getLong("last_reverted_temp_at_ms", 0L)
        return savedId == cleaned && (System.currentTimeMillis() - savedAt) in 0L..windowMs
    }

    fun getLatestOriginalVersion(): Long = prefs.getLong("latest_original_version", 0L)

    fun setLatestOriginalVersion(version: Long) {
        if (version > 0L) {
            prefs.edit().putLong("latest_original_version", version).commit()
        }
    }

    data class CapturedLogoutState(
        val authGeneration: Long,
        val queuedEntryId: String?,
        val capturedAccessToken: String?,
    )

    /**
     * Atomically captures the current native session's tokens (so server revocation succeeds even
     * when the short-lived accessToken is expired or the phone is offline), persists an encrypted
     * `PendingLogoutEntry` in a separate queue, bumps `authGeneration`, and immediately wipes the
     * active Keystore vault & session state so the logged-out session can NEVER be revived.
     */
    fun captureAndClearForLogout(
        serverUrlOverride: String? = null,
        deviceIdOverride: String? = null,
        allDevices: Boolean = false,
    ): CapturedLogoutState = synchronized(authGenerationLock) {
        val loaded = loadSecureTokensDetailed()
        val activeTokens = loaded.tokens
        // Pin logout URL strictly to the stored session origin so WebView cannot redirect
        // Keystore refreshToken to a foreign HTTPS host.
        val resolvedUrl = resolvePinnedSessionServerUrl(serverUrlOverride)
        val resolvedDeviceId = deviceIdOverride?.trim()?.takeIf { it.length >= 8 }
            ?: getDeviceId()

        var queuedEntryId: String? = null
        val refreshTok = activeTokens?.refreshToken?.trim()?.takeIf { it.isNotBlank() }
        if (refreshTok != null && !resolvedUrl.isNullOrBlank() && PanePolicy.isAllowedServerUrl(resolvedUrl)) {
            val id = "and-logout-${UUID.randomUUID()}"
            val entry = PendingLogoutEntry(
                id = id,
                serverUrl = resolvedUrl,
                refreshToken = refreshTok,
                deviceId = resolvedDeviceId,
                allDevices = allDevices,
                createdAtMs = System.currentTimeMillis(),
            )
            if (pendingLogoutQueue.enqueue(entry)) {
                queuedEntryId = id
            }
        }

        clearSession()
        clearActiveTempWallpaper()
        clearPendingApplyAck()
        clearPendingRevertAck()
        CapturedLogoutState(
            authGeneration = getAuthGeneration(),
            queuedEntryId = queuedEntryId,
            capturedAccessToken = activeTokens?.accessToken?.trim()?.takeIf { it.isNotBlank() },
        )
    }

    fun hasPendingLogoutEntries(): Boolean = synchronized(authGenerationLock) {
        pendingLogoutQueue.hasPending()
    }
    fun listPendingLogoutEntries(): List<PendingLogoutEntry> = synchronized(authGenerationLock) {
        pendingLogoutQueue.listEntries()
    }
    @Throws(TokenTemporarilyUnavailableException::class)
    fun listPendingLogoutEntriesStrict(): List<PendingLogoutEntry> = synchronized(authGenerationLock) {
        pendingLogoutQueue.listEntriesStrict()
    }
    fun removePendingLogoutEntries(ids: Collection<String>): Boolean = synchronized(authGenerationLock) {
        pendingLogoutQueue.removeByIds(ids)
    }

    fun getFcmToken(): String? = prefs.getString(KEY_FCM_TOKEN, null)?.takeIf { it.length >= 8 }

    fun saveFcmToken(token: String?) {
        val cleaned = token?.trim()?.takeIf { it.length >= 8 }
        val prev = getFcmToken()
        val editor = prefs.edit()
        if (cleaned == null) {
            editor.remove(KEY_FCM_TOKEN)
            editor.remove(KEY_FCM_TOKEN_SYNCED_KEY)
        } else {
            editor.putString(KEY_FCM_TOKEN, cleaned)
            if (cleaned != prev) {
                editor.remove(KEY_FCM_TOKEN_SYNCED_KEY)
            }
        }
        editor.apply()
    }

    private fun currentTokenSyncKey(token: String): String {
        val srv = getServerUrl().orEmpty()
        val dev = getDeviceId().orEmpty()
        val usr = getUserId().orEmpty()
        return "$srv|$usr|$dev|$token"
    }

    fun isFcmTokenSynced(token: String? = getFcmToken()): Boolean {
        if (token.isNullOrBlank()) return false
        return prefs.getString(KEY_FCM_TOKEN_SYNCED_KEY, null) == currentTokenSyncKey(token)
    }

    fun markFcmTokenSynced(token: String) {
        prefs.edit().putString(KEY_FCM_TOKEN_SYNCED_KEY, currentTokenSyncKey(token)).apply()
    }

    fun isServerFcmConfigured(): Boolean = prefs.getBoolean(KEY_SERVER_FCM_CONFIGURED, false)

    fun setServerFcmConfigured(configured: Boolean) {
        prefs.edit().putBoolean(KEY_SERVER_FCM_CONFIGURED, configured).apply()
    }

    fun getServerUrl(): String? = prefs.getString(KEY_SERVER_URL, null)?.takeIf { it.isNotBlank() }
    fun getDeviceId(): String? = prefs.getString(KEY_DEVICE_ID, null)?.takeIf { it.isNotBlank() }

    /**
     * Returns a stable app-scoped Android device ID that survives WebView cache resets
     * and APK reinstalls, preventing duplicate ghost device registrations on the server.
     */
    fun getOrCreateStableDeviceId(
        preferredId: String? = null,
        forceReplace: Boolean = false,
    ): String {
        val existing = getDeviceId()
        if (!forceReplace && !existing.isNullOrBlank() && existing.startsWith("dev-and-") && existing.length >= 12) {
            return existing
        }
        if (forceReplace) {
            val cleanedPreferred = preferredId?.trim()?.takeIf { it.startsWith("dev-and-") && it.length >= 12 }
            val rotated = cleanedPreferred ?: "dev-and-${UUID.randomUUID()}"
            prefs.edit().putString(KEY_DEVICE_ID, rotated).commit()
            return rotated
        }
        val androidId = runCatching {
            Settings.Secure.getString(appContext.contentResolver, Settings.Secure.ANDROID_ID)
        }.getOrNull()?.trim()

        val derived = when {
            !androidId.isNullOrBlank() && androidId != "9774d56d682e549c" -> {
                val digest = MessageDigest.getInstance("SHA-256")
                    .digest("pane-android-device-v1:$androidId".toByteArray(Charsets.UTF_8))
                val hex = digest.take(12).joinToString("") { "%02x".format(it) }
                "dev-and-$hex"
            }
            !existing.isNullOrBlank() && existing.length >= 8 -> existing
            !preferredId.isNullOrBlank() && preferredId.trim().length >= 8 -> preferredId.trim()
            else -> "dev-and-${UUID.randomUUID()}"
        }
        prefs.edit().putString(KEY_DEVICE_ID, derived).commit()
        return derived
    }

    fun getUserId(): String? = prefs.getString(KEY_USER_ID, null)?.takeIf { it.isNotBlank() }

    fun getAccessToken(): String? {
        val result = loadSecureTokensDetailed()
        if ((result.corrupted || result.temporarilyUnavailable) && !result.error.isNullOrBlank()) {
            recordSyncError("Secure token storage error: ${result.error}")
        }
        return result.tokens?.accessToken
    }

    fun getRefreshToken(): String? {
        val result = loadSecureTokensDetailed()
        if ((result.corrupted || result.temporarilyUnavailable) && !result.error.isNullOrBlank()) {
            recordSyncError("Secure token storage error: ${result.error}")
        }
        return result.tokens?.refreshToken
    }

    fun getDebounceMs(): Long = PanePolicy.clampDebounceMs(prefs.getLong(KEY_DEBOUNCE_MS, PanePolicy.DEFAULT_DEBOUNCE_MS))

    fun hasValidSession(): Boolean {
        val url = getServerUrl() ?: return false
        return PanePolicy.isAllowedServerUrl(url) &&
            !getDeviceId().isNullOrBlank() &&
            !getAccessToken().isNullOrBlank()
    }

    fun isLanServiceEnabled(): Boolean = prefs.getBoolean(KEY_LAN_SERVICE_ENABLED, false)
    fun setLanServiceEnabled(enabled: Boolean) {
        prefs.edit().putBoolean(KEY_LAN_SERVICE_ENABLED, enabled).apply()
    }

    fun isLanUserOptedOut(): Boolean = prefs.getBoolean(KEY_LAN_USER_OPT_OUT, false)
    fun setLanUserOptOut(optedOut: Boolean) {
        prefs.edit().putBoolean(KEY_LAN_USER_OPT_OUT, optedOut).apply()
    }

    /**
     * Persisted re-check flag used with `ExistingWorkPolicy.KEEP`: if an FCM/WS wakeup arrives
     * while a sync worker is mid-flight, the running worker re-fetches `/pending-sync` before exiting
     * so pushes are never dropped and active wallpaper applies are never cancelled mid-stream.
     */
    fun markSyncRecheckRequested() {
        prefs.edit().putBoolean(KEY_SYNC_RECHECK_REQUESTED, true).commit()
    }

    fun consumeSyncRecheckRequested(): Boolean {
        val requested = prefs.getBoolean(KEY_SYNC_RECHECK_REQUESTED, false)
        if (requested) {
            prefs.edit().putBoolean(KEY_SYNC_RECHECK_REQUESTED, false).commit()
        }
        return requested
    }

    /**
     * Debug/test-only LAN lockout switch so pure FCM background delivery tests can prove
     * `PaneLanSyncService` stays completely stopped. Always false in release builds.
     */
    fun isDebugLanLockoutEnabled(): Boolean =
        PanePolicy.isTestOrDebugBuild && prefs.getBoolean(KEY_DEBUG_LAN_LOCKOUT, false)

    fun setDebugLanLockoutEnabled(enabled: Boolean) {
        if (!PanePolicy.isTestOrDebugBuild) return
        prefs.edit().putBoolean(KEY_DEBUG_LAN_LOCKOUT, enabled).commit()
    }

    fun incrementCorruptRetryCount(key: String): Int {
        val clean = key.trim().take(120)
        if (clean.isEmpty()) return 1
        val obj = try {
            JSONObject(prefs.getString(KEY_CORRUPT_RETRY_MAP, "{}") ?: "{}")
        } catch (_: Exception) {
            JSONObject()
        }
        val next = obj.optInt(clean, 0) + 1
        obj.put(clean, next)
        prefs.edit().putString(KEY_CORRUPT_RETRY_MAP, obj.toString()).commit()
        return next
    }

    fun clearCorruptRetryCount(key: String) {
        val clean = key.trim().take(120)
        if (clean.isEmpty()) return
        val raw = prefs.getString(KEY_CORRUPT_RETRY_MAP, null) ?: return
        val obj = try {
            JSONObject(raw)
        } catch (_: Exception) {
            return
        }
        if (obj.has(clean)) {
            obj.remove(clean)
            prefs.edit().putString(KEY_CORRUPT_RETRY_MAP, obj.toString()).commit()
        }
    }

    fun evictAsset(assetId: String) {
        if (assetId.isBlank()) return
        runCatching { assetFile(assetId).delete() }
    }

    fun markWaitingForOriginal(waiting: Boolean) {
        prefs.edit().putBoolean(KEY_WAITING_FOR_ORIGINAL, waiting).commit()
    }

    fun isWaitingForOriginal(): Boolean = prefs.getBoolean(KEY_WAITING_FOR_ORIGINAL, false)

    fun saveTrustGrantsJson(rawJson: String) {
        prefs.edit().putString(KEY_TRUST_GRANTS_JSON, rawJson).apply()
    }

    fun getTrustGrants(): List<LocalTrustGrant> {
        val raw = prefs.getString(KEY_TRUST_GRANTS_JSON, null) ?: return emptyList()
        return try {
            SurfaceDocumentParser.parseTrustGrants(raw)
        } catch (_: Exception) {
            emptyList()
        }
    }

    fun removeTrustGrant(grantId: String) {
        val remaining = getTrustGrants().filterNot { it.id == grantId }
        val arr = JSONArray()
        for (g in remaining) {
            arr.put(
                JSONObject().apply {
                    put("id", g.id)
                    put("deviceId", g.deviceId)
                    put("granteeUserId", g.granteeUserId)
                    put("granteeDisplayName", g.granteeDisplayName)
                    put("status", g.status)
                    put("allowWallpaper", g.allowWallpaper)
                    put("wallpaperTarget", g.wallpaperTarget)
                    put("allowHomeStickies", g.allowHomeStickies)
                    put("linkedPaneId", g.linkedPaneId)
                }
            )
        }
        saveTrustGrantsJson(arr.toString())
    }

    fun getLastAppliedSeq(paneId: String): Long {
        val raw = prefs.getString(KEY_LAST_APPLIED_SEQ_MAP, null) ?: return 0L
        return try {
            JSONObject(raw).optLong(paneId, 0L)
        } catch (_: Exception) {
            0L
        }
    }

    fun getLastAppliedSyncMarker(paneId: String): String? {
        val raw = prefs.getString(KEY_LAST_APPLIED_SYNC_MARKER_MAP, null) ?: return null
        return try {
            JSONObject(raw).optString(paneId, "").takeIf { it.isNotBlank() }
        } catch (_: Exception) {
            null
        }
    }

    fun recordAppliedSeq(
        paneId: String,
        seq: Long,
        appliedWallpaper: Boolean,
        syncMarker: String? = null,
    ) {
        val obj = try {
            JSONObject(prefs.getString(KEY_LAST_APPLIED_SEQ_MAP, "{}") ?: "{}")
        } catch (_: Exception) {
            JSONObject()
        }
        obj.put(paneId, seq)
        val editor = prefs.edit()
            .putString(KEY_LAST_APPLIED_SEQ_MAP, obj.toString())
            .putLong(KEY_LAST_SYNC_AT, System.currentTimeMillis())
            .remove(KEY_LAST_SYNC_ERROR)
        if (!syncMarker.isNullOrBlank()) {
            val markers = try {
                JSONObject(prefs.getString(KEY_LAST_APPLIED_SYNC_MARKER_MAP, "{}") ?: "{}")
            } catch (_: Exception) {
                JSONObject()
            }
            markers.put(paneId, syncMarker)
            editor.putString(KEY_LAST_APPLIED_SYNC_MARKER_MAP, markers.toString())
        }
        if (appliedWallpaper) {
            editor.putString(KEY_LAST_WALLPAPER_PANE_ID, paneId)
            editor.putLong(KEY_LAST_WALLPAPER_SEQ, seq)
        }
        editor.commit()
    }

    fun hasAppliedDeliveryId(deliveryId: String?): Boolean =
        hasIdInRingBuffer(KEY_APPLIED_DELIVERY_IDS_JSON, deliveryId)

    fun recordAppliedDeliveryId(deliveryId: String?) =
        recordIdInRingBuffer(KEY_APPLIED_DELIVERY_IDS_JSON, deliveryId)

    fun hasSupersededDeliveryId(deliveryId: String?): Boolean =
        hasIdInRingBuffer(KEY_SUPERSEDED_DELIVERY_IDS_JSON, deliveryId)

    fun recordSupersededDeliveryId(deliveryId: String?) =
        recordIdInRingBuffer(KEY_SUPERSEDED_DELIVERY_IDS_JSON, deliveryId)

    private fun hasIdInRingBuffer(key: String, deliveryId: String?): Boolean {
        val clean = deliveryId?.trim().orEmpty()
        if (clean.isEmpty()) return false
        val raw = prefs.getString(key, null) ?: return false
        return try {
            val arr = JSONArray(raw)
            for (i in 0 until arr.length()) {
                if (arr.optString(i) == clean) return true
            }
            false
        } catch (_: Exception) {
            false
        }
    }

    private fun recordIdInRingBuffer(key: String, deliveryId: String?) {
        val clean = deliveryId?.trim().orEmpty()
        if (clean.isEmpty()) return
        val existing = mutableListOf<String>()
        val raw = prefs.getString(key, null)
        if (!raw.isNullOrBlank()) {
            runCatching {
                val arr = JSONArray(raw)
                for (i in 0 until arr.length()) {
                    val v = arr.optString(i).trim()
                    if (v.isNotEmpty() && v != clean) existing.add(v)
                }
            }
        }
        existing.add(clean)
        val trimmed = if (existing.size > MAX_APPLIED_DELIVERY_IDS) {
            existing.takeLast(MAX_APPLIED_DELIVERY_IDS)
        } else {
            existing
        }
        val out = JSONArray()
        trimmed.forEach { out.put(it) }
        prefs.edit().putString(key, out.toString()).commit()
    }

    fun recordFcmDeprioritized() {
        val nextCount = prefs.getInt(KEY_FCM_DEPRIORITIZED_COUNT, 0) + 1
        prefs.edit()
            .putInt(KEY_FCM_DEPRIORITIZED_COUNT, nextCount)
            .putLong(KEY_FCM_LAST_DEPRIORITIZED_AT, System.currentTimeMillis())
            .apply()
    }

    fun getFcmDeprioritizedCount(): Int = prefs.getInt(KEY_FCM_DEPRIORITIZED_COUNT, 0)

    fun recordSyncError(message: String) {
        prefs.edit()
            .putString(KEY_LAST_SYNC_ERROR, message.take(280))
            .putLong(KEY_LAST_SYNC_AT, System.currentTimeMillis())
            .apply()
    }

    fun getLastSyncAt(): Long = prefs.getLong(KEY_LAST_SYNC_AT, 0L)
    fun getLastSyncError(): String? = prefs.getString(KEY_LAST_SYNC_ERROR, null)
    fun getLastWallpaperPaneId(): String? = prefs.getString(KEY_LAST_WALLPAPER_PANE_ID, null)
    fun getLastWallpaperSeq(): Long = prefs.getLong(KEY_LAST_WALLPAPER_SEQ, 0L)
    fun getActiveWidgetPaneId(): String? = prefs.getString(KEY_ACTIVE_WIDGET_PANE_ID, null)

    private fun sanitizeFileKey(id: String): String =
        id.filter { it.isLetterOrDigit() || it == '-' || it == '_' }.take(64).ifEmpty { "default" }

    fun saveWidgetSurfaceJson(paneId: String, surfaceJson: String) {
        val file = File(surfacesDir, "widget_latest.json")
        writeBytesAtomically(file, surfaceJson.toByteArray(Charsets.UTF_8))
        prefs.edit().putString(KEY_ACTIVE_WIDGET_PANE_ID, paneId).commit()
    }

    fun loadWidgetSurfaceJson(): String? {
        val file = File(surfacesDir, "widget_latest.json")
        return if (file.exists()) file.readText(Charsets.UTF_8) else null
    }

    fun assetFile(assetId: String): File = File(assetsDir, "${sanitizeFileKey(assetId)}.bin")

    fun originalWallpaperFile(assetId: String): File =
        File(originalsDir, "${sanitizeFileKey(assetId)}.bin")

    fun lastAppliedTempFile(): File = File(originalsDir, "last_applied_temp.png")

    fun permanentLocalHomeOriginalFile(): File = File(originalsDir, "permanent_local_home.bin")

    fun permanentLocalLockOriginalFile(): File = File(originalsDir, "permanent_local_lock.bin")

    fun hasValidOriginalFile(path: String?): Boolean {
        if (path.isNullOrBlank()) return false
        val f = File(path)
        if (!f.exists() || !f.isFile || f.length() < 16) return false
        return try {
            val header = ByteArray(16)
            val read = f.inputStream().use { it.read(header) }
            read >= 12 && hasValidImageMagicBytes(header)
        } catch (_: Exception) {
            false
        }
    }

    private fun validateImageBytesDecodable(bytes: ByteArray): Boolean {
        if (bytes.size < 16 || bytes.size > MAX_ASSET_BYTES) return false
        if (!hasValidImageMagicBytes(bytes)) return false
        return try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            bounds.outWidth > 0 && bounds.outHeight > 0
        } catch (_: Throwable) {
            false
        }
    }

    fun saveNamedOriginalBytes(fileName: String, bytes: ByteArray): File? {
        if (!validateImageBytesDecodable(bytes)) return null
        val target = File(originalsDir, fileName)
        return if (writeBytesAtomically(target, bytes)) target else null
    }

    fun saveNamedOriginalFromStream(fileName: String, input: InputStream): File? {
        val target = File(originalsDir, fileName)
        return if (writeImageStreamAtomically(target, input, minBytes = 16)) target else null
    }

    fun hasCachedOriginalWallpaper(assetId: String): Boolean {
        val f = originalWallpaperFile(assetId)
        return hasValidOriginalFile(f.absolutePath)
    }

    fun saveOriginalWallpaperBytes(assetId: String, bytes: ByteArray): Boolean {
        if (!validateImageBytesDecodable(bytes)) return false
        if (!writeBytesAtomically(originalWallpaperFile(assetId), bytes)) return false
        prefs.edit().putString(KEY_LATEST_ORIGINAL_ASSET_ID, assetId).commit()
        return true
    }

    fun saveOriginalWallpaperFromStream(assetId: String, input: InputStream): Boolean =
        saveOriginalWallpaperFromStreamVerified(assetId, input)

    fun saveOriginalWallpaperFromStreamVerified(
        assetId: String,
        input: InputStream,
        expectedContentLength: Long = -1L,
        expectedSha256: String? = null,
        updateLatestPointer: Boolean = true,
    ): Boolean {
        if (
            !writeImageStreamAtomically(
                target = originalWallpaperFile(assetId),
                input = input,
                minBytes = 16,
                expectedContentLength = expectedContentLength,
                expectedSha256 = expectedSha256,
            )
        ) {
            return false
        }
        if (updateLatestPointer) {
            prefs.edit().putString(KEY_LATEST_ORIGINAL_ASSET_ID, assetId).commit()
        }
        return true
    }

    fun setLatestOriginalAssetId(assetId: String) {
        if (assetId.isNotBlank()) {
            prefs.edit().putString(KEY_LATEST_ORIGINAL_ASSET_ID, assetId).commit()
        }
    }

    fun enqueueOrphanedLogoutRevocation(
        serverUrl: String,
        refreshToken: String,
        deviceId: String? = getDeviceId(),
        allDevices: Boolean = false,
    ) {
        val srv = serverUrl.trim().trimEnd('/')
        val rt = refreshToken.trim()
        if (srv.isEmpty() || rt.isEmpty()) return
        runCatching {
            pendingLogoutQueue.enqueue(
                PendingLogoutEntry(
                    id = "logout-orphan-${System.currentTimeMillis()}-${UUID.randomUUID().toString().take(8)}",
                    serverUrl = srv,
                    refreshToken = rt,
                    deviceId = deviceId?.trim()?.takeIf { it.length in 8..80 },
                    allDevices = allDevices,
                    createdAtMs = System.currentTimeMillis(),
                ),
            )
        }
    }

    /**
     * Copies a verified file into another local destination using atomic temp-file + rename
     * without loading the full image into heap RAM.
     */
    fun copyFileAtomically(source: File, destination: File): Boolean {
        if (!source.exists() || !source.isFile || source.length() < 16) return false
        return try {
            source.inputStream().use { input ->
                writeImageStreamAtomically(destination, input, minBytes = 16)
            }
        } catch (_: Exception) {
            false
        }
    }

    /**
     * Deletes the temporary applied wallpaper snapshot ONLY after restoration has succeeded.
     * Never deletes original wallpaper backups or user gallery saves.
     */
    fun cleanupLastAppliedTempFile() {
        runCatching {
            val tempFile = lastAppliedTempFile()
            if (tempFile.exists()) {
                tempFile.delete()
            }
        }
    }

    /**
     * Rule 6: When recipient chooses "Keep Permanent", promotes the currently applied temporary
     * wallpaper snapshot to become the new local permanent original backup so future 24h sends
     * restore THIS kept wallpaper instead of the old pre-keep original.
     */
    fun promoteLastAppliedTempToOriginal(
        newOriginalAssetId: String? = null,
        homeApplied: Boolean = true,
        lockApplied: Boolean = true,
    ): Boolean {
        val src = lastAppliedTempFile()
        if (!hasValidOriginalFile(src.absolutePath)) return false
        val homeOk = if (homeApplied) copyFileAtomically(src, permanentLocalHomeOriginalFile()) else true
        val lockOk = if (lockApplied) copyFileAtomically(src, permanentLocalLockOriginalFile()) else true
        if (!homeOk || !lockOk) return false
        if (!newOriginalAssetId.isNullOrBlank()) {
            if (copyFileAtomically(src, originalWallpaperFile(newOriginalAssetId))) {
                prefs.edit().putString(KEY_LATEST_ORIGINAL_ASSET_ID, newOriginalAssetId).commit()
            }
        }
        return true
    }

    fun getLatestOriginalAssetId(): String? =
        prefs.getString(KEY_LATEST_ORIGINAL_ASSET_ID, null)?.takeIf { it.isNotBlank() }

    fun saveActiveTempWallpaper(state: ActiveTempWallpaperState) {
        val obj = JSONObject().apply {
            put("id", state.id)
            put("version", state.version)
            put("paneId", state.paneId)
            put("paneTitle", state.paneTitle)
            put("senderDisplayName", state.senderDisplayName)
            put("revertAtEpochMs", state.revertAtEpochMs)
            put("originalAssetId", state.originalAssetId ?: JSONObject.NULL)
            put("originalWallpaperVersion", state.originalWallpaperVersion)
            put("target", state.target)
            put("keptPermanent", state.keptPermanent)
            put("localOriginalHomePath", state.localOriginalHomePath ?: JSONObject.NULL)
            put("localOriginalLockPath", state.localOriginalLockPath ?: JSONObject.NULL)
            put("homeApplied", state.homeApplied)
            put("lockApplied", state.lockApplied)
            put("lastAppliedTempPath", state.lastAppliedTempPath ?: JSONObject.NULL)
            put("appliedHomeWallpaperId", state.appliedHomeWallpaperId ?: JSONObject.NULL)
            put("appliedLockWallpaperId", state.appliedLockWallpaperId ?: JSONObject.NULL)
            put("deliveryId", state.deliveryId ?: JSONObject.NULL)
            put("appliedAtEpochMs", state.appliedAtEpochMs)
            put("durationMs", state.durationMs)
        }
        prefs.edit().putString(KEY_ACTIVE_TEMP_WALLPAPER_JSON, obj.toString()).commit()
    }

    fun getActiveTempWallpaper(): ActiveTempWallpaperState? {
        val raw = prefs.getString(KEY_ACTIVE_TEMP_WALLPAPER_JSON, null) ?: return null
        return try {
            val obj = JSONObject(raw)
            val id = obj.optString("id", "").trim()
            if (id.isEmpty()) return null
            fun optNullStr(k: String): String? =
                if (obj.has(k) && !obj.isNull(k)) obj.optString(k, "").ifBlank { null } else null
            fun optNullInt(k: String): Int? =
                if (obj.has(k) && !obj.isNull(k)) obj.optInt(k, 0).takeIf { it > 0 } else null
            ActiveTempWallpaperState(
                id = id,
                version = obj.optLong("version", 0L),
                paneId = obj.optString("paneId", ""),
                paneTitle = obj.optString("paneTitle", "Shared Pane"),
                senderDisplayName = obj.optString("senderDisplayName", "Friend"),
                revertAtEpochMs = obj.optLong("revertAtEpochMs", 0L),
                originalAssetId = optNullStr("originalAssetId"),
                originalWallpaperVersion = obj.optLong("originalWallpaperVersion", 0L),
                target = obj.optString("target", "both"),
                keptPermanent = obj.optBoolean("keptPermanent", false),
                localOriginalHomePath = optNullStr("localOriginalHomePath"),
                localOriginalLockPath = optNullStr("localOriginalLockPath"),
                homeApplied = obj.optBoolean("homeApplied", true),
                lockApplied = obj.optBoolean("lockApplied", true),
                lastAppliedTempPath = optNullStr("lastAppliedTempPath"),
                appliedHomeWallpaperId = optNullInt("appliedHomeWallpaperId"),
                appliedLockWallpaperId = optNullInt("appliedLockWallpaperId"),
                deliveryId = optNullStr("deliveryId"),
                appliedAtEpochMs = obj.optLong("appliedAtEpochMs", 0L),
                durationMs = obj.optLong("durationMs", 86_400_000L),
            )
        } catch (_: Exception) {
            null
        }
    }

    fun clearActiveTempWallpaper(expectedId: String? = null) {
        if (!expectedId.isNullOrBlank()) {
            val cur = getActiveTempWallpaper()
            if (cur != null && cur.id != expectedId) return
        }
        prefs.edit().remove(KEY_ACTIVE_TEMP_WALLPAPER_JSON).commit()
    }

    fun markActiveTempKeptPermanent(tempId: String) {
        val cur = getActiveTempWallpaper() ?: return
        if (cur.id == tempId) {
            saveActiveTempWallpaper(cur.copy(keptPermanent = true))
        }
    }

    fun savePendingRevertAck(ack: PendingRevertAck) {
        val obj = JSONObject().apply {
            put("tempWallpaperId", ack.tempWallpaperId)
            put("reverted", ack.reverted)
            put("homeRestored", ack.homeRestored)
            put("lockRestored", ack.lockRestored)
            put("errorMessage", ack.errorMessage ?: JSONObject.NULL)
        }
        prefs.edit().putString(KEY_PENDING_REVERT_ACK_JSON, obj.toString()).commit()
    }

    fun savePendingApplyAck(ack: PendingApplyAck) {
        val obj = JSONObject().apply {
            put("paneId", ack.paneId)
            put("appliedSeq", ack.appliedSeq)
            put("syncMarker", ack.syncMarker)
            put("tempWallpaperId", ack.tempWallpaperId ?: JSONObject.NULL)
            put("homeApplied", ack.homeApplied)
            put("lockApplied", ack.lockApplied)
            put("appliedAtIso", ack.appliedAtIso ?: JSONObject.NULL)
        }
        prefs.edit().putString(KEY_PENDING_APPLY_ACK_JSON, obj.toString()).commit()
    }

    fun getPendingApplyAck(): PendingApplyAck? {
        val raw = prefs.getString(KEY_PENDING_APPLY_ACK_JSON, null) ?: return null
        return try {
            val obj = JSONObject(raw)
            val paneId = obj.optString("paneId", "").trim()
            if (paneId.isEmpty()) return null
            val tempId = if (obj.has("tempWallpaperId") && !obj.isNull("tempWallpaperId")) {
                obj.optString("tempWallpaperId", "").ifBlank { null }
            } else {
                null
            }
            val appliedAtIso = if (obj.has("appliedAtIso") && !obj.isNull("appliedAtIso")) {
                obj.optString("appliedAtIso", "").ifBlank { null }
            } else {
                null
            }
            PendingApplyAck(
                paneId = paneId,
                appliedSeq = obj.optLong("appliedSeq", 0L),
                syncMarker = obj.optString("syncMarker", ""),
                tempWallpaperId = tempId,
                homeApplied = obj.optBoolean("homeApplied", true),
                lockApplied = obj.optBoolean("lockApplied", false),
                appliedAtIso = appliedAtIso,
            )
        } catch (_: Exception) {
            null
        }
    }

    fun clearPendingApplyAck() {
        prefs.edit().remove(KEY_PENDING_APPLY_ACK_JSON).commit()
    }

    fun getPendingRevertAck(): PendingRevertAck? {
        val raw = prefs.getString(KEY_PENDING_REVERT_ACK_JSON, null) ?: return null
        return try {
            val obj = JSONObject(raw)
            val id = obj.optString("tempWallpaperId", "").trim()
            if (id.isEmpty()) return null
            val err = if (obj.has("errorMessage") && !obj.isNull("errorMessage")) {
                obj.optString("errorMessage", "").ifBlank { null }
            } else {
                null
            }
            PendingRevertAck(
                tempWallpaperId = id,
                reverted = obj.optBoolean("reverted", false),
                homeRestored = obj.optBoolean("homeRestored", false),
                lockRestored = obj.optBoolean("lockRestored", false),
                errorMessage = err,
            )
        } catch (_: Exception) {
            null
        }
    }

    fun clearPendingRevertAck() {
        prefs.edit().remove(KEY_PENDING_REVERT_ACK_JSON).commit()
    }

    fun hasCachedAsset(assetId: String): Boolean {
        val f = assetFile(assetId)
        return f.exists() && f.length() > 8
    }

    fun saveAssetBytes(assetId: String, bytes: ByteArray): Boolean {
        if (bytes.size < 8 || bytes.size > MAX_ASSET_BYTES) return false
        if (!hasValidImageMagicBytes(bytes)) return false
        val target = assetFile(assetId)
        if (!writeBytesAtomically(target, bytes)) return false
        pruneAssetCache()
        return true
    }

    /**
     * Streams an image directly from an HTTP InputStream to a temp file, validating image
     * magic bytes, Content-Length, SHA-256 digest, BitmapFactory decodability, and the 20 MB cap
     * without buffering the whole image in RAM, then atomically renames into place.
     */
    fun saveAssetFromStream(assetId: String, input: InputStream): Boolean =
        saveAssetFromStreamVerified(assetId, input)

    fun saveAssetFromStreamVerified(
        assetId: String,
        input: InputStream,
        expectedContentLength: Long = -1L,
        expectedSha256: String? = null,
    ): Boolean {
        val target = assetFile(assetId)
        if (
            !writeImageStreamAtomically(
                target = target,
                input = input,
                minBytes = 8,
                expectedContentLength = expectedContentLength,
                expectedSha256 = expectedSha256,
            )
        ) {
            return false
        }
        pruneAssetCache()
        return true
    }

    fun writeBytesAtomically(target: File, bytes: ByteArray): Boolean {
        val parent = target.parentFile ?: return false
        parent.mkdirs()
        val tmp = File(parent, "${target.name}.${UUID.randomUUID()}.tmp")
        return try {
            FileOutputStream(tmp).use { fos ->
                fos.write(bytes)
                fos.flush()
                runCatching { fos.fd.sync() }
            }
            if (target.exists() && !tmp.renameTo(target)) {
                target.delete()
                if (!tmp.renameTo(target)) {
                    tmp.delete()
                    return false
                }
            } else if (!target.exists() && !tmp.renameTo(target)) {
                tmp.delete()
                return false
            }
            true
        } catch (io: java.io.IOException) {
            runCatching { tmp.delete() }
            // Propagate mid-stream network/IO drops so callers retry instead of misclassifying as corrupt!
            throw io
        } catch (_: Exception) {
            runCatching { tmp.delete() }
            false
        }
    }

    private fun verifyImageDecodeBounds(file: File): Boolean {
        return try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(file.absolutePath, bounds)
            bounds.outWidth > 0 && bounds.outHeight > 0
        } catch (_: Throwable) {
            false
        }
    }

    private fun writeImageStreamAtomically(
        target: File,
        input: InputStream,
        minBytes: Int,
        expectedContentLength: Long = -1L,
        expectedSha256: String? = null,
        verifyDecodeBounds: Boolean = true,
    ): Boolean {
        val parent = target.parentFile ?: return false
        parent.mkdirs()
        val tmp = File(parent, "${target.name}.${UUID.randomUUID()}.tmp")
        return try {
            val header = ByteArray(16)
            var headerFilled = 0
            var totalBytes = 0L
            val buf = ByteArray(STREAM_BUFFER_BYTES)
            val digest = MessageDigest.getInstance("SHA-256")

            FileOutputStream(tmp).use { fos ->
                while (true) {
                    val read = input.read(buf)
                    if (read <= 0) break
                    totalBytes += read
                    if (totalBytes > MAX_ASSET_BYTES) {
                        throw IllegalArgumentException("Image exceeds maximum allowed size")
                    }
                    if (headerFilled < header.size) {
                        val copyLen = minOf(read, header.size - headerFilled)
                        System.arraycopy(buf, 0, header, headerFilled, copyLen)
                        headerFilled += copyLen
                    }
                    digest.update(buf, 0, read)
                    fos.write(buf, 0, read)
                }
                fos.flush()
                runCatching { fos.fd.sync() }
            }

            val actualSha256 = digest.digest().joinToString("") { "%02x".format(it) }
            if (totalBytes < minBytes || headerFilled < 4 || PanePolicy.detectImageFormat(header, headerFilled) == null) {
                runCatching { tmp.delete() }
                return false
            }
            if (
                !PanePolicy.verifyStreamDigestAndLength(
                    actualBytes = totalBytes,
                    expectedContentLength = expectedContentLength,
                    actualSha256Hex = actualSha256,
                    expectedSha256Hex = expectedSha256,
                )
            ) {
                runCatching { tmp.delete() }
                return false
            }
            if (verifyDecodeBounds && !verifyImageDecodeBounds(tmp)) {
                runCatching { tmp.delete() }
                return false
            }
            if (target.exists() && !tmp.renameTo(target)) {
                target.delete()
                if (!tmp.renameTo(target)) {
                    runCatching { tmp.delete() }
                    return false
                }
            } else if (!target.exists() && !tmp.renameTo(target)) {
                runCatching { tmp.delete() }
                return false
            }
            true
        } catch (io: java.io.IOException) {
            runCatching { tmp.delete() }
            // Propagate mid-stream network/IO drops so callers retry instead of misclassifying as corrupt!
            throw io
        } catch (_: Exception) {
            runCatching { tmp.delete() }
            false
        }
    }

    /**
     * Decodes a cached image asset safely with strict power-of-two `inSampleSize` downsampling
     * and an OOM retry fallback so high-resolution phone photos never crash background workers.
     */
    fun decodeAssetBitmap(assetId: String, maxDimensionPx: Int): Bitmap? {
        val file = assetFile(assetId)
        if (!file.exists()) return null
        return try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(file.absolutePath, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

            val sample = PanePolicy.computeStrictDecodeInSampleSize(
                srcWidth = bounds.outWidth,
                srcHeight = bounds.outHeight,
                maxDimensionPx = maxDimensionPx,
            )
            val opts = BitmapFactory.Options().apply {
                inSampleSize = sample
                inPreferredConfig = Bitmap.Config.ARGB_8888
            }
            try {
                BitmapFactory.decodeFile(file.absolutePath, opts)
            } catch (_: OutOfMemoryError) {
                val retryOpts = BitmapFactory.Options().apply {
                    inSampleSize = sample * 2
                    inPreferredConfig = Bitmap.Config.RGB_565
                }
                runCatching { BitmapFactory.decodeFile(file.absolutePath, retryOpts) }.getOrNull()
            }
        } catch (_: Exception) {
            null
        }
    }

    fun loadAssetsMap(assetIds: List<String>, maxDimensionPx: Int): Map<String, Bitmap> {
        val map = LinkedHashMap<String, Bitmap>()
        for (id in assetIds) {
            val bmp = decodeAssetBitmap(id, maxDimensionPx)
            if (bmp != null) {
                map[id] = bmp
            }
        }
        return map
    }

    private fun hasValidImageMagicBytes(b: ByteArray): Boolean {
        // PNG
        if (b[0] == 0x89.toByte() && b[1] == 0x50.toByte() && b[2] == 0x4E.toByte() && b[3] == 0x47.toByte()) {
            return true
        }
        // JPEG
        if (b[0] == 0xFF.toByte() && b[1] == 0xD8.toByte() && b[2] == 0xFF.toByte()) {
            return true
        }
        // WebP (RIFF....WEBP)
        if (b.size >= 12 &&
            b[0] == 'R'.code.toByte() && b[1] == 'I'.code.toByte() &&
            b[2] == 'F'.code.toByte() && b[3] == 'F'.code.toByte() &&
            b[8] == 'W'.code.toByte() && b[9] == 'E'.code.toByte() &&
            b[10] == 'B'.code.toByte() && b[11] == 'P'.code.toByte()
        ) {
            return true
        }
        return false
    }

    private fun pruneAssetCache() {
        val files = assetsDir.listFiles() ?: return
        if (files.size <= MAX_CACHED_ASSETS) return
        files.sortedBy { it.lastModified() }
            .take(files.size - MAX_CACHED_ASSETS)
            .forEach { runCatching { it.delete() } }
    }
}
