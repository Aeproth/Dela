package com.dela.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat

/**
 * Native Android Notification channels, deduplicated sticky/wallpaper alerts,
 * and Android 14+-compliant persistent notification for the opt-in LAN sync service.
 */
object DelaNotificationHelper {
    const val CHANNEL_STICKY_NOTES = "dela_sticky_notes"
    const val CHANNEL_WALLPAPER_UPDATES = "dela_wallpaper_updates"
    const val CHANNEL_WALLPAPER_APPLIED = "dela_wallpaper_applied_v2"
    const val CHANNEL_SYNC_SERVICE = "dela_sync_service"
    const val FOREGROUND_SERVICE_NOTIFICATION_ID = 4401

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        nm.createNotificationChannel(
            NotificationChannel(
                CHANNEL_STICKY_NOTES,
                "Dela Sticky Notes",
                NotificationManager.IMPORTANCE_DEFAULT,
            ).apply {
                description = "Incoming handwritten and typed Sticky Notes from friends."
            }
        )

        nm.createNotificationChannel(
            NotificationChannel(
                CHANNEL_WALLPAPER_UPDATES,
                "Shared Wallpaper Updates (Legacy)",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "Legacy subtle wallpaper update alerts."
            }
        )

        // Dedicated IMPORTANCE_DEFAULT (quiet by default, visible in shade) channel so user-visible
        // wallpaper update notifications help preserve FCM high-priority reputation when
        // POST_NOTIFICATIONS is granted on Android 13+ (never assuming permission is granted).
        nm.createNotificationChannel(
            NotificationChannel(
                CHANNEL_WALLPAPER_APPLIED,
                "Wallpaper Updates",
                NotificationManager.IMPORTANCE_DEFAULT,
            ).apply {
                description = "Visible alerts when a friend updates or restores your wallpaper."
                setSound(null, null)
                enableVibration(false)
            }
        )

        nm.createNotificationChannel(
            NotificationChannel(
                CHANNEL_SYNC_SERVICE,
                "Dela LAN Background Sync",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "Keeps Dela connected over local Wi-Fi for automatic wallpaper and Sticky Board updates."
                setShowBadge(false)
            }
        )
    }

    fun hasNotificationPermission(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun buildOpenAppIntent(context: Context): PendingIntent {
        val launchIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        return PendingIntent.getActivity(context, 0, launchIntent, flags)
    }

    fun buildForegroundSyncNotification(context: Context, statusText: String): Notification {
        ensureChannels(context)
        return NotificationCompat.Builder(context, CHANNEL_SYNC_SERVICE)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("Dela · Background Sync")
            .setContentText(statusText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(buildOpenAppIntent(context))
            .build()
    }

    fun showNotification(
        context: Context,
        title: String,
        body: String,
        category: String,
        dedupKey: String? = null,
        previewBitmap: Bitmap? = null,
    ): Boolean {
        ensureChannels(context)
        if (!hasNotificationPermission(context)) {
            return false
        }

        val channelId = when (category) {
            "sticky" -> CHANNEL_STICKY_NOTES
            "wallpaper" -> CHANNEL_WALLPAPER_APPLIED
            else -> CHANNEL_STICKY_NOTES
        }

        val builder = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(true)
            .setContentIntent(buildOpenAppIntent(context))
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)

        if (previewBitmap != null && !previewBitmap.isRecycled) {
            builder.setLargeIcon(previewBitmap)
            builder.setStyle(
                NotificationCompat.BigPictureStyle()
                    .bigPicture(previewBitmap)
                    .setSummaryText(body)
            )
        } else {
            builder.setStyle(NotificationCompat.BigTextStyle().bigText(body))
        }

        val id = (dedupKey ?: "$category:$title:$body").hashCode() and 0x7FFFFFFF
        return try {
            NotificationManagerCompat.from(context).notify(id, builder.build())
            true
        } catch (_: SecurityException) {
            false
        }
    }
}
