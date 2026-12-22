# Pane – Slutlig test- och releaseberedskap (2026-12-07)

Detta dokument sammanfattar Panes faktiska verifierade tillstånd efter uppdateringen för **mobilnavigering, horisontell svepbar Studio-meny, alltid synlig `Skicka Pane`, verklig offline-leverans, Aurora som standardtema samt Instagram-liknande multitouch-zoom & precisionsritning** inför fysisk testning mellan **OnePlus 9 (OxygenOS 14)**, **Windows 11** och den isolerade testservern på port `4100`.

---

## 1. Skydd av produktionsmiljö (100 % verifierat orörd)

- **Produktionsserver (port `4000`):** Svarar `200 OK` (`database: "connected"`, `fcmConfigured: true`), aldrig stoppad eller omstartad.
- **Produktionsdata & hemligheter:** `apps/server/data/` (`pane.db*`, `uploads/`, `.jwt-secret`, `firebase-service-account.json`) och aktiv Cloudflare-tunnel helt orörda.
- **Produktionsbinär:** `apps/client/src-tauri/target/release/pane-desktop.exe` oförändrad (`2026-12-06 23:37:50`, `13 235 200` B); aktiva release-processer (`PID 3500, 23560, 28528, 33060`) helt orörda.
- **Isolerad Windows-testdata:** Debug-testbygget använder nu alltid `%LOCALAPPDATA%\PaneTest` (aldrig produktionens `%LOCALAPPDATA%\Pane`).

---

## 2. Sammanfattning av implementerade ändringar (2026-12-07)

1. **Androids tillbaka-knapp & gestnavigering (Avsnitt 1):**
   - Central prioriterad tillbaka-hantering (`navigation-back.ts`: `MODAL > SUBMENU > STUDIO > VIEW`), dubblettfri vy-historik (`secondaryViewStack`) och native `OnBackPressedCallback` i `MainActivity.kt` med JVM-testad `PaneBackNavigationPolicy`.
   - Backar exakt ett steg i taget (Modal → Studio-undermeny → Studio → Vänlista/Inställningar → Hemvy); på hemvyn krävs dubbeltryck inom 2 s med toasten `"Tryck tillbaka igen för att avsluta"` för att avsluta.
2. **Ren Studio utan `"Test Windows (PC)"`-brus (Avsnitt 2):**
   - Borttaget redigerbart titel-/enhetsfält i Studio när man redigerar en väns bakgrund (vännens namn behålls i vänlistan; personlig och delad grupp-canvas behåller redigerbar titel utan DB-/kontomutationer).
3. **Liten horisontell svepbar verktygsrad & kompakta undermenyer (Avsnitt 3):**
   - Ersatte den vertikala sidomenyn med en slimmad, horisontellt svepbar bottenrad (`.studio-bottom-bar`) och kompakt flytande undermeny (`.studio-subbar`) direkt ovanför, så att fotot alltid syns stort och centrerat i både stående och liggande mobilvy samt på desktop.
4. **Alltid synlig och fungerande `"Skicka Pane"`-knapp (Avsnitt 4):**
   - Förankrad i icke-scrollande `.studio-topbar__cta` (`flex-shrink: 0`) med `<Send />`-ikon + texten **`Skicka Pane`**.
   - Visar grön auto-försvinnande **`Pane sent!`**-toast (~2,5 s) enbart när servern bekräftat mottagen/köad leverans, och tydliga fel-/åtgärdsmeddelanden vid saknad enhet, väntande godkännande, pausad åtkomst eller nätverksfel.
5. **Verklig offline-/köad leverans åt båda håll (Avsnitt 5):**
   - Åtgärdade `onTokensChanged`-racet i `App.tsx` + kanoniskt `dev-and-<sha256(ANDROID_ID)>`-enhets-ID i `PaneTrustStore.kt` så ominstallationer inte skapar spök-enheter.
   - Startar `backgroundSync.start()` före `realtimeClient.connect()`, registrerar lyssnare synkront, persisterar `appliedMarkers` i `localStorage`, kör one-shot synk i `MainActivity.onResume()` och startar `PaneLanSyncService` i `configureSyncSession`.
   - Persisterar `received_at` separat från OS-bekräftad `applied`/`failed` (både via `/pending-sync` och WS `surface_received`), rensar överspelade äldre offline-poster vid nyare applicering och låter inte en död offline-installation på samma plattform skugga godkännande på en ny online-installation.
