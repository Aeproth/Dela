package com.dela.app

import android.content.Context
import android.content.pm.ServiceInfo
import android.os.Build
import android.util.Log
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
import java.io.File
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
 * - Fetches `/api/delas/:id/surface` ONCE per pending dela, deriving the lightweight Sticky Board
 *   Widget document locally and refreshing Home Screen sticky widgets BEFORE applying WallpaperManager.
 * - Re-verifies persistent one-time trust grants before applying any remote change and deduplicates
 *   overlapping wakeups via `syncMutex` + monotonic `syncMarker`.
 */
class DelaSyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    companion object {
        const val UNIQUE_SYNC_WORK_NAME = "dela_surface_sync_work"
        const val INPUT_DELA_ID = "dela_id"
        const val INPUT_SOURCE = "sync_source"
        private const val TAG = "DelaDelivery"
        private const val EXPEDITED_NOTIFICATION_ID = 4402
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
        private val authRefreshLock = Any()
        @Volatile
        private var syncPipelineRunning: Boolean = false

        data class AssetDownloadResult(
            val httpCode: Int,
            val ok: Boolean,
            val corrupt: Boolean = false,
            val error: String? = null,
        )

        private val httpClient: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(20, TimeUnit.SECONDS)
                .writeTimeout(15, TimeUnit.SECONDS)
                .build()
        }

        fun scheduleDebouncedSync(
            context: Context,
            delayMs: Long = DelaPolicy.DEFAULT_DEBOUNCE_MS,
            delaId: String? = null,
            immediate: Boolean = false,
            source: String = "workmanager",
        ) {
            val appCtx = context.applicationContext
            val effectiveDelay = if (immediate) 0L else DelaPolicy.clampDebounceMs(delayMs)
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()

            val data = Data.Builder()
                .apply {
                    if (!delaId.isNullOrBlank()) putString(INPUT_DELA_ID, delaId)
                    putString(INPUT_SOURCE, source)
                }
                .build()

            val builder = OneTimeWorkRequestBuilder<DelaSyncWorker>()
                .setConstraints(constraints)
                .setInputData(data)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)

            if (immediate) {
                // WorkManager forbids combining setExpedited with setInitialDelay(>0)
                builder.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                DelaTrustStore(appCtx).markSyncRecheckRequested()
            } else {
                builder.setInitialDelay(effectiveDelay, TimeUnit.MILLISECONDS)
                if (syncPipelineRunning) {
                    DelaTrustStore(appCtx).markSyncRecheckRequested()
                }
            }

            // H-1 FIX:
            // - Whenever a sync worker is CURRENTLY running (`syncPipelineRunning == true`), ALWAYS
            //   use `KEEP` + `sync_recheck_requested` (even for debounced wakeups) so we never cancel
            //   an in-flight wallpaper apply mid-stream.
            // - When NO sync worker is running, use `REPLACE` so an immediate push overrides any
            //   stalled debounced or exponentially backed-off job.
            val workPolicy = if (syncPipelineRunning) {
                ExistingWorkPolicy.KEEP
            } else {
                ExistingWorkPolicy.REPLACE
            }

            WorkManager.getInstance(appCtx).enqueueUniqueWork(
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
            store: DelaTrustStore,
            serverUrl: String,
            assetIds: List<String>,
            assetHashes: Map<String, String> = emptyMap(),
        ) {
            for (assetId in assetIds) {
                if (assetId.isBlank() || store.hasCachedAsset(assetId)) continue
                val encoded = URLEncoder.encode(assetId, "UTF-8")
                authedDownloadStreamWithStatus(
                    store = store,
                    serverUrl = serverUrl,
                    path = "/api/assets/$encoded",
                    expectedSha256 = assetHashes[assetId],
                ) { stream, expectedLen, resolvedSha ->
                    store.saveAssetFromStreamVerified(assetId, stream, expectedLen, resolvedSha)
                }
            }
        }

        suspend fun ensureAssetsCachedParallel(
            store: DelaTrustStore,
            serverUrl: String,
            assetIds: List<String>,
            assetHashes: Map<String, String> = emptyMap(),
        ) {
            ensureAssetsCachedParallelDetailed(store, serverUrl, assetIds, assetHashes)
        }

        internal suspend fun ensureAssetsCachedParallelDetailed(
            store: DelaTrustStore,
            serverUrl: String,
            assetIds: List<String>,
            assetHashes: Map<String, String> = emptyMap(),
        ): Map<String, AssetDownloadResult> {
            val missing = assetIds.distinct().filter { it.isNotBlank() && !store.hasCachedAsset(it) }
            if (missing.isEmpty()) return emptyMap()
            val results = LinkedHashMap<String, AssetDownloadResult>()
            if (missing.size == 1) {
                val assetId = missing[0]
                val res = withContext(Dispatchers.IO) {
                    val encoded = URLEncoder.encode(assetId, "UTF-8")
                    authedDownloadStreamWithStatus(
                        store = store,
                        serverUrl = serverUrl,
                        path = "/api/assets/$encoded",
                        expectedSha256 = assetHashes[assetId],
                    ) { stream, expectedLen, resolvedSha ->
                        store.saveAssetFromStreamVerified(assetId, stream, expectedLen, resolvedSha)
                    }
                }
                results[assetId] = res
                return results
            }
            // Fetch up to 3 uncached image assets concurrently using streaming file I/O
            for (batch in missing.chunked(3)) {
                val batchResults = coroutineScope {
                    batch.map { assetId ->
                        async(Dispatchers.IO) {
                            val encoded = URLEncoder.encode(assetId, "UTF-8")
                            assetId to authedDownloadStreamWithStatus(
                                store = store,
                                serverUrl = serverUrl,
                                path = "/api/assets/$encoded",
                                expectedSha256 = assetHashes[assetId],
                            ) { stream, expectedLen, resolvedSha ->
                                store.saveAssetFromStreamVerified(assetId, stream, expectedLen, resolvedSha)
                            }
                        }
                    }.awaitAll()
                }
                for ((id, res) in batchResults) {
                    results[id] = res
                }
            }
            return results
        }

        data class AuthRefreshOutcome(
            val refreshed: Boolean,
            val authRejected: Boolean,
            val accessToken: String? = null,
            val temporarilyUnavailable: Boolean = false,
            val authGeneration: Long = 0L,
            val error: String? = null,
        )

        /**
         * Pure testable single-flight refresh coordinator shared by `DelaSyncWorker`,
         * `DelaLanSyncService`, `DelaAndroidPlugin`, and JVM unit tests.
         *
         * Guarantees:
         * - Single atomic token load under `lock` (never splits access/refresh reads).
         * - Transient Keystore unavailability NEVER returns `authRejected = true` and NEVER wipes vault.
         * - Re-checks if another worker/bridge already rotated `accessToken` after acquiring `lock`.
         * - Captures `authGeneration` before network I/O and refuses to write or clear if logout/switch occurred.
         * - Sends `deviceId` to enable strict server-side lost-response recovery.
         * - Only HTTP 401/403 (NEVER 400, 408, 429, 5xx, or network errors) marks `authRejected = true`.
         */
        internal fun executeSingleFlightRefresh(
            lock: Any,
            loadTokens: () -> VaultLoadResult,
            getAuthGeneration: () -> Long,
            getDeviceId: () -> String?,
            updateIfGenerationMatches: (Long, String, String) -> Boolean,
            clearIfGenerationMatches: (Long) -> Boolean,
            serverUrl: String,
            failedAccessToken: String? = null,
            postRefresh: (url: String, jsonBody: String) -> Pair<Int, String?>,
            onOrphanedRefreshToken: ((serverUrl: String, refreshToken: String, deviceId: String?) -> Unit)? = null,
        ): AuthRefreshOutcome = synchronized(lock) {
            val genBefore = getAuthGeneration()
            val loaded = loadTokens()
            if (loaded.temporarilyUnavailable) {
                return@synchronized AuthRefreshOutcome(
                    refreshed = false,
                    authRejected = false,
                    temporarilyUnavailable = true,
                    authGeneration = genBefore,
                    error = loaded.error ?: "Android Keystore temporarily unavailable",
                )
            }
            val currentAccess = loaded.tokens?.accessToken
            val currentRefresh = loaded.tokens?.refreshToken
            if (!currentAccess.isNullOrBlank() && !currentRefresh.isNullOrBlank()) {
                val accessAlreadyRotated =
                    !failedAccessToken.isNullOrBlank() && currentAccess != failedAccessToken
                if (accessAlreadyRotated) {
                    return@synchronized AuthRefreshOutcome(
                        refreshed = true,
                        authRejected = false,
                        accessToken = currentAccess,
                        authGeneration = genBefore,
                    )
                }
            }
            val refresh = currentRefresh
                ?: return@synchronized AuthRefreshOutcome(
                    refreshed = false,
                    authRejected = true,
                    authGeneration = genBefore,
                    error = "No refresh token available",
                )
            val normalizedBase = serverUrl.trim().trimEnd('/')
            if (normalizedBase.isBlank() || !DelaPolicy.isAllowedServerUrl(normalizedBase)) {
                return@synchronized AuthRefreshOutcome(
                    refreshed = false,
                    authRejected = false,
                    authGeneration = genBefore,
                    error = "Invalid server URL for token refresh",
                )
            }
            val bodyObj = JSONObject().put("refreshToken", refresh)
            val deviceId = getDeviceId()?.trim()
            if (!deviceId.isNullOrBlank() && deviceId.length in 8..80) {
                bodyObj.put("deviceId", deviceId)
            }
            return@synchronized try {
                val (code, rawBody) = postRefresh("$normalizedBase/api/auth/refresh", bodyObj.toString())

                // If user logged out or switched accounts while HTTP refresh was in flight,
                // NEVER write stale tokens or clear the new account's tokens — AND if the server
                // rotated to a new refreshToken, queue that orphaned token for logout revocation!
                val genAfter = getAuthGeneration()
                if (genAfter != genBefore) {
                    if (code in 200..299 && !rawBody.isNullOrBlank()) {
                        runCatching {
                            val orphanRt = JSONObject(rawBody)
                                .optJSONObject("tokens")
                                ?.optString("refreshToken", "")
                                ?.trim()
                            if (!orphanRt.isNullOrBlank()) {
                                onOrphanedRefreshToken?.invoke(normalizedBase, orphanRt, deviceId)
                            }
                        }
                    }
                    return@synchronized AuthRefreshOutcome(
                        refreshed = false,
                        authRejected = false,
                        authGeneration = genAfter,
                        error = "Session changed during token refresh",
                    )
                }

                if (code !in 200..299) {
                    // Strictly treat ONLY 401/403 as confirmed auth rejection;
                    // 400, 408, 429, 5xx MUST preserve stored tokens!
                    val rejected = code == 401 || code == 403
                    if (rejected) {
                        clearIfGenerationMatches(genBefore)
                    }
                    return@synchronized AuthRefreshOutcome(
                        refreshed = false,
                        authRejected = rejected,
                        authGeneration = getAuthGeneration(),
                        error = "Refresh failed ($code)",
                    )
                }

                val payload = JSONObject(
                    rawBody ?: return@synchronized AuthRefreshOutcome(
                        refreshed = false,
                        authRejected = false,
                        authGeneration = genAfter,
                        error = "Empty refresh response",
                    ),
                )
                val tokens = payload.optJSONObject("tokens") ?: return@synchronized AuthRefreshOutcome(
                    refreshed = false,
                    authRejected = false,
                    authGeneration = genAfter,
                    error = "Missing tokens in refresh response",
                )
                val nextAccess = tokens.optString("accessToken", "").trim()
                val nextRefresh = tokens.optString("refreshToken", "").trim()
                if (nextAccess.isNotEmpty() && nextRefresh.isNotEmpty()) {
                    val saved = updateIfGenerationMatches(genBefore, nextAccess, nextRefresh)
                    if (!saved) {
                        onOrphanedRefreshToken?.invoke(normalizedBase, nextRefresh, deviceId)
                        return@synchronized AuthRefreshOutcome(
                            refreshed = false,
                            authRejected = false,
                            authGeneration = getAuthGeneration(),
                            error = "Session changed before committing refreshed tokens",
                        )
                    }
                    AuthRefreshOutcome(
                        refreshed = true,
                        authRejected = false,
                        accessToken = nextAccess,
                        authGeneration = genBefore,
                    )
                } else {
                    AuthRefreshOutcome(
                        refreshed = false,
                        authRejected = false,
                        authGeneration = genAfter,
                        error = "Blank rotated tokens",
                    )
                }
            } catch (err: Exception) {
                // Network timeout / DNS / TLS / socket drop: NEVER clear tokens!
                AuthRefreshOutcome(
                    refreshed = false,
                    authRejected = false,
                    authGeneration = getAuthGeneration(),
                    error = err.message ?: "Network error during token refresh",
                )
            }
        }

        internal fun refreshAuthTokensDetailed(
            store: DelaTrustStore,
            serverUrl: String,
            failedAccessToken: String? = null,
            failedRefreshToken: String? = null,
        ): AuthRefreshOutcome {
            val _ignoredLegacyRefresh = failedRefreshToken
            return executeSingleFlightRefresh(
                lock = authRefreshLock,
                loadTokens = { store.loadSecureTokensDetailed() },
                getAuthGeneration = { store.getAuthGeneration() },
                getDeviceId = { store.getDeviceId() },
                updateIfGenerationMatches = { gen, nextAccess, nextRefresh ->
                    store.updateTokensIfGenerationMatches(gen, nextAccess, nextRefresh)
                },
                clearIfGenerationMatches = { gen -> store.clearTokensIfGenerationMatches(gen) },
                serverUrl = serverUrl,
                failedAccessToken = failedAccessToken,
                postRefresh = { url, jsonBody ->
                    val req = Request.Builder()
                        .url(url)
                        .post(jsonBody.toRequestBody(JSON_MEDIA))
                        .build()
                    httpClient.newCall(req).execute().use { resp ->
                        resp.code to resp.body?.string()
                    }
                },
                onOrphanedRefreshToken = { srv, rt, devId ->
                    store.enqueueOrphanedLogoutRevocation(srv, rt, devId, allDevices = false)
                },
            )
        }

        internal fun refreshAuthTokens(
            store: DelaTrustStore,
            serverUrl: String,
            failedAccessToken: String? = null,
        ): Boolean = refreshAuthTokensDetailed(
            store = store,
            serverUrl = serverUrl,
            failedAccessToken = failedAccessToken,
            failedRefreshToken = null,
        ).refreshed

        fun authedGetString(
            store: DelaTrustStore,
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
         * file write in `DelaTrustStore`), avoiding buffering up to 20 MB image arrays in worker RAM.
         */
        fun authedDownloadStream(
            store: DelaTrustStore,
            serverUrl: String,
            path: String,
            allowRetry: Boolean = true,
            consumer: (InputStream) -> Boolean,
        ): Boolean = authedDownloadStreamWithStatus(
            store = store,
            serverUrl = serverUrl,
            path = path,
            allowRetry = allowRetry,
        ) { stream, _, _ ->
            consumer(stream)
        }.ok

        internal fun authedDownloadStreamWithStatus(
            store: DelaTrustStore,
            serverUrl: String,
            path: String,
            allowRetry: Boolean = true,
            expectedSha256: String? = null,
            consumer: (InputStream, Long, String?) -> Boolean,
        ): AssetDownloadResult {
            val token = store.getAccessToken()
                ?: return AssetDownloadResult(httpCode = 401, ok = false, error = "Missing access token")
            val req = Request.Builder()
                .url("$serverUrl$path")
                .header("Authorization", "Bearer $token")
                .get()
                .build()

            httpClient.newCall(req).execute().use { resp ->
                if (resp.code == 401 && allowRetry && refreshAuthTokens(store, serverUrl, token)) {
                    return authedDownloadStreamWithStatus(
                        store = store,
                        serverUrl = serverUrl,
                        path = path,
                        allowRetry = false,
                        expectedSha256 = expectedSha256,
                        consumer = consumer,
                    )
                }
                if (!resp.isSuccessful) {
                    return AssetDownloadResult(
                        httpCode = resp.code,
                        ok = false,
                        corrupt = false,
                        error = "HTTP ${resp.code}",
                    )
                }
                val body = resp.body
                    ?: return AssetDownloadResult(httpCode = resp.code, ok = false, corrupt = true, error = "Empty body")
                val expectedLen = resp.header("Content-Length")?.trim()?.toLongOrNull() ?: -1L
                val resolvedSha = expectedSha256?.trim()?.takeIf { it.isNotEmpty() }
                    ?: DelaPolicy.extractSha256FromEtag(resp.header("ETag"))
                val saved = body.byteStream().use { stream -> consumer(stream, expectedLen, resolvedSha) }
                return if (saved) {
                    AssetDownloadResult(httpCode = resp.code, ok = true)
                } else {
                    AssetDownloadResult(
                        httpCode = resp.code,
                        ok = false,
                        corrupt = true,
                        error = "Image failed integrity/decode verification",
                    )
                }
            }
        }

        fun authedGetBytes(
            store: DelaTrustStore,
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
            store: DelaTrustStore,
            serverUrl: String,
            path: String,
            jsonBody: String,
            allowRetry: Boolean = true,
        ): Int = authedPostJsonWithBody(store, serverUrl, path, jsonBody, allowRetry).first

        fun authedPostJsonWithBody(
            store: DelaTrustStore,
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
            store: DelaTrustStore,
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
         * wakeups and WorkManager offline-recovery runs. Serialized by `DelaWallpaperStateLock.mutex`.
         */
        internal suspend fun runSyncPipeline(
            context: Context,
            source: String = "workmanager",
        ): SyncOutcome {
            val appCtx = context.applicationContext
            if (!DelaTrustStore.isDeviceUnlocked(appCtx)) {
                return SyncOutcome.RETRY
            }
            // Self-heal any overdue 24h revert cleanly before acquiring the sync lock
            runCatching { DelaWallpaperRevertWorker.rescheduleOrRunIfDue(appCtx) }
            val outcome = DelaWallpaperStateLock.mutex.withLock {
                syncPipelineRunning = true
                try {
                    runSyncPipelineLocked(appCtx, source)
                } finally {
                    syncPipelineRunning = false
                }
            }
            // H-1 FIX: Close both the exit-window race and the pass-3 boundary race — if a new
            // push arrived after the final loop check, enqueue a fresh immediate catch-up job now!
            if (outcome == SyncOutcome.SUCCESS && runCatching { DelaTrustStore(appCtx).consumeSyncRecheckRequested() }.getOrDefault(false)) {
                scheduleDebouncedSync(appCtx, delayMs = 0L, immediate = true, source = "post_run_recheck")
            }
            return outcome
        }

        private suspend fun runSyncPipelineLocked(
            context: Context,
            source: String,
        ): SyncOutcome {
            val appCtx = context.applicationContext
            val store = DelaTrustStore(appCtx)
            val startAuthGen = store.getAuthGeneration()
            val serverUrl = store.getServerUrl() ?: return SyncOutcome.SUCCESS
            val deviceId = store.getDeviceId() ?: return SyncOutcome.SUCCESS
            val tokenLoad = store.loadSecureTokensDetailed()
            if (tokenLoad.temporarilyUnavailable) {
                store.recordSyncError("Android Keystore temporarily unavailable — retrying sync")
                return SyncOutcome.RETRY
            }
            if (!DelaPolicy.isAllowedServerUrl(serverUrl) || tokenLoad.tokens?.accessToken.isNullOrBlank()) {
                return SyncOutcome.SUCCESS
            }
            if (store.getAuthGeneration() != startAuthGen) {
                return SyncOutcome.SUCCESS
            }

            return try {
                // Flush any offline revert or apply confirmation back to the server first
                if (store.getPendingRevertAck() != null) {
                    runCatching { DelaRevertAckSyncWorker.tryFlushPendingAckLocked(store) }
                }
                if (store.getPendingApplyAck() != null) {
                    runCatching { DelaApplyAckSyncWorker.tryFlushPendingAckLocked(appCtx, store) }
                }

                val encodedDeviceId = URLEncoder.encode(deviceId, "UTF-8")

                var pass = 0
                while (pass < 3) {
                    pass += 1
                    store.consumeSyncRecheckRequested()
                    var shouldRecheckAfterPass = false
                    Log.i(TAG, "event=sync_start source=$source pass=$pass")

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

                    if (store.getAuthGeneration() != startAuthGen) {
                        return SyncOutcome.SUCCESS
                    }
                    val (grantsCode, grantsBody) = grantsResult
                    if (grantsCode == 401) {
                        val afterLoad = store.loadSecureTokensDetailed()
                        if (afterLoad.temporarilyUnavailable || afterLoad.tokens != null) {
                            store.recordSyncError("Temporary auth refresh delay — retrying sync")
                            return SyncOutcome.RETRY
                        }
                        store.recordSyncError("Session expired — please sign in again in Dela")
                        return SyncOutcome.FAILURE
                    }
                    val grantsTransientFailure = DelaPolicy.isTransientHttpError(grantsCode)
                    if (grantsCode in 200..299 && !grantsBody.isNullOrBlank()) {
                        store.saveTrustGrantsJson(grantsBody)
                    }
                    val activeGrants = store.getTrustGrants()

                    val (pendingCode, pendingBody) = pendingResult
                    if (pendingCode == 401) {
                        val afterLoad = store.loadSecureTokensDetailed()
                        if (afterLoad.temporarilyUnavailable || afterLoad.tokens != null) {
                            store.recordSyncError("Temporary auth refresh delay — retrying sync")
                            return SyncOutcome.RETRY
                        }
                        store.recordSyncError("Authentication required for sync")
                        return SyncOutcome.FAILURE
                    }
                    if (pendingCode !in 200..299 || pendingBody.isNullOrBlank()) {
                        return if (DelaPolicy.isTransientHttpError(pendingCode)) {
                            SyncOutcome.RETRY
                        } else {
                            SyncOutcome.SUCCESS
                        }
                    }

                    val pendingItems = DelaPolicy.sortPendingSyncEntriesByServerSequence(
                        SurfaceDocumentParser.parsePendingSyncList(pendingBody),
                    )
                    Log.i(TAG, "event=pending_fetched source=$source pass=$pass count=${pendingItems.size}")
                    if (pendingItems.isEmpty()) {
                        if (!store.consumeSyncRecheckRequested()) break
                        continue
                    }

                    var wallpaperAppliedThisRun = false
                    var skippedDueToStaleGrants = false

                    for (item in pendingItems) {
                        if (store.getAuthGeneration() != startAuthGen) {
                            return SyncOutcome.SUCCESS
                        }
                        val itemDeliveryTrace = item.deliveryId ?: item.tempWallpaperId ?: "seq:${item.currentSeq}"
                        // Local defense-in-depth trust check against persistent friend grants
                        val matchedGrant = DelaPolicy.isPendingEntryAuthorized(item, deviceId, activeGrants)
                        if (matchedGrant == null) {
                            if (grantsTransientFailure) {
                                skippedDueToStaleGrants = true
                            }
                            continue
                        }

                        // D-14: Skip already-expired deliveries cleanly without overwriting wallpaper,
                        // notify server with status="superseded" (never status="synced"), and track
                        // strictly in supersededDeliveryIds so a dropped ack never replays as "synced".
                        val expiredDelivery = DelaPolicy.isDeliveryExpired(item.expiresAt, System.currentTimeMillis())
                        val previouslySuperseded = store.hasSupersededDeliveryId(item.deliveryId) ||
                            store.hasSupersededDeliveryId(item.tempWallpaperId)
                        if (expiredDelivery || previouslySuperseded) {
                            store.recordSupersededDeliveryId(item.deliveryId ?: item.tempWallpaperId)
                            val supAck = JSONObject().apply {
                                put("delaId", item.delaId)
                                put("appliedSeq", item.currentSeq)
                                put("status", "superseded")
                                if (item.pendingUpdatedAt.isNotBlank()) {
                                    put("syncMarker", item.pendingUpdatedAt)
                                }
                                if (!item.tempWallpaperId.isNullOrBlank()) {
                                    put("tempWallpaperId", item.tempWallpaperId)
                                }
                                put(
                                    "errorMessage",
                                    if (expiredDelivery) "Delivery expired before apply" else "Superseded by newer wallpaper in sync batch",
                                )
                            }.toString()
                            Log.i(TAG, "event=delivery_superseded source=$source deliveryId=$itemDeliveryTrace reason=${if (expiredDelivery) "expired" else "previously_superseded"}")
                            runCatching {
                                withContext(Dispatchers.IO) {
                                    authedPostJson(store, serverUrl, "/api/devices/$encodedDeviceId/sync-ack", supAck)
                                }
                            }
                            continue
                        }

                        val localLastSeq = store.getLastAppliedSeq(item.delaId)
                        val localLastMarker = store.getLastAppliedSyncMarker(item.delaId)
                        val deliveryAlreadyApplied = store.hasAppliedDeliveryId(item.deliveryId) ||
                            store.hasAppliedDeliveryId(item.tempWallpaperId)
                        if (deliveryAlreadyApplied || DelaPolicy.isSameSendAlreadyApplied(item, localLastSeq, localLastMarker)) {
                            // Already applied locally (e.g. previous ack dropped) — confirm ack without re-applying!
                            val activeTemp = store.getActiveTempWallpaper()
                            val ackPayload = JSONObject().apply {
                                put("delaId", item.delaId)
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
                        val isShadowedTempWallpaper = DelaPolicy.shouldSupersedeShadowedWallpaper(
                            wallpaperAppliedThisRun = wallpaperAppliedThisRun,
                            hasTempWallpaperId = !item.tempWallpaperId.isNullOrBlank(),
                            allowWallpaper = item.allowWallpaper,
                        )
                        if (!wantsWallpaper && !wantsWidget) {
                            // D-06/D-15: A newer pending wallpaper already applied earlier in this run ->
                            // record strictly in supersededDeliveryIds (NEVER appliedDeliveryIds/appliedSeq)
                            // and send explicit `superseded` status with `tempWallpaperId` so server never
                            // starts a 24h timer for this unapplied older photo, even if this ack drops.
                            if (wallpaperAppliedThisRun && item.allowWallpaper) {
                                store.recordSupersededDeliveryId(item.deliveryId ?: item.tempWallpaperId)
                                val ackPayload = JSONObject().apply {
                                    put("delaId", item.delaId)
                                    put("appliedSeq", item.currentSeq)
                                    put("status", "superseded")
                                    if (item.pendingUpdatedAt.isNotBlank()) {
                                        put("syncMarker", item.pendingUpdatedAt)
                                    }
                                    if (!item.tempWallpaperId.isNullOrBlank()) {
                                        put("tempWallpaperId", item.tempWallpaperId)
                                    }
                                    put("errorMessage", "Superseded by newer wallpaper in sync batch")
                                }.toString()
                                Log.i(TAG, "event=delivery_superseded source=$source deliveryId=$itemDeliveryTrace reason=batch_shadowed")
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
                            var appliedHomeWallpaperId: Int? = null
                            var appliedLockWallpaperId: Int? = null
                            var wallpaperLockWarning: String? = null
                            var resolvedBaseline: OriginalBaselineResolution? = null
                            var tempBlockedReason: String? = null
                            var lastAppliedTempPath: String? = null
                            val effectiveTarget = matchedGrant.wallpaperTarget.ifBlank { "both" }

                            // Single `/surface` fetch per pending dela (eliminates redundant second RTT)
                            val encDela = URLEncoder.encode(item.delaId, "UTF-8")
                            val requestedTarget = if (wantsWallpaper) "android_wallpaper" else "android_sticky_widget"
                            val (surfCode, surfBody) = withContext(Dispatchers.IO) {
                                authedGetString(
                                    store,
                                    serverUrl,
                                    "/api/delas/$encDela/surface?target=$requestedTarget",
                                )
                            }

                            if (surfCode == 401) {
                                val afterLoad = store.loadSecureTokensDetailed()
                                if (afterLoad.temporarilyUnavailable || afterLoad.tokens != null) {
                                    return SyncOutcome.RETRY
                                }
                                return SyncOutcome.FAILURE
                            } else if (DelaPolicy.isTransientHttpError(surfCode)) {
                                return SyncOutcome.RETRY
                            } else if (DelaPolicy.isPermanentDeliveryHttpError(surfCode)) {
                                val permErr = "Surface permanently unavailable (HTTP $surfCode)"
                                store.recordSyncError(permErr)
                                Log.w(TAG, "event=surface_permanent_error source=$source deliveryId=$itemDeliveryTrace httpCode=$surfCode")
                                val permAck = JSONObject().apply {
                                    put("delaId", item.delaId)
                                    put("appliedSeq", localLastSeq)
                                    put("status", "error")
                                    put("errorMessage", permErr)
                                    if (!item.tempWallpaperId.isNullOrBlank()) {
                                        put("tempWallpaperId", item.tempWallpaperId)
                                        put("homeApplied", false)
                                        put("lockApplied", false)
                                    }
                                }.toString()
                                runCatching {
                                    withContext(Dispatchers.IO) {
                                        authedPostJson(store, serverUrl, "/api/devices/$encodedDeviceId/sync-ack", permAck)
                                    }
                                }
                                continue
                            } else if (surfCode !in 200..299 || surfBody.isNullOrBlank()) {
                                // D-05: Surface fetch failed with unexpected status or empty body — NEVER fall through
                                // and report status="synced" when nothing was actually applied!
                                store.recordSyncError("Surface fetch failed (HTTP $surfCode)")
                                continue
                            }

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
                                ensureAssetsCachedParallel(store, serverUrl, widgetDoc.referencedAssetIds, doc.assetHashes)
                                if (store.getAuthGeneration() != startAuthGen) {
                                    return SyncOutcome.SUCCESS
                                }
                                store.saveWidgetSurfaceJson(item.delaId, widgetJson)
                                DelaStickyBoardWidgetProvider.refreshAllWidgets(appCtx)
                            }

                            // Stage 2 CRITICAL FIX: Even when `allowHomeStickies = true` refreshed the
                            // widget above, if this entry's temporary wallpaper was shadowed by a newer
                            // wallpaper already applied earlier in this run, acknowledge as `superseded`
                            // (NEVER `synced`) so the server does not start a 24h revert timer for an
                            // unapplied older wallpaper!
                            if (isShadowedTempWallpaper) {
                                store.recordSupersededDeliveryId(item.deliveryId ?: item.tempWallpaperId)
                                val supAck = JSONObject().apply {
                                    put("delaId", item.delaId)
                                    put("appliedSeq", appliedSeq)
                                    put("status", "superseded")
                                    if (item.pendingUpdatedAt.isNotBlank()) {
                                        put("syncMarker", item.pendingUpdatedAt)
                                    }
                                    if (!item.tempWallpaperId.isNullOrBlank()) {
                                        put("tempWallpaperId", item.tempWallpaperId)
                                    }
                                    put("errorMessage", "Superseded by newer wallpaper in sync batch (sticky widget updated)")
                                }.toString()
                                Log.i(TAG, "event=delivery_superseded source=$source deliveryId=$itemDeliveryTrace reason=batch_shadowed_with_widget")
                                runCatching {
                                    withContext(Dispatchers.IO) {
                                        authedPostJson(store, serverUrl, "/api/devices/$encodedDeviceId/sync-ack", supAck)
                                    }
                                }
                                continue
                            }

                            // B. Apply Android Home / Lock Wallpaper via native WallpaperManager
                            if (wantsWallpaper) {
                                val isTemporary = !item.tempWallpaperId.isNullOrBlank()
                                // Pre-apply version & grant check: never downgrade an already-applied newer temp version
                                val preCheckActive = store.getActiveTempWallpaper()
                                if (isTemporary && preCheckActive != null && item.tempWallpaperVersion > 0L && item.tempWallpaperVersion < preCheckActive.version) {
                                    store.recordSupersededDeliveryId(item.deliveryId ?: item.tempWallpaperId)
                                    val staleAck = JSONObject().apply {
                                        put("delaId", item.delaId)
                                        put("appliedSeq", appliedSeq)
                                        put("status", "superseded")
                                        if (item.pendingUpdatedAt.isNotBlank()) put("syncMarker", item.pendingUpdatedAt)
                                        put("tempWallpaperId", item.tempWallpaperId)
                                        put("errorMessage", "Superseded by newer active temporary wallpaper version")
                                    }.toString()
                                    Log.i(TAG, "event=delivery_superseded source=$source deliveryId=$itemDeliveryTrace reason=stale_version")
                                    runCatching {
                                        withContext(Dispatchers.IO) {
                                            authedPostJson(store, serverUrl, "/api/devices/$encodedDeviceId/sync-ack", staleAck)
                                        }
                                    }
                                    continue
                                }
                                if (DelaPolicy.isPendingEntryAuthorized(item, deviceId, store.getTrustGrants()) == null) {
                                    continue
                                }

                                if (isTemporary) {
                                    // Rules 1, 2, 3, 4, 5, 8, 10:
                                    // Verify and LOCK recipient's real original wallpaper backup BEFORE touching WallpaperManager.
                                    // Capture previous local original ID & version BEFORE downloading so cross-device
                                    // updates to My Shared Original Wallpaper are detected accurately!
                                    val prevLocalOrigAssetId = store.getLatestOriginalAssetId()
                                    val prevLocalOrigVersion = store.getLatestOriginalVersion()
                                    val origAssetId = item.originalAssetId
                                    if (!origAssetId.isNullOrBlank() && !store.hasCachedOriginalWallpaper(origAssetId)) {
                                        val encOrig = URLEncoder.encode(origAssetId, "UTF-8")
                                        val origDl = withContext(Dispatchers.IO) {
                                            authedDownloadStreamWithStatus(
                                                store = store,
                                                serverUrl = serverUrl,
                                                path = "/api/assets/$encOrig",
                                                expectedSha256 = doc.assetHashes[origAssetId],
                                            ) { stream, expectedLen, resolvedSha ->
                                                store.saveOriginalWallpaperFromStreamVerified(
                                                    origAssetId,
                                                    stream,
                                                    expectedLen,
                                                    resolvedSha,
                                                    updateLatestPointer = false,
                                                )
                                            }
                                        }
                                        if (!origDl.ok && DelaPolicy.isTransientHttpError(origDl.httpCode)) {
                                            store.recordSyncError("Original wallpaper backup download temporarily failed (HTTP ${origDl.httpCode}) — retrying")
                                            return SyncOutcome.RETRY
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
                                        // Stage 3: User-chosen original backups ALWAYS take precedence over legacy OS reads.
                                        // On Android 13+ (API 33+), captureSystemWallpaperBestEffort is strictly disabled.
                                        val localPermHome = store.permanentLocalHomeOriginalFile().absolutePath
                                            .takeIf { store.hasValidOriginalFile(it) }
                                        val localPermLock = store.permanentLocalLockOriginalFile().absolutePath
                                            .takeIf { store.hasValidOriginalFile(it) }
                                        val latestOrigPath = prevLocalOrigAssetId?.let { id ->
                                            store.originalWallpaperFile(id).absolutePath
                                                .takeIf { store.hasValidOriginalFile(it) }
                                        }
                                        val needsLegacyOsFallback =
                                            (localPermHome == null && serverOrigPath == null && latestOrigPath == null) &&
                                                DelaPolicy.canReadOsWallpaperSafely(Build.VERSION.SDK_INT)
                                        val (osHome, osLock) = if (needsLegacyOsFallback) {
                                            withContext(Dispatchers.IO) {
                                                DelaWallpaperApplier.captureSystemWallpaperBestEffort(appCtx, store)
                                            }
                                        } else {
                                            null to null
                                        }
                                        // H-4 FIX: Compare against `prevLocalOrigAssetId` captured BEFORE download,
                                        // and guard version monotonicity so stale items never downgrade a newer local original.
                                        val serverHasNewerOriginal = !origAssetId.isNullOrBlank() &&
                                            serverOrigPath != null &&
                                            origAssetId != prevLocalOrigAssetId &&
                                            (item.originalWallpaperVersion == 0L || item.originalWallpaperVersion >= prevLocalOrigVersion)
                                        if (serverHasNewerOriginal) {
                                            runCatching {
                                                val srcFile = File(serverOrigPath)
                                                store.copyFileAtomically(srcFile, store.permanentLocalHomeOriginalFile())
                                                store.copyFileAtomically(srcFile, store.permanentLocalLockOriginalFile())
                                            }
                                            if (item.originalWallpaperVersion > prevLocalOrigVersion) {
                                                store.setLatestOriginalVersion(item.originalWallpaperVersion)
                                            }
                                            if (!origAssetId.isNullOrBlank()) {
                                                store.setLatestOriginalAssetId(origAssetId)
                                            }
                                            freshHomePath = serverOrigPath
                                            freshLockPath = serverOrigPath
                                        } else {
                                            freshHomePath = localPermHome ?: serverOrigPath ?: latestOrigPath ?: osHome
                                            freshLockPath = localPermLock ?: serverOrigPath ?: latestOrigPath ?: osLock ?: freshHomePath
                                        }
                                    } else {
                                        // Active temp wallpaper on screen -> NEVER read OS wallpaper (it is a temp image!).
                                        // Only allow server-verified original if user explicitly updated their permanent original.
                                        freshHomePath = serverOrigPath
                                        freshLockPath = serverOrigPath
                                    }

                                    val baseline = DelaPolicy.resolveOriginalBaselineForIncomingTemp(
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
                                    // Permanent friend Dela: if no original backup exists yet and no temporary
                                    // wallpaper is currently on screen, capture the user's real OS wallpaper ONCE
                                    // before overwriting it so Settings -> Restore can always return to it.
                                    // Never overwrite an already-saved original backup with a friend's Dela.
                                    val existingActive = store.getActiveTempWallpaper()
                                    val hasPermBackup = store.hasValidOriginalFile(
                                        store.permanentLocalHomeOriginalFile().absolutePath,
                                    )
                                    if (existingActive == null && !hasPermBackup) {
                                        runCatching {
                                            val (osHome, osLock) = withContext(Dispatchers.IO) {
                                                DelaWallpaperApplier.captureSystemWallpaperBestEffort(appCtx, store)
                                            }
                                            // A-01: Persist captured OS original into permanentLocal* files
                                            // so Settings -> Restore can actually restore it later!
                                            if (!osHome.isNullOrBlank() && store.hasValidOriginalFile(osHome)) {
                                                store.copyFileAtomically(File(osHome), store.permanentLocalHomeOriginalFile())
                                            }
                                            val lockSrc = osLock ?: osHome
                                            if (!lockSrc.isNullOrBlank() && store.hasValidOriginalFile(lockSrc)) {
                                                store.copyFileAtomically(File(lockSrc), store.permanentLocalLockOriginalFile())
                                            }
                                        }
                                    }
                                }

                                if (tempBlockedReason == null) {
                                    val downloadResults = ensureAssetsCachedParallelDetailed(
                                        store = store,
                                        serverUrl = serverUrl,
                                        assetIds = doc.referencedAssetIds,
                                        assetHashes = doc.assetHashes,
                                    )
                                    // D-12 + Stage 2: Verify required background photo downloaded & passed
                                    // SHA-256 / Content-Length / decode checks. Distinguish permanent 403/404/410
                                    // and repeated corruption from transient 408/429/5xx network errors.
                                    val requiredBgAssetId = doc.background.assetId?.takeIf { it.isNotBlank() }
                                    val corruptKey = "$itemDeliveryTrace:${requiredBgAssetId.orEmpty()}"
                                    if (requiredBgAssetId != null && !store.hasCachedAsset(requiredBgAssetId)) {
                                        val bgRes = downloadResults[requiredBgAssetId]
                                        if (bgRes != null && DelaPolicy.isPermanentDeliveryHttpError(bgRes.httpCode)) {
                                            val permErr = "Background wallpaper image unavailable (HTTP ${bgRes.httpCode})"
                                            store.recordSyncError(permErr)
                                            Log.w(TAG, "event=asset_permanent_error source=$source deliveryId=$itemDeliveryTrace httpCode=${bgRes.httpCode}")
                                            val permAck = JSONObject().apply {
                                                put("delaId", item.delaId)
                                                put("appliedSeq", localLastSeq)
                                                put("status", "error")
                                                put("errorMessage", permErr)
                                                if (!item.tempWallpaperId.isNullOrBlank()) {
                                                    put("tempWallpaperId", item.tempWallpaperId)
                                                    put("homeApplied", false)
                                                    put("lockApplied", false)
                                                }
                                            }.toString()
                                            runCatching {
                                                withContext(Dispatchers.IO) {
                                                    authedPostJson(store, serverUrl, "/api/devices/$encodedDeviceId/sync-ack", permAck)
                                                }
                                            }
                                            continue
                                        }
                                        if (bgRes?.corrupt == true) {
                                            store.evictAsset(requiredBgAssetId)
                                            val attempts = store.incrementCorruptRetryCount(corruptKey)
                                            Log.w(TAG, "event=asset_corrupt source=$source deliveryId=$itemDeliveryTrace attempt=$attempts")
                                            if (attempts <= 2) {
                                                store.recordSyncError("Wallpaper image failed integrity check — retrying ($attempts/2)")
                                                return SyncOutcome.RETRY
                                            }
                                            store.clearCorruptRetryCount(corruptKey)
                                            val corruptErr = "Downloaded wallpaper image failed integrity/decode verification"
                                            store.recordSyncError(corruptErr)
                                            val corruptAck = JSONObject().apply {
                                                put("delaId", item.delaId)
                                                put("appliedSeq", localLastSeq)
                                                put("status", "error")
                                                put("errorMessage", corruptErr)
                                                if (!item.tempWallpaperId.isNullOrBlank()) {
                                                    put("tempWallpaperId", item.tempWallpaperId)
                                                    put("homeApplied", false)
                                                    put("lockApplied", false)
                                                }
                                            }.toString()
                                            runCatching {
                                                withContext(Dispatchers.IO) {
                                                    authedPostJson(store, serverUrl, "/api/devices/$encodedDeviceId/sync-ack", corruptAck)
                                                }
                                            }
                                            continue
                                        }
                                        store.recordSyncError("Background wallpaper image download failed — retrying")
                                        return SyncOutcome.RETRY
                                    }
                                    if (requiredBgAssetId != null) {
                                        store.clearCorruptRetryCount(corruptKey)
                                    }
                                    // M-4 FIX: Also ensure non-background overlay assets (ImageObj / StickyNote photo)
                                    // did not transiently fail on blank-canvas Delas before marking `"synced"`.
                                    val missingTransientOverlay = doc.referencedAssetIds.any { assetId ->
                                        assetId != requiredBgAssetId &&
                                            !store.hasCachedAsset(assetId) &&
                                            downloadResults[assetId]?.let { res ->
                                                !res.ok && !DelaPolicy.isPermanentDeliveryHttpError(res.httpCode)
                                            } == true
                                    }
                                    if (missingTransientOverlay) {
                                        store.recordSyncError("Overlay image download failed — retrying")
                                        return SyncOutcome.RETRY
                                    }

                                    if (store.getAuthGeneration() != startAuthGen) {
                                        return SyncOutcome.SUCCESS
                                    }
                                    val snapshotFile = if (isTemporary) store.lastAppliedTempFile() else null
                                    val outcome = DelaWallpaperApplier.renderAndApplySurface(
                                        context = appCtx,
                                        doc = doc,
                                        store = store,
                                        target = effectiveTarget,
                                        snapshotOutFile = snapshotFile,
                                    )
                                    didWallpaper = outcome.applied
                                    didHomeApplied = outcome.homeApplied
                                    didLockApplied = outcome.lockApplied
                                    appliedHomeWallpaperId = outcome.homeWallpaperId
                                    appliedLockWallpaperId = outcome.lockWallpaperId
                                    wallpaperLockWarning = outcome.lockError
                                    wallpaperAppliedThisRun = outcome.applied
                                    Log.i(
                                        TAG,
                                        "event=wallpaper_applied source=$source deliveryId=$itemDeliveryTrace home=$didHomeApplied lock=$didLockApplied homeId=$appliedHomeWallpaperId lockId=$appliedLockWallpaperId",
                                    )
                                    if (outcome.applied && snapshotFile != null && store.hasValidOriginalFile(snapshotFile.absolutePath)) {
                                        lastAppliedTempPath = snapshotFile.absolutePath
                                    }
                                }
                            }

                            // Rule 8 + Stage 3: If original wallpaper backup is missing, DO NOT overwrite
                            // the wallpaper and DO NOT permanently strand the delivery in `status = 'error'`.
                            // Report `missing_original` so server keeps it `pending` and notifies user to
                            // choose their original wallpaper in Dela (auto-applying right after selection!).
                            if (tempBlockedReason != null) {
                                store.markWaitingForOriginal(true)
                                store.recordSyncError(tempBlockedReason)
                                Log.i(TAG, "event=missing_original_held source=$source deliveryId=$itemDeliveryTrace")
                                val blockAck = JSONObject().apply {
                                    put("delaId", item.delaId)
                                    put("appliedSeq", localLastSeq)
                                    put("status", "missing_original")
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
                                DelaNotificationHelper.showNotification(
                                    context = appCtx,
                                    title = "Choose your original wallpaper in Dela",
                                    body = "${item.granteeDisplayName} sent you a wallpaper. Open Dela to pick your original wallpaper so it restores safely after 24 hours.",
                                    category = "wallpaper",
                                    dedupKey = "temp-blocked:${item.tempWallpaperId ?: item.delaId}",
                                )
                                continue
                            }

                            if (didWallpaper) {
                                store.markWaitingForOriginal(false)
                            }
                            val appliedAtMs = System.currentTimeMillis()
                            val appliedAtIso = DelaPolicy.formatUtcEpochMs(appliedAtMs)
                            val syncMarker = DelaPolicy.buildSyncMarker(appliedSeq, item.pendingUpdatedAt)
                            store.recordAppliedSeq(
                                delaId = item.delaId,
                                seq = appliedSeq,
                                appliedWallpaper = didWallpaper,
                                syncMarker = syncMarker,
                            )
                            store.recordAppliedDeliveryId(item.deliveryId ?: item.tempWallpaperId)

                            // Persist active temporary state & schedule local offline-safe WorkManager revert
                            // IMMEDIATELY after OS apply succeeds (BEFORE network /sync-ack) so a network drop
                            // or process kill can never strand a temporary wallpaper without its revert job!
                            var localTempState: ActiveTempWallpaperState? = null
                            if (didWallpaper && !item.tempWallpaperId.isNullOrBlank()) {
                                val durationMs = item.durationMs.coerceAtLeast(10_000L)
                                val initialRevertAtMs = appliedAtMs + durationMs
                                val effectiveOrigAssetId = resolvedBaseline?.originalAssetId
                                    ?: item.originalAssetId
                                    ?: store.getLatestOriginalAssetId()
                                val effectiveOrigVersion = resolvedBaseline?.originalWallpaperVersion
                                    ?: item.originalWallpaperVersion
                                // H-3 FIX: If a prior temporary wallpaper was already active on Lock (or Home)
                                // and this newer sequential temp wallpaper only updated one screen, preserve
                                // the other screen's modified flag & wallpaper ID so 24h revert restores BOTH!
                                val prevActive = store.getActiveTempWallpaper()?.takeIf { !it.keptPermanent }
                                val mergedHomeApplied = didHomeApplied || (prevActive?.homeApplied == true)
                                val mergedLockApplied = didLockApplied || (prevActive?.lockApplied == true)
                                val mergedHomeWallpaperId = if (didHomeApplied) appliedHomeWallpaperId else prevActive?.appliedHomeWallpaperId
                                val mergedLockWallpaperId = if (didLockApplied) appliedLockWallpaperId else prevActive?.appliedLockWallpaperId
                                val mergedTarget = when {
                                    mergedHomeApplied && mergedLockApplied -> "both"
                                    mergedLockApplied && !mergedHomeApplied -> "lock"
                                    else -> effectiveTarget
                                }
                                val state = ActiveTempWallpaperState(
                                    id = item.tempWallpaperId,
                                    version = item.tempWallpaperVersion,
                                    delaId = item.delaId,
                                    delaTitle = item.delaTitle,
                                    senderDisplayName = item.granteeDisplayName,
                                    revertAtEpochMs = initialRevertAtMs,
                                    originalAssetId = effectiveOrigAssetId,
                                    originalWallpaperVersion = effectiveOrigVersion,
                                    target = mergedTarget,
                                    keptPermanent = false,
                                    localOriginalHomePath = resolvedBaseline?.localOriginalHomePath,
                                    localOriginalLockPath = resolvedBaseline?.localOriginalLockPath,
                                    homeApplied = mergedHomeApplied,
                                    lockApplied = mergedLockApplied,
                                    lastAppliedTempPath = lastAppliedTempPath,
                                    appliedHomeWallpaperId = mergedHomeWallpaperId,
                                    appliedLockWallpaperId = mergedLockWallpaperId,
                                    deliveryId = item.deliveryId,
                                    appliedAtEpochMs = appliedAtMs,
                                    durationMs = durationMs,
                                )
                                if (store.getAuthGeneration() != startAuthGen) {
                                    return SyncOutcome.SUCCESS
                                }
                                store.saveActiveTempWallpaper(state)
                                DelaWallpaperRevertWorker.scheduleRevertAt(appCtx, state)
                                localTempState = state
                            } else if (didWallpaper && item.tempWallpaperId.isNullOrBlank()) {
                                // A-01: Applying a permanent friend Dela cancels any stale 24h temporary
                                // revert timer so an expired temp job never overwrites the permanent Dela.
                                store.clearActiveTempWallpaper()
                                DelaWallpaperRevertWorker.cancelScheduledRevert(appCtx)
                            }

                            // C. Durably persist PendingApplyAck BEFORE posting `/sync-ack` so even a
                            // process kill mid-HTTP guarantees DelaApplyAckSyncWorker delivers the ack cleanly!
                            val pendingAck = PendingApplyAck(
                                delaId = item.delaId,
                                appliedSeq = appliedSeq,
                                syncMarker = item.pendingUpdatedAt,
                                tempWallpaperId = if (didWallpaper) item.tempWallpaperId else null,
                                homeApplied = didHomeApplied,
                                lockApplied = didLockApplied,
                                appliedAtIso = appliedAtIso,
                            )
                            if (didWallpaper) {
                                store.savePendingApplyAck(pendingAck)
                            }
                            val ackPayload = JSONObject().apply {
                                put("delaId", pendingAck.delaId)
                                put("appliedSeq", pendingAck.appliedSeq)
                                put("status", "synced")
                                if (pendingAck.syncMarker.isNotBlank()) {
                                    put("syncMarker", pendingAck.syncMarker)
                                }
                                if (!pendingAck.tempWallpaperId.isNullOrBlank()) {
                                    put("tempWallpaperId", pendingAck.tempWallpaperId)
                                    put("homeApplied", pendingAck.homeApplied)
                                    put("lockApplied", pendingAck.lockApplied)
                                    if (!pendingAck.appliedAtIso.isNullOrBlank()) {
                                        put("appliedAt", pendingAck.appliedAtIso)
                                    }
                                }
                            }.toString()

                            val ackOutcome = runCatching {
                                withContext(Dispatchers.IO) {
                                    authedPostJsonWithBody(store, serverUrl, "/api/devices/$encodedDeviceId/sync-ack", ackPayload)
                                }
                            }.getOrNull()

                            val ackCode = ackOutcome?.first ?: 0
                            Log.i(TAG, "event=sync_ack_sent source=$source deliveryId=$itemDeliveryTrace httpCode=$ackCode")
                            if (ackOutcome != null && (ackCode in 200..299 || ackCode == 400 || ackCode == 404 || ackCode == 409 || ackCode == 410)) {
                                store.clearPendingApplyAck()
                                val ackRespBody = ackOutcome.second
                                if (ackCode in 200..299 && !ackRespBody.isNullOrBlank()) {
                                    runCatching {
                                        val ackRoot = JSONObject(ackRespBody)
                                        if (ackRoot.optJSONObject("syncState")?.optString("status") == "pending") {
                                            shouldRecheckAfterPass = true
                                        }
                                        val tempObj = ackRoot.optJSONObject("temporaryWallpaper")
                                        if (localTempState != null && tempObj != null) {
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
                                            if (store.getAuthGeneration() != startAuthGen) {
                                                return SyncOutcome.SUCCESS
                                            }
                                            store.saveActiveTempWallpaper(updated)
                                            DelaWallpaperRevertWorker.scheduleRevertAt(appCtx, updated)
                                        }
                                    }
                                }
                            } else if (didWallpaper) {
                                // PendingApplyAck is already persisted above -> schedule reliable retry worker
                                DelaApplyAckSyncWorker.schedule(appCtx)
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
                                DelaNotificationHelper.showNotification(
                                    context = appCtx,
                                    title = "Dela",
                                    body = notifBody,
                                    category = "wallpaper",
                                    dedupKey = "wallpaper:${item.delaId}:$syncMarker",
                                )
                            }
                        } catch (cancelErr: kotlinx.coroutines.CancellationException) {
                            // Never swallow coroutine cancellation as delivery status="error"!
                            throw cancelErr
                        } catch (applyErr: IOException) {
                            throw applyErr
                        } catch (applyErr: Exception) {
                            val errMsg = (applyErr.message ?: "Failed to render/apply surface").take(260)
                            store.recordSyncError(errMsg)
                            val errAck = JSONObject().apply {
                                put("delaId", item.delaId)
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

                    if (skippedDueToStaleGrants) {
                        store.recordSyncError("Trust grants fetch failed transiently — retrying pending sync")
                        return SyncOutcome.RETRY
                    }
                    if (pass >= 3) break
                    if (!store.consumeSyncRecheckRequested() && !shouldRecheckAfterPass) {
                        break
                    }
                    Log.i(TAG, "event=sync_recheck_pass source=$source nextPass=${pass + 1}")
                }

                SyncOutcome.SUCCESS
            } catch (cancelErr: kotlinx.coroutines.CancellationException) {
                throw cancelErr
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
            val store = DelaTrustStore(appCtx)
            val serverUrl = store.getServerUrl() ?: return SyncOutcome.SUCCESS
            val tokenLoad = store.loadSecureTokensDetailed()
            if (tokenLoad.temporarilyUnavailable) {
                return SyncOutcome.RETRY
            }
            if (!DelaPolicy.isAllowedServerUrl(serverUrl) || tokenLoad.tokens?.accessToken.isNullOrBlank()) {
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
                            DelaNotificationHelper.showNotification(
                                context = appCtx,
                                title = "Sticky Note from ${parsed.senderName}",
                                body = parsed.bodyText,
                                category = "sticky",
                                dedupKey = "sticky:${parsed.noteId}",
                            )
                        }
                        SyncOutcome.SUCCESS
                    }
                    code == 401 -> {
                        val afterLoad = store.loadSecureTokensDetailed()
                        if (afterLoad.temporarilyUnavailable || afterLoad.tokens != null) {
                            SyncOutcome.RETRY
                        } else {
                            SyncOutcome.SUCCESS
                        }
                    }
                    code == 403 || code == 404 || code == 410 -> {
                        // Blocked sender, or expired/deleted note — never notify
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
        val notification = DelaNotificationHelper.buildForegroundSyncNotification(
            applicationContext,
            "Syncing Dela update…",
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
        val source = inputData.getString(INPUT_SOURCE)?.takeIf { it.isNotBlank() } ?: "workmanager"
        return when (runSyncPipeline(applicationContext, source = source)) {
            SyncOutcome.SUCCESS -> Result.success()
            SyncOutcome.RETRY -> Result.retry()
            SyncOutcome.FAILURE -> Result.failure()
        }
    }
}

/**
 * One-shot network-constrained fallback worker for privacy-first Sticky Note FCM wakeups.
 * Only scheduled when the immediate FCM fetch times out or encounters transient network/Keystore
 * errors; ensures zero lost notifications across offline transitions without polling.
 */
class DelaStickyNoteFetchWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    companion object {
        const val WORK_TAG = "dela_sticky_note_fetch"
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

            val request = OneTimeWorkRequestBuilder<DelaStickyNoteFetchWorker>()
                .setConstraints(constraints)
                .setInputData(data)
                .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
                .addTag(WORK_TAG)
                .build()

            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                "dela_sticky_fetch_$cleanId",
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
        val notification = DelaNotificationHelper.buildForegroundSyncNotification(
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
        return when (DelaSyncWorker.fetchAndNotifyStickyNote(applicationContext, noteId)) {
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
class DelaApplyAckSyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    companion object {
        const val UNIQUE_APPLY_ACK_WORK_NAME = "dela_wallpaper_apply_ack_sync"

        fun schedule(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val req = OneTimeWorkRequestBuilder<DelaApplyAckSyncWorker>()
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

        /**
         * Must be invoked while holding `DelaWallpaperStateLock.mutex` (called directly from
         * `DelaSyncWorker.runSyncPipeline` or wrapped with `withLock` inside `doWork()`).
         */
        internal suspend fun tryFlushPendingAckLocked(
            context: Context,
            store: DelaTrustStore,
        ): Boolean {
            val ack = store.getPendingApplyAck() ?: return true
            val serverUrl = store.getServerUrl() ?: return true
            val deviceId = store.getDeviceId() ?: return true
            val tokenLoad = store.loadSecureTokensDetailed()
            if (tokenLoad.temporarilyUnavailable) return false
            if (tokenLoad.tokens?.accessToken.isNullOrBlank() || !DelaPolicy.isAllowedServerUrl(serverUrl)) {
                // Genuinely signed out — clear stale ack instead of retrying forever
                store.clearPendingApplyAck()
                return true
            }

            val encDevice = URLEncoder.encode(deviceId, "UTF-8")
            val payload = JSONObject().apply {
                put("delaId", ack.delaId)
                put("appliedSeq", ack.appliedSeq)
                put("status", "synced")
                if (ack.syncMarker.isNotBlank()) put("syncMarker", ack.syncMarker)
                if (!ack.tempWallpaperId.isNullOrBlank()) {
                    put("tempWallpaperId", ack.tempWallpaperId)
                    put("homeApplied", ack.homeApplied)
                    put("lockApplied", ack.lockApplied)
                    if (!ack.appliedAtIso.isNullOrBlank()) {
                        put("appliedAt", ack.appliedAtIso)
                    }
                }
            }.toString()

            val startAuthGen = store.getAuthGeneration()
            return try {
                val (code, body) = withContext(Dispatchers.IO) {
                    DelaSyncWorker.authedPostJsonWithBody(
                        store = store,
                        serverUrl = serverUrl,
                        path = "/api/devices/$encDevice/sync-ack",
                        jsonBody = payload,
                    )
                }
                if (store.getAuthGeneration() != startAuthGen) {
                    return true
                }
                if (code in 200..299 || code == 400 || code == 404 || code == 409 || code == 410) {
                    store.clearPendingApplyAck()
                    if (code in 200..299 && !body.isNullOrBlank() && !ack.tempWallpaperId.isNullOrBlank()) {
                        runCatching {
                            val active = store.getActiveTempWallpaper()
                            val tempObj = JSONObject(body).optJSONObject("temporaryWallpaper")
                            val serverRevertAtMs = tempObj?.let { IsoTimeParser.parseUtcEpochMs(it.optString("revertAt", "")) }
                            if (active != null && active.id == ack.tempWallpaperId && serverRevertAtMs != null && serverRevertAtMs > 0L) {
                                val updated = active.copy(revertAtEpochMs = serverRevertAtMs)
                                store.saveActiveTempWallpaper(updated)
                                DelaWallpaperRevertWorker.scheduleRevertAt(context.applicationContext, updated)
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
        val store = DelaTrustStore(applicationContext)
        val flushed = DelaWallpaperStateLock.mutex.withLock {
            tryFlushPendingAckLocked(applicationContext, store)
        }
        return if (flushed) Result.success() else Result.retry()
    }
}

/**
 * Network-constrained one-shot WorkManager worker that completes pending server logout
 * revocations (`POST /api/auth/logout` with native-held `refreshToken` + `deviceId`) after an
 * offline logout or transient server outage, WITHOUT ever reviving the logged-out session or
 * touching a newer account's Keystore vault.
 */
class DelaLogoutRevocationWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    data class LogoutFlushOutcome(
        val completedIds: List<String>,
        val hasRemainingPending: Boolean,
        val lastError: String? = null,
    )

    companion object {
        const val UNIQUE_LOGOUT_REVOCATION_WORK_NAME = "dela_logout_revocation_work"
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
        private val logoutHttpClient: OkHttpClient by lazy {
            OkHttpClient.Builder()
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(15, TimeUnit.SECONDS)
                .writeTimeout(10, TimeUnit.SECONDS)
                .build()
        }

        fun schedule(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val req = OneTimeWorkRequestBuilder<DelaLogoutRevocationWorker>()
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
                .build()
            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                UNIQUE_LOGOUT_REVOCATION_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                req,
            )
        }

        fun scheduleIfPending(context: Context) {
            val store = DelaTrustStore(context.applicationContext)
            if (store.hasPendingLogoutEntries()) {
                schedule(context)
            }
        }

        internal fun postLogoutToServer(
            serverUrl: String,
            bearerToken: String?,
            jsonBody: String,
        ): Int {
            val url = "${serverUrl.trim().trimEnd('/')}/api/auth/logout"
            val builder = Request.Builder()
                .url(url)
                .post(jsonBody.toRequestBody(JSON_MEDIA_TYPE))
            if (!bearerToken.isNullOrBlank()) {
                builder.header("Authorization", "Bearer $bearerToken")
            }
            logoutHttpClient.newCall(builder.build()).execute().use { resp ->
                return resp.code
            }
        }

        internal fun flushPendingLogouts(
            listEntries: () -> List<PendingLogoutEntry>,
            removeEntries: (Collection<String>) -> Boolean,
            immediateEntryId: String? = null,
            immediateBearer: String? = null,
            postLogout: (serverUrl: String, bearerToken: String?, jsonBody: String) -> Int = ::postLogoutToServer,
        ): LogoutFlushOutcome {
            val entries = try {
                listEntries()
            } catch (err: TokenTemporarilyUnavailableException) {
                return LogoutFlushOutcome(
                    completedIds = emptyList(),
                    hasRemainingPending = true,
                    lastError = err.message ?: "Android Keystore temporarily unavailable for logout flush",
                )
            }
            if (entries.isEmpty()) {
                return LogoutFlushOutcome(emptyList(), hasRemainingPending = false)
            }
            val completed = mutableListOf<String>()
            var lastError: String? = null

            for (entry in entries) {
                if (!DelaPolicy.isAllowedServerUrl(entry.serverUrl)) {
                    completed.add(entry.id)
                    continue
                }
                val payload = JSONObject().apply {
                    put("refreshToken", entry.refreshToken)
                    put("allDevices", entry.allDevices)
                    if (!entry.deviceId.isNullOrBlank()) {
                        put("deviceId", entry.deviceId)
                    }
                }.toString()
                val bearer = if (immediateEntryId != null && entry.id == immediateEntryId) {
                    immediateBearer
                } else {
                    null
                }
                try {
                    val code = postLogout(entry.serverUrl, bearer, payload)
                    if (code in 200..299 || code == 400 || code == 401 || code == 403 || code == 404) {
                        completed.add(entry.id)
                    } else {
                        lastError = "Server logout deferred (HTTP $code)"
                    }
                } catch (err: IOException) {
                    lastError = err.message ?: "Network unavailable for logout revocation"
                } catch (err: Exception) {
                    lastError = err.message ?: "Unexpected logout revocation error"
                }
            }

            if (completed.isNotEmpty()) {
                removeEntries(completed)
            }
            val remaining = try {
                listEntries().isNotEmpty()
            } catch (_: TokenTemporarilyUnavailableException) {
                true
            }
            return LogoutFlushOutcome(
                completedIds = completed,
                hasRemainingPending = remaining,
                lastError = if (remaining) lastError else null,
            )
        }
    }

    override suspend fun doWork(): Result {
        if (!DelaTrustStore.isDeviceUnlocked(applicationContext)) {
            return Result.retry()
        }
        val store = DelaTrustStore(applicationContext)
        val outcome = withContext(Dispatchers.IO) {
            flushPendingLogouts(
                listEntries = { store.listPendingLogoutEntriesStrict() },
                removeEntries = { store.removePendingLogoutEntries(it) },
            )
        }
        return if (outcome.hasRemainingPending) Result.retry() else Result.success()
    }
}
