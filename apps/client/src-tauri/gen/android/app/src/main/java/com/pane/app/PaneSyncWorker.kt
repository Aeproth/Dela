package com.pane.app

import android.content.Context
import android.content.pm.ServiceInfo
import android.os.Build
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.ForegroundInfo
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.io.InputStream
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

internal enum class SyncOutcome {
    SUCCESS,
    RETRY,
    FAILURE,
}

/**
 * Battery-friendly, low-latency, offline-resilient sync pipeline for Android's native
 * WallpaperManager and Sticky Board Home Screen Widget.
 *
 * Key design properties:
 * - Event-driven (~1s on normal networks): immediate FCM/WS wakeups run `runSyncPipeline`
 *   directly on an IO coroutine and fall back to expedited WorkManager (`NetworkType.CONNECTED`)
 *   whenever offline or encountering transient errors — zero periodic polling, zero lost updates.
 * - Parallelizes `/api/trust-grants` + `/api/devices/:id/pending-sync` and image asset fetches.
 * - Fetches `/api/panes/:id/surface` ONCE per pending pane, deriving the lightweight Sticky Board
 *   Widget document locally and refreshing Home Screen sticky widgets BEFORE applying WallpaperManager.
 * - Re-verifies persistent one-time trust grants before applying any remote change and deduplicates
 *   overlapping wakeups via `syncMutex` + monotonic `syncMarker`.
 */
class PaneSyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    companion object {
        const val UNIQUE_SYNC_WORK_NAME = "pane_surface_sync_work"
        const val INPUT_PANE_ID = "pane_id"
        private const val EXPEDITED_NOTIFICATION_ID = 4402
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
        private val authRefreshLock = Any()

