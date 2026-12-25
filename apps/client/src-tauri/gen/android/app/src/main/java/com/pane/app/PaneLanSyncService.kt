package com.pane.app

import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Unified push wakeup entrypoint for Android.
 *
 * Today: invoked by `PaneLanSyncService` when a `device_surface_update` arrives over LAN WebSocket.
 * Future FCM phase: `FirebaseMessagingService.onMessageReceived` calls this exact same method
 * so debounced WorkManager rendering, trust-grant verification, WallpaperManager, and Sticky Board
 * Widget updates work identically over the internet with zero duplicated logic.
 */
object PanePushBridge {
    fun onRemoteSurfaceWakeup(
        context: Context,
        paneId: String?,
        debounceMs: Long,
        immediate: Boolean = false,
        source: String = "push",
    ) {
        PaneSyncWorker.scheduleDebouncedSync(
            context = context,
            delayMs = debounceMs,
            paneId = paneId,
            immediate = immediate,
            source = source,
        )
    }

    fun onTrustGrantRevoked(context: Context, grantId: String) {
        val store = PaneTrustStore(context)
        if (grantId.isNotBlank()) {
            store.removeTrustGrant(grantId)
        }
        PaneSyncWorker.cancelPendingSync(context)
    }
}

/**
 * Opt-in Android 14+-compliant Foreground Service (`foregroundServiceType="dataSync"`)
 * maintaining a lightweight LAN WebSocket connection so trusted friends' wallpaper and
 * Sticky Board edits arrive automatically even when the Pane UI is closed.
 *
 * Respects Android OS limits:
 * - Only runs when explicitly enabled by the user.
 * - Uses OkHttp WebSocket ping frames + bounded exponential backoff (no busy polling).
 * - Immediately stops itself if the user signs out or disables LAN background sync.
 */
class PaneLanSyncService : Service() {

    companion object {
        private const val ACTION_START = "com.pane.app.action.START_LAN_SYNC"
        private const val ACTION_RECONNECT = "com.pane.app.action.RECONNECT_LAN_SYNC"
        private const val ACTION_STOP = "com.pane.app.action.STOP_LAN_SYNC"

        private val running = AtomicBoolean(false)
        @Volatile
        private var wsConnected: Boolean = false

        fun isRunning(): Boolean = running.get()
        fun isSocketConnected(): Boolean = wsConnected

        fun start(context: Context) {
            val appCtx = context.applicationContext
            val store = PaneTrustStore(appCtx)
            if (!store.hasValidSession() || store.isDebugLanLockoutEnabled()) return
            store.setLanServiceEnabled(true)
            val intent = Intent(appCtx, PaneLanSyncService::class.java).setAction(ACTION_START)
            ContextCompat.startForegroundService(appCtx, intent)
        }

        fun reconnectIfRunning(context: Context) {
            if (!running.get()) return
            val appCtx = context.applicationContext
            val store = PaneTrustStore(appCtx)
            if (!store.hasValidSession() || !store.isLanServiceEnabled()) {
                stop(appCtx)
                return
            }
            val intent = Intent(appCtx, PaneLanSyncService::class.java).setAction(ACTION_RECONNECT)
            runCatching { ContextCompat.startForegroundService(appCtx, intent) }
        }

        fun stop(context: Context) {
            val appCtx = context.applicationContext
            PaneTrustStore(appCtx).setLanServiceEnabled(false)
            appCtx.stopService(Intent(appCtx, PaneLanSyncService::class.java))
        }

        /**
         * Builds the WebSocket URL for Android LAN sync WITHOUT embedding JWT tokens in the query string.
         * Authentication is sent strictly via the `Authorization: Bearer` HTTP upgrade header (F-11).
         */
        internal fun buildLanWsUrl(serverUrl: String, deviceId: String): String {
            val wsBase = when {
                serverUrl.startsWith("https://") -> "wss://" + serverUrl.removePrefix("https://")
                serverUrl.startsWith("http://") -> "ws://" + serverUrl.removePrefix("http://")
                else -> serverUrl
            }.trimEnd('/')
            val encDevice = URLEncoder.encode(deviceId, "UTF-8")
            return "$wsBase/ws?deviceId=$encDevice"
        }
    }

