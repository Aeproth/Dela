package com.pane.app

import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.util.Calendar
import java.util.Locale
import java.util.TimeZone
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

/**
 * Pure Kotlin canonical SurfaceRenderDocument v1 models, palettes, presets,
 * trust-grant policy evaluation, and Binder-safe widget sizing math.
 *
 * Intentionally avoids Android-framework-only APIs so every parser and policy rule
 * runs directly in fast JVM unit tests (`gradlew testDebugUnitTest`).
 *
 * Mirrors `packages/shared/src/surface-spec.ts` and `apps/client/src/lib/canvas-renderer.ts` 1:1.
 */

const val SURFACE_RENDER_SPEC_VERSION = 1

data class StickyThemeStyle(
    val bg: String,
    val border: String,
    val ink: String,
    val mutedInk: String,
    val pinColor: String,
    val shadowColor: String,
    val label: String,
)

data class StickerPreset(
    val key: String,
    val label: String,
    val emoji: String,
    val bg: String,
    val fg: String,
    val border: String,
)

object PanePalettes {
    val STICKY_THEME_PALETTE: Map<String, StickyThemeStyle> = mapOf(
        "cream" to StickyThemeStyle(
            bg = "#fff7cc",
            border = "#ebd98a",
            ink = "#2d240b",
            mutedInk = "#6d5b28",
            pinColor = "#d9483b",
            shadowColor = "rgba(28, 22, 8, 0.22)",
            label = "Butter",
        ),
        "sky" to StickyThemeStyle(
            bg = "#dff0ff",
            border = "#a8d1f7",
            ink = "#0f2942",
            mutedInk = "#3d6385",
            pinColor = "#0071e3",
            shadowColor = "rgba(12, 34, 60, 0.20)",
            label = "Sky",
        ),
        "rose" to StickyThemeStyle(
            bg = "#ffe3ec",
            border = "#f7b5c9",
            ink = "#421222",
            mutedInk = "#87435a",
            pinColor = "#e03165",
            shadowColor = "rgba(60, 12, 28, 0.20)",
            label = "Rose",
        ),
        "mint" to StickyThemeStyle(
            bg = "#dff8e8",
            border = "#a4dfb9",
            ink = "#123822",
            mutedInk = "#3d7052",
            pinColor = "#24944e",
            shadowColor = "rgba(12, 48, 28, 0.20)",
            label = "Mint",
        ),
        "lavender" to StickyThemeStyle(
            bg = "#efe5ff",
            border = "#cbb5f7",
            ink = "#291547",
            mutedInk = "#5f4685",
            pinColor = "#7c3aed",
            shadowColor = "rgba(36, 18, 66, 0.20)",
            label = "Lavender",
        ),
        "charcoal" to StickyThemeStyle(
            bg = "#232428",
            border = "#3f414a",
            ink = "#f5f5f7",
            mutedInk = "#a1a1aa",
            pinColor = "#ff9500",
            shadowColor = "rgba(0, 0, 0, 0.36)",
            label = "Charcoal",
        ),
    )

    val STICKER_PRESETS: Map<String, StickerPreset> = listOf(
        StickerPreset("sticker:gm", "GOOD MORNING", "☀️", "#fff3d6", "#7a4b00", "#ffd479"),
        StickerPreset("sticker:miss", "MISS YOU", "💌", "#e6f2ff", "#004b99", "#a8d1ff"),
        StickerPreset("sticker:love", "LOVE THIS", "❤️", "#ffe5ea", "#a80028", "#ffb3c2"),
        StickerPreset("sticker:vibes", "GOOD VIBES", "✨", "#f2e8ff", "#5c1f99", "#d6b8ff"),
        StickerPreset("sticker:coffee", "COFFEE?", "☕", "#f4ece3", "#5c3a21", "#dcc7b0"),
        StickerPreset("sticker:doodle", "DRAW BACK", "🎨", "#18181b", "#ffffff", "#3f3f46"),
        StickerPreset("sticker:star", "FAVORITE", "⭐", "#fff9db", "#8a6200", "#ffe066"),
        StickerPreset("sticker:pin", "PINNED", "📌", "#e7f8ec", "#155e2d", "#a7e3b9"),
    ).associateBy { it.key }

    fun stickyTheme(name: String): StickyThemeStyle =
        STICKY_THEME_PALETTE[name] ?: STICKY_THEME_PALETTE.getValue("cream")
}

data class BackgroundCrop(
    val x: Float,
    val y: Float,
    val width: Float,
    val height: Float,
    val rotation: Float,
    val flipX: Boolean = false,
)

data class ImageFilterSettings(
    val preset: String = "none", // none | bw | sepia | warm | cool | fisheye
    val brightness: Float = 1f,  // 0.5..1.5
    val contrast: Float = 1f,    // 0.5..1.5
    val saturation: Float = 1f,  // 0..2
    val warmth: Float = 0f,      // -1..1
    val fisheye: Float = 0f,     // 0..1 optical barrel distortion strength
) {
    fun isIdentity(): Boolean =
        (preset == "none" || (preset == "fisheye" && kotlin.math.abs(fisheye) < 0.005f)) &&
            kotlin.math.abs(brightness - 1f) < 0.005f &&
            kotlin.math.abs(contrast - 1f) < 0.005f &&
            kotlin.math.abs(saturation - 1f) < 0.005f &&
            kotlin.math.abs(warmth) < 0.005f &&
            kotlin.math.abs(fisheye) < 0.005f
}

data class SurfaceBackground(
    val assetId: String?,
    val crop: BackgroundCrop?,
    val fillColor: String,
    val filter: ImageFilterSettings? = null,
)

data class NormalizedPoint(
    val x: Float,
    val y: Float,
    val pressure: Float? = null,
)

sealed class SurfaceObject {
    abstract val id: String
    abstract val deleted: Boolean

    data class StrokeObj(
        override val id: String,
        val authorId: String,
        val brush: String,
        val color: String,
        val size: Float,
        val opacity: Float,
        val points: List<NormalizedPoint>,
        val x: Float,
        val y: Float,
        val scale: Float,
        val rotation: Float,
        override val deleted: Boolean,
    ) : SurfaceObject()

    data class ShapeObj(
        override val id: String,
        val authorId: String,
        val shapeKind: String,
        val color: String,
        val fillColor: String?,
        val strokeWidth: Float,
        val x: Float,
        val y: Float,
        val width: Float,
        val height: Float,
        val rotation: Float,
        override val deleted: Boolean,
    ) : SurfaceObject()

    data class TextObj(
        override val id: String,
        val authorId: String,
        val content: String,
        val color: String,
        val backgroundColor: String?,
        val fontFamily: String,
        val fontSize: Float,
        val align: String,
        val x: Float,
        val y: Float,
        val scale: Float,
        val rotation: Float,
        override val deleted: Boolean,
    ) : SurfaceObject()

    data class EmojiObj(
        override val id: String,
        val authorId: String,
        val value: String,
        val x: Float,
        val y: Float,
        val scale: Float,
        val rotation: Float,
        override val deleted: Boolean,
    ) : SurfaceObject()

    data class StickerObj(
        override val id: String,
        val authorId: String,
        val value: String,
        val x: Float,
        val y: Float,
        val scale: Float,
        val rotation: Float,
        override val deleted: Boolean,
    ) : SurfaceObject()

    data class ImageObj(
        override val id: String,
        val authorId: String,
        val assetId: String,
        val fit: String,
        val borderRadius: Float,
        val opacity: Float,
        val filter: ImageFilterSettings? = null,
        val x: Float,
        val y: Float,
        val width: Float,
        val height: Float,
        val rotation: Float,
        override val deleted: Boolean,
    ) : SurfaceObject()

    data class StickyNoteObj(
        override val id: String,
        val authorId: String,
        val title: String,
        val content: String,
        val colorTheme: String,
        val backgroundColor: String?,
        val textColor: String?,
        val fontFamily: String,
        val fontSize: Float,
        val align: String,
        val doodleStrokes: List<StrokeObj>,
        val imageAssetId: String?,
        val x: Float,
        val y: Float,
        val width: Float,
        val height: Float,
        val rotation: Float,
        val pinned: Boolean,
        override val deleted: Boolean,
    ) : SurfaceObject()
}

data class SurfaceRenderDocument(
    val specVersion: Int,
    val paneId: String,
    val seq: Long,
    val aspectRatio: String,
    val target: String,
    val background: SurfaceBackground,
    val objects: List<SurfaceObject>,
    val referencedAssetIds: List<String>,
    val assetHashes: Map<String, String> = emptyMap(),
) {
    /**
     * Derives the lightweight `android_sticky_widget` projection locally in memory from a single
     * fetched surface document, eliminating a redundant second `/surface` HTTPS round-trip.
     * Mirrors `packages/shared/src/surface-spec.ts` (`android_sticky_widget` uses neutral board fill
     * and only references object assets, never the full-screen wallpaper background photo).
     */
    fun toStickyWidgetDocument(): SurfaceRenderDocument {
        val objectAssetIds = LinkedHashSet<String>()
        for (o in objects) {
            when (o) {
                is SurfaceObject.ImageObj -> if (o.assetId.isNotBlank()) objectAssetIds.add(o.assetId)
                is SurfaceObject.StickyNoteObj -> if (!o.imageAssetId.isNullOrBlank()) objectAssetIds.add(o.imageAssetId)
                else -> {}
            }
        }
        return copy(
            target = "android_sticky_widget",
            background = SurfaceBackground(
                assetId = null,
                crop = null,
                fillColor = "#f7f7f5",
            ),
            referencedAssetIds = objectAssetIds.toList(),
        )
    }
}

