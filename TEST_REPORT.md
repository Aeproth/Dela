# Test Report — Dela (Skeptical Full Audit, Phase B Background Delivery & 24h Revert Verification)

Last updated: 2026-12-23  
Host environment: Windows 11 x64 (`NT 10.0.26300`), Node.js `v26.14.0`, Rust/Cargo `1.100.1` (`aarch64-linux-android` + Windows MSVC), Eclipse Temurin JDK `21.0.13.1 LTS`, Android SDK (`platform-tools`, `platforms;android-37.0`, `build-tools;35.0.0`), Android NDK `27.2.12479018`, Gradle `9.9.2` / AGP `9.5.2` / Kotlin `2.2.10` / Jetpack WorkManager `2.12.0`.

---

## 0A. Skeptical Audit Repair Verification Summary (2026-12-23)

Executed after completing Batches 1–4 of skeptical audit defect repairs (Server/DB/GDPR/Push, Android Direct Boot & Sync Races, Windows Rust Vault/WebView2/Renderer, and Client Studio/Auth/Overlay):

| Suite / Verification | Exact Command | Before Repairs | After Repairs | Failed | Verification Type & Scope |
|---|---|---:|---:|---:|---|
| **Workspace Build & Leak Check** | `npm.cmd run build` + `DIST_LEAK_MATCHES` scan | PASS | **PASS** | 0 | Compiled `@dela/shared`, `@dela/server`, Vite `dist/assets/index-book8lHE.js` (`660.13 kB`, `DIST_LEAK_MATCHES=0`) |
| **Workspace Typecheck** | `npm.cmd run typecheck` | PASS | **PASS** | 0 | Strict TypeScript across `@dela/shared`, `@dela/server`, `@dela/client` |
| **Shared Unit Tests** | `npm.cmd test --workspace=@dela/shared` | 10 | **10** | 0 | 5 files passed |
| **Server Integration & Security Tests** | `npm.cmd test --workspace=@dela/server` | 108 | **111** | 0 | 33 files passed (+3 new tests in `test/skeptical-audit-repairs.test.ts`: pre-012 rotation lost-response, revoked device 403/token purge, allowWallpaper purge, phantom permanent clear, cross-user thumbnail privacy, GDPR `client_op_id` collision & `friend_removed` WS) |
| **Client Unit & UI Tests** | `npm.cmd test --workspace=@dela/client` | 81 | **86** | 0 | 25 files passed (+5 new tests in `src/test/skeptical-audit-client-repairs.test.tsx`: native `rotateStableLocalDeviceId`, `authedFetch` logout race & refresh stripping, wrapped `getObjectBounds`, `StickyOverlayWindow` stale cache/error handling, keyboard-safe Size slider) |
| **Windows Rust Library Tests** | `cargo test --lib --offline` | 28 | **29** | 0 | +1 new test `windows_refresh_includes_device_id_and_preserves_vault_on_http_400`; autostart test isolated to `DelaUnitTestAutostart_Isolated` |
| **Android Kotlin JVM Tests** | `.\gradlew.bat :app:testUniversalDebugUnitTest --rerun-tasks --offline --no-daemon` | 46 | **47** | 0 | Fresh non-cached run (`49 executed`), +1 new test `classifiesDirectBootAndTransientKeystore2ErrorsWithoutWipingTokensAndWrapsLongCaptions` |
| **Android Debug Test APK** | `scripts/build-android-test.ps1 -Offline` | PASS | **PASS** | 0 | `143 664 084` B, SHA-256 `153b95fbf3a7bd9798db8eb2bd3089ffdeeecbea96e2998c11df82f783eaaf5e`, 16 KB ELF, `zipalign -P 16`, `apksigner`, `0` prod Firebase strings |
| **Android R8-Minified Test APK** | `scripts/build-android-test.ps1 -Offline -Minified` | PASS | **PASS** | 0 | `137 351 252` B, SHA-256 `1c27366ced8692d04e1d39b32a99d828f1c74c9887917369dbf38937cf95dd52`, R8 Full Mode, 16 KB ELF, `zipalign -P 16`, `apksigner`, `0` prod Firebase strings |
| **Windows Test EXE** | `cargo build --features tauri/custom-protocol --offline` | PASS | **PASS** | 0 | `19 055 616` B, SHA-256 `2FE1FFB188B5400B00BFC2EB543135E039D1658AC794D1C4733A9858F5E08797`, isolated WebView2 data directory |
| **Live Port-4100 Server & Prod Isolation** | `GET http://127.0.0.1:4100/api/health` & `http://192.168.3.2:4100/api/health` | PASS | **PASS** | 0 | `200 OK` on both loopback and LAN, `database: "connected"`, `fcmConfigured: false`, `apnsConfigured: false`; prod DB (`2026-12-04 17:53:25`, `593 920` B) & prod EXE (`2026-12-06 23:37:50`, `13 235 200` B) untouched; `KEYSTORE_FILES_IN_REPO=0`; `DIST_LEAK_MATCHES=0` |

