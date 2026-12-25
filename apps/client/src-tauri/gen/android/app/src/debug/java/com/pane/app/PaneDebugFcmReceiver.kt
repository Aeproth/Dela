package com.pane.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import com.google.firebase.messaging.RemoteMessage

/**
 * Debug/test-only BroadcastReceiver for deterministic simulated FCM delivery testing over adb
 * (completely absent from `src/main` and release APKs!).
 *
 * Supported adb test commands on `com.pane.app.test`:
 * - Simulate high-priority FCM data wakeup through the exact same `PaneFirebaseMessagingService`
 *   pipeline (including WorkManager enqueue, token refresh, download, WallpaperManager apply,
 *   notification, and `/sync-ack`):
 *     adb shell am broadcast -a com.pane.app.test.DEBUG_SIMULATE_FCM \
 *       -n com.pane.app.test/com.pane.app.PaneDebugFcmReceiver \
 *       --es type device_surface_update --es reason manual_sync --es debounceMs 0
 *
 * - Simulate `onDeletedMessages()` full catch-up sync:
 *     adb shell am broadcast -a com.pane.app.test.DEBUG_SIMULATE_FCM \
 *       -n com.pane.app.test/com.pane.app.PaneDebugFcmReceiver --ez deletedMessages true
 *
 * - Lock out `PaneLanSyncService` so pure FCM / WorkManager tests prove zero LAN fallback:
 *     adb shell am broadcast -a com.pane.app.test.DEBUG_SET_LAN_LOCKOUT \
 *       -n com.pane.app.test/com.pane.app.PaneDebugFcmReceiver --ez enabled true
 *
 * - Trigger overdue revert check immediately:
 *     adb shell am broadcast -a com.pane.app.test.DEBUG_TRIGGER_REVERT_NOW \
 *       -n com.pane.app.test/com.pane.app.PaneDebugFcmReceiver
 */
class PaneDebugFcmReceiver : BroadcastReceiver() {

    companion object {
        const val ACTION_SIMULATE_FCM = "com.pane.app.test.DEBUG_SIMULATE_FCM"
        const val ACTION_SET_LAN_LOCKOUT = "com.pane.app.test.DEBUG_SET_LAN_LOCKOUT"
        const val ACTION_TRIGGER_REVERT_NOW = "com.pane.app.test.DEBUG_TRIGGER_REVERT_NOW"
        private const val TAG = "PaneDelivery"
    }

    override fun onReceive(context: Context, intent: Intent) {
        // Defense-in-depth runtime guard in addition to debug-only sourceSet exclusion
        if (!BuildConfig.DEBUG && !BuildConfig.APPLICATION_ID.endsWith(".test")) {
            return
        }
        val appCtx = context.applicationContext
        val store = PaneTrustStore(appCtx)

        when (intent.action) {
            ACTION_SET_LAN_LOCKOUT -> {
                val enabled = intent.getBooleanExtra("enabled", true)
                store.setDebugLanLockoutEnabled(enabled)
                if (enabled) {
                    PaneLanSyncService.stop(appCtx)
                }
                Log.i(TAG, "event=debug_lan_lockout enabled=$enabled lanRunning=${PaneLanSyncService.isRunning()}")
            }
            ACTION_TRIGGER_REVERT_NOW -> {
                Log.i(TAG, "event=debug_trigger_revert_now")
                PaneWallpaperRevertWorker.rescheduleOrRunIfDue(appCtx)
            }
            ACTION_SIMULATE_FCM -> {
                if (intent.getBooleanExtra("deletedMessages", false)) {
                    PaneFirebaseMessagingService.handleDeletedMessages(appCtx, source = "SIMULATED_FCM")
                    return
                }
                val data = LinkedHashMap<String, String>()
                val keys = listOf(
                    "type",
                    "deviceId",
                    "paneId",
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
                PaneFirebaseMessagingService.handleIncomingFcmData(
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
