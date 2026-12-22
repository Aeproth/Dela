# Pane – Fysisk testplan (OnePlus 9 OxygenOS 14 & Windows 11)

Denna testplan är utformad för manuell fysisk verifiering på **OnePlus 9 (OxygenOS 14)** och **Windows 11** mot den isolerade testservern på port `4100` (se [docs/TEST_ENVIRONMENT.md](./TEST_ENVIRONMENT.md)).

> **Viktigt:** Samtliga fall nedan kräver fysisk hårdvara och har **inte** kunnat exekveras automatiskt i en miljö utan ansluten telefon. Fyll i kolumnen **Faktiskt resultat** och **Status** (`Godkänd` / `Underkänd`) under testkörningen.

---

## Förberedelser (körs innan Test 1)

1. Starta isolerad testserver på Windows:
   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Pane\scripts\pane-test-env.ps1 -Action start
   ```
2. Installera **Pane Test** (`com.pane.app.test`) på OnePlus 9:
   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Pane\scripts\pane-test-env.ps1 -Action install-android-test
   ```
3. Starta isolerad Windows-klient:
   ```powershell
   powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Pane\scripts\pane-test-env.ps1 -Action start-windows
   ```
4. Verifiera att Windows-produktionen på port `4000` är helt orörd (du ansluter endast mot port `4100`).

---

## Del 1 – OnePlus 9 (OxygenOS 14)

### T-AND-01: Installation sidomonterat & första uppstart
- **Förutsättningar:** OnePlus 9 ansluten med USB-felsökning, eller `app-universal-debug.apk` överförd till telefonen.
- **Steg:**
  1. Kör `install-android-test.ps1` (eller installera `app-universal-debug.apk` manuellt).
  2. Kontrollera appikonen **Pane Test** i applådan (separat från eventuell befintlig **Pane**).
  3. Öppna **Pane Test**.
- **Förväntat resultat:** Appen startar utan krasch, visar inloggningsskärmen och visar fältet för serveradress automatiskt. Befintlig produktionsapp (`com.pane.app`) påverkas inte.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-AND-02: Serverkonfiguration, felhantering & inloggning
- **Förutsättningar:** T-AND-01 klar; testservern kör på port `4100`.
- **Steg:**
  1. Testa först en ogiltig adress (t.ex. `ftp://fel` eller tom adress) och tryck **Save Server** / **Continue**.
  2. Ange `http://<DITT-LAN-IP>:4100` och tryck **Save Server**.
  3. Logga in med `test_android` / `PaneTestLocal123!`.
- **Förväntat resultat:** Ogiltig adress avvisas med tydligt felmeddelande. Med rätt LAN-adress laddas sidan om, inloggning lyckas, enheten registreras och den minimalistiska hemvyn visas med rund profil-canvas uppe till vänster, sökfält, vänlista (`Test Windows (PC)`, `Test Disposable Account`) samt toppknappar för Sticky Notes (med oläst-räknare `1`), Vänner och Inställningar.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-AND-03: Registrering med villkorsgodkännande & profil
- **Förutsättningar:** Utloggad i Pane Test (eller använd ett temporärt testkonto).
- **Steg:**
  1. Växla till **Create Account**, fyll i nya testuppgifter och försök trycka **Create Pane Account** utan att kryssa i villkorsrutan.
  2. Kryssa i villkorsrutan, slutför registrering, öppna **Inställningar / Profil**, ändra visningsnamn och ladda upp en avatar.
  3. Logga ut och logga in som `test_android` igen.
- **Förväntat resultat:** Registrering blockeras utan ikryssad villkorsruta; efter godkännande skapas kontot, profiländring & avatar sparas och finns kvar efter omstart av appen.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-AND-04: Vänner, sökning, inbjudan & blockering
- **Förutsättningar:** Inloggad som `test_android`.
- **Steg:**
  1. Sök efter användare i hemvyns sökfält.
  2. Öppna **Vänner & säkerhet**, skapa en inbjudningskod.
  3. Blockera `test_delete`, kontrollera att denne försvinner från vänlistan och syns under Blockerade. Avblockera därefter igen.