data class LocalTrustGrant(
    val id: String,
    val deviceId: String,
    val granteeUserId: String,
    val granteeDisplayName: String,
    val status: String,
    val allowWallpaper: Boolean,
    val wallpaperTarget: String,
    val allowHomeStickies: Boolean,
    val linkedPaneId: String?,
)

data class PendingSyncEntry(
    val grantId: String,
    val paneId: String,
    val paneTitle: String,
    val granteeUserId: String,
    val granteeDisplayName: String,
    val currentSeq: Long,
    val lastAppliedSeq: Long,
    val allowWallpaper: Boolean,
    val wallpaperTarget: String,
    val allowHomeStickies: Boolean,
    val debounceMs: Long,
    val forceApply: Boolean = false,
    val pendingUpdatedAt: String = "",
    val deliveryId: String? = null,
    val tempWallpaperId: String? = null,
    val tempWallpaperVersion: Long = 0L,
    val originalAssetId: String? = null,
    val originalWallpaperVersion: Long = 0L,
    val durationMs: Long = 86_400_000L,
    val expiresAt: String? = null,
)

data class PendingApplyAck(
    val paneId: String,
    val appliedSeq: Long,
    val syncMarker: String,
    val tempWallpaperId: String? = null,
    val homeApplied: Boolean = true,
    val lockApplied: Boolean = false,
    val appliedAtIso: String? = null,
)

enum class WallpaperApplyStrategy {
    USE_STREAM,
    USE_DOWNSAMPLED_BITMAP,
}

data class ActiveTempWallpaperState(
    val id: String,
    val version: Long,
    val paneId: String,
    val paneTitle: String,
    val senderDisplayName: String,
    val revertAtEpochMs: Long,
    val originalAssetId: String?,
    val originalWallpaperVersion: Long,
    val target: String = "both",
    val keptPermanent: Boolean = false,
    val localOriginalHomePath: String? = null,
    val localOriginalLockPath: String? = null,
    val homeApplied: Boolean = true,
    val lockApplied: Boolean = true,
    val lastAppliedTempPath: String? = null,
    val appliedHomeWallpaperId: Int? = null,
    val appliedLockWallpaperId: Int? = null,
    val deliveryId: String? = null,
    val appliedAtEpochMs: Long = 0L,
    val durationMs: Long = 86_400_000L,
)

data class PerScreenRevertPlan(
    val shouldRestoreHome: Boolean,
    val shouldRestoreLock: Boolean,
    val homeUserChanged: Boolean,
    val lockUserChanged: Boolean,
    val skipAllBecauseUserChanged: Boolean,
)

data class OriginalBaselineResolution(
    val canProceed: Boolean,
    val originalAssetId: String?,
    val originalWallpaperVersion: Long,
    val localOriginalHomePath: String?,
    val localOriginalLockPath: String?,
    val reusedLockedBaseline: Boolean,
    val blockReason: String? = null,
)

data class SeparateRevertOutcome(
    val overallReverted: Boolean,
    val homeRestored: Boolean,
    val lockRestored: Boolean,
    val partialLockBlocked: Boolean = false,
    val errorMessage: String? = null,
)

data class PendingRevertAck(
    val tempWallpaperId: String,
    val reverted: Boolean,
    val homeRestored: Boolean,
    val lockRestored: Boolean,
    val errorMessage: String? = null,
)

enum class TempRevertDecision {
    PROCEED,
    SKIP_NO_ACTIVE,
    SKIP_KEPT_PERMANENT,
    SKIP_STALE_VERSION,
    SKIP_NOT_DUE_YET,
}

sealed class FcmMessageAction {
    data class WakeSurfaceSync(
        val paneId: String?,
        val debounceMs: Long,
        val immediate: Boolean,
    ) : FcmMessageAction()

    data class RevokeGrant(val grantId: String) : FcmMessageAction()
    /** Privacy-first FCM wakeup: fetches sticky note content over authenticated HTTPS from Pane server. */
    data class FetchStickyNote(val noteId: String) : FcmMessageAction()
    object Ignore : FcmMessageAction()
}

data class RootContentInsets(
    val left: Int,
    val top: Int,
    val right: Int,
    val bottom: Int,
    val imeVisible: Boolean,
    val imeHeightPx: Int,
)

data class StickyNoteNotificationPayload(
    val noteId: String,
    val senderName: String,
    val bodyText: String,
)

object SurfaceDocumentParser {
    private fun JSONObject.optNullableString(key: String): String? {
        if (!has(key) || isNull(key)) return null
        val v = optString(key, "")
        return v.ifEmpty { null }
    }

    private fun parseImageFilter(obj: JSONObject?): ImageFilterSettings? {
        if (obj == null) return null
        val preset = obj.optString("preset", "none").lowercase().let {
            if (it in setOf("none", "bw", "sepia", "warm", "cool", "fisheye")) it else "none"
        }
        val defaultFisheye = if (preset == "fisheye") 0.65 else 0.0
        val fisheyeVal = if (obj.has("fisheye") && !obj.isNull("fisheye")) {
            obj.optDouble("fisheye", defaultFisheye)
        } else {
            defaultFisheye
        }
        val parsed = ImageFilterSettings(
            preset = preset,
            brightness = obj.optDouble("brightness", 1.0).toFloat().coerceIn(0.5f, 1.5f),
            contrast = obj.optDouble("contrast", 1.0).toFloat().coerceIn(0.5f, 1.5f),
            saturation = obj.optDouble("saturation", 1.0).toFloat().coerceIn(0f, 2f),
            warmth = obj.optDouble("warmth", 0.0).toFloat().coerceIn(-1f, 1f),
            fisheye = fisheyeVal.toFloat().coerceIn(0f, 1f),
        )
        return if (parsed.isIdentity()) null else parsed
    }

    private fun parsePoint(obj: JSONObject): NormalizedPoint {
        val pressure = if (obj.has("pressure") && !obj.isNull("pressure")) {
            obj.optDouble("pressure", 0.5).toFloat()
        } else {
            null
        }
        return NormalizedPoint(
            x = obj.optDouble("x", 0.0).toFloat(),
            y = obj.optDouble("y", 0.0).toFloat(),
            pressure = pressure,
        )
    }

    private fun parseStroke(obj: JSONObject): SurfaceObject.StrokeObj {
        val ptsArr = obj.optJSONArray("points") ?: JSONArray()
        val points = ArrayList<NormalizedPoint>(ptsArr.length())
        for (i in 0 until ptsArr.length()) {
            val ptObj = ptsArr.optJSONObject(i) ?: continue
            points.add(parsePoint(ptObj))
        }
        return SurfaceObject.StrokeObj(
            id = obj.optString("id", ""),
            authorId = obj.optString("authorId", ""),
            brush = obj.optString("brush", "pen"),
            color = obj.optString("color", "#141517"),
            size = obj.optDouble("size", 0.008).toFloat(),
            opacity = obj.optDouble("opacity", 1.0).toFloat().coerceIn(0.05f, 1f),
            points = points,
            x = obj.optDouble("x", 0.0).toFloat(),
            y = obj.optDouble("y", 0.0).toFloat(),
            scale = obj.optDouble("scale", 1.0).toFloat().coerceIn(0.1f, 8f),
            rotation = obj.optDouble("rotation", 0.0).toFloat(),
            deleted = obj.optBoolean("deleted", false),
        )
    }

