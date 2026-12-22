package com.pane.app

import android.Manifest
import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.ActivityCompat
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.withLock

/**
 * Tauri v2 Mobile Native Kotlin Plugin bridging Rust/WebView commands to Android native APIs:
 * - Native `WallpaperManager` (Home, Lock, or Home + Lock)
 * - Resizable Sticky Board Home Screen Widget (`AppWidgetProvider` + `requestPinAppWidget`)
 * - App-private trust grant & auth session persistence (`PaneTrustStore`)
 * - Debounced `WorkManager` offline-resilient sync (`PaneSyncWorker`)
 * - Opt-in Android 14+ `dataSync` LAN background sync (`PaneLanSyncService`)
 * - Native notifications + Battery Optimization settings deep-link
 */
@TauriPlugin
class PaneAndroidPlugin(private val activity: Activity) : Plugin(activity) {

    private val ioScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private fun store(): PaneTrustStore = PaneTrustStore(activity.applicationContext)

    @Command
    fun getOrCreateStableDeviceId(invoke: Invoke) {
        try {
            val args = invoke.getArgs()
            val preferred = if (args.has("preferredId") && !args.isNull("preferredId")) {
                args.getString("preferredId")
            } else {
                null
            }
            val id = store().getOrCreateStableDeviceId(preferred)
            invoke.resolve(JSObject().put("supported", true).put("deviceId", id))
        } catch (err: Exception) {
            invoke.reject("getOrCreateStableDeviceId error: ${err.message}")
        }
    }

    @Command
    fun configureSyncSession(invoke: Invoke) {
        try {
            val args = invoke.getArgs()
            val serverUrl = args.getString("serverUrl") ?: ""
            val deviceId = args.getString("deviceId") ?: ""
            val accessToken = if (args.has("accessToken") && !args.isNull("accessToken")) {
                args.getString("accessToken")
            } else {
                null
            }
            val refreshToken = if (args.has("refreshToken") && !args.isNull("refreshToken")) {
                args.getString("refreshToken")
            } else {
                null
            }
            val userId = if (args.has("userId") && !args.isNull("userId")) {
                args.getString("userId")
            } else {
                null
            }
            val debounceMs = if (args.has("debounceMs") && !args.isNull("debounceMs")) {
                args.optLong("debounceMs", PanePolicy.DEFAULT_DEBOUNCE_MS)
            } else {
                null
            }

            val trustStore = store()
            if (accessToken == null) {
                trustStore.clearSession()
                trustStore.clearActiveTempWallpaper()
                trustStore.clearPendingApplyAck()
                trustStore.clearPendingRevertAck()
                PaneLanSyncService.stop(activity.applicationContext)
                PaneSyncWorker.cancelPendingSync(activity.applicationContext)
                PaneStickyNoteFetchWorker.cancelAll(activity.applicationContext)
                PaneFcmTokenSyncWorker.cancel(activity.applicationContext)
                PaneWallpaperRevertWorker.cancelScheduledRevert(activity.applicationContext)
                PaneApplyAckSyncWorker.cancel(activity.applicationContext)
                PaneRevertAckSyncWorker.cancel(activity.applicationContext)
            } else {
                if (serverUrl.isNotBlank() && !PanePolicy.isAllowedServerUrl(serverUrl)) {
                    val msg = if (PanePolicy.isTestOrDebugBuild) {
                        "Refused non-HTTPS public server URL. Use HTTPS or a private LAN address."
                    } else {
                        "Release builds strictly require an HTTPS server URL."
                    }
                    invoke.reject(msg)
                    return
                }
                val serverFcmConfigured = if (args.has("serverFcmConfigured") && !args.isNull("serverFcmConfigured")) {
                    args.optBoolean("serverFcmConfigured", false)
                } else {
                    null
                }
                trustStore.saveSession(
                    serverUrl = serverUrl,
                    deviceId = deviceId,
                    accessToken = accessToken,
                    refreshToken = refreshToken,
                    userId = userId,
                    debounceMs = debounceMs,
                )
                if (serverFcmConfigured != null) {
                    trustStore.setServerFcmConfigured(serverFcmConfigured)
                }
                // Refresh and upload FCM token if Firebase is bundled in this APK
                PaneFcmManager.fetchTokenAndSync(activity.applicationContext)
                val activeGrants = trustStore.getTrustGrants().count { g ->
                    g.status == "active" && (deviceId.isBlank() || g.deviceId == deviceId)
                }
                val shouldRunLan = PanePolicy.shouldRunLanForegroundService(
                    serverUrl = trustStore.getServerUrl(),
                    activeGrantCount = activeGrants,
                    hasFcmToken = !trustStore.getFcmToken().isNullOrBlank(),
                    serverFcmConfigured = trustStore.isServerFcmConfigured(),
                    userOptedOut = trustStore.isLanUserOptedOut(),
                )
                if (shouldRunLan) {
                    if (PaneLanSyncService.isRunning()) {
                        PaneLanSyncService.reconnectIfRunning(activity.applicationContext)
                    } else {
                        runCatching { PaneLanSyncService.start(activity.applicationContext) }
                    }
                } else if (PaneLanSyncService.isRunning()) {
                    PaneLanSyncService.stop(activity.applicationContext)
                }
            }

            val res = JSObject().apply {
                put("supported", true)
                put("configured", trustStore.hasValidSession())
                put("lanServiceRunning", PaneLanSyncService.isRunning())
                put("fcmConfigured", PaneFcmManager.isFirebaseConfigured(activity.applicationContext))
                put("fcmTokenRegistered", !trustStore.getFcmToken().isNullOrBlank())
            }
            invoke.resolve(res)
        } catch (err: Exception) {
            invoke.reject("configureSyncSession error: ${err.message}")
        }
    }

