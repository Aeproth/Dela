package com.pane.app

import android.content.Context
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

/**
 * Firebase Cloud Messaging receiver for cross-network internet wakeups.
 *
 * Security & architecture guarantees:
 * - Data-only messages wake Android even when the Pane UI is backgrounded or swiped away
 *   (Force Stop in Android System Settings cannot be bypassed; app-open sync handles recovery).
 * - NEVER downloads images, decodes bitmaps, or invokes `WallpaperManager` inside
 *   `onMessageReceived()`; validates payload + `deviceId` binding via `PanePolicy.evaluateFcmPayload`
 *   and immediately hands off to expedited `WorkManager` (`PaneSyncWorker` / `PaneStickyNoteFetchWorker`).
 * - Records FCM priority deprioritization diagnostics (`originalPriority` vs `priority`) without
 *   logging tokens or private URLs.
 * - Token rotations (`onNewToken`) persist locally and schedule a one-shot `NetworkType.CONNECTED`
 *   `PaneFcmTokenSyncWorker` so offline token rotations upload automatically upon reconnect.
 */
class PaneFirebaseMessagingService : FirebaseMessagingService() {

    companion object {
        private const val TAG = "PaneDelivery"

        /**
         * Shared FCM data-message entry point used by both real `FirebaseMessagingService.onMessageReceived`
         * and debug-only `PaneDebugFcmReceiver` (simulated FCM testing). Never logs tokens or secrets.
         */
        internal fun handleIncomingFcmData(
            context: Context,
            data: Map<String, String>,
            priority: Int,
            originalPriority: Int,
            source: String,
        ) {
            val appCtx = context.applicationContext
            if (!PaneTrustStore.isDeviceUnlocked(appCtx)) {
                Log.w(TAG, "event=fcm_deferred_direct_boot source=$source")
                return
            }
            val store = PaneTrustStore(appCtx)
            // Self-heal any overdue 24h revert on incoming FCM wakeup
            runCatching { PaneWallpaperRevertWorker.rescheduleOrRunIfDue(appCtx) }
            val msgType = data["type"]?.trim().orEmpty().ifBlank { "unknown" }
            val deliveryId = data["deliveryId"]?.trim()?.takeIf { it.isNotBlank() }
                ?: data["tempWallpaperId"]?.trim()?.takeIf { it.isNotBlank() }
                ?: "none"
            Log.i(
                TAG,
                "event=fcm_received source=$source type=$msgType deliveryId=$deliveryId priority=$priority originalPriority=$originalPriority",
            )

            // Track FCM high-priority deprioritization diagnostics without logging payload secrets
            if (originalPriority == RemoteMessage.PRIORITY_HIGH &&
                priority != RemoteMessage.PRIORITY_HIGH
            ) {
                store.recordFcmDeprioritized()
                Log.w(
                    TAG,
                    "event=fcm_deprioritized source=$source deliveryId=$deliveryId priority=$priority originalPriority=$originalPriority",
                )
            }

            // Check Keystore availability explicitly so transient Android Keystore lockouts
            // schedule a WorkManager retry instead of silently dropping the wakeup!
            val tokenLoad = store.loadSecureTokensDetailed()
            val serverUrl = store.getServerUrl()
            val localDeviceId = store.getDeviceId()
            if (tokenLoad.temporarilyUnavailable) {
                if (!serverUrl.isNullOrBlank() && PanePolicy.isAllowedServerUrl(serverUrl) && !localDeviceId.isNullOrBlank()) {
                    Log.w(TAG, "event=fcm_keystore_unavailable_retry source=$source deliveryId=$deliveryId")
                    PaneSyncWorker.scheduleDebouncedSync(
                        context = appCtx,
                        delayMs = 0L,
                        paneId = data["paneId"]?.trim()?.takeIf { it.isNotBlank() },
                        immediate = true,
                        source = "${source}_keystore_retry",
                    )
                }
                return
            }

            val hasSession = !serverUrl.isNullOrBlank() &&
                PanePolicy.isAllowedServerUrl(serverUrl) &&
                !localDeviceId.isNullOrBlank() &&
                !tokenLoad.tokens?.accessToken.isNullOrBlank()

            val action = PanePolicy.evaluateFcmPayload(
                data = data,
                localDeviceId = localDeviceId,
                hasValidSession = hasSession,
                lastAppliedMarkerLookup = { paneId -> store.getLastAppliedSyncMarker(paneId) },
                isDeliveryAlreadyApplied = { id ->
                    store.hasAppliedDeliveryId(id) || store.hasSupersededDeliveryId(id)
                },
            )

            when (action) {
                is FcmMessageAction.WakeSurfaceSync -> {
                    // Immediately enqueue WorkManager (expedited for manual Send Pane, debounced otherwise).
                    // Never block onMessageReceived() with network I/O or WallpaperManager IPC.
                    Log.i(
                        TAG,
                        "event=fcm_enqueue_sync source=$source deliveryId=$deliveryId paneId=${action.paneId ?: "all"} immediate=${action.immediate}",
                    )
                    PanePushBridge.onRemoteSurfaceWakeup(
                        context = appCtx,
                        paneId = action.paneId,
                        debounceMs = if (action.immediate) 0L else action.debounceMs,
                        immediate = action.immediate,
                        source = source,
                    )
                }
                is FcmMessageAction.RevokeGrant -> {
                    Log.i(TAG, "event=fcm_revoke_grant source=$source grantId=${action.grantId}")
                    PanePushBridge.onTrustGrantRevoked(appCtx, action.grantId)
                }
                is FcmMessageAction.FetchStickyNote -> {
                    Log.i(TAG, "event=fcm_fetch_sticky source=$source noteId=${action.noteId}")
                    PaneStickyNoteFetchWorker.schedule(appCtx, action.noteId)
                }
                FcmMessageAction.Ignore -> {
                    Log.i(TAG, "event=fcm_ignored source=$source type=$msgType deliveryId=$deliveryId")
                }
            }
        }

        internal fun handleDeletedMessages(context: Context, source: String) {
            val appCtx = context.applicationContext
            if (!PaneTrustStore.isDeviceUnlocked(appCtx)) {
                Log.w(TAG, "event=fcm_deleted_deferred_direct_boot source=$source")
                return
            }
            val store = PaneTrustStore(appCtx)
            // Self-heal any overdue 24h revert on incoming FCM wakeup
            runCatching { PaneWallpaperRevertWorker.rescheduleOrRunIfDue(appCtx) }
            Log.i(TAG, "event=fcm_deleted_messages source=$source")
            val tokenLoad = store.loadSecureTokensDetailed()
            val hasSessionOrPendingKeystore = tokenLoad.temporarilyUnavailable || store.hasValidSession()
            if (hasSessionOrPendingKeystore) {
                PanePushBridge.onRemoteSurfaceWakeup(
                    context = appCtx,
                    paneId = null,
                    debounceMs = 0L,
                    immediate = true,
                    source = "${source}_deleted_messages",
                )
            }
        }
    }

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        val appCtx = applicationContext
        val store = PaneTrustStore(appCtx)
        store.saveFcmToken(token)
        Log.i(TAG, "event=fcm_new_token source=FCM")
        if (store.hasValidSession() || store.loadSecureTokensDetailed().temporarilyUnavailable) {
            PaneFcmTokenSyncWorker.schedule(appCtx)
        }
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        handleIncomingFcmData(
            context = applicationContext,
            data = message.data,
            priority = message.priority,
            originalPriority = message.originalPriority,
            source = "FCM",
        )
    }

    override fun onDeletedMessages() {
        super.onDeletedMessages()
        handleDeletedMessages(applicationContext, source = "FCM")
    }
}