**Grand Total Automated Tests:** **283 passed, 0 failed, 0 skipped**.
**Warning on Legacy Script:** `scripts/verify-phase4-windows.mjs` still targets `target/release/dela-desktop.exe` and `%LOCALAPPDATA%\Dela` — do **not** run `npm run test:windows` while protecting production!

---

## 0. Phase B Verification Gate 3 Summary (2026-12-23)

Executed after completing all 3 stages of Phase B (Stage 1 Token Refresh & Vault, Stage 2 FCM/WorkManager/Guardrails/R8, Stage 3 Android 13+ Original Protection & Per-Screen 24h Revert):

| Suite / Verification | Exact Command | Before Phase B | After Phase B | Failed | Verification Type & Scope |
|---|---|---:|---:|---:|---|
| **Workspace Build & Leak Check** | `npm.cmd run build` + `build-android-test.ps1 -Offline` & `-Minified` | PASS | **PASS** | 0 | Compiled `@dela/shared`, `@dela/server`, Vite `dist/assets/index-CegHVRvq.js` (`654.69 kB`, `DIST_LEAK_MATCHES=0`) |
| **Workspace Typecheck** | `npm.cmd run typecheck` | PASS | **PASS** | 0 | Strict TypeScript across `@dela/shared`, `@dela/server`, `@dela/client` |
| **Shared Unit Tests** | `npm.cmd test --workspace=@dela/shared` | 10 | **10** | 0 | 5 files passed |
| **Server Integration & Security Tests** | `npm.cmd test --workspace=@dela/server` | 100 | **108** | 0 | 32 files passed (+8 new tests across `phase-b-stage1-token-refresh.test.ts`, `phase-b-stage2-fcm-guardrails.test.ts`, `phase-b-stage3-original-and-revert.test.ts`) |
| **Client Unit & UI Tests** | `npm.cmd test --workspace=@dela/client` | 77 | **81** | 0 | 24 files passed (+4 new tests in `phase-b-stage1-android-auth.test.tsx`) |
| **Windows Rust Library Tests** | `cargo test --lib --offline` | 28 | **28** | 0 | Confirmed zero regression in Windows DPAPI vault, renderer, and sync agent |
| **Android Kotlin JVM Tests** | `.\gradlew.bat :app:compileUniversalDebugKotlin :app:testUniversalDebugUnitTest --offline --no-daemon` | 37 | **46** | 0 | +9 new Phase B tests in `DelaAndroidCoreTest` |
| **Android Debug Test APK** | `scripts/build-android-test.ps1 -Offline` | PASS | **PASS** | 0 | `143 651 860` B, SHA-256 `4fc4a8a4c8adf59759e01dc9d9d9257faafa9663060106e00fe6b97feefe42d7`, `debuggable=true`, `DelaDebugFcmReceiver` present (absent in `src/main`), 16 KB ELF, `zipalign -P 16`, `apksigner`, zero prod Firebase strings |
| **Android R8-Minified Test APK** | `scripts/build-android-test.ps1 -Offline -Minified` | N/A | **PASS** | 0 | `137 322 644` B, SHA-256 `fdb6938d2f5e1f12db24f57d7f156f1e9caae6b834e233cc622bb52a87a093ea`, `debuggable=false`, R8 Full Mode (`isMinifyEnabled=true`), 16 KB ELF, `zipalign -P 16`, `apksigner`, `cleartextTrafficPermitted=true`, zero prod Firebase strings |
| **Windows Test EXE** | `cargo build --features tauri/custom-protocol --offline` | PASS | **PASS** | 0 | `19 031 040` B, SHA-256 `0364e72427c74e9f7a6d8e650d594688698454a696f5a63afe9b3dfdf629c6e3` |
| **Live Port-4100 Server & Prod Isolation** | `scripts/dela-test-env.ps1 -Action start` & `-Action status` | PASS | **PASS** | 0 | `200 OK` on `127.0.0.1:4100` & `192.168.3.2:4100`, `fcmConfigured: false`, migration `012_background_delivery_hardening` applied; `apps/server/data/dela.db` (`2026-12-04 17:53:25`, `593 920` B) & prod release EXE (`2026-12-06 23:37:50`, `13 235 200` B) untouched |

