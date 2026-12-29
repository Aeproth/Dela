package com.dela.app

import android.app.WallpaperManager
import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Rect
import android.os.Build
import android.util.DisplayMetrics
import android.view.WindowManager
import java.io.BufferedInputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.UUID
import kotlin.math.max
import kotlin.math.min

/**
 * Native Android WallpaperManager integration.
 *
 * Uses Android's install-time `android.permission.SET_WALLPAPER` permission so trusted
 * remote updates apply automatically with ZERO recurring OS approval prompts once
 * the user grants one-time in-app trust to a collaborator.
 *
 * Supports:
 * - Home screen only (`FLAG_SYSTEM`)
 * - Lock screen only (`FLAG_LOCK`, Android 7.0+ / API 24+)
 * - Both Home + Lock screen (`FLAG_SYSTEM | FLAG_LOCK`)
 */
object DelaWallpaperApplier {

    data class WallpaperApplyOutcome(
        val applied: Boolean,
        val method: String,
        val width: Int,
        val height: Int,
        val homeApplied: Boolean = true,
        val lockApplied: Boolean = true,
        val lockError: String? = null,
        val homeWallpaperId: Int? = null,
        val lockWallpaperId: Int? = null,
    )

    internal fun evaluateApplyResult(
        wantsHome: Boolean,
        wantsLock: Boolean,
        homeResultId: Int,
        homeError: String?,
        lockResultId: Int,
        lockError: String?,
        width: Int,
        height: Int,
    ): WallpaperApplyOutcome {
        val homeOk = wantsHome && homeError == null && homeResultId != 0
        val lockOk = wantsLock && lockError == null && lockResultId != 0
        val validHomeId = if (homeOk && homeResultId > 0) homeResultId else null
        val validLockId = if (lockOk && lockResultId > 0) lockResultId else null

        if (wantsHome && !wantsLock) {
            if (!homeOk) {
                val reason = homeError ?: "WallpaperManager.setBitmap(FLAG_SYSTEM) returned 0"
                throw IllegalStateException("Android OEM/OS rejected Home Screen wallpaper update: $reason")
            }
            return WallpaperApplyOutcome(
                applied = true,
                method = "Android WallpaperManager (Home Screen)",
                width = width,
                height = height,
                homeApplied = true,
                lockApplied = false,
                homeWallpaperId = validHomeId,
                lockWallpaperId = null,
            )
        }

        if (wantsLock && !wantsHome) {
            if (!lockOk) {
                val reason = lockError ?: "WallpaperManager.setBitmap(FLAG_LOCK) returned 0"
                throw IllegalStateException("Android OEM/OS rejected Lock Screen wallpaper update: $reason")
            }
            return WallpaperApplyOutcome(
                applied = true,
                method = "Android WallpaperManager (Lock Screen)",
                width = width,
                height = height,
                homeApplied = false,
                lockApplied = true,
                homeWallpaperId = null,
                lockWallpaperId = validLockId,
            )
        }

        // wantsHome && wantsLock ("both")
        if (!homeOk && !lockOk) {
            val reason = homeError
                ?: lockError
                ?: "WallpaperManager.setBitmap returned 0 for both Home and Lock screens"
            throw IllegalStateException("Android OEM/OS rejected Home and Lock Screen wallpaper update: $reason")
        }
        if (!homeOk) {
            val reason = homeError ?: "WallpaperManager.setBitmap(FLAG_SYSTEM) returned 0"
            throw IllegalStateException("Android OEM/OS rejected Home Screen wallpaper update: $reason")
        }
        if (!lockOk) {
            val detail = lockError ?: "WallpaperManager.setBitmap(FLAG_LOCK) returned 0"
            return WallpaperApplyOutcome(
                applied = true,
                method = "Android WallpaperManager (Home Screen applied; Lock Screen not changed by OS/OEM)",
                width = width,
                height = height,
                homeApplied = true,
                lockApplied = false,
                lockError = detail,
                homeWallpaperId = validHomeId,
                lockWallpaperId = null,
            )
        }
        return WallpaperApplyOutcome(
            applied = true,
            method = "Android WallpaperManager (Home + Lock)",
            width = width,
            height = height,
            homeApplied = true,
            lockApplied = true,
            homeWallpaperId = validHomeId,
            lockWallpaperId = validLockId,
        )
    }

