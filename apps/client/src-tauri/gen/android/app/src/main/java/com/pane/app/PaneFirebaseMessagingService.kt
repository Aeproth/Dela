package com.pane.app

import android.content.Context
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

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        val appCtx = applicationContext
        val store = PaneTrustStore(appCtx)
        store.saveFcmToken(token)
        if (store.hasValidSession()) {
            PaneFcmTokenSyncWorker.schedule(appCtx)
        }
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        val appCtx = applicationContext
        val store = PaneTrustStore(appCtx)

        // Track FCM high-priority deprioritization diagnostics without logging payload secrets
        if (message.originalPriority == RemoteMessage.PRIORITY_HIGH &&
            message.priority != RemoteMessage.PRIORITY_HIGH
        ) {
            store.recordFcmDeprioritized()
        }

        val action = PanePolicy.evaluateFcmPayload(
            data = message.data,
            localDeviceId = store.getDeviceId(),
            hasValidSession = store.hasValidSession(),
            lastAppliedMarkerLookup = { paneId -> store.getLastAppliedSyncMarker(paneId) },
        )

        when (action) {
            is FcmMessageAction.WakeSurfaceSync -> {
                // Immediately enqueue WorkManager (expedited for manual Send Pane, debounced otherwise).
                // Never block onMessageReceived() with network I/O or WallpaperManager IPC.
                PanePushBridge.onRemoteSurfaceWakeup(
                    context = appCtx,
                    paneId = action.paneId,
                    debounceMs = if (action.immediate) 0L else action.debounceMs,
                    immediate = action.immediate,
                )
            }
            is FcmMessageAction.RevokeGrant -> {
                PanePushBridge.onTrustGrantRevoked(appCtx, action.grantId)
            }
            is FcmMessageAction.FetchStickyNote -> {
                PaneStickyNoteFetchWorker.schedule(appCtx, action.noteId)
            }
            FcmMessageAction.Ignore -> {
                // Unauthorized, wrong device, expired, or already-applied push — drop cleanly
            }
        }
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
        val store = PaneTrustStore(applicationContext)
        val serverUrl = store.getServerUrl() ?: return Result.success()
        val deviceId = store.getDeviceId() ?: return Result.success()
        val token = store.getFcmToken() ?: return Result.success()
        if (!store.hasValidSession() || !PanePolicy.isAllowedServerUrl(serverUrl)) {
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
                )
                Result.success()
            } else if (code == 401 || code == 404) {
                // Session expired or device not registered yet — next sign-in will re-sync cleanly
                Result.success()
            } else if (code >= 500 || code == 429) {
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
