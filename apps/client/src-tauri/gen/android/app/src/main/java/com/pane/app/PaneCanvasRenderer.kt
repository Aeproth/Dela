package com.pane.app

import android.graphics.Bitmap
import android.graphics.BlurMaskFilter
import android.graphics.Canvas
import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Typeface
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sin

/**
 * Native Android Canvas renderer for Phase B's canonical `SurfaceRenderDocument` (spec v1).
 *
 * Renders directly to an `android.graphics.Bitmap` with ZERO WebView requirement —
 * powering both automatic background `WallpaperManager` updates and resizable
 * Sticky Board Home Screen Widgets while preserving exact position, size, rotation,
 * colors, typography, local sticky doodles, independent images, and z-order.
 */
object PaneCanvasRenderer {

    fun renderDocument(
        doc: SurfaceRenderDocument,
        targetWidth: Int,
        targetHeight: Int,
        assets: Map<String, Bitmap>,
        roundedCornerPx: Float = 0f,
    ): Bitmap {
        val width = max(64, targetWidth)
        val height = max(64, targetHeight)
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)

        canvas.save()
        if (roundedCornerPx > 0f) {
            val clipPath = Path().apply {
                addRoundRect(
                    RectF(0f, 0f, width.toFloat(), height.toFloat()),
                    roundedCornerPx,
                    roundedCornerPx,
                    Path.Direction.CW,
                )
            }
            canvas.clipPath(clipPath)
        }

