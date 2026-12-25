package com.pane.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.graphics.ImageFormat
import android.graphics.Matrix
import android.graphics.RectF
import android.graphics.SurfaceTexture
import android.graphics.drawable.GradientDrawable
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CameraMetadata
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.TotalCaptureResult
import android.media.ImageReader
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.util.Size
import android.util.TypedValue
import android.view.Gravity
import android.view.Surface
import android.view.TextureView
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.enableEdgeToEdge
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.io.File
import java.io.FileOutputStream
import kotlin.math.abs
import kotlin.math.max

/**
 * Full-screen minimalist hardware-tuned native Android Camera2 capture activity for Pane Studio.
 *
 * Key guarantees (DEL 6.1–6.4, DEL 9):
 * - Launches the REAR camera immediately by default (no intermediate menu).
 * - Queries advertised `CameraCharacteristics` via `PaneCameraProfiler` and applies ONLY
 *   hardware-supported quality controls (HDR scene mode, High-Quality Noise Reduction,
 *   High-Quality Edge Mode, OIS/EIS, AF, AE, AWB, high-res JPEG up to 2400px, quality 94).
 * - Never applies artificial color filters or unsupported modes.
 * - Includes built-in Flip (Rear <-> Selfie), Flash toggle, Shutter, and a clean Review screen
 *   with Retake / Use Photo / Cancel before returning the JPEG to Pane Studio.
 * - Respects Android system bar & display cutout safe areas cleanly.
 * - Returns RESULT_CANCELED on Close/Back, or RESULT_FALLBACK_SYSTEM if Camera2 hardware is
 *   locked so MainActivity can seamlessly fall back to the hardened OEM system camera intent.
 */
class PaneCameraActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_INITIAL_FACING = "pane_initial_facing"
        const val EXTRA_CAPTURED_PATH = "pane_captured_path"
        const val EXTRA_ERROR_MESSAGE = "pane_error_message"
        const val RESULT_FALLBACK_SYSTEM = Activity.RESULT_FIRST_USER + 1
        const val RESULT_FAILED = Activity.RESULT_FIRST_USER + 2
    }

    private lateinit var cameraManager: CameraManager
    private lateinit var textureView: TextureView
    private lateinit var captureControlsContainer: FrameLayout
    private lateinit var reviewContainer: FrameLayout
    private lateinit var reviewImageView: ImageView
    private lateinit var shutterBtn: View
    private lateinit var flipBtn: TextView
    private lateinit var flashBtn: TextView
    private lateinit var statusLabel: TextView

    private var backgroundThread: HandlerThread? = null
    private var backgroundHandler: Handler? = null

    private var cameraDevice: CameraDevice? = null
    private var captureSession: CameraCaptureSession? = null
    private var imageReader: ImageReader? = null
    private var previewSurface: Surface? = null

    private var useFrontCamera: Boolean = false
    private var hasFrontCamera: Boolean = false
    private var hasBackCamera: Boolean = false
    private var flashSupported: Boolean = false
    private var flashOn: Boolean = false
    private var sensorOrientation: Int = 90
    private var previewSize: Size = Size(1280, 720)
    private var activeTuning: Camera2TuningPlan? = null

    private var pendingReviewFile: File? = null
    private var reviewBitmap: Bitmap? = null

    @Volatile
    private var isCapturing: Boolean = false

    @Volatile
    private var isClosing: Boolean = false

    private val surfaceTextureListener = object : TextureView.SurfaceTextureListener {
        override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) {
            if (pendingReviewFile == null) {
                openActiveCamera()
            }
        }

        override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) {
            configureTransform(width, height)
        }

        override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean = true

        override fun onSurfaceTextureUpdated(surface: SurfaceTexture) = Unit
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            finishWithError("Camera permission was denied.")
            return
        }

        cameraManager = getSystemService(Context.CAMERA_SERVICE) as CameraManager
        detectAvailableCameras()

        val initialFacing = intent.getStringExtra(EXTRA_INITIAL_FACING) ?: "back"
        useFrontCamera = when {
            initialFacing.equals("front", ignoreCase = true) && hasFrontCamera -> true
            hasBackCamera -> false
            hasFrontCamera -> true
            else -> {
                finishWithFallback("No Camera2 lens available")
                return
            }
        }

        buildCameraUi()
    }

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            resources.displayMetrics,
        ).toInt()

    private fun buildCameraUi() {
        val root = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#08090C"))
        }

        textureView = TextureView(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }
        root.addView(textureView)

        // Subtle status indicator while initializing or capturing
        statusLabel = TextView(this).apply {
            text = ""
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            gravity = Gravity.CENTER
            visibility = View.GONE
            setPadding(dp(14), dp(8), dp(14), dp(8))
            background = GradientDrawable().apply {
                setColor(Color.argb(170, 14, 15, 18))
                cornerRadius = dp(20).toFloat()
            }
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.CENTER,
            )
        }
        root.addView(statusLabel)

        // Live capture controls overlay
        captureControlsContainer = FrameLayout(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }

        val topBar = FrameLayout(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.TOP,
            ).apply {
                topMargin = dp(14)
                leftMargin = dp(16)
                rightMargin = dp(16)
            }
        }

        val closeBtn = createCirclePillButton("✕", 18f, "Close camera").apply {
            layoutParams = FrameLayout.LayoutParams(dp(44), dp(44), Gravity.START or Gravity.CENTER_VERTICAL)
            setOnClickListener {
                cleanupPendingReviewFile()
                setResult(Activity.RESULT_CANCELED)
                finish()
            }
        }
        topBar.addView(closeBtn)

        flashBtn = createCirclePillButton("⚡", 17f, "Toggle flash").apply {
            layoutParams = FrameLayout.LayoutParams(dp(44), dp(44), Gravity.END or Gravity.CENTER_VERTICAL)
            alpha = 0.6f
            visibility = View.GONE
            setOnClickListener {
                if (!flashSupported || isCapturing) return@setOnClickListener
                flashOn = !flashOn
                updateFlashButtonVisual()
                updatePreviewFlashMode()
            }
        }
        topBar.addView(flashBtn)
        captureControlsContainer.addView(topBar)

        val bottomBar = FrameLayout(this).apply {
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                dp(108),
                Gravity.BOTTOM,
            ).apply {
                bottomMargin = dp(22)
                leftMargin = dp(28)
                rightMargin = dp(28)
            }
        }

        val shutterOuter = FrameLayout(this).apply {
            contentDescription = "Take photo"
            isClickable = true
            isFocusable = true
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.TRANSPARENT)
                setStroke(dp(4), Color.WHITE)
            }
            layoutParams = FrameLayout.LayoutParams(dp(76), dp(76), Gravity.CENTER)
            setOnClickListener { captureStillPhoto() }
        }
        val shutterInner = View(this).apply {
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.WHITE)
            }
            layoutParams = FrameLayout.LayoutParams(dp(60), dp(60), Gravity.CENTER)
        }
        shutterOuter.addView(shutterInner)
        shutterBtn = shutterOuter
        bottomBar.addView(shutterOuter)

        flipBtn = createCirclePillButton("↺", 22f, "Switch camera").apply {
            layoutParams = FrameLayout.LayoutParams(dp(50), dp(50), Gravity.END or Gravity.CENTER_VERTICAL)
            visibility = if (hasFrontCamera && hasBackCamera) View.VISIBLE else View.GONE
            setOnClickListener {
                if (isCapturing || !hasFrontCamera || !hasBackCamera) return@setOnClickListener
                useFrontCamera = !useFrontCamera
                flashOn = false
                closeCameraResources()
                openActiveCamera()
            }
        }
        bottomBar.addView(flipBtn)
        captureControlsContainer.addView(bottomBar)
        root.addView(captureControlsContainer)

        // Review Overlay: Full preview + Retake / Use Photo / Cancel (DEL 6.2)
        reviewContainer = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#08090C"))
            visibility = View.GONE
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }

        reviewImageView = ImageView(this).apply {
            scaleType = ImageView.ScaleType.FIT_CENTER
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT,
            )
        }
        reviewContainer.addView(reviewImageView)

        val reviewCancelBtn = createCirclePillButton("✕", 18f, "Cancel photo").apply {
            layoutParams = FrameLayout.LayoutParams(dp(44), dp(44), Gravity.TOP or Gravity.START).apply {
                topMargin = dp(14)
                leftMargin = dp(16)
            }
            setOnClickListener {
                cleanupPendingReviewFile()
                setResult(Activity.RESULT_CANCELED)
                finish()
            }
        }
        reviewContainer.addView(reviewCancelBtn)

        val reviewActions = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM,
            ).apply {
                bottomMargin = dp(26)
                leftMargin = dp(24)
                rightMargin = dp(24)
            }
        }

        val retakeBtn = createActionPillButton("Retake", Color.argb(210, 32, 34, 42), Color.WHITE).apply {
            contentDescription = "Retake photo"
            layoutParams = LinearLayout.LayoutParams(0, dp(48), 1f).apply {
                rightMargin = dp(12)
            }
            setOnClickListener { handleRetake() }
        }
        val confirmBtn = createActionPillButton("Use Photo", Color.parseColor("#16A34A"), Color.WHITE).apply {
            contentDescription = "Use photo"
            layoutParams = LinearLayout.LayoutParams(0, dp(48), 1f).apply {
                leftMargin = dp(12)
            }
            setOnClickListener { handleConfirmCapturedPhoto() }
        }
        reviewActions.addView(retakeBtn)
        reviewActions.addView(confirmBtn)
        reviewContainer.addView(reviewActions)
        root.addView(reviewContainer)

        // Apply Android safe-area insets to overlay chrome so nothing sits behind cutout or nav bar
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, windowInsets ->
            val insets = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            captureControlsContainer.setPadding(insets.left, insets.top, insets.right, insets.bottom)
            reviewContainer.setPadding(insets.left, insets.top, insets.right, insets.bottom)
            WindowInsetsCompat.CONSUMED
        }

        setContentView(root)
        ViewCompat.requestApplyInsets(root)
    }

    private fun createCirclePillButton(label: String, textSizeSp: Float, contentDesc: String): TextView {
        return TextView(this).apply {
            text = label
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, textSizeSp)
            gravity = Gravity.CENTER
            contentDescription = contentDesc
            isClickable = true
            isFocusable = true
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.argb(150, 18, 19, 24))
                setStroke(dp(1), Color.argb(70, 255, 255, 255))
            }
        }
    }

    private fun createActionPillButton(label: String, bgColor: Int, textColor: Int): TextView {
        return TextView(this).apply {
            text = label
            setTextColor(textColor)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            gravity = Gravity.CENTER
            isClickable = true
            isFocusable = true
            background = GradientDrawable().apply {
                setColor(bgColor)
                cornerRadius = dp(24).toFloat()
                setStroke(dp(1), Color.argb(65, 255, 255, 255))
            }
        }
    }

    private fun showPhotoReview(file: File) {
        val previewBmp = decodeOrientedPreview(file)
        if (previewBmp == null) {
            // If preview decode fails, still allow returning the valid file directly to Studio
            val resIntent = Intent().putExtra(EXTRA_CAPTURED_PATH, file.absolutePath)
            setResult(Activity.RESULT_OK, resIntent)
            finish()
            return
        }
        reviewBitmap?.recycle()
        reviewBitmap = previewBmp
        pendingReviewFile = file
        reviewImageView.setImageBitmap(previewBmp)
        captureControlsContainer.visibility = View.GONE
        statusLabel.visibility = View.GONE
        reviewContainer.visibility = View.VISIBLE
        isCapturing = false
        shutterBtn.alpha = 1.0f
        closeCameraResources()
    }

    private fun handleRetake() {
        cleanupPendingReviewFile()
        reviewContainer.visibility = View.GONE
        captureControlsContainer.visibility = View.VISIBLE
        isCapturing = false
        shutterBtn.alpha = 1.0f
        if (textureView.isAvailable) {
            openActiveCamera()
        }
    }

    private fun handleConfirmCapturedPhoto() {
        val file = pendingReviewFile
        pendingReviewFile = null
        reviewImageView.setImageBitmap(null)
        reviewBitmap?.recycle()
        reviewBitmap = null
        if (file != null && file.exists() && file.length() >= 16) {
            val resIntent = Intent().putExtra(EXTRA_CAPTURED_PATH, file.absolutePath)
            setResult(Activity.RESULT_OK, resIntent)
            finish()
        } else {
            finishWithError("Captured photo is no longer available")
        }
    }

    private fun cleanupPendingReviewFile() {
        reviewImageView.setImageBitmap(null)
        reviewBitmap?.recycle()
        reviewBitmap = null
        pendingReviewFile?.let { runCatching { it.delete() } }
        pendingReviewFile = null
    }

    private fun decodeOrientedPreview(file: File): Bitmap? {
        return runCatching {
            val raw = file.readBytes()
            val orientation = JpegExifParser.readOrientation(raw)
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(raw, 0, raw.size, bounds)
            var sample = 1
            val largest = max(bounds.outWidth, bounds.outHeight)
            while (largest / (sample * 2) >= 1440) {
                sample *= 2
            }
            val opts = BitmapFactory.Options().apply { inSampleSize = sample }
            val decoded = BitmapFactory.decodeByteArray(raw, 0, raw.size, opts) ?: return null
            val matrix = Matrix()
            when (orientation) {
                JpegExifParser.ORIENTATION_FLIP_HORIZONTAL -> matrix.setScale(-1f, 1f)
                JpegExifParser.ORIENTATION_ROTATE_180 -> matrix.setRotate(180f)
                JpegExifParser.ORIENTATION_FLIP_VERTICAL -> {
                    matrix.setRotate(180f)
                    matrix.postScale(-1f, 1f)
                }
                JpegExifParser.ORIENTATION_TRANSPOSE -> {
                    matrix.setRotate(90f)
                    matrix.postScale(-1f, 1f)
                }
                JpegExifParser.ORIENTATION_ROTATE_90 -> matrix.setRotate(90f)
                JpegExifParser.ORIENTATION_TRANSVERSE -> {
                    matrix.setRotate(-90f)
                    matrix.postScale(-1f, 1f)
                }
                JpegExifParser.ORIENTATION_ROTATE_270 -> matrix.setRotate(270f)
            }
            if (matrix.isIdentity) {
                decoded
            } else {
                Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, matrix, true).also {
                    if (it !== decoded) decoded.recycle()
                }
            }
        }.getOrNull()
    }

    private fun updateFlashButtonVisual() {
        flashBtn.visibility = if (flashSupported && !useFrontCamera) View.VISIBLE else View.GONE
        flashBtn.alpha = if (flashOn) 1.0f else 0.55f
        flashBtn.background = GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(
                if (flashOn) Color.argb(215, 255, 46, 147) else Color.argb(150, 18, 19, 24),
            )
            setStroke(dp(1), Color.argb(if (flashOn) 180 else 70, 255, 255, 255))
        }
    }

    private fun detectAvailableCameras() {
        hasFrontCamera = false
        hasBackCamera = false
        try {
            for (id in cameraManager.cameraIdList) {
                val chars = cameraManager.getCameraCharacteristics(id)
                when (chars.get(CameraCharacteristics.LENS_FACING)) {
                    CameraCharacteristics.LENS_FACING_BACK -> hasBackCamera = true
                    CameraCharacteristics.LENS_FACING_FRONT -> hasFrontCamera = true
                }
            }
        } catch (_: Exception) {
            // Handled cleanly by fallback
        }
    }

    private fun findCameraId(front: Boolean): String? {
        val targetFacing = if (front) {
            CameraCharacteristics.LENS_FACING_FRONT
        } else {
            CameraCharacteristics.LENS_FACING_BACK
        }
        return try {
            val ids = cameraManager.cameraIdList
            ids.firstOrNull { id ->
                cameraManager.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING) == targetFacing
            } ?: ids.firstOrNull()
        } catch (_: Exception) {
            null
        }
    }

    override fun onResume() {
        super.onResume()
        isClosing = false
        startBackgroundThread()
        if (pendingReviewFile != null) return
        if (textureView.isAvailable) {
            openActiveCamera()
        } else {
            textureView.surfaceTextureListener = surfaceTextureListener
        }
    }

    override fun onPause() {
        isClosing = true
        closeCameraResources()
        stopBackgroundThread()
        super.onPause()
    }

    override fun onDestroy() {
        cleanupPendingReviewFile()
        super.onDestroy()
    }

    private fun startBackgroundThread() {
        if (backgroundThread != null) return
        backgroundThread = HandlerThread("PaneCamera2Thread").also { it.start() }
        backgroundHandler = Handler(backgroundThread!!.looper)
    }

    private fun stopBackgroundThread() {
        backgroundThread?.quitSafely()
        try {
            backgroundThread?.join(500)
        } catch (_: InterruptedException) {
            // Ignore shutdown interruption
        }
        backgroundThread = null
        backgroundHandler = null
    }

    private fun closeCameraResources() {
        runCatching { captureSession?.close() }
        captureSession = null
        runCatching { cameraDevice?.close() }
        cameraDevice = null
        runCatching { imageReader?.close() }
        imageReader = null
        runCatching { previewSurface?.release() }
        previewSurface = null
    }

    private fun applyTuningToRequest(builder: CaptureRequest.Builder, forStillCapture: Boolean) {
        val plan = activeTuning ?: return
        runCatching {
            builder.set(CaptureRequest.CONTROL_AF_MODE, plan.afMode)
            builder.set(CaptureRequest.CONTROL_AWB_MODE, plan.awbMode)
            if (plan.useHdrSceneMode) {
                builder.set(CaptureRequest.CONTROL_MODE, CameraMetadata.CONTROL_MODE_USE_SCENE_MODE)
                builder.set(CaptureRequest.CONTROL_SCENE_MODE, CameraMetadata.CONTROL_SCENE_MODE_HDR)
            } else {
                builder.set(CaptureRequest.CONTROL_MODE, CameraMetadata.CONTROL_MODE_AUTO)
            }
            plan.opticalStabilizationMode?.let {
                builder.set(CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE, it)
            }
            if (plan.opticalStabilizationMode == null) {
                plan.videoStabilizationMode?.let {
                    builder.set(CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE, it)
                }
            }
            if (forStillCapture) {
                plan.noiseReductionMode?.let {
                    builder.set(CaptureRequest.NOISE_REDUCTION_MODE, it)
                }
                plan.edgeMode?.let {
                    builder.set(CaptureRequest.EDGE_MODE, it)
                }
                plan.aberrationMode?.let {
                    builder.set(CaptureRequest.COLOR_CORRECTION_ABERRATION_MODE, it)
                }
            }
        }
    }

    @SuppressLint("MissingPermission")
    private fun openActiveCamera() {
        if (isClosing || !textureView.isAvailable) return
        val cameraId = findCameraId(useFrontCamera)
        if (cameraId == null) {
            finishWithFallback("No camera ID available")
            return
        }

        try {
            val chars = cameraManager.getCameraCharacteristics(cameraId)
            sensorOrientation = chars.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 90
            flashSupported = chars.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
            val actualFacing = chars.get(CameraCharacteristics.LENS_FACING)
            useFrontCamera = actualFacing == CameraCharacteristics.LENS_FACING_FRONT

            val caps = PaneCameraProfiler.extractCapabilities(chars)
            val plan = PaneCameraProfiler.buildCamera2TuningPlan(caps)
            activeTuning = plan

            val map = chars.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
            val jpegSizes = map?.getOutputSizes(ImageFormat.JPEG)?.toList().orEmpty()
            val previewSizes = map?.getOutputSizes(SurfaceTexture::class.java)?.toList().orEmpty()

            val captureSize = chooseOptimalSize(jpegSizes, maxEdge = plan.maxCaptureEdgePx)
            previewSize = choosePreviewSize(previewSizes, textureView.width, textureView.height, captureSize)

            runOnUiThread {
                updateFlashButtonVisual()
                configureTransform(textureView.width, textureView.height)
            }

            imageReader?.close()
            imageReader = ImageReader.newInstance(
                captureSize.width,
                captureSize.height,
                ImageFormat.JPEG,
                2,
            )

            cameraManager.openCamera(
                cameraId,
                object : CameraDevice.StateCallback() {
                    override fun onOpened(camera: CameraDevice) {
                        if (isClosing) {
                            camera.close()
                            return
                        }
                        cameraDevice = camera
                        createPreviewSession()
                    }

                    override fun onDisconnected(camera: CameraDevice) {
                        camera.close()
                        if (cameraDevice === camera) cameraDevice = null
                    }

                    override fun onError(camera: CameraDevice, error: Int) {
                        camera.close()
                        if (cameraDevice === camera) cameraDevice = null
                        if (!isClosing) {
                            finishWithFallback("Camera2 error code $error")
                        }
                    }
                },
                backgroundHandler,
            )
        } catch (err: Exception) {
            finishWithFallback(err.message ?: "Camera2 open failed")
        }
    }

    @Suppress("DEPRECATION")
    private fun createPreviewSession() {
        val device = cameraDevice ?: return
        val reader = imageReader ?: return
        val surfaceTexture = textureView.surfaceTexture ?: return

        try {
            surfaceTexture.setDefaultBufferSize(previewSize.width, previewSize.height)
            runCatching { previewSurface?.release() }
            val surface = Surface(surfaceTexture)
            previewSurface = surface
            val previewBuilder = device.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                addTarget(surface)
                applyTuningToRequest(this, forStillCapture = false)
                set(
                    CaptureRequest.CONTROL_AE_MODE,
                    if (flashSupported && flashOn && !useFrontCamera) {
                        CaptureRequest.CONTROL_AE_MODE_ON_ALWAYS_FLASH
                    } else {
                        CaptureRequest.CONTROL_AE_MODE_ON
                    },
                )
            }

            device.createCaptureSession(
                listOf(surface, reader.surface),
                object : CameraCaptureSession.StateCallback() {
                    override fun onConfigured(session: CameraCaptureSession) {
                        if (isClosing || cameraDevice == null) {
                            session.close()
                            return
                        }
                        captureSession = session
                        runCatching {
                            session.setRepeatingRequest(previewBuilder.build(), null, backgroundHandler)
                        }
                    }

                    override fun onConfigureFailed(session: CameraCaptureSession) {
                        if (!isClosing) {
                            finishWithFallback("Camera preview session failed to configure")
                        }
                    }
                },
                backgroundHandler,
            )
        } catch (err: Exception) {
            finishWithFallback(err.message ?: "Preview session error")
        }
    }

    private fun updatePreviewFlashMode() {
        val device = cameraDevice ?: return
        val session = captureSession ?: return
        // A-05: Reuse the configured session preview Surface (never allocate an unregistered Surface!)
        val surface = previewSurface?.takeIf { it.isValid } ?: return
        runCatching {
            val builder = device.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                addTarget(surface)
                applyTuningToRequest(this, forStillCapture = false)
                set(
                    CaptureRequest.CONTROL_AE_MODE,
                    if (flashSupported && flashOn && !useFrontCamera) {
                        CaptureRequest.CONTROL_AE_MODE_ON_ALWAYS_FLASH
                    } else {
                        CaptureRequest.CONTROL_AE_MODE_ON
                    },
                )
            }
            session.setRepeatingRequest(builder.build(), null, backgroundHandler)
        }
    }

    private fun captureStillPhoto() {
        val device = cameraDevice ?: return
        val session = captureSession ?: return
        val reader = imageReader ?: return
        if (isCapturing || isClosing) return

        isCapturing = true
        runOnUiThread {
            shutterBtn.alpha = 0.5f
            statusLabel.text = "Capturing…"
            statusLabel.visibility = View.VISIBLE
        }

        try {
            val captureDir = File(cacheDir, "camera_captures").apply { mkdirs() }
            val outFile = File(captureDir, "pane_cam2_${System.currentTimeMillis()}.jpg")

            reader.setOnImageAvailableListener({ r ->
                var savedOk = false
                var saveError: String? = null
                val image = runCatching { r.acquireLatestImage() }.getOrNull()
                if (image != null) {
                    try {
                        val buffer = image.planes[0].buffer
                        val bytes = ByteArray(buffer.remaining())
                        buffer.get(bytes)
                        FileOutputStream(outFile).use { fos ->
                            fos.write(bytes)
                            fos.flush()
                        }
                        savedOk = outFile.exists() && outFile.length() >= 16
                    } catch (err: Exception) {
                        saveError = err.message ?: "Failed saving captured image"
                    } finally {
                        image.close()
                    }
                } else {
                    saveError = "Camera returned empty image buffer"
                }

                runOnUiThread {
                    if (savedOk) {
                        showPhotoReview(outFile)
                    } else {
                        runCatching { outFile.delete() }
                        isCapturing = false
                        shutterBtn.alpha = 1.0f
                        statusLabel.visibility = View.GONE
                        finishWithError(saveError ?: "Failed to save captured photo")
                    }
                }
            }, backgroundHandler)

            val displayRotationDeg = getDisplayRotationDegrees()
            val jpegOrientation = PaneCameraProcessor.computeJpegOrientation(
                sensorOrientation = sensorOrientation,
                deviceRotationDegrees = displayRotationDeg,
                isFrontFacing = useFrontCamera,
            )

            val captureBuilder = device.createCaptureRequest(CameraDevice.TEMPLATE_STILL_CAPTURE).apply {
                addTarget(reader.surface)
                applyTuningToRequest(this, forStillCapture = true)
                set(CaptureRequest.JPEG_ORIENTATION, jpegOrientation)
                set(
                    CaptureRequest.JPEG_QUALITY,
                    activeTuning?.jpegQuality ?: PaneCameraProfiler.HIGH_QUALITY_JPEG_QUALITY.toByte(),
                )
                if (flashSupported && flashOn && !useFrontCamera) {
                    set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON_ALWAYS_FLASH)
                    set(CaptureRequest.FLASH_MODE, CameraMetadata.FLASH_MODE_SINGLE)
                } else {
                    set(CaptureRequest.CONTROL_AE_MODE, CaptureRequest.CONTROL_AE_MODE_ON)
                }
            }

            session.capture(
                captureBuilder.build(),
                object : CameraCaptureSession.CaptureCallback() {
                    override fun onCaptureCompleted(
                        session: CameraCaptureSession,
                        request: CaptureRequest,
                        result: TotalCaptureResult,
                    ) {
                        // ImageReader listener displays review once JPEG bytes are flushed
                    }
                },
                backgroundHandler,
            )
        } catch (err: Exception) {
            isCapturing = false
            finishWithFallback(err.message ?: "Still capture failed")
        }
    }

    @Suppress("DEPRECATION")
    private fun getDisplayRotationDegrees(): Int {
        val rot = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            display?.rotation ?: Surface.ROTATION_0
        } else {
            windowManager.defaultDisplay?.rotation ?: Surface.ROTATION_0
        }
        return when (rot) {
            Surface.ROTATION_90 -> 90
            Surface.ROTATION_180 -> 180
            Surface.ROTATION_270 -> 270
            else -> 0
        }
    }

    private fun chooseOptimalSize(sizes: List<Size>, maxEdge: Int): Size {
        if (sizes.isEmpty()) return Size(1920, 1440)
        val withinCap = sizes.filter { max(it.width, it.height) <= maxEdge && it.width >= 640 && it.height >= 480 }
        if (withinCap.isNotEmpty()) {
            return withinCap.maxByOrNull { it.width.toLong() * it.height.toLong() } ?: withinCap.first()
        }
        return sizes.minByOrNull { abs(max(it.width, it.height) - maxEdge) } ?: sizes.first()
    }

    private fun choosePreviewSize(sizes: List<Size>, viewW: Int, viewH: Int, target: Size): Size {
        if (sizes.isEmpty()) return Size(1280, 720)
        val targetRatio = target.width.toFloat() / max(1, target.height).toFloat()
        val matching = sizes.filter {
            val r = it.width.toFloat() / max(1, it.height).toFloat()
            abs(r - targetRatio) < 0.15f && max(it.width, it.height) <= 1920
        }
        val pool = if (matching.isNotEmpty()) matching else sizes
        val wantMax = max(1080, max(viewW, viewH))
        return pool.minByOrNull { abs(max(it.width, it.height) - wantMax) } ?: pool.first()
    }

    private fun configureTransform(viewWidth: Int, viewHeight: Int) {
        if (viewWidth <= 0 || viewHeight <= 0) return
        val matrix = Matrix()
        val viewRect = RectF(0f, 0f, viewWidth.toFloat(), viewHeight.toFloat())
        val centerX = viewRect.centerX()
        val centerY = viewRect.centerY()

        // Sensor sizes are typically landscape (w > h); swap for portrait TextureView fill
        val bufferW = previewSize.height.toFloat()
        val bufferH = previewSize.width.toFloat()
        val scale = max(viewHeight.toFloat() / bufferH, viewWidth.toFloat() / bufferW)
        val sx = (bufferW * scale) / viewWidth.toFloat()
        val sy = (bufferH * scale) / viewHeight.toFloat()
        matrix.setScale(sx, sy, centerX, centerY)
        textureView.setTransform(matrix)
    }

    private fun finishWithFallback(reason: String) {
        runOnUiThread {
            setResult(RESULT_FALLBACK_SYSTEM, Intent().putExtra(EXTRA_ERROR_MESSAGE, reason))
            finish()
        }
    }

    private fun finishWithError(reason: String) {
        runOnUiThread {
            setResult(RESULT_FAILED, Intent().putExtra(EXTRA_ERROR_MESSAGE, reason))
            finish()
        }
    }
}