    private val handler = Handler(Looper.getMainLooper())
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val authRefreshExecutor = Executors.newSingleThreadExecutor()
    private val backoffScheduleMs = longArrayOf(2_000L, 5_000L, 10_000L, 30_000L, 60_000L)
    @Volatile
    private var reconnectAttempt = 0
    @Volatile
    private var consecutive401RefreshRetries = 0
    @Volatile
    private var activeSocket: WebSocket? = null
    @Volatile
    private var destroyed = false
    @Volatile
    private var networkAvailable = true
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    private val wsClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .pingInterval(25, TimeUnit.SECONDS)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .build()
    }

    private val reconnectRunnable = Runnable {
        if (!destroyed && networkAvailable) connectWebSocket()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running.set(true)
        promoteToForeground("Connecting to Pane LAN server…")
        registerNetworkCallback()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }

        val store = PaneTrustStore(this)
        val tokenLoad = store.loadSecureTokensDetailed()
        val hasSessionOrLocked = tokenLoad.tokens != null || tokenLoad.temporarilyUnavailable
        if (!store.isLanServiceEnabled() || !hasSessionOrLocked || store.isDebugLanLockoutEnabled()) {
            stopSelf()
            return START_NOT_STICKY
        }

        promoteToForeground("Listening for Send Pane updates")
        if (intent?.action == ACTION_RECONNECT) {
            reconnectAttempt = 0
            handler.removeCallbacks(reconnectRunnable)
            activeSocket?.close(1000, "Session refreshed")
            activeSocket = null
            connectWebSocket()
        } else if (activeSocket == null) {
            connectWebSocket()
        }
        // Single one-shot catch-up for any updates queued while offline (no periodic polling)
        PanePushBridge.onRemoteSurfaceWakeup(this, paneId = null, debounceMs = 0L, immediate = true)
        return START_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        // Android 15+ enforces a 6-hour cumulative limit per 24h on `dataSync` foreground services.
        // Gracefully stop before the OS throws RemoteServiceException; WorkManager + FCM/app-open
        // sync continues handling deliveries safely without interruption.
        stopSelf(startId)
    }

    override fun onDestroy() {
        destroyed = true
        running.set(false)
        wsConnected = false
        unregisterNetworkCallback()
        handler.removeCallbacks(reconnectRunnable)
        activeSocket?.close(1000, "Service stopped")
        activeSocket = null
        serviceScope.cancel()
        authRefreshExecutor.shutdownNow()
        super.onDestroy()
    }

    private fun registerNetworkCallback() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                networkAvailable = true
                reconnectAttempt = 0
                handler.post {
                    if (!destroyed && activeSocket == null) {
                        connectWebSocket()
                    }
                }
                // One-shot catch-up when network returns (zero polling while offline)
                PanePushBridge.onRemoteSurfaceWakeup(
                    this@PaneLanSyncService,
                    paneId = null,
                    debounceMs = 0L,
                    immediate = true,
                )
            }

            override fun onLost(network: Network) {
                networkAvailable = false
                handler.removeCallbacks(reconnectRunnable)
                updateForegroundText("Waiting for Wi-Fi / network…")
            }
        }
        networkCallback = cb
        runCatching { cm.registerDefaultNetworkCallback(cb) }
    }

    private fun unregisterNetworkCallback() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return
        val cb = networkCallback ?: return
        networkCallback = null
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        runCatching { cm.unregisterNetworkCallback(cb) }
    }

    private fun promoteToForeground(statusText: String) {
        val notification = PaneNotificationHelper.buildForegroundSyncNotification(this, statusText)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    PaneNotificationHelper.FOREGROUND_SERVICE_NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                )
            } else {
                startForeground(PaneNotificationHelper.FOREGROUND_SERVICE_NOTIFICATION_ID, notification)
            }
        } catch (_: Exception) {
            // Android 14/15+ may block dataSync FGS starts from restricted background states
            // (ForegroundServiceStartNotAllowedException). Stop cleanly without crashing;
            // WorkManager + FCM/app-open sync remains active.
            stopSelf()
        }
    }

    private fun updateForegroundText(statusText: String) {
        val notification = PaneNotificationHelper.buildForegroundSyncNotification(this, statusText)
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as android.app.NotificationManager
        nm.notify(PaneNotificationHelper.FOREGROUND_SERVICE_NOTIFICATION_ID, notification)
    }

    private val socketLock = Any()
    @Volatile
    private var activeSocketSeq: Long = 0L

    private fun connectWebSocket() {
        val store = PaneTrustStore(this)
        val serverUrl = store.getServerUrl()
        val tokenLoad = store.loadSecureTokensDetailed()
        if (tokenLoad.temporarilyUnavailable) {
            updateForegroundText("Waiting for Android Keystore unlock…")
            scheduleReconnect()
            return
        }
        val token = tokenLoad.tokens?.accessToken
        val deviceId = store.getDeviceId()
        if (serverUrl.isNullOrBlank() || token.isNullOrBlank() || deviceId.isNullOrBlank() || !PanePolicy.isAllowedServerUrl(serverUrl)) {
            stopSelf()
            return
        }

        val mySeq: Long
        synchronized(socketLock) {
            activeSocketSeq += 1L
            mySeq = activeSocketSeq
            activeSocket?.cancel()
            activeSocket = null
        }
        val request = Request.Builder()
            .url(buildLanWsUrl(serverUrl, deviceId))
            .header("Authorization", "Bearer $token")
            .build()

        val createdSocket = wsClient.newWebSocket(
            request,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (mySeq != activeSocketSeq) return
                    wsConnected = true
                    reconnectAttempt = 0
                    consecutive401RefreshRetries = 0
                    updateForegroundText("Connected to Pane LAN · Auto-sync active")
                    // Catch up any missed updates immediately after reconnect
                    PanePushBridge.onRemoteSurfaceWakeup(
                        this@PaneLanSyncService,
                        paneId = null,
                        debounceMs = 0L,
                        immediate = true,
                    )
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (mySeq != activeSocketSeq) return
                    handleServerMessage(text)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    if (mySeq != activeSocketSeq) return
                    wsConnected = false
                    synchronized(socketLock) {
                        if (activeSocket === webSocket) activeSocket = null
                    }
                    scheduleReconnect()
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    if (mySeq != activeSocketSeq) return
                    wsConnected = false
                    synchronized(socketLock) {
                        if (activeSocket === webSocket) activeSocket = null
                    }
                    if (response?.code == 401 && !destroyed) {
                        // Cap consecutive 401 refresh attempts to 1 BEFORE calling refreshAuthTokensDetailed
                        // so a persistent 401 (e.g. device mismatch) never rotates refresh tokens endlessly.
                        if (consecutive401RefreshRetries >= 1) {
                            updateForegroundText("Waiting for Pane sign-in / reconnect…")
                            scheduleReconnect()
                            return
                        }
                        consecutive401RefreshRetries += 1
                        authRefreshExecutor.execute {
                            val refreshStore = PaneTrustStore(this@PaneLanSyncService)
                            val srv = refreshStore.getServerUrl()
                            val outcome = if (!srv.isNullOrBlank()) {
                                PaneSyncWorker.refreshAuthTokensDetailed(
                                    store = refreshStore,
                                    serverUrl = srv,
                                    failedAccessToken = token,
                                )
                            } else {
                                PaneSyncWorker.Companion.AuthRefreshOutcome(
                                    refreshed = false,
                                    authRejected = false,
                                )
                            }
                            handler.post {
                                if (destroyed) return@post
                                if (outcome.refreshed) {
                                    reconnectAttempt = 0
                                    connectWebSocket()
                                } else if (outcome.authRejected) {
                                    updateForegroundText("Signed out — open Pane to sign in")
                                    stopSelf()
                                } else {
                                    updateForegroundText("Waiting for Pane sign-in / reconnect…")
                                    scheduleReconnect()
                                }
                            }
                        }
                        return
                    }
                    updateForegroundText("Waiting for Wi-Fi / Pane server reconnect…")
                    scheduleReconnect()
                }
            },
        )
        synchronized(socketLock) {
            if (mySeq == activeSocketSeq && !destroyed) {
                activeSocket = createdSocket
            } else {
                createdSocket.cancel()
            }
        }
    }

    private fun scheduleReconnect() {
        if (destroyed || !networkAvailable) return
        val store = PaneTrustStore(this)
        val tokenLoad = store.loadSecureTokensDetailed()
        val hasSessionOrLocked = tokenLoad.tokens != null || tokenLoad.temporarilyUnavailable
        if (!store.isLanServiceEnabled() || !hasSessionOrLocked) {
            stopSelf()
            return
        }
        val idx = reconnectAttempt.coerceAtMost(backoffScheduleMs.lastIndex)
        val delay = backoffScheduleMs[idx]
        reconnectAttempt += 1
        handler.removeCallbacks(reconnectRunnable)
        handler.postDelayed(reconnectRunnable, delay)
    }

    private fun handleServerMessage(rawJson: String) {
        val msg = try {
            JSONObject(rawJson)
        } catch (_: Exception) {
            return
        }

        val store = PaneTrustStore(this)
        val localDeviceId = store.getDeviceId() ?: return

        when (msg.optString("type")) {
            "connected" -> {
                val boundDeviceId = msg.optString("deviceId", "")
                if (boundDeviceId != localDeviceId) {
                    val regPayload = JSONObject().apply {
                        put("type", "register_device")
                        put("deviceId", localDeviceId)
                    }.toString()
                    activeSocket?.send(regPayload)
                }
            }
            "device_surface_update" -> {
                val targetDeviceId = msg.optString("deviceId", "")
                if (targetDeviceId != localDeviceId) return
                val paneId = msg.optString("paneId", "")
                val seq = msg.optLong("seq", 0L)
                val reason = msg.optString("reason", "")
                val debounceMs = msg.optLong("debounceMs", store.getDebounceMs())
                val syncUpdatedAt = msg.optString("syncUpdatedAt", "")
                val tempWallpaperId = msg.optString("tempWallpaperId", "")
                // Immediately acknowledge receipt over WS (distinct from OS apply ack via /sync-ack)
                if (paneId.isNotBlank()) {
                    val recvAck = JSONObject().apply {
                        put("type", "surface_received")
                        put("deviceId", localDeviceId)
                        put("paneId", paneId)
                        put("seq", seq)
                        if (syncUpdatedAt.isNotBlank()) put("syncUpdatedAt", syncUpdatedAt)
                        if (tempWallpaperId.isNotBlank()) put("tempWallpaperId", tempWallpaperId)
                    }.toString()
                    activeSocket?.send(recvAck)
                }
                val isImmediate = reason == "manual_sync" || debounceMs <= 0L
                val targetPaneId = paneId.ifBlank { null }
                if (isImmediate) {
                    val appCtx = applicationContext
                    serviceScope.launch {
                        val outcome = PaneSyncWorker.runSyncPipeline(appCtx, source = "lan_ws")
                        if (outcome == SyncOutcome.RETRY) {
                            PanePushBridge.onRemoteSurfaceWakeup(
                                context = appCtx,
                                paneId = targetPaneId,
                                debounceMs = 0L,
                                immediate = true,
                                source = "lan_ws_retry",
                            )
                        }
                    }
                } else {
                    PanePushBridge.onRemoteSurfaceWakeup(
                        context = this,
                        paneId = targetPaneId,
                        debounceMs = debounceMs,
                        immediate = false,
                        source = "lan_ws",
                    )
                }
            }
            "trust_grant_revoked" -> {
                val targetDeviceId = msg.optString("deviceId", "")
                if (targetDeviceId != localDeviceId) return
                val grantId = msg.optString("grantId", "")
                PanePushBridge.onTrustGrantRevoked(this, grantId)
            }
            "trust_grant_updated" -> {
                val grant = msg.optJSONObject("grant")
                val status = grant?.optString("status", "") ?: ""
                val targetDeviceId = grant?.optString("deviceId", "") ?: ""
                if (status == "active" && targetDeviceId == localDeviceId) {
                    PanePushBridge.onRemoteSurfaceWakeup(
                        context = this,
                        paneId = grant?.optString("linkedPaneId", "")?.ifBlank { null },
                        debounceMs = 0L,
                        immediate = true,
                    )
                }
            }
            "sticky_note_received" -> {
                val note = msg.optJSONObject("note") ?: return
                val sender = note.optJSONObject("sender")
                val senderName = sender?.optString("displayName", "Friend") ?: "Friend"
                val text = note.optString("textContent", "").ifBlank { "Sent you a sticky note" }
                val noteId = note.optString("id", "")
                PaneNotificationHelper.showNotification(
                    context = this,
                    title = "Sticky Note from $senderName",
                    body = text,
                    category = "sticky",
                    dedupKey = "sticky:$noteId",
                )
            }
            "temp_wallpaper_updated" -> {
                val temp = msg.optJSONObject("temporaryWallpaper") ?: return
                val targetDeviceId = temp.optString("deviceId", "")
                if (targetDeviceId != localDeviceId) return
                val tempId = temp.optString("id", "")
                val status = temp.optString("status", "")
                val appCtx = applicationContext
                when (status) {
                    "kept_permanent" -> {
                        val newOrigAssetId = temp.optString("originalAssetId", "").takeIf { it.isNotBlank() }
                        serviceScope.launch {
                            PaneWallpaperStateLock.mutex.withLock {
                                val lockedStore = PaneTrustStore(appCtx)
                                val active = lockedStore.getActiveTempWallpaper()
                                // Guard strictly on matching active tempId so a delayed kept_permanent
                                // for Temp #1 can NEVER promote Temp #2 or cancel Temp #2's 24h revert!
                                if (active != null && (tempId.isBlank() || active.id == tempId)) {
                                    lockedStore.promoteLastAppliedTempToOriginal(
                                        newOriginalAssetId = newOrigAssetId,
                                        homeApplied = active.homeApplied,
                                        lockApplied = active.lockApplied,
                                    )
                                    if (tempId.isNotBlank()) {
                                        lockedStore.markActiveTempKeptPermanent(tempId)
                                    }
                                    lockedStore.clearActiveTempWallpaper(expectedId = active.id)
                                    PaneWallpaperRevertWorker.cancelScheduledRevert(appCtx)
                                }
                            }
                        }
                    }
                    "reverted", "declined", "superseded" -> {
                        serviceScope.launch {
                            PaneWallpaperStateLock.mutex.withLock {
                                val lockedStore = PaneTrustStore(appCtx)
                                val active = lockedStore.getActiveTempWallpaper()
                                // Only cancel scheduled revert when the event targets the CURRENT active
                                // temp wallpaper — NEVER let Temp #1's superseded event cancel Temp #2's timer!
                                if (active != null && (tempId.isBlank() || active.id == tempId)) {
                                    lockedStore.clearActiveTempWallpaper(expectedId = active.id)
                                    PaneWallpaperRevertWorker.cancelScheduledRevert(appCtx)
                                }
                            }
                        }
                    }
                    "expired_pending_revert" -> {
                        serviceScope.launch {
                            PaneWallpaperRevertWorker.runRevertPipeline(
                                context = appCtx,
                                expectedTempId = tempId.ifBlank { null },
                                forceImmediate = true,
                                respectManualWallpaperChange = true,
                            )
                        }
                    }
                }
            }
        }
    }
}