- **Förväntat resultat:** Sökning, inbjudningskod, blockering och avblockering fungerar utan fel.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-AND-05: Pane Studio – Ritning, penselopacitet, filter, lager & emojis
- **Förutsättningar:** Inloggad som `test_android`, öppna den delade Panen med `Test Windows (PC)`.
- **Steg:**
  1. Ladda upp ett foto från galleriet via **Photo**.
  2. Tryck **Filters**, prova **B&W**, **Sepia**, **Warm**, **Cool** och dra i reglagen (Brightness, Contrast, Saturation, Tone). Tryck **Undo** och kontrollera att originalfotot är orört.
  3. Välj **Draw**, testa olika penslar och sänk **Opacity** till ~40 % och rita ovanpå fotot.
  4. Infoga en emoji (via sökfält + hudton i Noto Emoji), en sticker, en pil/form och en text.
  5. Välj ett objekt i **Select**, byt lagerordning med **Forward** / **Back**, rotera/ändra storlek.
  6. Exportera via nedladdningsknappen och öppna Panen på nytt.
- **Förväntat resultat:** Samtliga verktyg, opacitet, icke-destruktiva filter, lagerordning och Undo/Redo fungerar mjukt och finns kvar oförändrade efter stängning och återöppning.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-AND-06: Personlig canvas – Set My Wallpaper & Send to Friend
- **Förutsättningar:** Inloggad som `test_android`.
- **Steg:**
  1. Tryck på den runda profil-canvasen uppe till vänster för att öppna din personliga canvas.
  2. Lägg till ett foto/filter eller ritning och tryck **Set My Wallpaper**.
  3. Kontrollera telefonens hemskärm och låsskärm (notera eventuell OxygenOS-begränsning på låsskärmen).
  4. Tryck **Send to Friend** och välj `Test Windows (PC)`.
- **Förväntat resultat:** Egna hemskärmsbakgrunden (och låsskärm där OxygenOS tillåter) uppdateras. Om OxygenOS begränsar låsskärmen ska appen rapportera ärligt att endast hemskärmen ändrades (aldrig falsk grön låsskärmsstatus). `Send to Friend` skickar en kopia till `Test Windows` utan att ge denne tillgång till din personliga canvas.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-AND-07: Android Sticky Notes & Sticky Board-widget
- **Förutsättningar:** Inloggad som `test_android`.
- **Steg:**
  1. Lägg till widgeten **Pane Test Sticky Board** på telefonens hemskärm.
  2. Öppna **Sticky Notes** i appen, markera den förskapade lappen som läst (verifiera att oläst-räknaren minskar).
  3. Skicka en ny Sticky Note med text, handritad skiss, färgtema och auto-utgång (`24 hours`) till `Test Windows (PC)`.
  4. Redigera din skickade Sticky Note och testa därefter radering på en extra testlapp.
  5. Öppna den mottagna lappen från `Test Windows` och verifiera att du **inte** kan redigera den, men kan rapportera den.
- **Förväntat resultat:** Sticky Board-widgeten renderar lappar skarpt utan krasch; oläst-räknare, skapande, redigering, utgångstid, radering och behörighetsgränser fungerar korrekt.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

---

## Del 2 – Windows 11

### T-WIN-01: Start, inloggning & isolering från produktion
- **Förutsättningar:** Testserver på port `4100` igång; kör `-Action start-windows`.
- **Steg:**
  1. Kontrollera att fönstret startar mot `http://127.0.0.1:4100` utan att röra produktionsinställningar.
  2. Logga in med `test_windows` / `PaneTestLocal123!`.
- **Förväntat resultat:** Inloggning lyckas, DPAPI-token sparas i `C:\Users\levi\.pane-test-env\windows-client\auth_tokens.dpapi`, hemvyn visas korrekt.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-WIN-02: Desktop wallpaper, flera skärmar & återställning
- **Förutsättningar:** Inloggad som `test_windows` på Windows 11.
- **Steg:**
  1. Öppna personliga canvasen, rita något med färg/emoji/filter och tryck **Set My Wallpaper**.
  2. Kontrollera skrivbordsbakgrunden på primär och sekundär skärm.
  3. Testa att återställa ursprunglig bakgrund via systemfältsmenyn (**Restore Original Wallpaper**).
