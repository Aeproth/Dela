package com.dela.app

import android.content.ContentValues
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.MediaScannerConnection
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import kotlin.math.max
import kotlin.math.min

/**
 * Pure-Kotlin JPEG EXIF Orientation (tag 0x0112) reader with zero external dependencies.
 * Keeps offline Gradle builds completely self-contained while ensuring Android selfies and
 * portrait photos open right-side up in Studio.
 */
object JpegExifParser {
    const val ORIENTATION_NORMAL = 1
    const val ORIENTATION_FLIP_HORIZONTAL = 2
    const val ORIENTATION_ROTATE_180 = 3
    const val ORIENTATION_FLIP_VERTICAL = 4
    const val ORIENTATION_TRANSPOSE = 5
    const val ORIENTATION_ROTATE_90 = 6
    const val ORIENTATION_TRANSVERSE = 7
    const val ORIENTATION_ROTATE_270 = 8

    fun readOrientation(bytes: ByteArray): Int {
        if (bytes.size < 12) return ORIENTATION_NORMAL
        if (bytes[0] != 0xFF.toByte() || bytes[1] != 0xD8.toByte()) return ORIENTATION_NORMAL

        var offset = 2
        while (offset + 4 <= bytes.size) {
            if (bytes[offset] != 0xFF.toByte()) return ORIENTATION_NORMAL
            while (offset < bytes.size && bytes[offset] == 0xFF.toByte()) offset++
            if (offset >= bytes.size) return ORIENTATION_NORMAL

            val marker = bytes[offset].toInt() and 0xFF
            offset++
            if (marker == 0xD9 || marker == 0xDA) break // EOI / SOS

            if (offset + 2 > bytes.size) break
            val segLen = ((bytes[offset].toInt() and 0xFF) shl 8) or (bytes[offset + 1].toInt() and 0xFF)
            if (segLen < 2 || offset + segLen > bytes.size) break

            if (marker == 0xE1 && segLen >= 16) {
                val app1Start = offset + 2
                if (bytes[app1Start] == 'E'.code.toByte() &&
                    bytes[app1Start + 1] == 'x'.code.toByte() &&
                    bytes[app1Start + 2] == 'i'.code.toByte() &&
                    bytes[app1Start + 3] == 'f'.code.toByte() &&
                    bytes[app1Start + 4] == 0.toByte() &&
                    bytes[app1Start + 5] == 0.toByte()
                ) {
                    return parseTiffOrientation(bytes, app1Start + 6, offset + segLen)
                }
            }
            offset += segLen
        }
        return ORIENTATION_NORMAL
    }

    private fun parseTiffOrientation(bytes: ByteArray, tiffStart: Int, limit: Int): Int {
        if (tiffStart + 8 > limit) return ORIENTATION_NORMAL
        val littleEndian = when {
            bytes[tiffStart] == 'I'.code.toByte() && bytes[tiffStart + 1] == 'I'.code.toByte() -> true
            bytes[tiffStart] == 'M'.code.toByte() && bytes[tiffStart + 1] == 'M'.code.toByte() -> false
            else -> return ORIENTATION_NORMAL
        }
        fun u16(pos: Int): Int = if (littleEndian) {
            (bytes[pos].toInt() and 0xFF) or ((bytes[pos + 1].toInt() and 0xFF) shl 8)
        } else {
            ((bytes[pos].toInt() and 0xFF) shl 8) or (bytes[pos + 1].toInt() and 0xFF)
        }
        fun u32(pos: Int): Int = if (littleEndian) {
            (bytes[pos].toInt() and 0xFF) or
                ((bytes[pos + 1].toInt() and 0xFF) shl 8) or
                ((bytes[pos + 2].toInt() and 0xFF) shl 16) or
                ((bytes[pos + 3].toInt() and 0xFF) shl 24)
        } else {
            ((bytes[pos].toInt() and 0xFF) shl 24) or
                ((bytes[pos + 1].toInt() and 0xFF) shl 16) or
                ((bytes[pos + 2].toInt() and 0xFF) shl 8) or
                (bytes[pos + 3].toInt() and 0xFF)
        }

        val ifdOffset = u32(tiffStart + 4)
        if (ifdOffset < 8 || tiffStart + ifdOffset + 2 > limit) return ORIENTATION_NORMAL
        val ifdPos = tiffStart + ifdOffset
        val entryCount = u16(ifdPos)
        var pos = ifdPos + 2
        for (i in 0 until entryCount) {
            if (pos + 12 > limit) break
            val tag = u16(pos)
            if (tag == 0x0112) {
                val value = u16(pos + 8)
                return if (value in 1..8) value else ORIENTATION_NORMAL
            }
            pos += 12
        }
        return ORIENTATION_NORMAL
    }
}

