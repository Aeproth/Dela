# Test Report — Pane (Single-Step Friend Approval, Friend Wallpaper Avatars, Request Badges & Keyboard-Safe Studio Text Editor)

Last updated: 2026-12-09  
Host environment: Windows 11 x64 (`NT 10.0.26300`), Node.js `v26.14.0`, Rust/Cargo `1.100.1` (`aarch64-linux-android` + Windows MSVC), Eclipse Temurin JDK `21.0.13.1 LTS`, Android SDK (`platform-tools`, `platforms;android-37.0`, `build-tools;35.0.0`), Android NDK `27.2.12479018`, Gradle `9.9.2` / AGP `9.5.2` / Kotlin `2.2.10` / Jetpack WorkManager `2.12.0`.

---

## 1. Automated Verification Summary (2026-12-09 — Post Final Edits)

All suites below were executed **after all final code edits**, with production port `4000`, `apps/server/data/` (`pane.db` `2026-12-04 17:53:25`), `target/release/pane-desktop.exe` (`2026-12-06 23:37:50`), running release desktop processes (`PID 3500, 10824, 23560, 27028, 28528, 29516, 33060`), HKCU Run `"Pane"`, Firebase credentials, and the active Cloudflare Tunnel completely untouched.

| Suite / Verification | Exact Command | Before | After | Failed | Scope Verified |
|---|---|---:|---:|---:|---|
| **Workspace Build & Leak Check** | `npm.cmd run build` + `build-android-test.ps1 -Offline` | PASS | **PASS** | 0 | Compiled `@pane/shared`, `@pane/server`, Vite `dist/assets/index-D2J7s_78.js` (`643.74 kB`, `0` localhost/tunnel leaks) |
| **Workspace Typecheck** | `npm.cmd run typecheck` | PASS | **PASS** | 0 | Strict TypeScript across `@pane/shared`, `@pane/server`, `@pane/client` |
| **Shared Unit Tests** | `npm.cmd test --workspace=@pane/shared` | 10 | **10** | 0 | 5 files: updated `permissions.test.ts` (no legacy `'pending'` grant status), canvas reducer, undo manager, surface spec, optical Fisheye & 24h countdown |
| **Server Integration, Security & E2E** | `npm.cmd test --workspace=@pane/server` | 87 | **90** | 0 | 27 files: all 26 prior suites updated to single-step mutual approval + **new `friend-ux-permissions-thumbnails-e2e.test.ts`** (friend request persistence & 409 duplicate guard, immediate mutual sharing across pre-existing & newly registered devices + restarts, legacy `/request` & `/approve` 404, `sharp` 160x160 WebP thumbnail compression + ETag 304 + strict 403 for strangers/pending/unfriended/blocked + live `shared_wallpaper_updated` WS refresh, Pause vs Revoke vs Remove Friend + deterministic queued-update purge, offline reconnect + idempotencyKey deduplication) |
| **Client Unit & UI Tests** | `npm.cmd test --workspace=@pane/client` | 70 | **74** | 0 | 22 files: all 21 prior suites + **new `friend-avatars-badges-keyboard.test.tsx`** (`computeStudioKeyboardState` unit tests, Studio text editor keyboard open/close preserving font/color/size/alignment/dragged position + `preventDefault` mousedown focus lock, `UserAvatar` 404/decode fallback to deterministic initials, `MinimalHomeView` red request badge + live WS wallpaper avatar refresh, `FriendsView` distinct Pause/Revoke/Remove Friend controls) |
| **Rust Native Windows Tests** | `cargo test --lib --offline` | 27 | **27** | 0 | All desktop native tests (`windows_http`, `surface_renderer`, `windows_agent`, DPAPI `secure_store`, CSP, isolated `PaneTestSyncAgent` autostart) |
| **Android Kotlin JVM Tests** | `.\gradlew.bat :app:testUniversalDebugUnitTest --offline --no-daemon` | 30 | **31** | 0 | `PaneAndroidCoreTest`: updated legacy `trust_grant_pending` -> `FcmMessageAction.Ignore` + **new `computeRootContentInsetsPreservesSystemBarsAndLiftsRootAboveImeKeyboard`** |
| **Live Updated Port-4100 Server Probe** | `GET http://127.0.0.1:4100/api/health` | PASS | **PASS** | 0 | `200 OK`, `database: "connected"`, `fcmConfigured: false`, running freshly built `apps/server/dist/index.js` with migration `009` applied on `C:\Users\levi\.pane-test-env\data\pane.db` |
| **Production Non-Regression Probe** | `GET http://127.0.0.1:4000/api/health` + release EXE & PIDs | PASS | **PASS** | 0 | `200 OK`, `database: "connected"`, `fcmConfigured: true`; `target/release/pane-desktop.exe` untouched (`2026-12-06 23:37:50`, `13 235 200` B); `apps/server/data/pane.db` untouched (`2026-12-04 17:53:25`); release PIDs & HKCU Run `"Pane"` untouched |

