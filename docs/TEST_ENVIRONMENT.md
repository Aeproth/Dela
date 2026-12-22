# Pane – Isolerad testmiljö (port 4100)

Denna guide beskriver hur du kör en **helt isolerad testmiljö** för intern fysisk testning mellan **Windows 11** och **Android (OnePlus 9)** utan att någonsin röra produktionsservern på port `4000`, produktionsdatabasen i `apps/server/data/`, produktionshemligheter, Firebase-produktionsuppgifter eller den aktiva Cloudflare Quick Tunnel.

---

## 1. Isolerings- och säkerhetsgarantier

| Resurs | Produktion (ORÖRD) | Isolerad testmiljö |
|---|---|---|
| **Serverport** | `4000` (spärrad i testskript) | `4100` (inkl. migration `008_shared_wallpapers_and_temp_revert`) |
| **Datakatalog & SQLite** | `C:\Users\levi\Desktop\Pane\apps\server\data\` | `C:\Users\levi\.pane-test-env\data\` (pre-008 backup i `C:\Users\levi\.pane-test-env\backups\pre-m008-2026-12-07\pane.db`) |
| **Uppladdningar** | `apps\server\data\uploads\` | `C:\Users\levi\.pane-test-env\data\uploads\` |
| **Loggar** | `apps\server\data\logs\` | `C:\Users\levi\.pane-test-env\logs\` |
| **Firebase FCM** | Produktionsprojekt (`firebase-service-account.json`) | **Avstängt (`PANE_DISABLE_FCM=true`)** — noll externa pushanrop |
| **Android-app** | `com.pane.app` ("Pane") | `com.pane.app.test` ("Pane Test", debug-signerad, sidomonterad) |
| **Windows-klientdata** | `%LOCALAPPDATA%\Pane\` | `C:\Users\levi\.pane-test-env\windows-client\` + `windows-webview2\` |

---

## 2. Exakta PowerShell-kommandon (Windows)

> **Obs om PowerShell Execution Policy:** Alla kommandon nedan använder `powershell -ExecutionPolicy Bypass` och `npm.cmd` (aldrig `npm.ps1`), så skriptpolicy blockerar inte körningen.

### 1. Starta testservern (skapar DB & seedar testkonton automatiskt)
```powershell
powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Pane\scripts\pane-test-env.ps1 -Action start
```

### 2. Kontrollera testserverns status och LAN-adress
```powershell
powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Pane\scripts\pane-test-env.ps1 -Action status
```

### 3. Starta isolerad Windows-klient mot testservern (`http://127.0.0.1:4100`)
```powershell
powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Pane\scripts\pane-test-env.ps1 -Action start-windows
```

### 4. Bygg Android-testversionen (`com.pane.app.test` / "Pane Test")
```powershell
powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Pane\scripts\pane-test-env.ps1 -Action build-android-test
```

### 5. Installera Android-testversionen på ansluten OnePlus 9 (via USB + ADB)
```powershell
powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Pane\scripts\pane-test-env.ps1 -Action install-android-test
```

### 6. Återställ testdata (rensar endast `C:\Users\levi\.pane-test-env\` och seedar om)
```powershell
powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Pane\scripts\pane-test-env.ps1 -Action reset
```

### 7. Visa testserverns loggar
```powershell
powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Pane\scripts\pane-test-env.ps1 -Action logs
```

### 8. Stoppa ENDAST testservern (rör aldrig port 4000)
```powershell
powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Pane\scripts\pane-test-env.ps1 -Action stop
```

---

## 3. Förskapade lokala testkonton

När testservern startas seedar `scripts/seed-test-env.mjs` automatiskt följande lokala konton i `C:\Users\levi\.pane-test-env\test-accounts.json` (gäller **endast** den isolerade testdatabasen):

