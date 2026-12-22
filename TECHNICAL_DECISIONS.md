# Technical Decisions — Pane

Last updated: 2026-12-01

This document records the architecture evaluation, technology selections, platform-specific OS limitations, database design, real-time synchronization protocol, and security architecture for **Pane**.

---

## 1. Environment Baseline (Inspected 2026-12-01)

Development workstation inspected prior to architecture lock-in:
- **OS:** Windows 11 x64 (`NT 10.0.26300`)
- **Pre-installed native toolchain:** Visual Studio Community 2022 (`17.14.45`) with MSVC `14.44.35207` (`VC.Tools.x86.x64`), Windows 11 SDK `10.0.26100.0`, Microsoft Edge WebView2 Runtime `158.0.4370.45`, Chrome, Edge, Java JDK 27, `winget`, `choco`.
- **Provisioned on 2026-12-01:** Node.js LTS `v26.14.0` (with built-in `node:sqlite`), Rust `1.100.1` / Cargo `1.100.1`.
- **Not installed on this host:** Git (system installer requires UAC elevation; optional for local builds), Visual Studio CMake workload (`VC.CMake.Project`), Android SDK/NDK, macOS/Xcode, WSL/Linux.

---

## 2. Architecture & Technology Evaluation

### 2.1 Client Framework Evaluation (5 Target Platforms: Android, iOS, Windows, macOS, Linux)

| Option | Cross-Platform Coverage | Canvas & Editing Quality | Native OS Integrations | Code Sharing w/ Backend | Build/Test Fit on Windows Host | Verdict |
|---|---|---|---|---|---|---|
| **Tauri v2 (Rust Native Core + React/TypeScript UI)** | Windows, macOS, Linux, Android, iOS | HTML5 Canvas 2D + Pointer Events (touch/pen/mouse) + layered vector/text/emoji/crop controls; crisp CSS typography & Apple-style minimalist UI | Native Rust desktop core (Win32 `SystemParametersInfoW`, macOS `NSWorkspace`, Linux DE/D-Bus) + Tauri v2 Mobile Kotlin (Android) & Swift (iOS) plugins | **100% shared TypeScript `@pane/shared` package** (Zod schemas, canvas op reducer, WS protocol, permissions) | Excellent — uses existing VS2022 MSVC + Windows 11 SDK + WebView2 Runtime without needing VS CMake workload | **Selected** |
| **Flutter (Dart + Platform Channels)** | Windows, macOS, Linux, Android, iOS | Hardware-accelerated Skia/Impeller 2D canvas; strongest mobile gesture maturity | Dart FFI & Kotlin/Swift/C++ Platform Channels | Separate language (Dart vs TS/Rust backend) — requires maintaining duplicate sync/validation schemas | Blocked on Windows desktop without elevated VS Installer modification (`VC.CMake.Project`) | Runner-up |
| **Electron + React Native** | Desktop (Win/macOS/Linux) + Mobile (iOS/Android) | Good, but requires two separate UI stacks (Electron vs RN; RN has no first-class Linux desktop) | Two separate native plugin ecosystems | Shared TS | Heavy (~150 MB Chromium bundle per desktop client) | Rejected |
| **Kotlin Multiplatform (Compose Multiplatform)** | Android, Desktop, iOS (evolving) | Strong on Android; iOS/Linux multimedia, cropping & widget ecosystem less mature | JVM/Kotlin Native interop | Separate language unless JVM backend | Heavy Gradle toolchain; weaker 5-platform parity | Rejected |

**Why Tauri v2 + React/TypeScript + Rust Native Core was chosen:**
1. **Single cross-platform codebase with genuine native capabilities:** Tauri v2 targets Windows, macOS, Linux, Android, and iOS while giving direct Rust access to desktop OS APIs (wallpaper setting, system tray, notifications, local cache) and native Kotlin/Swift plugin hooks on mobile.
2. **Protocol correctness by construction:** Sharing `@pane/shared` TypeScript types, Zod schemas, and canvas operation reducers directly between client and server prevents synchronization bugs, schema drift, and undo/redo divergence.
3. **Lightweight native desktop footprint:** Uses the OS native WebView (WebView2 on Windows, WKWebView on macOS/iOS, WebKitGTK on Linux, Android WebView on Android) rather than bundling Chromium.
4. **Immediate buildability and testability:** Compiles to a real native Windows `.exe` with the existing MSVC + Windows 11 SDK + WebView2 environment, while supporting fast Vitest + browser E2E testing of multi-user real-time sessions.

