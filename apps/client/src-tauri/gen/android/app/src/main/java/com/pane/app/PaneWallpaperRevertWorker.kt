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
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.IOException
import java.net.URLEncoder
import java.util.Calendar
import java.util.TimeZone
import java.util.concurrent.TimeUnit

internal data class RevertRunResult(
    val outcome: SyncOutcome,
    val decision: TempRevertDecision,
    val reverted: Boolean = false,
    val homeRestored: Boolean = false,
    val lockRestored: Boolean = false,
    val errorMessage: String? = null,
)

/**
 * Pure API-24+ ISO-8601 UTC timestamp parser (no `java.time.Instant` requirement on Android 7.x).
 * Parses formats such as `2026-12-08T10:15:30.123Z` or `2026-12-08T10:15:30Z`.
 */
object IsoTimeParser {
    private val ISO_UTC_REGEX =
        Regex("^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2}):(\\d{2})(?:\\.(\\d{1,3}))?Z$")

    fun parseUtcEpochMs(iso: String?): Long? {
        if (iso.isNullOrBlank()) return null
        val match = ISO_UTC_REGEX.matchEntire(iso.trim()) ?: return null
        val year = match.groupValues[1].toIntOrNull() ?: return null
        val month = match.groupValues[2].toIntOrNull() ?: return null
        val day = match.groupValues[3].toIntOrNull() ?: return null
        val hour = match.groupValues[4].toIntOrNull() ?: return null
        val minute = match.groupValues[5].toIntOrNull() ?: return null
        val second = match.groupValues[6].toIntOrNull() ?: return null
        val millisRaw = match.groupValues[7]
        val millis = when (millisRaw.length) {
            0 -> 0
            1 -> (millisRaw.toIntOrNull() ?: 0) * 100
            2 -> (millisRaw.toIntOrNull() ?: 0) * 10
            else -> millisRaw.toIntOrNull() ?: 0
        }
        val cal = Calendar.getInstance(TimeZone.getTimeZone("UTC"))
        cal.clear()
        cal.set(Calendar.YEAR, year)
        cal.set(Calendar.MONTH, month - 1)
        cal.set(Calendar.DAY_OF_MONTH, day)
        cal.set(Calendar.HOUR_OF_DAY, hour)
        cal.set(Calendar.MINUTE, minute)
        cal.set(Calendar.SECOND, second)
        cal.set(Calendar.MILLISECOND, millis)
        return cal.timeInMillis
    }
}

/**
 * Persistent, offline-capable WorkManager worker that automatically restores the recipient's
 * original wallpaper 24 hours after a temporary Send Pane wallpaper was applied.
 *
 * Design guarantees:
 * - NO network constraint: restores the cached original wallpaper cleanly even in airplane mode.
 * - Survives app close, process kill, battery saver, and device reboot (re-checked on boot & app resume).
 * - Version-safe via `PanePolicy.evaluateTempRevertDecision`: stale jobs can NEVER overwrite
 *   a newer Send Pane, a newer original wallpaper, or a recipient's explicit Keep Permanent choice.
 * - Reports Android Home Screen vs Lock Screen restoration honestly.
 */
class PaneWallpaperRevertWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    companion object {
        const val UNIQUE_REVERT_WORK_NAME = "pane_wallpaper_revert_work"
        const val INPUT_TEMP_ID = "temp_wallpaper_id"
        const val INPUT_TEMP_VERSION = "temp_wallpaper_version"
        const val INPUT_FORCE_IMMEDIATE = "force_immediate"
        private const val EXPEDITED_NOTIFICATION_ID = 4406