**Automated Unit & Integration Totals:** **232 passed, 0 failed** (up from `224` baseline -> `+8` new regression tests).

---

## 2. Verified Rebuilt Test Artifacts (2026-12-09)

| Artifact | Path | Size (bytes) | SHA-256 | Verification |
|---|---|---:|---|---|
| **Android Test APK (side-by-side)** | `apps/client/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk` | `143 457 612` | `ecdd765c252628375e13706099ed0de66a0a2cfa9e7fef5865bb364c4c96635d` | `com.pane.app.test`, "Pane Test", `windowSoftInputMode=0x00000010` (`adjustResize`), 16 KB ELF (`0x4000`), `zipalign -c -P 16 4` OK, `apksigner verify` OK (`CN=Android Debug`), `0` prod Firebase strings, `0` JS bundle leaks |
| **Windows Debug Test EXE** | `apps/client/src-tauri/target/debug/pane-desktop.exe` | `18 892 800` | `ede961defbc24dc8d0f1c5c024322eb7f038df90fefd2f2311f954678d4f5643` | Built with `--features tauri/custom-protocol` (embeds latest Vite `dist`), includes independent headless `--sync-agent`, isolated `%LOCALAPPDATA%\PaneTest`, isolated HKCU Run `PaneTestSyncAgent`, defaults to `http://127.0.0.1:4100` |

---

## 3. Honest Disclosure — Physical Hardware Verification Still Required

Automated tests verified backend E2E, SQLite persistence/migrations, `sharp` WebP thumbnail generation/authorization, WebSocket broadcasts, React UI state, Rust desktop logic, and Android Kotlin inset math — **NOT physical touchscreen/IME rendering or real OS wallpaper application on OnePlus 9 / Windows 11**. Please verify on real hardware:

1. **Friend Requests & Single-Step Mutual Approval (OnePlus 9 + Windows 11):**
   - Send a friend request between two test accounts on `http://192.168.3.2:4100` / `http://127.0.0.1:4100`.
   - Confirm red count badge appears on the Friends icon, incoming card shows sender's profile image, display name, and `@username`, and pending request survives closing & reopening the app.
   - Accept once -> verify friend list updates immediately, badge clears, and sending a Pane works immediately in BOTH directions with **zero** second Allow/Decline prompt.
2. **Friend Circular Wallpaper Avatars:**
   - Confirm each accepted friend displays their latest active wallpaper inside the circular avatar on both OnePlus 9 and Windows 11 (and deterministic initials if no wallpaper is set).
   - Change a friend's wallpaper in Settings -> `My Wallpaper` (or send a temporary Pane) and confirm the friend's circular avatar refreshes automatically without restarting the app.
3. **Studio Text Editor with Real Android Keyboard (OnePlus 9, OxygenOS 14) & Windows 11:**
   - Open a friend's Pane -> tap Text tool -> tap `Add text`.
   - With the OnePlus 9 soft keyboard open, confirm the input (`"Type text…"`), `Done`, `Modern`/`Classic`/`Script`/`Typewriter`, alignment, backdrop pills, color swatches, `Size` slider, AND the photo + live text preview above remain visible and reachable.
   - Tap font/color/size while typing -> verify keyboard stays open and font, color, size, alignment, and dragged text position are preserved when closing and reopening the keyboard.
4. **Pause Sharing, Revoke Sharing, Remove Friend & Offline Reconnect:**
   - Queue a wallpaper while the recipient device is offline -> tap **Pause Sharing** or **Revoke** -> reconnect recipient and confirm queued wallpaper does NOT apply while friendship remains visible.
   - Resume/Allow sharing -> send again while offline -> reconnect -> confirm automatic single application (no duplicate apply) and persistence across app & device restarts.