    @Command
    fun getSyncedTokens(invoke: Invoke) {
        try {
            val trustStore = store()
            val loaded = trustStore.loadSecureTokensDetailed()
            val res = JSObject().apply {
                put("supported", true)
                put("hasSession", trustStore.hasValidSession())
                put("rotatedByWorker", trustStore.wasTokensRotatedByWorker())
                put("accessToken", loaded.tokens?.accessToken ?: "")
                put("refreshToken", loaded.tokens?.refreshToken ?: "")
                put("serverUrl", trustStore.getServerUrl() ?: "")
                put("deviceId", trustStore.getDeviceId() ?: "")
                put("corrupted", loaded.corrupted)
                put("temporarilyUnavailable", loaded.temporarilyUnavailable)
                if (!loaded.error.isNullOrBlank()) {
                    put("error", loaded.error)
                }
            }
            invoke.resolve(res)
        } catch (err: Exception) {
            invoke.reject("getSyncedTokens error: ${err.message}")
        }
    }

    @Command
    fun saveSecureAuthTokens(invoke: Invoke) {
        try {
            val args = invoke.getArgs()
            val accessToken = args.getString("accessToken")?.trim().orEmpty()
            val refreshToken = args.getString("refreshToken")?.trim().orEmpty()
            if (accessToken.isEmpty() || refreshToken.isEmpty()) {
                invoke.reject("accessToken and refreshToken are required")
                return
            }
            val verified = store().saveSecureTokensOnly(accessToken, refreshToken)
            invoke.resolve(
                JSObject()
                    .put("supported", true)
                    .put("verified", verified)
                    .put("backend", "android-keystore-aes-gcm"),
            )
        } catch (err: Exception) {
            invoke.reject("saveSecureAuthTokens error: ${err.message}")
        }
    }

    @Command
    fun loadSecureAuthTokens(invoke: Invoke) {
        try {
            val loaded = store().loadSecureTokensDetailed()
            val tokens = loaded.tokens
            val res = JSObject().apply {
                put("supported", true)
                put("backend", "android-keystore-aes-gcm")
                put("corrupted", loaded.corrupted)
                put("temporarilyUnavailable", loaded.temporarilyUnavailable)
                put("migratedFromLegacy", loaded.migratedFromLegacy)
                if (tokens != null && !tokens.refreshToken.isNullOrBlank()) {
                    put(
                        "tokens",
                        JSObject()
                            .put("accessToken", tokens.accessToken)
                            .put("refreshToken", tokens.refreshToken)
                            .put("expiresInSeconds", 900),
                    )
                }
                if (!loaded.error.isNullOrBlank()) {
                    put("error", loaded.error)
                }
            }
            invoke.resolve(res)
        } catch (err: Exception) {
            invoke.reject("loadSecureAuthTokens error: ${err.message}")
        }
    }

    @Command
    fun clearSecureAuthTokens(invoke: Invoke) {
        try {
            store().clearTokensOnly()
            invoke.resolve(
                JSObject()
                    .put("supported", true)
                    .put("cleared", true)
                    .put("backend", "android-keystore-aes-gcm"),
            )
        } catch (err: Exception) {
            invoke.reject("clearSecureAuthTokens error: ${err.message}")
        }
    }

    /**
     * Serializes WebView token refreshes through the same `PaneSyncWorker.authRefreshLock` mutex
     * used by background WorkManager/LAN-WS/onResume workers so Android never triggers
     * refresh-token reuse revocation across dual JS/Kotlin runtimes.
     */
    @Command
    fun refreshAuthTokensLocked(invoke: Invoke) {
        val args = invoke.getArgs()
        val serverUrlArg = if (args.has("serverUrl") && !args.isNull("serverUrl")) {
            args.getString("serverUrl")
        } else {
            null
        }
        val failedAccessToken = if (args.has("failedAccessToken") && !args.isNull("failedAccessToken")) {
            args.getString("failedAccessToken")
        } else {
            null
        }
        val failedRefreshToken = if (args.has("failedRefreshToken") && !args.isNull("failedRefreshToken")) {
            args.getString("failedRefreshToken")
        } else {
            null
        }

        ioScope.launch {
            try {
                val trustStore = store()
                val effectiveServerUrl = serverUrlArg?.trim()?.takeIf { it.isNotBlank() }
                    ?: trustStore.getServerUrl().orEmpty()
                val outcome = PaneSyncWorker.refreshAuthTokensDetailed(
                    store = trustStore,
                    serverUrl = effectiveServerUrl,
                    failedAccessToken = failedAccessToken,
                    failedRefreshToken = failedRefreshToken,
                )
                if (outcome.refreshed) {
                    // WebView is receiving the rotated pair right now; clear worker-rotated flag
                    trustStore.clearWorkerRotatedFlag()
                }
                val res = JSObject().apply {
                    put("supported", true)
                    put("refreshed", outcome.refreshed)
                    put("authRejected", outcome.authRejected)
                    if (!outcome.accessToken.isNullOrBlank()) {
                        put("accessToken", outcome.accessToken)
                    }
                    if (!outcome.refreshToken.isNullOrBlank()) {
                        put("refreshToken", outcome.refreshToken)
                    }
                    put("expiresInSeconds", 900)
                    if (!outcome.error.isNullOrBlank()) {
                        put("error", outcome.error)
                    }
                }
                invoke.resolve(res)
            } catch (err: Exception) {
                invoke.reject("refreshAuthTokensLocked error: ${err.message}")
            }
        }
    }