        private val httpClient: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(20, TimeUnit.SECONDS)
                .writeTimeout(15, TimeUnit.SECONDS)
                .build()
        }

        fun scheduleDebouncedSync(
            context: Context,
            delayMs: Long = PanePolicy.DEFAULT_DEBOUNCE_MS,
            paneId: String? = null,
            immediate: Boolean = false,
        ) {
            val effectiveDelay = if (immediate) 0L else PanePolicy.clampDebounceMs(delayMs)
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()

            val data = Data.Builder()
                .apply {
                    if (!paneId.isNullOrBlank()) putString(INPUT_PANE_ID, paneId)
                }
                .build()

            val builder = OneTimeWorkRequestBuilder<PaneSyncWorker>()
                .setConstraints(constraints)
                .setInputData(data)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)

            if (immediate) {
                // WorkManager forbids combining setExpedited with setInitialDelay(>0)
                builder.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            } else {
                builder.setInitialDelay(effectiveDelay, TimeUnit.MILLISECONDS)
            }

            // For immediate wakeups (FCM Send Pane), use APPEND_OR_REPLACE so an in-flight
            // wallpaper apply is NEVER cancelled mid-stream; the newer update runs cleanly next.
            val workPolicy = if (immediate) {
                ExistingWorkPolicy.APPEND_OR_REPLACE
            } else {
                ExistingWorkPolicy.REPLACE
            }

            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                UNIQUE_SYNC_WORK_NAME,
                workPolicy,
                builder.build(),
            )
        }

        fun cancelPendingSync(context: Context) {
            WorkManager.getInstance(context.applicationContext)
                .cancelUniqueWork(UNIQUE_SYNC_WORK_NAME)
        }

        fun ensureAssetsCached(
            store: PaneTrustStore,
            serverUrl: String,
            assetIds: List<String>,
        ) {
            for (assetId in assetIds) {
                if (assetId.isBlank() || store.hasCachedAsset(assetId)) continue
                val encoded = URLEncoder.encode(assetId, "UTF-8")
                authedDownloadStream(store, serverUrl, "/api/assets/$encoded") { stream ->
                    store.saveAssetFromStream(assetId, stream)
                }
            }
        }

        suspend fun ensureAssetsCachedParallel(
            store: PaneTrustStore,
            serverUrl: String,
            assetIds: List<String>,
        ) {
            val missing = assetIds.distinct().filter { it.isNotBlank() && !store.hasCachedAsset(it) }
            if (missing.isEmpty()) return
            if (missing.size == 1) {
                val assetId = missing[0]
                withContext(Dispatchers.IO) {
                    val encoded = URLEncoder.encode(assetId, "UTF-8")
                    authedDownloadStream(store, serverUrl, "/api/assets/$encoded") { stream ->
                        store.saveAssetFromStream(assetId, stream)
                    }
                }
                return
            }
            // Fetch up to 3 uncached image assets concurrently using streaming file I/O
            for (batch in missing.chunked(3)) {
                coroutineScope {
                    batch.map { assetId ->
                        async(Dispatchers.IO) {
                            val encoded = URLEncoder.encode(assetId, "UTF-8")
                            authedDownloadStream(store, serverUrl, "/api/assets/$encoded") { stream ->
                                store.saveAssetFromStream(assetId, stream)
                            }
                        }
                    }.awaitAll()
                }
            }
        }

        data class AuthRefreshOutcome(
            val refreshed: Boolean,
            val authRejected: Boolean,
            val accessToken: String? = null,
            val refreshToken: String? = null,
            val error: String? = null,
        )

        internal fun refreshAuthTokensDetailed(
            store: PaneTrustStore,
            serverUrl: String,
            failedAccessToken: String? = null,
            failedRefreshToken: String? = null,
        ): AuthRefreshOutcome = synchronized(authRefreshLock) {
            val currentAccess = store.getAccessToken()
            val currentRefresh = store.getRefreshToken()
            if (!currentAccess.isNullOrBlank() && !currentRefresh.isNullOrBlank()) {
                val accessAlreadyRotated =
                    !failedAccessToken.isNullOrBlank() && currentAccess != failedAccessToken
                val refreshAlreadyRotated =
                    !failedRefreshToken.isNullOrBlank() && currentRefresh != failedRefreshToken
                if (accessAlreadyRotated || refreshAlreadyRotated) {
                    // Another runtime or worker already rotated tokens cleanly under the lock.
                    return@synchronized AuthRefreshOutcome(
                        refreshed = true,
                        authRejected = false,
                        accessToken = currentAccess,
                        refreshToken = currentRefresh,
                    )
                }
            }
            val refresh = currentRefresh
                ?: return@synchronized AuthRefreshOutcome(
                    refreshed = false,
                    authRejected = true,
                    error = "No refresh token available",
                )
            val normalizedBase = serverUrl.trim().trimEnd('/')
            if (normalizedBase.isBlank() || !PanePolicy.isAllowedServerUrl(normalizedBase)) {
                return@synchronized AuthRefreshOutcome(
                    refreshed = false,
                    authRejected = false,
                    error = "Invalid server URL for token refresh",
                )
            }
            val bodyJson = JSONObject().put("refreshToken", refresh).toString()
            val req = Request.Builder()
                .url("$normalizedBase/api/auth/refresh")
                .post(bodyJson.toRequestBody(JSON_MEDIA))
                .build()
            return@synchronized try {
                httpClient.newCall(req).execute().use { resp ->
                    if (!resp.isSuccessful) {
                        val rejected = resp.code == 400 || resp.code == 401 || resp.code == 403
                        if (rejected) {
                            store.clearTokensOnly()
                        }
                        return@use AuthRefreshOutcome(
                            refreshed = false,
                            authRejected = rejected,
                            error = "Refresh failed (${resp.code})",
                        )
                    }
                    val payload = JSONObject(resp.body?.string() ?: return@use AuthRefreshOutcome(
                        refreshed = false,
                        authRejected = false,
                        error = "Empty refresh response",
                    ))
                    val tokens = payload.optJSONObject("tokens") ?: return@use AuthRefreshOutcome(
                        refreshed = false,
                        authRejected = false,
                        error = "Missing tokens in refresh response",
                    )
                    val nextAccess = tokens.optString("accessToken", "")
                    val nextRefresh = tokens.optString("refreshToken", "")
                    if (nextAccess.isNotBlank() && nextRefresh.isNotBlank()) {
                        store.updateTokens(nextAccess, nextRefresh)
                        AuthRefreshOutcome(
                            refreshed = true,
                            authRejected = false,
                            accessToken = nextAccess,
                            refreshToken = nextRefresh,
                        )
                    } else {
                        AuthRefreshOutcome(
                            refreshed = false,
                            authRejected = false,
                            error = "Blank rotated tokens",
                        )
                    }
                }
            } catch (err: Exception) {
                AuthRefreshOutcome(
                    refreshed = false,
                    authRejected = false,
                    error = err.message ?: "Network error during token refresh",
                )
            }
        }

        internal fun refreshAuthTokens(
            store: PaneTrustStore,
            serverUrl: String,
            failedAccessToken: String? = null,
        ): Boolean = refreshAuthTokensDetailed(
            store = store,
            serverUrl = serverUrl,
            failedAccessToken = failedAccessToken,
            failedRefreshToken = null,
        ).refreshed

        fun authedGetString(
            store: PaneTrustStore,
            serverUrl: String,
            path: String,
            allowRetry: Boolean = true,
        ): Pair<Int, String?> {
            val token = store.getAccessToken() ?: return 401 to null
            val req = Request.Builder()
                .url("$serverUrl$path")
                .header("Authorization", "Bearer $token")
                .get()
                .build()

            httpClient.newCall(req).execute().use { resp ->
                if (resp.code == 401 && allowRetry && refreshAuthTokens(store, serverUrl, token)) {
                    return authedGetString(store, serverUrl, path, allowRetry = false)
                }
                return resp.code to resp.body?.string()
            }
        }

        /**
         * Streams an authenticated binary asset response directly to a consumer (e.g. atomic temp
         * file write in `PaneTrustStore`), avoiding buffering up to 20 MB image arrays in worker RAM.
         */
        fun authedDownloadStream(
            store: PaneTrustStore,
            serverUrl: String,
            path: String,
            allowRetry: Boolean = true,
            consumer: (InputStream) -> Boolean,
        ): Boolean {
            val token = store.getAccessToken() ?: return false
            val req = Request.Builder()
                .url("$serverUrl$path")
                .header("Authorization", "Bearer $token")
                .get()
                .build()

            httpClient.newCall(req).execute().use { resp ->
                if (resp.code == 401 && allowRetry && refreshAuthTokens(store, serverUrl, token)) {
                    return authedDownloadStream(store, serverUrl, path, allowRetry = false, consumer = consumer)
                }
                if (!resp.isSuccessful) return false
                val body = resp.body ?: return false
                return body.byteStream().use { stream -> consumer(stream) }
            }
        }

        fun authedGetBytes(
            store: PaneTrustStore,
            serverUrl: String,
            path: String,
            allowRetry: Boolean = true,
        ): ByteArray? {
            val token = store.getAccessToken() ?: return null
            val req = Request.Builder()
                .url("$serverUrl$path")
                .header("Authorization", "Bearer $token")
                .get()
                .build()

            httpClient.newCall(req).execute().use { resp ->
                if (resp.code == 401 && allowRetry && refreshAuthTokens(store, serverUrl, token)) {
                    return authedGetBytes(store, serverUrl, path, allowRetry = false)
                }
                if (!resp.isSuccessful) return null
                return resp.body?.bytes()
            }
        }

        fun authedPostJson(
            store: PaneTrustStore,
            serverUrl: String,
            path: String,
            jsonBody: String,
            allowRetry: Boolean = true,
        ): Int = authedPostJsonWithBody(store, serverUrl, path, jsonBody, allowRetry).first

        fun authedPostJsonWithBody(
            store: PaneTrustStore,
            serverUrl: String,
            path: String,
            jsonBody: String,
            allowRetry: Boolean = true,
        ): Pair<Int, String?> {
            val token = store.getAccessToken() ?: return 401 to null
            val req = Request.Builder()
                .url("$serverUrl$path")
                .header("Authorization", "Bearer $token")
                .post(jsonBody.toRequestBody(JSON_MEDIA))
                .build()

            httpClient.newCall(req).execute().use { resp ->
                if (resp.code == 401 && allowRetry && refreshAuthTokens(store, serverUrl, token)) {
                    return authedPostJsonWithBody(store, serverUrl, path, jsonBody, allowRetry = false)
                }
                return resp.code to resp.body?.string()
            }
        }

        internal fun authedPutJson(
            store: PaneTrustStore,
            serverUrl: String,
            path: String,
            jsonBody: String,
            allowRetry: Boolean = true,
        ): Pair<Int, String?> {
            val token = store.getAccessToken() ?: return 401 to null
            val req = Request.Builder()
                .url("$serverUrl$path")
                .header("Authorization", "Bearer $token")
                .put(jsonBody.toRequestBody(JSON_MEDIA))
                .build()

            httpClient.newCall(req).execute().use { resp ->
                if (resp.code == 401 && allowRetry && refreshAuthTokens(store, serverUrl, token)) {
                    return authedPutJson(store, serverUrl, path, jsonBody, allowRetry = false)
                }
                return resp.code to resp.body?.string()
            }
        }

        /**
         * Single unified Android surface sync pipeline shared by immediate high-priority FCM/WS
         * wakeups and WorkManager offline-recovery runs. Serialized by `syncMutex`.
         */
        internal suspend fun runSyncPipeline(context: Context): SyncOutcome = PaneWallpaperStateLock.mutex.withLock {
            val appCtx = context.applicationContext
            val store = PaneTrustStore(appCtx)
            val serverUrl = store.getServerUrl() ?: return@withLock SyncOutcome.SUCCESS
            val deviceId = store.getDeviceId() ?: return@withLock SyncOutcome.SUCCESS
            val tokenLoad = store.loadSecureTokensDetailed()
            if (tokenLoad.temporarilyUnavailable) {
                store.recordSyncError("Android Keystore temporarily unavailable — retrying sync")
                return@withLock SyncOutcome.RETRY
            }
            if (!PanePolicy.isAllowedServerUrl(serverUrl) || tokenLoad.tokens?.accessToken.isNullOrBlank()) {
                return@withLock SyncOutcome.SUCCESS
            }

            try {
                // Flush any offline revert or apply confirmation back to the server first
                if (store.getPendingRevertAck() != null) {
                    runCatching { PaneRevertAckSyncWorker.tryFlushPendingAck(store) }
                }
                if (store.getPendingApplyAck() != null) {
                    runCatching { PaneApplyAckSyncWorker.tryFlushPendingAck(appCtx, store) }
                }

                val encodedDeviceId = URLEncoder.encode(deviceId, "UTF-8")

                // 1 & 2. Fetch authoritative trust grants AND pending-sync list in PARALLEL (saves 1 RTT)
                val (grantsResult, pendingResult) = coroutineScope {
                    val grantsDeferred = async(Dispatchers.IO) {
                        authedGetString(store, serverUrl, "/api/trust-grants")
                    }
                    val pendingDeferred = async(Dispatchers.IO) {
                        authedGetString(store, serverUrl, "/api/devices/$encodedDeviceId/pending-sync")
                    }
                    grantsDeferred.await() to pendingDeferred.await()
                }

                val (grantsCode, grantsBody) = grantsResult
                if (grantsCode == 401) {
                    store.recordSyncError("Session expired — please sign in again in Pane")
                    return@withLock SyncOutcome.FAILURE
                }
                if (grantsCode in 200..299 && !grantsBody.isNullOrBlank()) {
                    store.saveTrustGrantsJson(grantsBody)
                }
                val activeGrants = store.getTrustGrants()

                val (pendingCode, pendingBody) = pendingResult
                if (pendingCode == 401) {
                    store.recordSyncError("Authentication required for sync")
                    return@withLock SyncOutcome.FAILURE
                }
                if (pendingCode !in 200..299 || pendingBody.isNullOrBlank()) {
                    return@withLock if (pendingCode >= 500) SyncOutcome.RETRY else SyncOutcome.SUCCESS
                }

                val pendingItems = SurfaceDocumentParser.parsePendingSyncList(pendingBody)
                if (pendingItems.isEmpty()) {
                    return@withLock SyncOutcome.SUCCESS
                }

                var wallpaperAppliedThisRun = false

                for (item in pendingItems) {
                    // Local defense-in-depth trust check against persistent friend grants
                    val matchedGrant = PanePolicy.isPendingEntryAuthorized(item, deviceId, activeGrants)
                        ?: continue

                    // Skip already-expired deliveries cleanly without overwriting wallpaper
                    if (PanePolicy.isDeliveryExpired(item.expiresAt, System.currentTimeMillis())) {
                        val expiredMarker = PanePolicy.buildSyncMarker(item.currentSeq, item.pendingUpdatedAt)
                        store.recordAppliedSeq(item.paneId, item.currentSeq, appliedWallpaper = false, syncMarker = expiredMarker)
                        continue
                    }

                    val localLastSeq = store.getLastAppliedSeq(item.paneId)
                    val localLastMarker = store.getLastAppliedSyncMarker(item.paneId)
                    if (PanePolicy.isSameSendAlreadyApplied(item, localLastSeq, localLastMarker)) {
                        // Already applied locally (e.g. previous ack dropped) — confirm ack without re-applying!
                        val activeTemp = store.getActiveTempWallpaper()
                        val ackPayload = JSONObject().apply {
                            put("paneId", item.paneId)
                            put("appliedSeq", maxOf(localLastSeq, item.currentSeq))
                            put("status", "synced")
                            if (item.pendingUpdatedAt.isNotBlank()) {
                                put("syncMarker", item.pendingUpdatedAt)
                            }
                            if (!item.tempWallpaperId.isNullOrBlank()) {
                                put("tempWallpaperId", item.tempWallpaperId)
                                put("homeApplied", activeTemp?.homeApplied ?: true)
                                put("lockApplied", activeTemp?.lockApplied ?: false)
                            }
                        }.toString()
                        runCatching {
                            withContext(Dispatchers.IO) {
                                authedPostJson(store, serverUrl, "/api/devices/$encodedDeviceId/sync-ack", ackPayload)
                            }
                        }
                        continue
                    }

                    val wantsWallpaper = item.allowWallpaper && matchedGrant.allowWallpaper && !wallpaperAppliedThisRun
                    val wantsWidget = item.allowHomeStickies && matchedGrant.allowHomeStickies
                    if (!wantsWallpaper && !wantsWidget) {
                        // A newer pending wallpaper already applied earlier in this run -> acknowledge superseded
                        // older wallpaper-only entry so it never overwrites the newer wallpaper on next sync.
                        if (wallpaperAppliedThisRun && item.allowWallpaper) {
                            val supersededMarker = PanePolicy.buildSyncMarker(item.currentSeq, item.pendingUpdatedAt)
                            store.recordAppliedSeq(
                                paneId = item.paneId,
                                seq = item.currentSeq,
                                appliedWallpaper = false,
                                syncMarker = supersededMarker,
                            )
                            val ackPayload = JSONObject().apply {
                                put("paneId", item.paneId)
                                put("appliedSeq", item.currentSeq)
                                put("status", "synced")
                                if (item.pendingUpdatedAt.isNotBlank()) {
                                    put("syncMarker", item.pendingUpdatedAt)
                                }
                            }.toString()
                            runCatching {
                                withContext(Dispatchers.IO) {
                                    authedPostJson(store, serverUrl, "/api/devices/$encodedDeviceId/sync-ack", ackPayload)
                                }
                            }
                        }
                        continue
                    }

                    try {
                        var appliedSeq = item.currentSeq
                        var didWallpaper = false
                        var didHomeApplied = false
                        var didLockApplied = false
                        var wallpaperLockWarning: String? = null
                        var resolvedBaseline: OriginalBaselineResolution? = null
                        var tempBlockedReason: String? = null
                        var lastAppliedTempPath: String? = null
                        val effectiveTarget = matchedGrant.wallpaperTarget.ifBlank { "both" }

                        // Single `/surface` fetch per pending pane (eliminates redundant second RTT)
                        val encPane = URLEncoder.encode(item.paneId, "UTF-8")
                        val requestedTarget = if (wantsWallpaper) "android_wallpaper" else "android_sticky_widget"
                        val (surfCode, surfBody) = withContext(Dispatchers.IO) {
                            authedGetString(
                                store,
                                serverUrl,
                                "/api/panes/$encPane/surface?target=$requestedTarget",
                            )
                        }

                        if (surfCode in 200..299 && !surfBody.isNullOrBlank()) {
                            val doc = SurfaceDocumentParser.parseSurfaceDocument(surfBody)
                            appliedSeq = maxOf(appliedSeq, doc.seq)

                            // A. Update Sticky Board Home Screen Widget FIRST (~50-80ms) so sticky notes
                            // appear immediately without waiting for heavy WallpaperManager bitmap IPC.
                            if (wantsWidget) {
                                val widgetDoc = if (requestedTarget == "android_sticky_widget") {
                                    doc
                                } else {
                                    doc.toStickyWidgetDocument()
                                }
                                val widgetJson = if (requestedTarget == "android_sticky_widget") {
                                    surfBody
                                } else {
                                    SurfaceDocumentParser.deriveStickyWidgetJson(surfBody)
                                }
                                ensureAssetsCachedParallel(store, serverUrl, widgetDoc.referencedAssetIds)
                                store.saveWidgetSurfaceJson(item.paneId, widgetJson)
                                PaneStickyBoardWidgetProvider.refreshAllWidgets(appCtx)
                            }

                            // B. Apply Android Home / Lock Wallpaper via native WallpaperManager
                            if (wantsWallpaper) {
                                val isTemporary = !item.tempWallpaperId.isNullOrBlank()
                                if (isTemporary) {
                                    // Rules 1, 2, 3, 4, 5, 8, 10:
                                    // Verify and LOCK recipient's real original wallpaper backup BEFORE touching WallpaperManager.
                                    val origAssetId = item.originalAssetId
                                    if (!origAssetId.isNullOrBlank() && !store.hasCachedOriginalWallpaper(origAssetId)) {
                                        runCatching {
                                            val encOrig = URLEncoder.encode(origAssetId, "UTF-8")
                                            withContext(Dispatchers.IO) {
                                                authedDownloadStream(store, serverUrl, "/api/assets/$encOrig") { stream ->
                                                    store.saveOriginalWallpaperFromStream(origAssetId, stream)
                                                }
                                            }
                                        }
                                    }

                                    val existingActive = store.getActiveTempWallpaper()
                                    val hasLockedActive = existingActive != null && !existingActive.keptPermanent
                                    val existingHomeValid = store.hasValidOriginalFile(existingActive?.localOriginalHomePath)
                                    val existingLockValid = store.hasValidOriginalFile(existingActive?.localOriginalLockPath)
                                    val serverOrigPath = origAssetId?.let { id ->
                                        store.originalWallpaperFile(id).absolutePath.takeIf { store.hasValidOriginalFile(it) }
                                    }

                                    val freshHomePath: String?
                                    val freshLockPath: String?
                                    if (!hasLockedActive) {
                                        // No temporary wallpaper active: capture real OS Home & Lock wallpapers
                                        // separately where OS permits, falling back to saved/imported original.
                                        val (osHome, osLock) = withContext(Dispatchers.IO) {
                                            PaneWallpaperApplier.captureSystemWallpaperBestEffort(appCtx, store)
                                        }
                                        val localPermHome = store.permanentLocalHomeOriginalFile().absolutePath
                                            .takeIf { store.hasValidOriginalFile(it) }
                                        val localPermLock = store.permanentLocalLockOriginalFile().absolutePath
                                            .takeIf { store.hasValidOriginalFile(it) }
                                        val latestOrigPath = store.getLatestOriginalAssetId()?.let { id ->
                                            store.originalWallpaperFile(id).absolutePath
                                                .takeIf { store.hasValidOriginalFile(it) }
                                        }
                                        freshHomePath = osHome ?: serverOrigPath ?: localPermHome ?: latestOrigPath
                                        freshLockPath = osLock ?: serverOrigPath ?: localPermLock ?: freshHomePath
                                    } else {
                                        // Active temp wallpaper on screen -> NEVER read OS wallpaper (it is a temp image!).
                                        // Only allow server-verified original if user explicitly updated their permanent original.
                                        freshHomePath = serverOrigPath
                                        freshLockPath = serverOrigPath
                                    }

                                    val baseline = PanePolicy.resolveOriginalBaselineForIncomingTemp(
                                        existingActive = existingActive,
                                        existingHomeValid = existingHomeValid,
                                        existingLockValid = existingLockValid,
                                        incomingOriginalAssetId = origAssetId,
                                        incomingOriginalVersion = item.originalWallpaperVersion,
                                        freshHomePath = freshHomePath,
                                        freshLockPath = freshLockPath,
                                    )
                                    if (!baseline.canProceed) {
                                        tempBlockedReason = baseline.blockReason
                                            ?: "Original wallpaper backup is required before applying a 24-hour temporary wallpaper."
                                    } else {
                                        resolvedBaseline = baseline
                                    }
                                } else {
                                    // Permanent friend Pane: if no original backup exists yet and no temporary
                                    // wallpaper is currently on screen, capture the user's real OS wallpaper ONCE
                                    // before overwriting it so Settings -> Restore can always return to it.
                                    // Never overwrite an already-saved original backup with a friend's Pane.
                                    val existingActive = store.getActiveTempWallpaper()
                                    val hasPermBackup = store.hasValidOriginalFile(
                                        store.permanentLocalHomeOriginalFile().absolutePath,
                                    )
                                    if (existingActive == null && !hasPermBackup) {
                                        runCatching {
                                            withContext(Dispatchers.IO) {
                                                PaneWallpaperApplier.captureSystemWallpaperBestEffort(appCtx, store)
                                            }
                                        }
                                    }
                                }

                                if (tempBlockedReason == null) {
                                    ensureAssetsCachedParallel(store, serverUrl, doc.referencedAssetIds)
                                    val snapshotFile = if (isTemporary) store.lastAppliedTempFile() else null
                                    val outcome = PaneWallpaperApplier.renderAndApplySurface(
                                        context = appCtx,
                                        doc = doc,
                                        store = store,
                                        target = effectiveTarget,
                                        snapshotOutFile = snapshotFile,
                                    )
                                    didWallpaper = outcome.applied
                                    didHomeApplied = outcome.homeApplied
                                    didLockApplied = outcome.lockApplied
                                    wallpaperLockWarning = outcome.lockError
                                    wallpaperAppliedThisRun = outcome.applied
                                    if (outcome.applied && snapshotFile != null && store.hasValidOriginalFile(snapshotFile.absolutePath)) {
                                        lastAppliedTempPath = snapshotFile.absolutePath
                                    }
                                }
                            }
                        } else if (surfCode >= 500) {
                            return@withLock SyncOutcome.RETRY
                        }

                        // Rule 8: If original wallpaper backup could not be guaranteed, DO NOT overwrite
                        // the wallpaper and DO NOT start a 24-hour timer — report honestly!
                        if (tempBlockedReason != null) {
                            store.recordSyncError(tempBlockedReason)
                            val blockAck = JSONObject().apply {
                                put("paneId", item.paneId)
                                put("appliedSeq", localLastSeq)
                                put("status", "error")
                                put("errorMessage", tempBlockedReason)
                                if (!item.tempWallpaperId.isNullOrBlank()) {
                                    put("tempWallpaperId", item.tempWallpaperId)
                                    put("homeApplied", false)
                                    put("lockApplied", false)
                                }
                            }.toString()
                            runCatching {
                                withContext(Dispatchers.IO) {
                                    authedPostJson(store, serverUrl, "/api/devices/$encodedDeviceId/sync-ack", blockAck)
                                }
                            }
                            PaneNotificationHelper.showNotification(
                                context = appCtx,
                                title = "Temporary Wallpaper Held Back · ${item.paneTitle}",
                                body = tempBlockedReason,
                                category = "wallpaper",
                                dedupKey = "temp-blocked:${item.tempWallpaperId ?: item.paneId}",
                            )
                            continue
                        }

                        val syncMarker = PanePolicy.buildSyncMarker(appliedSeq, item.pendingUpdatedAt)
                        store.recordAppliedSeq(
                            paneId = item.paneId,
                            seq = appliedSeq,
                            appliedWallpaper = didWallpaper,
                            syncMarker = syncMarker,
                        )

                        // Persist active temporary state & schedule local offline-safe WorkManager revert
                        // IMMEDIATELY after OS apply succeeds (BEFORE network /sync-ack) so a network drop
                        // or process kill can never strand a temporary wallpaper without its revert job!
                        var localTempState: ActiveTempWallpaperState? = null
                        if (didWallpaper && !item.tempWallpaperId.isNullOrBlank()) {
                            val durationMs = item.durationMs.coerceAtLeast(10_000L)
                            val initialRevertAtMs = IsoTimeParser.parseUtcEpochMs(item.expiresAt)
                                ?: (System.currentTimeMillis() + durationMs)
                            val effectiveOrigAssetId = resolvedBaseline?.originalAssetId
                                ?: item.originalAssetId
                                ?: store.getLatestOriginalAssetId()
                            val effectiveOrigVersion = resolvedBaseline?.originalWallpaperVersion
                                ?: item.originalWallpaperVersion
                            val state = ActiveTempWallpaperState(
                                id = item.tempWallpaperId,
                                version = item.tempWallpaperVersion,
                                paneId = item.paneId,
                                paneTitle = item.paneTitle,
                                senderDisplayName = item.granteeDisplayName,
                                revertAtEpochMs = initialRevertAtMs,
                                originalAssetId = effectiveOrigAssetId,
                                originalWallpaperVersion = effectiveOrigVersion,
                                target = effectiveTarget,
                                keptPermanent = false,
                                localOriginalHomePath = resolvedBaseline?.localOriginalHomePath,
                                localOriginalLockPath = resolvedBaseline?.localOriginalLockPath,
                                homeApplied = didHomeApplied,
                                lockApplied = didLockApplied,
                                lastAppliedTempPath = lastAppliedTempPath,
                            )
                            store.saveActiveTempWallpaper(state)
                            PaneWallpaperRevertWorker.scheduleRevertAt(appCtx, state)
                            localTempState = state
                        }

                        // C. Acknowledge completion back to server (`POST /api/devices/:id/sync-ack`)
                        // Server records authoritative `appliedAt` / `revertAt`; if offline or 5xx,
                        // durably queue `PendingApplyAck` to flush upon reconnect without re-applying.
                        val pendingAck = PendingApplyAck(
                            paneId = item.paneId,
                            appliedSeq = appliedSeq,
                            syncMarker = item.pendingUpdatedAt,
                            tempWallpaperId = if (didWallpaper) item.tempWallpaperId else null,
                            homeApplied = didHomeApplied,
                            lockApplied = didLockApplied,
                        )
                        val ackPayload = JSONObject().apply {
                            put("paneId", pendingAck.paneId)
                            put("appliedSeq", pendingAck.appliedSeq)
                            put("status", "synced")
                            if (pendingAck.syncMarker.isNotBlank()) {
                                put("syncMarker", pendingAck.syncMarker)
                            }
                            if (!pendingAck.tempWallpaperId.isNullOrBlank()) {
                                put("tempWallpaperId", pendingAck.tempWallpaperId)
                                put("homeApplied", pendingAck.homeApplied)
                                put("lockApplied", pendingAck.lockApplied)
                            }
                        }.toString()

                        val ackOutcome = runCatching {
                            withContext(Dispatchers.IO) {
                                authedPostJsonWithBody(store, serverUrl, "/api/devices/$encodedDeviceId/sync-ack", ackPayload)
                            }
                        }.getOrNull()

                        if (ackOutcome != null && ackOutcome.first in 200..299) {
                            store.clearPendingApplyAck()
                            val ackRespBody = ackOutcome.second
                            if (localTempState != null && !ackRespBody.isNullOrBlank()) {
                                runCatching {
                                    val ackRoot = JSONObject(ackRespBody)
                                    val tempObj = ackRoot.optJSONObject("temporaryWallpaper")
                                    if (tempObj != null) {
                                        val serverRevertAtMs = IsoTimeParser.parseUtcEpochMs(tempObj.optString("revertAt", ""))
                                        val srvVer = tempObj.optLong("version", 0L)
                                        var updated = localTempState!!
                                        if (serverRevertAtMs != null && serverRevertAtMs > 0L) {
                                            updated = updated.copy(revertAtEpochMs = serverRevertAtMs)
                                        }
                                        if (srvVer > 0L) {
                                            updated = updated.copy(version = srvVer)
                                        }
                                        if (resolvedBaseline?.reusedLockedBaseline != true) {
                                            if (tempObj.has("originalAssetId") && !tempObj.isNull("originalAssetId")) {
                                                val srvOrig = tempObj.optString("originalAssetId", "").ifBlank { null }
                                                if (srvOrig != null) updated = updated.copy(originalAssetId = srvOrig)
                                            }
                                            val srvOrigVer = tempObj.optLong("originalWallpaperVersion", 0L)
                                            if (srvOrigVer > 0L) updated = updated.copy(originalWallpaperVersion = srvOrigVer)
                                        }
                                        store.saveActiveTempWallpaper(updated)
                                        PaneWallpaperRevertWorker.scheduleRevertAt(appCtx, updated)
                                    }
                                }
                            }
                        } else if (didWallpaper) {
                            // Transient offline/5xx after OS apply -> queue ack retry without re-applying
                            store.savePendingApplyAck(pendingAck)
                            PaneApplyAckSyncWorker.schedule(appCtx)
                        }

                        if (didWallpaper) {
                            // User-visible notification on IMPORTANCE_DEFAULT channel (respecting
                            // Android 13+ POST_NOTIFICATIONS permission) helps mitigate FCM
                            // high-priority deprioritization while informing the recipient cleanly.
                            val notifBody = if (wallpaperLockWarning != null) {
                                "${item.granteeDisplayName} updated your Home Screen wallpaper (Lock Screen restricted by OEM/OS)."
                            } else {
                                "${item.granteeDisplayName} updated your wallpaper."
                            }
                            PaneNotificationHelper.showNotification(
                                context = appCtx,
                                title = "Pane",
                                body = notifBody,
                                category = "wallpaper",
                                dedupKey = "wallpaper:${item.paneId}:$syncMarker",
                            )
                        }
                    } catch (applyErr: IOException) {
                        throw applyErr
                    } catch (applyErr: Exception) {
                        val errMsg = (applyErr.message ?: "Failed to render/apply surface").take(260)
                        store.recordSyncError(errMsg)
                        val errAck = JSONObject().apply {
                            put("paneId", item.paneId)
                            put("appliedSeq", localLastSeq)
                            put("status", "error")
                            put("errorMessage", errMsg)
                            if (!item.tempWallpaperId.isNullOrBlank()) {
                                put("tempWallpaperId", item.tempWallpaperId)
                                put("homeApplied", false)
                                put("lockApplied", false)
                            }
                        }.toString()
                        runCatching {
                            withContext(Dispatchers.IO) {
                                authedPostJson(store, serverUrl, "/api/devices/$encodedDeviceId/sync-ack", errAck)
                            }
                        }
                    }
                }

                SyncOutcome.SUCCESS
            } catch (_: IOException) {
                // Transient network/LAN drop — caller/WorkManager retries automatically once connected
                SyncOutcome.RETRY
            } catch (err: Exception) {
                store.recordSyncError(err.message ?: "Unexpected background sync error")
                SyncOutcome.RETRY
            }
        }

        /**
         * Privacy-first authenticated fetch for a single Sticky Note triggered by a metadata-only
         * FCM wakeup (`{ type: 'sticky_note_received', deviceId, noteId }`).
         * - Fetches content securely over HTTPS via `GET /api/sticky-notes/:id` with Bearer auth.
         * - Silently drops `401`/`403`/`404` (signed-out session, blocked sender, or deleted note).
         * - Returns `RETRY` on transient Keystore/network/5xx errors so WorkManager retries cleanly.
         */
        internal suspend fun fetchAndNotifyStickyNote(
            context: Context,
            noteId: String,
        ): SyncOutcome {
            val cleanNoteId = noteId.trim()
            if (cleanNoteId.isEmpty()) return SyncOutcome.SUCCESS

            val appCtx = context.applicationContext
            val store = PaneTrustStore(appCtx)
            val serverUrl = store.getServerUrl() ?: return SyncOutcome.SUCCESS
            val tokenLoad = store.loadSecureTokensDetailed()
            if (tokenLoad.temporarilyUnavailable) {
                return SyncOutcome.RETRY
            }
            if (!PanePolicy.isAllowedServerUrl(serverUrl) || tokenLoad.tokens?.accessToken.isNullOrBlank()) {
                return SyncOutcome.SUCCESS
            }

            return try {
                val encodedId = URLEncoder.encode(cleanNoteId, "UTF-8")
                val (code, body) = withContext(Dispatchers.IO) {
                    authedGetString(store, serverUrl, "/api/sticky-notes/$encodedId")
                }
                when {
                    code in 200..299 && !body.isNullOrBlank() -> {
                        val parsed = SurfaceDocumentParser.parseStickyNoteNotification(body)
                        if (parsed != null) {
                            PaneNotificationHelper.showNotification(
                                context = appCtx,
                                title = "Sticky Note from ${parsed.senderName}",
                                body = parsed.bodyText,
                                category = "sticky",
                                dedupKey = "sticky:${parsed.noteId}",
                            )
                        }
                        SyncOutcome.SUCCESS
                    }
                    code == 401 || code == 403 || code == 404 || code == 410 -> {
                        // Revoked session, blocked sender, or expired/deleted note — never notify
                        SyncOutcome.SUCCESS
                    }
                    code >= 500 || code == 429 -> SyncOutcome.RETRY
                    else -> SyncOutcome.SUCCESS
                }
            } catch (_: IOException) {
                SyncOutcome.RETRY
            } catch (_: Exception) {
                SyncOutcome.RETRY
            }
        }
    }

    override suspend fun getForegroundInfo(): ForegroundInfo {
        val notification = PaneNotificationHelper.buildForegroundSyncNotification(
            applicationContext,
            "Syncing Pane update…",
        )
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ForegroundInfo(
                EXPEDITED_NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
            )
        } else {
            ForegroundInfo(EXPEDITED_NOTIFICATION_ID, notification)
        }
    }

    override suspend fun doWork(): Result = when (runSyncPipeline(applicationContext)) {
        SyncOutcome.SUCCESS -> Result.success()
        SyncOutcome.RETRY -> Result.retry()
        SyncOutcome.FAILURE -> Result.failure()
    }
}