6. **Aurora som standardtema (Avsnitt 6):**
   - **`Aurora`** (`'aurora'`) är nu standardtema för nyinstallationer och tidigare passiva `'dark'`-installationer, medan aktiva användarval (`pane.theme.explicit.v1`) sparas över omstarter och alla 5 teman (`Aurora`, `Dark`, `Light`, `Neon Pink`, `Sunset`) växlar direkt utan omstart.
7. **Instagram-liknande multitouch pinch-to-zoom, tvåfingerspanorering & precisionsritning (Extrakrav):**
   - `studio-viewport.ts` + interaktiv zoom/pan-motor i `PaneStudioView.tsx`: mjuk fokalpunktsförankrad 2-fingerszoom (`1x–6x`), 2-fingerspanorering, trackpad `Ctrl+scroll`-zoom, konfliktfri avbrytning av oavsiktliga enfingersstreck vid 2 fingrar, bevarad zoom vid byte av pensel/färg/verktyg/undermeny, exakt konvertering till normaliserade `[0..1]`-koordinater, skarp skalning, diskret Reset Zoom-pill + dubbeltrycksåterställning samt oinzoomad högupplöst export/sändning.
8. **Tidigare masterfunktioner bevarade intakt:**
   - Isolerad Windows-testklient (`%LOCALAPPDATA%\PaneTest`, `Clear Saved Session`), universell Android OEM-kamera (`PaneCameraProfiler`), statisk bakgrund, Safe Area (`WindowInsetsCompat`), Mirror/Rotate 90°, Clean New Photo, Clear All, optiskt Fisheye-filter samt Originalbakgrundsregler 1–10 & 24h auto-återställning.

---

## 3. Ombyggda testpaket (verifierade 2026-12-07)

| Artefakt | Sökväg | Storlek (B) | SHA-256 | Verifiering |
|---|---|---:|---|---|
| **Android Test APK** | `apps/client/src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk` | `143 465 456` | `c68d2dc98c22d10559bff75722a3e831d59709705b3a90f9663608a2bbe6301b` | `com.pane.app.test` ("Pane Test"), 16 KB `0x4000`, `zipalign -P 16` OK, `apksigner` OK, `0` prod-Firebase-strängar, `0` JS-läckor |
| **Windows Test EXE** | `apps/client/src-tauri/target/debug/pane-desktop.exe` | `17 607 168` | `b433303f347b208e192e3abcb5dc74b0ba6536d3f6b9c4efa0e6abaaafb3bb2a` | Inbäddad Vite `dist`, isolerad `%LOCALAPPDATA%\PaneTest`, standard `http://127.0.0.1:4100` |

---

## 4. Automatiserade testresultat (208 / 208 godkända)

- **`@pane/shared`:** `10 / 10` PASS (`5` filer)
- **`@pane/server`:** `86 / 86` PASS (`25` filer inkl. `offline-delivery-restart-e2e.test.ts` & `master-sync-presence-e2e.test.ts`)
- **`@pane/client`:** `63 / 63` PASS (`20` filer inkl. `mobile-nav-studio-aurora-zoom.test.tsx` & `master-studio-themes-auth.test.tsx`)
- **Rust (`cargo test --lib`):** `20 / 20` PASS (`1` sandlåde-överhoppad HKCU-autostart)
- **Android Kotlin (`:app:testUniversalDebugUnitTest`):** `29 / 29` PASS (inkl. `PaneBackNavigationPolicy`)
- **Isolerad port-4100-server:** Kör nybyggd `apps/server/dist/index.js` (`http://127.0.0.1:4100/api/health` & `http://192.168.3.2:4100/api/health` → `200 OK`)

*(Observera: Fysisk verifiering på OnePlus 9 och Windows 11 GUI är ännu ej utförd — se [docs/PHYSICAL_TEST_PLAN.md](./docs/PHYSICAL_TEST_PLAN.md).)*