    @Command
    fun getFcmTokenStatus(invoke: Invoke) {
        val ctx = activity.applicationContext
        val trustStore = store()
        PaneFcmManager.fetchTokenAndSync(ctx) { firebaseConfigured, token ->
            val effectiveToken = token ?: trustStore.getFcmToken()
            val res = JSObject().apply {
                put("supported", true)
                put("firebaseConfigured", firebaseConfigured)
                put("hasToken", !effectiveToken.isNullOrBlank())
                put("token", effectiveToken ?: "")
                put("tokenSynced", trustStore.isFcmTokenSynced(effectiveToken))
                put("serverFcmConfigured", trustStore.isServerFcmConfigured())
            }
            invoke.resolve(res)
        }
    }

    @Command
    fun syncTrustGrants(invoke: Invoke) {
        try {
            val args = invoke.getArgs()
            val grantsJson = args.getString("grantsJson") ?: "[]"
            val trustStore = store()
            trustStore.saveTrustGrantsJson(grantsJson)
            val parsed = trustStore.getTrustGrants()
            val localDeviceId = trustStore.getDeviceId()
            val activeCount = parsed.count { g ->
                g.status == "active" && (localDeviceId == null || g.deviceId == localDeviceId)
            }

            // Unified LAN + Internet background lifecycle:
            // - When both app and server confirm FCM push is active, skip the LAN foreground service.
            // - Otherwise (local Wi-Fi LAN or unconfigured FCM), keep LAN listener active for active grants.
            val shouldRunLan = trustStore.hasValidSession() && PanePolicy.shouldRunLanForegroundService(
                serverUrl = trustStore.getServerUrl(),
                activeGrantCount = activeCount,
                hasFcmToken = !trustStore.getFcmToken().isNullOrBlank(),
                serverFcmConfigured = trustStore.isServerFcmConfigured(),
                userOptedOut = trustStore.isLanUserOptedOut(),
            )
            if (shouldRunLan) {
                if (!PaneLanSyncService.isRunning()) {
                    runCatching { PaneLanSyncService.start(activity.applicationContext) }
                }
            } else if (PaneLanSyncService.isRunning()) {
                PaneLanSyncService.stop(activity.applicationContext)
            }

            val res = JSObject().apply {
                put("supported", true)
                put("totalGrants", parsed.size)
                put("activeGrants", activeCount)
                put("lanServiceRunning", PaneLanSyncService.isRunning())
            }
            invoke.resolve(res)
        } catch (err: Exception) {
            invoke.reject("syncTrustGrants error: ${err.message}")
        }
    }

    @Command
    fun applyWallpaperBitmap(invoke: Invoke) {
        val args = invoke.getArgs()
        val imagePath = args.getString("imagePath")
        val paneId = args.getString("paneId") ?: ""
        val seq = args.optLong("seq", 0L)
        val target = args.getString("target") ?: "both"

        if (imagePath.isNullOrBlank()) {
            invoke.reject("Missing imagePath")
            return
        }

        ioScope.launch {
            try {
                val outcome = PaneWallpaperApplier.applyImageFile(
                    context = activity.applicationContext,
                    imagePath = imagePath,
                    target = target,
                )
                if (paneId.isNotBlank()) {
                    store().recordAppliedSeq(paneId, seq, appliedWallpaper = true)
                }
                val res = JSObject().apply {
                    put("applied", outcome.applied)
                    put("method", outcome.method)
                    put("width", outcome.width)
                    put("height", outcome.height)
                    put("homeApplied", outcome.homeApplied)
                    put("lockApplied", outcome.lockApplied)
                    if (!outcome.lockError.isNullOrBlank()) {
                        put("lockError", outcome.lockError)
                    }
                }
                invoke.resolve(res)
            } catch (err: Exception) {
                invoke.reject("Failed applying Android wallpaper: ${err.message}")
            }
        }
    }

