# Pane – Slutkontroll, säkerhetsgranskning och produktionsplanering

- **Datum:** 2026-12-05
- **Omfattning:** Slutkontroll av senaste implementationen (Send to Friend, Sticky Notes-optimering, Google Noto Color Emoji), teknisk förstudie (stillastående Android-bakgrund & professionella bildfilter), fullständig säkerhetsgranskning (OWASP ASVS v4 / OWASP MASVS v2), praktiska isolerade penetrationstester samt produktions- och migreringsplan inför Google Play.
- **Ändringar gjorda i systemet under granskningen:** **Inga.** Inga källkodsfiler, säkerhetsinställningar, databasstrukturer, Firebase- eller Cloudflare-konfigurationer, beroenden eller byggen har ändrats. Live-servern (`port 4000`, `PANE_TRUST_PROXY=true`) och Cloudflare-tunneln körs orörda.

## Evidensnivåer i denna rapport

Varje slutsats är märkt enligt fyra tydliga nivåer:

- **[VERIFIERAT – PRAKTISKT TEST]** — Bekräftat genom körning av automatiserade tester (84/84 + Live Smoke) eller isolerade aktiva säkerhetstester (`T01`–`T15`) mot en temporär SQLite-instans.
- **[GRANSKAT I KÄLLKOD – EJ PRAKTISKT TESTAT]** — Verifierat genom källkods- och konfigurationsgranskning men ännu inte testat på fysisk slutenhet/produktionsmiljö.
- **[REKOMMENDATION / ANTAGANDE]** — Arkitekturrekommendationer, kostnadsuppskattningar (omräknade med ~11,2–11,5 SEK/EUR och ~10,5 SEK/USD inkl. 25 % svensk moms där tillämpligt) och antaganden inför publicering.
- **[KRÄVER YTTERLIGARE UNDERSÖKNING]** — Beteenden som beror på extern OEM-mjukvara, mobiloperatör eller riktig fysisk enhet.

---

## Sammanfattning av kriticitet

| Risknivå | Antal fynd | Sammanfattning |
|---|---:|---|
| **KRITISK** | **0** | Inga oautentiserade fjärrsårbarheter, SQL-injektioner, IDOR på privata Panes/bilder eller läckta serverhemligheter hittades. |
| **HÖG** | **6** | Access-tokens & öppna WS fortsätter fungera upp till 15 min efter logout (`T08`), avsaknad av rate limit & kvot på filuppladdning (`T10`), EXIF/GPS-metadata bevaras i uppladdade foton (`T09`), `trustProxy: true` litar på alla avsändare om port 4000 nås direkt (`T13`), klartextlagring av tokens + `csp: null` + Android `usesCleartextTraffic="true"` / `allowBackup` / debug-signering för release, samt tillfällig Quick Tunnel ej produktionsmässig. |
| **MEDEL** | **7** | `Send to Friend` skriver över befintlig delad 1:1-Pane även om avsändaren nedgraderats till `viewer` (`T05`), köad sticky note från blockerad avsändare levereras vid WS-reconnect (`T15`), saknad kontoradering & orphan-filstädning (krav för Google Play & GDPR), avsaknad av FCM-återkallning vid unfriend/block, JWT i WebSocket query-string (`?token=`), saknad dummy-hash vid misslyckad inloggning (timing-läcka) & svagare `scrypt N=16384`, samt avsaknad av HSTS/CSP-headers och rate limit på invite-kod/sökning. |
| **LÅG** | **5** | Global `deviceId` kolliderar om två konton delar samma fysiska Android-telefon, `fs.readFile` buffrar hela 15 MB i RAM per bildhämtning, saknad strukturerad audit-loggning (`logger: false`), `PANE_ALLOW_LAN_ORIGINS` defaultar till `true`, samt gamla `pane_assets`-rader rensas ej vid överskrivning i `Send to Friend`. |

---

# DEL 1 – Slutkontroll av den senaste implementationen

## 1.1 Send to Friend

| Kontrollpunkt | Status | Evidens & detalj |
|---|---|---|
| Personlig canvas skickas som separat kopia till delad 1:1-Pane | **OK** | **[VERIFIERAT – PRAKTISKT TEST]** `apps/server/src/routes/panes.ts` (rader 710–794) kopierar bakgrund och synliga objekt med nya `crypto.randomUUID()`-ID:n in i `findOrCreateDirectFriendPane(...)` och returnerar det nya `deliveryPaneId !== personalPaneId`. Verifierat i `send-to-friend-and-sticky-fcm.test.ts` och `T01`–`T04`. |
| Personlig canvas förblir helt privat; mottagare får aldrig åtkomst | **OK** | **[VERIFIERAT – PRAKTISKT TEST]** Mottagaren läggs aldrig till i `pane_members` på den personliga canvasen. `GET /api/panes/:personalId`, `/surface` och `/ops` ger `404` för både icke-vän och godkänd vän (`T01`). |
| Manipulerade API-anrop kan inte kringgå mottagarens OS-behörigheter | **OK (med 1 medel-fynd på canvas-roll)** | **[VERIFIERAT – PRAKTISKT TEST]** Mottagarens bakgrund uppdateras *aldrig* utan aktivt `device_trust_grant` + vänskap + icke-blockering (`T03`, `T04`). **Fynd (`T05`, MEDEL):** Om en delad 1:1-Pane redan finns där mottagaren äger den och nedgraderat avsändaren till `viewer`, kontrollerar `panes.ts:734–790` inte `canDrawOnPane(friendPane)` innan kopian skrivs in i `friendPane`. (Uppdaterar fortfarande *inte* mottagarens wallpaper om trust grant saknas, men ändrar delade panens innehåll.) |
| Trust grants, engångsgodkännande, pausade och återkallade respekteras | **OK** | **[VERIFIERAT – PRAKTISKT TEST]** Första sändning skapar `pending` -> `awaiting_approval`; pausad returnerar `paused` (0 FCM); återkallad stoppar leverans omedelbart (`T03`, `T04`, `send-to-friend-and-sticky-fcm.test.ts`). |
| Bilder, objekt och assets kopieras & länkas korrekt | **OK** | **[VERIFIERAT – PRAKTISKT TEST]** `collectReferencedAssetIds(sourceState, true)` + `verifyCanvasAssetAllowed` + `deps.assets.linkAssetToPane(friendPane.id, assetId, userId)` kopplar både bakgrundsbild, fristående bildobjekt och sticky-note-bilder så mottagaren får behörighet till just dessa bilder utan att få åtkomst till övriga privata bilder. |
| FCM & WebSocket levererar till rätt mottagare utan dubblett | **OK** | **[VERIFIERAT – PRAKTISKT TEST]** `SurfacePushDispatcher.dispatchToTarget` försöker aktiv WS på mottagarens `deviceId` först och routar till FCM endast när enheten saknar aktiv WS. |

## 1.2 Sticky Notes