/**
 * One-shot network-constrained fallback worker for privacy-first Sticky Note FCM wakeups.
 * Only scheduled when the immediate FCM fetch times out or encounters transient network/Keystore
 * errors; ensures zero lost notifications across offline transitions without polling.
 */
class PaneStickyNoteFetchWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    companion object {
        const val WORK_TAG = "pane_sticky_note_fetch"
        const val INPUT_NOTE_ID = "note_id"
        private const val EXPEDITED_NOTIFICATION_ID = 4403

        fun schedule(context: Context, noteId: String) {
            val cleanId = noteId.trim()
            if (cleanId.isEmpty()) return

            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()

            val data = Data.Builder()
                .putString(INPUT_NOTE_ID, cleanId)
                .build()

            val request = OneTimeWorkRequestBuilder<PaneStickyNoteFetchWorker>()
                .setConstraints(constraints)
                .setInputData(data)
                .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
                .addTag(WORK_TAG)
                .build()

            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                "pane_sticky_fetch_$cleanId",
                ExistingWorkPolicy.KEEP,
                request,
            )
        }

        fun cancelAll(context: Context) {
            WorkManager.getInstance(context.applicationContext)
                .cancelAllWorkByTag(WORK_TAG)
        }
    }

    override suspend fun getForegroundInfo(): ForegroundInfo {
        val notification = PaneNotificationHelper.buildForegroundSyncNotification(
            applicationContext,
            "Fetching Sticky Note…",
        )
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ForegroundInfo(
                EXPEDITED_NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
            )
        } else {
            ForegroundInfo(EXPEDITED_NOTIFICATION_ID, notification)
        }
    }

    override suspend fun doWork(): Result {
        val noteId = inputData.getString(INPUT_NOTE_ID).orEmpty()
        return when (PaneSyncWorker.fetchAndNotifyStickyNote(applicationContext, noteId)) {
            SyncOutcome.SUCCESS -> Result.success()
            SyncOutcome.RETRY -> Result.retry()
            SyncOutcome.FAILURE -> Result.failure()
        }
    }
}