    private fun parseCanvasObject(obj: JSONObject): SurfaceObject? {
        return when (obj.optString("type")) {
            "stroke" -> parseStroke(obj)
            "shape" -> SurfaceObject.ShapeObj(
                id = obj.optString("id", ""),
                authorId = obj.optString("authorId", ""),
                shapeKind = obj.optString("shapeKind", "rect"),
                color = obj.optString("color", "#141517"),
                fillColor = obj.optNullableString("fillColor"),
                strokeWidth = obj.optDouble("strokeWidth", 0.006).toFloat(),
                x = obj.optDouble("x", 0.0).toFloat(),
                y = obj.optDouble("y", 0.0).toFloat(),
                width = obj.optDouble("width", 0.1).toFloat(),
                height = obj.optDouble("height", 0.1).toFloat(),
                rotation = obj.optDouble("rotation", 0.0).toFloat(),
                deleted = obj.optBoolean("deleted", false),
            )
            "text" -> SurfaceObject.TextObj(
                id = obj.optString("id", ""),
                authorId = obj.optString("authorId", ""),
                content = obj.optString("content", ""),
                color = obj.optString("color", "#141517"),
                backgroundColor = obj.optNullableString("backgroundColor"),
                fontFamily = obj.optString("fontFamily", "sans"),
                fontSize = obj.optDouble("fontSize", 0.045).toFloat(),
                align = obj.optString("align", "center"),
                x = obj.optDouble("x", 0.5).toFloat(),
                y = obj.optDouble("y", 0.5).toFloat(),
                scale = obj.optDouble("scale", 1.0).toFloat().coerceIn(0.1f, 8f),
                rotation = obj.optDouble("rotation", 0.0).toFloat(),
                deleted = obj.optBoolean("deleted", false),
            )
            "emoji" -> SurfaceObject.EmojiObj(
                id = obj.optString("id", ""),
                authorId = obj.optString("authorId", ""),
                value = obj.optString("value", "✨"),
                x = obj.optDouble("x", 0.5).toFloat(),
                y = obj.optDouble("y", 0.5).toFloat(),
                scale = obj.optDouble("scale", 1.0).toFloat().coerceIn(0.1f, 8f),
                rotation = obj.optDouble("rotation", 0.0).toFloat(),
                deleted = obj.optBoolean("deleted", false),
            )
            "sticker" -> SurfaceObject.StickerObj(
                id = obj.optString("id", ""),
                authorId = obj.optString("authorId", ""),
                value = obj.optString("value", "sticker:vibes"),
                x = obj.optDouble("x", 0.5).toFloat(),
                y = obj.optDouble("y", 0.5).toFloat(),
                scale = obj.optDouble("scale", 1.0).toFloat().coerceIn(0.1f, 8f),
                rotation = obj.optDouble("rotation", 0.0).toFloat(),
                deleted = obj.optBoolean("deleted", false),
            )
            "image" -> SurfaceObject.ImageObj(
                id = obj.optString("id", ""),
                authorId = obj.optString("authorId", ""),
                assetId = obj.optString("assetId", ""),
                fit = obj.optString("fit", "cover"),
                borderRadius = obj.optDouble("borderRadius", 0.06).toFloat().coerceIn(0f, 0.5f),
                opacity = obj.optDouble("opacity", 1.0).toFloat().coerceIn(0.1f, 1f),
                filter = parseImageFilter(obj.optJSONObject("filter")),
                x = obj.optDouble("x", 0.1).toFloat(),
                y = obj.optDouble("y", 0.1).toFloat(),
                width = obj.optDouble("width", 0.4).toFloat(),
                height = obj.optDouble("height", 0.3).toFloat(),
                rotation = obj.optDouble("rotation", 0.0).toFloat(),
                deleted = obj.optBoolean("deleted", false),
            )
            "sticky_note" -> {
                val doodlesArr = obj.optJSONArray("doodleStrokes") ?: JSONArray()
                val doodles = ArrayList<SurfaceObject.StrokeObj>(doodlesArr.length())
                for (i in 0 until doodlesArr.length()) {
                    val d = doodlesArr.optJSONObject(i) ?: continue
                    doodles.add(parseStroke(d))
                }
                SurfaceObject.StickyNoteObj(
                    id = obj.optString("id", ""),
                    authorId = obj.optString("authorId", ""),
                    title = obj.optString("title", ""),
                    content = obj.optString("content", ""),
                    colorTheme = obj.optString("colorTheme", "cream"),
                    backgroundColor = obj.optNullableString("backgroundColor"),
                    textColor = obj.optNullableString("textColor"),
                    fontFamily = obj.optString("fontFamily", "sans"),
                    fontSize = obj.optDouble("fontSize", 0.036).toFloat(),
                    align = obj.optString("align", "left"),
                    doodleStrokes = doodles,
                    imageAssetId = obj.optNullableString("imageAssetId"),
                    x = obj.optDouble("x", 0.1).toFloat(),
                    y = obj.optDouble("y", 0.1).toFloat(),
                    width = obj.optDouble("width", 0.42).toFloat(),
                    height = obj.optDouble("height", 0.28).toFloat(),
                    rotation = obj.optDouble("rotation", 0.0).toFloat(),
                    pinned = obj.optBoolean("pinned", false),
                    deleted = obj.optBoolean("deleted", false),
                )
            }
            else -> null
        }
    }

    fun parseSurfaceDocument(rawJson: String): SurfaceRenderDocument {
        val root = JSONObject(rawJson)
        val docObj = if (root.has("surface") && root.optJSONObject("surface") != null) {
            root.getJSONObject("surface")
        } else {
            root
        }

        val bgObj = docObj.optJSONObject("background")
        val cropObj = bgObj?.optJSONObject("crop")
        val crop = cropObj?.let {
            BackgroundCrop(
                x = it.optDouble("x", 0.0).toFloat(),
                y = it.optDouble("y", 0.0).toFloat(),
                width = it.optDouble("width", 1.0).toFloat(),
                height = it.optDouble("height", 1.0).toFloat(),
                rotation = it.optDouble("rotation", 0.0).toFloat(),
                flipX = it.optBoolean("flipX", false),
            )
        }
        val background = SurfaceBackground(
            assetId = bgObj?.optNullableString("assetId"),
            crop = crop,
            fillColor = bgObj?.optString("fillColor", "#ffffff") ?: "#ffffff",
            filter = parseImageFilter(bgObj?.optJSONObject("filter")),
        )

        val objsArr = docObj.optJSONArray("objects") ?: JSONArray()
        val objects = ArrayList<SurfaceObject>(objsArr.length())
        for (i in 0 until objsArr.length()) {
            val item = objsArr.optJSONObject(i) ?: continue
            parseCanvasObject(item)?.let { parsed ->
                if (!parsed.deleted) objects.add(parsed)
            }
        }

        val refsArr = docObj.optJSONArray("referencedAssetIds") ?: JSONArray()
        val refs = LinkedHashSet<String>()
        for (i in 0 until refsArr.length()) {
            val assetId = refsArr.optString(i, "")
            if (assetId.isNotBlank()) refs.add(assetId)
        }
        if (!background.assetId.isNullOrBlank()) refs.add(background.assetId)
        for (o in objects) {
            when (o) {
                is SurfaceObject.ImageObj -> if (o.assetId.isNotBlank()) refs.add(o.assetId)
                is SurfaceObject.StickyNoteObj -> if (!o.imageAssetId.isNullOrBlank()) refs.add(o.imageAssetId)
                else -> {}
            }
        }

        val hashesObj = docObj.optJSONObject("assetHashes")
        val assetHashes = LinkedHashMap<String, String>()
        if (hashesObj != null) {
            val keys = hashesObj.keys()
            while (keys.hasNext()) {
                val k = keys.next()
                val v = hashesObj.optString(k, "").trim().lowercase()
                if (k.isNotBlank() && v.isNotBlank()) {
                    assetHashes[k] = v
                }
            }
        }

        return SurfaceRenderDocument(
            specVersion = docObj.optInt("specVersion", SURFACE_RENDER_SPEC_VERSION),
            paneId = docObj.optString("paneId", ""),
            seq = docObj.optLong("seq", 0L),
            aspectRatio = docObj.optString("aspectRatio", "9:16"),
            target = docObj.optString("target", "android_wallpaper"),
            background = background,
            objects = objects,
            referencedAssetIds = refs.toList(),
            assetHashes = assetHashes,
        )
    }

    /**
     * Converts a raw `android_wallpaper` surface JSON payload into the canonical
     * `android_sticky_widget` JSON payload locally without making a second HTTP request.
     */
    fun deriveStickyWidgetJson(rawJson: String): String {
        val root = JSONObject(rawJson)
        val hasWrapper = root.has("surface") && root.optJSONObject("surface") != null
        val docObj = if (hasWrapper) root.getJSONObject("surface") else root

        docObj.put("target", "android_sticky_widget")
        docObj.put(
            "background",
            JSONObject().apply {
                put("assetId", JSONObject.NULL)
                put("crop", JSONObject.NULL)
                put("fillColor", "#f7f7f5")
            },
        )

        val objectAssetIds = LinkedHashSet<String>()
        val objsArr = docObj.optJSONArray("objects") ?: JSONArray()
        for (i in 0 until objsArr.length()) {
            val item = objsArr.optJSONObject(i) ?: continue
            if (item.optBoolean("deleted", false)) continue
            when (item.optString("type")) {
                "image" -> {
                    val aid = item.optNullableString("assetId")
                    if (!aid.isNullOrBlank()) objectAssetIds.add(aid)
                }
                "sticky_note" -> {
                    val aid = item.optNullableString("imageAssetId")
                    if (!aid.isNullOrBlank()) objectAssetIds.add(aid)
                }
            }
        }
        val refsArr = JSONArray()
        for (aid in objectAssetIds) {
            refsArr.put(aid)
        }
        docObj.put("referencedAssetIds", refsArr)
        return root.toString()
    }