**Phase B Grand Total Automated Tests:** **273 passed, 0 failed, 0 skipped**.
**Honest Physical-Device Boundary:** Real OnePlus 9 hardware behavior (Android 14 Doze wakeups, OxygenOS 14 `WallpaperManager.getWallpaperId` / Lock screen behavior, real FCM via a dedicated non-production test Firebase project, and 2-minute / 24-hour reboot revert survival) is **NOT VERIFIED** until executed on the physical device with the rebuilt APKs above.

---

## 1. Automated Verification Summary (2026-12-22 — Prior Full Audit & Repairs)

All suites below were executed **after all final repairs**, with production `apps/server/data/` (`dela.db` `2026-12-04 17:53:25`, `593 920` B), `apps/client/src-tauri/target/release/dela-desktop.exe` (`2026-12-06 23:37:50`, `13 235 200` B), port `4000`, HKCU Run `"Dela"`, production Firebase credentials, and Cloudflare Tunnel completely untouched.

| Suite / Verification | Exact Command | Before Full Audit | After Full Audit | Failed | Verification Type & Scope |
|---|---|---:|---:|---:|---|
| **Workspace Build & Leak Check** | `npm.cmd run build` + `build-android-test.ps1 -Offline` | PASS | **PASS** | 0 | **Build verification:** Compiled `@dela/shared`, `@dela/server`, Vite `dist/assets/index-DsDKo4Dd.js` (`649.82 kB`, `DIST_LEAK_MATCHES=0`) |
| **Workspace Typecheck** | `npm.cmd run typecheck` | PASS | **PASS** | 0 | **Static type check:** Strict TypeScript across `@dela/shared`, `@dela/server`, `@dela/client` |
| **Shared Unit Tests** | `npm.cmd test --workspace=@dela/shared` | 10 | **10** | 0 | **Automated tests (5 files):** Permissions, canvas reducer, undo manager, surface spec, optical Fisheye & 24h countdown |
| **Server Integration, Security & E2E** | `npm.cmd test --workspace=@dela/server` | 94 | **100** | 0 | **Automated integration tests (29 files):** Real Fastify + SQLite WAL + real WS tests, including new `full-audit-regressions.test.ts` verifying C-01/H-01 privacy & redaction, C-02/H-04 `allowWallpaper=false` & no personal canvas leak, C-03/H-05 account/dela deletion 24h survival & exact +6h 24h timer reset, H-02/H-03 `/sync-ack` membership/410/stale error guard, H-06 invite re-redemption block, H-07/H-08 expired refresh safety & widget token logout cleanup, and H-09/H-11/M-05 24h vs 7d sticky expiry, cross-device read WS sync & expired temp thumbnail fallback |
| **Client Unit & UI Tests** | `npm.cmd test --workspace=@dela/client` | 74 | **77** | 0 | **Automated UI/unit tests (23 files):** Includes new `full-audit-client-regressions.test.tsx` verifying FE-01 HD PNG export via `saveImageToGalleryOrPictures`, FE-03 `CropOverlay` rotation/flipX roundtrip, and FE-06 `drawTextObject` word wrapping & Left/Center/Right anchor shift |
| **Windows Rust Unit Tests** | `cargo test --lib --offline` | 28 | **28** | 0 | **Automated native tests:** Replaced zero-pixel smoke test with real **pixel-value assertions** on server-wrapped `{ "surface": ... }` documents proving R-01 envelope unwrapping, R-02 canonical crop & `flipX`, R-03 top-left `image` origin & curved `ellipse`, R-04 `sepia` filter, and R-08 `rgba()` parsing |
| **Android Kotlin JVM Tests** | `.\gradlew.bat :app:compileUniversalDebugKotlin :app:testUniversalDebugUnitTest --offline --no-daemon` | 36 | **37** | 0 | **Automated JVM tests (`DelaAndroidCoreTest`):** Includes new `parsesCss8DigitRgbaHexDefaultsFisheyeStrengthAndNormalizesDesktopRestoreTarget` proving R-05 `#RRGGBBAA` alpha parsing, R-07 `preset="fisheye"` default `0.65f`, and A-04 `desktop` restore target normalization |
| **iOS Swift Audit** | Static code inspection of `apps/client/native-mobile/ios/*.swift` | STATIC ONLY | **STATIC ONLY** | 0 | **Static inspection only (NOT compiled / NOT verified):** No `gen/apple` Xcode project or Tauri iOS host bridge exists; public iOS APIs prohibit automatic system wallpaper replacement |
| **Live Isolated Port-4100 Server Probe** | `GET http://127.0.0.1:4100/api/health` & `http://192.168.3.2:4100/api/health` | PASS | **PASS** | 0 | **Live isolated runtime check:** `200 OK`, `database: "connected"`, `fcmConfigured: false`, `apnsConfigured: false`, migration `011_audit_hardening` applied on `C:\Users\levi\.dela-test-env\data\dela.db` |
| **Production Isolation Check** | File timestamps, sizes, repo keystore scan | PASS | **PASS** | 0 | `apps/server/data/dela.db` untouched (`2026-12-04 17:53:25`, `593 920` B); `target/release/dela-desktop.exe` untouched (`2026-12-06 23:37:50`, `13 235 200` B); `KEYSTORE_FILES_IN_REPO=0` |