        fun scheduleRevertAt(
            context: Context,
            state: ActiveTempWallpaperState,
        ) {
            if (state.keptPermanent || state.revertAtEpochMs <= 0L) {
                cancelScheduledRevert(context)
                return
            }
            val now = System.currentTimeMillis()
            val delayMs = (state.revertAtEpochMs - now).coerceAtLeast(0L)
            val data = Data.Builder()
                .putString(INPUT_TEMP_ID, state.id)
                .putLong(INPUT_TEMP_VERSION, state.version)
                .putBoolean(INPUT_FORCE_IMMEDIATE, false)
                .build()

            val builder = OneTimeWorkRequestBuilder<PaneWallpaperRevertWorker>()
                .setInputData(data)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)

            if (delayMs > 0L) {
                builder.setInitialDelay(delayMs, TimeUnit.MILLISECONDS)
            } else {
                builder.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            }

            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                UNIQUE_REVERT_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                builder.build(),
            )
        }

        fun cancelScheduledRevert(context: Context) {
            WorkManager.getInstance(context.applicationContext)
                .cancelUniqueWork(UNIQUE_REVERT_WORK_NAME)
        }

        fun rescheduleOrRunIfDue(context: Context) {
            val appCtx = context.applicationContext
            val store = PaneTrustStore(appCtx)
            val active = store.getActiveTempWallpaper()
            if (active != null && !active.keptPermanent && active.revertAtEpochMs > 0L) {
                scheduleRevertAt(appCtx, active)
            }
            if (store.getPendingRevertAck() != null) {
                PaneRevertAckSyncWorker.schedule(appCtx)
            }
            if (store.getPendingApplyAck() != null) {
                PaneApplyAckSyncWorker.schedule(appCtx)
            }
        }

        internal suspend fun runRevertPipeline(
            context: Context,
            expectedTempId: String? = null,
            expectedVersion: Long = 0L,
            forceImmediate: Boolean = false,
        ): RevertRunResult = PaneWallpaperStateLock.mutex.withLock {
            val appCtx = context.applicationContext
            val store = PaneTrustStore(appCtx)
            val active = store.getActiveTempWallpaper()
            val now = System.currentTimeMillis()

            val decision = PanePolicy.evaluateTempRevertDecision(
                active = active,
                expectedTempId = expectedTempId,
                expectedVersion = expectedVersion,
                nowEpochMs = now,
                forceImmediate = forceImmediate,
            )

            when (decision) {
                TempRevertDecision.SKIP_NO_ACTIVE,
                TempRevertDecision.SKIP_KEPT_PERMANENT,
                TempRevertDecision.SKIP_STALE_VERSION -> {
                    return@withLock RevertRunResult(SyncOutcome.SUCCESS, decision)
                }
                TempRevertDecision.SKIP_NOT_DUE_YET -> {
                    if (active != null) {
                        scheduleRevertAt(appCtx, active)
                    }
                    return@withLock RevertRunResult(SyncOutcome.SUCCESS, decision)
                }
                TempRevertDecision.PROCEED -> {
                    // Proceed below
                }
            }

            val current = active ?: return@withLock RevertRunResult(
                SyncOutcome.SUCCESS,
                TempRevertDecision.SKIP_NO_ACTIVE,
            )

            // Best-effort server reconciliation if online: if user kept permanent on another screen
            // or replaced their original wallpaper while temp was active, honor that decision.
            val serverUrl = store.getServerUrl()
            val hasOnlineSession = !serverUrl.isNullOrBlank() &&
                store.hasValidSession() &&
                PanePolicy.isAllowedServerUrl(serverUrl)

            var effectiveOriginalAssetId = current.originalAssetId
            if (hasOnlineSession && !forceImmediate) {
                try {
                    val encId = URLEncoder.encode(current.id, "UTF-8")
                    val (code, body) = withContext(Dispatchers.IO) {
                        PaneSyncWorker.authedGetString(store, serverUrl!!, "/api/temporary-wallpapers/$encId")
                    }
                    if (code in 200..299 && !body.isNullOrBlank()) {
                        val root = JSONObject(body)
                        val rec = root.optJSONObject("temporaryWallpaper")
                        if (rec != null) {
                            val serverStatus = rec.optString("status", "")
                            if (serverStatus == "kept_permanent" ||
                                serverStatus == "reverted" ||
                                serverStatus == "superseded" ||
                                serverStatus == "declined"
                            ) {
                                store.clearActiveTempWallpaper(expectedId = current.id)
                                cancelScheduledRevert(appCtx)
                                return@withLock RevertRunResult(
                                    SyncOutcome.SUCCESS,
                                    if (serverStatus == "kept_permanent") {
                                        TempRevertDecision.SKIP_KEPT_PERMANENT
                                    } else {
                                        TempRevertDecision.SKIP_STALE_VERSION
                                    },
                                )
                            }
                            if (rec.has("originalAssetId") && !rec.isNull("originalAssetId")) {
                                val srvOrig = rec.optString("originalAssetId", "").ifBlank { null }
                                if (srvOrig != null) effectiveOriginalAssetId = srvOrig
                            }
                        }
                    }
                } catch (_: Exception) {
                    // Offline or transient network error — still revert using cached local original!
                }
            }

            // Locate separate Home & Lock original wallpaper backup files (never deletes gallery saves).
            val origAssetId = effectiveOriginalAssetId
            var homePath = current.localOriginalHomePath?.takeIf { store.hasValidOriginalFile(it) }
            var lockPath = current.localOriginalLockPath?.takeIf { store.hasValidOriginalFile(it) }

            var cachedAssetPath = origAssetId?.let { id ->
                val f = store.originalWallpaperFile(id)
                if (store.hasValidOriginalFile(f.absolutePath)) f.absolutePath
                else store.assetFile(id).absolutePath.takeIf { store.hasValidOriginalFile(it) }
            }

            // If locked local file is missing and online, stream original wallpaper once from server.
            if ((homePath == null || lockPath == null) && cachedAssetPath == null && !origAssetId.isNullOrBlank() && hasOnlineSession) {
                try {
                    val encAsset = URLEncoder.encode(origAssetId, "UTF-8")
                    val downloaded = withContext(Dispatchers.IO) {
                        PaneSyncWorker.authedDownloadStream(store, serverUrl!!, "/api/assets/$encAsset") { stream ->
                            store.saveOriginalWallpaperFromStream(origAssetId, stream)
                        }
                    }
                    if (downloaded) {
                        cachedAssetPath = store.originalWallpaperFile(origAssetId).absolutePath
                    }
                } catch (_: Exception) {
                    // Continue to honest missing-baseline handling below
                }
            }

            val localPermHome = store.permanentLocalHomeOriginalFile().absolutePath
                .takeIf { store.hasValidOriginalFile(it) }
            val localPermLock = store.permanentLocalLockOriginalFile().absolutePath
                .takeIf { store.hasValidOriginalFile(it) }

            homePath = homePath ?: cachedAssetPath ?: localPermHome
            lockPath = lockPath ?: cachedAssetPath ?: localPermLock ?: homePath

            // Rule 10: Restore Home Screen and Lock Screen SEPARATELY matching what was actually applied
            val normTarget = current.target.lowercase().ifBlank { "both" }
            var restoreHome = current.homeApplied && (normTarget == "home" || normTarget == "both")
            var restoreLock = current.lockApplied && (normTarget == "lock" || normTarget == "both")
            if (!restoreHome && !restoreLock) {
                restoreHome = normTarget == "home" || normTarget == "both"
                restoreLock = normTarget == "lock" || normTarget == "both"
            }

            val missingRequiredBackup = (restoreHome && homePath == null) ||
                (!restoreHome && restoreLock && lockPath == null)

            if (missingRequiredBackup) {
                val errMsg = "Original wallpaper backup is not cached on this device. Open Pane Settings → My Wallpaper to set your wallpaper."
                store.recordSyncError(errMsg)
                reportRevertOutcomeToServer(
                    context = appCtx,
                    store = store,
                    ack = PendingRevertAck(
                        tempWallpaperId = current.id,
                        reverted = false,
                        homeRestored = false,
                        lockRestored = false,
                        errorMessage = errMsg,
                    ),
                )
                PaneNotificationHelper.showNotification(
                    context = appCtx,
                    title = "Original Wallpaper Backup Missing",
                    body = errMsg,
                    category = "wallpaper",
                    dedupKey = "temp-revert-missing:${current.id}",
                )
                return@withLock RevertRunResult(
                    outcome = SyncOutcome.SUCCESS,
                    decision = TempRevertDecision.PROCEED,
                    reverted = false,
                    homeRestored = false,
                    lockRestored = false,
                    errorMessage = errMsg,
                )
            }

            // Apply original Home & Lock wallpapers separately via native WallpaperManager
            return@withLock try {
                val restoreOutcome = withContext(Dispatchers.IO) {
                    PaneWallpaperApplier.restoreSeparateHomeAndLock(
                        context = appCtx,
                        homePath = homePath,
                        lockPath = lockPath,
                        restoreHome = restoreHome,
                        restoreLock = restoreLock,
                    )
                }

                // Rule 8: NEVER clear local state or report reverted=true if Home Screen restoration failed
                if (!restoreOutcome.overallReverted) {
                    val errMsg = (restoreOutcome.errorMessage ?: "Failed to restore original wallpaper").take(260)
                    store.recordSyncError(errMsg)
                    reportRevertOutcomeToServer(
                        context = appCtx,
                        store = store,
                        ack = PendingRevertAck(
                            tempWallpaperId = current.id,
                            reverted = false,
                            homeRestored = restoreOutcome.homeRestored,
                            lockRestored = restoreOutcome.lockRestored,
                            errorMessage = errMsg,
                        ),
                    )
                    PaneNotificationHelper.showNotification(
                        context = appCtx,
                        title = "Could Not Restore Original Wallpaper",
                        body = errMsg,
                        category = "wallpaper",
                        dedupKey = "temp-revert-failed:${current.id}",
                    )
                    return@withLock RevertRunResult(
                        outcome = SyncOutcome.RETRY,
                        decision = TempRevertDecision.PROCEED,
                        reverted = false,
                        homeRestored = restoreOutcome.homeRestored,
                        lockRestored = restoreOutcome.lockRestored,
                        errorMessage = errMsg,
                    )
                }

                store.clearActiveTempWallpaper(expectedId = current.id)
                store.cleanupLastAppliedTempFile()
                cancelScheduledRevert(appCtx)

                val ack = PendingRevertAck(
                    tempWallpaperId = current.id,
                    reverted = true,
                    homeRestored = restoreOutcome.homeRestored,
                    lockRestored = restoreOutcome.lockRestored,
                    errorMessage = restoreOutcome.errorMessage,
                )
                reportRevertOutcomeToServer(appCtx, store, ack)

                val body = when {
                    restoreOutcome.homeRestored && restoreOutcome.lockRestored ->
                        "Your original Home & Lock Screen wallpapers were restored."
                    restoreOutcome.homeRestored && restoreOutcome.partialLockBlocked ->
                        "Your original Home Screen wallpaper was restored (Lock Screen restoration was restricted by OEM/OS)."
                    restoreOutcome.homeRestored ->
                        "Your original Home Screen wallpaper was restored."
                    restoreOutcome.lockRestored ->
                        "Your original Lock Screen wallpaper was restored."
                    else ->
                        "Your original wallpaper was restored."
                }
                PaneNotificationHelper.showNotification(
                    context = appCtx,
                    title = "Original Wallpaper Restored",
                    body = body,
                    category = "wallpaper",
                    dedupKey = "temp-reverted:${current.id}",
                )

                RevertRunResult(
                    outcome = SyncOutcome.SUCCESS,
                    decision = TempRevertDecision.PROCEED,
                    reverted = true,
                    homeRestored = restoreOutcome.homeRestored,
                    lockRestored = restoreOutcome.lockRestored,
                    errorMessage = restoreOutcome.errorMessage,
                )
            } catch (err: Exception) {
                val errMsg = (err.message ?: "Failed to restore original wallpaper").take(260)
                store.recordSyncError(errMsg)
                reportRevertOutcomeToServer(
                    context = appCtx,
                    store = store,
                    ack = PendingRevertAck(
                        tempWallpaperId = current.id,
                        reverted = false,
                        homeRestored = false,
                        lockRestored = false,
                        errorMessage = errMsg,
                    ),
                )
                RevertRunResult(
                    outcome = SyncOutcome.RETRY,
                    decision = TempRevertDecision.PROCEED,
                    reverted = false,
                    homeRestored = false,
                    lockRestored = false,
                    errorMessage = errMsg,
                )
            }
        }

        internal suspend fun reportRevertOutcomeToServer(
            context: Context,
            store: PaneTrustStore,
            ack: PendingRevertAck,
        ) {
            store.savePendingRevertAck(ack)
            val flushed = PaneRevertAckSyncWorker.tryFlushPendingAck(store)
            if (!flushed) {
                PaneRevertAckSyncWorker.schedule(context)
            }
        }
    }

    override suspend fun getForegroundInfo(): ForegroundInfo {
        val notification = PaneNotificationHelper.buildForegroundSyncNotification(
            applicationContext,
            "Restoring original wallpaper…",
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
        val tempId = inputData.getString(INPUT_TEMP_ID)?.takeIf { it.isNotBlank() }
        val version = inputData.getLong(INPUT_TEMP_VERSION, 0L)
        val forceImmediate = inputData.getBoolean(INPUT_FORCE_IMMEDIATE, false)
        val res = runRevertPipeline(
            context = applicationContext,
            expectedTempId = tempId,
            expectedVersion = version,
            forceImmediate = forceImmediate,
        )
        return when (res.outcome) {
            SyncOutcome.SUCCESS -> Result.success()
            SyncOutcome.RETRY -> Result.retry()
            SyncOutcome.FAILURE -> Result.failure()
        }
    }
}

