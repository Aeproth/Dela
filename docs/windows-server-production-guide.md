# Dela – Drift-, backup-, återställnings- & utrullningsguide (Windows-server)

Denna guide beskriver hur din Windows-dator (Ryzen 7 5700X, 16 GB RAM, 2 TB NVMe, ~258/240 Mbps) konfigureras som stabil produktionsserver för upp till ~10–100 användare med **SQLite**, permanent HTTPS-domän via **namngiven Cloudflare Tunnel**, automatisk start/omstart, säkerhetskopiering och övervakning.

---

## 1. Varför SQLite behålls

- SQLite med WAL-läge och synkron `node:sqlite` klarar utan problem 10–100+ användare (verifierat upp till 500 simulerade samtidiga klienter lokalt i `docs/load-test-report-2026-12-05.md`).
- Zero extra databastjänster att drifta, och kraschsäker live-backup sker med en enda `VACUUM INTO`-operation.

---

## 2. Permanent domän & namngiven Cloudflare Tunnel (10 steg)

> Quick Tunnel (`*.trycloudflare.com`) byter adress vid omstart och saknar SLA — använd den **inte** i produktionsreleaser. Byt först när du är redo; rör inte din nuvarande aktiva Quick Tunnel förrän den nya tunneln är verifierad.

1. **Skaffa en permanent domän** (t.ex. via valfri registrar) och lägg till DNS-zonen i ditt Cloudflare-konto.
2. **Skapa en namngiven Cloudflare Tunnel** (i en vanlig PowerShell):
   ```powershell
   cloudflared tunnel login
   cloudflared tunnel create dela-prod
   ```
3. **Koppla domänen till tunneln via DNS:**
   ```powershell
   cloudflared tunnel route dns dela-prod <DIN-PERMANENTA-DOMÄN>
   ```
   Skapa sedan `C:\Users\levi\.cloudflared\config.yml` utifrån mallen [docs/templates/cloudflared-config.yml.example](./templates/cloudflared-config.yml.example) (ersätt `[FYLL_I_DITT_CLOUDFLARE_TUNNEL_UUID]` och `[FYLL_I_DIN_PERMANENTA_DOMÄN]`).
4. **Konfigurera serverns publika URL och operatörsuppgifter:** Kopiera [docs/templates/server.env.example](./templates/server.env.example) till `C:\Users\levi\.dela-config\server.env` (utanför Git-repot) och begränsa filrättigheterna till ditt konto. Fyll i `DELA_OPERATOR_NAME` och `DELA_SUPPORT_EMAIL`.
5. **Konfigurera CORS och proxy-trust i `server.env`:** Ange `DELA_CORS_ORIGINS=https://<DIN-PERMANENTA-DOMÄN>`, `DELA_ALLOW_LAN_ORIGINS=false`, `DELA_TRUST_PROXY=loopback` och `DELA_HOST=127.0.0.1`. *(Tauri-klienternas egna origins `tauri://localhost`, `http://tauri.localhost` och `https://tauri.localhost` tillåts automatiskt av servern även i produktionsläge.)*
6. **Starta servern säkert och installera tunneln som tjänst:**
   - Ta först en manuell backup med `scripts\server-backup.ps1`.
   - Starta nya servern via `scripts\start-dela-production.ps1` (eller registrera schemalagd tjänst med `scripts\setup-windows-production-server.ps1` när du godkänner det).
   - Installera tunneln i Administratörs-PowerShell:
     ```powershell
     cloudflared service install
     Start-Service cloudflared
     ```
7. **Verifiera HTTPS och HSTS:**
   ```powershell
   Invoke-WebRequest -Uri "https://<DIN-PERMANENTA-DOMÄN>/api/health" | Select-Object StatusCode, @{n='HSTS';e={$_.Headers['Strict-Transport-Security']}}, Content
   ```
   Kontrollera `StatusCode = 200`, `database = ok`, `HSTS` på plats samt att `/privacy`, `/terms` och `/delete-account` svarar `200 OK`.
8. **Verifiera WebSocket (`wss://`):** Öppna appen mot `https://<DIN-PERMANENTA-DOMÄN>`, logga in och bekräfta att anslutningen går över engångs-WS-ticket (`POST /api/auth/ws-ticket` → `wss://<DIN-PERMANENTA-DOMÄN>/ws?ticket=...`) och att realtidsritning synkas.
9. **Verifiera FCM:** Kontrollera att `/api/health` rapporterar `"fcmConfigured": true` (läser `apps\server\data\firebase-service-account.json` automatiskt) och att Android-klienten registrerar sin FCM-token via `PUT /api/devices/:id/push-token`.
10. **Verifiera anslutning över mobilnät (4G/5G):** Bygg signerad produktions-APK/AAB och Windows-release med din permanenta adress via:
    ```powershell
    powershell -ExecutionPolicy Bypass -File scripts\build-android-release.ps1 -ProductionServerUrl "https://<DIN-PERMANENTA-DOMÄN>"
    powershell -ExecutionPolicy Bypass -File scripts\build-windows-release.ps1 -ProductionServerUrl "https://<DIN-PERMANENTA-DOMÄN>"
    ```
    Stäng av Wi-Fi på telefonen, logga in över 4G/5G och verifiera både **Send Dela** och **Sticky Notes** med stängd app.

---

## 3. Produktionskonfiguration (`server.env`)

Se färdig mall utan påhittade värden i [docs/templates/server.env.example](./templates/server.env.example). Kopiera den till `C:\Users\levi\.dela-config\server.env` och fyll i dina riktiga uppgifter.

---

## 4. Automatisk start, kraschomstart, viloläge & brandvägg

Kör först en torrkörning (`-WhatIf`) och därefter skarpt i **Administratörs-PowerShell**:

