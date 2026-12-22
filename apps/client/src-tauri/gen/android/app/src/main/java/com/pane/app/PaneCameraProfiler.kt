package com.pane.app

import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraMetadata

/**
 * Pure-Kotlin Universal Android OEM & Camera2 Capability Profiler (DEL 6.4).
 *
 * Automatically identifies device manufacturer / OEM family and Camera2 hardware capabilities
 * so Pane selects the highest-quality, most compatible camera strategy per device without
 * hardcoding a single phone model:
 *
 * - Major OEMs with proprietary ISP/HDR/multi-frame pipelines (OnePlus/OxygenOS, Samsung,
 *   Google Pixel, Xiaomi/HyperOS, Motorola, Sony): prioritize the verified OEM System Camera
 *   via hardened `ACTION_IMAGE_CAPTURE` (with FileProvider + ClipData + automatic seamless
 *   fallback to hardware-tuned Camera2 if the OEM camera fails or writes no file).
 * - Generic / custom Android devices (or when no verified system camera app exists): launch
 *   hardware-tuned in-app Camera2 (`PaneCameraActivity`) directly, applying ONLY advertised
 *   hardware capabilities (HDR scene mode, High-Quality NR/Edge, OIS, AF/AE/AWB).
 */

enum class OemCameraFamily(val id: String) {
    ONEPLUS("oneplus"),
    SAMSUNG("samsung"),
    GOOGLE_PIXEL("google_pixel"),
    XIAOMI("xiaomi"),
    MOTOROLA("motorola"),
    SONY("sony"),
    GENERIC("generic"),
}

enum class CameraCaptureStrategy(val id: String) {
    OEM_SYSTEM_CAMERA_FIRST("oem_system_camera_first"),
    IN_APP_CAMERA2_FIRST("in_app_camera2_first"),
}

data class CameraDeviceProfile(
    val manufacturer: String,
    val brand: String,
    val model: String,
    val sdkInt: Int,
    val oemFamily: OemCameraFamily,
    val strategy: CameraCaptureStrategy,
    val maxCaptureEdgePx: Int,
    val jpegQuality: Int,
    val reason: String,
)

data class Camera2HardwareCapabilities(
    val availableControlModes: IntArray = intArrayOf(),
    val availableSceneModes: IntArray = intArrayOf(),
    val availableNoiseReductionModes: IntArray = intArrayOf(),
    val availableEdgeModes: IntArray = intArrayOf(),
    val availableOpticalStabilization: IntArray = intArrayOf(),
    val availableVideoStabilization: IntArray = intArrayOf(),
    val availableAberrationModes: IntArray = intArrayOf(),
    val availableAfModes: IntArray = intArrayOf(),
    val availableAwbModes: IntArray = intArrayOf(),
)

data class Camera2TuningPlan(
    val useHdrSceneMode: Boolean,
    val noiseReductionMode: Int?,
    val edgeMode: Int?,
    val opticalStabilizationMode: Int?,
    val videoStabilizationMode: Int?,
    val aberrationMode: Int?,
    val afMode: Int,
    val awbMode: Int,
    val jpegQuality: Byte,
    val maxCaptureEdgePx: Int,
)

object PaneCameraProfiler {
    const val HIGH_QUALITY_MAX_EDGE_PX = 2400
    const val HIGH_QUALITY_JPEG_QUALITY = 94