- **Förväntat resultat:** Skrivbordsbakgrunden uppdateras och återställs korrekt. *(Obs: Windows låsskärm stöds ej i opackad `.exe`/MSI/NSIS och ska inte utlovas.)*
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-WIN-03: Systemfält, notiser, Sticky Overlay & autostart
- **Förutsättningar:** Inloggad som `test_windows`.
- **Steg:**
  1. Stäng huvudfönstret med krysset och verifiera att Pane minimeras till systemfältet (tray).
  2. Högerklicka på tray-ikonen och testa menyvalen (Open, Sync Now, Toggle Sticky Overlay).
  3. Kontrollera att en inkommande Sticky Note från `test_android` visar både WinRT-toastnotis och den flytande **Sticky Overlay**-rutan (testa dra rutan, klicka **Mark Read** och **Open Pane**).
  4. Testa inställningen för opt-in autostart under Inställningar (kontrollera att den är AV som standard och går att slå på/av).
- **Förväntat resultat:** Systemfält, toastnotiser, flytande overlay och opt-in autostart fungerar stabilt utan krascher.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-WIN-04: Produktionsinstallerare (MSI / NSIS) – valfri installationskontroll
- **Förutsättningar:** När du vill testa riktiga installationspaketet (`Pane_0.1.0_x64-setup.exe` eller `Pane_0.1.0_x64_en-US.msi`).
- **Steg:**
  1. Kör installeraren, starta installerad **Pane**, verifiera att serverfältet öppnas (HTTPS krävs i release) och testa avinstallation.
  2. Verifiera att avinstallation/ominstallation bevarar användardata i `%LOCALAPPDATA%\Pane` enligt design.
- **Förväntat resultat:** Installation, uppstart och avinstallation fungerar rent.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

---

## Del 3 – Android ↔ Windows tillsammans (kritiska E2E-scenarier)

### T-E2E-01: Realtidssamarbete i delad canvas (ingen automatisk bakgrundsändring!)
- **Förutsättningar:** `test_android` (OnePlus 9) och `test_windows` (Windows 11) har samma delade Pane öppen.
- **Steg:**
  1. Rita ett streck med 50 % opacitet på Windows och lägg till en emoji på Android.
  2. Kontrollera att ändringarna syns i realtid i båda apparna **utan** att någons OS-bakgrund ändras automatiskt.
- **Förväntat resultat:** Live-synk av ritning/filter/lager i Studio utan oönskad bakgrundsändring.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-E2E-02: Engångsgodkännande + Send Pane (Windows → Android, öppen & stängd app)
- **Förutsättningar:** Båda enheterna inloggade mot port `4100`.
- **Steg:**
  1. Tryck **Send Pane** på Windows → verifiera att OnePlus 9 får en förfrågan om betrodd enhet och **inte** ändrar bakgrund förrän du godkänner.
  2. Godkänn förfrågan en gång på OnePlus 9 (under Betrodda enheter). Kontrollera att bakgrunden uppdateras (med filter, opacitet och lagerordning).
  3. **Stäng Pane Test helt** (svep bort från senaste appar) och lås telefonens skärm (med LAN-bakgrundssynk aktiv i testläge).
  4. Ändra bilden på Windows och tryck **Send Pane** igen.
  5. Vänta några sekunder, väck telefonen och kontrollera både **hemskärm** och **låsskärm** (notera särskilt hur OxygenOS 14 hanterar låsskärmen).
- **Förväntat resultat:** Bakgrunden uppdateras automatiskt efter engångsgodkännandet, utan dubblettnotiser. Om OxygenOS 14 begränsar låsskärmen rapporteras detta tydligt i status/notis medan hemskärmen uppdateras.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-E2E-03: Send Pane i andra riktningen (Android → Windows)
- **Förutsättningar:** Windows-klienten minimerad till systemfältet.
- **Steg:**
  1. Lägg till ett filter + text på delade Panen i **Pane Test** på OnePlus 9 och tryck **Send Pane**.
  2. Godkänn förfrågan en gång på Windows (om inte redan godkänd).
  3. Gör ytterligare en ändring på Android och tryck **Send Pane** igen medan Windows-fönstret är gömt i systemfältet.
- **Förväntat resultat:** Windows skrivbordsbakgrund uppdateras automatiskt med rätt filter och lagerordning, och en WinRT-toastnotis visas.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-E2E-04: Offline-mottagare & återanslutning
- **Förutsättningar:** Aktivt engångsgodkännande mellan enheterna.
- **Steg:**
  1. Slå på **Flygplansläge** (stäng av Wi-Fi) på OnePlus 9.
  2. Gör 2 snabba ändringar på Windows och tryck **Send Pane** efter varje ändring. Verifiera att Windows visar köad offline-status.
  3. Slå på Wi-Fi igen på OnePlus 9 och vänta upp till 15 sekunder (eller öppna appen).