**Automated Unit & Integration Totals:** **252 passed, 0 failed, 0 skipped**.

---

## 2. Rebuilt Isolated Test Artifacts (2026-12-22)

| Artifact | Path | Size (bytes) | SHA-256 | Verification |
|---|---|---:|---|---|
| **Android Test APK (side-by-side)** | `apps/client/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk` | `143 506 692` | `9f74d36eb4709cd785fcd344d67fafb075db2e0990e13a46f2ef9cd81a82220b` | `com.dela.app.test`, "Dela Test", 16 KB ELF (`0x4000`), `zipalign -c -P 16` OK, `apksigner verify` OK (`CN=Android Debug`), `0` prod Firebase strings, `0` JS bundle leaks |
| **Windows Debug Test EXE** | `apps/client/src-tauri/target/debug/dela-desktop.exe` | `19 019 776` | `e7914ef5f539b6f541c760cea797af3a0d52f551a1c3533a0671b58a14f19d24` | Built with `--features tauri/custom-protocol` (embeds latest Vite `dist`), includes repaired `surface_renderer.rs` + `windows_agent.rs`, isolated `%LOCALAPPDATA%\DelaTest`, defaults to `http://127.0.0.1:4100` |

---

## 3. Distinction Between Verification Methods & Required Physical Device QA

- **Automated tests (252 passed):** Real Fastify/SQLite/WebSocket integration tests, jsdom React/Canvas unit tests, Rust pixel-level renderer tests, and Kotlin JVM policy/parser tests.
- **Build verification:** Clean TypeScript, Vite, Rust Windows Debug EXE, and 16 KB-aligned signed Android Debug APK builds.
- **Static code inspection:** iOS Swift skeleton (`apps/client/native-mobile/ios/*.swift`), Android OEM camera/WallpaperManager APIs, Win32 COM calls.
- **Real physical device testing (NOT YET PERFORMED — required next by Person A & Person B):**
  1. **Windows 11 GUI & Headless Agent:** Launch `dela-desktop.exe` against `http://127.0.0.1:4100`, close main window to tray, send a cropped/filtered/annotated Dela from Android, verify the rendered desktop wallpaper matches Studio (not black!), verify 24h/short-TTL auto-revert restores the original Windows wallpaper, and test floating Sticky Note overlay + sign-out overlay cleanup.
  2. **OnePlus 9 (OxygenOS 14) Real Hardware:** Install `app-universal-debug.apk`, point to `http://192.168.3.2:4100`, set `Settings → My Shared Original Wallpaper` with a portrait camera photo (verify EXIF uprighting!), test Send Dela with app open / backgrounded / swiped away / offline reconnect, test 2 sequential temp wallpapers + 24h/short-TTL revert across phone reboot, test Studio HD PNG export to `Pictures/Dela`, Crop + Rotate/Flip, Text editing with soft keyboard open, Camera2 flash toggle & switch lens, Sticky Notes doodle + widget, and Android back button navigation.
  3. **Cross-Network FCM & iOS:** Local test server has FCM/APNs disabled; real FCM Doze wakeups require a Firebase-configured test build/server, and iOS requires macOS + Xcode + Apple Developer signing + physical iPhone.
