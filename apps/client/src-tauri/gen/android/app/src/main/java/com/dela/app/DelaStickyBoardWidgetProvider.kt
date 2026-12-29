package com.dela.app

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.os.Bundle
import android.view.View
import android.widget.RemoteViews
import kotlin.math.max

/**
 * Resizable Android Home Screen Sticky Board Widget (2x2, 4x2, 4x4+).
 *
 * Renders actual Phase B independent canvas objects (Post-it notes with title/text/theme/
 * pushpins/local doodles/images, independent photo objects, strokes, shapes, stickers, emojis)
 * via native Kotlin `DelaCanvasRenderer`, preserving exact position, size, rotation, colors,
 * and z-order — even when the main Dela app is completely closed or offline.
 */
class DelaStickyBoardWidgetProvider : AppWidgetProvider() {

    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        for (widgetId in appWidgetIds) {
            updateSingleWidget(context, appWidgetManager, widgetId, null)
        }
    }

    override fun onAppWidgetOptionsChanged(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetId: Int,
        newOptions: Bundle,
    ) {
        super.onAppWidgetOptionsChanged(context, appWidgetManager, appWidgetId, newOptions)
        updateSingleWidget(context, appWidgetManager, appWidgetId, newOptions)
    }

    override fun onEnabled(context: Context) {
        super.onEnabled(context)
        val store = DelaTrustStore(context)
        if (store.hasValidSession()) {
            DelaSyncWorker.scheduleDebouncedSync(context, delayMs = 0L, delaId = null, immediate = true)
        }
    }

    companion object {
        fun refreshAllWidgets(context: Context): Int {
            val appCtx = context.applicationContext
            val mgr = AppWidgetManager.getInstance(appCtx)
            val ids = mgr.getAppWidgetIds(
                ComponentName(appCtx, DelaStickyBoardWidgetProvider::class.java)
            )
            for (widgetId in ids) {
                updateSingleWidget(appCtx, mgr, widgetId, null)
            }
            return ids.size
        }

        fun getWidgetCount(context: Context): Int {
            val appCtx = context.applicationContext
            val mgr = AppWidgetManager.getInstance(appCtx)
            return mgr.getAppWidgetIds(
                ComponentName(appCtx, DelaStickyBoardWidgetProvider::class.java)
            ).size
        }

        private fun updateSingleWidget(
            context: Context,
            appWidgetManager: AppWidgetManager,
            appWidgetId: Int,
            explicitOptions: Bundle?,
        ) {
            val views = RemoteViews(context.packageName, R.layout.widget_dela_sticky_board)
            views.setOnClickPendingIntent(
                R.id.widget_root,
                DelaNotificationHelper.buildOpenAppIntent(context),
            )

            val store = DelaTrustStore(context)
            val rawSurface = store.loadWidgetSurfaceJson()
            if (rawSurface.isNullOrBlank()) {
                views.setViewVisibility(R.id.widget_board_image, View.GONE)
                views.setViewVisibility(R.id.widget_empty_container, View.VISIBLE)
                appWidgetManager.updateAppWidget(appWidgetId, views)
                return
            }

            try {
                val doc = SurfaceDocumentParser.parseSurfaceDocument(rawSurface)
                val opts = explicitOptions ?: appWidgetManager.getAppWidgetOptions(appWidgetId)
                val widthDp = opts.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 260).coerceAtLeast(110)
                val heightDp = opts.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 160).coerceAtLeast(110)
                val density = context.resources.displayMetrics.density

                val (pxW, pxH) = DelaPolicy.computeWidgetBitmapSize(widthDp, heightDp, density)
                val assets = store.loadAssetsMap(doc.referencedAssetIds, maxDimensionPx = max(pxW, pxH))

                val rendered = DelaCanvasRenderer.renderStickyBoardWidget(doc, pxW, pxH, assets)
                try {
                    views.setImageViewBitmap(R.id.widget_board_image, rendered)
                    views.setViewVisibility(R.id.widget_board_image, View.VISIBLE)
                    views.setViewVisibility(R.id.widget_empty_container, View.GONE)
                    appWidgetManager.updateAppWidget(appWidgetId, views)
                } finally {
                    assets.values.forEach { bmp ->
                        if (!bmp.isRecycled) bmp.recycle()
                    }
                    // RemoteViews copies the bitmap during Binder serialization inside updateAppWidget
                    if (!rendered.isRecycled) rendered.recycle()
                }
            } catch (_: Exception) {
                views.setViewVisibility(R.id.widget_board_image, View.GONE)
                views.setViewVisibility(R.id.widget_empty_container, View.VISIBLE)
                appWidgetManager.updateAppWidget(appWidgetId, views)
            }
        }
    }
}