    @Command
    fun applyWallpaperSurface(invoke: Invoke) {
        val args = invoke.getArgs()
        val paneId = args.getString("paneId") ?: ""
        val target = args.getString("target") ?: "both"
        val surfaceJson = args.getString("surfaceJson")

        if (surfaceJson.isNullOrBlank()) {
            invoke.reject("Missing surfaceJson")
            return
        }

        ioScope.launch {
            try {
                val trustStore = store()
                val doc = SurfaceDocumentParser.parseSurfaceDocument(surfaceJson)
                val serverUrl = trustStore.getServerUrl()
                if (!serverUrl.isNullOrBlank() && trustStore.hasValidSession()) {
                    PaneSyncWorker.ensureAssetsCached(trustStore, serverUrl, doc.referencedAssetIds)
                }
                val permHomeFile = trustStore.permanentLocalHomeOriginalFile()
                val outcome = PaneWallpaperStateLock.mutex.withLock {
                    val res = PaneWallpaperApplier.renderAndApplySurface(
                        context = activity.applicationContext,
                        doc = doc,
                        store = trustStore,
                        target = target,
                        snapshotOutFile = permHomeFile,
                    )
                    // Rule 5: Recipient explicitly set their own permanent wallpaper in Pane ->
                    // update local permanent Home/Lock backup and cancel any stale 24h revert timer.
                    if (res.applied) {
                        if (res.lockApplied && trustStore.hasValidOriginalFile(permHomeFile.absolutePath)) {
                            trustStore.copyFileAtomically(permHomeFile, trustStore.permanentLocalLockOriginalFile())
                        }
                        trustStore.clearActiveTempWallpaper()
                        PaneWallpaperRevertWorker.cancelScheduledRevert(activity.applicationContext)
                    }
                    res
                }
                val effectivePaneId = paneId.ifBlank { doc.paneId }
                if (effectivePaneId.isNotBlank()) {
                    trustStore.recordAppliedSeq(effectivePaneId, doc.seq, appliedWallpaper = true)
                }
                val res = JSObject().apply {
                    put("applied", outcome.applied)
                    put("method", outcome.method)
                    put("width", outcome.width)
                    put("height", outcome.height)
                    put("homeApplied", outcome.homeApplied)
                    put("lockApplied", outcome.lockApplied)
                    if (!outcome.lockError.isNullOrBlank()) {
                        put("lockError", outcome.lockError)
                    }
                    put("seq", doc.seq)
                }
                invoke.resolve(res)
            } catch (err: Exception) {
                invoke.reject("Failed rendering/applying wallpaper surface: ${err.message}")
            }
        }
    }

    @Command
    fun refreshStickyWidget(invoke: Invoke) {
        val args = invoke.getArgs()
        val paneId = args.getString("paneId") ?: ""
        val surfaceJson = args.getString("surfaceJson")

        if (surfaceJson.isNullOrBlank()) {
            invoke.reject("Missing surfaceJson")
            return
        }

        ioScope.launch {
            try {
                val trustStore = store()
                val doc = SurfaceDocumentParser.parseSurfaceDocument(surfaceJson)
                val serverUrl = trustStore.getServerUrl()
                if (!serverUrl.isNullOrBlank() && trustStore.hasValidSession()) {
                    PaneSyncWorker.ensureAssetsCached(trustStore, serverUrl, doc.referencedAssetIds)
                }
                val effectivePaneId = paneId.ifBlank { doc.paneId }
                trustStore.saveWidgetSurfaceJson(effectivePaneId, surfaceJson)
                val updatedWidgets = PaneStickyBoardWidgetProvider.refreshAllWidgets(activity.applicationContext)

                val res = JSObject().apply {
                    put("supported", true)
                    put("updatedWidgets", updatedWidgets)
                    put("paneId", effectivePaneId)
                    put("seq", doc.seq)
                }
                invoke.resolve(res)
            } catch (err: Exception) {
                invoke.reject("Failed refreshing Sticky Board widget: ${err.message}")
            }
        }
    }

    @Command
    fun setLanBackgroundService(invoke: Invoke) {
        try {
            val enabled = invoke.getArgs().optBoolean("enabled", false)
            val trustStore = store()
            if (enabled) {
                if (!trustStore.hasValidSession()) {
                    invoke.reject("Sign in and configure a valid LAN/HTTPS server before enabling background sync.")
                    return
                }
                trustStore.setLanUserOptOut(false)
                PaneLanSyncService.start(activity.applicationContext)
            } else {
                trustStore.setLanUserOptOut(true)
                PaneLanSyncService.stop(activity.applicationContext)
            }
            val res = JSObject().apply {
                put("supported", true)
                put("enabled", trustStore.isLanServiceEnabled())
                put("running", PaneLanSyncService.isRunning())
            }
            invoke.resolve(res)
        } catch (err: Exception) {
            invoke.reject("Failed toggling LAN background service: ${err.message}")
        }
    }

    @Command
    fun triggerSyncNow(invoke: Invoke) {
        try {
            val args = invoke.getArgs()
            val paneId = if (args.has("paneId") && !args.isNull("paneId")) {
                args.getString("paneId")
            } else {
                null
            }
            val appCtx = activity.applicationContext
            ioScope.launch {
                val outcome = PaneSyncWorker.runSyncPipeline(appCtx)
                if (outcome == SyncOutcome.RETRY) {
                    PaneSyncWorker.scheduleDebouncedSync(
                        context = appCtx,
                        delayMs = 0L,
                        paneId = paneId,
                        immediate = true,
                    )
                }
            }
            val res = JSObject().apply {
                put("supported", true)
                put("scheduled", true)
            }
            invoke.resolve(res)
        } catch (err: Exception) {
            invoke.reject("Failed scheduling Android sync: ${err.message}")
        }
    }

