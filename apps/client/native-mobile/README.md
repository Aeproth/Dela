# Pane Native Mobile Integrations

## Active Production Android Implementation (Phase C — Tauri v2 Mobile + Native Kotlin)

The compiled, active Android native implementation lives directly inside the Tauri v2 Android project at:
- `apps/client/src-tauri/gen/android/app/src/main/java/com/pane/app/`
  - `PaneAndroidPlugin.kt` — Tauri v2 `@TauriPlugin` bridge (`configureSyncSession`, `getSyncedTokens`, `syncTrustGrants`, `applyWallpaperBitmap`, `applyWallpaperSurface`, `refreshStickyWidget`, `setLanBackgroundService`, `triggerSyncNow`, `getAndroidSyncStatus`, `requestPinStickyWidget`, `openBatteryOptimizationSettings`, `requestNotificationPermission`, `showNotification`)
  - `PaneSurfaceModels.kt` — Canonical Phase B `SurfaceRenderDocument` v1 parser, `STICKY_THEME_PALETTE`, `STICKER_PRESETS`, trust-grant allowlist evaluator, LAN/HTTPS URL guard, Binder-safe widget sizing math
  - `PaneCanvasRenderer.kt` — Native `android.graphics.Canvas` renderer for all independent canvas objects (`sticky_note` with local doodles/pins/images, `image`, `stroke` across 5 brushes, `shape`, `text`, `emoji`, `sticker`) preserving position, size, rotation, colors, and z-order
  - `PaneWallpaperApplier.kt` — Native `WallpaperManager` (`FLAG_SYSTEM | FLAG_LOCK` with safe `FLAG_SYSTEM` fallback) using install-time `SET_WALLPAPER`
  - `PaneStickyBoardWidgetProvider.kt` — Resizable Home Screen Sticky Board `AppWidgetProvider` (2×2 / 4×2 / 4×4)
  - `PaneSyncWorker.kt` — Single unified `WorkManager` sync pipeline (`ExistingWorkPolicy.REPLACE`) with `forceApply` support, JWT refresh rotation & trust verification
  - `PaneLanSyncService.kt` — Opt-in Android 14+ `foregroundServiceType="dataSync"` LAN WebSocket listener + `PanePushBridge` (prepared for future FCM) + `PaneBootReceiver`
  - `PaneTrustStore.kt` — App-private persistence & asset disk cache
  - `PaneNotificationHelper.kt` — Channels, `BigPictureStyle`, deterministic dedup, Android 13+ permission safety
- Unit tests: `apps/client/src-tauri/gen/android/app/src/test/java/com/pane/app/PaneAndroidCoreTest.kt`

## Future iOS Placeholders

- `ios/` contains future iOS WidgetKit / App Intents reference skeletons (requires macOS + Xcode to build).
- Earlier unused Phase 4 Android sketch files (`android/PaneNotificationHelper.kt`, `android/PaneStickyWidgetProvider.kt`, `android/PaneWallpaperBridge.kt`) have been removed because they were superseded by the compiled Kotlin implementation under `apps/client/src-tauri/gen/android/`.