/**
 * Internal-only (`android:exported="false"`) BroadcastReceiver invoked strictly by Pane's own
 * explicit `AlarmManager` PendingIntent to trigger overdue 24h temporary wallpaper revert checks.
 * Separated from `PaneBootReceiver` so no external app can spoof `ACTION_REVERT_ALARM_CHECK`.
 */
class PaneRevertAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (!PaneTrustStore.isDeviceUnlocked(context)) {
            return
        }
        if (intent.action != PaneWallpaperRevertWorker.ACTION_REVERT_ALARM_CHECK) {
            return
        }
        PaneWallpaperRevertWorker.rescheduleOrRunIfDue(context)
    }
}

/**
 * Restores cached Sticky Board widgets on boot, reschedules any active 24h temporary wallpaper
 * revert job, flushes any queued offline logout revocations, and restarts opt-in LAN background
 * sync ONLY if the user explicitly enabled it.
 *
 * Strictly restricted to OS-protected system broadcasts (`BOOT_COMPLETED`, `MY_PACKAGE_REPLACED`,
 * `TIME_CHANGED`, `TIMEZONE_CHANGED`); custom internal actions are NEVER accepted here.
 */
class PaneBootReceiver : BroadcastReceiver() {
    companion object {
        private val ALLOWED_SYSTEM_ACTIONS = setOf(
            Intent.ACTION_BOOT_COMPLETED,
            Intent.ACTION_MY_PACKAGE_REPLACED,
            Intent.ACTION_TIME_CHANGED,
            Intent.ACTION_TIMEZONE_CHANGED,
        )

        internal fun shouldHandleAction(action: String?): Boolean =
            action != null && ALLOWED_SYSTEM_ACTIONS.contains(action)
    }