/**
 * Network-constrained one-shot worker that delivers a locally completed revert confirmation
 * (`POST /api/temporary-wallpapers/:id/confirm-reverted`) as soon as connectivity returns.
 */
class PaneRevertAckSyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    companion object {
        const val UNIQUE_ACK_WORK_NAME = "pane_wallpaper_revert_ack_sync"

        fun schedule(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val req = OneTimeWorkRequestBuilder<PaneRevertAckSyncWorker>()
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
                .build()
            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                UNIQUE_ACK_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                req,
            )
        }

        fun cancel(context: Context) {
            WorkManager.getInstance(context.applicationContext)
                .cancelUniqueWork(UNIQUE_ACK_WORK_NAME)
        }

        internal suspend fun tryFlushPendingAck(store: PaneTrustStore): Boolean {
            val ack = store.getPendingRevertAck() ?: return true
            val serverUrl = store.getServerUrl() ?: return false
            if (!store.hasValidSession() || !PanePolicy.isAllowedServerUrl(serverUrl)) return false

            val encId = URLEncoder.encode(ack.tempWallpaperId, "UTF-8")
            val payload = JSONObject().apply {
                put("reverted", ack.reverted)
                put("homeRestored", ack.homeRestored)
                put("lockRestored", ack.lockRestored)
                if (!ack.errorMessage.isNullOrBlank()) {
                    put("errorMessage", ack.errorMessage)
                }
            }.toString()

            return try {
                val (code, _) = withContext(Dispatchers.IO) {
                    PaneSyncWorker.authedPostJsonWithBody(
                        store = store,
                        serverUrl = serverUrl,
                        path = "/api/temporary-wallpapers/$encId/confirm-reverted",
                        jsonBody = payload,
                    )
                }
                if (code in 200..299 || code == 400 || code == 404 || code == 409) {
                    store.clearPendingRevertAck()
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
        return if (tryFlushPendingAck(store)) Result.success() else Result.retry()
    }
}