```powershell
powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Dela\scripts\setup-windows-production-server.ps1 -WhatIf
powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Dela\scripts\setup-windows-production-server.ps1
```

Skriptet konfigurerar automatiskt:
- **Ingen sömn på nätström:** `powercfg /change standby-timeout-ac 0` och `hibernate-timeout-ac 0`.
- **Brandvägg:** Blockerar inkommande TCP `4000` externt (utöver att servern bara lyssnar på `127.0.0.1`). Cloudflare Tunnel använder endast utgående anslutningar — noll portöppningar i routern!
- **Schemalagd aktivitet `DelaServerProduction`:** Startar `scripts/start-dela-production.ps1` vid Windows-start och startar automatiskt om vid krasch (`RestartInterval = 1 min`, `RestartCount = 999`).
- **Daglig backup `DelaServerDailyBackup`:** Kör `scripts/server-backup.ps1` kl. 03:30 varje natt till `C:\Users\levi\DelaBackups` (14 dagars historik).
- **Övervakning `DelaServerHealthMonitor`:** Kör `scripts/server-health-monitor.ps1` var 15:e minut och loggar hälsa, FCM-status, ledigt diskutrymme och DB/upload-storlek till `apps\server\data\logs\health-monitor.log`.

---

## 5. Säkerhetskopiering & återställning

### Manuell backup
```powershell
powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Dela\scripts\server-backup.ps1
```
- Använder SQLite `VACUUM INTO` (kraschsäker även när servern kör) + `PRAGMA integrity_check`.
- **Hemligheter sparas ALDRIG i vanliga backuper:** `.jwt-secret`, `firebase-service-account.json` och `.env` exkluderas alltid. Förvara separata krypterade kopior av dessa samt din Android upload-keystore i lösenordshanterare + krypterad USB-sticka.
- NTFS-behörigheter på `C:\Users\levi\DelaBackups` begränsas till ditt användarkonto och `SYSTEM`.

### Återställning (verifierad i isolerat test)
1. Stoppa `DelaServerProduction` (och vänta tills `node.exe` avslutat):
   ```powershell
   Stop-ScheduledTask -TaskName DelaServerProduction
   ```
2. Kör återställningsskriptet:
   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Dela\scripts\server-restore.ps1 `
     -BackupDir "C:\Users\levi\DelaBackups\dela-backup-YYYY-MM-DD_HH-mm-ss" `
     -TargetDataDir "C:\Users\levi\Desktop\Dela\apps\server\data"
   ```
   Skriptet verifierar SHA-256 på varje fil i `manifest.json`, kör `PRAGMA integrity_check` före och efter, sparar automatiskt en för-återställningskopia av befintlig DB, och rör aldrig `.jwt-secret` eller `firebase-service-account.json`.
3. Starta servern igen:
   ```powershell
   Start-ScheduledTask -TaskName DelaServerProduction
   ```

---

## 6. Samordnad driftsättning av ny server + klienter (Protokollkompatibilitet v0.1.0 / F-11)

> **Viktigt:** Server och klienter hör ihop enligt följande versioner:
> - **Server (`@dela/server` `0.1.0`, migration `001`–`007`):** Kräver `F-11` (`POST /api/auth/ws-ticket` för webb/Tauri och `Authorization: Bearer` för Android LAN-WS) och avvisar äldre `/ws?token=...`-anslutningar med `401`.
> - **Klienter (`@dela/client` `0.1.0`, Android `versionCode 1000` / `0.1.0`, Windows `0.1.0`):** Använder engångs-WS-ticket, `SurfaceRenderDocument` v1 (inkl. icke-destruktiva bildfilter, penselopacitet och `zIndex`-lagerordning), dataminimerad FCM-väckning och `PATCH /api/sticky-notes/:id`.

**Aktivera enbart schemalagd daglig backup (aktiveras INTE automatiskt utan ditt beslut):**
```powershell
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "C:\Users\levi\Desktop\Dela\scripts\server-backup.ps1" -BackupRoot "C:\Users\levi\DelaBackups"'
$trigger = New-ScheduledTaskTrigger -Daily -At 3:30am
Register-ScheduledTask -TaskName 'DelaServerDailyBackup' -Action $action -Trigger $trigger -RunLevel Highest -Force
```

**Rekommenderad övergångsordning (0 dataförlust):**
1. **Ta full backup först** med `scripts/server-backup.ps1` mot aktiv `apps\server\data\`.
2. **Verifiera att ny klientbuild är klar** (ny signerad Android `.aab`/`.apk` via `scripts/build-android-release.ps1` och Windows-release via `scripts/build-windows-release.ps1` med samma permanenta `https://<DIN-PERMANENTA-DOMÄN>`).
3. **Stoppa gamla serverprocessen** (port 4000) och Quick Tunnel.
4. **Starta nya servern** via `scripts/start-dela-production.ps1` (kör migration `006_terms_acceptance` och `007_pending_file_deletions` automatiskt och säkert vid uppstart; befintliga användare och `N=16384`-lösenord fortsätter fungera och uppgraderas transparent till `N=32768` vid inloggning).
5. **Starta namngiven Cloudflare Tunnel** (`Start-Service cloudflared`) och verifiera:
   - `https://<DIN-PERMANENTA-DOMÄN>/api/health` → `200 ok`, `fcmConfigured: true`, `Strict-Transport-Security`-header på plats.
   - `https://<DIN-PERMANENTA-DOMÄN>/privacy`, `/terms` och `/delete-account` → `200 OK`.
6. **Uppdatera Android- och Windows-testare** till den nya releasen samtidigt så inga protokollkonflikter uppstår.
7. **Rollback vid behov:** Stoppa nya servern, återställ backup med `scripts/server-restore.ps1`.