sealed class CameraCaptureResult {
    data class Captured(
        val base64: String,
        val mimeType: String,
        val width: Int,
        val height: Int,
    ) : CameraCaptureResult()

    object Cancelled : CameraCaptureResult()
    object PermissionDenied : CameraCaptureResult()
    object NoCamera : CameraCaptureResult()
    data class Failed(val message: String) : CameraCaptureResult()
}

object DelaCameraProcessor {
    private const val MAX_EDGE_PX = DelaCameraProfiler.HIGH_QUALITY_MAX_EDGE_PX
    private const val JPEG_QUALITY = DelaCameraProfiler.HIGH_QUALITY_JPEG_QUALITY

    /**
     * Computes Camera2 JPEG_ORIENTATION (0, 90, 180, 270) from sensor orientation,
     * display rotation degrees (0/90/180/270), and lens facing so both rear and front
     * photos open right-side up in Studio.
     */
    fun computeJpegOrientation(
        sensorOrientation: Int,
        deviceRotationDegrees: Int,
        isFrontFacing: Boolean,
    ): Int {
        val normSensor = ((sensorOrientation % 360) + 360) % 360
        val normDevice = ((deviceRotationDegrees % 360) + 360) % 360
        return if (isFrontFacing) {
            (normSensor + normDevice) % 360
        } else {
            (normSensor - normDevice + 360) % 360
        }
    }

    /**
     * Decodes a captured JPEG from private app cache, normalizes EXIF rotation/flip,
     * downscales cleanly to <= 1600px, encodes as JPEG, and ALWAYS deletes the temporary file.
     */
    fun processCapturedFile(tempFile: File): CameraCaptureResult {
        return try {
            if (!tempFile.exists() || tempFile.length() < 16) {
                return CameraCaptureResult.Cancelled
            }
            val rawBytes = tempFile.readBytes()
            val orientation = JpegExifParser.readOrientation(rawBytes)

            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
                return CameraCaptureResult.Failed("Captured image could not be decoded")
            }

            val sample = DelaPolicy.computeStrictDecodeInSampleSize(bounds.outWidth, bounds.outHeight, MAX_EDGE_PX)
            val decodeOpts = BitmapFactory.Options().apply {
                inSampleSize = sample
                inPreferredConfig = Bitmap.Config.ARGB_8888
            }
            val decoded = BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, decodeOpts)
                ?: return CameraCaptureResult.Failed("Failed to decode camera bitmap")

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

            val rotated = if (!matrix.isIdentity) {
                Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, matrix, true).also {
                    if (it !== decoded) decoded.recycle()
                }
            } else {
                decoded
            }

            val curMax = max(rotated.width, rotated.height)
            val finalBmp = if (curMax > MAX_EDGE_PX) {
                val scale = min(1f, MAX_EDGE_PX.toFloat() / curMax.toFloat())
                val tw = max(1, (rotated.width * scale).toInt())
                val th = max(1, (rotated.height * scale).toInt())
                Bitmap.createScaledBitmap(rotated, tw, th, true).also {
                    if (it !== rotated) rotated.recycle()
                }
            } else {
                rotated
            }

            val outW = finalBmp.width
            val outH = finalBmp.height
            val outStream = ByteArrayOutputStream()
            finalBmp.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, outStream)
            finalBmp.recycle()

            val encoded = Base64.encodeToString(outStream.toByteArray(), Base64.NO_WRAP)
            CameraCaptureResult.Captured(
                base64 = encoded,
                mimeType = "image/jpeg",
                width = outW,
                height = outH,
            )
        } catch (_: OutOfMemoryError) {
            CameraCaptureResult.Failed("Insufficient memory to process captured photo")
        } catch (err: Exception) {
            CameraCaptureResult.Failed(err.message ?: "Failed processing captured photo")
        } finally {
            runCatching { tempFile.delete() }
        }
    }
}

data class GallerySaveOutcome(
    val saved: Boolean,
    val uri: String,
    val fileName: String,
    val method: String,
)

