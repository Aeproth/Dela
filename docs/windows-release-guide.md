# Dela – Windows 11 Release- & Testguide

Denna guide beskriver hur Dela för Windows 11 byggs, installeras, konfigureras och testas säkert.

---

## 1. Skillnad mellan Windows Testversion och Produktionsrelease

| Variant | Fil | Serveradress & transport | Datakatalog | Syfte |
|---|---|---|---|---|
| **Isolerad Testversion (debug + inbäddad frontend)** | `apps\client\src-tauri\target\debug\dela-desktop.exe` | Tillåter lokal HTTP `http://127.0.0.1:4100` via `DELA_TEST_DATA_DIR` | `C:\Users\levi\.dela-test-env\windows-client\` + `windows-webview2\` | Intern testning mot isolerad testserver (port `4100`) utan att påverka produktionsdata |
| **Produktionsrelease (EXE / MSI / NSIS)** | `dela-desktop.exe`, `Dela_0.1.0_x64_en-US.msi`, `Dela_0.1.0_x64-setup.exe` | **Kräver HTTPS** (release-CSP blockerar klartext `http://` och har ingen `127.0.0.1`-reservadress) | `%LOCALAPPDATA%\Dela\` + `%LOCALAPPDATA%\com.dela.app\` | Skarp användning mot din permanenta HTTPS-domän |

---

## 2. Bygga Windows-produktionsrelease med permanent HTTPS-domän

När du har skaffat din permanenta domän och kopplat den till din namngivna Cloudflare Tunnel, bygg Windows-releasen med samma adress som Android-releasen:

```powershell
powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Dela\scripts\build-windows-release.ps1 `
  -ProductionServerUrl "https://<DIN-PERMANENTA-DOMÄN>"
```

Skriptet:
1. Kontrollerar att adressen använder `https://` och avvisar `localhost`, `127.0.0.1`, privata LAN-IP och `*.trycloudflare.com`.
2. Sätter `VITE_API_BASE_URL` och `DELA_DEFAULT_SERVER_URL` till din domän och kör `npm.cmd run tauri:build`.
3. Kontrollerar att det färdiga frontend-paketet inte innehåller `127.0.0.1` eller `trycloudflare.com` och att den valda domänen finns inbäddad.
4. Verifierar att `dela-desktop.exe`, `.msi` och `-setup.exe` skapats.

---

## 3. Installation, uppgradering & databevarande

- **NSIS-installerare (rekommenderad för slutanvändare):** `apps\client\src-tauri\target\release\bundle\nsis\Dela_0.1.0_x64-setup.exe`
- **MSI-installerare:** `apps\client\src-tauri\target\release\bundle\msi\Dela_0.1.0_x64_en-US.msi`
- **Databevarande vid uppdatering/ominstallation:** Programfilerna installeras i användarens eller systemets programkatalog, medan användarens inställningar (`native_config.json`), DPAPI-krypterade autentiseringstokens (`auth_tokens.dpapi`) och säkerhetskopierade originalbakgrunder (`wallpapers\`) lagras separat i `%LOCALAPPDATA%\Dela\`. En uppdatering eller ominstallation av MSI/NSIS raderar därför inte användarens lokala data.
- **Avinstallation:** Avinstallera via **Windows Inställningar → Appar → Installerade appar → Dela**.

---

## 4. Plattformskapacitet & kända Windows-begränsningar

- **Stöds och implementerat:** Skrivbordsbakgrund på en eller flera skärmar (`IDesktopWallpaper` COM + `SystemParametersInfoW`), automatisk backup/återställning av `TranscodedWallpaper`, systemfält (`--background`), DPAPI-krypterat tokenvalv, WinRT-toastnotiser, flytande Sticky Overlay, opt-in autostart i `HKCU\...\Run\Dela` (AV som standard) och inbäddad Google Noto Color Emoji.
- **Stöds INTE (OS-begränsning):** Programmatisk ändring av **Windows låsskärmsbakgrund** kräver en MSIX-paketerad appidentitet (`UserProfilePersonalizationSettings`) och är inte tillgänglig i fristående `.exe`-, MSI- eller NSIS-byggen. Dela utlovar därför inte låsskärmsbakgrund på Windows.
- **Ej kodsignerad med kommersiellt EV-certifikat:** Vid installation av egna lokalt byggda `.exe`/`.msi`-paket på andra Windows-datorer kan Windows SmartScreen visa en varning om okänd utgivare tills binären kodsigneras med ett giltigt Windows Code Signing-certifikat.