| Kontrollpunkt | Status | Evidens & detalj |
|---|---|---|
| Eventstyrd synkronisering utan polling | **OK** | **[GRANSKAT I KÄLLKOD – EJ PRAKTISKT TESTAT]** Inga `PeriodicWorkRequest`, `setInterval`-polls eller bakgrundstimer finns. All synk drivs av FCM `onMessageReceived`, WebSocket-events, nätverksåterkomst (`NetworkType.CONNECTED` / `ConnectivityManager.NetworkCallback`) och app-uppstart. |
| FCM skickar väckningssignaler till rätt enheter | **OK** | **[VERIFIERAT – PRAKTISKT TEST]** `POST /api/sticky-notes` anropar `surfaceDispatcher.notifyStickyNoteReceived(note)` som filtrerar `listActiveFcmDevicesForUser(recipientId)` och skickar `priority: 'HIGH'` enbart till enheter utan aktiv WS (`send-to-friend-and-sticky-fcm.test.ts`). Android validerar session + exakt `deviceId` i `PanePolicy.evaluateFcmPayload` (`PaneAndroidCoreTest.kt`, 12/12 PASS). |
| Offline-uppdateringar sparas och levereras vid återanslutning | **OK (med 1 block-fynd)** | **[VERIFIERAT – PRAKTISKT TEST]** Offline-stickies sparas i `sticky_notes` (`delivered_at IS NULL`) och skickas vid WS-reconnect (`ws-hub.ts:221`) samt vid `StickyNotesView` `onStatusChange('connected')`. Canvas-uppdateringar sparas som `pending` i `device_sync_state` och hämtas via expedited WorkManager (`NetworkType.CONNECTED`). **Fynd (`T15`, MEDEL):** `StickyNoteRepository.markUndeliveredForRecipient` saknar `NOT EXISTS (SELECT 1 FROM blocks ...)` så en offline-köad sticky från en senare blockerad användare levereras vid WS-reconnect. |
| Ingen risk för förlorade eller dubblerade uppdateringar | **OK** | **[VERIFIERAT – PRAKTISKT TEST]** `PaneSyncWorker.syncMutex` serialiserar överlappande FCM/WS/WorkManager-körningar; `PanePolicy.isSameSendAlreadyApplied` med monoton `syncMarker` (`seq:pendingUpdatedAt`) stoppar dubbel-applicering. Timeout (8,5 s) eller `IOException` i `onMessageReceived` faller tillbaka på expedited WorkManager med exponentiell backoff. |
| Tokenrotation & parallella hämtningar utan race conditions | **OK** | **[GRANSKAT I KÄLLKOD – EJ PRAKTISKT TESTAT]** `PaneSyncWorker.refreshAuthTokens` använder `synchronized(authRefreshLock)` och jämför `store.getAccessToken() != failedAccessToken` innan `/api/auth/refresh` anropas. Därmed roterar inte de två parallella `async`-anropen (`/api/trust-grants` och `/pending-sync`) samma engångs-refresh-token samtidigt. *(Obs: bör ändå verifieras under riktig 15-minuters tokenutgång på fysisk Android-enhet — **[KRÄVER YTTERLIGARE UNDERSÖKNING]**.)* |
| Widget uppdateras före wallpaper-applicering | **OK** | **[VERIFIERAT – PRAKTISKT TEST]** `PaneSyncWorker.runSyncPipeline` gör endast ett `/surface`-anrop, deriverar widget-dokumentet lokalt (`toStickyWidgetDocument()` / `deriveStickyWidgetJson()`, testat i `PaneAndroidCoreTest`), laddar enbart widgetens objekt-assets och kör `PaneStickyBoardWidgetProvider.refreshAllWidgets` *innan* fullskärmsbakgrund och `WallpaperManager.setBitmap`. |
| Befintlig LAN-synkronisering fungerar fortsatt | **OK** | **[VERIFIERAT – PRAKTISKT TEST]** `PanePolicy.shouldRunLanForegroundService` och `PaneLanSyncService` är intakta och snabbare (`0 ms` catch-up vid `onOpen` och direkt `runSyncPipeline` på `manual_sync`). |
| Batteri, stabilitet och leveranssäkerhet | **OK (med OEM-förbehåll)** | **[GRANSKAT I KÄLLKOD / KRÄVER YTTERLIGARE UNDERSÖKNING]** När FCM är aktivt på både telefon och server stoppas `PaneLanSyncService` helt (nära noll viloförbrukning). `SystemForegroundService` är korrekt deklarerad med `foregroundServiceType="dataSync"` och `tools:node="merge"` för Android 14+. På OnePlus/OxygenOS kan aggressiv Doze ändå fördröja FCM ibland om appen inte undantas från batterioptimering. |

## 1.3 Google Noto Color Emoji

| Kontrollpunkt | Status | Evidens & detalj |
|---|---|---|
| Fonten fungerar i Windows WebView2 och Android WebView | **OK (kod/bygge verifierat; visuell slutkoll återstår)** | **[GRANSKAT I KÄLLKOD – EJ PRAKTISKT TESTAT]** `@font-face 'PaneNotoColorEmoji'` i `apps/client/src/styles/tokens.css` använder `local('Noto Color Emoji'), url('/fonts/Noto-COLRv1.ttf') format('truetype')`. Android använder systemets inbyggda Google Noto Color Emoji (0 extra RAM), Windows WebView2 (Chromium) laddar lokala COLRv1-vektorfonten (5 038 236 byte, TrueType `00 01 00 00`). |
| Fonten används i HTML5 Canvas-rendering och PNG-export | **OK** | **[VERIFIERAT – PRAKTISKT TEST]** `EMOJI_FONT_FAMILY` sätter `"PaneNotoColorEmoji"` först i `canvas-renderer.ts` (både emojis, stickers och textfallback), och `ensureEmojiFontLoaded()` anropas i `PaneStudioView`, `exportCanvasToPngBlob` och `renderPaneToWallpaperPng`. |
| Kategorier, svensk/engelsk sökning, hudtoner och ZWJ | **OK** | **[VERIFIERAT – PRAKTISKT TEST]** 400+ Unicode-emojis i 9 kategorier, engelsk + svensk sökning (`coffee`/`kaffe`, `heart`/`hjärta`, `tummen upp`), Fitzpatrick-hudtoner med `\uFE0F`-rensning och ZWJ-hantering (`✌️` -> `✌🏽`, `🤷‍♀️` -> `🤷🏽‍♀️`), samt höjd `maxLength={32}` (matchar shared schema `max(64)`). Verifierat i `send-to-friend-and-emoji.test.tsx`. |
| Emojis klipps/försvinner ej vid sparning, synk eller mottagning | **OK** | **[VERIFIERAT – PRAKTISKT TEST]** Server-testet sparade, kopierade via Send to Friend och läste ut `❤️‍🔥` via `/surface` utan förlust. SQLite lagrar UTF-8/UTF-16-säkert och `emojiStickerObjectSchema` tillåter upp till 64 tecken. |
| Licensfiler i distributionsbygge & licensuppfyllnad | **OK** | **[VERIFIERAT – PRAKTISKT TEST]** `apps/client/dist/fonts/` innehåller `Noto-COLRv1.ttf`, `OFL-NotoEmoji.txt` (SIL OFL 1.1) och `APACHE-2.0.txt` (Apache 2.0), samt samlad `THIRD_PARTY_LICENSES.md` i roten. Inga proprietära Apple/Meta/Instagram-bilder förekommer. |
| Skillnader mellan Androids systemfont och Windows-font | **OBS (Låg)** | **[KRÄVER YTTERLIGARE UNDERSÖKNING]** Windows får Emoji 18.0 (`Noto-COLRv1.ttf` v2.057), medan äldre Android-enheter (Android 11–13) använder enhetens inbyggda Noto Color Emoji-version (Emoji 13–15). Vissa helt nya sekvenser som `🍋‍🟩` (Lime), `🐦‍🔥` (Phoenix) eller `🙂‍↔️` kan visas som två symboler eller tofu på äldre Android om inte Android också laddar en inbäddad font eller nyare EmojiCompat i `PaneCanvasRenderer.kt`. |

## 1.4 Databas och kompatibilitet

- **Fungerar med befintlig `apps/server/data/pane.db`?** **JA** — **[VERIFIERAT – PRAKTISKT TEST]**. Read-only inspektion av `apps/server/data/pane.db` (593 920 byte, 10 uppladdade filer om 36,5 MB) bekräftar att alla fyra migreringar (`001_initial_schema`, `002_sticky_delivery_status`, `003_devices_and_trust_grants`, `004_pane_canvas_assets`) redan är applicerade och att inga nya tabeller, kolumner eller migreringar har lagts till i den senaste implementationen.
- **Risk för dataförlust på befintliga användardata?** **Ingen** vid aktivering av det nya serverbygget (0 DDL-ändringar).
- **Bakåtkompatibilitet med äldre klientversioner:** **Fullständig** — **[GRANSKAT I KÄLLKOD]**.
  - `POST /api/panes/:id/send` behåller exakt samma svarformat (`SendPaneResult`).
  - Äldre Android-klienter som tar emot nya FCM-typen `sticky_note_received` faller in i `else -> FcmMessageAction.Ignore` i gamla `PanePolicy.evaluateFcmPayload` utan att krascha.
- **Risk att Android-ändringar skrivs över vid `tauri android init`:** **HÖG RISK OM `tauri android init` KÖRS IGEN!** — **[GRANSKAT I KÄLLKOD]**.
  - Samtliga anpassade Android-filer ligger i `apps/client/src-tauri/gen/android/` (`PaneSyncWorker.kt`, `PaneFirebaseMessagingService.kt`, `PaneWallpaperApplier.kt`, `PaneCanvasRenderer.kt`, `PaneTrustStore.kt`, `PaneSurfaceModels.kt`, `PaneAndroidPlugin.kt`, `AndroidManifest.xml`, `build.gradle.kts`, `proguard-rules.pro`, `network_security_config.xml`, widget-resurser).
  - En normal `cargo tauri android build` skriver **inte** över dessa filer, men en manuell `cargo tauri android init` (särskilt med `--force`) kan radera/skriva över hela `gen/android/`. **Rekommendation:** Checka in `apps/client/src-tauri/gen/android/` (utan `google-services.json`, `build/` och `.gradle/`) i Git och dokumentera uttryckligen att `tauri android init` aldrig får köras över existerande `gen/android/`.