    fun detectOemFamily(
        manufacturer: String?,
        brand: String?,
        model: String?,
    ): OemCameraFamily {
        val combined = listOfNotNull(manufacturer, brand, model)
            .joinToString(" ")
            .lowercase()
            .trim()
        return when {
            combined.contains("oneplus") ||
                combined.contains("oplus") ||
                combined.contains("oppo") ||
                combined.contains("realme") -> OemCameraFamily.ONEPLUS
            combined.contains("samsung") || combined.contains("galaxy") -> OemCameraFamily.SAMSUNG
            combined.contains("google") || combined.contains("pixel") -> OemCameraFamily.GOOGLE_PIXEL
            combined.contains("xiaomi") ||
                combined.contains("redmi") ||
                combined.contains("poco") -> OemCameraFamily.XIAOMI
            combined.contains("motorola") || combined.contains("moto ") -> OemCameraFamily.MOTOROLA
            combined.contains("sony") || combined.contains("xperia") -> OemCameraFamily.SONY
            else -> OemCameraFamily.GENERIC
        }
    }

    /**
     * Resolves the optimal camera capture strategy for the current Android device.
     * Pure & deterministic for unit testing across all OEM profiles.
     */
    fun resolveDeviceProfile(
        manufacturer: String?,
        brand: String?,
        model: String?,
        sdkInt: Int,
        hasVerifiedSystemCamera: Boolean,
        hasCamera2Hardware: Boolean,
    ): CameraDeviceProfile {
        val mfr = manufacturer?.trim().orEmpty().ifEmpty { "Unknown" }
        val brd = brand?.trim().orEmpty().ifEmpty { mfr }
        val mdl = model?.trim().orEmpty().ifEmpty { "Android" }
        val family = detectOemFamily(mfr, brd, mdl)

        val strategy = when {
            !hasCamera2Hardware && hasVerifiedSystemCamera ->
                CameraCaptureStrategy.OEM_SYSTEM_CAMERA_FIRST
            !hasVerifiedSystemCamera ->
                CameraCaptureStrategy.IN_APP_CAMERA2_FIRST
            family != OemCameraFamily.GENERIC ->
                CameraCaptureStrategy.OEM_SYSTEM_CAMERA_FIRST
            else ->
                CameraCaptureStrategy.IN_APP_CAMERA2_FIRST
        }

        val reason = when (strategy) {
            CameraCaptureStrategy.OEM_SYSTEM_CAMERA_FIRST ->
                "Prioritizing verified ${family.id} OEM system camera ISP/HDR pipeline with automatic Camera2 fallback"
            CameraCaptureStrategy.IN_APP_CAMERA2_FIRST ->
                "Using hardware-tuned Camera2 pipeline with verified sensor capabilities and system camera fallback"
        }

        return CameraDeviceProfile(
            manufacturer = mfr,
            brand = brd,
            model = mdl,
            sdkInt = sdkInt,
            oemFamily = family,
            strategy = strategy,
            maxCaptureEdgePx = HIGH_QUALITY_MAX_EDGE_PX,
            jpegQuality = HIGH_QUALITY_JPEG_QUALITY,
            reason = reason,
        )
    }