### 2.2 Backend Architecture Evaluation

| Option | Performance & Concurrency | Security & Maintenance | Shared Types w/ Client | Iteration & Test Speed | Verdict |
|---|---|---|---|---|---|
| **Node.js LTS + TypeScript + Fastify + `ws`** | Fastify handles high request throughput; `ws` handles thousands of concurrent WebSocket rooms; horizontally scalable via Redis pub/sub adapter | Built-in `node:crypto` (`scrypt`, `timingSafeEqual`, HMAC/SHA-256), strict Zod validation, private authenticated media routes | **Direct `@pane/shared` import** | Sub-second test feedback with Vitest | **Selected** |
| **Rust (Axum + Tokio + SQLx)** | Highest single-node raw throughput, zero GC | Strong type/memory safety | Requires OpenAPI/ts-rs codegen to keep TS client synced | Slower compile/test cycle across 5 rapid phases | Deferred (Rust used in Tauri client core where OS-native performance matters most) |
| **Go (Chi/Fiber + WebSocket)** | Strong concurrency, fast binary | Clean stdlib | Cross-language duplication with TS frontend | Good, but splits ecosystem into 3 languages (TS + Rust + Go) | Rejected |

### 2.3 Database & Media Storage Evaluation

- **Database:** **SQLite in WAL mode** (`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`) accessed through clean **Repository Interfaces** (`UserRepository`, `SessionRepository`, `FriendRepository`, `PaneRepository`, `CanvasOpRepository`, `StickyNoteRepository`, `AssetRepository`).
  - **Why:** Zero external daemon dependencies for local development and single-node self-hosting, full ACID durability across restarts, deterministic automated tests with isolated temp databases, and PostgreSQL-compatible SQL schema so Phase 5 cloud deployments can add a PostgreSQL repository adapter without rewriting domain services.
  - **Driver:** Node.js built-in `node:sqlite` (`DatabaseSync`) if available in installed Node LTS (zero native compilation risk), with `better-sqlite3` as fallback.
- **Media Storage:** Private local filesystem store (`data/uploads/`) abstracted behind a `MediaStorage` interface (ready for S3/Cloudflare R2 in Phase 5).
  - Never served as an unauthenticated static folder.
  - Files are validated by **magic bytes** (PNG, JPEG, WebP only — SVG, HTML, executables, and polyglots rejected), bounded by strict byte limits, stored under opaque random UUID keys, and served only after authenticating the requesting user and checking ownership/friendship/pane membership.

---

## 3. Platform-Specific Limitations & Legitimate Native Strategies

Pane strictly avoids private APIs, OS exploits, or undocumented hacks. Where an OS restricts wallpaper modification, Pane implements the closest legitimate native experience.

