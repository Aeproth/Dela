package com.dela.app

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.hardware.camera2.CameraManager
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.provider.MediaStore
import android.view.View
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.io.File
import java.io.FileOutputStream
import java.lang.ref.WeakReference
import java.util.concurrent.Executors

class MainActivity : TauriActivity() {

  private lateinit var cameraPermissionLauncher: ActivityResultLauncher<String>
  private lateinit var inAppCameraLauncher: ActivityResultLauncher<Intent>
  private lateinit var systemCameraLauncher: ActivityResultLauncher<Intent>
  private var pendingCaptureFile: File? = null
  private var pendingFacing: String = "back"
  private var pendingCallback: ((CameraCaptureResult) -> Unit)? = null
  private var triedSystemCamera: Boolean = false
  private var triedInAppCamera: Boolean = false
  private var webViewRef: WeakReference<WebView>? = null
  private var lastRootBackPressMs: Long = 0L
  private lateinit var backPressedCallback: OnBackPressedCallback
  private val resumeSyncScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    webViewRef = WeakReference(webView)
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    currentActivityRef = WeakReference(this)
    DelaNotificationHelper.ensureChannels(this)
    installSafeAreaInsets()
    installAndroidBackNavigation()

    cameraPermissionLauncher =
      registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) {
          launchOptimalCameraInternal(pendingFacing)
        } else {
          val cb = pendingCallback
          pendingCallback = null
          pendingCaptureFile = null
          cb?.invoke(CameraCaptureResult.PermissionDenied)
        }
      }

    inAppCameraLauncher =
      registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val cb = pendingCallback
        if (result.resultCode == DelaCameraActivity.RESULT_FALLBACK_SYSTEM && !triedSystemCamera) {
          // Seamless one-shot fallback to verified OEM system camera if Camera2 hardware is locked
          launchSystemCameraInternal(pendingFacing)
          return@registerForActivityResult
        }

        pendingCallback = null
        if (cb == null) return@registerForActivityResult

        if (result.resultCode == DelaCameraActivity.RESULT_FAILED) {
          val msg = result.data?.getStringExtra(DelaCameraActivity.EXTRA_ERROR_MESSAGE)
            ?: "Camera capture failed"
          cb.invoke(CameraCaptureResult.Failed(msg))
          return@registerForActivityResult
        }

        if (result.resultCode != Activity.RESULT_OK) {
          cb.invoke(CameraCaptureResult.Cancelled)
          return@registerForActivityResult
        }

        val capturedPath = result.data?.getStringExtra(DelaCameraActivity.EXTRA_CAPTURED_PATH)
        if (capturedPath.isNullOrBlank()) {
          cb.invoke(CameraCaptureResult.Failed("Camera did not return an image file"))
          return@registerForActivityResult
        }

        val file = File(capturedPath)
        cameraDecodeExecutor.execute {
          val processed = DelaCameraProcessor.processCapturedFile(file)
          runOnUiThread { cb.invoke(processed) }
        }
      }

    systemCameraLauncher =
      registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val file = pendingCaptureFile
        val cb = pendingCallback
        pendingCaptureFile = null
        if (cb == null) {
          file?.let { runCatching { it.delete() } }
          return@registerForActivityResult
        }

        // Respect deliberate user Cancel cleanly — never loop into fallback
        if (result.resultCode != Activity.RESULT_OK) {
          pendingCallback = null
          file?.let { runCatching { it.delete() } }
          cb.invoke(CameraCaptureResult.Cancelled)
          return@registerForActivityResult
        }

        val dataIntent = result.data
        cameraDecodeExecutor.execute {
          val processed = try {
            if (file != null && file.exists() && file.length() >= 16) {
              DelaCameraProcessor.processCapturedFile(file)
            } else {
              // Fallback if an OEM camera wrote to result.data URI or returned an inline thumbnail Bitmap
              val fallbackFile = extractFallbackImageFromIntent(dataIntent)
              if (fallbackFile != null) {
                DelaCameraProcessor.processCapturedFile(fallbackFile)
              } else {
                null
              }
            }
          } catch (err: Exception) {
            CameraCaptureResult.Failed(err.message ?: "Failed processing captured photo")
          } finally {
            file?.let { runCatching { it.delete() } }
          }

          runOnUiThread {
            // If OEM system camera wrote an empty/unreadable output, seamlessly fall back once
            // to our hardware-tuned Camera2 activity instead of failing the user!
            if (processed == null || processed is CameraCaptureResult.Failed) {
              if (!triedInAppCamera) {
                launchInAppCameraInternal(pendingFacing)
              } else {
                pendingCallback = null
                cb.invoke(
                  processed
                    ?: CameraCaptureResult.Failed("System camera did not write a readable photo file"),
                )
              }
            } else {
              pendingCallback = null
              cb.invoke(processed)
            }
          }
        }
      }
  }

  /**
   * Intercepts Android system back button and edge-swipe gesture navigation so Dela steps back
   * cleanly through open dialogs, Studio submenus, Studio, and secondary views before exiting
   * only on a deliberate double-back from the root Home screen.
   */
  private fun installAndroidBackNavigation() {
    backPressedCallback = object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val wv = webViewRef?.get()
        if (wv == null) {
          performSystemBackExit()
          return
        }
        wv.evaluateJavascript(
          "(function(){try{return typeof window.__delaHandleAndroidBack==='function'?window.__delaHandleAndroidBack():'unhandled';}catch(e){return 'unhandled';}})()",
        ) { rawResult ->
          runOnUiThread {
            val nowMs = SystemClock.elapsedRealtime()
            when (DelaBackNavigationPolicy.decide(rawResult, nowMs, lastRootBackPressMs)) {
              AndroidBackAction.CONSUMED_IN_APP -> {
                lastRootBackPressMs = 0L
              }
              AndroidBackAction.SHOW_EXIT_HINT -> {
                lastRootBackPressMs = nowMs
                Toast.makeText(
                  this@MainActivity,
                  "Press back again to exit",
                  Toast.LENGTH_SHORT,
                ).show()
              }
              AndroidBackAction.EXIT_APP -> {
                lastRootBackPressMs = 0L
                performSystemBackExit()
              }
            }
          }
        }
      }
    }
    onBackPressedDispatcher.addCallback(this, backPressedCallback)
  }

  private fun performSystemBackExit() {
    backPressedCallback.isEnabled = false
    try {
      onBackPressedDispatcher.onBackPressed()
    } finally {
      backPressedCallback.isEnabled = true
    }
  }

  /**
   * Proper Android edge-to-edge safe-area + soft-keyboard (IME) inset handling.
   * Pads the root Activity content view by status bar, navigation bar, display cutout,
   * and active IME keyboard insets so the WebView shrinks cleanly above the keyboard
   * (keeping Studio text formatting controls and live canvas preview visible) without
   * double-padding `env(safe-area-inset-*)`.
   */
  private fun installSafeAreaInsets() {
    window.decorView.setBackgroundColor(Color.parseColor("#060E12"))
    applySystemBarTheme(isLight = false, bgHex = "#060E12")
    val contentView = findViewById<View>(android.R.id.content) ?: return
    ViewCompat.setOnApplyWindowInsetsListener(contentView) { view, windowInsets ->
      val sysBars = windowInsets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
      )
      val ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime())
      val resolved = DelaPolicy.computeRootContentInsets(
        sysLeft = sysBars.left,
        sysTop = sysBars.top,
        sysRight = sysBars.right,
        sysBottom = sysBars.bottom,
        imeBottom = ime.bottom,
      )
      view.setPadding(resolved.left, resolved.top, resolved.right, resolved.bottom)
      val density = resources.displayMetrics.density.coerceAtLeast(1f)
      val imeCssPx = (resolved.imeHeightPx / density).toInt()
      webViewRef?.get()?.post {
        runCatching {
          webViewRef?.get()?.evaluateJavascript(
            "(function(){try{document.documentElement.style.setProperty('--dela-ime-height','${imeCssPx}px');window.dispatchEvent(new CustomEvent('dela:ime',{detail:{visible:${resolved.imeVisible},heightPx:${imeCssPx}}}));}catch(_){}})();",
            null,
          )
        }
      }
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(contentView)
  }

  fun applySystemBarTheme(isLight: Boolean, bgHex: String? = null) {
    runOnUiThread {
      val parsedBg = runCatching {
        if (!bgHex.isNullOrBlank()) Color.parseColor(bgHex) else null
      }.getOrNull() ?: if (isLight) Color.parseColor("#F5F6F8") else Color.parseColor("#060E12")
      window.decorView.setBackgroundColor(parsedBg)
      val controller = WindowInsetsControllerCompat(window, window.decorView)
      controller.isAppearanceLightStatusBars = isLight
      controller.isAppearanceLightNavigationBars = isLight
    }
  }

  override fun onResume() {
    super.onResume()
    currentActivityRef = WeakReference(this)
    val appCtx = applicationContext
    // Move Keystore/session check off the UI thread (M-5 FIX) and trigger catch-up even if Keystore is briefly busy
    resumeSyncScope.launch {
      if (!DelaTrustStore.isDeviceUnlocked(appCtx)) return@launch
      DelaWallpaperRevertWorker.rescheduleOrRunIfDue(appCtx)
      val store = DelaTrustStore(appCtx)
      val tokenLoad = store.loadSecureTokensDetailed()
      val hasServerAndDevice = !store.getServerUrl().isNullOrBlank() &&
        DelaPolicy.isAllowedServerUrl(store.getServerUrl()!!) &&
        !store.getDeviceId().isNullOrBlank()
      if (hasServerAndDevice && (tokenLoad.temporarilyUnavailable || !tokenLoad.tokens?.accessToken.isNullOrBlank())) {
        DelaFcmManager.fetchTokenAndSync(appCtx)
        val outcome = DelaSyncWorker.runSyncPipeline(appCtx, source = "resume")
        if (outcome == SyncOutcome.RETRY) {
          DelaSyncWorker.scheduleDebouncedSync(appCtx, delayMs = 0L, immediate = true, source = "resume_retry")
        }
      }
    }
  }

  override fun onDestroy() {
    resumeSyncScope.cancel()
    pendingCaptureFile?.let { runCatching { it.delete() } }
    pendingCaptureFile = null
    pendingCallback = null
    super.onDestroy()
  }

  fun startNativeCameraCapture(facing: String, callback: (CameraCaptureResult) -> Unit) {
    runOnUiThread {
      if (!packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
        callback(CameraCaptureResult.NoCamera)
        return@runOnUiThread
      }

      // Cancel any stale in-flight capture cleanly
      pendingCallback?.invoke(CameraCaptureResult.Cancelled)
      pendingCaptureFile?.let { runCatching { it.delete() } }
      pendingCaptureFile = null
      triedSystemCamera = false
      triedInAppCamera = false

      pendingFacing = if (facing.equals("front", ignoreCase = true)) "front" else "back"
      pendingCallback = callback

      val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
        PackageManager.PERMISSION_GRANTED
      if (granted) {
        launchOptimalCameraInternal(pendingFacing)
      } else {
        cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
      }
    }
  }

  /**
   * DEL 6.4: Automatic universal Android OEM camera selection.
   * Detects OEM/device profile and hardware capabilities at runtime and picks the highest-quality
   * capture pipeline with guaranteed single-step fallback.
   */
  private fun launchOptimalCameraInternal(facing: String) {
    val hasSystemCamera = hasVerifiedSystemCameraActivity()
    val hasCamera2 = hasCamera2HardwareLenses()
    val profile = DelaCameraProfiler.resolveDeviceProfile(
      manufacturer = Build.MANUFACTURER,
      brand = Build.BRAND,
      model = Build.MODEL,
      sdkInt = Build.VERSION.SDK_INT,
      hasVerifiedSystemCamera = hasSystemCamera,
      hasCamera2Hardware = hasCamera2,
    )

    when (profile.strategy) {
      CameraCaptureStrategy.OEM_SYSTEM_CAMERA_FIRST -> launchSystemCameraInternal(facing)
      CameraCaptureStrategy.IN_APP_CAMERA2_FIRST -> launchInAppCameraInternal(facing)
    }
  }

  private fun hasVerifiedSystemCameraActivity(): Boolean {
    return runCatching {
      val probe = Intent(MediaStore.ACTION_IMAGE_CAPTURE)
      val resolved = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        packageManager.queryIntentActivities(
          probe,
          PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY.toLong()),
        )
      } else {
        @Suppress("DEPRECATION")
        packageManager.queryIntentActivities(probe, PackageManager.MATCH_DEFAULT_ONLY)
      }
      resolved.isNotEmpty()
    }.getOrDefault(false)
  }

  private fun hasCamera2HardwareLenses(): Boolean {
    return runCatching {
      val cm = getSystemService(Context.CAMERA_SERVICE) as? CameraManager ?: return@runCatching false
      cm.cameraIdList.isNotEmpty()
    }.getOrDefault(false)
  }

  private fun launchInAppCameraInternal(facing: String) {
    triedInAppCamera = true
    try {
      val intent = Intent(this, DelaCameraActivity::class.java).apply {
        putExtra(DelaCameraActivity.EXTRA_INITIAL_FACING, facing)
      }
      inAppCameraLauncher.launch(intent)
    } catch (err: Exception) {
      if (!triedSystemCamera) {
        launchSystemCameraInternal(facing)
      } else {
        val cb = pendingCallback
        pendingCallback = null
        cb?.invoke(CameraCaptureResult.Failed(err.message ?: "Failed launching Camera"))
      }
    }
  }

  private fun launchSystemCameraInternal(facing: String) {
    triedSystemCamera = true
    try {
      val captureDir = File(cacheDir, "camera_captures").apply { mkdirs() }
      val tempFile = File(captureDir, "dela_cap_${System.currentTimeMillis()}.jpg")
      if (!tempFile.exists()) {
        tempFile.createNewFile()
      }
      pendingCaptureFile = tempFile

      val uri = FileProvider.getUriForFile(this, "${packageName}.fileprovider", tempFile)
      val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
        putExtra(MediaStore.EXTRA_OUTPUT, uri)
        clipData = ClipData.newRawUri("dela_camera_output", uri)
        addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        if (facing == "front") {
          putExtra("android.intent.extras.CAMERA_FACING", 1)
          putExtra("android.intent.extras.LENS_FACING_FRONT", 1)
          putExtra("android.intent.extra.USE_FRONT_CAMERA", true)
        }
      }

      val resolved = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        packageManager.queryIntentActivities(
          intent,
          PackageManager.ResolveInfoFlags.of(PackageManager.MATCH_DEFAULT_ONLY.toLong()),
        )
      } else {
        @Suppress("DEPRECATION")
        packageManager.queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY)
      }
      if (resolved.isEmpty()) {
        runCatching { tempFile.delete() }
        pendingCaptureFile = null
        if (!triedInAppCamera) {
          launchInAppCameraInternal(facing)
        } else {
          val cb = pendingCallback
          pendingCallback = null
          cb?.invoke(CameraCaptureResult.NoCamera)
        }
        return
      }
      for (info in resolved) {
        runCatching {
          grantUriPermission(
            info.activityInfo.packageName,
            uri,
            Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION,
          )
        }
      }

      systemCameraLauncher.launch(intent)
    } catch (err: Exception) {
      pendingCaptureFile?.let { runCatching { it.delete() } }
      pendingCaptureFile = null
      if (!triedInAppCamera) {
        launchInAppCameraInternal(facing)
      } else {
        val cb = pendingCallback
        pendingCallback = null
        cb?.invoke(CameraCaptureResult.Failed(err.message ?: "Failed launching Android Camera"))
      }
    }
  }

  private fun extractFallbackImageFromIntent(dataIntent: Intent?): File? {
    if (dataIntent == null) return null
    val captureDir = File(cacheDir, "camera_captures").apply { mkdirs() }
    val outFile = File(captureDir, "dela_fallback_${System.currentTimeMillis()}.jpg")

    val uri = dataIntent.data
    if (uri != null) {
      val copied = runCatching {
        contentResolver.openInputStream(uri)?.use { input ->
          FileOutputStream(outFile).use { output ->
            input.copyTo(output)
          }
          outFile.exists() && outFile.length() >= 16
        } ?: false
      }.getOrDefault(false)
      if (copied) return outFile
    }

    @Suppress("DEPRECATION")
    val thumb = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      dataIntent.getParcelableExtra("data", Bitmap::class.java)
    } else {
      dataIntent.extras?.get("data") as? Bitmap
    }
    if (thumb != null) {
      val saved = runCatching {
        FileOutputStream(outFile).use { out ->
          thumb.compress(Bitmap.CompressFormat.JPEG, 92, out)
        }
        outFile.exists() && outFile.length() >= 16
      }.getOrDefault(false)
      if (saved) return outFile
    }

    runCatching { outFile.delete() }
    return null
  }

  companion object {
    @Volatile
    private var currentActivityRef: WeakReference<MainActivity>? = null
    private val cameraDecodeExecutor = Executors.newSingleThreadExecutor()

    fun activeInstance(): MainActivity? = currentActivityRef?.get()
  }
}