## 1.5 Regression och säkerhet (senaste ändringarna)

- **Automatiserade tester (senast körda):** **84 / 84 PASS** (`@pane/shared` 7/7, `@pane/server` 30/30, `@pane/client` 30/30, Android Kotlin JVM 12/12, Rust Desktop 5/5) + `scripts/smoke-live.mjs` **PASS**.
- **Oavsiktliga ändringar i ritning/leverans:** Inga upptäckta i tester eller kodgranskning.
- **Säkerhetsavvikelser i senaste ändringarna:**
  1. `T05` (**MEDEL**): `Send to Friend` från personal canvas kontrollerar inte att avsändaren fortfarande har redigeringsrättighet (`canDrawOnPane`) på en befintlig delad 1:1-Pane som ägs av mottagaren.
  2. `T15` (**MEDEL**): Fanns sedan tidigare i `StickyNoteRepository.markUndeliveredForRecipient` — saknar block-filter vid WS-reconnect.

---

# DEL 2 – Stillastående Android-bakgrund (Analys utan kodändring)

## 2.1 Varför bakgrunden flyttar sig i sidled idag

Källkodsgranskning av [PaneWallpaperApplier.kt](file:///C:/Users/levi/Desktop/Pane/apps/client/src-tauri/gen/android/app/src/main/java/com/pane/app/PaneWallpaperApplier.kt) (rader 40–132) avslöjar **tre konkreta tekniska orsaker** till horisontell förflyttning / parallax på Android:

1. **Fel skärmdimensioner (`resources.displayMetrics` exkluderar systemfält):**
   - `resolveScreenRenderDimensions` (rad 41) läser `context.resources.displayMetrics.widthPixels/heightPixels`. På Android 11+ (och OnePlus 9, `1080×2400`) returnerar `displayMetrics.heightPixels` ofta app-fönstrets höjd *exklusive* status- och navigeringsfält (t.ex. `1080×2268`).
   - När en `1080×2268`-bitmap skickas till `WallpaperManager` på en `1080×2400`-skärm skalar Android upp bilden för att täcka hela höjden → effektiv bredd blir `~1143 px` (`> 1080 px`). Överskottet på `~63 px` tolkas direkt av launchern som utrymme för **horisontell parallax vid sidbyte**.
2. **`visibleCropHint = null` och inget anrop till `suggestDesiredDimensions`:**
   - Rad 73 anropar `wm.setBitmap(bitmap, null, true, flags)`. Med `visibleCropHint = null` gissar Androids `WallpaperManagerService` och OEM-launchern egen beskärning mot systemets `desiredMinimumWidth` (som ofta är `2 × screenWidth`, t.ex. `2160×2400` för scrollande bakgrund).
   - `wm.suggestDesiredDimensions(realWidth, realHeight)` anropas aldrig.
3. **Egen bakgrund ("Set My Wallpaper") via `applyImageFile` normaliseras inte till skärmens bildförhållande:**
   - När användaren trycker **Set My Wallpaper** exporterar klienten en PNG i fotots/canvasens egen proportion (t.ex. `4:5`, `3:4`, `16:9` eller `9:16`) som skickas direkt till `PaneWallpaperApplier.applyImageFile` → `wm.setBitmap(bitmap, null, true, flags)` utan att först anpassas till exakt skärmstorlek (`realW × realH`). En bild som är bredare än telefonens smala 20:9-skärm får stort sidöverskott → kraftig sidoförflyttning vid svep mellan hemskärmssidor.

## 2.2 Rekommenderad lösning (fungerar utan att byta launcher)

**[REKOMMENDATION]** För både egna (`applyImageFile` / `applyWallpaperSurface`) och mottagna (`renderAndApplySurface`) bakgrunder:

1. **Läs fysisk fullskärmsupplösning inklusive systemfält:**
   - På API 30+ (Android 11+): använd `WindowManager.maximumWindowMetrics.bounds` (`width()`, `height()`).
   - På API 24–29: använd `Display.getRealMetrics(DisplayMetrics)`.
   - Sätt alltid `screenW = min(bounds.width(), bounds.height())` och `screenH = max(bounds.width(), bounds.height())` (stående porträttdimensioner, t.ex. exakt `1080×2400` på OnePlus 9 — utan att förvränga bildförhållandet när man skalar ned vid >1440px).
2. **Sätt alltid en slutlig bitmap i exakt `screenW × screenH` (1 skärm bred, 1:1 aspect ratio):**
   - För `renderAndApplySurface`: rendera i exakt `screenW × screenH`.
   - För `applyImageFile`: skala/centrera bilden (center-crop eller proportionerlig center-fit på matchande bakgrund, beroende på om källan redan är renderad) in i en exakt `screenW × screenH`-bitmap innan `setBitmap`.
3. **Sätt `suggestDesiredDimensions` + explicit `visibleCropHint`:**
   - Anropa `wm.suggestDesiredDimensions(screenW, screenH)` **före** `setBitmap` (med `runCatching` för OEM-säkerhet).
   - Anropa `wm.setBitmap(exactBitmap, Rect(0, 0, screenW, screenH), true, flags)` (på API 24+).
   - **Viktigt:** Om användaren har `target = "both"`, applicera `FLAG_SYSTEM` och `FLAG_LOCK` (antingen tillsammans eller separat om en OEM hanterar lock-crop annorlunda).

## 2.3 Vad Android faktiskt tillåter — och begränsningar på OnePlus / OxygenOS

**[GRANSKAT / KRÄVER YTTERLIGARE UNDERSÖKNING PÅ FYSISK ENHET]:**

- **Vad Pane KAN garantera:**
  - Att bitmappen har exakt 1 skärmbredd (`screenW × screenH`), är perfekt centrerad och beskuren, och saknar horisontella marginaler att scrolla i.
  - På de flesta Android-launchers (inkl. Pixel Launcher, Samsung One UI och OnePlus OxygenOS) eliminerar exakt 1-skärmsbredd + `suggestDesiredDimensions` + `Rect(0, 0, w, h)` den horisontella sidoförflyttningen mellan hemskärmssidor.
- **Vad Android INTE tillåter en vanlig app att överstyra:**
  - Android ger inte appar någon API-flagga för att stänga av launcherns egen inställning *"Wallpaper scrolling"* eller Android 11+:s systemanimation *"wallpaper zoom-out"* (`~1.05x–1.10x` in-/utzoomning när man öppnar appar eller recents).
  - På **OnePlus / OxygenOS** kan vissa OxygenOS-versioner (13/14/15) ändå tillämpa en liten mjuk zoom eller mikro-parallax om användaren har *"Wallpaper scrolling"* påslaget i OxygenOS egna launcher-inställningar — men med exakt 1-skärms-bitmap begränsas detta kraftigt (eller försvinner helt). Om en enskild OxygenOS-version ändå zoomar in ca 5 % för parallax bör detta verifieras direkt på den fysiska OnePlus 9-enheten efter en framtida godkänd ändring.

---

# DEL 3 – Professionella bildfilter (Utvärdering & rekommendation)

## 3.1 Jämförelse av tekniska alternativ

Pane har en unik arkitektur: samma bild måste kunna förhandsvisas i **realtid (0–100 % slider)** på både **Windows WebView2** och **Android WebView**, lagras **oförstörande** (originalbilden skrivs aldrig över), **och** kunna renderas till Android-bakgrund när mottagarens app är **helt stängd** i native Kotlin ([PaneCanvasRenderer.kt](file:///C:/Users/levi/Desktop/Pane/apps/client/src-tauri/gen/android/app/src/main/java/com/pane/app/PaneCanvasRenderer.kt) — helt utan WebView).

| Alternativ | Bildkvalitet & hudtoner | Prestanda (realtid 0–100 %) | Batteri | Windows + Android paritet | Underhåll | Licens |
|---|---|---|---|---|---|---|
| **1. Egen parametrisk motor i Pane (WebGL2/Canvas2D + Kotlin `ColorMatrix` + tonkurva/LUT)** *(Rekommenderad)* | **Utmärkt** — 4×5 RGBA-färgmatris + 1D RGB-tonkurva (S-kurva/fade/lift) + varm/kall split-toning + subtil vinjett ger riktig fotogradering med bevarade naturliga hudtoner. | **60 FPS** (WebGL2 fragment shader eller cachad förhandsvisning i Canvas2D; `<15 ms` i Kotlin). | **Mycket låg** (renderar bara vid ändring, 0 polling). | **100 % 1:1-paritet** mellan Windows WebView2, Android WebView och stängd Android Kotlin-bakgrund! | **Full kontroll**, 0 trasiga externa beroenden. | **100 % egen kod (0 externa licenser)**. |
| **2. Endast CSS `ctx.filter` (`contrast`, `sepia`, `saturate`)** | **Medel/Låg** — saknar tonkurvor, fade-svärta, split-toning och hudtonskontroll; risk för plastiga hudtoner. | Mycket snabb i WebView. | Låg. | **Dålig** — kan inte reproduceras exakt i Android `PaneCanvasRenderer.kt` utan manuell översättning. | Enkel men begränsad. | Inbyggd webbstandard. |
| **3. `glfx.js` / `CamanJS` (öppna JS-filterbibliotek)** | Medel–Bra. | Varierande (`CamanJS` är långsam CPU-loop i JS). | Högre på mobil CPU. | **Ingen paritet** med Android Kotlin bakgrundsrenderare; `CamanJS` och `glfx.js` är i praktiken övergivna/o-underhållna. | **Hög risk** (övergivna repos). | MIT (`glfx.js`) / BSD-3 (`CamanJS`). |
| **4. `GPUImage` (Android native) + separat JS-bibliotek (Windows)** | Utmärkt. | Mycket snabb. | Låg. | **Svår att hålla 1:1** — två olika filtermotorer ger olika färger på Windows vs Android. | Dubbelt underhåll. | Apache 2.0 (`GPUImage`). |
| **5. `sharp` / serverbaserad filtrering** | Utmärkt. | **Långsam** (nätverks-RTT för varje slider-rörelse — ej realtid!). | Hög (server-CPU + trafik). | God, men bryter kravet på lokal realtidsförhandsvisning. | Hög serverlast. | Apache 2.0 (`sharp` / libvips). |

## 3.2 Rekommenderad arkitektur för Pane

**[REKOMMENDATION]** Bygg **Panes egna lätta, oförstörande filtermotor** med delad specifikation i `@pane/shared`:

1. **Oförstörande datamodell (`@pane/shared`):**
   - Utöka `BackgroundCrop` / `SurfaceBackground` och `ImageCanvasObject` med ett valfritt fält:
     `filter?: { id: PhotoFilterId; intensity: number }` (`intensity` `0..1`, default `1`).
   - Originalfilen i `assets` / `uploads/` rörs **aldrig**. Att välja `Original` eller dra slidern till `0 %` visar exakt originalbilden.
   - Eftersom filterparametrarna är ren metadata i `canvas_ops` / `SurfaceRenderDocument`, synkas och skickas filtrerade bilder till vänner via befintlig `Send Pane` / `Send to Friend` utan att ens behöva ladda upp en ny kopia av bilden!
2. **De 10 filterstilarna (färgvetenskapligt designade för naturliga hudtoner):**
   - **Original** — Identitetsmatris (ingen förändring).
   - **Natural** — Diskret kontrastkurva (+6 % mellanton), lätt värme i högdagrar, mjuk färgmättnad (+8 %) utan övermättad röd/orange hud.
   - **Warm** — Mjuk gyllene vitbalans (+R/+G i högdagrar), lätt lyft i skuggor, hudvänlig värme.
   - **Cool** — Krispig nordisk ton (lätt kall blå/cyan i skuggor, ren neutral vitpunkt, bevarad hudvärme i mellantoner).
   - **Noir** — Fotografisk svartvit kanalmikser (luminansvikter med lätt röd/gul-betoning för rena hudtoner i porträtt + djup S-kurva).
   - **Vintage** — Lyft svartpunkt (`fade`), varm sepiaton i skuggor, dämpade högdagrar och diskret vinjett.
   - **Fade** — Matt filmlook: tydligt lyft svartpunkt, sänkt kontrast, något lägre mättnad.
   - **Portrait** — Hudtonsoptimerad mjuk kontrast, lätt ljusa mellantoner, skonsam röd/magenta-dämpning så hud ser naturlig ut.
   - **Classic** — Tidlös analog kontrast (djupare svärta, mild film-S-kurva, balanserad mättnad).
   - **Soft** — Låg kontrast, ljusa drömmiga mellantoner, mjuk pastell-toning.
3. **Körning på alla plattformar:**
   - **Klient (Windows & Android WebView):** Lättviktig WebGL2 fragment-shader (150 rader egen kod, 0 beroenden) för 60 FPS realtids-slider på bakgrundsförhandsvisningen + ren Canvas2D 256-entry RGB-LUT-fallback om WebGL saknas (t.ex. i headless/jsdom).
   - **Android stängd bakgrund (`PaneCanvasRenderer.kt`):** Identisk 4×5 `ColorMatrixColorFilter` + 256-entry RGB-LUT/vinjett med exakt linjär blandning `lerp(original, filtered, intensity)`.
   - **Licenskrav:** **Inga tredjepartsbibliotek krävs.** 100 % egen kod, noll licensrisk och noll beroende av proprietära filter.

---

# DEL 4 – Fullständig säkerhetsgranskning (OWASP ASVS v4 & MASVS v2)

## 4.1 Fyndtabell (sorterad efter risknivå)

| ID | Risk | OWASP-referens | Komponent | Fynd & påverkan | Status |
|---|---|---|---|---|---|
| **F-01** | **HÖG** | ASVS 3.3.1, 3.3.2 | `auth-middleware.ts`, `routes/auth.ts`, `ws-hub.ts` | **Utloggade/återkallade JWT access-tokens & öppna WebSockets förblir giltiga upp till 15 min.** `logout(allDevices: true)` återkallar endast `refresh_tokens`; `requireAuth` kontrollerar aldrig session/revocation och `wsHub` stänger inte öppna sockets. | **[VERIFIERAT – PRAKTISKT TEST (`T08`)]** |
| **F-02** | **HÖG** | ASVS 12.1, 13.2.5 | `routes/assets.ts`, `routes/profile.ts` | **Ingen rate limit och ingen lagringskvot på bilduppladdningar.** En inloggad användare kan skicka obegränsat antal 15 MB-filer (`POST /api/assets`) och snabbt fylla serverdisken (DoS) samt utmatta RAM. | **[VERIFIERAT – PRAKTISKT TEST (`T10`)]** |
| **F-03** | **HÖG** | ASVS 12.3, Integritet | `security/upload.ts`, `routes/assets.ts`, `routes/profile.ts` | **EXIF-metadata (inkl. GPS-platsdata, enhetsmodell, kameratid) strippas inte vid bilduppladdning.** Privata mobilfoton laddas ner av mottagare med full EXIF intakt. | **[VERIFIERAT – PRAKTISKT TEST (`T09`)]** |
| **F-04** | **HÖG** | ASVS 13.1, 14.4 | `config.ts`, `app.ts` | **`PANE_TRUST_PROXY=true` litar på `X-Forwarded-For` från ALLA källor.** Om port 4000 nås direkt (LAN eller VPS utan brandvägg) kan angripare spoofa `X-Forwarded-For` och helt kringgå brute-force rate limiting på login/register/refresh. | **[VERIFIERAT – PRAKTISKT TEST (`T13`)]** |
| **F-05** | **HÖG** | MASVS-STORAGE-1, MASVS-NETWORK-1, MASVS-CODE-2, ASVS 14.4.3 | `tauri.conf.json`, `AndroidManifest.xml`, `network_security_config.xml`, `PaneTrustStore.kt`, `build.gradle.kts` | **Klient- och mobilhärdning saknas inför Play Store:** (1) `csp: null` i `tauri.conf.json`; (2) tokens i klartext i `localStorage` & okrypterad `SharedPreferences`; (3) `android:allowBackup` ej satt till `false` (Android default = `true`, kan säkerhetskopiera tokens & cachade bilder); (4) hårdkodad `usesCleartextTraffic="true"` + global `cleartextTrafficPermitted="true"` i release; (5) release-bygge signeras med `debug`-nyckel. | **[GRANSKAT I KÄLLKOD]** |
| **F-06** | **HÖG** | ASVS 9.1 / Drift | Cloudflare Quick Tunnel | **Tillfällig `*.trycloudflare.com` Quick Tunnel** är utvecklingsverktyg utan SLA, byter URL vid omstart och kopplar produktion till din privata dator. Får inte användas i produktion. | **[GRANSKAT I KONFIGURATION]** |
| **F-07** | **MEDEL** | ASVS 4.1, 4.2 | `routes/panes.ts` (rader 734–790) | **`Send to Friend` från personal canvas kringgår `viewer`-roll på befintlig 1:1-Pane.** Om mottagaren äger den delade 1:1-panen och sänkt avsändaren till `viewer`, skriver `POST /api/panes/<personalId>/send` ändå över den delade panens innehåll. (OS-bakgrunden kräver dock fortsatt aktivt trust grant.) | **[VERIFIERAT – PRAKTISKT TEST (`T05`)]** |
| **F-08** | **MEDEL** | ASVS 4.2, Integritet | `sticky-note-repository.ts` (rad 216) | **Blockerad avsändares offline-köade sticky note levereras vid WS-reconnect.** `markUndeliveredForRecipient` filtrerar inte bort blockerade användare (till skillnad från `listInbox`). | **[VERIFIERAT – PRAKTISKT TEST (`T15`)]** |
| **F-09** | **MEDEL** | GDPR / Google Play Policy | Hela backend/klient | **Saknad kontoradering och städning av oanvända filer/rader.** Ingen `DELETE /api/auth/account`, raderade Panes/avatarer tar inte bort filer i `uploads/`, och utgångna `refresh_tokens` / `sticky_notes` rensas inte. Google Play kräver kontoradering i app + på webben. | **[GRANSKAT I KÄLLKOD]** |
| **F-10** | **MEDEL** | ASVS 4.1 | `routes/friends.ts` (rader 160–171, 244–255) | **Unfriend och Block skickar inte FCM-återkallning till stängd Android-enhet.** Trust grants återkallas korrekt i SQLite och över WS, men `surfaceDispatcher.notifyTrustGrantRevoked` anropas ej, så telefonens lokala cache rensas först vid nästa synk. | **[GRANSKAT I KÄLLKOD]** |
| **F-11** | **MEDEL** | ASVS 7.1.1, 9.2 | `realtime.ts`, `PaneLanSyncService.kt`, `ws-hub.ts` | **JWT access-token skickas i WebSocket URL query string (`?token=...`).** Risk att tokens lagras i reverse-proxy-, Cloudflare- eller accessloggar. Bör ersättas av kortlivad 30-sekunders engångs-WS-ticket (`POST /api/ws-ticket`). | **[GRANSKAT I KÄLLKOD]** |
| **F-12** | **MEDEL** | ASVS 2.4, 2.2 | `routes/auth.ts` (rad 141), `security/password.ts` | **Timing-läcka vid login + svagare scrypt-kostnad:** `routes/auth.ts:141` har kommentar om dummy-hash men kör `false` direkt när användaren inte finns (~30 ms vs <1 ms → e-postenumeration). `scrypt` kör `N=16384` (rekommenderat `N=32768` eller Argon2id). Saknar även rate limit på `POST /api/friends/invites/redeem` (32-bitars hexkod) och `GET /api/users/search`. | **[GRANSKAT I KÄLLKOD]** |
| **F-13** | **MEDEL** | ASVS 14.4 | `app.ts` | **Saknade HTTP-säkerhetsheaders i produktion:** `Strict-Transport-Security` (HSTS) och strikt `Content-Security-Policy` saknas på API-svar. `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy` och `Permissions-Policy` finns redan (bra!). | **[GRANSKAT I KÄLLKOD]** |
| **F-14** | **LÅG** | MASVS / UX | `PaneTrustStore.kt`, `device-repository.ts` | **Delad fysisk Android-enhet krockar på `deviceId`:** `ANDROID_ID`-deriverat `deviceId` har unik `PRIMARY KEY` i `devices`; konto #2 på samma telefon får `403`. | **[GRANSKAT I KÄLLKOD]** |
| **F-15** | **LÅG** | ASVS 12.5 | `routes/profile.ts` (rad 164), `media-storage.ts` | **Hel bild buffras i RAM vid varje `GET /api/assets/:id`** (`fs.readFile`) istället för streaming (`createReadStream`). Kan orsaka minnestoppar vid många samtidiga nedladdningar. | **[GRANSKAT I KÄLLKOD]** |
| **F-16** | **LÅG** | ASVS 7.1, 7.2 | `app.ts` (rad 98) | **Fastify `logger: false`** — förhindrar oavsiktlig läcka i loggar idag, men i produktion behövs strukturerad säkerhetsloggning (login-fel, återkallningar, 5xx) med automatisk redaktion av tokens/lösenord. | **[GRANSKAT I KÄLLKOD]** |
| **F-17** | **LÅG** | ASVS 14.5 | `config.ts` (rad 130) | **`PANE_ALLOW_LAN_ORIGINS` defaultar till `true`.** Bör sättas uttryckligen till `false` i produktion så endast tillåtna publika/Tauri-origins accepteras. | **[GRANSKAT I KÄLLKOD]** |
| **F-18** | **LÅG** | Integritet | `routes/panes.ts` (rad 786) | **Tidigare `pane_assets` tas inte bort på delad 1:1-Pane vid ny `Send to Friend`-kopia.** Vännen behåller åtkomst till tidigare skickade bild-UUID:n på den delade panen även efter att bakgrunden bytts. | **[GRANSKAT I KÄLLKOD]** |

## 4.2 Genomgång per säkerhetsområde (A–G)

### A. Konton och autentisering
- **Starkt idag [VERIFIERAT]:** Lösenord hashas med `crypto.scrypt` + 16-byte slumpat salt + `crypto.timingSafeEqual`; JWT tvingar strikt `alg: 'HS256'` (blockerar `alg: none` och manipulation, `T06`); refresh-tokens är 48 slumpade bytes som lagras SHA-256-hashade med engångsrotation och automatisk **reuse detection** som återkallar alla sessioner vid återanvändning (`T07`); `POST /api/auth/logout` stödjer `allDevices: true`.
- **Brister att åtgärda:** `F-01` (access-token & öppna WS efter logout), `F-12` (dummy-hash timing, `scrypt` kostnad, lösenordsåterställning/e-postverifiering saknas inför publik Play-lansering).

### B. Behörigheter
- **Starkt idag [VERIFIERAT]:** Samtliga kritiska behörighetskontroller körs på servern; IDOR mot privata Panes (`T01`), privata bilder (`T02`), otillåtna fjärrbakgrunder (`T03`), återkallade trust grants (`T04`) och förfalskad `authorId` (`T14`) blockeras. Android gör dessutom lokal defense-in-depth-kontroll mot sparade `LocalTrustGrant` innan rendering.
- **Brister att åtgärda:** `F-07` (`viewer`-överskrivning via `Send to Friend`), `F-08` (blockerad avsändares köade sticky), `F-10` (FCM-återkallning vid block/unfriend).

### C. Bilder och filer
- **Starkt idag [VERIFIERAT]:** Servern validerar riktiga magic bytes (PNG/JPEG/WebP), avvisar SVG/HTML/korrupta headers (`T09`), kontrollerar maxdimension `8192×8192` och storleksgräns `15 MB`/`5 MB`, sparar med slumpade UUID-filnamn och regex + `path.resolve`-skydd mot path traversal (`LocalMediaStorage`), samt kräver autentisering + ägar-/pane-/sticky-behörighet på `GET /api/assets/:id` (`T02`) med `Cache-Control: private` och `X-Content-Type-Options: nosniff`.
- **Brister att åtgärda:** `F-02` (uppladdnings-rate-limit + lagringskvot per användare), `F-03` (strippa EXIF/GPS-metadata genom omkodning/sanering vid uppladdning), `F-15` (streaming vid nedladdning).

### D. Server och databas
- **Starkt idag [VERIFIERAT]:** 100 % parametriserade SQL-frågor i hela backend (`T12`); SQLite `WAL`-läge, `foreign_keys = ON`, `busy_timeout = 5000`; inga råa stacktraces eller DB-fel läcker i 500-svar (`app.ts:183`); inga hemligheter skrivs ut i `console.log`.
- **Brister att åtgärda:** `F-02` (DoS via filuppladdning), `F-04` (`trustProxy`-härdning), `F-16` (säker produktionsloggning), avsaknad av automatiska säkerhetskopior idag.

### E. Firebase och hemligheter
- **Starkt idag [VERIFIERAT]:** `firebase-service-account.json` finns endast i `apps/server/data/` (ej i `dist/`, `public/`, APK eller Git; dubbel-ignorerad i `.gitignore`). `FcmAuthProvider` signerar kortlivade RS256 OAuth2-tokens med Node `node:crypto` och roterar automatiskt vid `401`. Nyckelrotation i produktion kräver **ingen ombyggnad av appen** — endast byte av miljövariabel/fil + serveromstart. Utloggning rensar FCM-token via `PUT /api/devices/:id/push-token`, och tokenflytt mellan konton rensar tidigare ägares koppling (`device-repository.ts:241`).
- **Att tänka på:** Verifiera filrättigheter (`chmod 600`) på Service Account-filen i Linux-produktion (eller injicera via hemlighetshanterare/env).

### F. Nätverk
- **Starkt idag [VERIFIERAT]:** WebSocket verifierar JWT + `Origin` vid uppgradering (`T11`), begränsar max-frame-storlek (`256 KB`) och meddelandefrekvens (`120 / 10 s`), och Android `PanePolicy.isAllowedServerUrl` nekar publik okrypterad `http://`.
- **Brister att åtgärda:** `F-04` (begränsa `trustProxy` till `127.0.0.1`/proxy-IP och bind servern till `127.0.0.1` bakom reverse proxy i produktion), `F-05` (stäng av global `cleartextTrafficPermitted="true"` i Android release-bygge), `F-06` (ersätt Quick Tunnel), `F-11` (ersätt WS `?token=` med kortlivad ticket), `F-13` (HSTS), `F-17` (`PANE_ALLOW_LAN_ORIGINS=false` i produktion).

### G. Integritet (GDPR & Google Play Data Safety)
- **Data som samlas in idag [GRANSKAT I KÄLLKOD]:** `username`, `email`, `displayName`, `bio`, `statusText`, hashade lösenord, uppladdade bilder (avatarer, bakgrunder, canvas-bilder, sticky previews), ritoperationer & sticky-note-texter, vänskaps-/block-/rapportlistor, enhetsmetadata (`deviceName`, `platform`, `osVersion`, skärmupplösning, `lastSeenAt`), samt FCM-push-token.
- **Data som delas med externa tjänster:**
  - **Google Firebase (FCM):** Tar emot enhetens FCM-token, `deviceId`, `paneId`/`grantId`/`noteId`, samt vid `trust_grant_pending` avsändarens `senderName` och vid `sticky_note_received` avsändarens `senderName` + **`previewText` (upp till 200 tecken av sticky-note-texten!)**. *Integritetsnotis:* Om maximal integritet önskas kan även `sticky_note_received` göras till en ren väckningssignal utan textinnehåll i FCM-payloaden, så telefonen hämtar texten över HTTPS från Pane-servern.
  - **Cloudflare (idag via tunnel):** Terminerar TLS och ser HTTP/WS-trafik (standard för CDN/reverse proxy; dokumenteras i integritetspolicy).
- **Saknas före publik lansering (`F-09`):** Kontoradering (in-app + webb), raderingsrutin för bildfiler i `uploads/`, retention-policy för loggar/backuper/utgångna tokens, samt publicerad Integritetspolicy (obligatoriskt för Google Play).

---

# DEL 5 – Praktiska säkerhetstester (Isolerad körning)

Samtliga 15 aktiva tester kördes isolerat mot `buildApp()` på temporär port med en helt ny temporär SQLite-databas i `%TEMP%` (separata testkonton `alice_sec`, `bob_sec`, `eve_sec`, `reuse_sec`, `logout_sec`, `victim_blk`, `sender_blk`). Produktionsliknande `apps/server/data/pane.db` rördes aldrig.

| Test-ID | Kategori | Vad som testades aktivt | Resultat | Exakt mätutfall |
|---|---|---|---|---|
| **T01** | Behörighet / IDOR | Läsa Alices privata personal Pane (`GET pane`, `/surface`, `/ops`) som Eve & som vän Bob | **BLOCKERAD (SÄKER)** | Eve GET pane=`404`, Bob GET `/surface`=`404`, Eve GET `/ops`=`404` |
| **T02** | Bilder / IDOR | Hämta Alices privata bild utan auth / som Eve / som vän Bob, samt försöka länka Alices bild-UUID i Eves egen Pane via `PATCH` & `POST /ops` | **BLOCKERAD (SÄKER)** | NoAuth=`401`, Eve GET=`403`, Bob GET=`403`, Eve PATCH link=`403`, Eve OP link=`403` |
| **T03** | Trust Grants | Icke-vän skickar till Bob; Alice skickar utan godkännande; Alice försöker godkänna sin egen förfrågan på Bobs enhet | **BLOCKERAD (SÄKER)** | Eve send=`403`, Alice status=`awaiting_approval`, Alice self-approve=`403`, Bob pending-sync=`0` |
| **T04** | Återkallning | Bob godkänner och återkallar direkt (`DELETE /api/trust-grants/:id`); Alice försöker skicka igen | **BLOCKERAD (SÄKER)** | Pending efter revoke=`0`, ny send=`awaiting_approval`, surface FCM=`false` |
| **T05** | Send to Friend | Bob äger delad 1:1-Pane och nedgraderar Alice till `viewer`; Alice skickar via `Send to Friend` från sin personal canvas | **FYND BEKRÄFTAT (MEDEL)** | Direkt `/ops` som viewer=`403`, men `Send to Friend` skrev ändå till `bobSharedPane` (`seq 0 -> 3`) |
| **T06** | JWT-säkerhet | Utgången JWT (`exp` i det förflutna), `alg: none`-JWT och manipulerad `sub` i JWT-payload | **BLOCKERAD (SÄKER)** | Expired=`401`, `alg:none`=`401`, tampered=`401` |
| **T07** | Refresh Reuse | Återanvändning av redan roterad refresh-token | **BLOCKERAD (SÄKER)** | Rotation=`200`, gammal replay=`401`, efterföljande ny token också återkallad=`401` |
| **T08** | Session / Logout | Återanvända JWT access-token & öppen WS direkt efter `POST /api/auth/logout` (`allDevices: true`) | **FYND BEKRÄFTAT (HÖG)** | Logout=`200`, refresh=`401`, men `/api/auth/me` med gammal accessToken=`200` och öppen WS förblev öppen=`true` |
| **T09** | Uppladdning & EXIF | Förklädd SVG som `.png`, path-traversal i `?kind=`, samt JPEG med simulerad EXIF GPS-sträng | **DELVIS SKYDDAD / FYND (HÖG)** | Fake SVG=`400`, traversal kind=`400`, men JPEG-uppladdning=`201` och EXIF GPS-data kom tillbaka intakt vid nedladdning (`true`) |
| **T10** | DoS / Rate Limit | 12 snabba `POST /api/assets`-uppladdningar i följd från samma konto | **FYND BEKRÄFTAT (HÖG)** | `12/12` accepterades med `201` utan `429` |
| **T11** | WebSocket | Oinloggad WS, förbjuden `Origin`, `join_pane` på privat pane, burst över rate limit och överstor frame (`>64 KB`) | **BLOCKERAD (SÄKER)** | NoAuth=`401`, BadOrigin=`403`, PrivateJoin=`FORBIDDEN`, Burst=`RATE_LIMITED`, Oversized close=`1009` |
| **T12** | SQL-injektion | SQLi-strängar (`' OR '1'='1' --`, `'; DROP TABLE users; --`) i login och user search | **BLOCKERAD (SÄKER)** | Login=`401`, search=`200` (0 träffar), `users`-tabellen intakt=`true` |
| **T13** | Proxy / Rate Limit | Brute-force av login med statisk IP vs spoofing av `X-Forwarded-For` med `trustProxy: true` | **FYND BEKRÄFTAT (HÖG OM PORT EXPONERAS)** | Samma IP blockerad vid försök `#6` (`429`); spoofad `X-Forwarded-For` släppte igenom `7/7` försök utan `429` |
| **T14** | Manipulation | Förfalskad `authorId` i `POST /api/panes/:id/ops` (`add_object`) | **BLOCKERAD (SÄKER)** | Servern skrev över `authorId` till inloggade avsändaren (`eve`) |
| **T15** | Blockering | Sticky note skickad medan mottagare var offline; mottagare blockerar avsändare före WS-reconnect | **FYND BEKRÄFTAT (MEDEL)** | Blockerade avsändarens köade sticky levererades över WS vid reconnect (`true`) |

---

# DEL 6 – Produktionsmiljö, databas och hosting

## 6.1 Databasens uppbyggnad (`apps/server/data/pane.db`)

**[VERIFIERAT – READ-ONLY INSPEKTION]** Nuvarande databas är **594 KB** (`4` tillämpade migreringar) plus **10 bildfiler (36,5 MB)** i `apps/server/data/uploads/` och består av **15 tabeller**:

- **Konton & sessioner:** `users` (5 rader: profil + scrypt-hash), `refresh_tokens` (37 rader: SHA-256-hashade enhetssessioner).
- **Socialt & moderering:** `friendships` (2 rader, unik symmetrisk `pair_key`), `invite_codes` (0 rader), `blocks` (0 rader), `reports` (0 rader).
- **Panes & samarbete:** `panes` (7 rader: metadata, `background_asset_id`, `current_seq`), `pane_members` (9 rader: roll & preferenser), `canvas_ops` (176 rader: append-only eventlogg per pane, idempotent på `(pane_id, actor_id, client_op_id)`), `sticky_notes` (3 rader: text, doodle-JSON, `delivered_at`, `read_at`).
- **Bilder / assets:** `assets` (10 rader: metadata, `sha256`, `storage_key` → pekar på fil i `uploads/`), `pane_assets` (4 rader: vilka bilder som delas i en Pane). **Kräver separat fillagring** (diskvolym eller S3-kompatibel objektlagring — bilder sparas aldrig som BLOB i databasen!).
- **Enheter, behörigheter & offline-synk:** `devices` (4 rader: plattform, kapaciteter, `push_provider`, `push_token`), `device_trust_grants` (4 rader: engångsgodkännanden `pending/active/paused/revoked`), `device_sync_state` (7 rader: `last_applied_seq`, `status='pending'|'synced'|'error'`, monoton `updated_at` för offline-kö och dedup).
- **Schema:** `schema_migrations` (4 rader).

## 6.2 SQLite eller PostgreSQL?

**[REKOMMENDATION]** **Behåll SQLite (WAL-läge) för v1 (1–500 användare) på en enda VPS, och migrera till PostgreSQL först när du behöver flera backend-instanser eller >~1 000 dagligt aktiva användare.**

| Faktor | SQLite (WAL) | PostgreSQL (hanterad eller self-hosted) |
|---|---|---|
| **1–5 användare (och upp till ~500)** | Extremt snabb (<1 ms lokala läsningar), 0 ms nätverkslatens, minimal RAM. | Överdimensionerat i början, men utmärkt för tillväxt. |
| **Samtidiga WS + FCM** | Pane kör en single-process Node-server (som håller WebSocket-rummen i RAM); WAL hanterar lätt hundratals samtidiga läsare och tiotals skrivningar/sek med `busy_timeout=5000`. | Hanterar tusentals samtidiga skrivare och horisontell skalning (flera Node-instanser + Redis pub/sub). |
| **Driftsäkerhet & backup** | Mycket driftsäker med `WAL` + `synchronous=FULL` + **Litestream** (kontinuerlig strömmande backup var sekund till R2/B2) eller `sqlite3 .backup`. | Inbyggd PITR i hanterade tjänster. |
| **Kostnad & underhåll** | **0 kr/mån extra** (ingår i VPS:en), noll kodomskrivning nu. | +180–350 kr/mån för hanterad Postgres (eller eget driftansvar på VPS) + omskrivning av alla 9 repositories från synkron `node:sqlite` till async `pg`. |
| **Migrerbarhet senare** | Hög — Pane har redan en ren repository-arkitektur (`apps/server/src/repositories/`), så byte till PostgreSQL senare berör bara DB-lagret. | — |

## 6.3 Plan för säker migrering av befintlig data (utan dataförlust)

**[REKOMMENDATION]** (Utförs först när du godkänner produktionsflytten):

1. **Sätt tillfälligt skrivstopp** (stoppa gamla servern i ~60 sekunder så WAL-filen checkas in rent).
2. **Skapa konsistent backup före flytt:** Kör SQLite `VACUUM INTO 'pane-migration-backup.db'` (skapar en 100 % självständig, komprimerad kopia utan beroende av `-wal`/`-shm`) + `tar`/`zip` av `apps/server/data/uploads/` + spara SHA-256-kontrollsummor för både DB och varje bildfil.
3. **Integritetskontroll före och efter överföring:**
   - Kör `PRAGMA integrity_check;` (måste ge `ok`) och `PRAGMA foreign_key_check;` (måste ge 0 rader).
   - Verifiera radantal i alla 15 tabeller + att varje `assets.storage_key` finns i `uploads/` med matchande `sha256`.
4. **Överför krypterat** (via `scp`/`sftp`/`rsync` över SSH) till produktionsservern, sätt filägare/rättigheter (`chmod 600` på DB, `.jwt-secret`, `firebase-service-account.json`).
5. **Verifiera innan DNS/klientbyte:** Kör `/api/health`, verifiera `fcmConfigured: true`, och provlogga in med ett testkonto.
6. **Återställningsplan (Rollback):** Behåll den ursprungliga lokala `pane.db` + `uploads/` orörda som arkiv i minst 30 dagar, och behåll snapshot på produktionsservern så att man vid problem kan återställa exakt föregående tillstånd inom 2 minuter.

## 6.4 Serverhosting och kostnadskalkyl (SEK / månad)

Uppskattade kostnader i svenska kronor (inkl. ~25 % svensk moms, växelkurs ~11,4 SEK/EUR och ~10,5 SEK/USD, baserat på aktuella 2026-priser):

| Alternativ | Specifikation | Server | Databas | Lagring & Backup (R2/B2) | Domän (`.se`/`.com`) | **Totalt / mån (inkl. moms)** | Bedömning |
|---|---|---|---|---|---|---|---|
| **A. Liten EU-VPS (Hetzner Cloud CX23 i Helsingfors/Falkenstein) + SQLite + Cloudflare R2** *(Rekommenderad)* | 2 vCPU, 4 GB RAM, 40 GB NVMe, 20 TB trafik, IPv4 | ~85 kr (~€6 exkl. moms) | 0 kr (SQLite + Litestream) | 0 kr upp till 10 GB gratis på R2 (sen ~0,20 kr/GB, 0 kr egress) | ~12–15 kr/mån (~150–180 kr/år) | **~100 kr / mån** *(+ ~17 kr/mån om Hetzner automatiska snapshots aktiveras)* | **Bäst balans** mellan pris, låg latens i Sverige (Helsingfors ~10–15 ms), full kontroll, 24/7 upptid och enkel skalning. |
| **B. PaaS med hanterad Postgres (t.ex. Render / Fly.io + hanterad DB)** | 512 MB–1 GB container + minsta Postgres + volym | ~80–150 kr | ~160–300 kr | ~0–30 kr (R2) | ~15 kr | **~260–500 kr / mån** | Mindre OS-skötsel, men 3–5× dyrare och kräver PostgreSQL-omskrivning direkt (eller dyr persistent disk för SQLite). |
| **C. Egen Mini-PC / Raspberry Pi hemma (24/7) + Cloudflare Named Tunnel** | Befintlig/inköpt hårdvara (~1 500–3 500 kr engångs) | ~20–40 kr/mån el | 0 kr | 0 kr (R2 backup) | ~15 kr | **~35–55 kr / mån** *(+ hårdvarukostnad)* | Billigast löpande, men **sårbar för hemmanätets ström-/fiberavbrott**, egen hårdvaruskötsel och sämre driftsäkerhet för Google Play-användare. |

**Rekommendation:** **Alternativ A — Hetzner Cloud CX23 (Helsingfors, EU/GDPR-zon) + SQLite/WAL + Caddy (automatisk HTTPS/WSS) + Cloudflare R2 (bilder + krypterade backuper) + egen domän (~100–120 kr/mån totalt).** Låg kostnad, extremt stabilt för 1–500 användare, europeisk datalagring (GDPR), 20 TB inkluderad trafik och lätt att skala upp med ett klick.

## 6.5 Bild- och fillagring

**[REKOMMENDATION]:**
- **Fas 1 (1–20 användare):** `LocalMediaStorage` på VPS:ens 40 GB NVMe-disk (enkelt, noll kodändring), med automatisk krypterad backup till **Cloudflare R2** eller **Backblaze B2** (första 10 GB gratis).
- **Fas 2 (inför/efter Google Play-tillväxt):** Byt `MediaStorage`-implementationen (`apps/server/src/storage/media-storage.ts` har redan ett rent interface `put/get/delete`!) till **Cloudflare R2** (S3-kompatibel, **0 kr egress-kostnad** — avgörande för bildtunga appar!).
- **Säkerhet & leverans:** Håll R2-bucketen **100 % privat** (inga publika URL:er!). Pane-servern fortsätter kontrollera `canUserAccessAsset(asset, userId)` på `GET /api/assets/:id` och streamar filen (eller utfärdar mycket kortlivade 60-sekunders signerade URL:er efter behörighetskontroll).
- **Kostnadsutveckling (Cloudflare R2):**
  - 5 användare (~500 MB): **0 kr/mån** (inom 10 GB Free Tier).
  - 100 användare (~15 GB): **~1 kr/mån**.
  - 1 000 användare (~150 GB): **~25 kr/mån** (0 kr egress!).

## 6.6 Säkerhetskopior och återställning

**[REKOMMENDATION]:**
1. **Databas (SQLite):** Kör **Litestream** (open-source, Apache 2.0) på VPS:en som strömmar WAL-ändringar kontinuerligt till en privat Cloudflare R2 / Backblaze B2-bucket + nattlig krypterad snapshot (`age` eller `gpg` med nyckel lagrad offline utanför servern).
2. **Bilder (`uploads/`):** Nattlig inkrementell, klientkrypterad synk med **Restic** (BSD-2) till separat molnlagring (t.ex. Backblaze B2 om produktionsbilder ligger i R2 — två separata leverantörer!).
3. **Retention:** 7 dagliga + 4 veckovisa + 3 månatliga kopior (radera äldre automatiskt i enlighet med integritetspolicyn).
4. **Återställningstest:** Automatiskt eller manuellt kvartalsvis test där senaste krypterade backupen återställs i en temporär katalog och verifieras med `PRAGMA integrity_check` + start av testserver.

## 6.7 Permanent HTTPS, domän och proxykonfiguration

**[REKOMMENDATION]:**
- **Ersätt `*.trycloudflare.com` Quick Tunnel helt** med en egen domän (t.ex. `api.paneapp.se` eller `api.din-doman.com`).
- **Rekommenderad uppsättning på VPS:**
  1. Kör **Caddy** (eller Nginx + Certbot) direkt på VPS:en på port `443` (och `80` → `301 https://`) med automatiska Let's Encrypt TLS 1.3-certifikat och inbyggt stöd för WebSocket (`wss://`).
  2. Bind Pane-servern till **`PANE_HOST=127.0.0.1`**, port `4000` (stäng port 4000 helt i UFW-brandväggen!).
  3. Konfigurera Fastify `trustProxy` till **endast `127.0.0.1` / `::1`** (inte öppet `true`!) så ingen extern klient kan spoofa `X-Forwarded-For` (`F-04`).
  4. Sätt `PANE_ALLOW_LAN_ORIGINS=false` och `PANE_CORS_ORIGINS=https://api.din-doman.com,tauri://localhost,https://tauri.localhost,http://tauri.localhost`.
  5. *(Alternativt om du vill använda Cloudflare framför VPS:en)*: Använd **Cloudflare Named Tunnel** (`cloudflared` med fast domän och Service Token, ej Quick Tunnel) + brandvägg som blockerar all direkt inkommande trafik till VPS:en utom SSH.

## 6.8 Firebase och FCM efter serverflytten

**[GRANSKAT I KÄLLKOD / REKOMMENDATION]:**
- **Ingen ny Firebase-konfiguration krävs i Android-appen** för själva FCM:en — samma Firebase-projekt (`pane-3e545`) och samma `google-services.json` fortsätter fungera rakt av!
- **På nya produktionsservern:** Lägg Service Account-JSON säkert på VPS:en med `chmod 600` (eller i skyddad systemd-env `EnvironmentFile` / `PANE_FCM_SERVICE_ACCOUNT_PATH`). Rotera gärna nyckeln i Firebase Console när flytten är klar och radera den gamla nyckeln från utvecklingsdatorn.
- **Befintliga Android-enheter & tokens:** Alla befintliga `push_token` i `devices`-tabellen som migreras med `pane.db` fortsätter fungera mot samma Firebase-projekt.
- **Krävs appändring vid serverflytt?** **Ja, för serveradressen!** Klienterna (Windows och Android) behöver peka på den nya permanenta `https://api.din-doman.com`-adressen (antingen via appens inbyggda Server URL-inställning eller inbakad `VITE_API_BASE_URL` i produktionsbygget).

## 6.9 Databasuppdateringar vid framtida versioner

**[REKOMMENDATION]:**
- Pane har redan en versionshanterad migrationsmotor (`schema_migrations` i `apps/server/src/db/migrations.ts`, transaktionell per migrering).
- **Regler för säkra framtida uppgraderingar:**
  1. **Expand-and-contract-mönster:** Lägg alltid till nya kolumner som nullable eller med `DEFAULT` — byt aldrig namn på eller radera kolumner som äldre appversioner fortfarande läser förrän alla klienter uppdaterats.
  2. **Automatisk för-backup:** Deploy-skriptet tar alltid en SQLite-backup (`VACUUM INTO`) *före* omstart av ny serverversion.
  3. **API-versionering / bakåtkompatibilitet:** Lägg endast till valfria JSON-fält i API-svar och `SurfaceRenderDocument`; gamla klienter ignorerar okända fält (t.ex. framtida `filter`-fält ignoreras säkert av gamla klienter).
  4. **Rollback:** Om en migrering kastar fel rullar `ROLLBACK` tillbaka den transaktionen automatiskt; vid logikfel i ny release byter deploy-skriptet tillbaka till föregående serverbygge + för-backupen.

---

# DEL 7 – Samlad prioriterad åtgärdsplan före Google Play

## P0 – Måste åtgärdas före publik publicering på Google Play (Blockerande)

1. **Återkalla access-tokens & stäng öppna WebSockets vid `logout(allDevices)` / reuse (`F-01`, HÖG):** Lägg till t.ex. `token_revoked_before` på `users` (eller session-ID-kontroll) + `wsHub.disconnectUser(userId)` vid logout-all och refresh-reuse.
2. **Rate limiting + användarkvot + EXIF-stripping på bilduppladdningar (`F-02`, `F-03`, HÖG):** Lägg till uppladdnings-rate-limit, max lagringskvot per konto, och strippa all EXIF/GPS-metadata (t.ex. via lättviktig JPEG/PNG/WebP-rensning eller `sharp`).
3. **Android Play-härdning (`F-05`, HÖG):**
   - Skapa riktig **Upload Keystore** + aktivera **Play App Signing** (ersätt debug-signeringen i `build.gradle.kts`).
   - Sätt `android:allowBackup="false"` (och `dataExtractionRules`) i `AndroidManifest.xml`.
   - Ta bort hårdkodad `usesCleartextTraffic="true"` i manifestet och begränsa `network_security_config.xml` till `cleartextTrafficPermitted="false"` i release-bygge.
   - Kryptera tokens i `PaneTrustStore.kt` med Android Keystore (AES-GCM).
   - Aktivera en strikt `csp` i `tauri.conf.json` (ersätt `csp: null`).
4. **Kontoradering + Integritetspolicy (`F-09`, MEDEL — Google Play-policykrav):** Implementera `DELETE /api/auth/account` (raderar konto, sessioner, enheter, assets från DB + disk) samt en enkel webbsida för kontoradering och integritetspolicy.
5. **Permanent produktionshosting & HTTPS (`F-04`, `F-06`, HÖG):** Flytta till EU-VPS (t.ex. Hetzner CX23) + permanent domän + Caddy HTTPS/WSS + `127.0.0.1`-bindning + begränsad `trustProxy: ['127.0.0.1', '::1']` + `PANE_ALLOW_LAN_ORIGINS=false` + automatiska krypterade backuper (Litestream + Restic).

## P1 – Bör åtgärdas före eller samtidigt med nästa APK-testbygge

6. **Täpp igen `Send to Friend` `viewer`-behörighet (`F-07`, MEDEL):** Kontrollera `canDrawOnPane(toMemberPermission(friendPane))` innan kopian skrivs in i befintlig 1:1-Pane (neka med `403` om mottagaren nedgraderat avsändaren till `viewer`).
7. **Filtrera blockerade avsändare i `markUndeliveredForRecipient` (`F-08`, MEDEL)** och skicka **FCM-återkallning vid unfriend/block (`F-10`, MEDEL)**.
8. **Stillastående Android-bakgrund (DEL 2):** Uppdatera `PaneWallpaperApplier.kt` med `maximumWindowMetrics.bounds`, exakt 1-skärms-rendering för både egna och mottagna bilder, `suggestDesiredDimensions(w, h)` och `visibleCropHint = Rect(0, 0, w, h)`.
9. **WebSocket engångs-ticket (`F-11`, MEDEL):** Ersätt `?token=<JWT>` i WebSocket-URL med kortlivad engångs-ticket så JWT aldrig hamnar i proxyloggar.
10. **Login timing-skydd, höjd `scrypt`-kostnad (`N=32768`) och rate limit på invite-kod & sökning (`F-12`, MEDEL) + HSTS-header (`F-13`, MEDEL).**

## P2 – Efter lansering / v1.1

11. **Professionella bildfilter (DEL 3):** Implementera Panes 10 oförstörande filterstilar (`Original`–`Soft`, 0–100 % styrka) i `@pane/shared`, WebGL2/Canvas2D-klient och `PaneCanvasRenderer.kt`.
12. **Streaming av bildnedladdningar (`F-15`, LÅG) & migrering till Cloudflare R2** när lagringen växer.
13. **Strukturerad säkerhetsloggning med redaktion (`F-16`, LÅG)** samt hantering av delad fysisk Android-enhet (`F-14`, LÅG) och lösenordsåterställning via e-post.

---

*Rapporten är komplett. Inga källkods-, databas- eller konfigurationsändringar har utförts — inväntar ditt godkännande av genomförandeplan innan några åtgärder påbörjas.*
