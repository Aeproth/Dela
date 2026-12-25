package com.pane.app

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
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
 * Pure API-24+ strict RFC3339/ISO-8601 timestamp parser (no `java.time.Instant` requirement on Android 7.x).
 * Supports `Z` and explicit offsets (`+02:00`, `-05:00`) as well as 1..9 fractional digits,
 * rejecting out-of-range calendar dates cleanly via `isLenient = false`.
 */
object IsoTimeParser {
    private val ISO_REGEX =
        Regex("^(\\d{4})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2}):(\\d{2})(?:\\.(\\d{1,9}))?(Z|([+-])(\\d{2}):(\\d{2}))$")

    fun parseUtcEpochMs(iso: String?): Long? {
        if (iso.isNullOrBlank()) return null
        val match = ISO_REGEX.matchEntire(iso.trim()) ?: return null
        val year = match.groupValues[1].toIntOrNull() ?: return null
        val month = match.groupValues[2].toIntOrNull() ?: return null
        val day = match.groupValues[3].toIntOrNull() ?: return null
        val hour = match.groupValues[4].toIntOrNull() ?: return null
        val minute = match.groupValues[5].toIntOrNull() ?: return null
        val second = match.groupValues[6].toIntOrNull() ?: return null
        if (month !in 1..12 || day !in 1..31 || hour !in 0..23 || minute !in 0..59 || second !in 0..59) {
            return null
        }
        val millisRaw = match.groupValues[7]
        val millis = when (millisRaw.length) {
            0 -> 0
            1 -> (millisRaw.toIntOrNull() ?: 0) * 100
            2 -> (millisRaw.toIntOrNull() ?: 0) * 10
            else -> millisRaw.substring(0, 3).toIntOrNull() ?: 0
        }
        val tzToken = match.groupValues[8]
        val offsetMs = if (tzToken == "Z") {
            0L
        } else {
            val sign = if (match.groupValues[9] == "-") -1L else 1L
            val offH = match.groupValues[10].toIntOrNull() ?: return null
            val offM = match.groupValues[11].toIntOrNull() ?: return null
            if (offH !in 0..23 || offM !in 0..59) return null
            sign * ((offH * 60L + offM) * 60_000L)
        }
        return runCatching {
            val cal = Calendar.getInstance(TimeZone.getTimeZone("UTC"))
            cal.isLenient = false
            cal.clear()
            cal.set(Calendar.YEAR, year)
            cal.set(Calendar.MONTH, month - 1)
            cal.set(Calendar.DAY_OF_MONTH, day)
            cal.set(Calendar.HOUR_OF_DAY, hour)
            cal.set(Calendar.MINUTE, minute)
            cal.set(Calendar.SECOND, second)
            cal.set(Calendar.MILLISECOND, millis)
            cal.timeInMillis - offsetMs
        }.getOrNull()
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
        const val ACTION_REVERT_ALARM_CHECK = "com.pane.app.action.REVERT_ALARM_CHECK"
        const val INPUT_TEMP_ID = "temp_wallpaper_id"
        const val INPUT_TEMP_VERSION = "temp_wallpaper_version"
        const val INPUT_FORCE_IMMEDIATE = "force_immediate"
        private const val EXPEDITED_NOTIFICATION_ID = 4406
        private const val REVERT_ALARM_REQUEST_CODE = 4407
        private const val TAG = "PaneDelivery"
        @Volatile
        private var revertInFlight: Boolean = false

        private fun buildRevertAlarmIntent(context: Context): PendingIntent {
            val appCtx = context.applicationContext
            val intent = Intent(appCtx, PaneRevertAlarmReceiver::class.java).setAction(ACTION_REVERT_ALARM_CHECK)
            val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            return PendingIntent.getBroadcast(appCtx, REVERT_ALARM_REQUEST_CODE, intent, flags)
        }

        /**
         * Play-safe inexact Doze wakeup complement (`setAndAllowWhileIdle`, zero `SCHEDULE_EXACT_ALARM`
         * permission required) so 24-hour / 2-minute reverts wake reliably across deep Doze.
         */
        private fun scheduleBackupAlarm(context: Context, triggerAtEpochMs: Long) {
            runCatching {
                val appCtx = context.applicationContext
                val am = appCtx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
                val pi = buildRevertAlarmIntent(appCtx)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtEpochMs, pi)
                } else {
                    am.set(AlarmManager.RTC_WAKEUP, triggerAtEpochMs, pi)
                }
            }
        }

        private fun cancelBackupAlarm(context: Context) {
            runCatching {
                val appCtx = context.applicationContext
                val am = appCtx.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
                am.cancel(buildRevertAlarmIntent(appCtx))
            }
        }

        fun scheduleRevertAt(
            context: Context,
            state: ActiveTempWallpaperState,
            replaceExisting: Boolean = true,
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
                scheduleBackupAlarm(context, state.revertAtEpochMs)
            } else {
                builder.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                cancelBackupAlarm(context)
            }

            val workPolicy = if (replaceExisting) {
                ExistingWorkPolicy.REPLACE
            } else {
                ExistingWorkPolicy.KEEP
            }

            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                UNIQUE_REVERT_WORK_NAME,
                workPolicy,
                builder.build(),
            )
        }

        fun cancelScheduledRevert(context: Context) {
            cancelBackupAlarm(context)
            WorkManager.getInstance(context.applicationContext)
                .cancelUniqueWork(UNIQUE_REVERT_WORK_NAME)
        }

        fun rescheduleOrRunIfDue(context: Context) {
            val appCtx = context.applicationContext
            if (!PaneTrustStore.isDeviceUnlocked(appCtx)) {
                return
            }
            val store = PaneTrustStore(appCtx)
            val active = store.getActiveTempWallpaper()
            if (active != null && !active.keptPermanent && active.revertAtEpochMs > 0L) {
                val overdue = PanePolicy.shouldRunOverdueRevertImmediately(active, System.currentTimeMillis())
                // Stage 3 FIX: If the revert deadline has ALREADY passed and no revert is currently
                // in flight, REPLACE any stale delayed WorkManager entry so restoration runs IMMEDIATELY!
                val replaceExisting = overdue && !revertInFlight
                if (overdue) {
                    Log.i(TAG, "event=revert_overdue_wakeup tempId=${active.id} replace=$replaceExisting")
                }
                scheduleRevertAt(appCtx, active, replaceExisting = replaceExisting)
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
            respectManualWallpaperChange: Boolean = !forceImmediate,
        ): RevertRunResult {
            if (!PaneTrustStore.isDeviceUnlocked(context.applicationContext)) {
                return RevertRunResult(SyncOutcome.RETRY, TempRevertDecision.PROCEED)
            }
            return PaneWallpaperStateLock.mutex.withLock {
                revertInFlight = true
                try {
                    runRevertPipelineLocked(
                        context = context,
                        expectedTempId = expectedTempId,
                        expectedVersion = expectedVersion,
                        forceImmediate = forceImmediate,
                        respectManualWallpaperChange = respectManualWallpaperChange,
                    )
                } finally {
                    revertInFlight = false
                }
            }
        }

        private suspend fun runRevertPipelineLocked(
            context: Context,
            expectedTempId: String?,
            expectedVersion: Long,
            forceImmediate: Boolean,
            respectManualWallpaperChange: Boolean = !forceImmediate,
        ): RevertRunResult {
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
                    return RevertRunResult(SyncOutcome.SUCCESS, decision)
                }
                TempRevertDecision.SKIP_NOT_DUE_YET -> {
                    if (active != null) {
                        scheduleRevertAt(appCtx, active)
                    }
                    return RevertRunResult(SyncOutcome.SUCCESS, decision)
                }
                TempRevertDecision.PROCEED -> {
                    // Proceed offline-first below!
                }
            }

            val current = active ?: return RevertRunResult(
                SyncOutcome.SUCCESS,
                TempRevertDecision.SKIP_NO_ACTIVE,
            )

            // Rule 10 + A-04: Determine which screens Pane originally modified.
            val (baseRestoreHome, baseRestoreLock) = PanePolicy.resolveRestoreTargets(
                target = current.target,
                homeApplied = current.homeApplied,
                lockApplied = current.lockApplied,
            )

            // Stage 3: Check `WallpaperManager.getWallpaperId(FLAG_SYSTEM / FLAG_LOCK)` per screen
            // BEFORE touching WallpaperManager whenever `respectManualWallpaperChange` is true
            // (both local 24h expiry AND server-driven `expired_pending_revert`). Only explicit
            // user-initiated "Restore Original Now" clicks override manual wallpaper changes.
            val (currentHomeId, currentLockId) = if (respectManualWallpaperChange) {
                PaneWallpaperApplier.readCurrentWallpaperIds(appCtx)
            } else {
                null to null
            }
            val perScreenPlan = PanePolicy.evaluatePerScreenRevertWithWallpaperIds(
                restoreHome = baseRestoreHome,
                restoreLock = baseRestoreLock,
                expectedHomeWallpaperId = current.appliedHomeWallpaperId,
                currentHomeWallpaperId = currentHomeId,
                expectedLockWallpaperId = current.appliedLockWallpaperId,
                currentLockWallpaperId = currentLockId,
            )

            if (perScreenPlan.skipAllBecauseUserChanged) {
                Log.i(TAG, "event=revert_skipped_user_changed tempId=${current.id}")
                store.clearActiveTempWallpaper(expectedId = current.id)
                store.markTempRecentlyReverted(current.id)
                store.cleanupLastAppliedTempFile()
                cancelScheduledRevert(appCtx)
                val skipMsg = "Kept your manually changed wallpaper instead of overwriting it."
                val ack = PendingRevertAck(
                    tempWallpaperId = current.id,
                    reverted = true,
                    homeRestored = false,
                    lockRestored = false,
                    errorMessage = skipMsg,
                )
                reportRevertOutcomeToServer(appCtx, store, ack)
                return RevertRunResult(
                    outcome = SyncOutcome.SUCCESS,
                    decision = TempRevertDecision.PROCEED,
                    reverted = true,
                    homeRestored = false,
                    lockRestored = false,
                    errorMessage = skipMsg,
                )
            }

            val restoreHome = perScreenPlan.shouldRestoreHome
            val restoreLock = perScreenPlan.shouldRestoreLock

            // Stage 3 OFFLINE-FIRST: Resolve cached local original backups FIRST without blocking
            // on network I/O (dead Wi-Fi or airplane mode will NEVER stall restoration for 30-60s).
            val serverUrl = store.getServerUrl()
            val hasOnlineSession = !serverUrl.isNullOrBlank() &&
                store.hasValidSession() &&
                PanePolicy.isAllowedServerUrl(serverUrl)

            val origAssetId = current.originalAssetId
            var homePath = current.localOriginalHomePath?.takeIf { store.hasValidOriginalFile(it) }
            var lockPath = current.localOriginalLockPath?.takeIf { store.hasValidOriginalFile(it) }

            var cachedAssetPath = origAssetId?.let { id ->
                val f = store.originalWallpaperFile(id)
                if (store.hasValidOriginalFile(f.absolutePath)) f.absolutePath
                else store.assetFile(id).absolutePath.takeIf { store.hasValidOriginalFile(it) }
            }

            val localPermHome = store.permanentLocalHomeOriginalFile().absolutePath
                .takeIf { store.hasValidOriginalFile(it) }
            val localPermLock = store.permanentLocalLockOriginalFile().absolutePath
                .takeIf { store.hasValidOriginalFile(it) }

            homePath = homePath ?: cachedAssetPath ?: localPermHome
            lockPath = lockPath ?: cachedAssetPath ?: localPermLock ?: homePath

            // Only touch the network BEFORE restoring if a required local backup file is genuinely missing
            val missingBeforeNetwork = (restoreHome && homePath == null) ||
                (!restoreHome && restoreLock && lockPath == null)
            if (missingBeforeNetwork && !origAssetId.isNullOrBlank() && hasOnlineSession) {
                try {
                    val encAsset = URLEncoder.encode(origAssetId, "UTF-8")
                    val dl = withContext(Dispatchers.IO) {
                        PaneSyncWorker.authedDownloadStreamWithStatus(
                            store = store,
                            serverUrl = serverUrl!!,
                            path = "/api/assets/$encAsset",
                        ) { stream, expectedLen, resolvedSha ->
                            store.saveOriginalWallpaperFromStreamVerified(origAssetId, stream, expectedLen, resolvedSha)
                        }
                    }
                    if (dl.ok) {
                        cachedAssetPath = store.originalWallpaperFile(origAssetId).absolutePath
                        homePath = homePath ?: cachedAssetPath
                        lockPath = lockPath ?: cachedAssetPath ?: homePath
                    }
                } catch (_: Exception) {
                    // Continue to honest missing-baseline handling below
                }
            }

            val missingRequiredBackup = (restoreHome && homePath == null) ||
                (!restoreHome && restoreLock && lockPath == null)

            if (missingRequiredBackup) {
                // M-2 FIX: If the original exists on server (`origAssetId != null`), schedule a
                // network-constrained retry so restoring succeeds automatically once online!
                if (!origAssetId.isNullOrBlank()) {
                    val retryReq = OneTimeWorkRequestBuilder<PaneWallpaperRevertWorker>()
                        .setConstraints(
                            Constraints.Builder()
                                .setRequiredNetworkType(NetworkType.CONNECTED)
                                .build(),
                        )
                        .setInputData(
                            Data.Builder()
                                .putString(INPUT_TEMP_ID, current.id)
                                .putLong(INPUT_TEMP_VERSION, current.version)
                                .putBoolean(INPUT_FORCE_IMMEDIATE, false)
                                .build(),
                        )
                        .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                        .build()
                    WorkManager.getInstance(appCtx).enqueueUniqueWork(
                        UNIQUE_REVERT_WORK_NAME,
                        ExistingWorkPolicy.REPLACE,
                        retryReq,
                    )
                    return RevertRunResult(
                        outcome = SyncOutcome.SUCCESS,
                        decision = TempRevertDecision.PROCEED,
                        reverted = false,
                        homeRestored = false,
                        lockRestored = false,
                        errorMessage = "Waiting for internet connection to download your original wallpaper backup.",
                    )
                }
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
                return RevertRunResult(
                    outcome = SyncOutcome.SUCCESS,
                    decision = TempRevertDecision.PROCEED,
                    reverted = false,
                    homeRestored = false,
                    lockRestored = false,
                    errorMessage = errMsg,
                )
            }

            // Apply original Home & Lock wallpapers separately via native WallpaperManager
            return try {
                val restoreOutcome = withContext(Dispatchers.IO) {
                    PaneWallpaperApplier.restoreSeparateHomeAndLock(
                        context = appCtx,
                        homePath = homePath,
                        lockPath = lockPath,
                        restoreHome = restoreHome,
                        restoreLock = restoreLock,
                    )
                }

                // Rule 8: NEVER clear local state or report reverted=true if restoration failed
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
                    return RevertRunResult(
                        outcome = SyncOutcome.RETRY,
                        decision = TempRevertDecision.PROCEED,
                        reverted = false,
                        homeRestored = restoreOutcome.homeRestored,
                        lockRestored = restoreOutcome.lockRestored,
                        errorMessage = errMsg,
                    )
                }

                store.clearActiveTempWallpaper(expectedId = current.id)
                store.markTempRecentlyReverted(current.id)
                store.cleanupLastAppliedTempFile()
                cancelScheduledRevert(appCtx)
                Log.i(
                    TAG,
                    "event=revert_succeeded tempId=${current.id} home=${restoreOutcome.homeRestored} lock=${restoreOutcome.lockRestored} homeUserChanged=${perScreenPlan.homeUserChanged} lockUserChanged=${perScreenPlan.lockUserChanged}",
                )

                val partialSkipNote = when {
                    perScreenPlan.homeUserChanged -> "Home Screen kept your manually changed wallpaper."
                    perScreenPlan.lockUserChanged -> "Lock Screen kept your manually changed wallpaper."
                    else -> null
                }
                val combinedNote = listOfNotNull(restoreOutcome.errorMessage, partialSkipNote)
                    .joinToString(" ")
                    .ifBlank { null }

                val ack = PendingRevertAck(
                    tempWallpaperId = current.id,
                    reverted = true,
                    homeRestored = restoreOutcome.homeRestored,
                    lockRestored = restoreOutcome.lockRestored,
                    errorMessage = combinedNote,
                )
                reportRevertOutcomeToServer(appCtx, store, ack)

                val body = when {
                    restoreOutcome.homeRestored && restoreOutcome.lockRestored ->
                        "Your original Home & Lock Screen wallpapers were restored."
                    restoreOutcome.homeRestored && perScreenPlan.lockUserChanged ->
                        "Your original Home Screen wallpaper was restored (Lock Screen kept your newer choice)."
                    restoreOutcome.lockRestored && perScreenPlan.homeUserChanged ->
                        "Your original Lock Screen wallpaper was restored (Home Screen kept your newer choice)."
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
                    errorMessage = combinedNote,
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
            val flushed = PaneRevertAckSyncWorker.tryFlushPendingAckLocked(store)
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

        /**
         * Must be invoked while holding `PaneWallpaperStateLock.mutex` (called directly from
         * `PaneSyncWorker.runSyncPipeline` / `PaneWallpaperRevertWorker.runRevertPipeline` or
         * wrapped with `withLock` inside `PaneRevertAckSyncWorker.doWork()`).
         */
        internal suspend fun tryFlushPendingAckLocked(store: PaneTrustStore): Boolean {
            val ack = store.getPendingRevertAck() ?: return true
            val serverUrl = store.getServerUrl() ?: return true
            val tokenLoad = store.loadSecureTokensDetailed()
            if (tokenLoad.temporarilyUnavailable) return false
            if (tokenLoad.tokens?.accessToken.isNullOrBlank() || !PanePolicy.isAllowedServerUrl(serverUrl)) {
                store.clearPendingRevertAck()
                return true
            }

            val encId = URLEncoder.encode(ack.tempWallpaperId, "UTF-8")
            val payload = JSONObject().apply {
                put("reverted", ack.reverted)
                put("homeRestored", ack.homeRestored)
                put("lockRestored", ack.lockRestored)
                if (!ack.errorMessage.isNullOrBlank()) {
                    put("errorMessage", ack.errorMessage)
                }
            }.toString()

            val startAuthGen = store.getAuthGeneration()
            return try {
                val (code, _) = withContext(Dispatchers.IO) {
                    PaneSyncWorker.authedPostJsonWithBody(
                        store = store,
                        serverUrl = serverUrl,
                        path = "/api/temporary-wallpapers/$encId/confirm-reverted",
                        jsonBody = payload,
                    )
                }
                if (store.getAuthGeneration() != startAuthGen) {
                    return true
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
        val flushed = PaneWallpaperStateLock.mutex.withLock {
            tryFlushPendingAckLocked(store)
        }
        return if (flushed) Result.success() else Result.retry()
    }
}