    /**
     * Reads Android's per-screen WallpaperManager IDs (`FLAG_SYSTEM` and `FLAG_LOCK`) on API 24+.
     * Used after apply and before 24-hour revert so manual user wallpaper changes are detected and respected.
     */
    fun readCurrentWallpaperIds(context: Context): Pair<Int?, Int?> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) return null to null
        val wm = WallpaperManager.getInstance(context.applicationContext)
        val homeId = runCatching { wm.getWallpaperId(WallpaperManager.FLAG_SYSTEM) }.getOrNull()?.takeIf { it > 0 }
        val lockId = runCatching { wm.getWallpaperId(WallpaperManager.FLAG_LOCK) }.getOrNull()?.takeIf { it > 0 }
        return homeId to lockId
    }

    fun targetFlags(target: String): Int = when (target.lowercase()) {
        "home" -> WallpaperManager.FLAG_SYSTEM
        "lock" -> WallpaperManager.FLAG_LOCK
        "both", "desktop" -> WallpaperManager.FLAG_SYSTEM or WallpaperManager.FLAG_LOCK
        else -> WallpaperManager.FLAG_SYSTEM or WallpaperManager.FLAG_LOCK
    }

    /**
     * DEL 8: Resolves exact full physical portrait display dimensions (including system bars)
     * so wallpapers fit 1:1 on screen without triggering Android's 2x scrolling/zoom overhang.
     */
    fun resolveScreenRenderDimensions(context: Context): Pair<Int, Int> {
        val windowManager = context.getSystemService(Context.WINDOW_SERVICE) as? WindowManager
        val pair = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && windowManager != null) {
            val bounds = windowManager.maximumWindowMetrics.bounds
            bounds.width() to bounds.height()
        } else if (windowManager != null) {
            val realMetrics = DisplayMetrics()
            @Suppress("DEPRECATION")
            windowManager.defaultDisplay?.getRealMetrics(realMetrics)
            if (realMetrics.widthPixels > 0 && realMetrics.heightPixels > 0) {
                realMetrics.widthPixels to realMetrics.heightPixels
            } else {
                val m = context.resources.displayMetrics
                m.widthPixels to m.heightPixels
            }
        } else {
            val m = context.resources.displayMetrics
            m.widthPixels to m.heightPixels
        }

        val rawW = max(720, min(pair.first, pair.second))
        val rawH = max(1280, max(pair.first, pair.second))
        // Cap cleanly at 1440x3200 to prevent excessive memory usage on ultra-high-DPI displays
        val scale = min(1f, min(1440f / rawW.toFloat(), 3200f / rawH.toFloat()))
        val outW = max(720, (rawW * scale).toInt())
        val outH = max(1280, (rawH * scale).toInt())
        return outW to outH
    }

    /**
     * DEL 8: Center-crops & scales any bitmap to exact single-screen portrait dimensions so
     * launchers render a static, non-scrolling wallpaper centered cleanly on the screen.
     */
    private fun prepareStaticWallpaperBitmap(
        source: Bitmap,
        targetW: Int,
        targetH: Int,
    ): Pair<Bitmap, Boolean> {
        if (source.width == targetW && source.height == targetH) {
            return source to false
        }
        val crop = DelaPolicy.computeStaticWallpaperCenterCrop(
            srcWidth = source.width,
            srcHeight = source.height,
            targetWidth = targetW,
            targetHeight = targetH,
        )
        val out = Bitmap.createBitmap(targetW, targetH, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(out)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
        val srcRect = Rect(crop.left, crop.top, crop.left + crop.width, crop.top + crop.height)
        val dstRect = Rect(0, 0, targetW, targetH)
        canvas.drawBitmap(source, srcRect, dstRect, paint)
        return out to true
    }

    private fun hintStaticWallpaperDimensions(wm: WallpaperManager, width: Int, height: Int) {
        // Explicitly request 1x single-screen wallpaper dimensions (not 2x horizontal parallax).
        // Requires SET_WALLPAPER_HINTS install-time permission; wrapped defensively for strict OEMs.
        runCatching {
            wm.suggestDesiredDimensions(width, height)
        }
    }

    fun applyBitmap(
        context: Context,
        bitmap: Bitmap,
        target: String = "both",
    ): WallpaperApplyOutcome {
        val wm = WallpaperManager.getInstance(context.applicationContext)
        if (!wm.isWallpaperSupported) {
            throw IllegalStateException("This Android device does not support wallpapers")
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && !wm.isSetWallpaperAllowed) {
            throw IllegalStateException("Wallpaper changes are restricted by device or work profile policy")
        }

        val (screenW, screenH) = resolveScreenRenderDimensions(context)
        val (staticBmp, ownsStaticBmp) = prepareStaticWallpaperBitmap(bitmap, screenW, screenH)
        val cropHint = Rect(0, 0, staticBmp.width, staticBmp.height)
        hintStaticWallpaperDimensions(wm, staticBmp.width, staticBmp.height)

        val flags = targetFlags(target)

        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                val wantsHome = (flags and WallpaperManager.FLAG_SYSTEM) != 0
                val wantsLock = (flags and WallpaperManager.FLAG_LOCK) != 0

                var homeResultId = 0
                var homeError: String? = null
                var lockResultId = 0
                var lockError: String? = null

                if (wantsHome) {
                    try {
                        homeResultId = wm.setBitmap(staticBmp, cropHint, true, WallpaperManager.FLAG_SYSTEM)
                    } catch (err: Exception) {
                        homeError = err.message ?: err.javaClass.simpleName
                    }
                }
                if (DelaPolicy.shouldAttemptLockApply(wantsHome, wantsLock, homeResultId, homeError)) {
                    try {
                        lockResultId = wm.setBitmap(staticBmp, cropHint, true, WallpaperManager.FLAG_LOCK)
                    } catch (err: Exception) {
                        lockError = err.message ?: err.javaClass.simpleName
                    }
                }

                val evaluated = evaluateApplyResult(
                    wantsHome = wantsHome,
                    wantsLock = wantsLock,
                    homeResultId = homeResultId,
                    homeError = homeError,
                    lockResultId = lockResultId,
                    lockError = lockError,
                    width = staticBmp.width,
                    height = staticBmp.height,
                )
                val observedHomeId = if (evaluated.homeApplied) {
                    runCatching { wm.getWallpaperId(WallpaperManager.FLAG_SYSTEM) }.getOrNull()?.takeIf { it > 0 }
                        ?: evaluated.homeWallpaperId
                } else {
                    null
                }
                val observedLockId = if (evaluated.lockApplied) {
                    runCatching { wm.getWallpaperId(WallpaperManager.FLAG_LOCK) }.getOrNull()?.takeIf { it > 0 }
                        ?: evaluated.lockWallpaperId
                } else {
                    null
                }
                evaluated.copy(
                    homeWallpaperId = observedHomeId,
                    lockWallpaperId = observedLockId,
                )
            } else {
                wm.setBitmap(staticBmp)
                WallpaperApplyOutcome(
                    applied = true,
                    method = "Android WallpaperManager (Legacy Home Screen)",
                    width = staticBmp.width,
                    height = staticBmp.height,
                    homeApplied = true,
                    lockApplied = false,
                )
            }
        } finally {
            if (ownsStaticBmp && !staticBmp.isRecycled) {
                staticBmp.recycle()
            }
        }
    }

    private fun probeImageFileHeaderAndBounds(file: File): Triple<String?, Int, Int> {
        val header = ByteArray(16)
        val headerRead = runCatching {
            FileInputStream(file).use { it.read(header) }
        }.getOrDefault(0)
        val format = DelaPolicy.detectImageFormat(header, headerRead)
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.absolutePath, bounds)
        return Triple(format, bounds.outWidth, bounds.outHeight)
    }

    private fun decodeDownsampledBitmap(file: File, maxDimPx: Int): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.absolutePath, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = DelaPolicy.computeStrictDecodeInSampleSize(bounds.outWidth, bounds.outHeight, maxDimPx)
        repeat(3) {
            val opts = BitmapFactory.Options().apply {
                inSampleSize = sample
                inPreferredConfig = Bitmap.Config.ARGB_8888
            }
            try {
                return BitmapFactory.decodeFile(file.absolutePath, opts)
            } catch (_: OutOfMemoryError) {
                sample *= 2
            }
        }
        return null
    }

    /**
     * Applies an image file to a single Android wallpaper flag (`FLAG_SYSTEM` or `FLAG_LOCK`)
     * memory-safely:
     * - For JPEG/PNG files on API 24+: streams directly via `WallpaperManager.setStream()` with
     *   a computed center-crop `visibleCropHint` — zero full 4K bitmap decoded into RAM.
     * - For WebP files (where `setStream()` is not reliably supported) or if an OEM rejects
     *   `setStream()`, falls back to an `inSampleSize`-downsampled `setBitmap()` capped to
     *   the device's display resolution and recycled immediately.
     */
    private fun applyFileToFlagMemorySafe(
        wm: WallpaperManager,
        file: File,
        flag: Int,
        screenW: Int,
        screenH: Int,
    ): Pair<Int, String?> {
        val (format, srcW, srcH) = probeImageFileHeaderAndBounds(file)
        val strategy = DelaPolicy.chooseWallpaperApplyStrategy(format, srcW, srcH)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && strategy == WallpaperApplyStrategy.USE_STREAM) {
            val crop = DelaPolicy.computeStaticWallpaperCenterCrop(srcW, srcH, screenW, screenH)
            val cropHint = Rect(crop.left, crop.top, crop.left + crop.width, crop.top + crop.height)
            val streamRes = runCatching {
                BufferedInputStream(FileInputStream(file), 16 * 1024).use { stream ->
                    wm.setStream(stream, cropHint, true, flag)
                }
            }
            val resultId = streamRes.getOrNull() ?: 0
            if (resultId != 0) {
                return resultId to null
            }
            // Fall through once to downsampled setBitmap if OEM returned 0 or threw on setStream
        }

        val bmp = decodeDownsampledBitmap(file, max(screenW, screenH))
            ?: return 0 to "Failed to decode wallpaper image"
        val (staticBmp, ownsStatic) = prepareStaticWallpaperBitmap(bmp, screenW, screenH)
        return try {
            val cropHint = Rect(0, 0, staticBmp.width, staticBmp.height)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                val id = wm.setBitmap(staticBmp, cropHint, true, flag)
                if (id != 0) id to null else 0 to "WallpaperManager returned 0 for flag=$flag"
            } else {
                wm.setBitmap(staticBmp)
                1 to null
            }
        } catch (err: Exception) {
            0 to (err.message ?: err.javaClass.simpleName)
        } finally {
            if (ownsStatic && !staticBmp.isRecycled) staticBmp.recycle()
            if (!bmp.isRecycled) bmp.recycle()
        }
    }

    fun applyImageFile(
        context: Context,
        imagePath: String,
        target: String = "both",
    ): WallpaperApplyOutcome {
        val file = File(imagePath)
        if (!file.exists() || file.length() < 8) {
            throw IllegalArgumentException("Wallpaper image file does not exist")
        }
        val wm = WallpaperManager.getInstance(context.applicationContext)
        if (!wm.isWallpaperSupported) {
            throw IllegalStateException("This Android device does not support wallpapers")
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && !wm.isSetWallpaperAllowed) {
            throw IllegalStateException("Wallpaper changes are restricted by device or work profile policy")
        }

        val (screenW, screenH) = resolveScreenRenderDimensions(context)
        hintStaticWallpaperDimensions(wm, screenW, screenH)
        val flags = targetFlags(target)

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
            val (id, err) = applyFileToFlagMemorySafe(wm, file, WallpaperManager.FLAG_SYSTEM, screenW, screenH)
            if (id == 0) {
                throw IllegalStateException("Android rejected wallpaper update: ${err ?: "unknown error"}")
            }
            return WallpaperApplyOutcome(
                applied = true,
                method = "Android WallpaperManager (Legacy Home Screen)",
                width = screenW,
                height = screenH,
                homeApplied = true,
                lockApplied = false,
            )
        }

        val wantsHome = (flags and WallpaperManager.FLAG_SYSTEM) != 0
        val wantsLock = (flags and WallpaperManager.FLAG_LOCK) != 0
        var homeResultId = 0
        var homeError: String? = null
        var lockResultId = 0
        var lockError: String? = null

        if (wantsHome) {
            val (id, err) = applyFileToFlagMemorySafe(wm, file, WallpaperManager.FLAG_SYSTEM, screenW, screenH)
            homeResultId = id
            homeError = err
        }
        if (DelaPolicy.shouldAttemptLockApply(wantsHome, wantsLock, homeResultId, homeError)) {
            val (id, err) = applyFileToFlagMemorySafe(wm, file, WallpaperManager.FLAG_LOCK, screenW, screenH)
            lockResultId = id
            lockError = err
        }

        val evaluated = evaluateApplyResult(
            wantsHome = wantsHome,
            wantsLock = wantsLock,
            homeResultId = homeResultId,
            homeError = homeError,
            lockResultId = lockResultId,
            lockError = lockError,
            width = screenW,
            height = screenH,
        )
        val observedHomeId = if (evaluated.homeApplied) {
            runCatching { wm.getWallpaperId(WallpaperManager.FLAG_SYSTEM) }.getOrNull()?.takeIf { it > 0 }
                ?: evaluated.homeWallpaperId
        } else {
            null
        }
        val observedLockId = if (evaluated.lockApplied) {
            runCatching { wm.getWallpaperId(WallpaperManager.FLAG_LOCK) }.getOrNull()?.takeIf { it > 0 }
                ?: evaluated.lockWallpaperId
        } else {
            null
        }
        return evaluated.copy(
            homeWallpaperId = observedHomeId,
            lockWallpaperId = observedLockId,
        )
    }

    fun renderAndApplySurface(
        context: Context,
        doc: SurfaceRenderDocument,
        store: DelaTrustStore,
        target: String = "both",
        snapshotOutFile: File? = null,
    ): WallpaperApplyOutcome {
        // Memory-safe streaming fast path: pure photo Delas with no overlays, filters, or crops
        // stream cached JPEG/PNG directly into WallpaperManager.setStream() when the photo aspect
        // ratio matches the device screen within 15% (R-06: prevents center-crop clipping of landscape
        // photos that Studio/DelaCanvasRenderer frame with contain-fit letterboxing).
        val (w, h) = resolveScreenRenderDimensions(context)
        if (DelaPolicy.isPureDirectPhotoSurface(doc)) {
            val bgAssetId = doc.background.assetId
            if (!bgAssetId.isNullOrBlank()) {
                val cachedFile = store.assetFile(bgAssetId)
                if (store.hasValidOriginalFile(cachedFile.absolutePath)) {
                    val imgBounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                    BitmapFactory.decodeFile(cachedFile.absolutePath, imgBounds)
                    val imgAspect = if (imgBounds.outWidth > 0 && imgBounds.outHeight > 0) {
                        imgBounds.outWidth.toFloat() / imgBounds.outHeight.toFloat()
                    } else {
                        0f
                    }
                    val screenAspect = w.toFloat() / max(1, h).toFloat()
                    val aspectClose = imgAspect > 0f &&
                        kotlin.math.abs(imgAspect - screenAspect) / max(imgAspect, screenAspect) <= 0.15f
                    if (aspectClose) {
                        val outcome = applyImageFile(context, cachedFile.absolutePath, target)
                        if (outcome.applied && snapshotOutFile != null) {
                            store.copyFileAtomically(cachedFile, snapshotOutFile)
                        }
                        return outcome
                    }
                }
            }
        }

        val assets = store.loadAssetsMap(doc.referencedAssetIds, maxDimensionPx = max(w, h))
        val rendered = DelaCanvasRenderer.renderDocument(doc, w, h, assets)
        return try {
            val outcome = applyBitmap(context, rendered, target)
            if (outcome.applied && snapshotOutFile != null) {
                val parent = snapshotOutFile.parentFile
                parent?.mkdirs()
                val tmp = File(parent, "${snapshotOutFile.name}.${UUID.randomUUID()}.tmp")
                var renamed = false
                try {
                    FileOutputStream(tmp).use { out ->
                        rendered.compress(Bitmap.CompressFormat.PNG, 95, out)
                        out.flush()
                        runCatching { out.fd.sync() }
                    }
                    renamed = if (snapshotOutFile.exists()) {
                        tmp.renameTo(snapshotOutFile) || (snapshotOutFile.delete() && tmp.renameTo(snapshotOutFile))
                    } else {
                        tmp.renameTo(snapshotOutFile)
                    }
                } catch (_: Exception) {
                    // Best-effort snapshot write
                } finally {
                    if (!renamed && tmp.exists()) {
                        runCatching { tmp.delete() }
                    }
                }
            }
            outcome
        } finally {
            rendered.recycle()
            assets.values.forEach { bmp ->
                if (!bmp.isRecycled) bmp.recycle()
            }
        }
    }

    /**
     * Rules 1 & 10 + Stage 3 (Android 13+ guard):
     * Best-effort capture of the device's current Home (`FLAG_SYSTEM`) and Lock (`FLAG_LOCK`)
     * wallpapers separately BEFORE applying the first temporary wallpaper, strictly gated to
     * Android 7–12 (API 24..32).
     * On Android 13 (API 33), `getWallpaperFile()` may silently return the OS default wallpaper;
     * on Android 14+ (API 34+, including OxygenOS 14), OS security restrictions always throw
     * `SecurityException` for standard apps without `MANAGE_EXTERNAL_STORAGE` (which we never
     * request). Returning `null to null` on API 33+ guarantees we never save the OS default
     * wallpaper as the user's original.
     */
    fun captureSystemWallpaperBestEffort(
        context: Context,
        store: DelaTrustStore,
    ): Pair<String?, String?> {
        if (!DelaPolicy.canReadOsWallpaperSafely(Build.VERSION.SDK_INT)) return null to null
        val wm = WallpaperManager.getInstance(context.applicationContext)
        val ts = System.currentTimeMillis()

        fun readFlag(flag: Int, fileName: String): String? = try {
            val pfd = wm.getWallpaperFile(flag)
            if (pfd == null) {
                null
            } else {
                pfd.use { fd ->
                    FileInputStream(fd.fileDescriptor).use { input ->
                        store.saveNamedOriginalFromStream(fileName, input)?.absolutePath
                    }
                }
            }
        } catch (_: SecurityException) {
            null
        } catch (_: Exception) {
            null
        }

        val homePath = readFlag(WallpaperManager.FLAG_SYSTEM, "os_original_home_$ts.bin")
        val lockPath = readFlag(WallpaperManager.FLAG_LOCK, "os_original_lock_$ts.bin")
        return homePath to lockPath
    }

    /**
     * Rules 8 & 10: Restores Home Screen and Lock Screen original wallpapers SEPARATELY
     * using each screen's own backup file via memory-safe streaming (`setStream` for JPEG/PNG,
     * downsampled `setBitmap` fallback for WebP), reporting Home and Lock outcomes individually.
     */
    fun restoreSeparateHomeAndLock(
        context: Context,
        homePath: String?,
        lockPath: String?,
        restoreHome: Boolean,
        restoreLock: Boolean,
    ): SeparateRevertOutcome {
        val wm = WallpaperManager.getInstance(context.applicationContext)
        if (!wm.isWallpaperSupported) {
            return SeparateRevertOutcome(
                overallReverted = false,
                homeRestored = false,
                lockRestored = false,
                errorMessage = "This Android device does not support wallpapers",
            )
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && !wm.isSetWallpaperAllowed) {
            return SeparateRevertOutcome(
                overallReverted = false,
                homeRestored = false,
                lockRestored = false,
                errorMessage = "Wallpaper changes are restricted by device policy",
            )
        }

        val (screenW, screenH) = resolveScreenRenderDimensions(context)
        hintStaticWallpaperDimensions(wm, screenW, screenH)

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
            val path = homePath ?: lockPath
            if (path.isNullOrBlank() || !File(path).exists()) {
                return SeparateRevertOutcome(false, false, false, false, "Missing original wallpaper file")
            }
            val (id, err) = applyFileToFlagMemorySafe(wm, File(path), WallpaperManager.FLAG_SYSTEM, screenW, screenH)
            return if (id != 0) {
                SeparateRevertOutcome(true, homeRestored = true, lockRestored = false)
            } else {
                SeparateRevertOutcome(false, false, false, false, err ?: "Restore failed")
            }
        }

        var homeResultId = 0
        var homeError: String? = null
        var lockResultId = 0
        var lockError: String? = null

        if (restoreHome) {
            val hPath = homePath ?: lockPath
            val hFile = hPath?.let { File(it) }
            if (hFile == null || !hFile.exists()) {
                homeError = "Home Screen original wallpaper backup file not found"
            } else {
                val (id, err) = applyFileToFlagMemorySafe(wm, hFile, WallpaperManager.FLAG_SYSTEM, screenW, screenH)
                homeResultId = id
                homeError = err
            }
        }

        if (restoreLock) {
            val lPath = lockPath ?: homePath
            val lFile = lPath?.let { File(it) }
            if (lFile == null || !lFile.exists()) {
                lockError = "Lock Screen original wallpaper backup file not found"
            } else {
                val (id, err) = applyFileToFlagMemorySafe(wm, lFile, WallpaperManager.FLAG_LOCK, screenW, screenH)
                lockResultId = id
                lockError = err
            }
        }

        return DelaPolicy.evaluateSeparateHomeLockRevert(
            restoreHome = restoreHome,
            homeResultId = homeResultId,
            homeError = homeError,
            restoreLock = restoreLock,
            lockResultId = lockResultId,
            lockError = lockError,
        )
    }
}