/**
 * Saves an independent user-approved image copy into Android's Pictures/Dela gallery folder.
 * Uses Scoped Storage (`MediaStore.Images.Media`) on Android 10+ (zero broad storage permissions)
 * and is completely independent of the 24-hour temporary wallpaper revert lifecycle.
 */
object DelaGallerySaver {
    fun saveBase64Image(
        context: Context,
        base64Data: String,
        mimeType: String = "image/png",
        suggestedName: String? = null,
    ): GallerySaveOutcome {
        val cleanBase64 = base64Data.substringAfter("base64,", base64Data).trim()
        val bytes = Base64.decode(cleanBase64, Base64.DEFAULT)
        if (bytes.size < 16) {
            throw IllegalArgumentException("Image payload is empty")
        }

        val ext = when (mimeType.lowercase()) {
            "image/jpeg", "image/jpg" -> "jpg"
            "image/webp" -> "webp"
            else -> "png"
        }
        val safePrefix = (suggestedName ?: "dela-wallpaper")
            .filter { it.isLetterOrDigit() || it == '-' || it == '_' }
            .take(40)
            .ifEmpty { "dela-wallpaper" }
        val fileName = "${safePrefix}-${System.currentTimeMillis()}.$ext"

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val resolver = context.contentResolver
            val values = ContentValues().apply {
                put(MediaStore.Images.Media.DISPLAY_NAME, fileName)
                put(MediaStore.Images.Media.MIME_TYPE, mimeType)
                put(MediaStore.Images.Media.RELATIVE_PATH, "${Environment.DIRECTORY_PICTURES}/Dela")
                put(MediaStore.Images.Media.IS_PENDING, 1)
            }
            val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("Android MediaStore rejected gallery entry creation")
            try {
                resolver.openOutputStream(uri)?.use { out ->
                    out.write(bytes)
                    out.flush()
                } ?: throw IllegalStateException("Could not open MediaStore output stream")
                val doneValues = ContentValues().apply {
                    put(MediaStore.Images.Media.IS_PENDING, 0)
                }
                resolver.update(uri, doneValues, null, null)
                return GallerySaveOutcome(
                    saved = true,
                    uri = uri.toString(),
                    fileName = fileName,
                    method = "Android MediaStore (Pictures/Dela)",
                )
            } catch (err: Exception) {
                runCatching { resolver.delete(uri, null, null) }
                throw err
            }
        } else {
            @Suppress("DEPRECATION")
            val dir = File(
                Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_PICTURES),
                "Dela",
            ).apply { mkdirs() }
            val outFile = File(dir, fileName)
            FileOutputStream(outFile).use { it.write(bytes) }
            MediaScannerConnection.scanFile(context, arrayOf(outFile.absolutePath), arrayOf(mimeType), null)
            return GallerySaveOutcome(
                saved = true,
                uri = outFile.absolutePath,
                fileName = fileName,
                method = "Android Pictures/Dela",
            )
        }
    }

    /**
     * A-02: Returns upright JPEG bytes whenever a raw JPEG carries a non-normal EXIF orientation
     * tag (e.g. phone portrait photos stored landscape with Orientation=6), so direct local
     * `WallpaperManager.setStream()` never applies them sideways. Non-JPEG or already-upright
     * images are returned unchanged with zero recompression.
     */
    fun normalizeExifBytesIfNeeded(rawBytes: ByteArray): ByteArray {
        val orientation = JpegExifParser.readOrientation(rawBytes)
        if (orientation == JpegExifParser.ORIENTATION_NORMAL) return rawBytes
        return try {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return rawBytes
            var sample = 1
            val largest = max(bounds.outWidth, bounds.outHeight)
            while (largest / (sample * 2) >= 2400) {
                sample *= 2
            }
            val decoded = BitmapFactory.decodeByteArray(
                rawBytes,
                0,
                rawBytes.size,
                BitmapFactory.Options().apply { inSampleSize = sample },
            ) ?: return rawBytes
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
                decoded.recycle()
                return rawBytes
            }
            val upright = Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, matrix, true)
            if (upright !== decoded) decoded.recycle()
            val out = ByteArrayOutputStream()
            upright.compress(Bitmap.CompressFormat.JPEG, DelaCameraProfiler.HIGH_QUALITY_JPEG_QUALITY, out)
            upright.recycle()
            out.toByteArray()
        } catch (_: Exception) {
            rawBytes
        }
    }
}