    fun parseTrustGrants(rawJson: String): List<LocalTrustGrant> {
        val trimmed = rawJson.trim()
        if (trimmed.isEmpty()) return emptyList()
        val arr: JSONArray = if (trimmed.startsWith("[")) {
            JSONArray(trimmed)
        } else {
            val obj = JSONObject(trimmed)
            obj.optJSONArray("incomingForMyDevices")
                ?: obj.optJSONArray("grants")
                ?: JSONArray()
        }
        val list = ArrayList<LocalTrustGrant>(arr.length())
        for (i in 0 until arr.length()) {
            val g = arr.optJSONObject(i) ?: continue
            val granteeObj = g.optJSONObject("grantee")
            val linked = if (g.has("linkedPaneId") && !g.isNull("linkedPaneId")) {
                g.optString("linkedPaneId", "").ifEmpty { null }
            } else {
                null
            }
            list.add(
                LocalTrustGrant(
                    id = g.optString("id", ""),
                    deviceId = g.optString("deviceId", ""),
                    granteeUserId = g.optString("granteeUserId", ""),
                    granteeDisplayName = granteeObj?.optString("displayName", "Friend")
                        ?: g.optString("granteeDisplayName", "Friend"),
                    status = g.optString("status", "revoked"),
                    allowWallpaper = g.optBoolean("allowWallpaper", false),
                    wallpaperTarget = g.optString("wallpaperTarget", "both"),
                    allowHomeStickies = g.optBoolean("allowHomeStickies", false),
                    linkedPaneId = linked,
                )
            )
        }
        return list
    }

    fun parsePendingSyncList(rawJson: String): List<PendingSyncEntry> {
        val root = JSONObject(rawJson)
        val arr = root.optJSONArray("pending") ?: return emptyList()
        val result = ArrayList<PendingSyncEntry>(arr.length())
        for (i in 0 until arr.length()) {
            val item = arr.optJSONObject(i) ?: continue
            result.add(
                PendingSyncEntry(
                    grantId = item.optString("grantId", ""),
                    paneId = item.optString("paneId", ""),
                    paneTitle = item.optString("paneTitle", "Shared Pane"),
                    granteeUserId = item.optString("granteeUserId", ""),
                    granteeDisplayName = item.optString("granteeDisplayName", "Friend"),
                    currentSeq = item.optLong("currentSeq", 0L),
                    lastAppliedSeq = item.optLong("lastAppliedSeq", 0L),
                    allowWallpaper = item.optBoolean("allowWallpaper", false),
                    wallpaperTarget = item.optString("wallpaperTarget", "both"),
                    allowHomeStickies = item.optBoolean("allowHomeStickies", false),
                    debounceMs = item.optLong("debounceMs", 2500L),
                    forceApply = item.optBoolean("forceApply", false),
                    pendingUpdatedAt = item.optString("pendingUpdatedAt", ""),
                    deliveryId = item.optNullableString("deliveryId"),
                    tempWallpaperId = item.optNullableString("tempWallpaperId"),
                    tempWallpaperVersion = item.optLong("tempWallpaperVersion", 0L),
                    originalAssetId = item.optNullableString("originalAssetId"),
                    originalWallpaperVersion = item.optLong("originalWallpaperVersion", 0L),
                    durationMs = item.optLong("durationMs", 86_400_000L).coerceAtLeast(10_000L),
                    expiresAt = item.optNullableString("expiresAt"),
                )
            )
        }
        return result
    }

    /**
     * Parses `GET /api/sticky-notes/:id` response JSON into safe notification title/body fields.
     * Never trusts unauthenticated FCM payloads for message text.
     */
    fun parseStickyNoteNotification(rawJson: String): StickyNoteNotificationPayload? {
        return try {
            val root = JSONObject(rawJson)
            val note = root.optJSONObject("note") ?: root
            val noteId = note.optString("id", "").trim()
            if (noteId.isEmpty()) return null
            val sender = note.optJSONObject("sender")
            val senderName = sender?.optString("displayName", "")?.trim()
                ?.takeIf { it.isNotEmpty() }
                ?.take(80)
                ?: "Friend"
            val textContent = note.optString("textContent", "").trim()
            val drawingOps = note.optJSONArray("drawingOps")
            val hasDoodle = drawingOps != null && drawingOps.length() > 0
            val bodyText = when {
                textContent.isNotEmpty() -> textContent.take(200)
                hasDoodle -> "Sent you a handwritten doodle"
                else -> "Sent you a sticky note"
            }
            StickyNoteNotificationPayload(
                noteId = noteId,
                senderName = senderName,
                bodyText = bodyText,
            )
        } catch (_: Exception) {
            null
        }
    }
}

object PanePolicy {
    const val DEFAULT_DEBOUNCE_MS = 2500L
    const val MIN_DEBOUNCE_MS = 1000L
    const val MAX_DEBOUNCE_MS = 15000L

    // Binder IPC safe limit for RemoteViews bitmaps (~1.6 MB ARGB_8888 max -> <= 400,000 px)
    const val MAX_WIDGET_BITMAP_PIXELS = 400_000

    fun clampDebounceMs(rawMs: Long): Long = rawMs.coerceIn(MIN_DEBOUNCE_MS, MAX_DEBOUNCE_MS)

    fun buildSyncMarker(seq: Long, pendingUpdatedAt: String?): String =
        if (!pendingUpdatedAt.isNullOrBlank()) "$seq:$pendingUpdatedAt" else "seq:$seq"

    /**
     * Prevents stale WebView `configureSyncSession` calls from overwriting newer refresh/access
     * tokens already rotated by `PaneSyncWorker` / `PaneLanSyncService` for the same account.
     */
    fun shouldPreserveWorkerRotatedTokens(
        incomingAccessToken: String?,
        incomingRefreshToken: String?,
        incomingUserId: String?,
        existingUserId: String?,
        existingAccessToken: String?,
        existingRefreshToken: String?,
        wasRotatedByWorker: Boolean,
        allowOverwriteWorkerRotated: Boolean = false,
    ): Boolean {
        if (incomingAccessToken == null || allowOverwriteWorkerRotated || !wasRotatedByWorker) {
            return false
        }
        if (incomingUserId.isNullOrBlank() || existingUserId != incomingUserId) {
            return false
        }
        if (existingAccessToken.isNullOrBlank() || existingRefreshToken.isNullOrBlank()) {
            return false
        }
        return existingAccessToken != incomingAccessToken || existingRefreshToken != incomingRefreshToken
    }

    /**
     * Prevents duplicate wallpaper/widget applications when overlapping wakeups (e.g. FCM +
     * network reconnect + WS) fire for the exact same Send Pane, while still allowing
     * deliberate same-seq re-sends that have a newer monotonic `pendingUpdatedAt` marker.
     */
    fun isSameSendAlreadyApplied(
        entry: PendingSyncEntry,
        localLastSeq: Long,
        localLastMarker: String?,
    ): Boolean {
        if (entry.pendingUpdatedAt.isNotBlank()) {
            val expectedMarker = buildSyncMarker(entry.currentSeq, entry.pendingUpdatedAt)
            if (localLastMarker == expectedMarker) return true
        }
        return !entry.forceApply && entry.currentSeq <= localLastSeq && entry.currentSeq <= entry.lastAppliedSeq
    }

    /**
     * Orders pending sync entries deterministically by server monotonic sequence (NEVER client clock):
     * 1. Highest `tempWallpaperVersion` first (strictly monotonic per recipient device on server).
     * 2. Highest `currentSeq` first (strictly monotonic per pane on server).
     * 3. Latest `pendingUpdatedAt` ISO string as deterministic tiebreaker.
     */
    fun sortPendingSyncEntriesByServerSequence(items: List<PendingSyncEntry>): List<PendingSyncEntry> =
        items.sortedWith(
            compareByDescending<PendingSyncEntry> { it.tempWallpaperVersion }
                .thenByDescending { IsoTimeParser.parseUtcEpochMs(it.pendingUpdatedAt) ?: Long.MIN_VALUE }
                .thenByDescending { it.pendingUpdatedAt }
                .thenByDescending { it.currentSeq },
        )

    fun isPermanentDeliveryHttpError(code: Int): Boolean =
        code == 403 || code == 404 || code == 410

    fun isTransientHttpError(code: Int): Boolean =
        code == 408 || code == 429 || code >= 500

    /**
     * True when a newer wallpaper already applied earlier in this sync batch and this older entry
     * carries a temporary wallpaper that was NOT applied — must be acknowledged as `superseded`
     * (NEVER `synced`) even when `allowHomeStickies = true` also refreshed the Sticky Widget.
     */
    fun shouldSupersedeShadowedWallpaper(
        wallpaperAppliedThisRun: Boolean,
        hasTempWallpaperId: Boolean,
        allowWallpaper: Boolean,
    ): Boolean = wallpaperAppliedThisRun && allowWallpaper && hasTempWallpaperId

    /**
     * Prevents mutating Lock Screen (`FLAG_LOCK`) when a `"both"` apply already failed on Home
     * Screen (`FLAG_SYSTEM`), avoiding an orphaned Lock temporary wallpaper without a revert timer.
     */
    fun shouldAttemptLockApply(
        wantsHome: Boolean,
        wantsLock: Boolean,
        homeResultId: Int,
        homeError: String?,
    ): Boolean = wantsLock && (!wantsHome || (homeError == null && homeResultId != 0))

    private val SHA256_HEX_REGEX = Regex("^[0-9a-f]{64}$")

    fun extractSha256FromEtag(etag: String?): String? {
        if (etag.isNullOrBlank()) return null
        val cleaned = etag.trim().removePrefix("W/").removePrefix("w/").trim().trim('"').lowercase()
        return if (SHA256_HEX_REGEX.matches(cleaned)) cleaned else null
    }