/**
 * One-shot, network-constrained WorkManager job that securely uploads or rotates the device's
 * FCM registration token to `PUT /api/devices/:id/push-token`, even while the app UI is closed
 * or recovering from offline mode. Zero periodic polling.
 */
class PaneFcmTokenSyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    companion object {
        const val UNIQUE_TOKEN_WORK_NAME = "pane_fcm_token_sync_work"

        fun schedule(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()

            val request = OneTimeWorkRequestBuilder<PaneFcmTokenSyncWorker>()
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
                .build()

            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                UNIQUE_TOKEN_WORK_NAME,
                ExistingWorkPolicy.REPLACE,
                request,
            )
        }

        fun cancel(context: Context) {
            WorkManager.getInstance(context.applicationContext)
                .cancelUniqueWork(UNIQUE_TOKEN_WORK_NAME)
        }
    }

    override suspend fun doWork(): Result {
        if (!PaneTrustStore.isDeviceUnlocked(applicationContext)) {
            return Result.retry()
        }
        val store = PaneTrustStore(applicationContext)
        val startAuthGen = store.getAuthGeneration()
        val serverUrl = store.getServerUrl() ?: return Result.success()
        val deviceId = store.getDeviceId() ?: return Result.success()
        val token = store.getFcmToken() ?: return Result.success()
        val tokenLoad = store.loadSecureTokensDetailed()
        if (tokenLoad.temporarilyUnavailable) {
            return Result.retry()
        }
        if (tokenLoad.tokens?.accessToken.isNullOrBlank() || !PanePolicy.isAllowedServerUrl(serverUrl)) {
            return Result.success()
        }

        return try {
            val encodedDeviceId = URLEncoder.encode(deviceId, "UTF-8")
            val body = JSONObject().apply {
                put("pushProvider", "fcm")
                put("pushToken", token)
            }.toString()

            val (code, respBody) = PaneSyncWorker.authedPutJson(
                store = store,
                serverUrl = serverUrl,
                path = "/api/devices/$encodedDeviceId/push-token",
                jsonBody = body,
            )

            // Guard against logout or account switch while PUT /push-token was in flight!
            if (store.getAuthGeneration() != startAuthGen) {
                return Result.success()
            }

            if (code in 200..299) {
                store.markFcmTokenSynced(token)
                val serverFcmConfigured = runCatching {
                    JSONObject(respBody ?: "{}")
                        .optJSONObject("pushCapabilities")
                        ?.optBoolean("fcmConfigured", false)
                        ?: false
                }.getOrDefault(false)
                store.setServerFcmConfigured(serverFcmConfigured)

                // If both phone and server confirm FCM is active, stop LAN foreground service to save battery
                if (serverFcmConfigured && PaneLanSyncService.isRunning()) {
                    PaneLanSyncService.stop(applicationContext)
                }

                // Single one-shot catch-up in case a push arrived while the previous token was stale
                PanePushBridge.onRemoteSurfaceWakeup(
                    context = applicationContext,
                    paneId = null,
                    debounceMs = 0L,
                    immediate = true,
                    source = "fcm_token_sync",
                )
                Result.success()
            } else if (code == 401) {
                // H-5 FIX: Distinguish transient refresh/Keystore failure (retry!) from real logout
                val afterLoad = store.loadSecureTokensDetailed()
                if (afterLoad.temporarilyUnavailable || afterLoad.tokens != null) {
                    Result.retry()
                } else {
                    Result.success()
                }
            } else if (code == 404) {
                // Device not registered yet — next sign-in will re-sync cleanly
                Result.success()
            } else if (PanePolicy.isTransientHttpError(code)) {
                Result.retry()
            } else {
                Result.success()
            }
        } catch (_: IOException) {
            Result.retry()
        } catch (_: Exception) {
            Result.retry()
        }
    }
}

