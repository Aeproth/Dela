# Firebase Cloud Messaging (FCM) & Internet Setup Guide — Dela

Dela uses one unified, event-driven sync architecture for both **local Wi-Fi LAN** and **cross-network internet delivery**:

- **When a device already has a live WebSocket** (`ws://` on LAN or `wss://` over HTTPS internet): `Send Dela` delivers immediately over WebSocket with **zero** extra FCM push (no double delivery).
- **When an Android device's app is closed or on another network:** `Send Dela` saves `pending` state in SQLite and sends a high-priority data-only **FCM HTTP v1** push. `DelaFirebaseMessagingService` wakes Android and schedules **one** `WorkManager` job (`DelaSyncWorker`) to fetch `/pending-sync` and `/surface`, apply `WallpaperManager` + Sticky Board widget, and post `/sync-ack`.
- **When a device is completely offline (airplane mode / powered off):** The update remains queued (`pending`) on the server and coalesces to the latest revision. When connectivity returns, FCM / `WorkManager` (`NetworkType.CONNECTED`) catches up once automatically with zero polling.

All code for this pipeline is already implemented and compiled into Dela. Activating live internet delivery requires only **three external configuration steps** (no code edits needed).

---

## Step 1 — Create Firebase Project & Add Android `google-services.json`

1. Open [Firebase Console](https://console.firebase.google.com/) and create (or select) a Firebase project.
2. Add an **Android app** with the exact package name:
   - **Android package name:** `com.dela.app`
3. Download `google-services.json` and place it at:
   ```
   apps/client/src-tauri/gen/android/app/google-services.json
   ```
   *(Do not commit `google-services.json` to public version control.)*
4. Rebuild the signed Android APK:
   ```powershell
   cd apps/client
   npx tauri android build --apk --target aarch64
   ```
   `apps/client/src-tauri/gen/android/app/build.gradle.kts` automatically detects `google-services.json` and activates the `com.google.gms.google-services` Gradle plugin.

---

## Step 2 — Configure Firebase Service Account on the Dela Server

Dela signs standard RS256 Google OAuth2 Service Account JWTs internally (`apps/server/src/push/fcm-auth.ts`) and refreshes short-lived OAuth2 bearer tokens automatically before they expire.

1. In Firebase Console → **Project Settings** → **Service accounts**, click **Generate new private key** to download the JSON key file.
2. Provide the key to `apps/server` using **either** environment variable:
   - **Option A (file path — VPS / local host):**
     ```powershell
     $env:DELA_FCM_SERVICE_ACCOUNT_PATH = "C:\path\to\firebase-service-account.json"
     ```
     *(Standard `GOOGLE_APPLICATION_CREDENTIALS` is also supported.)*
   - **Option B (raw or base64 JSON — Railway / Render / Fly.io / Docker secrets):**
     ```powershell
     $env:DELA_FCM_SERVICE_ACCOUNT_JSON = '{"type":"service_account",...}'
     ```
3. Start the Dela server and confirm the startup log prints:
   ```
   FCM Push:        configured (project: <your-project-id>, auth: service_account)
   ```
   You can also check `GET /api/health` → `"push": { "fcmConfigured": true }`.

---

## Step 3 — Expose the Dela Server over Public HTTPS

For a PC on one network and an Android phone on another network (e.g. 4G/5G mobile data or a different Wi-Fi) to reach the same server:

1. Host `apps/server` behind public **HTTPS** (for example: Cloudflare Tunnel, Tailscale Funnel, a VPS with Caddy/Nginx TLS, or Render/Fly.io/Railway).
2. Set `DELA_TRUST_PROXY=true` if running behind a reverse proxy or tunnel so rate limiting uses the real client IP.
3. On **both** the Windows PC app and the Android app, open **Sign In → Server Address (Internet HTTPS / LAN)** and enter your public HTTPS URL (for example `https://dela.yourdomain.com`).
   - Android enforces HTTPS for all non-private public hostnames (`DelaPolicy.isAllowedServerUrl`), while continuing to permit `http://192.168.x.x:4000` on private LANs.
4. Once both Android (`google-services.json` + registered FCM token) and the server (`fcmConfigured: true`) confirm FCM is active, Android automatically switches to pure battery-friendly FCM push mode without keeping the LAN foreground service running.

---

## Physical Cross-Network Verification Checklist

After completing Steps 1–3, verify all 6 scenarios on real hardware:

1. **PC → Android (different networks, Android app closed):** Put Android on mobile data (Wi-Fi off), PC on Wi-Fi/Ethernet, close/swipe away Dela on Android, press **Send Dela** on PC → Android wallpaper updates automatically.
2. **Android → PC (different networks):** Press **Send Dela** on Android while PC is on another network (with Dela open or minimized to System Tray) → Windows desktop wallpaper updates automatically.
3. **Closed app first-time approval:** Send first Dela from a newly added friend while Android is closed → Android shows the one-time approval notification via FCM.
4. **Offline Android phone:** Enable Airplane Mode on Android, send one or more Delas from PC → PC shows update queued / server retains `pending` in `device_sync_state`.
5. **Reconnect automatic catch-up:** Disable Airplane Mode on Android (do not open Dela) → Android wakes via FCM/`WorkManager` and applies the latest version automatically.
6. **No duplicate delivery:** Confirm the wallpaper and notification apply once per Send Dela (and once for coalesced offline sends), never twice.
