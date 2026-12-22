# Project Status — Pane

Last updated: 2026-12-09

## Current Phase
**Single-Step Mutual Friend Approval (Legacy Second Prompt Removed), Optimized `sharp` WebP Friend Wallpaper Avatars, Incoming Friend Request Badges, Per-Friend Pause/Revoke vs. Remove Friend Controls with Deterministic Offline Queue Purging, and Keyboard-Safe Studio Text Editor (Android `adjustResize` + IME Insets + `visualViewport`) Complete (`232` Automated Tests Passing, Rebuilt Android `Pane Test` APK + Windows Test EXE, Live Updated Port-4100 Server) — READY FOR PHYSICAL TEST ROUND ON ONEPLUS 9 & WINDOWS 11.**

> Production isolation verified: active production server (`0.0.0.0:4000`, `fcmConfigured: true`), `apps/server/data/` (`pane.db*` `2026-12-04 17:53:25`, `uploads/`, `.jwt-secret`, `firebase-service-account.json`), production release binary `apps/client/src-tauri/target/release/pane-desktop.exe` (`2026-12-06 23:37:50`, `13 235 200` B), running release desktop instances (`PID 3500, 10824, 23560, 27028, 28528, 29516, 33060`), HKCU Run `"Pane"`, and active Cloudflare Quick Tunnel were **not modified or restarted**. `KEYSTORE_FILES_IN_REPO=0`.

### Newly Implemented Updates & Fixes (UI/UX, Friend System, Wallpaper Avatars & Keyboard-Safe Studio Text Editor — 2026-12-09)
1. **Single-Step Mutual Friend Approval & Removal of Legacy Two-Step Approval Flow:**
   - Added SQLite migration `009_friend_wallpaper_permissions` creating durable `friend_wallpaper_permissions (owner_user_id, friend_user_id, status, updated_at)` and migrating any legacy `'pending'` grants for accepted non-blocked friends to `'active'`.
   - Accepting a friend request (or redeeming an invite / mutual friend request) now automatically grants persistent bidirectional wallpaper-sharing permissions across existing and newly registered devices (`POST /api/devices/register` auto-provisions active friend grants).
   - Removed legacy `'pending'` status from `TrustGrantStatus`, removed `POST /api/trust-grants/request` & `POST /api/trust-grants/:id/approve` (404), removed legacy `trust_grant_pending` FCM pushes & Android `FetchPendingGrant`/`PanePendingGrantFetchWorker`, and removed legacy second Allow/Decline prompts from `MinimalHomeView`, `TrustedDevicesSection`, and `SendToFriendModal` — while keeping F-07 bound-pane and downgraded-role security strictly enforced.
2. **Per-Friend Pause vs. Revoke vs. Remove Friend & Deterministic Queued-Update Cleanup:**
   - Added `PATCH /api/friends/:friendUserId/wallpaper-permission` (`active | paused | revoked`) and clearly distinguished **Pause Sharing / Resume**, **Revoke / Allow Sharing**, and **Remove Friend** across `FriendsView` and `TrustedDevicesSection`.
   - Pausing or revoking immediately cancels undelivered queued `temporary_wallpapers` and clears pending `device_sync_state` rows for that pair, synchronizes changes live via WS (`trust_grant_updated`, `trust_grant_revoked`, `friend_event: 'permission_updated'`) and offline FCM revocations, and preserves idempotent delivery deduplication via `idempotencyKey`.
3. **Friend Circular Wallpaper Avatars (`sharp` Optimized WebP Thumbnails):**
   - Added `GET /api/friends/:friendUserId/wallpaper-thumbnail?size=160` (`wallpapers.ts`) generating `160x160` cover-cropped WebP thumbnails via `sharp` (LRU-cached, `ETag`/`304`, content-hash `?v=<sha256>` cache-busting), strictly gated to accepted non-blocked friends (`403` for strangers, pending requests, declined, removed, or blocked users).
   - Wired `wallpaperThumbUrl` into `GET /api/friends` (accepted friends only), `<UserAvatar imageUrl={...} />` with loading & `<img onError>` deterministic-initials fallback, and automatic live refresh on `shared_wallpaper_updated` WS events (`My Wallpaper` changes, temporary wallpaper apply/revert, and personal canvas background changes).