- **Förväntat resultat:** Endast den **senaste** uppdateringen appliceras (coalesced, ingen gammal överskrivning och inga dubbletter).
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-E2E-05: Återkallat godkännande & blockering
- **Förutsättningar:** Aktivt engångsgodkännande mellan `test_android` och `test_windows`.
- **Steg:**
  1. Gå till **Inställningar → Betrodda enheter** på OnePlus 9 och återkalla godkännandet för `test_windows`.
  2. Tryck **Send Pane** från Windows → verifiera att telefonens bakgrund **inte** ändras.
  3. Blockera `test_windows` tillfälligt → försök skicka både **Send Pane** och en **Sticky Note** från Windows → verifiera att båda nekas.
- **Förväntat resultat:** Återkallande stoppar leverans omedelbart; blockering nekar både Send Pane och Sticky Notes.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-E2E-06: Kontoborttagning & bevarande av delad bildfil (F-09 + DEL 8)
- **Förutsättningar:** `test_delete` och `test_android` är vänner i den isolerade testmiljön.
- **Steg:**
  1. Logga in som `test_delete` (t.ex. i webbläsare eller Windows testklient), öppna delad Pane med `test_android`, ladda upp en bild som bakgrund och ladda även upp en egen profilavatar.
  2. Öppna Panen på `test_android` och kontrollera att bilden syns.
  3. Gå till **Profil → Delete Account** som `test_delete`, bekräfta med lösenord + `DELETE`.
  4. Ladda om Panen på `test_android` (eller öppna den igen).
- **Förväntat resultat:** `test_delete` loggas ut permanent och kan inte logga in igen, profilavataren är borttagen, men den delade bakgrundsbilden i `test_android`s kvarvarande Pane fortsätter laddas utan fel.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-E2E-07: Verkliga FCM-pushnotiser över mobilnät (4G/5G) — separat steg efter permanent domän
- **Förutsättningar:** Permanent HTTPS-domän + namngiven Cloudflare Tunnel + signerad release-APK/AAB (`com.pane.app`) med produktionens `google-services.json`. *(Gäller inte LAN-testläget på port `4100` där FCM är avstängt.)*
- **Steg:**
  1. Stäng av Wi-Fi på OnePlus 9 (endast 4G/5G), stäng Pane helt och lås skärmen.
  2. Skicka både en **Send Pane** och en **Sticky Note** från Windows.
