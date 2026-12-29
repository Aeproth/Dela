package com.dela.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import com.google.firebase.messaging.RemoteMessage

/**
 * Debug/test-only BroadcastReceiver for deterministic simulated FCM delivery testing over adb
 * (completely absent from `src/main` and release APKs!).
 *
 * Supported adb test commands on `com.dela.app.test`:
 * - Simulate high-priority FCM data wakeup through the exact same `DelaFirebaseMessagingService`
 *   pipeline (including WorkManager enqueue, token refresh, download, WallpaperManager apply,
 *   notification, and `/sync-ack`):
 *     adb shell am broadcast -a com.dela.app.test.DEBUG_SIMULATE_FCM \
 *       -n com.dela.app.test/com.dela.app.DelaDebugFcmReceiver \
 *       --es type device_surface_update --es reason manual_sync --es debounceMs 0
 *
 * - Simulate `onDeletedMessages()` full catch-up sync:
 *     adb shell am broadcast -a com.dela.app.test.DEBUG_SIMULATE_FCM \
 *       -n com.dela.app.test/com.dela.app.DelaDebugFcmReceiver --ez deletedMessages true
 *
 * - Lock out `DelaLanSyncService` so pure FCM / WorkManager tests prove zero LAN fallback:
 *     adb shell am broadcast -a com.dela.app.test.DEBUG_SET_LAN_LOCKOUT \
 *       -n com.dela.app.test/com.dela.app.DelaDebugFcmReceiver --ez enabled true
 *
 * - Trigger overdue revert check immediately:
 *     adb shell am broadcast -a com.dela.app.test.DEBUG_TRIGGER_REVERT_NOW \
 *       -n com.dela.app.test/com.dela.app.DelaDebugFcmReceiver
 */
class DelaDebugFcmReceiver : BroadcastReceiver() {

    companion object {
        const val ACTION_SIMULATE_FCM = "com.dela.app.test.DEBUG_SIMULATE_FCM"
        const val ACTION_SET_LAN_LOCKOUT = "com.dela.app.test.DEBUG_SET_LAN_LOCKOUT"
        const val ACTION_TRIGGER_REVERT_NOW = "com.dela.app.test.DEBUG_TRIGGER_REVERT_NOW"
        private const val TAG = "DelaDelivery"
    }

    override fun onReceive(context: Context, intent: Intent) {
        // Defense-in-depth runtime guard in addition to debug-only sourceSet exclusion
        if (!BuildConfig.DEBUG && !BuildConfig.APPLICATION_ID.endsWith(".test")) {
            return
        }
        val appCtx = context.applicationContext
        val store = DelaTrustStore(appCtx)

        when (intent.action) {
            ACTION_SET_LAN_LOCKOUT -> {
                val enabled = intent.getBooleanExtra("enabled", true)
                store.setDebugLanLockoutEnabled(enabled)
                if (enabled) {
                    DelaLanSyncService.stop(appCtx)
                }
                Log.i(TAG, "event=debug_lan_lockout enabled=$enabled lanRunning=${DelaLanSyncService.isRunning()}")
            }
            ACTION_TRIGGER_REVERT_NOW -> {
                Log.i(TAG, "event=debug_trigger_revert_now")
                DelaWallpaperRevertWorker.rescheduleOrRunIfDue(appCtx)
            }
            ACTION_SIMULATE_FCM -> {
                if (intent.getBooleanExtra("deletedMessages", false)) {
                    DelaFirebaseMessagingService.handleDeletedMessages(appCtx, source = "SIMULATED_FCM")
                    return
                }
                val data = LinkedHashMap<String, String>()
                val keys = listOf(
                    "type",
                    "deviceId",
                    "delaId",
                    "seq",
                    "reason",
                    "debounceMs",
                    "syncUpdatedAt",
                    "deliveryId",
                    "tempWallpaperId",
                    "durationMs",
                    "expiresAt",
                    "noteId",
                    "grantId",
                )
                for (k in keys) {
                    val v = intent.getStringExtra(k)
                    if (!v.isNullOrBlank()) {
                        data[k] = v
                    }
                }
                if (!data.containsKey("type")) {
                    data["type"] = "device_surface_update"
                }
                if (!data.containsKey("deviceId")) {
                    store.getDeviceId()?.let { data["deviceId"] = it }
                }
                if (data["type"] == "device_surface_update" && !data.containsKey("reason")) {
                    data["reason"] = "manual_sync"
                }
                val priority = intent.getIntExtra("priority", RemoteMessage.PRIORITY_HIGH)
                val originalPriority = intent.getIntExtra("originalPriority", RemoteMessage.PRIORITY_HIGH)
                DelaFirebaseMessagingService.handleIncomingFcmData(
                    context = appCtx,
                    data = data,
                    priority = priority,
                    originalPriority = originalPriority,
                    source = "SIMULATED_FCM",
                )
            }
        }
    }
}
