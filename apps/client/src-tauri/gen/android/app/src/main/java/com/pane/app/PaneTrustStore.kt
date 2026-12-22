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
    tokenCipher: PaneTokenCipher = AndroidKeystoreTokenCipher(),
) {
    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val tokenVault = PaneTokenVault(SharedPrefsSyncKeyValueStore(prefs), tokenCipher)

    private val cacheRoot = File(appContext.filesDir, "pane_cache").apply { mkdirs() }
    private val assetsDir = File(cacheRoot, "assets").apply { mkdirs() }
    private val surfacesDir = File(cacheRoot, "surfaces").apply { mkdirs() }
    private val originalsDir = File(cacheRoot, "originals").apply { mkdirs() }

    companion object {
        private const val PREFS_NAME = "pane_native_sync_store"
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
        private const val MAX_ASSET_BYTES = 20 * 1024 * 1024 // 20 MB cap
        private const val MAX_CACHED_ASSETS = 60
        private const val STREAM_BUFFER_BYTES = 16 * 1024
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
        val existingUserId = getUserId()
        val existingAccess = getAccessToken()
        val existingRefresh = getRefreshToken()
        val preserveWorkerRotatedTokens = PanePolicy.shouldPreserveWorkerRotatedTokens(
            incomingAccessToken = accessToken,
            incomingRefreshToken = refreshToken,
            incomingUserId = userId,
            existingUserId = existingUserId,
            existingAccessToken = existingAccess,
            existingRefreshToken = existingRefresh,
            wasRotatedByWorker = wasTokensRotatedByWorker(),
            allowOverwriteWorkerRotated = allowOverwriteWorkerRotated,
        )

        if (accessToken == null) {
            tokenVault.clearTokens()
        } else if (!preserveWorkerRotatedTokens) {
            tokenVault.saveTokens(accessToken, refreshToken)
        }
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
        if (!preserveWorkerRotatedTokens) {
            editor.putBoolean(KEY_TOKENS_ROTATED_BY_WORKER, false)
        }
        if (userId == null) editor.remove(KEY_USER_ID) else editor.putString(KEY_USER_ID, userId)
        if (debounceMs != null) {
            editor.putLong(KEY_DEBOUNCE_MS, PanePolicy.clampDebounceMs(debounceMs))
        }
        editor.apply()
    }

    fun clearWorkerRotatedFlag() {
        prefs.edit().putBoolean(KEY_TOKENS_ROTATED_BY_WORKER, false).apply()
    }

    fun saveSecureTokensOnly(accessToken: String, refreshToken: String): Boolean {
        val ok = tokenVault.saveTokens(accessToken, refreshToken)
        prefs.edit().putBoolean(KEY_TOKENS_ROTATED_BY_WORKER, false).apply()
        return ok
    }

    fun loadSecureTokensDetailed(): VaultLoadResult = tokenVault.loadTokens()

    fun clearTokensOnly() {
        tokenVault.clearTokens()
        prefs.edit().putBoolean(KEY_TOKENS_ROTATED_BY_WORKER, false).apply()
    }

    fun updateTokens(accessToken: String, refreshToken: String) {
        tokenVault.saveTokens(accessToken, refreshToken)
        prefs.edit()
            .putBoolean(KEY_TOKENS_ROTATED_BY_WORKER, true)
            .apply()
    }

    fun wasTokensRotatedByWorker(): Boolean = prefs.getBoolean(KEY_TOKENS_ROTATED_BY_WORKER, false)

    fun clearSession() {
        tokenVault.clearTokens()
        prefs.edit()
            .putBoolean(KEY_TOKENS_ROTATED_BY_WORKER, false)
            .remove(KEY_USER_ID)
            .remove(KEY_TRUST_GRANTS_JSON)
            .remove(KEY_FCM_TOKEN_SYNCED_KEY)
            .remove(KEY_LAST_APPLIED_SYNC_MARKER_MAP)
            .putBoolean(KEY_LAN_SERVICE_ENABLED, false)
            .apply()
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
    fun getOrCreateStableDeviceId(preferredId: String? = null): String {
        val existing = getDeviceId()
        if (!existing.isNullOrBlank() && existing.startsWith("dev-and-") && existing.length >= 12) {
            return existing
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
        prefs.edit().putString(KEY_DEVICE_ID, derived).apply()
        return derived
    }

    fun getUserId(): String? = prefs.getString(KEY_USER_ID, null)?.takeIf { it.isNotBlank() }

    fun getAccessToken(): String? {
        val result = tokenVault.loadTokens()
        if ((result.corrupted || result.temporarilyUnavailable) && !result.error.isNullOrBlank()) {
            recordSyncError("Secure token storage error: ${result.error}")
        }
        return result.tokens?.accessToken
    }

    fun getRefreshToken(): String? {
        val result = tokenVault.loadTokens()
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
        file.writeText(surfaceJson, Charsets.UTF_8)
        prefs.edit().putString(KEY_ACTIVE_WIDGET_PANE_ID, paneId).apply()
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

    fun saveNamedOriginalBytes(fileName: String, bytes: ByteArray): File? {
        if (bytes.size < 16 || bytes.size > MAX_ASSET_BYTES) return null
        if (!hasValidImageMagicBytes(bytes)) return null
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
        if (bytes.size < 16 || bytes.size > MAX_ASSET_BYTES) return false
        if (!hasValidImageMagicBytes(bytes)) return false
        if (!writeBytesAtomically(originalWallpaperFile(assetId), bytes)) return false
        prefs.edit().putString(KEY_LATEST_ORIGINAL_ASSET_ID, assetId).commit()
        return true
    }

    fun saveOriginalWallpaperFromStream(assetId: String, input: InputStream): Boolean {
        if (!writeImageStreamAtomically(originalWallpaperFile(assetId), input, minBytes = 16)) {
            return false
        }
        prefs.edit().putString(KEY_LATEST_ORIGINAL_ASSET_ID, assetId).commit()
        return true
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
    fun promoteLastAppliedTempToOriginal(newOriginalAssetId: String? = null): Boolean {
        val src = lastAppliedTempFile()
        if (!hasValidOriginalFile(src.absolutePath)) return false
        val homeOk = copyFileAtomically(src, permanentLocalHomeOriginalFile())
        val lockOk = copyFileAtomically(src, permanentLocalLockOriginalFile())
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
            PendingApplyAck(
                paneId = paneId,
                appliedSeq = obj.optLong("appliedSeq", 0L),
                syncMarker = obj.optString("syncMarker", ""),
                tempWallpaperId = tempId,
                homeApplied = obj.optBoolean("homeApplied", true),
                lockApplied = obj.optBoolean("lockApplied", false),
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
     * magic bytes and the 20 MB cap without buffering the whole image in RAM, then atomically
     * renames into place.
     */
    fun saveAssetFromStream(assetId: String, input: InputStream): Boolean {
        val target = assetFile(assetId)
        if (!writeImageStreamAtomically(target, input, minBytes = 8)) return false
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
        } catch (_: Exception) {
            runCatching { tmp.delete() }
            false
        }
    }

    private fun writeImageStreamAtomically(
        target: File,
        input: InputStream,
        minBytes: Int,
    ): Boolean {
        val parent = target.parentFile ?: return false
        parent.mkdirs()
        val tmp = File(parent, "${target.name}.${UUID.randomUUID()}.tmp")
        return try {
            val header = ByteArray(16)
            var headerFilled = 0
            var totalBytes = 0L
            val buf = ByteArray(STREAM_BUFFER_BYTES)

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
                    fos.write(buf, 0, read)
                }
                fos.flush()
                runCatching { fos.fd.sync() }
            }

            if (totalBytes < minBytes || headerFilled < 4 || PanePolicy.detectImageFormat(header, headerFilled) == null) {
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
        } catch (_: Exception) {
            runCatching { tmp.delete() }
            false
        }
    }

    /**
     * Decodes a cached image asset safely with `inSampleSize` downsampling so high-resolution
     * phone photos never cause an OutOfMemoryError inside background workers or AppWidgetProvider.
     */
    fun decodeAssetBitmap(assetId: String, maxDimensionPx: Int): Bitmap? {
        val file = assetFile(assetId)
        if (!file.exists()) return null
        return try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeFile(file.absolutePath, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

            var sample = 1
            val largest = max(bounds.outWidth, bounds.outHeight)
            while (largest / (sample * 2) >= maxDimensionPx) {
                sample *= 2
            }
            val opts = BitmapFactory.Options().apply {
                inSampleSize = sample
                inPreferredConfig = Bitmap.Config.ARGB_8888
            }
            BitmapFactory.decodeFile(file.absolutePath, opts)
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