    @Command
    fun getAndroidSyncStatus(invoke: Invoke) {
        try {
            val ctx = activity.applicationContext
            val trustStore = store()
            val localDeviceId = trustStore.getDeviceId()
            val activeGrants = trustStore.getTrustGrants().count { g ->
                g.status == "active" && (localDeviceId == null || g.deviceId == localDeviceId)
            }
            val pm = ctx.getSystemService(Context.POWER_SERVICE) as PowerManager
            val ignoringBattery = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                pm.isIgnoringBatteryOptimizations(ctx.packageName)
            } else {
                true
            }

            val res = JSObject().apply {
                put("supported", true)
                put("hasSession", trustStore.hasValidSession())
                put("serverUrl", trustStore.getServerUrl() ?: "")
                put("deviceId", localDeviceId ?: "")
                put("lanServiceEnabled", trustStore.isLanServiceEnabled())
                put("lanServiceRunning", PaneLanSyncService.isRunning())
                put("lanSocketConnected", PaneLanSyncService.isSocketConnected())
                put("fcmConfigured", PaneFcmManager.isFirebaseConfigured(ctx))
                put("fcmTokenRegistered", !trustStore.getFcmToken().isNullOrBlank())
                put("fcmTokenSynced", trustStore.isFcmTokenSynced())
                put("serverFcmConfigured", trustStore.isServerFcmConfigured())
                put("activeTrustGrantsCount", activeGrants)
                put("widgetCount", PaneStickyBoardWidgetProvider.getWidgetCount(ctx))
                put("activeWidgetPaneId", trustStore.getActiveWidgetPaneId() ?: "")
                put("lastWallpaperPaneId", trustStore.getLastWallpaperPaneId() ?: "")
                put("lastWallpaperSeq", trustStore.getLastWallpaperSeq())
                put("lastSyncAt", trustStore.getLastSyncAt())
                put("lastSyncError", trustStore.getLastSyncError() ?: "")
                put("notificationsGranted", PaneNotificationHelper.hasNotificationPermission(ctx))
                put("ignoringBatteryOptimizations", ignoringBattery)
                put("fcmDeprioritizedCount", trustStore.getFcmDeprioritizedCount())
                put("sdkInt", Build.VERSION.SDK_INT)
            }
            invoke.resolve(res)
        } catch (err: Exception) {
            invoke.reject("getAndroidSyncStatus error: ${err.message}")
        }
    }

    @Command
    fun requestPinStickyWidget(invoke: Invoke) {
        try {
            val ctx = activity.applicationContext
            val mgr = AppWidgetManager.getInstance(ctx)
            val provider = ComponentName(ctx, PaneStickyBoardWidgetProvider::class.java)

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && mgr.isRequestPinAppWidgetSupported) {
                val requested = mgr.requestPinAppWidget(provider, null, null)
                val res = JSObject().apply {
                    put("supported", true)
                    put("requested", requested)
                    put(
                        "message",
                        if (requested) {
                            "Android launcher prompt opened — confirm to place Pane Sticky Board on your Home Screen."
                        } else {
                            "Add 'Pane Sticky Board' manually from your Android Home Screen Widgets drawer."
                        },
                    )
                }
                invoke.resolve(res)
            } else {
                val res = JSObject().apply {
                    put("supported", true)
                    put("requested", false)
                    put(
                        "message",
                        "Your launcher does not support one-tap pinning. Long-press your Home Screen, tap Widgets, and drag 'Pane Sticky Board' onto your screen.",
                    )
                }
                invoke.resolve(res)
            }
        } catch (err: Exception) {
            invoke.reject("requestPinStickyWidget error: ${err.message}")
        }
    }

    @Command
    fun openBatteryOptimizationSettings(invoke: Invoke) {
        try {
            val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
            } else {
                Intent(Settings.ACTION_SETTINGS)
            }.apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.startActivity(intent)
            invoke.resolve(JSObject().put("opened", true))
        } catch (err: Exception) {
            invoke.reject("Failed opening battery settings: ${err.message}")
        }
    }

    @Command
    fun requestNotificationPermission(invoke: Invoke) {
        try {
            val ctx = activity.applicationContext
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                !PaneNotificationHelper.hasNotificationPermission(ctx)
            ) {
                ActivityCompat.requestPermissions(
                    activity,
                    arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                    9041,
                )
                invoke.resolve(JSObject().put("granted", false).put("prompted", true))
            } else {
                invoke.resolve(JSObject().put("granted", true).put("prompted", false))
            }
        } catch (err: Exception) {
            invoke.reject("requestNotificationPermission error: ${err.message}")
        }
    }

    @Command
    fun showNotification(invoke: Invoke) {
        try {
            val args = invoke.getArgs()
            val title = args.getString("title") ?: "Pane"
            val body = args.getString("body") ?: ""
            val category = args.getString("category") ?: "general"
            val dedupKey = if (args.has("dedupKey") && !args.isNull("dedupKey")) {
                args.getString("dedupKey")
            } else {
                null
            }
            val shown = PaneNotificationHelper.showNotification(
                context = activity.applicationContext,
                title = title,
                body = body,
                category = category,
                dedupKey = dedupKey,
            )
            invoke.resolve(
                JSObject().apply {
                    put("shown", shown)
                    put(
                        "backend",
                        if (shown) "Android NotificationManager" else "android-notification-permission-required",
                    )
                }
            )
        } catch (err: Exception) {
            invoke.reject("showNotification error: ${err.message}")
        }
    }

    @Command
    fun captureCameraPhoto(invoke: Invoke) {
        try {
            val args = invoke.getArgs()
            val facing = if (args.has("facing") && !args.isNull("facing")) {
                args.getString("facing") ?: "back"
            } else {
                "back"
            }
            val mainAct = (activity as? MainActivity) ?: MainActivity.activeInstance()
            if (mainAct == null) {
                invoke.reject("Camera capture requires an active Android activity")
                return
            }
            mainAct.startNativeCameraCapture(facing) { result ->
                try {
                    when (result) {
                        is CameraCaptureResult.Captured -> {
                            invoke.resolve(
                                JSObject().apply {
                                    put("supported", true)
                                    put("status", "captured")
                                    put("base64", result.base64)
                                    put("mimeType", result.mimeType)
                                    put("width", result.width)
                                    put("height", result.height)
                                },
                            )
                        }
                        CameraCaptureResult.Cancelled -> {
                            invoke.resolve(
                                JSObject().apply {
                                    put("supported", true)
                                    put("status", "cancelled")
                                    put("message", "Camera capture cancelled")
                                },
                            )
                        }
                        CameraCaptureResult.PermissionDenied -> {
                            invoke.resolve(
                                JSObject().apply {
                                    put("supported", true)
                                    put("status", "permission_denied")
                                    put("message", "Camera permission denied. Allow Camera in Android Settings.")
                                },
                            )
                        }
                        CameraCaptureResult.NoCamera -> {
                            invoke.resolve(
                                JSObject().apply {
                                    put("supported", true)
                                    put("status", "no_camera")
                                    put("message", "No camera available on this device.")
                                },
                            )
                        }
                        is CameraCaptureResult.Failed -> {
                            invoke.reject("Camera capture failed: ${result.message}")
                        }
                    }
                } catch (cbErr: Exception) {
                    invoke.reject("Camera response error: ${cbErr.message}")
                }
            }
        } catch (err: Exception) {
            invoke.reject("Camera launch error: ${err.message}")
        }
    }

    @Command
    fun saveImageToGallery(invoke: Invoke) {
        val args = invoke.getArgs()
        val base64 = args.getString("base64")
        val mimeType = args.getString("mimeType") ?: "image/png"
        val fileName = if (args.has("fileName") && !args.isNull("fileName")) {
            args.getString("fileName")
        } else {
            null
        }
        if (base64.isNullOrBlank()) {
            invoke.reject("Missing base64 image payload")
            return
        }
        ioScope.launch {
            try {
                val saved = PaneGallerySaver.saveBase64Image(
                    context = activity.applicationContext,
                    base64Data = base64,
                    mimeType = mimeType,
                    suggestedName = fileName,
                )
                invoke.resolve(
                    JSObject().apply {
                        put("supported", true)
                        put("saved", saved.saved)
                        put("uri", saved.uri)
                        put("fileName", saved.fileName)
                        put("method", saved.method)
                    },
                )
            } catch (err: Exception) {
                invoke.reject("Failed saving image to Android Gallery: ${err.message}")
            }
        }
    }

    @Command
    fun getTempWallpaperState(invoke: Invoke) {
        try {
            val active = store().getActiveTempWallpaper()
            val res = JSObject().put("supported", true)
            if (active != null) {
                res.put(
                    "activeTempWallpaper",
                    JSObject().apply {
                        put("id", active.id)
                        put("version", active.version)
                        put("paneId", active.paneId)
                        put("paneTitle", active.paneTitle)
                        put("senderDisplayName", active.senderDisplayName)
                        put("revertAtEpochMs", active.revertAtEpochMs)
                        put("originalAssetId", active.originalAssetId ?: "")
                        put("originalWallpaperVersion", active.originalWallpaperVersion)
                        put("target", active.target)
                        put("keptPermanent", active.keptPermanent)
                        put("homeApplied", active.homeApplied)
                        put("lockApplied", active.lockApplied)
                    },
                )
            }
            invoke.resolve(res)
        } catch (err: Exception) {
            invoke.reject("getTempWallpaperState error: ${err.message}")
        }
    }

    @Command
    fun keepTempWallpaperPermanent(invoke: Invoke) {
        val args = invoke.getArgs()
        val tempId = args.getString("tempWallpaperId")?.trim().orEmpty()
        val newOriginalAssetId = if (args.has("newOriginalAssetId") && !args.isNull("newOriginalAssetId")) {
            args.getString("newOriginalAssetId")?.trim()?.ifBlank { null }
        } else {
            null
        }
        ioScope.launch {
            try {
                val promoted = PaneWallpaperStateLock.mutex.withLock {
                    val trustStore = store()
                    // Rule 6: Promote currently applied temporary wallpaper to become the NEW permanent original
                    // BEFORE clearing the active temp record so future 24h sends restore THIS kept wallpaper.
                    val ok = trustStore.promoteLastAppliedTempToOriginal(newOriginalAssetId)
                    if (tempId.isNotBlank()) {
                        trustStore.markActiveTempKeptPermanent(tempId)
                    }
                    trustStore.clearActiveTempWallpaper()
                    PaneWallpaperRevertWorker.cancelScheduledRevert(activity.applicationContext)
                    ok
                }
                invoke.resolve(
                    JSObject()
                        .put("supported", true)
                        .put("cancelled", true)
                        .put("promotedOriginal", promoted),
                )
            } catch (err: Exception) {
                invoke.reject("keepTempWallpaperPermanent error: ${err.message}")
            }
        }
    }

    @Command
    fun revertTempWallpaperNow(invoke: Invoke) {
        val args = invoke.getArgs()
        val tempId = if (args.has("tempWallpaperId") && !args.isNull("tempWallpaperId")) {
            args.getString("tempWallpaperId")
        } else {
            null
        }
        val originalAssetId = if (args.has("originalAssetId") && !args.isNull("originalAssetId")) {
            args.getString("originalAssetId")
        } else {
            null
        }
        val target = args.getString("target") ?: "both"

        ioScope.launch {
            try {
                val appCtx = activity.applicationContext
                val trustStore = store()
                // Case A: Direct manual Restore when no 24-hour temporary timer is active
                // (e.g., user taps "Restore" in Settings after a friend sent a permanent Pane).
                if (trustStore.getActiveTempWallpaper() == null && tempId.isNullOrBlank()) {
                    val normTarget = target.lowercase().ifBlank { "both" }
                    val candidateAssetId = originalAssetId?.trim()?.ifBlank { null }
                        ?: trustStore.getLatestOriginalAssetId()
                    var cachedAssetPath = candidateAssetId?.let { id ->
                        val orig = trustStore.originalWallpaperFile(id)
                        if (trustStore.hasValidOriginalFile(orig.absolutePath)) {
                            orig.absolutePath
                        } else {
                            trustStore.assetFile(id).absolutePath
                                .takeIf { trustStore.hasValidOriginalFile(it) }
                        }
                    }
                    if (cachedAssetPath == null && !candidateAssetId.isNullOrBlank()) {
                        val srv = trustStore.getServerUrl()
                        if (!srv.isNullOrBlank() && trustStore.hasValidSession() && PanePolicy.isAllowedServerUrl(srv)) {
                            runCatching {
                                val enc = java.net.URLEncoder.encode(candidateAssetId, "UTF-8")
                                val bytes = PaneSyncWorker.authedGetBytes(trustStore, srv, "/api/assets/$enc")
                                if (bytes != null && trustStore.saveOriginalWallpaperBytes(candidateAssetId, bytes)) {
                                    cachedAssetPath = trustStore.originalWallpaperFile(candidateAssetId).absolutePath
                                }
                            }
                        }
                    }
                    val homePath = trustStore.permanentLocalHomeOriginalFile().absolutePath
                        .takeIf { trustStore.hasValidOriginalFile(it) }
                        ?: cachedAssetPath
                    val lockPath = trustStore.permanentLocalLockOriginalFile().absolutePath
                        .takeIf { trustStore.hasValidOriginalFile(it) }
                        ?: cachedAssetPath
                        ?: homePath

                    if (homePath == null) {
                        invoke.resolve(
                            JSObject().apply {
                                put("supported", true)
                                put("reverted", false)
                                put("homeRestored", false)
                                put("lockRestored", false)
                                put(
                                    "errorMessage",
                                    "No saved original wallpaper backup is available to restore.",
                                )
                            },
                        )
                        return@launch
                    }

                    val wantsHome = normTarget == "home" || normTarget == "both"
                    val wantsLock = normTarget == "lock" || normTarget == "both"
                    val outcome = PaneWallpaperStateLock.mutex.withLock {
                        PaneWallpaperApplier.restoreSeparateHomeAndLock(
                            context = appCtx,
                            homePath = homePath,
                            lockPath = lockPath,
                            restoreHome = wantsHome,
                            restoreLock = wantsLock,
                        )
                    }

                    invoke.resolve(
                        JSObject().apply {
                            put("supported", true)
                            put("reverted", outcome.overallReverted)
                            put("homeRestored", outcome.homeRestored)
                            put("lockRestored", outcome.lockRestored)
                            if (!outcome.overallReverted) {
                                put(
                                    "errorMessage",
                                    outcome.errorMessage ?: "Android did not confirm wallpaper restoration.",
                                )
                            } else if (!outcome.errorMessage.isNullOrBlank()) {
                                put("errorMessage", outcome.errorMessage)
                            }
                        },
                    )
                    return@launch
                }

                // Case B: If local state is absent for a known server temp record,
                // synthesize an immediate revert state from server-provided originalAssetId.
                if (trustStore.getActiveTempWallpaper() == null && !tempId.isNullOrBlank()) {
                    val normTarget = target.lowercase().ifBlank { "both" }
                    val wantsHome = normTarget == "home" || normTarget == "both"
                    val wantsLock = normTarget == "lock" || normTarget == "both"
                    val cachedAssetPath = originalAssetId?.let { id ->
                        trustStore.originalWallpaperFile(id).absolutePath.takeIf { trustStore.hasValidOriginalFile(it) }
                    }
                    val homePath = cachedAssetPath
                        ?: trustStore.permanentLocalHomeOriginalFile().absolutePath.takeIf { trustStore.hasValidOriginalFile(it) }
                    val lockPath = cachedAssetPath
                        ?: trustStore.permanentLocalLockOriginalFile().absolutePath.takeIf { trustStore.hasValidOriginalFile(it) }
                        ?: homePath
                    trustStore.saveActiveTempWallpaper(
                        ActiveTempWallpaperState(
                            id = tempId,
                            version = 1L,
                            paneId = "",
                            paneTitle = "Shared Pane",
                            senderDisplayName = "Friend",
                            revertAtEpochMs = System.currentTimeMillis() - 1000L,
                            originalAssetId = originalAssetId,
                            originalWallpaperVersion = 0L,
                            target = normTarget,
                            keptPermanent = false,
                            localOriginalHomePath = homePath,
                            localOriginalLockPath = lockPath,
                            homeApplied = wantsHome,
                            lockApplied = wantsLock,
                        ),
                    )
                }
                val result = PaneWallpaperRevertWorker.runRevertPipeline(
                    context = appCtx,
                    expectedTempId = tempId,
                    forceImmediate = true,
                )
                invoke.resolve(
                    JSObject().apply {
                        put("supported", true)
                        put("reverted", result.reverted)
                        put("homeRestored", result.homeRestored)
                        put("lockRestored", result.lockRestored)
                        if (!result.errorMessage.isNullOrBlank()) {
                            put("errorMessage", result.errorMessage)
                        }
                    },
                )
            } catch (err: Exception) {
                invoke.reject("revertTempWallpaperNow error: ${err.message}")
            }
        }
    }

    @Command
    fun cacheOriginalWallpaper(invoke: Invoke) {
        val args = invoke.getArgs()
        val assetId = args.getString("assetId")?.trim().orEmpty()
        val base64 = args.getString("base64")?.trim().orEmpty()
        val cancelStaleRevert = args.optBoolean("cancelStaleRevert", false)
        if (assetId.isEmpty() || base64.isEmpty()) {
            invoke.reject("assetId and base64 are required")
            return
        }
        ioScope.launch {
            try {
                val clean = base64.substringAfter("base64,", base64)
                val bytes = android.util.Base64.decode(clean, android.util.Base64.DEFAULT)
                val cached = PaneWallpaperStateLock.mutex.withLock {
                    val trustStore = store()
                    val saved = trustStore.saveOriginalWallpaperBytes(assetId, bytes)
                    if (saved && (cancelStaleRevert || trustStore.getActiveTempWallpaper() == null)) {
                        val origFile = trustStore.originalWallpaperFile(assetId)
                        trustStore.copyFileAtomically(origFile, trustStore.permanentLocalHomeOriginalFile())
                        trustStore.copyFileAtomically(origFile, trustStore.permanentLocalLockOriginalFile())
                    }
                    if (cancelStaleRevert) {
                        trustStore.clearActiveTempWallpaper()
                        PaneWallpaperRevertWorker.cancelScheduledRevert(activity.applicationContext)
                    }
                    saved
                }
                invoke.resolve(JSObject().put("supported", true).put("cached", cached))
            } catch (err: Exception) {
                invoke.reject("cacheOriginalWallpaper error: ${err.message}")
            }
        }
    }

    /**
     * DEL 1.1: Saves a verified permanent original wallpaper locally, cancels any stale 24h revert
     * timer, AND automatically applies it to the recipient's own Android Home + Lock screen,
     * reporting exact Home & Lock outcomes honestly.
     */
    @Command
    fun applyOriginalWallpaperBase64(invoke: Invoke) {
        val args = invoke.getArgs()
        val assetId = args.getString("assetId")?.trim().orEmpty()
        val base64 = args.getString("base64")?.trim().orEmpty()
        val target = if (args.has("target") && !args.isNull("target")) {
            args.getString("target")?.trim().orEmpty().ifBlank { "both" }
        } else {
            "both"
        }
        if (assetId.isEmpty() || base64.isEmpty()) {
            invoke.reject("assetId and base64 are required")
            return
        }
        ioScope.launch {
            try {
                val clean = base64.substringAfter("base64,", base64)
                val bytes = android.util.Base64.decode(clean, android.util.Base64.DEFAULT)
                val trustStore = store()
                val outcome = PaneWallpaperStateLock.mutex.withLock {
                    val cached = trustStore.saveOriginalWallpaperBytes(assetId, bytes)
                    if (!cached) {
                        invoke.reject("Invalid or unsupported wallpaper image file")
                        return@withLock null
                    }
                    val savedFile = trustStore.originalWallpaperFile(assetId)
                    trustStore.copyFileAtomically(savedFile, trustStore.permanentLocalHomeOriginalFile())
                    trustStore.copyFileAtomically(savedFile, trustStore.permanentLocalLockOriginalFile())
                    trustStore.clearActiveTempWallpaper()
                    PaneWallpaperRevertWorker.cancelScheduledRevert(activity.applicationContext)

                    PaneWallpaperApplier.applyImageFile(
                        context = activity.applicationContext,
                        imagePath = savedFile.absolutePath,
                        target = target,
                    )
                } ?: return@launch
                invoke.resolve(
                    JSObject().apply {
                        put("supported", true)
                        put("cached", true)
                        put("applied", outcome.applied)
                        put("homeApplied", outcome.homeApplied)
                        put("lockApplied", outcome.lockApplied)
                        put("method", outcome.method)
                        if (!outcome.lockError.isNullOrBlank()) {
                            put("lockError", outcome.lockError)
                        }
                    },
                )
            } catch (err: Exception) {
                invoke.reject("Failed applying Android wallpaper: ${err.message}")
            }
        }
    }

    @Command
    fun setSystemBarTheme(invoke: Invoke) {
        try {
            val args = invoke.getArgs()
            val isLight = args.optBoolean("isLight", false)
            val bgHex = if (args.has("backgroundColor") && !args.isNull("backgroundColor")) {
                args.getString("backgroundColor")
            } else {
                null
            }
            (activity as? MainActivity)?.applySystemBarTheme(isLight, bgHex)
            invoke.resolve(JSObject().put("supported", true).put("applied", true))
        } catch (err: Exception) {
            invoke.reject("setSystemBarTheme error: ${err.message}")
        }
    }
}