        // 1. Canvas backdrop fill (black behind photos or blank canvas color)
        val bgAssetId = doc.background.assetId
        val bgBitmap = if (!bgAssetId.isNullOrBlank()) {
            assets[bgAssetId]?.takeIf { !it.isRecycled && it.width > 0 && it.height > 0 }
        } else {
            null
        }
        val fallbackFill = if (bgBitmap != null) 0xFF000000.toInt() else 0xFFFFFFFF.toInt()
        val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.FILL
            color = PanePolicy.parseColorArgb(doc.background.fillColor, fallbackFill)
        }
        canvas.drawRect(0f, 0f, width.toFloat(), height.toFloat(), bgPaint)

        // 2. Compute proportion-preserving rect when a background photo is present
        //    so the full photo + every drawing on top stay pixel-locked with zero stretching.
        var offsetX = 0f
        var offsetY = 0f
        var wF = width.toFloat()
        var hF = height.toFloat()

        if (bgBitmap != null) {
            val c = doc.background.crop
            val sw = max(1f, (c?.width ?: 1f) * bgBitmap.width.toFloat())
            val sh = max(1f, (c?.height ?: 1f) * bgBitmap.height.toFloat())
            val normRot = (((c?.rotation ?: 0f).roundToInt() % 360) + 360) % 360
            val swapped = normRot == 90 || normRot == 270
            val photoRatio = if (swapped) sh / sw else sw / sh
            val targetRatio = wF / hF
            if (abs(targetRatio - photoRatio) >= 0.005f) {
                if (targetRatio > photoRatio) {
                    val fittedW = hF * photoRatio
                    offsetX = (wF - fittedW) / 2f
                    wF = fittedW
                } else {
                    val fittedH = wF / photoRatio
                    offsetY = (hF - fittedH) / 2f
                    hF = fittedH
                }
            }
        }

        canvas.save()
        if (offsetX != 0f || offsetY != 0f) {
            canvas.translate(offsetX, offsetY)
        }

        if (bgBitmap != null) {
            drawBackgroundPhoto(
                canvas,
                wF,
                hF,
                bgBitmap,
                doc.background.crop,
                doc.background.filter,
            )
        }

        // 3. Render every independent object in exact z-order inside the fitted rect
        for (obj in doc.objects) {
            if (obj.deleted) continue
            when (obj) {
                is SurfaceObject.StrokeObj -> drawStroke(canvas, wF, hF, obj)
                is SurfaceObject.ShapeObj -> drawShape(canvas, wF, hF, obj)
                is SurfaceObject.TextObj -> drawTextObject(canvas, wF, hF, obj)
                is SurfaceObject.EmojiObj -> drawEmoji(canvas, wF, hF, obj)
                is SurfaceObject.StickerObj -> drawSticker(canvas, wF, hF, obj)
                is SurfaceObject.ImageObj -> drawImageObject(canvas, wF, hF, obj, assets)
                is SurfaceObject.StickyNoteObj -> drawStickyNoteObject(canvas, wF, hF, obj, assets)
            }
        }

        canvas.restore()
        canvas.restore()
        return bitmap
    }

    /**
     * Renders a Sticky Board Home Screen Widget bitmap sized cleanly to the widget's live
     * pixel dimensions. Preserves the board's canonical aspect ratio centered cleanly inside
     * the widget card so independent Post-it notes, photos, and doodles never distort on resize.
     */
    fun renderStickyBoardWidget(
        doc: SurfaceRenderDocument,
        widgetPxWidth: Int,
        widgetPxHeight: Int,
        assets: Map<String, Bitmap>,
    ): Bitmap {
        val w = max(180, widgetPxWidth)
        val h = max(180, widgetPxHeight)
        val cornerPx = min(w, h) * 0.06f
        return renderDocument(
            doc = doc,
            targetWidth = w,
            targetHeight = h,
            assets = assets,
            roundedCornerPx = cornerPx,
        )
    }

    private fun buildColorMatrixFilter(filter: ImageFilterSettings?): ColorMatrixColorFilter? {
        if (filter == null || filter.isIdentity()) return null
        val matrix = ColorMatrix()

        var sat = filter.saturation
        var contrast = filter.contrast
        var brightness = filter.brightness
        var warmth = filter.warmth

        when (filter.preset) {
            "bw" -> {
                sat = 0f
                contrast *= 1.06f
            }
            "sepia" -> {
                val sepia = ColorMatrix(
                    floatArrayOf(
                        0.393f, 0.769f, 0.189f, 0f, 0f,
                        0.349f, 0.686f, 0.168f, 0f, 0f,
                        0.272f, 0.534f, 0.131f, 0f, 0f,
                        0f, 0f, 0f, 1f, 0f,
                    ),
                )
                matrix.postConcat(sepia)
                contrast *= 1.04f
            }
            "warm" -> {
                sat *= 1.15f
                brightness *= 1.02f
                warmth += 0.35f
            }
            "cool" -> {
                sat *= 0.92f
                contrast *= 1.04f
                warmth -= 0.40f
            }
        }

        if (abs(sat - 1f) >= 0.005f) {
            val satM = ColorMatrix()
            satM.setSaturation(sat.coerceIn(0f, 2f))
            matrix.postConcat(satM)
        }

        if (abs(brightness - 1f) >= 0.005f) {
            val b = brightness.coerceIn(0.5f, 1.5f)
            matrix.postConcat(
                ColorMatrix(
                    floatArrayOf(
                        b, 0f, 0f, 0f, 0f,
                        0f, b, 0f, 0f, 0f,
                        0f, 0f, b, 0f, 0f,
                        0f, 0f, 0f, 1f, 0f,
                    ),
                ),
            )
        }

        if (abs(contrast - 1f) >= 0.005f) {
            val c = contrast.coerceIn(0.5f, 1.5f)
            val t = (-0.5f * c + 0.5f) * 255f
            matrix.postConcat(
                ColorMatrix(
                    floatArrayOf(
                        c, 0f, 0f, 0f, t,
                        0f, c, 0f, 0f, t,
                        0f, 0f, c, 0f, t,
                        0f, 0f, 0f, 1f, 0f,
                    ),
                ),
            )
        }

        val clampedWarmth = warmth.coerceIn(-1f, 1f)
        if (abs(clampedWarmth) >= 0.02f) {
            val rShift = clampedWarmth * 24f
            val gShift = clampedWarmth * 6f
            val bShift = -clampedWarmth * 24f
            matrix.postConcat(
                ColorMatrix(
                    floatArrayOf(
                        1f, 0f, 0f, 0f, rShift,
                        0f, 1f, 0f, 0f, gShift,
                        0f, 0f, 1f, 0f, bShift,
                        0f, 0f, 0f, 1f, 0f,
                    ),
                ),
            )
        }

        return ColorMatrixColorFilter(matrix)
    }

    /**
     * Applies true convex optical Fisheye lens distortion (radially isotropic r^(2.4 * s) with
     * precomputed 1024-bucket LUT and bilinear ARGB interpolation, mirroring `packages/shared/src/fisheye.ts`).
     * Caps working bitmap to <= 1280px longest edge to keep memory footprint low on mobile devices.
     */
    internal fun applyFisheyeBitmap(source: Bitmap, strength: Float): Bitmap {
        val s = strength.coerceIn(0f, 1f)
        if (s <= 0.005f || source.width <= 1 || source.height <= 1) return source

        val maxDim = 1280
        val longest = max(source.width, source.height)
        val working: Bitmap
        val createdScaled: Boolean
        if (longest > maxDim) {
            val ratio = maxDim.toFloat() / longest.toFloat()
            val sw = max(2, (source.width * ratio).roundToInt())
            val sh = max(2, (source.height * ratio).roundToInt())
            working = Bitmap.createScaledBitmap(source, sw, sh, true)
            createdScaled = true
        } else {
            working = source
            createdScaled = false
        }

        val w = working.width
        val h = working.height
        val srcPixels = IntArray(w * h)
        working.getPixels(srcPixels, 0, w, 0, 0, w, h)
        if (createdScaled) {
            working.recycle()
        }

        val dstPixels = IntArray(w * h)
        val cx = (w - 1) * 0.5
        val cy = (h - 1) * 0.5
        val maxR = max(1.0, kotlin.math.hypot(cx, cy))
        val invMaxR = 1.0 / maxR
        val power = PanePolicy.FISHEYE_POWER_FACTOR * s.toDouble()

        val lutSize = 1024
        val scaleLut = FloatArray(lutSize + 1)
        val vigLut = FloatArray(lutSize + 1)
        for (i in 0..lutSize) {
            val r = i.toDouble() / lutSize.toDouble()
            scaleLut[i] = if (r > 1e-6) Math.pow(r, power).toFloat() else 0f
            vigLut[i] = if (s > 0.35f && r > 0.72) {
                val rim = (r - 0.72) / 0.28
                (1.0 - min(0.42, (s - 0.35) * 0.62 * rim * rim)).toFloat()
            } else {
                1f
            }
        }

        val maxX = w - 1
        val maxY = h - 1
        for (y in 0 until h) {
            val dy = y - cy
            val dy2 = dy * dy
            val rowOff = y * w
            for (x in 0 until w) {
                val dx = x - cx
                val rNorm = kotlin.math.sqrt(dx * dx + dy2) * invMaxR
                val idx = if (rNorm >= 1.0) lutSize else (rNorm * lutSize).toInt()
                val sc = scaleLut[idx]
                val vig = vigLut[idx]

                val fx = (cx + dx * sc).coerceIn(0.0, maxX.toDouble())
                val fy = (cy + dy * sc).coerceIn(0.0, maxY.toDouble())
                val x0 = fx.toInt()
                val y0 = fy.toInt()
                val x1 = if (x0 < maxX) x0 + 1 else maxX
                val y1 = if (y0 < maxY) y0 + 1 else maxY
                val tx = (fx - x0).toFloat()
                val ty = (fy - y0).toFloat()
                val itx = 1f - tx
                val ity = 1f - ty
                val w00 = itx * ity
                val w10 = tx * ity
                val w01 = itx * ty
                val w11 = tx * ty

                val p00 = srcPixels[y0 * w + x0]
                val p10 = srcPixels[y0 * w + x1]
                val p01 = srcPixels[y1 * w + x0]
                val p11 = srcPixels[y1 * w + x1]

                val a = (((p00 ushr 24) and 0xFF) * w00 +
                    ((p10 ushr 24) and 0xFF) * w10 +
                    ((p01 ushr 24) and 0xFF) * w01 +
                    ((p11 ushr 24) and 0xFF) * w11).roundToInt().coerceIn(0, 255)
                val rCh = ((((p00 ushr 16) and 0xFF) * w00 +
                    ((p10 ushr 16) and 0xFF) * w10 +
                    ((p01 ushr 16) and 0xFF) * w01 +
                    ((p11 ushr 16) and 0xFF) * w11) * vig).roundToInt().coerceIn(0, 255)
                val gCh = ((((p00 ushr 8) and 0xFF) * w00 +
                    ((p10 ushr 8) and 0xFF) * w10 +
                    ((p01 ushr 8) and 0xFF) * w01 +
                    ((p11 ushr 8) and 0xFF) * w11) * vig).roundToInt().coerceIn(0, 255)
                val bCh = (((p00 and 0xFF) * w00 +
                    (p10 and 0xFF) * w10 +
                    (p01 and 0xFF) * w01 +
                    (p11 and 0xFF) * w11) * vig).roundToInt().coerceIn(0, 255)

                dstPixels[rowOff + x] = (a shl 24) or (rCh shl 16) or (gCh shl 8) or bCh
            }
        }

        val out = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        out.setPixels(dstPixels, 0, w, 0, 0, w, h)
        return out
    }

    private fun drawBackgroundPhoto(
        canvas: Canvas,
        width: Float,
        height: Float,
        image: Bitmap,
        crop: BackgroundCrop?,
        filter: ImageFilterSettings? = null,
    ) {
        val imgW = image.width.toFloat()
        val imgH = image.height.toFloat()
        if (imgW <= 0f || imgH <= 0f) return

        val c = crop ?: BackgroundCrop(0f, 0f, 1f, 1f, 0f)
        val sx = (c.x * imgW).coerceIn(0f, imgW - 1f).roundToInt()
        val sy = (c.y * imgH).coerceIn(0f, imgH - 1f).roundToInt()
        val sw = max(1, min((imgW - sx).roundToInt(), (c.width * imgW).roundToInt()))
        val sh = max(1, min((imgH - sy).roundToInt(), (c.height * imgH).roundToInt()))

        canvas.save()
        canvas.translate(width / 2f, height / 2f)
        if (c.flipX) {
            canvas.scale(-1f, 1f)
        }
        if (c.rotation != 0f) {
            canvas.rotate(c.rotation)
        }

        val normRot = ((c.rotation.roundToInt() % 360) + 360) % 360
        val swapped = normRot == 90 || normRot == 270
        val targetW = if (swapped) height else width
        val targetH = if (swapped) width else height

        val scale = min(targetW / sw.toFloat(), targetH / sh.toFloat())
        val drawW = sw * scale
        val drawH = sh * scale

        val dstRect = RectF(-drawW / 2f, -drawH / 2f, drawW / 2f, drawH / 2f)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG).apply {
            colorFilter = buildColorMatrixFilter(filter)
        }
        val fisheyeStrength = filter?.let {
            if (it.preset == "fisheye" && it.fisheye <= 0.005f) 0.65f else it.fisheye
        } ?: 0f
        if (fisheyeStrength > 0.005f) {
            val cropped = if (sx == 0 && sy == 0 && sw == image.width && sh == image.height) {
                image
            } else {
                Bitmap.createBitmap(image, sx, sy, sw, sh)
            }
            val warped = applyFisheyeBitmap(cropped, fisheyeStrength)
            canvas.drawBitmap(warped, null, dstRect, paint)
            if (warped !== cropped) warped.recycle()
            if (cropped !== image) cropped.recycle()
        } else {
            val srcRect = Rect(sx, sy, sx + sw, sy + sh)
            canvas.drawBitmap(image, srcRect, dstRect, paint)
        }
        canvas.restore()
    }

    private fun typefaceFor(family: String, bold: Boolean = true): Typeface {
        val style = when {
            family == "handwritten" && bold -> Typeface.BOLD_ITALIC
            family == "handwritten" -> Typeface.ITALIC
            bold -> Typeface.BOLD
            else -> Typeface.NORMAL
        }
        val base = when (family) {
            "serif" -> Typeface.SERIF
            "mono" -> Typeface.MONOSPACE
            "handwritten" -> Typeface.create("cursive", style)
            else -> Typeface.SANS_SERIF
        }
        return Typeface.create(base, style)
    }

    private fun buildSmoothPath(points: List<NormalizedPoint>, width: Float, height: Float): Path {
        val path = Path()
        if (points.isEmpty()) return path
        val first = points[0]
        path.moveTo(first.x * width, first.y * height)
        if (points.size == 1) {
            path.lineTo(first.x * width + 0.5f, first.y * height + 0.5f)
            return path
        }
        for (i in 1 until points.size - 1) {
            val curr = points[i]
            val next = points[i + 1]
            val midX = ((curr.x + next.x) / 2f) * width
            val midY = ((curr.y + next.y) / 2f) * height
            path.quadTo(curr.x * width, curr.y * height, midX, midY)
        }
        val last = points[points.size - 1]
        path.lineTo(last.x * width, last.y * height)
        return path
    }

    private fun drawStroke(
        canvas: Canvas,
        width: Float,
        height: Float,
        stroke: SurfaceObject.StrokeObj,
    ) {
        if (stroke.points.isEmpty()) return

        var minX = Float.POSITIVE_INFINITY
        var maxX = Float.NEGATIVE_INFINITY
        var minY = Float.POSITIVE_INFINITY
        var maxY = Float.NEGATIVE_INFINITY
        for (pt in stroke.points) {
            if (pt.x < minX) minX = pt.x
            if (pt.x > maxX) maxX = pt.x
            if (pt.y < minY) minY = pt.y
            if (pt.y > maxY) maxY = pt.y
        }
        val baseCx = (minX + maxX) / 2f
        val baseCy = (minY + maxY) / 2f

        canvas.save()
        canvas.translate((baseCx + stroke.x) * width, (baseCy + stroke.y) * height)
        if (stroke.rotation != 0f) {
            canvas.rotate(stroke.rotation)
        }
        canvas.scale(stroke.scale, stroke.scale)
        canvas.translate(-baseCx * width, -baseCy * height)

        val basePx = max(1.5f, stroke.size * width)
        val baseColor = PanePolicy.parseColorArgb(stroke.color)

        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            strokeCap = Paint.Cap.ROUND
            strokeJoin = Paint.Join.ROUND
        }

        when (stroke.brush) {
            "highlighter" -> {
                paint.color = PanePolicy.applyAlpha(baseColor, min(stroke.opacity, 0.34f))
                paint.strokeWidth = basePx * 2.5f
                paint.strokeCap = Paint.Cap.BUTT
                canvas.drawPath(buildSmoothPath(stroke.points, width, height), paint)
            }
            "marker" -> {
                paint.color = PanePolicy.applyAlpha(baseColor, min(stroke.opacity, 0.84f))
                paint.strokeWidth = basePx * 1.45f
                canvas.drawPath(buildSmoothPath(stroke.points, width, height), paint)
            }
            "neon" -> {
                val path = buildSmoothPath(stroke.points, width, height)
                val glowPaint = Paint(paint).apply {
                    color = PanePolicy.applyAlpha(baseColor, stroke.opacity)
                    strokeWidth = basePx * 1.6f
                    maskFilter = BlurMaskFilter(max(2f, basePx * 1.4f), BlurMaskFilter.Blur.NORMAL)
                }
                canvas.drawPath(path, glowPaint)

                val corePaint = Paint(paint).apply {
                    color = PanePolicy.applyAlpha(0xFFFFFFFF.toInt(), min(1f, stroke.opacity * 0.9f))
                    strokeWidth = max(1.2f, basePx * 0.45f)
                }
                canvas.drawPath(path, corePaint)
            }
            "calligraphy" -> {
                paint.color = PanePolicy.applyAlpha(baseColor, stroke.opacity)
                if (stroke.points.size == 1) {
                    val p = stroke.points[0]
                    paint.style = Paint.Style.FILL
                    canvas.drawCircle(p.x * width, p.y * height, basePx * 0.5f, paint)
                } else {
                    for (i in 1 until stroke.points.size) {
                        val prev = stroke.points[i - 1]
                        val curr = stroke.points[i]
                        val dx = (curr.x - prev.x) * width
                        val dy = (curr.y - prev.y) * height
                        val angle = atan2(dy.toDouble(), dx.toDouble())
                        val nibFactor = 0.35 + abs(sin(angle - Math.PI / 4.0)) * 1.15
                        val pressure = curr.pressure ?: 0.5f
                        val pressureFactor = 0.65 + pressure * 0.7
                        paint.strokeWidth = max(1.2f, (basePx * nibFactor * pressureFactor).toFloat())
                        canvas.drawLine(prev.x * width, prev.y * height, curr.x * width, curr.y * height, paint)
                    }
                }
            }
            else -> {
                paint.color = PanePolicy.applyAlpha(baseColor, stroke.opacity)
                val hasPressure = stroke.points.any { it.pressure != null && abs(it.pressure - 0.5f) > 0.08f }
                if (hasPressure && stroke.points.size > 1) {
                    for (i in 1 until stroke.points.size) {
                        val prev = stroke.points[i - 1]
                        val curr = stroke.points[i]
                        val p = curr.pressure ?: 0.5f
                        paint.strokeWidth = max(1.2f, basePx * (0.55f + p * 0.9f))
                        canvas.drawLine(prev.x * width, prev.y * height, curr.x * width, curr.y * height, paint)
                    }
                } else {
                    paint.strokeWidth = basePx
                    canvas.drawPath(buildSmoothPath(stroke.points, width, height), paint)
                }
            }
        }

        canvas.restore()
    }

    private fun drawShape(
        canvas: Canvas,
        width: Float,
        height: Float,
        shape: SurfaceObject.ShapeObj,
    ) {
        val wPx = shape.width * width
        val hPx = shape.height * height
        val cx = shape.x * width + wPx / 2f
        val cy = shape.y * height + hPx / 2f
        val linePx = max(2f, shape.strokeWidth * width)

        canvas.save()
        canvas.translate(cx, cy)
        if (shape.rotation != 0f) {
            canvas.rotate(shape.rotation)
        }

        val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            color = PanePolicy.parseColorArgb(shape.color)
            strokeWidth = linePx
            strokeCap = Paint.Cap.ROUND
            strokeJoin = Paint.Join.ROUND
        }
        val fillPaint = shape.fillColor?.let { fc ->
            Paint(Paint.ANTI_ALIAS_FLAG).apply {
                style = Paint.Style.FILL
                color = PanePolicy.parseColorArgb(fc)
            }
        }

        val left = -wPx / 2f
        val top = -hPx / 2f

        when (shape.shapeKind) {
            "rect" -> {
                val rx = min(left, left + wPx)
                val ry = min(top, top + hPx)
                val rw = abs(wPx)
                val rh = abs(hPx)
                val rect = RectF(rx, ry, rx + rw, ry + rh)
                val r = min(18f, min(rw, rh) * 0.14f)
                if (fillPaint != null) canvas.drawRoundRect(rect, r, r, fillPaint)
                canvas.drawRoundRect(rect, r, r, strokePaint)
            }
            "ellipse" -> {
                val rw = abs(wPx) / 2f
                val rh = abs(hPx) / 2f
                val oval = RectF(-rw, -rh, rw, rh)
                if (fillPaint != null) canvas.drawOval(oval, fillPaint)
                canvas.drawOval(oval, strokePaint)
            }
            "line" -> {
                canvas.drawLine(left, top, left + wPx, top + hPx, strokePaint)
            }
            "arrow" -> {
                val x1 = left
                val y1 = top
                val x2 = left + wPx
                val y2 = top + hPx
                canvas.drawLine(x1, y1, x2, y2, strokePaint)

                val angle = atan2((y2 - y1).toDouble(), (x2 - x1).toDouble())
                val headLen = max(linePx * 3.4f, 16f).toDouble()
                val spread = Math.PI / 6.5

                val p = Path().apply {
                    moveTo((x2 - headLen * cos(angle - spread)).toFloat(), (y2 - headLen * sin(angle - spread)).toFloat())
                    lineTo(x2, y2)
                    lineTo((x2 - headLen * cos(angle + spread)).toFloat(), (y2 - headLen * sin(angle + spread)).toFloat())
                }
                canvas.drawPath(p, strokePaint)
            }
        }

        canvas.restore()
    }

    private fun drawTextObject(
        canvas: Canvas,
        width: Float,
        height: Float,
        text: SurfaceObject.TextObj,
    ) {
        canvas.save()
        canvas.translate(text.x * width, text.y * height)
        if (text.rotation != 0f) canvas.rotate(text.rotation)
        canvas.scale(text.scale, text.scale)

        val fontPx = max(14f, text.fontSize * width)
        val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            textSize = fontPx
            typeface = typefaceFor(text.fontFamily, bold = true)
            color = PanePolicy.parseColorArgb(text.color)
            textAlign = when (text.align) {
                "left" -> Paint.Align.LEFT
                "right" -> Paint.Align.RIGHT
                else -> Paint.Align.CENTER
            }
        }

        val maxWrapWidth = max(fontPx * 2f, (width * 0.86f) / max(0.25f, text.scale))
        val lines = wrapTextLines(text.content, maxWrapWidth) { segment -> textPaint.measureText(segment) }
        val lineHeight = fontPx * 1.28f
        val maxWidth = max(fontPx, lines.maxOfOrNull { textPaint.measureText(it) } ?: fontPx)
        val totalHeight = lines.size * lineHeight

        if (!text.backgroundColor.isNullOrBlank()) {
            val padX = fontPx * 0.48f
            val padY = fontPx * 0.30f
            val bgRect = RectF(
                -maxWidth / 2f - padX,
                -totalHeight / 2f - padY,
                maxWidth / 2f + padX,
                totalHeight / 2f + padY,
            )
            val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                style = Paint.Style.FILL
                color = PanePolicy.parseColorArgb(text.backgroundColor)
            }
            canvas.drawRoundRect(bgRect, fontPx * 0.36f, fontPx * 0.36f, bgPaint)
        } else {
            textPaint.setShadowLayer(fontPx * 0.18f, 0f, fontPx * 0.04f, 0x47000000)
        }

        val fm = textPaint.fontMetrics
        val baselineOffset = -(fm.ascent + fm.descent) / 2f
        val xAnchor = when (text.align) {
            "left" -> -maxWidth / 2f
            "right" -> maxWidth / 2f
            else -> 0f
        }

        lines.forEachIndexed { idx, line ->
            val centerY = -totalHeight / 2f + lineHeight * (idx + 0.5f)
            canvas.drawText(line, xAnchor, centerY + baselineOffset, textPaint)
        }

        canvas.restore()
    }

    /**
     * Word-wraps text matching Web Studio's `canvas-renderer.ts` (`width * 0.86`) so long captions
     * never clip off the left/right edges of Android wallpapers.
     */
    internal fun wrapTextLines(
        content: String,
        maxWidthPx: Float,
        measure: (String) -> Float,
    ): List<String> {
        val safeMax = max(16f, maxWidthPx)
        val result = mutableListOf<String>()
        val paragraphs = content.split('\n')
        for (para in paragraphs) {
            if (para.isEmpty()) {
                result.add("")
                continue
            }
            val words = para.split(Regex("\\s+")).filter { it.isNotEmpty() }
            if (words.isEmpty()) {
                result.add("")
                continue
            }
            var current = ""
            for (word in words) {
                val candidate = if (current.isEmpty()) word else "$current $word"
                if (measure(candidate) <= safeMax) {
                    current = candidate
                } else {
                    if (current.isNotEmpty()) {
                        result.add(current)
                        current = ""
                    }
                    if (measure(word) <= safeMax) {
                        current = word
                    } else {
                        var chunk = ""
                        for (ch in word) {
                            val nextChunk = chunk + ch
                            if (chunk.isNotEmpty() && measure(nextChunk) > safeMax) {
                                result.add(chunk)
                                chunk = ch.toString()
                            } else {
                                chunk = nextChunk
                            }
                        }
                        current = chunk
                    }
                }
            }
            if (current.isNotEmpty()) {
                result.add(current)
            }
        }
        return if (result.isEmpty()) listOf("") else result
    }

    private fun drawEmoji(
        canvas: Canvas,
        width: Float,
        height: Float,
        obj: SurfaceObject.EmojiObj,
    ) {
        canvas.save()
        canvas.translate(obj.x * width, obj.y * height)
        if (obj.rotation != 0f) canvas.rotate(obj.rotation)
        canvas.scale(obj.scale, obj.scale)

        val fontPx = max(24f, width * 0.11f)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            textSize = fontPx
            textAlign = Paint.Align.CENTER
        }
        val fm = paint.fontMetrics
        val baselineOffset = -(fm.ascent + fm.descent) / 2f
        canvas.drawText(obj.value, 0f, baselineOffset, paint)
        canvas.restore()
    }

    private fun drawSticker(
        canvas: Canvas,
        width: Float,
        height: Float,
        obj: SurfaceObject.StickerObj,
    ) {
        val preset = PanePalettes.STICKER_PRESETS[obj.value] ?: StickerPreset(
            key = obj.value,
            label = obj.value.removePrefix("sticker:").uppercase(),
            emoji = "✨",
            bg = "#ffffff",
            fg = "#141517",
            border = "#d4d4d8",
        )

        canvas.save()
        canvas.translate(obj.x * width, obj.y * height)
        if (obj.rotation != 0f) canvas.rotate(obj.rotation)
        canvas.scale(obj.scale, obj.scale)

        val pillW = width * 0.34f
        val pillH = width * 0.105f
        val radius = pillH / 2f
        val rect = RectF(-pillW / 2f, -pillH / 2f, pillW / 2f, pillH / 2f)

        val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.FILL
            color = PanePolicy.parseColorArgb(preset.bg)
            setShadowLayer(max(4f, width * 0.02f), 0f, max(2f, width * 0.008f), 0x29000000)
        }
        canvas.drawRoundRect(rect, radius, radius, fillPaint)

        val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            color = PanePolicy.parseColorArgb(preset.border)
            strokeWidth = max(1.5f, width * 0.004f)
        }
        canvas.drawRoundRect(rect, radius, radius, borderPaint)

        val labelPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            textSize = max(11f, width * 0.031f)
            typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
            color = PanePolicy.parseColorArgb(preset.fg)
            textAlign = Paint.Align.CENTER
        }
        val fm = labelPaint.fontMetrics
        val baselineOffset = -(fm.ascent + fm.descent) / 2f
        canvas.drawText("${preset.emoji}  ${preset.label}", 0f, baselineOffset + 1f, labelPaint)

        canvas.restore()
    }

    private fun drawImageObject(
        canvas: Canvas,
        width: Float,
        height: Float,
        obj: SurfaceObject.ImageObj,
        assets: Map<String, Bitmap>,
    ) {
        val wPx = max(16f, abs(obj.width) * width)
        val hPx = max(16f, abs(obj.height) * height)
        val cx = (obj.x + obj.width / 2f) * width
        val cy = (obj.y + obj.height / 2f) * height
        val radius = obj.borderRadius.coerceIn(0f, 0.5f) * min(wPx, hPx)
        val frame = RectF(-wPx / 2f, -hPx / 2f, wPx / 2f, hPx / 2f)

        canvas.save()
        canvas.translate(cx, cy)
        if (obj.rotation != 0f) canvas.rotate(obj.rotation)

        val alphaInt = (obj.opacity.coerceIn(0.1f, 1f) * 255f).roundToInt()

        // Elevation shadow card
        val cardPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.FILL
            color = PanePolicy.applyAlpha(0xFFF2F2F4.toInt(), obj.opacity)
            setShadowLayer(max(8f, width * 0.02f), 0f, max(3f, width * 0.008f), 0x33000000)
        }
        canvas.drawRoundRect(frame, radius, radius, cardPaint)

        // Rounded clip interior
        canvas.save()
        val clipPath = Path().apply { addRoundRect(frame, radius, radius, Path.Direction.CW) }
        canvas.clipPath(clipPath)

        val img = assets[obj.assetId]
        if (img != null && !img.isRecycled && img.width > 0 && img.height > 0) {
            val scale = if (obj.fit == "contain") {
                min(wPx / img.width.toFloat(), hPx / img.height.toFloat())
            } else {
                max(wPx / img.width.toFloat(), hPx / img.height.toFloat())
            }
            val dw = img.width * scale
            val dh = img.height * scale
            val dst = RectF(-dw / 2f, -dh / 2f, dw / 2f, dh / 2f)
            val bmpPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG).apply {
                alpha = alphaInt
                colorFilter = buildColorMatrixFilter(obj.filter)
            }
            val objFisheye = obj.filter?.fisheye ?: 0f
            if (objFisheye > 0.005f) {
                val warped = applyFisheyeBitmap(img, objFisheye)
                canvas.drawBitmap(warped, null, dst, bmpPaint)
                if (warped !== img) warped.recycle()
            } else {
                canvas.drawBitmap(img, null, dst, bmpPaint)
            }
        } else {
            val placeholderBg = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = 0xFFEBEBF0.toInt() }
            canvas.drawRect(frame, placeholderBg)
            val labelPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = 0xFF8E8E93.toInt()
                textSize = max(11f, min(18f, wPx * 0.09f))
                typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
                textAlign = Paint.Align.CENTER
            }
            val fm = labelPaint.fontMetrics
            canvas.drawText("Photo", 0f, -(fm.ascent + fm.descent) / 2f, labelPaint)
        }
        canvas.restore()

        // Crisp subtle frame hairline
        val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            color = PanePolicy.applyAlpha(0xA6FFFFFF.toInt(), obj.opacity)
            strokeWidth = max(1f, width * 0.0025f)
        }
        canvas.drawRoundRect(frame, radius, radius, borderPaint)

        canvas.restore()
    }

    private fun wrapTextLines(paint: Paint, text: String, maxWidthPx: Float): List<String> {
        val result = ArrayList<String>()
        val paragraphs = text.split('\n')
        for (para in paragraphs) {
            if (para.isEmpty()) {
                result.add("")
                continue
            }
            val words = para.trim().split(Regex("\\s+"))
            var current = ""
            for (word in words) {
                val candidate = if (current.isEmpty()) word else "$current $word"
                if (paint.measureText(candidate) <= maxWidthPx || current.isEmpty()) {
                    current = candidate
                } else {
                    result.add(current)
                    current = word
                }
            }
            if (current.isNotEmpty()) result.add(current)
        }
        return result
    }

    private fun drawStickyNoteObject(
        canvas: Canvas,
        width: Float,
        height: Float,
        obj: SurfaceObject.StickyNoteObj,
        assets: Map<String, Bitmap>,
    ) {
        val theme = PanePalettes.stickyTheme(obj.colorTheme)
        val wPx = max(48f, abs(obj.width) * width)
        val hPx = max(48f, abs(obj.height) * height)
        val cx = (obj.x + obj.width / 2f) * width
        val cy = (obj.y + obj.height / 2f) * height
        val radius = min(24f, min(wPx, hPx) * 0.085f)
        val frame = RectF(-wPx / 2f, -hPx / 2f, wPx / 2f, hPx / 2f)

        canvas.save()
        canvas.translate(cx, cy)
        if (obj.rotation != 0f) canvas.rotate(obj.rotation)

        // Realistic paper drop shadow + card fill
        val bgColor = PanePolicy.parseColorArgb(obj.backgroundColor ?: theme.bg)
        val shadowColor = PanePolicy.parseColorArgb(theme.shadowColor, 0x38000000)
        val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.FILL
            color = bgColor
            setShadowLayer(max(8f, width * 0.024f), 0f, max(3f, width * 0.01f), shadowColor)
        }
        canvas.drawRoundRect(frame, radius, radius, fillPaint)

        // Paper border
        val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.STROKE
            color = PanePolicy.parseColorArgb(theme.border)
            strokeWidth = max(1.2f, width * 0.0025f)
        }
        canvas.drawRoundRect(frame, radius, radius, borderPaint)

        // Optional decorative top pushpin dot
        if (obj.pinned) {
            val pinR = max(4f, min(9f, min(wPx, hPx) * 0.036f))
            val pinPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                style = Paint.Style.FILL
                color = PanePolicy.parseColorArgb(theme.pinColor)
                setShadowLayer(pinR * 0.8f, 0f, pinR * 0.3f, 0x40000000)
            }
            canvas.drawCircle(0f, -hPx / 2f + pinR * 2.1f, pinR, pinPaint)
        }

        // Clip all interior note contents cleanly inside the rounded note card
        canvas.save()
        val clipPath = Path().apply { addRoundRect(frame, radius, radius, Path.Direction.CW) }
        canvas.clipPath(clipPath)

        val padX = max(10f, wPx * 0.09f)
        val padTop = if (obj.pinned) max(20f, hPx * 0.14f) else max(12f, hPx * 0.09f)
        val padBottom = max(10f, hPx * 0.08f)
        val innerW = max(20f, wPx - padX * 2f)
        val innerH = max(20f, hPx - padTop - padBottom)
        var cursorY = -hPx / 2f + padTop

        val align = when (obj.align) {
            "center" -> Paint.Align.CENTER
            "right" -> Paint.Align.RIGHT
            else -> Paint.Align.LEFT
        }
        val xAnchor = when (obj.align) {
            "center" -> 0f
            "right" -> wPx / 2f - padX
            else -> -wPx / 2f + padX
        }

        if (obj.title.trim().isNotEmpty()) {
            val titlePx = max(11f, min(26f, obj.fontSize * width * 0.78f))
            val titlePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                textSize = titlePx
                typeface = Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
                color = PanePolicy.parseColorArgb(theme.mutedInk)
                textAlign = align
            }
            val fm = titlePaint.fontMetrics
            canvas.drawText(obj.title.trim(), xAnchor, cursorY - fm.ascent, titlePaint)
            cursorY += titlePx * 1.45f
        }

        if (obj.content.trim().isNotEmpty()) {
            val bodyPx = max(12f, obj.fontSize * width)
            val bodyPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                textSize = bodyPx
                typeface = typefaceFor(obj.fontFamily, bold = false)
                color = PanePolicy.parseColorArgb(obj.textColor ?: theme.ink)
                textAlign = align
            }
            val fm = bodyPaint.fontMetrics
            val lineH = bodyPx * 1.3f
            val lines = wrapTextLines(bodyPaint, obj.content, innerW)
            val maxBottom = hPx / 2f - padBottom
            for (line in lines) {
                if (cursorY + lineH * 0.5f > maxBottom) break
                canvas.drawText(line, xAnchor, cursorY - fm.ascent, bodyPaint)
                cursorY += lineH
            }
        }

        if (!obj.imageAssetId.isNullOrBlank()) {
            val img = assets[obj.imageAssetId]
            val availH = max(24f, hPx / 2f - padBottom - cursorY)
            if (img != null && !img.isRecycled && img.width > 0 && img.height > 0 && availH >= 24f) {
                val scale = min(innerW / img.width.toFloat(), availH / img.height.toFloat())
                val dw = img.width * scale
                val dh = img.height * scale
                val dst = RectF(-dw / 2f, cursorY + 4f, dw / 2f, cursorY + 4f + dh)
                canvas.save()
                val imgClip = Path().apply { addRoundRect(dst, 8f, 8f, Path.Direction.CW) }
                canvas.clipPath(imgClip)
                canvas.drawBitmap(img, null, dst, Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG))
                canvas.restore()
            }
        }

        // Local freehand doodles inside the sticky note's normalized 0..1 box
        if (obj.doodleStrokes.isNotEmpty()) {
            canvas.save()
            canvas.translate(-wPx / 2f + padX, -hPx / 2f + padTop)
            for (stroke in obj.doodleStrokes) {
                if (!stroke.deleted) {
                    drawStroke(canvas, innerW, innerH, stroke)
                }
            }
            canvas.restore()
        }

        canvas.restore()
        canvas.restore()
    }
}