/**
 * Network-constrained one-shot worker that flushes a locally completed wallpaper apply
 * confirmation (`POST /api/devices/:id/sync-ack`) back to the server if connectivity dropped
 * right after `WallpaperManager` succeeded, reconciling authoritative `revertAt` cleanly.
 */
class PaneApplyAckSyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    companion object {
        const val UNIQUE_APPLY_ACK_WORK_NAME = "pane_wallpaper_apply_ack_sync"

        fun schedule(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val req = OneTimeWorkRequestBuilder<PaneApplyAckSyncWorker>()
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
                .build()
            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                UNIQUE_APPLY_ACK_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                req,
            )
        }

        fun cancel(context: Context) {
            WorkManager.getInstance(context.applicationContext)
                .cancelUniqueWork(UNIQUE_APPLY_ACK_WORK_NAME)
        }

        internal suspend fun tryFlushPendingAck(
            context: Context,
            store: PaneTrustStore,
        ): Boolean {
            val ack = store.getPendingApplyAck() ?: return true
            val serverUrl = store.getServerUrl() ?: return false
            val deviceId = store.getDeviceId() ?: return false
            if (!store.hasValidSession() || !PanePolicy.isAllowedServerUrl(serverUrl)) return false

            val encDevice = URLEncoder.encode(deviceId, "UTF-8")
            val payload = JSONObject().apply {
                put("paneId", ack.paneId)
                put("appliedSeq", ack.appliedSeq)
                put("status", "synced")
                if (ack.syncMarker.isNotBlank()) put("syncMarker", ack.syncMarker)
                if (!ack.tempWallpaperId.isNullOrBlank()) {
                    put("tempWallpaperId", ack.tempWallpaperId)
                    put("homeApplied", ack.homeApplied)
                    put("lockApplied", ack.lockApplied)
                }
            }.toString()

            return try {
                val (code, body) = withContext(Dispatchers.IO) {
                    PaneSyncWorker.authedPostJsonWithBody(
                        store = store,
                        serverUrl = serverUrl,
                        path = "/api/devices/$encDevice/sync-ack",
                        jsonBody = payload,
                    )
                }
                if (code in 200..299 || code == 400 || code == 404 || code == 409) {
                    store.clearPendingApplyAck()
                    if (code in 200..299 && !body.isNullOrBlank() && !ack.tempWallpaperId.isNullOrBlank()) {
                        runCatching {
                            val active = store.getActiveTempWallpaper()
                            val tempObj = JSONObject(body).optJSONObject("temporaryWallpaper")
                            val serverRevertAtMs = tempObj?.let { IsoTimeParser.parseUtcEpochMs(it.optString("revertAt", "")) }
                            if (active != null && active.id == ack.tempWallpaperId && serverRevertAtMs != null && serverRevertAtMs > 0L) {
                                val updated = active.copy(revertAtEpochMs = serverRevertAtMs)
                                store.saveActiveTempWallpaper(updated)
                                PaneWallpaperRevertWorker.scheduleRevertAt(context.applicationContext, updated)
                            }
                        }
                    }
                    true
                } else {
                    false
                }
            } catch (_: IOException) {
                false
            } catch (_: Exception) {
                false
            }
        }
    }

    override suspend fun doWork(): Result {
        val store = PaneTrustStore(applicationContext)
        return if (tryFlushPendingAck(applicationContext, store)) Result.success() else Result.retry()
    }
}