    /**
     * Verifies downloaded image stream integrity against HTTP `Content-Length` (when known) and
     * server-provided SHA-256 digest (from `SurfaceRenderDocument.assetHashes` or `ETag`).
     */
    fun verifyStreamDigestAndLength(
        actualBytes: Long,
        expectedContentLength: Long,
        actualSha256Hex: String,
        expectedSha256Hex: String?,
    ): Boolean {
        if (actualBytes <= 0L) return false
        if (expectedContentLength > 0L && actualBytes != expectedContentLength) return false
        val expected = expectedSha256Hex?.trim()?.lowercase()
        if (!expected.isNullOrEmpty()) {
            if (!actualSha256Hex.equals(expected, ignoreCase = true)) return false
        }
        return true
    }

    /**
     * Strict power-of-two `inSampleSize` guaranteeing the decoded edge does not exceed
     * `maxDimensionPx` (prevents 4000px images decoding at 1x on 2400px screens).
     */
    fun computeStrictDecodeInSampleSize(
        srcWidth: Int,
        srcHeight: Int,
        maxDimensionPx: Int,
    ): Int {
        val safeMax = max(256, maxDimensionPx)
        val largest = max(srcWidth, srcHeight)
        if (largest <= safeMax) return 1
        var sample = 1
        while (largest / sample > safeMax) {
            sample *= 2
        }
        return sample
    }

    /**
     * Pure decision engine for incoming FCM data-only payloads.
     * Enforces active session + exact deviceId binding + already-applied dedup before waking WorkManager.
     */
    fun evaluateFcmPayload(
        data: Map<String, String>,
        localDeviceId: String?,
        hasValidSession: Boolean,
        lastAppliedMarkerLookup: (String) -> String? = { null },
        nowEpochMs: Long = System.currentTimeMillis(),
        isDeliveryAlreadyApplied: (String) -> Boolean = { false },
    ): FcmMessageAction {
        if (!hasValidSession || localDeviceId.isNullOrBlank()) return FcmMessageAction.Ignore
        val targetDeviceId = data["deviceId"]?.trim().orEmpty()
        if (targetDeviceId != localDeviceId) return FcmMessageAction.Ignore

        return when (data["type"]?.trim()) {
            "device_surface_update" -> {
                val expiresAtIso = data["expiresAt"]?.trim()?.takeIf { it.isNotBlank() }
                if (isDeliveryExpired(expiresAtIso, nowEpochMs)) {
                    return FcmMessageAction.Ignore
                }
                val deliveryId = data["deliveryId"]?.trim()?.takeIf { it.isNotBlank() }
                    ?: data["tempWallpaperId"]?.trim()?.takeIf { it.isNotBlank() }
                if (deliveryId != null && isDeliveryAlreadyApplied(deliveryId)) {
                    return FcmMessageAction.Ignore
                }
                val paneId = data["paneId"]?.trim()?.takeIf { it.isNotBlank() }
                val seq = data["seq"]?.trim()?.toLongOrNull() ?: 0L
                val syncUpdatedAt = data["syncUpdatedAt"]?.trim().orEmpty()
                if (paneId != null && syncUpdatedAt.isNotBlank()) {
                    val expected = buildSyncMarker(seq, syncUpdatedAt)
                    if (lastAppliedMarkerLookup(paneId) == expected) {
                        return FcmMessageAction.Ignore
                    }
                }
                val reason = data["reason"]?.trim().orEmpty()
                val debounceMs = data["debounceMs"]?.trim()?.toLongOrNull() ?: 0L
                val immediate = reason == "manual_sync" || debounceMs <= 0L
                FcmMessageAction.WakeSurfaceSync(
                    paneId = paneId,
                    debounceMs = if (immediate) 0L else clampDebounceMs(debounceMs),
                    immediate = immediate,
                )
            }
            "trust_grant_revoked" -> {
                val grantId = data["grantId"]?.trim().orEmpty()
                if (grantId.isBlank()) FcmMessageAction.Ignore else FcmMessageAction.RevokeGrant(grantId)
            }
            "sticky_note_received" -> {
                val noteId = data["noteId"]?.trim().orEmpty()
                if (noteId.isBlank()) {
                    FcmMessageAction.Ignore
                } else {
                    FcmMessageAction.FetchStickyNote(noteId)
                }
            }
            else -> FcmMessageAction.Ignore
        }
    }

    /**
     * Checks whether a UTC ISO-8601 `expiresAt` timestamp has already passed.
     */
    fun isDeliveryExpired(expiresAtIso: String?, nowEpochMs: Long): Boolean {
        val epoch = IsoTimeParser.parseUtcEpochMs(expiresAtIso) ?: return false
        return epoch <= nowEpochMs
    }

    /**
     * Detects image container format from the first 12+ header bytes (`jpeg`, `png`, `webp`, or `null`).
     */
    fun detectImageFormat(header: ByteArray, length: Int = header.size): String? {
        if (length < 4 || header.size < 4) return null
        if (header[0] == 0x89.toByte() && header[1] == 0x50.toByte() && header[2] == 0x4E.toByte() && header[3] == 0x47.toByte()) {
            return "png"
        }
        if (header[0] == 0xFF.toByte() && header[1] == 0xD8.toByte() && header[2] == 0xFF.toByte()) {
            return "jpeg"
        }
        if (length >= 12 && header.size >= 12 &&
            header[0] == 'R'.code.toByte() && header[1] == 'I'.code.toByte() &&
            header[2] == 'F'.code.toByte() && header[3] == 'F'.code.toByte() &&
            header[8] == 'W'.code.toByte() && header[9] == 'E'.code.toByte() &&
            header[10] == 'B'.code.toByte() && header[11] == 'P'.code.toByte()
        ) {
            return "webp"
        }
        return null
    }

    /**
     * Selects Android `WallpaperManager.setStream()` for JPEG/PNG files (avoiding decoding 4K
     * bitmaps into worker RAM), while routing WebP or invalid-dimension inputs to the
     * `inSampleSize`-downsampled `setBitmap()` fallback (Android `setStream()` officially supports
     * JPEG and PNG streams; WebP streams can fail on several Android versions/OEMs).
     */
    fun chooseWallpaperApplyStrategy(
        format: String?,
        srcWidth: Int,
        srcHeight: Int,
    ): WallpaperApplyStrategy {
        if ((format == "jpeg" || format == "png") && srcWidth > 0 && srcHeight > 0) {
            return WallpaperApplyStrategy.USE_STREAM
        }
        return WallpaperApplyStrategy.USE_DOWNSAMPLED_BITMAP
    }

    /**
     * Computes a power-of-two `BitmapFactory.Options.inSampleSize` so decoded bitmaps never
     * exceed target display bounds inside memory-constrained background workers.
     */
    fun computeDecodeInSampleSize(
        srcWidth: Int,
        srcHeight: Int,
        maxDimensionPx: Int,
    ): Int {
        val safeMax = max(256, maxDimensionPx)
        val largest = max(srcWidth, srcHeight)
        if (largest <= safeMax) return 1
        var sample = 1
        while (largest / (sample * 2) >= safeMax) {
            sample *= 2
        }
        return sample
    }

    /**
     * True when a `SurfaceRenderDocument` is an unmodified photo (no strokes/text/stickers/images,
     * no color/fisheye filter, no rotation/flip/sub-crop) so Android can stream the cached JPEG/PNG
     * straight into `WallpaperManager.setStream()` without allocating a full-screen Canvas bitmap.
     */
    fun isPureDirectPhotoSurface(doc: SurfaceRenderDocument): Boolean {
        if (doc.background.assetId.isNullOrBlank()) return false
        if (doc.objects.any { !it.deleted }) return false
        val filter = doc.background.filter
        if (filter != null && !filter.isIdentity()) return false
        val crop = doc.background.crop
        if (crop != null) {
            val normRot = (((crop.rotation.roundToInt()) % 360) + 360) % 360
            if (normRot != 0 || crop.flipX) return false
            if (crop.x > 0.005f || crop.y > 0.005f || crop.width < 0.995f || crop.height < 0.995f) {
                return false
            }
        }
        return true
    }

    /**
     * Combines system bar / cutout insets with soft keyboard (IME) insets so that
     * edge-to-edge Android activities always shrink cleanly above the keyboard without
     * hiding Studio text formatting controls or double-padding navigation bars.
     */
    fun computeRootContentInsets(
        sysLeft: Int,
        sysTop: Int,
        sysRight: Int,
        sysBottom: Int,
        imeBottom: Int,
    ): RootContentInsets {
        val safeLeft = sysLeft.coerceAtLeast(0)
        val safeTop = sysTop.coerceAtLeast(0)
        val safeRight = sysRight.coerceAtLeast(0)
        val safeSysBottom = sysBottom.coerceAtLeast(0)
        val safeImeBottom = imeBottom.coerceAtLeast(0)
        val effectiveBottom = maxOf(safeSysBottom, safeImeBottom)
        val imeHeightPx = (safeImeBottom - safeSysBottom).coerceAtLeast(0)
        return RootContentInsets(
            left = safeLeft,
            top = safeTop,
            right = safeRight,
            bottom = effectiveBottom,
            imeVisible = imeHeightPx > 0,
            imeHeightPx = imeHeightPx,
        )
    }