### 3.1 Phase 4 Native Architecture Summary
- **Desktop Core (`apps/client/src-tauri/src/platform/`):**
  - `windows.rs`: Uses official Win32 COM **`IDesktopWallpaper`** (`CLSID_DesktopWallpaper`) for global and per-monitor wallpaper updates across mixed-resolution multi-monitor setups (`DWPOS_FILL`..`DWPOS_SPAN`), paired with `SystemParametersInfoW(SPI_SETDESKWALLPAPER / SPI_GETDESKWALLPAPER)` and `EnumDisplayMonitors` fallback. Before Pane's first wallpaper overwrite, `backup_original_wallpaper_if_needed()` copies either the reported source file or Windows' `%APPDATA%\Microsoft\Windows\Themes\TranscodedWallpaper` cache so **Restore Original Wallpaper** remains reliable even if the user previously moved or deleted their original wallpaper file.
  - **Windows Background & System Tray (`lib.rs`):** Tauri v2 `TrayIconBuilder` keeps a persistent system tray icon with dynamic connection status and quick actions (`Open Pane`, `Show / Hide Sticky Note`, `Sync Now`, `Restore Original Wallpaper`, `Quit Pane`). Closing `"main"` hides to tray (`prevent_close`) so the authenticated WebSocket client and `BackgroundSyncManager` continue updating the desktop wallpaper and showing floating sticky notes without an open editor.
  - **Windows Startup Opt-In:** Disabled (`false`) by default; explicit user consent writes/removes `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\Pane = "<exe>" --background` (per-user, no elevation required).
  - **Floating Desktop Sticky Note (`"sticky-overlay"`):** Dedicated frameless, transparent, skip-taskbar Tauri window (`index.html?window=sticky-overlay`) with configurable screen corner, Always-on-Top pin toggle, draggable header, Mark Read live receipt, and Open Pane jump.
  - **Native Windows Notifications (`notifications.rs` + `windows.rs`):** Registers per-user `HKCU\Software\Classes\AppUserModelId\com.pane.app` and dispatches real WinRT `ToastNotificationManager::CreateToastNotifierWithId` notifications with XML escaping, preference gating, and TTL key deduplication (`sticky:<noteId>`, `wallpaper:<paneId>:<seq>`).
  - `macos.rs` & `linux.rs`: Clean OS-gated desktop modules (`System Events`/AppKit on macOS; GNOME `gsettings` light+dark, KDE `plasma-apply-wallpaperimage`, Wayland `swww`, X11 `feh`, and `notify-send` on Linux).
- **Mobile Native Bridges (`apps/client/native-mobile/`):**
  - `android/`: Kotlin `PaneWallpaperBridge.kt` (`WallpaperManager.FLAG_SYSTEM | FLAG_LOCK`), `PaneStickyWidgetProvider.kt` (Home Screen AppWidget), and `PaneNotificationHelper.kt` (`BigPictureStyle` deduplicated notifications).
  - `ios/`: Swift `PaneWidgetExtension.swift` (WidgetKit Home & Lock Screen widgets backed by App Group `group.com.pane.app`) and `PaneWallpaperIntent.swift` (App Intents `"Get Latest Pane Wallpaper"` for legitimate user-authorized Apple Shortcuts `"Set Wallpaper"` automation).

| Platform | Home / Desktop Wallpaper | Lock Screen Wallpaper | Sticky Notes & Screen Messages | Build / Test Status on This Host |
|---|---|---|---|---|
| **Windows 10/11** | **Full native support (VERIFIED ON HARDWARE)** via `IDesktopWallpaper` COM + `SystemParametersInfoW` (tested on dual monitors `2560×1440` & `1920×1080`). | Programmatic lock screen requires packaged MSIX identity (`UserProfilePersonalizationSettings`). Unpackaged builds use Desktop wallpaper + WinRT Toast Notifications. | Native WinRT Toast Notifications (VERIFIED) + frameless floating `"sticky-overlay"` desktop window + System Tray background runner (VERIFIED). | **Built & verified on actual Windows 11 dual-monitor host.** |
| **macOS** | Authored via `System Events` / `NSWorkspace` (`src-tauri/src/platform/macos.rs`). | Apple provides **no public API** to programmatically set a separate Lock Screen wallpaper. | Notification Center (`osascript` / `UNUserNotificationCenter`) + menu-bar agent. | **Authored only; compiling/testing requires macOS + Xcode.** |
| **Linux** | Authored per-DE (`gsettings` GNOME light+dark, KDE `plasma-apply-wallpaperimage`, Wayland `swww`, X11 `feh`) in `src-tauri/src/platform/linux.rs`. | DE-dependent; unsupported DEs fall back to desktop wallpaper + notification. | `notify-send` / freedesktop D-Bus notifications + tray icon. | **Authored only; runtime testing requires a Linux desktop session.** |
| **Android** | Authored via `WallpaperManager.FLAG_SYSTEM` (`native-mobile/android/PaneWallpaperBridge.kt`). | Authored via `WallpaperManager.FLAG_LOCK` (API 24+). | Home Screen `AppWidgetProvider` + `BigPictureStyle` push notifications. | **Authored only; compiling/testing requires Android SDK/NDK + device/emulator.** |
| **iOS (iPhone)** | **Prohibited by Apple.** Third-party apps cannot programmatically modify Home Screen wallpaper. | **Prohibited by Apple.** Third-party apps cannot programmatically modify Lock Screen wallpaper. | Authored legitimate alternatives: **WidgetKit** Home & Lock Screen widgets (`PaneWidgetExtension.swift`) + **App Intents** (`PaneWallpaperIntent.swift`) for Apple Shortcuts `"Set Wallpaper"` automation. | **Direct wallpaper blocked by Apple; Swift extensions authored only (require macOS + Xcode).** |