4. **Friend Requests & Notification Badges:**
   - Added red count badges showing pending incoming friend requests on the Friends button in `MinimalHomeView` and header in `FriendsView`, displaying sender's profile picture (`avatarUrl` / initials — never wallpaper), display name, and `@username`, with double-tap guards, live WS sync (`request_received` / `request_accepted` / `request_declined`), and persistence across restarts.
5. **Keyboard-Safe Studio Text Editor (Android & Windows):**
   - Fixed the 3-layer root cause where Android's soft keyboard covered `.studio-text-dock` on OnePlus 9: enabled `android:windowSoftInputMode="adjustResize"` in `AndroidManifest.xml`, updated `MainActivity.kt` `installSafeAreaInsets()` to combine `systemBars() | displayCutout()` with `WindowInsetsCompat.Type.ime()` (`PanePolicy.computeRootContentInsets`) and dispatch `pane:ime` events to WebView, and added `lib/keyboard-viewport.ts` (`useStudioKeyboardViewport`) + compact keyboard-open rules in `studio.css`/`global.css` + dynamic canvas scaling in `PaneStudioView.tsx`.
   - Shortened clipped text input placeholder to `"Type text…"`, set `enterKeyHint="done"`, and added `onMouseDown={(e) => e.preventDefault()}` on font/alignment/backdrop/color buttons so tapping formatting controls never dismisses the soft keyboard or loses selected font, color, size, alignment, or dragged `(x, y)` position.

### Prior Verified Updates (2026-12-07)
- Removed `"My Pane"` naming input on personal profile canvas (`PaneStudioView.tsx`), added live `profile_updated` broadcast, simplified Settings `My Wallpaper` + `Restore` + `Share`/`Pause` + stay-in-Settings `sessionStorage` stack, serialized cross-runtime auth token refreshes (`PaneSyncWorker.authRefreshLock` / `Local\PaneAuthRefreshMutex_Test`), and built the independent headless native Windows Background Sync Agent (`pane-desktop.exe --sync-agent`).

### Latest Verified Build Artifacts (2026-12-09)

| Artifact | Path | Size (bytes) | SHA-256 | Signing / Target |
|---|---|---:|---|---|
| **Android Test APK (side-by-side)** | `apps/client/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk` | `143 457 612` | `ecdd765c252628375e13706099ed0de66a0a2cfa9e7fef5865bb364c4c96635d` | Debug-signed (`com.pane.app.test`, "Pane Test", `windowSoftInputMode=adjustResize`, `targetSdk=37`, 16 KB `0x4000`, `zipalign -P 16`, `0` prod Firebase strings, `0` JS bundle leaks) |
| **Windows Test EXE (isolated)** | `apps/client/src-tauri/target/debug/pane-desktop.exe` | `18 892 800` | `ede961defbc24dc8d0f1c5c024322eb7f038df90fefd2f2311f954678d4f5643` | Debug build w/ embedded Vite `dist`, independent headless `--sync-agent`, isolated `%LOCALAPPDATA%\PaneTest` & `PaneTestSyncAgent` Run key, defaults to `http://127.0.0.1:4100` |
| **Previous Release Packages (2026-12-06)** | `app-universal-release.aab` / `Pane_0.1.0_x64_en-US.msi` / `Pane_0.1.0_x64-setup.exe` | — | See `TEST_REPORT.md` | Pre-update release builds — untouched; rebuild via `scripts/build-*-release.ps1` after physical QA on port `4100` |