    /**
     * Unified LAN + Internet background service lifecycle policy:
     * - When both the Android app (google-services.json + token) AND the Pane server confirm FCM is active,
     *   no foreground LAN WebSocket service is needed — FCM wakes WorkManager directly with near-zero battery.
     * - When running on local LAN or before Firebase credentials are configured, keep the LAN foreground
     *   service active automatically when >= 1 friend has an active trust grant (unless user opted out).
     */
    fun shouldRunLanForegroundService(
        serverUrl: String?,
        activeGrantCount: Int,
        hasFcmToken: Boolean,
        serverFcmConfigured: Boolean,
        userOptedOut: Boolean,
        allowDebugLanCleartext: Boolean = isTestOrDebugBuild,
    ): Boolean {
        if (activeGrantCount <= 0 || userOptedOut || serverUrl.isNullOrBlank()) return false
        if (!isAllowedServerUrl(serverUrl, allowDebugLanCleartext)) return false
        if (hasFcmToken && serverFcmConfigured) return false
        return true
    }

    /**
     * Authorizes a remote surface update against the device's local persistent one-time trust grants.
     * Mirrors Phase A `canRemoteUpdateDevice` so revoked/paused/pending grants are NEVER applied locally.
     */
    fun isPendingEntryAuthorized(
        entry: PendingSyncEntry,
        localDeviceId: String,
        grants: List<LocalTrustGrant>,
    ): LocalTrustGrant? {
        if (localDeviceId.isBlank() || entry.paneId.isBlank()) return null
        val matched = grants.firstOrNull { g ->
            g.id == entry.grantId &&
                g.deviceId == localDeviceId &&
                g.status == "active" &&
                (g.linkedPaneId == null || g.linkedPaneId == entry.paneId)
        } ?: return null

        val canApplySomething =
            (entry.allowWallpaper && matched.allowWallpaper) ||
                (entry.allowHomeStickies && matched.allowHomeStickies)
        return if (canApplySomething) matched else null
    }

    /**
     * Computes sharp, aspect-matched widget bitmap dimensions that stay well under
     * Android's 1 MB Binder IPC transaction limit (preventing TransactionTooLargeException).
     */
    fun computeWidgetBitmapSize(
        widthDp: Int,
        heightDp: Int,
        density: Float,
        maxPixels: Int = MAX_WIDGET_BITMAP_PIXELS,
    ): Pair<Int, Int> {
        val safeW = max(110, widthDp)
        val safeH = max(110, heightDp)
        val safeDensity = density.coerceIn(1f, 3.5f)
        var pxW = (safeW * safeDensity).roundToInt().coerceAtLeast(240)
        var pxH = (safeH * safeDensity).roundToInt().coerceAtLeast(240)

        val pixels = pxW.toLong() * pxH.toLong()
        if (pixels > maxPixels) {
            val scale = sqrt(maxPixels.toDouble() / pixels.toDouble())
            pxW = max(180, (pxW * scale).roundToInt())
            pxH = max(180, (pxH * scale).roundToInt())
        }
        return pxW to pxH
    }

    val isTestOrDebugBuild: Boolean
        get() = BuildConfig.DEBUG || BuildConfig.APPLICATION_ID.endsWith(".test")

    private val INVISIBLE_URL_CHARS = Regex("[\\u200B-\\u200F\\u2060\\uFEFF]")

    private fun isRfc1918OrLoopbackIpv4(host: String): Boolean {
        val parts = host.split('.')
        if (parts.size != 4) return false
        val octets = parts.mapNotNull { it.toIntOrNull() }
        if (octets.size != 4 || octets.any { it !in 0..255 }) return false
        return octets[0] == 10 ||
            octets[0] == 127 ||
            (octets[0] == 192 && octets[1] == 168) ||
            (octets[0] == 172 && octets[1] in 16..31)
    }

    /**
     * Enforces strict transport security policy (F-05):
     * - Release builds (`allowDebugLanCleartext = false`): strictly requires `https://` and rejects ALL `http://`.
     * - Debug/test builds (`allowDebugLanCleartext = true`): permits `https://` for any valid host, and `http://` ONLY
     *   for loopback (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`), RFC 1918 private LAN addresses
     *   (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), IPv4-mapped IPv6 equivalents (`[::ffff:192.168.x.x]`),
     *   or `.local` mDNS names. Public cleartext HTTP is always rejected in every build type.
     */
    fun isAllowedServerUrl(
        rawUrl: String,
        allowDebugLanCleartext: Boolean = isTestOrDebugBuild,
    ): Boolean {
        val trimmed = INVISIBLE_URL_CHARS.replace(rawUrl, "").trim()
        if (trimmed.isEmpty()) return false
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return false
        }
        val scheme = uri.scheme?.lowercase() ?: return false
        if (!uri.rawUserInfo.isNullOrEmpty()) return false
        val rawHost = (
            uri.host ?: uri.rawAuthority?.let { auth ->
                if (auth.contains('@')) return false
                if (auth.startsWith("[")) {
                    val end = auth.indexOf(']')
                    if (end > 1) auth.substring(0, end + 1) else null
                } else {
                    auth.substringBefore(':')
                }
            }
            )?.lowercase() ?: return false
        val host = rawHost.trimEnd('.')
        if (host.isEmpty()) return false
        if (scheme == "https") return true
        if (scheme != "http" || !allowDebugLanCleartext) return false