---

## 4. Database Schema Design

All core tables are defined from Phase 1 (with foreign keys enforced) so later phases extend cleanly without destructive schema rewrites.

### Core Tables

1. **`users`**
   - `id TEXT PRIMARY KEY` (UUIDv4)
   - `username TEXT NOT NULL UNIQUE COLLATE NOCASE` (3–24 chars, `[a-z0-9_.]`)
   - `email TEXT NOT NULL UNIQUE COLLATE NOCASE`
   - `password_hash TEXT NOT NULL` (`scrypt$N$r$p$saltHex$hashHex`)
   - `display_name TEXT NOT NULL`
   - `bio TEXT NOT NULL DEFAULT ''`
   - `status_text TEXT NOT NULL DEFAULT ''`
   - `avatar_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL`
   - `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`

2. **`refresh_tokens`**
   - `id TEXT PRIMARY KEY`
   - `user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`
   - `token_hash TEXT NOT NULL UNIQUE` (SHA-256 of opaque random refresh token)
   - `device_name TEXT NOT NULL DEFAULT 'Unknown Device'`
   - `expires_at TEXT NOT NULL`
   - `revoked_at TEXT`
   - `created_at TEXT NOT NULL`

3. **`assets`**
   - `id TEXT PRIMARY KEY`
   - `owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`
   - `kind TEXT NOT NULL CHECK(kind IN ('avatar','wallpaper','sticker','sticky_preview'))`
   - `mime_type TEXT NOT NULL`
   - `byte_size INTEGER NOT NULL`
   - `width INTEGER`, `height INTEGER`
   - `storage_key TEXT NOT NULL UNIQUE`
   - `sha256 TEXT NOT NULL`
   - `created_at TEXT NOT NULL`

4. **`friendships`**
   - `id TEXT PRIMARY KEY`
   - `requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`
   - `addressee_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`
   - `status TEXT NOT NULL CHECK(status IN ('pending','accepted','declined'))`
   - `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`
   - Unique index on canonical pair `(min(requester_id, addressee_id), max(requester_id, addressee_id))`

5. **`invite_codes`**
   - `code TEXT PRIMARY KEY`
   - `creator_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`
   - `max_uses INTEGER NOT NULL DEFAULT 10`
   - `uses_count INTEGER NOT NULL DEFAULT 0`
   - `expires_at TEXT NOT NULL`
   - `created_at TEXT NOT NULL`

6. **`blocks`**
   - `blocker_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`
   - `blocked_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`
   - `created_at TEXT NOT NULL`
   - `PRIMARY KEY (blocker_id, blocked_id)`

7. **`reports`**
   - `id TEXT PRIMARY KEY`
   - `reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`
   - `reported_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`
   - `target_type TEXT NOT NULL CHECK(target_type IN ('user','pane','sticky_note'))`
   - `target_id TEXT NOT NULL`
   - `reason TEXT NOT NULL`
   - `details TEXT NOT NULL DEFAULT ''`
   - `created_at TEXT NOT NULL`

8. **`panes`**
   - `id TEXT PRIMARY KEY`
   - `owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`
   - `title TEXT NOT NULL`
   - `kind TEXT NOT NULL CHECK(kind IN ('blank','wallpaper'))`
   - `wallpaper_target TEXT NOT NULL DEFAULT 'none' CHECK(wallpaper_target IN ('none','home','lock','desktop','both'))`
   - `background_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL`
   - `background_crop_json TEXT` (normalized `{x, y, width, height, rotation}`)
   - `aspect_ratio TEXT NOT NULL DEFAULT '9:16'`
   - `current_seq INTEGER NOT NULL DEFAULT 0`
   - `created_at TEXT NOT NULL`, `updated_at TEXT NOT NULL`