- **Förväntat resultat:** FCM väcker appen inom sekunder, `PaneSyncWorker` hämtar innehåll autentiserat över HTTPS (aldrig klartext i FCM), uppdaterar bakgrund/widget och visar notis.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd  [ ] Uppskjuten tills permanent domän är klar`

---

## Del 4 – De fyra nya funktionerna (OnePlus 9 & Windows 11, port 4100)

### T-NEW-01: Väns delade bakgrundsbild direkt i Studio
- **Förutsättningar:** Både `test_android` (OnePlus 9) och `test_windows` (Windows 11) inloggade mot port `4100`.
- **Steg:**
  1. På OnePlus 9 (`test_android`): gå till **Settings → My Shared Original Wallpaper**, kontrollera den ärliga OS-notisen, tryck **Import Original Wallpaper** och välj ett tydligt foto. Verifiera förhandsvisning och grön badge **Shared with Friends**.
  2. På Windows 11 (`test_windows`): tryck på **Test Android (OnePlus)** i vänlistan.
  3. Verifiera att OnePlus-användarens delade bakgrundsbild öppnas direkt som bas i Studio med indikatorn **Editing Test Android (OnePlus)'s wallpaper**.
  4. Växla till **Blank Black**, växla tillbaka med **Load Test Android (OnePlus)'s Wallpaper**, rita ovanpå och tryck **Send Pane**.
  5. På OnePlus 9: tryck **Pause Sharing** (eller **Remove**) i **My Shared Original Wallpaper** och kontrollera på Windows att bakgrunden inte längre kan hämtas.
- **Förväntat resultat:** Delad bakgrund visas endast för accepterade vänner när delning är på, öppnas icke-destruktivt i Studio, kan växlas fram/tillbaka och respekterar paus/återkallning omedelbart.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-NEW-02: Inbyggd kamera i Studio (Android & Windows)
- **Förutsättningar:** Inloggad i Studio på både OnePlus 9 och Windows 11.
- **Steg:**
  1. **OnePlus 9:** Öppna en Pane → tryck **Camera** → välj **Selfie (Front)** → godkänn kamerabehörighet → ta en selfie. Kontrollera förhandsvisning (rätt orientering!), testa **Retake**, välj därefter **Back Camera**, ta en bild och tryck **Use Photo in Studio**. Verifiera att bilden öppnas direkt i Studio och **inte** skickas automatiskt eller sparas i galleriet. Testa även att avbryta kameran (Cancel).
  2. **Windows 11:** Öppna en Pane → tryck **Camera**. Om webbkamera finns: testa förhandsvisning, **Switch Camera**, **Capture Photo**, **Retake** och **Use Photo in Studio**. Om webbkamera saknas eller nekas: verifiera tydligt felmeddelande + knappen **Upload Photo Instead**.
- **Förväntat resultat:** Både front- och bakkamera på Android (med rätt EXIF-rotation) samt Windows webbkamera/reservflöde fungerar rent utan krasch, utan automatisk sändning och utan skräpfiler i galleriet.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-NEW-03: Riktigt optiskt Fisheye-filter (0 %–100 %, Undo/Redo, Export & Synk)
- **Förutsättningar:** Ett foto eller kamerabild öppet i Studio.
- **Steg:**
  1. Tryck **Filters** → välj förvalet **Fisheye**. Verifiera tydlig konvex optisk fisheye-förvrängning (inte bara färgtoning) i live-förhandsvisningen.
  2. Dra i **Fisheye**-reglaget från `0%` → `25%` → `50%` → `75%` → `100%` och kombinera med t.ex. **Warm** + ritning/emoji ovanpå.
  3. Tryck **Undo** och **Redo** och kontrollera att originalfotot alltid bevaras oförstört.
  4. Exportera som PNG (Download-ikon) och kontrollera att fisheye-effekten finns med i PNG-filen.
  5. Tryck **Send Pane** från Windows → OnePlus 9 (och tvärtom) och verifiera att fisheye-förvrängningen matchar på mottagarens bakgrundsbild.
- **Förväntat resultat:** Verklig optisk fisheye-förvrängning i förhandsvisning, export och både Windows- och Android-bakgrund, helt icke-destruktiv och ångringsbar.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-NEW-04: 24-timmars tillfällig bakgrund, Save to Gallery, Keep Permanent & Restore Now
- **Förutsättningar:** `test_android` har importerat sin originalbakgrund (`T-NEW-01`) och godkänt `test_windows` en gång.
- **Steg:**
  1. Skicka en redigerad Pane från Windows → OnePlus 9. Verifiera på OnePlus 9 att bannern **Temporary Pane wallpaper** visas med live-nedräkning (`Restores in 23h 59m left`) och ärlig hem-/låsskärmsstatus.
  2. Tryck **Save to Gallery** → verifiera att en riktig bildfil skapas i telefonens galleri (`Pictures/Pane`).
  3. Tryck **Restore Original Now** → bekräfta → verifiera att originalbakgrunden återställs på telefonen medan den sparade galleribilden i `Pictures/Pane` finns kvar orörd.
  4. Skicka en ny Pane från Windows → OnePlus 9, tryck **Keep Permanent** → bekräfta → verifiera att nedräkningen försvinner och bakgrunden inte återställs.
  5. Skicka en tredje Pane från Windows → OnePlus 9 (låt den vara aktiv), starta om telefonen (eller stäng appen helt) och verifiera efter omstart att nedräkningen fortfarande är aktiv (och låt en testbakgrund sitta 24 timmar för full verklig automatisk återställning).
  6. Testa samma flöde i omvänd riktning (Android → Windows) inklusive **Save to Gallery** (kontrollerar `Pictures\Pane`), **Restore Original Now** och **Keep Permanent**.
- **Förväntat resultat:** Nedräkning startar först efter verklig applicering, gallerikopian påverkas aldrig av återställning, **Keep Permanent** avbryter återställning, **Restore Original Now** återställer originalet direkt, och aktiv 24h-återställning överlever appstängning och omstart.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-NEW-05: Absolut skydd av originalbakgrunden (Regel 1–10: sekventiella sändningar, saknad backup, Keep Permanent-befordran, Hem vs Låsskärm)
- **Förutsättningar:** OnePlus 9 (`test_android`) och Windows 11 (`test_windows`) inloggade mot port `4100`.
- **Steg:**
  1. **Saknad backup på Android 13/14+ (Regel 8):** Rensa/ta bort delad originalbakgrund på OnePlus 9 (**Settings → My Shared Original Wallpaper → Remove**) om ingen lokal backup finns, och skicka en tillfällig bakgrund från Windows. Verifiera att OnePlus 9 **inte** skriver över telefonens riktiga bakgrund utan istället håller tillbaka uppdateringen och visar tydligt meddelande (**Held Back · Backup Required**).
  2. **Originalbackup + sekventiella tillfälliga sändningar (Regel 1, 2, 3, 4):** Spara din riktiga originalbakgrund (**Bild A**) i **My Shared Original Wallpaper** på OnePlus 9 (samt testa även Windows direkt mot din riktiga skrivbordsbakgrund **Bild A**). Skicka tillfällig **Bild B** från Windows → verifiera att **Bild B** visas. Skicka därefter direkt tillfällig **Bild C** medan **Bild B** fortfarande är aktiv → verifiera att **Bild C** visas. Tryck sedan **Restore Original Now** (eller låt 24h gå) och verifiera att exakt **Bild A** återställs — **aldrig** **Bild B**!
  3. **Keep Permanent blir nytt original (Regel 6):** Skicka **Bild D** som tillfällig bakgrund, välj **Keep Permanent** → skicka sedan ny tillfällig **Bild E** → återställ och verifiera att **Bild D** (det nya permanenta originalet) återställs, inte gamla **Bild A**.
  4. **Eget permanent bakgrundsbyte (Regel 5):** Medan en tillfällig bakgrund är aktiv, byt din egen permanenta bakgrund via **Set My Wallpaper** i personliga canvasen eller ladda upp en ny bild i **My Shared Original Wallpaper**. Verifiera att den gamla 24h-återställningen avbryts och att din nya permanenta bakgrund stannar kvar.
  5. **Separat Hem- och Låsskärm på OnePlus 9 (Regel 10):** Kontrollera att bannern och notiserna visar separata statusmärken för **Home** och **Lock**, och att en eventuell OxygenOS-begränsning på låsskärmen redovisas ärligt utan falsk grön status.
- **Förväntat resultat:** Originalbakgrunden bevaras alltid före första tillfälliga ändringen, skrivs aldrig över av sekventiella tillfälliga bilder, uppdateras säkert vid eget permanent byte eller Keep Permanent, och misslyckade backuper/återställningar rapporteras helt ärligt.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-NEW-06: Uppdaterad UX & buggfixar (Auto-apply original, Your Pane, Direktkamera, Filterpanel, Dark & Neon Pink)
- **Förutsättningar:** Nyombyggda `app-universal-debug.apk` på OnePlus 9 och `pane-desktop.exe` på Windows 11 anslutna mot port `4100`.
- **Steg:**
  1. **Dark Mode som standard + Neon Pink (båda enheter):** Starta appen första gången och verifiera att hela UI:t (inloggning, hemvy, Studio, inställningar, Sticky Notes) direkt är i mörkt tema utan ljusa fält. Öppna **Settings → Theme**, välj **Neon Pink**, verifiera omedelbar uppdatering utan omstart, starta om appen och verifiera att **Neon Pink** består. Växla tillbaka till **Dark**.
  2. **My Shared Original Wallpaper (överst + auto-apply):** Öppna **Settings** och verifiera att **My Shared Original Wallpaper** ligger högst upp med tydlig ikon, förhandsvisning och minimalistiska knappar. Välj en ny bild på OnePlus 9 och verifiera att telefonens egen bakgrund (Hem + Låsskärm där OxygenOS tillåter) byts **automatiskt** direkt. Gör samma på Windows 11 och verifiera att skrivbordsbakgrunden byts direkt. Kontrollera sedan att den andra enheten direkt ser bilden när din Pane öppnas.
  3. **Kamera utan förmeny (OnePlus 9 & Windows 11):** Öppna Studio → tryck **Camera**. Verifiera att **bakre kameran startar direkt** utan Selfie/Back-meny och utan lång text. Tryck på vänd-ikonen (`↺`) för att växla till selfie-kamera och tillbaka, ta en bild och verifiera att bilden öppnas direkt i Studio-editorn (utan `Camera capture failed` och utan automatisk sändning). Testa även avbryt (`✕`).
  4. **Filterpanel & Fisheye (OnePlus 9 & Windows 11):** Tryck **Filters** i Studio. Verifiera att filterpanelen **öppnas synligt direkt under canvasen** utan skroll och visar **`Original` · `B&W` · `Sepia` · `Warm` · `Cool` · `Fisheye`**. Prova varje filter och dra i **Fisheye**-reglaget (`0%–100%`), verifiera synlig optisk förvrängning i förhandsvisningen, **Undo/Redo**, PNG-export och sändning mellan enheterna.
  5. **Minimalistisk `Your Pane`-vy (båda riktningar):** Skicka en Pane Windows → OnePlus 9 och OnePlus 9 → Windows 11. Verifiera att kortet heter **`Your Pane`**, visar rund progressindikator + endast timmar (t.ex. **`23 h left`**) utan teknisk brus-text, och har exakt tre balanserade knappar: **`Save`**, **`Keep`** och **`Restore`**. Verifiera alla tre funktioner.
- **Förväntat resultat:** Samtliga buggar lösta på fysisk hårdvara, ren minimalistisk design i både Dark och Neon Pink, och fullt bevarat originalbakgrundsskydd.
- **Faktiskt resultat:** `______________________________`
- **Status:** `[ ] Godkänd  [ ] Underkänd`


---

## Del 5 – Masteruppdatering (Nya fysiska kontrollpunkter 2026-12-07)

### T-MASTER-01: Live-synk Windows 11 ↔ OnePlus 9 utan falsk "Queued offline"
- **Steg:** Logga in på både Windows 11 (`pane-desktop.exe` mot `http://127.0.0.1:4100`) och OnePlus 9 (`Pane Test` mot `http://192.168.3.2:4100`). Kontrollera att enheten visas som **Online** under Inställningar → Trusted Devices. Skicka en Pane från Windows till Android medan Pane Test är öppen.
- **Förväntat resultat:** Grön auto-försvinnande toast **`Pane sent!`** (ca 2,5 s), ingen falsk `"Queued offline"`, och OnePlus 9 uppdaterar bakgrunden direkt. Testa även att stänga Android / slå på flygplansläge, skicka en Pane (ska köas), och slå på Wi-Fi / öppna appen igen → bakgrunden ska levereras automatiskt vid återanslutning utan dubbletter.
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-MASTER-02: Windows testserveradress & Clear Saved Session
- **Steg:** Starta ombyggd `target\debug\pane-desktop.exe` direkt. Verifiera att serveradressen förifylls som `http://127.0.0.1:4100` utan produktionsinloggning från `%LOCALAPPDATA%\Pane`. Testa att spara serveradress och att logga in/ut och starta om appen.
- **Förväntat resultat:** Inget `"Sign out before changing the Pane server URL"`-lås, adressen sparas över omstart, och produktionsappen på port `4000` är helt opåverkad.
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-MASTER-03: Minimalistisk Studio, Clean New Photo, Mirror & Clear All
- **Steg:** Öppna Studio på både OnePlus 9 och Windows 11. Verifiera att hela bilden syns centrerad utan scroll, att endast den smala vänstra ikonraden syns (undermenyer stängda), att det inte finns några textbanderoller (`Custom photo for...` etc.), och testa **White / Black**-växlaren, **Filters/Fisheye**, **Crop/Rotate 90°/Mirror**, **Clear All** (bekräftelse + Undo/Redo) samt att ta en ny bild ovanpå befintliga ritningar (alla gamla lager/filter ska rensas helt).
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-MASTER-04: Universell Android-kamera (OnePlus 9), statisk bakgrund, Safe Area & 5 teman
- **Steg:**
  1. Tryck på Kamera-ikonen på OnePlus 9: verifiera direkt start (bakre kamera), byte till selfie, ta foto, Retake/Bekräfta, och naturlig skärpa/färg utan oönskade filter.
  2. Applicera bakgrund på OnePlus 9 och svep mellan hemskärmssidor: verifiera om OnePlus-launchern håller bilden statisk (dokumentera eventuell kvarvarande launcher-parallax).
  3. Inspektera statusfält, kamerahål och navigeringsfält i Hem, Inställningar, Studio och Inloggning (ingen text bakom statusfältet, ingen dubbel padding).
  4. Växla mellan samtliga 5 teman (**Aurora**, **Dark**, **Light**, **Neon Pink**, **Sunset**) i Inställningar, kontrollera kontrast/statusfält och verifiera att valt tema sparas efter omstart och ut-/inloggning.
