# Roadmap — Pane

Last updated: 2026-12-02

Pane is developed incrementally in 5 clearly defined phases. Each phase must be implemented, tested, and verified before advancing to the next.

---

## Phase 1: Foundation — COMPLETED & VERIFIED
- [x] Monorepo, SQLite WAL migrations, `scrypt` + HS256 JWT rotating-refresh auth, rate limiting, profiles, private magic-byte validated avatars, Apple-minimalist UI, Tauri v2 desktop shell

## Phase 2: Creative Tools — COMPLETED & VERIFIED
- [x] Panes CRUD, 15 MB private photo uploads, Canvas 2D studio (5 brushes, colors, thickness, eraser, shapes/arrows, text overlays, emojis, stickers, move/resize/rotate, crop, blank canvas mode), collaborator-safe per-user Undo/Redo, HD PNG export

## Phase 3: Social Functionality, Real-Time Sync & Sticky Notes — COMPLETED & VERIFIED
- [x] Friends (search, requests, invite codes, remove, block, report), server-enforced Pane sharing permissions, authenticated `/ws` real-time hub, simultaneous multi-user editing/presence/undo-redo, persistent offline queue & reconnect catch-up, Sticky Notes (`queued`/`delivered`/`read` + doodle canvas)

## Phase 4: Native Device Integrations — COMPLETED ON WINDOWS 11 & STRUCTURED CROSS-PLATFORM
- [x] **Windows Desktop Wallpaper:** Native Win32 `IDesktopWallpaper` COM + `SystemParametersInfoW`, display fit modes (`Fill`/`Fit`/`Stretch`/`Tile`/`Center`/`Span`), multi-monitor enumeration & independent per-monitor targeting, `TranscodedWallpaper` backup & Restore Original Wallpaper, collaborator-driven background auto-update (VERIFIED on real dual-monitor Windows 11 host)
- [x] **Windows Background & System Tray:** Native Tauri v2 tray icon with live connection status & quick actions, minimize-to-tray on close, `--background` silent startup flag, explicit opt-in `HKCU\...\Run\Pane` autostart (OFF by default, VERIFIED against real Windows Registry)
- [x] **Windows Floating Sticky Note Overlay:** Frameless transparent `"sticky-overlay"` Tauri window with draggable header, Always-on-Top pin toggle, configurable corner position, Mark Read receipt, and Open Pane jump
- [x] **Windows Native Notifications:** WinRT `ToastNotificationManager` (`com.pane.app`) with XML escaping, preference toggles, and TTL deduplication (VERIFIED on Windows 11)
- [x] **Cross-Platform Native Architecture Prepared (Requires target OS/SDK to compile & verify):**
  - [x] macOS (`src-tauri/src/platform/macos.rs` — desktop picture & Notification Center)
  - [x] Linux (`src-tauri/src/platform/linux.rs` — GNOME/KDE/Wayland/X11 & `notify-send`)
  - [x] Android (`apps/client/native-mobile/android/*.kt` — `WallpaperManager` Home+Lock, `AppWidgetProvider`, `BigPictureStyle`)
  - [x] iOS (`apps/client/native-mobile/ios/*.swift` — WidgetKit Home/Lock widgets + App Intents Shortcuts automation respecting Apple's wallpaper restriction)

---

## Phase 5: Production Readiness & Hardening (Next Priority)
**Goal:** Security hardening, performance optimization, production deployment infrastructure, and cross-platform CI/packaging.
**Dependencies:** Phases 1–4 complete.

- [ ] **Security Audit & Hardening:**
  - Resolve npm dependency advisories, tighten CSP in `tauri.conf.json`, add structured request logging & audit trails, fuzz upload/WS validation, verify HTTPS/WSS reverse-proxy headers
- [ ] **Production Data & Media Adapters:**
  - PostgreSQL repository adapter (matching Phase 1–4 repository interfaces) + S3/Cloudflare R2 private media storage adapter + Docker Compose production deployment stack
- [ ] **Performance & Scalability:**
  - Canvas op-log snapshotting/compaction for long-lived Panes, Redis pub/sub adapter for multi-instance WebSocket horizontal scaling, thumbnail caching
- [ ] **Packaging, Distribution & Multi-OS CI:**
  - Windows MSI/NSIS release installer (`tauri build`), optional MSIX packaging (to unlock WinRT Lock Screen API on Windows), GitHub Actions workflows for macOS DMG, Linux AppImage/deb, Android APK/AAB, and iOS IPA/WidgetKit builds
- [ ] **Final Release QA & Documentation:**
  - Interactive manual GUI walkthrough checklist & final production `TEST_REPORT.md`