9. **`pane_members`**
   - `pane_id TEXT NOT NULL REFERENCES panes(id) ON DELETE CASCADE`
   - `user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`
   - `role TEXT NOT NULL CHECK(role IN ('owner','editor','sticky_only','viewer'))`
   - `can_change_wallpaper INTEGER NOT NULL DEFAULT 0`
   - `auto_apply_wallpaper INTEGER NOT NULL DEFAULT 0`
   - `wallpaper_target_override TEXT CHECK(wallpaper_target_override IN ('none','home','lock','desktop','both'))`
   - `added_by TEXT NOT NULL REFERENCES users(id)`
   - `created_at TEXT NOT NULL`
   - `PRIMARY KEY (pane_id, user_id)`

10. **`canvas_ops`**
    - `seq INTEGER PRIMARY KEY AUTOINCREMENT`
    - `op_id TEXT NOT NULL UNIQUE`
    - `pane_id TEXT NOT NULL REFERENCES panes(id) ON DELETE CASCADE`
    - `actor_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`
    - `client_op_id TEXT NOT NULL`
    - `op_type TEXT NOT NULL CHECK(op_type IN ('add_object','update_object','delete_object','restore_object','set_background','clear_canvas'))`
    - `target_object_id TEXT`
    - `payload_json TEXT NOT NULL`
    - `created_at TEXT NOT NULL`
    - `UNIQUE(pane_id, actor_id, client_op_id)` (idempotency for offline replay)

11. **`sticky_notes`**
    - `id TEXT PRIMARY KEY`
    - `sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`
    - `recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE`
    - `pane_id TEXT REFERENCES panes(id) ON DELETE SET NULL`
    - `note_type TEXT NOT NULL CHECK(note_type IN ('text','drawing','emoji','mixed'))`
    - `text_content TEXT NOT NULL DEFAULT ''`
    - `drawing_ops_json TEXT`
    - `preview_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL`
    - `color_theme TEXT NOT NULL DEFAULT 'cream'`
    - `delivery_mode TEXT NOT NULL DEFAULT 'board' CHECK(delivery_mode IN ('board','widget','notification','lockscreen'))`
    - `is_read INTEGER NOT NULL DEFAULT 0`
    - `read_at TEXT`
    - `expires_at TEXT`
    - `created_at TEXT NOT NULL`

---

## 5. Real-Time Synchronization & Collaborative Undo/Redo Architecture

### 5.1 Operation-Based Canvas Model
- A Pane's visual state is computed deterministically by folding its ordered `canvas_ops` (`seq` ascending) over its background image/crop.
- Objects are normalized to `[0..1]` canvas coordinates so strokes, shapes, arrows, text, emojis, and stickers render identically across phone (9:16), tablet, and desktop (16:9) aspect ratios and export cleanly at high resolution for device wallpapers.
- **No full-image re-transmission on draw:** Base photographs are uploaded once to `/api/assets` and cached locally by SHA-256/ETag; live drawing streams compact JSON ops (~200–1500 bytes per stroke) plus ephemeral cursor/live-stroke-preview frames.

### 5.2 Multi-Collaborator Undo & Redo
- Global stack truncation is explicitly avoided because it breaks concurrent collaborators.
- Each user tracks their own local undo/redo stack referencing operations they authored.
- **Undo** emits a new forward server-sequenced op:
  - Undoing `add_object(id)` emits `delete_object(id)` (soft-delete tombstone).
  - Undoing `delete_object(id)` emits `restore_object(id)`.
  - Undoing `update_object(id, next, prev)` emits `update_object(id, prev, next)`.
- **Redo** emits the inverse forward op (`restore_object(id)` or `update_object(id, next, prev)`).
- Result: User A undoing or redoing never removes or corrupts User B's strokes, and all clients converge to the exact same state even after disconnects.