| Användarnamn | Roll i testplanen | Standardlösenord (endast lokalt test) | Förkopplad data |
|---|---|---|---|
| `test_android` | Inloggad på **OnePlus 9** ("Pane Test") | `PaneTestLocal123!` | Vän med `test_windows` och `test_delete`, delad Pane + 1 oläst Sticky Note |
| `test_windows` | Inloggad på **Windows 11** ("Pane Test") | `PaneTestLocal123!` | Vän med `test_android`, delad Pane |
| `test_delete` | För **kontoborttagnings- & blockeringstest** | `PaneTestLocal123!` | Vän med `test_android` |

---

## 4. Wi-Fi LAN-åtkomst från OnePlus 9 (port 4100)

1. Kontrollera att OnePlus 9 och Windows-datorn är på **samma lokala Wi-Fi**.
2. Notera `Android URL` som visas av `-Action start` eller `-Action status` (t.ex. `http://192.168.x.x:4100`).
3. Om telefonen inte når `http://<LAN-IP>:4100` på grund av Windows-brandväggen, lägg till en tillfällig **lokalnätsregel** för endast port `4100` i Administratörs-PowerShell (öppnar inte mot internet):
   ```powershell
   New-NetFirewallRule -DisplayName "Pane Isolated Test Server 4100 (LAN Only)" -Direction Inbound -Protocol TCP -LocalPort 4100 -RemoteAddress LocalSubnet -Action Allow -Profile Private
   ```
   Ta bort regeln när du är klar med LAN-testningen:
   ```powershell
   Remove-NetFirewallRule -DisplayName "Pane Isolated Test Server 4100 (LAN Only)"
   ```
4. Öppna **Pane Test** på OnePlus 9 → ange `http://<LAN-IP>:4100` i serverfältet → tryck **Save Server** → logga in som `test_android`.

---

## 5. Skillnaden mellan Mock-FCM, LAN-synk och verkliga FCM-pushnotiser

| Läge | Hur leverans sker | Vad som verifieras | Kräver externa konton? |
|---|---|---|---|
| **1. Automatiska mocktester (`vitest`)** | Mockad HTTP-transport mot `FcmPushTransport` | Serverns payload-minimering, `deviceId`-bindning, 503-återhämtning, `UNREGISTERED`-rensning, återkallning | Nej (100 % lokalt) |
| **2. Isolerad LAN-testmiljö (port 4100)** | WebSocket (`PaneLanSyncService` på Android + `BackgroundSyncManager` på Windows) + `WorkManager` med `PANE_DISABLE_FCM=true` | Verklig hårdvara: ritning, bildfilter, lager, **Send Pane**, `WallpaperManager` (hem-/låsskärm), Sticky Notes, Android-widget, Windows-overlay, offline/återanslutning | Nej (noll produktions-Firebase!) |
| **3. Verkliga FCM-pushnotiser (stängd app över 4G/5G)** | Google FCM HTTP v1 med riktigt Firebase-projekt + publik HTTPS-domän | Väckning av helt stängd Android-app i Doze-läge över mobilnät utan LAN-bakgrundstjänst | **Ja** (eget separat Firebase-testprojekt eller din permanenta produktionsmiljö) |

### Om du senare vill testa verklig FCM helt isolerat från produktion
1. Skapa ett separat Firebase-projekt i Firebase Console (t.ex. `pane-staging`).
2. Registrera Android-appen `com.pane.app.test` i det separata Firebase-projektet och ladda ned dess `google-services.json` (lägg den **endast** i `apps/client/src-tauri/gen/android/app/src/debug/google-services.json` och aktivera `DebugGoogleServices` lokalt).
3. Ladda ned testprojektets Service Account JSON och peka ut det i testmiljön med `PANE_FCM_SERVICE_ACCOUNT_PATH` (ta bort `PANE_DISABLE_FCM=true` först då).
4. **Använd aldrig produktionens `apps/server/data/firebase-service-account.json` i den isolerade testmiljön.**