/**
 * Safe bridge for Firebase Messaging initialization & token retrieval.
 * Works cleanly both when `google-services.json` is bundled (real FCM active) AND before
 * Firebase credentials are added (honestly reports unconfigured without crashing).
 */
object PaneFcmManager {
    fun isFirebaseConfigured(context: Context): Boolean {
        val appCtx = context.applicationContext
        return runCatching {
            if (FirebaseApp.getApps(appCtx).isNotEmpty()) {
                true
            } else {
                FirebaseApp.initializeApp(appCtx) != null
            }
        }.getOrDefault(false)
    }

    fun fetchTokenAndSync(
        context: Context,
        onComplete: ((firebaseConfigured: Boolean, token: String?) -> Unit)? = null,
    ) {
        val appCtx = context.applicationContext
        val store = PaneTrustStore(appCtx)
        if (!isFirebaseConfigured(appCtx)) {
            onComplete?.invoke(false, null)
            return
        }

        runCatching {
            FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
                if (!task.isSuccessful) {
                    onComplete?.invoke(true, store.getFcmToken())
                    return@addOnCompleteListener
                }
                val token = task.result?.trim()?.takeIf { it.length >= 8 }
                if (token != null) {
                    store.saveFcmToken(token)
                    if (store.hasValidSession() && !store.isFcmTokenSynced(token)) {
                        PaneFcmTokenSyncWorker.schedule(appCtx)
                    }
                }
                onComplete?.invoke(true, token)
            }
        }.onFailure {
            onComplete?.invoke(false, store.getFcmToken())
        }
    }
}