    override fun onReceive(context: Context, intent: Intent) {
        if (!PaneTrustStore.isDeviceUnlocked(context)) {
            return
        }
        val action = intent.action ?: return
        if (!shouldHandleAction(action)) {
            return
        }
        if (action == Intent.ACTION_TIME_CHANGED || action == Intent.ACTION_TIMEZONE_CHANGED) {
            PaneWallpaperRevertWorker.rescheduleOrRunIfDue(context)
            return
        }
        PaneStickyBoardWidgetProvider.refreshAllWidgets(context)
        // Always ensure any active 24h temporary wallpaper revert survives reboot even offline
        PaneWallpaperRevertWorker.rescheduleOrRunIfDue(context)
        // Flush any queued offline logout revocations without reviving any logged-out session
        PaneLogoutRevocationWorker.scheduleIfPending(context)
        val store = PaneTrustStore(context)
        val tokenLoad = store.loadSecureTokensDetailed()
        val hasServerAndDevice = !store.getServerUrl().isNullOrBlank() &&
            PanePolicy.isAllowedServerUrl(store.getServerUrl()!!) &&
            !store.getDeviceId().isNullOrBlank()
        val sessionOrKeystoreBusy = hasServerAndDevice &&
            (tokenLoad.temporarilyUnavailable || !tokenLoad.tokens?.accessToken.isNullOrBlank())
        if (sessionOrKeystoreBusy) {
            // Keep FCM token synced after reboot / app update (one-shot when network connects)
            PaneFcmManager.fetchTokenAndSync(context)
            // Single one-shot catch-up once network connects after boot (exits immediately, zero polling)
            PanePushBridge.onRemoteSurfaceWakeup(
                context = context,
                paneId = null,
                debounceMs = 0L,
                immediate = true,
                source = "boot",
            )
            if (!tokenLoad.temporarilyUnavailable) {
                val localDeviceId = store.getDeviceId()
                val activeGrants = store.getTrustGrants().count { g ->
                    g.status == "active" && (localDeviceId == null || g.deviceId == localDeviceId)
                }
                val shouldStartLan = !store.isDebugLanLockoutEnabled() &&
                    store.isLanServiceEnabled() &&
                    PanePolicy.shouldRunLanForegroundService(
                        serverUrl = store.getServerUrl(),
                        activeGrantCount = activeGrants,
                        hasFcmToken = !store.getFcmToken().isNullOrBlank(),
                        serverFcmConfigured = store.isServerFcmConfigured(),
                        userOptedOut = store.isLanUserOptedOut(),
                    )
                // D-07: Android 15+ (API 35+) prohibits starting `dataSync` foreground services from
                // `BOOT_COMPLETED` (throws ForegroundServiceStartNotAllowedException). On API 35+,
                // rely on `PaneWallpaperRevertWorker` + one-shot `PaneSyncWorker` + FCM/app-open.
                val canStartDataSyncFromBoot = Build.VERSION.SDK_INT < 35
                if (shouldStartLan && canStartDataSyncFromBoot) {
                    runCatching { PaneLanSyncService.start(context) }
                }
            }
        }
    }
}