        if (
            host == "localhost" ||
            host.endsWith(".localhost") ||
            host == "10.0.2.2" ||
            host == "::1" ||
            host == "[::1]" ||
            host.endsWith(".local")
        ) {
            return true
        }
        if (isRfc1918OrLoopbackIpv4(host)) {
            return true
        }
        val unbracketed = if (host.startsWith("[") && host.endsWith("]")) {
            host.substring(1, host.length - 1)
        } else {
            host
        }
        if (unbracketed == "::1" || unbracketed == "0:0:0:0:0:0:0:1") {
            return true
        }
        if (unbracketed.startsWith("::ffff:")) {
            val mapped = unbracketed.removePrefix("::ffff:")
            if (isRfc1918OrLoopbackIpv4(mapped)) return true
            // Handle hex IPv4-mapped form produced by URL normalizers (e.g. ::ffff:c0a8:302 -> 192.168.3.2)
            val hexParts = mapped.split(':')
            if (hexParts.size == 2) {
                val hi = hexParts[0].toIntOrNull(16)
                val lo = hexParts[1].toIntOrNull(16)
                if (hi != null && lo != null && hi in 0..0xFFFF && lo in 0..0xFFFF) {
                    val v4 = "${(hi ushr 8) and 0xFF}.${hi and 0xFF}.${(lo ushr 8) and 0xFF}.${lo and 0xFF}"
                    return isRfc1918OrLoopbackIpv4(v4)
                }
            }
        }
        return false
    }

    /**
     * Pins refresh/logout requests strictly to the stored session's canonical origin so a
     * WebView caller can NEVER redirect Keystore-held `refreshToken` to a foreign HTTPS server.
     * - If `storedServerUrl` is present and `candidateOverride` disagrees (by origin), returns `null`.
     * - Only allows `candidateOverride` when `storedServerUrl` is blank, and still enforces
     *   `isAllowedServerUrl(...)`.
     */
    fun resolvePinnedSessionServerUrl(
        storedServerUrl: String?,
        candidateOverride: String?,
        allowDebugLanCleartext: Boolean = isTestOrDebugBuild,
    ): String? {
        val stored = storedServerUrl?.trim()?.trimEnd('/')?.takeIf { it.isNotBlank() }
        val override = candidateOverride?.trim()?.trimEnd('/')?.takeIf { it.isNotBlank() }
        if (stored != null) {
            if (override != null && !override.equals(stored, ignoreCase = true)) {
                return null
            }
            return stored.takeIf { isAllowedServerUrl(it, allowDebugLanCleartext) }
        }
        return override?.takeIf { isAllowedServerUrl(it, allowDebugLanCleartext) }
    }

    fun aspectRatioFloat(aspectRatio: String): Float = when (aspectRatio) {
        "9:16" -> 9f / 16f
        "16:9" -> 16f / 9f
        "4:5" -> 4f / 5f
        "3:4" -> 3f / 4f
        "1:1" -> 1f
        else -> 9f / 16f
    }

    fun parseColorArgb(cssColor: String, fallback: Int = 0xFF141517.toInt()): Int {
        val s = cssColor.trim()
        if (s.startsWith("#")) {
            val hex = s.substring(1)
            return try {
                when (hex.length) {
                    3 -> {
                        val r = "${hex[0]}${hex[0]}".toInt(16)
                        val g = "${hex[1]}${hex[1]}".toInt(16)
                        val b = "${hex[2]}${hex[2]}".toInt(16)
                        (0xFF shl 24) or (r shl 16) or (g shl 8) or b
                    }
                    6 -> (0xFF shl 24) or hex.toInt(16)
                    // R-05: CSS 8-digit hex is #RRGGBBAA (NOT Android #AARRGGBB)!
                    8 -> {
                        val rgba = hex.toLong(16)
                        val r = ((rgba shr 24) and 0xFF).toInt()
                        val g = ((rgba shr 16) and 0xFF).toInt()
                        val b = ((rgba shr 8) and 0xFF).toInt()
                        val a = (rgba and 0xFF).toInt()
                        (a shl 24) or (r shl 16) or (g shl 8) or b
                    }
                    else -> fallback
                }
            } catch (_: Exception) {
                fallback
            }
        }
        if (s.startsWith("rgba(", ignoreCase = true) && s.endsWith(")")) {
            val inner = s.substring(5, s.length - 1).split(',').map { it.trim() }
            if (inner.size == 4) {
                val r = inner[0].toIntOrNull()?.coerceIn(0, 255) ?: return fallback
                val g = inner[1].toIntOrNull()?.coerceIn(0, 255) ?: return fallback
                val b = inner[2].toIntOrNull()?.coerceIn(0, 255) ?: return fallback
                val aFloat = inner[3].toFloatOrNull()?.coerceIn(0f, 1f) ?: 1f
                val a = (aFloat * 255f).roundToInt().coerceIn(0, 255)
                return (a shl 24) or (r shl 16) or (g shl 8) or b
            }
        }
        if (s.startsWith("rgb(", ignoreCase = true) && s.endsWith(")")) {
            val inner = s.substring(4, s.length - 1).split(',').map { it.trim() }
            if (inner.size == 3) {
                val r = inner[0].toIntOrNull()?.coerceIn(0, 255) ?: return fallback
                val g = inner[1].toIntOrNull()?.coerceIn(0, 255) ?: return fallback
                val b = inner[2].toIntOrNull()?.coerceIn(0, 255) ?: return fallback
                return (0xFF shl 24) or (r shl 16) or (g shl 8) or b
            }
        }
        return fallback
    }

    fun applyAlpha(argb: Int, alphaFraction: Float): Int {
        val baseA = (argb ushr 24) and 0xFF
        val scaledA = (baseA * alphaFraction.coerceIn(0f, 1f)).roundToInt().coerceIn(0, 255)
        return (scaledA shl 24) or (argb and 0x00FFFFFF)
    }

    /**
     * A-04: Normalizes wallpaper targets across apply and revert pipelines so `"desktop"` or empty
     * targets map consistently to Home + Lock (never returning `false`/`false` and looping forever).
     */
    fun resolveRestoreTargets(
        target: String?,
        homeApplied: Boolean,
        lockApplied: Boolean,
    ): Pair<Boolean, Boolean> {
        val norm = target?.trim()?.lowercase().orEmpty().ifBlank { "both" }
        val allowHome = norm != "lock"
        val allowLock = norm != "home"
        var restoreHome = homeApplied && allowHome
        var restoreLock = lockApplied && allowLock
        if (!restoreHome && !restoreLock) {
            restoreHome = allowHome
            restoreLock = allowLock
        }
        return restoreHome to restoreLock
    }

    const val FISHEYE_POWER_FACTOR = 2.4

    /**
     * Pure version-safe decision engine for local scheduled 24h wallpaper reverts.
     * Prevents stale WorkManager jobs from ever overwriting a newer temporary wallpaper
     * or a recipient's explicit Keep Permanent choice.
     */
    fun evaluateTempRevertDecision(
        active: ActiveTempWallpaperState?,
        expectedTempId: String?,
        expectedVersion: Long,
        nowEpochMs: Long,
        forceImmediate: Boolean = false,
    ): TempRevertDecision {
        if (active == null) return TempRevertDecision.SKIP_NO_ACTIVE
        if (active.keptPermanent) return TempRevertDecision.SKIP_KEPT_PERMANENT
        if (!expectedTempId.isNullOrBlank() && active.id != expectedTempId) {
            return TempRevertDecision.SKIP_STALE_VERSION
        }
        if (expectedVersion > 0L && active.version > expectedVersion) {
            return TempRevertDecision.SKIP_STALE_VERSION
        }
        if (!forceImmediate && active.revertAtEpochMs > nowEpochMs + 1_000L) {
            return TempRevertDecision.SKIP_NOT_DUE_YET
        }
        return TempRevertDecision.PROCEED
    }

    /**
     * Stage 3 (Android 13+ / API 33+ safety):
     * Direct `WallpaperManager.getWallpaperFile()` reading is strictly restricted to API 24..32.
     * On Android 13 (API 33), `getWallpaperFile()` can silently return the OS default wallpaper;
     * on Android 14+ (API 34+), it throws `SecurityException`. Never attempt OS wallpaper reads on 33+.
     */
    fun canReadOsWallpaperSafely(sdkInt: Int): Boolean = sdkInt in 24..32

    /**
     * Stage 3: Evaluates per-screen `WallpaperManager.getWallpaperId(FLAG_SYSTEM / FLAG_LOCK)`
     * before restoring so if the recipient manually changed their Home Screen and/or Lock Screen
     * wallpaper during the temporary window, Pane NEVER overwrites their manual choice!
     */
    fun evaluatePerScreenRevertWithWallpaperIds(
        restoreHome: Boolean,
        restoreLock: Boolean,
        expectedHomeWallpaperId: Int?,
        currentHomeWallpaperId: Int?,
        expectedLockWallpaperId: Int?,
        currentLockWallpaperId: Int?,
    ): PerScreenRevertPlan {
        val homeUserChanged = restoreHome &&
            expectedHomeWallpaperId != null && expectedHomeWallpaperId > 0 &&
            currentHomeWallpaperId != null && currentHomeWallpaperId > 0 &&
            currentHomeWallpaperId != expectedHomeWallpaperId
        val lockUserChanged = restoreLock &&
            expectedLockWallpaperId != null && expectedLockWallpaperId > 0 &&
            currentLockWallpaperId != null && currentLockWallpaperId > 0 &&
            currentLockWallpaperId != expectedLockWallpaperId

        val shouldRestoreHome = restoreHome && !homeUserChanged
        val shouldRestoreLock = restoreLock && !lockUserChanged
        val skipAll = (restoreHome || restoreLock) && !shouldRestoreHome && !shouldRestoreLock

        return PerScreenRevertPlan(
            shouldRestoreHome = shouldRestoreHome,
            shouldRestoreLock = shouldRestoreLock,
            homeUserChanged = homeUserChanged,
            lockUserChanged = lockUserChanged,
            skipAllBecauseUserChanged = skipAll,
        )
    }

    /**
     * True when an active non-permanent temporary wallpaper is already at or past its deadline
     * and `rescheduleOrRunIfDue()` must trigger immediate execution rather than silently keeping
     * a delayed WorkManager entry.
     */
    fun shouldRunOverdueRevertImmediately(
        active: ActiveTempWallpaperState?,
        nowEpochMs: Long,
    ): Boolean =
        active != null && !active.keptPermanent && active.revertAtEpochMs > 0L && nowEpochMs >= active.revertAtEpochMs

    /**
     * API-24-safe UTC ISO-8601 formatter matching `IsoTimeParser`.
     */
    fun formatUtcEpochMs(epochMs: Long): String {
        val cal = Calendar.getInstance(TimeZone.getTimeZone("UTC"))
        cal.timeInMillis = epochMs
        return String.format(
            Locale.US,
            "%04d-%02d-%02dT%02d:%02d:%02d.%03dZ",
            cal.get(Calendar.YEAR),
            cal.get(Calendar.MONTH) + 1,
            cal.get(Calendar.DAY_OF_MONTH),
            cal.get(Calendar.HOUR_OF_DAY),
            cal.get(Calendar.MINUTE),
            cal.get(Calendar.SECOND),
            cal.get(Calendar.MILLISECOND),
        )
    }

    /**
     * Rules 1, 2, 3, 4, 5, 8: Pure decision engine resolving the recipient's verified original
     * wallpaper backup BEFORE applying any incoming temporary wallpaper on Android.
     * - While a temporary wallpaper is already active, LOCKS and reuses the pre-temporary original
     *   so sequential sends from multiple friends can NEVER turn a temp wallpaper into the original.
     * - If NO verified original image file exists on disk, refuses to apply (`canProceed = false`)
     *   so the recipient's real wallpaper is never overwritten without a guaranteed restore path.
     */
    fun resolveOriginalBaselineForIncomingTemp(
        existingActive: ActiveTempWallpaperState?,
        existingHomeValid: Boolean,
        existingLockValid: Boolean,
        incomingOriginalAssetId: String?,
        incomingOriginalVersion: Long,
        freshHomePath: String?,
        freshLockPath: String?,
    ): OriginalBaselineResolution {
        val hasLockedActive = existingActive != null && !existingActive.keptPermanent
        val userUpdatedOriginal = hasLockedActive &&
            incomingOriginalVersion > existingActive!!.originalWallpaperVersion &&
            !freshHomePath.isNullOrBlank()

        if (hasLockedActive && !userUpdatedOriginal) {
            val lockedHome = existingActive!!.localOriginalHomePath?.takeIf { existingHomeValid }
            val lockedLock = existingActive.localOriginalLockPath?.takeIf { existingLockValid }
            if (lockedHome != null || lockedLock != null) {
                return OriginalBaselineResolution(
                    canProceed = true,
                    originalAssetId = existingActive.originalAssetId ?: incomingOriginalAssetId,
                    originalWallpaperVersion = existingActive.originalWallpaperVersion,
                    localOriginalHomePath = lockedHome ?: lockedLock,
                    localOriginalLockPath = lockedLock ?: lockedHome,
                    reusedLockedBaseline = true,
                )
            }
            // Fallback to verified fresh asset only if it came from user's saved original asset
            if (!freshHomePath.isNullOrBlank() && !incomingOriginalAssetId.isNullOrBlank()) {
                return OriginalBaselineResolution(
                    canProceed = true,
                    originalAssetId = incomingOriginalAssetId,
                    originalWallpaperVersion = incomingOriginalVersion,
                    localOriginalHomePath = freshHomePath,
                    localOriginalLockPath = freshLockPath ?: freshHomePath,
                    reusedLockedBaseline = true,
                )
            }
            return OriginalBaselineResolution(
                canProceed = false,
                originalAssetId = existingActive.originalAssetId,
                originalWallpaperVersion = existingActive.originalWallpaperVersion,
                localOriginalHomePath = null,
                localOriginalLockPath = null,
                reusedLockedBaseline = true,
                blockReason = "Original wallpaper backup is missing on device — temporary wallpaper was held back to protect your original wallpaper.",
            )
        }

        val effHome = freshHomePath?.takeIf { it.isNotBlank() }
        val effLock = freshLockPath?.takeIf { it.isNotBlank() } ?: effHome
        if (effHome == null && effLock == null) {
            return OriginalBaselineResolution(
                canProceed = false,
                originalAssetId = incomingOriginalAssetId,
                originalWallpaperVersion = incomingOriginalVersion,
                localOriginalHomePath = null,
                localOriginalLockPath = null,
                reusedLockedBaseline = false,
                blockReason = "Original wallpaper backup is required before applying a 24-hour temporary wallpaper. Open Pane Settings → My Wallpaper to select your wallpaper first.",
            )
        }

        return OriginalBaselineResolution(
            canProceed = true,
            originalAssetId = incomingOriginalAssetId,
            originalWallpaperVersion = incomingOriginalVersion,
            localOriginalHomePath = effHome ?: effLock,
            localOriginalLockPath = effLock ?: effHome,
            reusedLockedBaseline = false,
        )
    }

    /**
     * Rules 8 & 10: Pure evaluation of separate Home Screen & Lock Screen restoration results
     * on Android — never fakes success if Home failed or OEM restricted Lock restoration.
     */
    fun evaluateSeparateHomeLockRevert(
        restoreHome: Boolean,
        homeResultId: Int,
        homeError: String?,
        restoreLock: Boolean,
        lockResultId: Int,
        lockError: String?,
    ): SeparateRevertOutcome {
        val homeOk = restoreHome && homeError == null && homeResultId != 0
        val lockOk = restoreLock && lockError == null && lockResultId != 0

        if (restoreHome && !homeOk) {
            val detail = homeError ?: "WallpaperManager.setBitmap(FLAG_SYSTEM) returned 0"
            return SeparateRevertOutcome(
                overallReverted = false,
                homeRestored = false,
                lockRestored = lockOk,
                partialLockBlocked = false,
                errorMessage = "Failed restoring Home Screen original wallpaper: $detail",
            )
        }
        if (restoreLock && !restoreHome && !lockOk) {
            val detail = lockError ?: "WallpaperManager.setBitmap(FLAG_LOCK) returned 0"
            return SeparateRevertOutcome(
                overallReverted = false,
                homeRestored = false,
                lockRestored = false,
                partialLockBlocked = true,
                errorMessage = "Failed restoring Lock Screen original wallpaper: $detail",
            )
        }
        if (restoreHome && restoreLock && !lockOk) {
            val detail = lockError ?: "WallpaperManager.setBitmap(FLAG_LOCK) returned 0"
            return SeparateRevertOutcome(
                overallReverted = true,
                homeRestored = true,
                lockRestored = false,
                partialLockBlocked = true,
                errorMessage = "Home Screen original wallpaper restored; Lock Screen could not be restored by OS/OEM ($detail).",
            )
        }
        return SeparateRevertOutcome(
            overallReverted = homeOk || lockOk,
            homeRestored = homeOk,
            lockRestored = lockOk,
            partialLockBlocked = false,
            errorMessage = null,
        )
    }

    /**
     * Pure optical fisheye coordinate mapping (mirrors `packages/shared/src/fisheye.ts` 1:1).
     * Returns Triple(srcX, srcY, vignette).
     */
    fun mapFisheyeDestToSource(
        x: Float,
        y: Float,
        width: Int,
        height: Int,
        strength: Float,
    ): Triple<Float, Float, Float> {
        val s = strength.coerceIn(0f, 1f)
        if (s <= 0.005f || width <= 1 || height <= 1) {
            return Triple(x, y, 1f)
        }
        val cx = (width - 1) * 0.5f
        val cy = (height - 1) * 0.5f
        val maxR = max(1.0, kotlin.math.hypot(cx.toDouble(), cy.toDouble()))
        val dx = (x - cx).toDouble()
        val dy = (y - cy).toDouble()
        val r = min(1.0, kotlin.math.hypot(dx, dy) / maxR)
        val scale = if (r > 1e-6) Math.pow(r, FISHEYE_POWER_FACTOR * s.toDouble()) else 0.0
        val srcX = (cx + dx * scale).toFloat().coerceIn(0f, (width - 1).toFloat())
        val srcY = (cy + dy * scale).toFloat().coerceIn(0f, (height - 1).toFloat())
        val vig = if (s > 0.35f && r > 0.72) {
            val rim = (r - 0.72) / 0.28
            (1.0 - min(0.42, (s - 0.35) * 0.62 * rim * rim)).toFloat()
        } else {
            1f
        }
        return Triple(srcX, srcY, vig)
    }

    data class StaticCropBounds(
        val left: Int,
        val top: Int,
        val width: Int,
        val height: Int,
    )

    /**
     * DEL 8: Computes an exact center-crop rectangle within a source image so the output matches
     * the device's single-screen portrait display aspect ratio with zero horizontal scroll overhang.
     */
    fun computeStaticWallpaperCenterCrop(
        srcWidth: Int,
        srcHeight: Int,
        targetWidth: Int,
        targetHeight: Int,
    ): StaticCropBounds {
        val sw = max(1, srcWidth)
        val sh = max(1, srcHeight)
        val tw = max(1, targetWidth)
        val th = max(1, targetHeight)

        val srcRatio = sw.toFloat() / sh.toFloat()
        val dstRatio = tw.toFloat() / th.toFloat()
        if (kotlin.math.abs(srcRatio - dstRatio) < 0.005f) {
            return StaticCropBounds(0, 0, sw, sh)
        }
        return if (srcRatio > dstRatio) {
            val cropW = max(1, min(sw, (sh * dstRatio).roundToInt()))
            val left = max(0, (sw - cropW) / 2)
            StaticCropBounds(left, 0, cropW, sh)
        } else {
            val cropH = max(1, min(sh, (sw / dstRatio).roundToInt()))
            val top = max(0, (sh - cropH) / 2)
            StaticCropBounds(0, top, sw, cropH)
        }
    }

    fun clampPositive(value: Float, minVal: Float): Float = max(minVal, value)
    fun clampRange(value: Float, low: Float, high: Float): Float = min(high, max(low, value))
}