    /**
     * Builds a safe, hardware-verified Camera2 CaptureRequest tuning plan from the active lens's
     * advertised characteristics. Never enables an unsupported mode.
     */
    fun buildCamera2TuningPlan(caps: Camera2HardwareCapabilities): Camera2TuningPlan {
        val supportsSceneControl =
            caps.availableControlModes.contains(CameraMetadata.CONTROL_MODE_USE_SCENE_MODE)
        val useHdr = supportsSceneControl &&
            caps.availableSceneModes.contains(CameraMetadata.CONTROL_SCENE_MODE_HDR)

        val noiseReduction = when {
            caps.availableNoiseReductionModes.contains(CameraMetadata.NOISE_REDUCTION_MODE_HIGH_QUALITY) ->
                CameraMetadata.NOISE_REDUCTION_MODE_HIGH_QUALITY
            caps.availableNoiseReductionModes.contains(CameraMetadata.NOISE_REDUCTION_MODE_FAST) ->
                CameraMetadata.NOISE_REDUCTION_MODE_FAST
            else -> null
        }

        val edge = when {
            caps.availableEdgeModes.contains(CameraMetadata.EDGE_MODE_HIGH_QUALITY) ->
                CameraMetadata.EDGE_MODE_HIGH_QUALITY
            caps.availableEdgeModes.contains(CameraMetadata.EDGE_MODE_FAST) ->
                CameraMetadata.EDGE_MODE_FAST
            else -> null
        }

        val ois = if (caps.availableOpticalStabilization.contains(CameraMetadata.LENS_OPTICAL_STABILIZATION_MODE_ON)) {
            CameraMetadata.LENS_OPTICAL_STABILIZATION_MODE_ON
        } else {
            null
        }

        val eis = if (ois == null &&
            caps.availableVideoStabilization.contains(CameraMetadata.CONTROL_VIDEO_STABILIZATION_MODE_ON)
        ) {
            CameraMetadata.CONTROL_VIDEO_STABILIZATION_MODE_ON
        } else {
            null
        }

        val aberration = if (caps.availableAberrationModes.contains(
                CameraMetadata.COLOR_CORRECTION_ABERRATION_MODE_HIGH_QUALITY,
            )
        ) {
            CameraMetadata.COLOR_CORRECTION_ABERRATION_MODE_HIGH_QUALITY
        } else {
            null
        }

        val af = when {
            caps.availableAfModes.contains(CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_PICTURE) ->
                CameraMetadata.CONTROL_AF_MODE_CONTINUOUS_PICTURE
            caps.availableAfModes.contains(CameraMetadata.CONTROL_AF_MODE_AUTO) ->
                CameraMetadata.CONTROL_AF_MODE_AUTO
            else -> CameraMetadata.CONTROL_AF_MODE_OFF
        }

        val awb = if (caps.availableAwbModes.contains(CameraMetadata.CONTROL_AWB_MODE_AUTO)) {
            CameraMetadata.CONTROL_AWB_MODE_AUTO
        } else {
            CameraMetadata.CONTROL_AWB_MODE_OFF
        }

        return Camera2TuningPlan(
            useHdrSceneMode = useHdr,
            noiseReductionMode = noiseReduction,
            edgeMode = edge,
            opticalStabilizationMode = ois,
            videoStabilizationMode = eis,
            aberrationMode = aberration,
            afMode = af,
            awbMode = awb,
            jpegQuality = HIGH_QUALITY_JPEG_QUALITY.toByte(),
            maxCaptureEdgePx = HIGH_QUALITY_MAX_EDGE_PX,
        )
    }

    fun extractCapabilities(chars: CameraCharacteristics): Camera2HardwareCapabilities {
        return Camera2HardwareCapabilities(
            availableControlModes = chars.get(CameraCharacteristics.CONTROL_AVAILABLE_MODES) ?: intArrayOf(),
            availableSceneModes = chars.get(CameraCharacteristics.CONTROL_AVAILABLE_SCENE_MODES) ?: intArrayOf(),
            availableNoiseReductionModes = chars.get(CameraCharacteristics.NOISE_REDUCTION_AVAILABLE_NOISE_REDUCTION_MODES) ?: intArrayOf(),
            availableEdgeModes = chars.get(CameraCharacteristics.EDGE_AVAILABLE_EDGE_MODES) ?: intArrayOf(),
            availableOpticalStabilization = chars.get(CameraCharacteristics.LENS_INFO_AVAILABLE_OPTICAL_STABILIZATION) ?: intArrayOf(),
            availableVideoStabilization = chars.get(CameraCharacteristics.CONTROL_AVAILABLE_VIDEO_STABILIZATION_MODES) ?: intArrayOf(),
            availableAberrationModes = chars.get(CameraCharacteristics.COLOR_CORRECTION_AVAILABLE_ABERRATION_MODES) ?: intArrayOf(),
            availableAfModes = chars.get(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES) ?: intArrayOf(),
            availableAwbModes = chars.get(CameraCharacteristics.CONTROL_AWB_AVAILABLE_MODES) ?: intArrayOf(),
        )
    }
}