### 5.3 Offline Behavior & Reconnection
- Clients persist pending operations per pane in `apps/client/src/lib/offline-queue.ts` (`pane.offline.ops.v1`) deduplicated by deterministic `clientOpId`.
- While offline, drawing, text, stickers, cropping, and undo/redo apply optimistically and remain safely queued.
- On WebSocket reconnect (`apps/client/src/lib/realtime.ts`, exponential backoff + `online`/`offline` listeners + silent token refresh), the client sends `join_pane(paneId, lastSeq)`, receives missed server-sequenced ops (`seq > lastSeq`) inside `pane_joined.missedOps`, and replays queued local ops via `submit_ops` (server deduplicates via `UNIQUE(pane_id, actor_id, client_op_id)` and broadcasts authoritative `ops_broadcast` acks that clear the offline queue).

### 5.4 Real-Time WebSocket Protocol & Security (`apps/server/src/realtime/ws-hub.ts`)
- Attached to Fastify's HTTP server `'upgrade'` handler at `/ws` using `ws` (`WebSocketServer({ noServer: true, maxPayload: 256 * 1024 })`).
- **Authentication:** HS256 JWT verified (via `Authorization: Bearer` header or `?token=` query param for browser WebSocket API compatibility) AND user existence verified in SQLite *before* completing the HTTP 101 upgrade; invalid/missing/expired tokens receive `HTTP/1.1 401 Unauthorized`.
- **Live Server-Side Authorization:** Every `join_pane`, `sync_request`, `submit_ops`, and `live_stroke` message re-queries `pane_members` and `blocks` in SQLite. Downgrading a member from `editor` to `viewer` pushes `permission_updated` and immediately blocks subsequent writes (`FORBIDDEN`). Removing a friend, revoking pane access, or blocking a user immediately evicts their sockets from affected rooms with `permission_revoked`.
- **Abuse & DoS Controls:** Strict `wsClientMessageSchema` Zod validation on every frame, 256 KB max frame payload (closes with `1009`), per-connection sliding-window rate limiter (`120 messages / 10s`), and server-authoritative `authorId` override on strokes/objects.
- **Sticky Notes Delivery Lifecycle:** Sticky notes are stored with `delivered_at` (`migration 002_sticky_delivery_status`) and strictly require accepted friendship + non-blocked status (and `canSendStickyToPane` when linked to a pane). Online recipients receive `sticky_note_received` over WebSocket immediately (`deliveryStatus: 'delivered'`); offline recipients have notes persisted as `'queued'` and automatically pushed upon their next WebSocket connection or inbox fetch; marking read pushes `sticky_note_read` back to the sender in real time.

---

## 6. Security & Privacy Architecture

- **Password Storage:** `node:crypto` `scrypt` (`N=16384, r=8, p=1`, 64-byte derived key, 16-byte random per-user salt) with constant-time comparison (`crypto.timingSafeEqual`).
- **Tokens & Sessions:**
  - Short-lived HMAC-SHA256 signed JWT access tokens (`15m` TTL) containing `sub`, `username`, `iat`, `exp`, `jti`.
  - Long-lived opaque random refresh tokens (`30d` TTL), stored **hashed (SHA-256)** in `refresh_tokens`, rotated on every refresh, with reuse detection and immediate server-side revocation on logout.
- **Authorization & Anti-Abuse:**
  - Explicit permission checks on every REST endpoint and WebSocket room join/message.
  - Only accepted friends (who are not blocked in either direction) can be added to a pane or sent sticky notes.
  - Only users with `owner` or `editor` role on a pane can submit canvas operations; `viewer` and `sticky_only` cannot draw; `can_change_wallpaper` gates background replacement.
  - Blocking a user immediately revokes their pane memberships on the blocker's panes, disconnects active WebSocket subscriptions to those panes, and prevents future friend requests, shares, or sticky notes.
- **File Upload Hardening:**
  - Magic-byte inspection (`PNG`, `JPEG`, `WebP` only — SVG/HTML/JS/polyglot payloads rejected regardless of `Content-Type` header).
  - Strict size caps (avatars: 5 MB; wallpapers/canvases: 15 MB).
  - Randomized UUID filenames outside webroot; `Content-Disposition: inline`, `X-Content-Type-Options: nosniff`, strict `Cache-Control: private`.
- **Transport & Rate Limiting:**
  - HTTPS/WSS in production; HTTP security headers (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, strict CORS allowlist).
  - Rate limiting on authentication endpoints (`/api/auth/register`, `/api/auth/login`, `/api/auth/refresh`) to mitigate brute force.