enum class AndroidBackAction {
    CONSUMED_IN_APP,
    SHOW_EXIT_HINT,
    EXIT_APP,
}

/**
 * Pure decision engine for Android system/gesture back handling across WebView navigation.
 * - `"handled"` -> in-app modal, submenu, Studio, or secondary view stepped back cleanly.
 * - `"at_root"` -> user is already on the root Home screen: first press shows a short exit hint,
 *   second press within `exitWindowMs` exits cleanly so accidental closes never happen.
 * - Unloaded/unhandled fallback -> delegates to system back.
 */
object PaneBackNavigationPolicy {
    const val DEFAULT_EXIT_WINDOW_MS = 2_000L

    fun normalizeJsBackResult(rawResult: String?): String {
        return rawResult
            ?.trim()
            ?.removeSurrounding("\"")
            ?.trim()
            ?.lowercase()
            .orEmpty()
    }

    fun decide(
        rawJsResult: String?,
        nowElapsedMs: Long,
        lastRootPressElapsedMs: Long,
        exitWindowMs: Long = DEFAULT_EXIT_WINDOW_MS,
    ): AndroidBackAction {
        return when (normalizeJsBackResult(rawJsResult)) {
            "handled" -> AndroidBackAction.CONSUMED_IN_APP
            "at_root" -> {
                val delta = nowElapsedMs - lastRootPressElapsedMs
                if (lastRootPressElapsedMs > 0L && delta in 0L..exitWindowMs) {
                    AndroidBackAction.EXIT_APP
                } else {
                    AndroidBackAction.SHOW_EXIT_HINT
                }
            }
            else -> AndroidBackAction.EXIT_APP
        }
    }
}