### Automated Verification Totals (2026-12-09)
- **Typecheck & Build (`npm.cmd run build && npm.cmd run typecheck`):** PASS (`0` errors; `DIST_LEAK_MATCHES=0`)
- **`@pane/shared` (Vitest):** **10 / 10 passed** (`5` files)
- **`@pane/server` (Vitest):** **90 / 90 passed** (`27` files — incl. new `friend-ux-permissions-thumbnails-e2e.test.ts`)
- **`@pane/client` (Vitest):** **74 / 74 passed** (`22` files — incl. new `friend-avatars-badges-keyboard.test.tsx`)
- **Rust (`apps/client/src-tauri`, `cargo test --lib --offline`):** **27 / 27 passed** (`0` failed, `0` skipped)
- **Android Kotlin JVM (`PaneAndroidCoreTest`):** **31 / 31 passed** (`0` failed, `0` skipped — incl. `computeRootContentInsetsPreservesSystemBarsAndLiftsRootAboveImeKeyboard` & legacy `trust_grant_pending` ignored)
- **Grand Total Automated Tests:** **232 passed, 0 failed** (up from 224 baseline)
- **Live Updated Port-4100 Server (`http://127.0.0.1:4100` & `http://192.168.3.2:4100`):** PASS (`200 OK`, `database: "connected"`, `fcmConfigured: false`, migration `009` applied)
- **Untouched Production Port-4000 Server (`http://127.0.0.1:4000`):** PASS (`200 OK`, `database: "connected"`, `fcmConfigured: true`)

---

## Feature Status Matrix

Status legend:
- **Implemented and automatically tested** — Built and verified via automated tests and isolated server checks (not yet physically tested on OnePlus 9 / Windows 11 GUI).
- **Implemented and package-verified (physical QA pending)** — Compiled, packaged, and verified via automated tests; requires physical hardware QA.
- **Implemented but not tested / Blocked by platform limitations** — Restricted by target OS rules or requires external host OS/SDK.

| Feature / Platform | Status | Notes |
|---|---|---|
| Android System Back & Gesture Navigation Stack | **Implemented and automatically tested** | `PaneBackNavigationPolicy` (`29/29` Kotlin) + `navigation-back.ts` (`63/63` client); physical OnePlus 9 gesture/3-button back QA pending |
| Horizontal Swipeable Studio Toolbar, Compact Submenus, Clean Header & Always-Visible `Skicka Pane` | **Implemented and automatically tested** | `63/63` client tests; portrait/landscape touch ergonomics on OnePlus 9 pending physical QA |
| Instagram-Style Multitouch Pinch-to-Zoom, Two-Finger Pan & Precision Drawing | **Implemented and automatically tested** | Viewport math + pointer gesture + unzoomed export verified in `mobile-nav-studio-aurora-zoom.test.tsx`; real 2-finger screen feel on OnePlus 9 pending physical QA |
| Bidirectional Offline / Queued Delivery, Server Restart Durability & Stable Android Device ID | **Implemented and automatically tested** | `86/86` server tests incl. `offline-delivery-restart-e2e.test.ts`; physical OnePlus 9 offline/airplane-mode reconnect test pending |
| Aurora Default Theme + 5 Selectable Themes (Aurora, Dark, Light, Neon Pink, Sunset) | **Implemented and automatically tested** | Default on fresh & legacy passive installs; explicit user choice persists across restarts; status bar contrast synced |
| Windows Test Server Config & Stale-Session Auth Recovery | **Implemented and automatically tested** | Isolated `%LOCALAPPDATA%\PaneTest`, Rust `20/20` tests, debug HTTP LAN/loopback, release HTTPS-only |
| Universal Android OEM Camera (`PaneCameraProfiler` + OEM System Camera + Tuned Camera2 Review) | **Implemented and package-verified (physical QA pending)** | `29/29` Kotlin JVM tests; real OxygenOS 14 camera handoff & image quality require physical OnePlus 9 test |
| Static Single-Screen Android Wallpaper (`suggestDesiredDimensions` + `visibleCropHint`) | **Implemented and package-verified (physical QA pending)** | Center-crop & hint implemented; OEM launcher parallax override behavior must be observed on physical OnePlus 9 |
| Android Edge-to-Edge Safe Area Insets (`WindowInsetsCompat`) | **Implemented and package-verified (physical QA pending)** | Consumes `systemBars() or displayCutout()` at Activity root (zero double padding); visual check on OnePlus 9 cutout pending |
| Original Wallpaper Rules 1–10 & 24h Auto-Revert | **Implemented and automatically tested** | Preserved intact with zero regressions |
| **iOS / macOS / Linux** | **Implemented but not tested / Blocked by platform limitations** | iOS prohibits silent third-party wallpaper updates |