- **Status:** `[ ] Godkänd  [ ] Underkänd`

---

## Del 6 – Mobilnavigering, horisontell Studio-meny, Skicka Pane, Offline-leverans, Aurora & Multitouch-zoom (2026-12-07)

### T-MOB-01: Androids tillbaka-knapp & svepgest (OnePlus 9)
- **Steg:**
  1. Öppna **Pane Test** på OnePlus 9 → gå till **Inställningar** → tryck telefonens tillbaka-knapp/svepgest → verifiera att du kommer tillbaka till hemvyn (appen stängs inte).
  2. Öppna en väns bakgrund i Studio → öppna t.ex. **Draw**-undermenyn → öppna **Clear All**-dialogen.
  3. Tryck tillbaka fyra gånger i rad och verifiera exakt stegordning: **Dialog stängs** → **Undermeny stängs** → **Studio stängs (tillbaka till vänlistan)** → **Hemvy visar toast `"Tryck tillbaka igen för att avsluta"`**.
  4. Tryck tillbaka en gång till inom 2 sekunder → verifiera att appen avslutas snyggt.
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-MOB-02: Horisontell svepbar Studio-meny, ren vy utan `"Test Windows (PC)"` & alltid synlig `Skicka Pane`
- **Steg:**
  1. Öppna `Test Windows (PC)` i Studio på både **OnePlus 9** (stående + liggande) och **Windows 11**.
  2. Verifiera att rubriken/inmatningsfältet `"Test Windows (PC)"` inte visas i Studio (men vännamnet syns i vänlistan), att hela verktygsraden sitter som en liten horisontellt svepbar bottenrad, att undermenyer öppnas kompakt precis ovanför bottenraden utan att skymma bilden, och att **`Skicka Pane`**-knappen alltid är tydligt synlig och lätttryckt i toppraden.
  3. Tryck **`Skicka Pane`** och verifiera grön **`Pane sent!`**-toast (~2,5 s) samt verklig leverans.
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-MOB-03: Verklig offline-/köad leverans (Windows ↔ Android utan att mottagaren är online)
- **Steg:**
  1. **Windows → offline Android:** Slå på flygplansläge eller stäng **Pane Test** helt på OnePlus 9. Redigera bakgrunden på Windows 11 och tryck **`Skicka Pane`**. Verifiera **`Pane sent!`** (köad på servern utan fel). Slå på Wi-Fi / öppna **Pane Test** på OnePlus 9 → verifiera att bakgrunden levereras och appliceras automatiskt utan manuell om-sändning och utan dubbletter.
  2. **Android → offline Windows:** Stäng Windows-klienten (`pane-desktop.exe`) helt. Redigera och tryck **`Skicka Pane`** på OnePlus 9 → starta sedan Windows-klienten igen → verifiera att skrivbordsbakgrunden uppdateras automatiskt vid uppstart.
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-MOB-04: Aurora som standardtema
- **Steg:**
  1. Installera/starta ren testprofil på både OnePlus 9 och Windows 11 → verifiera att **Aurora** är aktivt direkt från första starten (inloggning, hemvy, Studio, inställningar).
  2. Byt till ett annat tema (t.ex. **Sunset** eller **Dark**), starta om appen och verifiera att ditt valda tema behålls.
- **Status:** `[ ] Godkänd  [ ] Underkänd`

### T-MOB-05: Instagram-liknande multitouch pinch-to-zoom, tvåfingerspanorering & precisionsritning
- **Steg:**
  1. Öppna ett foto i Studio på **OnePlus 9** och välj **Draw** (tunn pensel).
  2. Zooma in med två fingrar (`2x–5x`) runt en specifik detalj i fotot och panorera med två fingrar. Verifiera att bilden zoomar mjukt kring fingrarna utan att ett oavsiktligt streck ritas.
  3. Rita fina detaljer i inzoomat läge → verifiera att strecken hamnar exakt under fingret.
  4. Byt färg/penselstorlek eller öppna/stäng verktygsundermenyn → verifiera att **zoomläget bibehålls**.
  5. Panorera till ett annat område, rita mer, dubbeltryck (eller tryck på den diskreta **Reset Zoom**-knappen) → verifiera mjuk återgång till `1x`.
  6. Exportera som PNG och tryck **`Skicka Pane`** → verifiera att hela oinzoomade bilden i full upplösning skickas med alla precisionsstreck exakt på rätt plats.
  7. Testa även `Ctrl + skroll` / styrplatta-pinch och panorering i Windows 11-klienten.
- **Status:** `[ ] Godkänd  [ ] Underkänd`
