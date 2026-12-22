# Pane — Belastningstestrapport (2026-12-05)

## 1. Sammanfattning och syfte

Denna rapport dokumenterar resultaten från ett isolerat, stegvist lokalt belastningstest av Pane-servern (`apps/server/dist/app.js`, inklusive säkerhetshärdningarna F-01–F-04) för **10, 25, 50, 100, 300 och 500 samtidiga simulerade användare**.

- **Testdatum:** 2026-12-05
- **Testvärd:** AMD Ryzen 7 5700X (8 kärnor / 16 trådar), 16 GiB RAM (~3,4–4,3 GB ledigt under testerna), Kingston NV2 2 TB NVMe SSD, Windows 11, Node.js v26.14.0.
- **Resultat i korthet (uppmätt lokalt via loopback):** Pane-servern klarade samtliga testade nivåer upp till **500 samtidiga simulerade användare (375 samtidiga öppna WebSocket-anslutningar + 125 simulerade bakgrundsklienter i FCM-läge)** med **0,00 % oväntade fel**, **0 WebSocket-frånkopplingar**, **0 SQLite-låsningar** och **`PRAGMA integrity_check = ok`** efter varje körning.
- **Viktigt förbehåll:** Detta test mätte **uteslutande lokal server- och applikationskapacitet över loopback (`127.0.0.1`) med mockad FCM**. Testet **bevisar inte** kapacitet för 500 verkliga användare över internet (se avsnitt 6).

---

## 2. Isolering, säkerhetsverifiering och testupplägg

### Verifierad isolering från produktionsmiljön
- **Separat process & port:** Isolerad testserver bunden enbart till `127.0.0.1:4499`. Produktionsservern på port `4000`, `apps/server/data/pane.db`, riktiga bilder i `uploads/`, `.jwt-secret`, `firebase-service-account.json` och Cloudflare Tunnel rördes aldrig och verifierades byte-för-byte oförändrade efter varje nivå.
- **Tvålagers nätverksblockering (verifierad före 300- och 500-testerna):**
  1. **OS-sandlåda (verifierad empiriskt):** Ett separat förtest utan applikationsspärr från 5 separata barnprocesser (`test-server` + 4 `generator-workers`) visade att rå TCP `connect` mot `1.1.1.1:443` nekades omedelbart av operativsystemet på 1,6–2,1 ms med **`EACCES` (`errno -4092`, Windows `WSAEACCES`)** i samtliga 5 processer.
  2. **Processnivåspärr (`network-lockdown.mjs`):** Förladdades via `--import` i orchestrator, testserver och samtliga 4 generator-workers vid 300 och 500 användare; blockerade all extern DNS, UDP, TLS, `fetch`/`http`/`https` samt `127.0.0.1:4000` (produktionsporten) med aktivt självtest före kontoskapande (**6/6 godkända**, **0** oväntade blockerade försök under körning).
- **Separat databas, engångshemlighet & syntetiska data:** Varje nivå körde mot en ny tillfällig `%TEMP%\pane-loadtest-*`-katalog med syntetiska testkonton (`loaduser_001..500`), 3 syntetiskt genererade EXIF-märkta JPEG-bilder (för skarp F-03 `sharp`-mätning) och slumpad engångs-JWT-hemlighet. Samtliga TEMP-kataloger och temporära testskript i `scratch/` har raderats och verifierats borttagna.
- **Generatorarkitektur:**
  - Nivå **10, 25, 50, 100:** 1 separat generatorprocess på loopback (`127.0.0.1:4499`).
  - Nivå **300, 500:** 4 oberoende generator-workerprocesser (75 användare/worker vid 300; 126/126/124/124 användare vid 500 så varje vänpar delar processklocka för exakt WS-leveranslatens) samt separat mätning av **ren server-handlertid** (`onRequest` → `onResponse` i Fastify) och **klient-end-to-end-tid**.

### Tydlig åtskillnad i användar- och trafikmodellen
1. **Simulerade användare vs. faktiska öppna WebSocket-anslutningar:**
   - Varje nivå bestod av **75 % klienter med aktiv, öppen WebSocket-anslutning** (Windows- och aktiva Android-enheter) och **25 % klienter utan öppen WebSocket** (simulerade bakgrunds-/app-stängda Android-enheter som tar emot mockade FCM-väckningar och hämtar `/api/devices/:id/pending-sync`).
   - Exempel vid 500 simulerade användare: **375 faktiska öppna WebSocket-anslutningar** och **125 bakgrundsklienter utan WS**.
2. **Aktivitetsfördelning bland simulerade användare:**
   - **~35 % aktiva skapare:** WS-ritoperationer (`submit_ops`), uppladdning av syntetiska EXIF-märkta JPEG-bilder (`POST /api/assets` inkl. F-03 `sharp`-rensning), koppling till delad Pane (`set_background`), Sticky Notes (`POST /api/sticky-notes`), manuell `Send Pane` (`POST /api/panes/:id/send`) och bildhämtning.
   - **~40 % normala användare:** Hämtning av `/api/panes`, `/api/friends`, `/api/sticky-notes`, sporadisk WS-ritning, korsanvändarhämtning av delade bilder (`/api/assets/:id`) samt F-01 tokenrotation (`/api/auth/refresh`).
   - **~25 % passiva/bakgrundsklienter:** Öppna WS-lyssnare eller bakgrunds-FCM-mottagare med periodisk `/api/devices/:id/pending-sync` och bildhämtning.
   - **Avslut:** Samtliga användare loggade ut via `POST /api/auth/logout` (F-01-återkallning).
3. **Mockad FCM vs. verkliga pushnotiser:**
   - All FCM-leverans i testet gick mot en **100 % lokal in-memory-mock** (`projectId: pane-loadtest-mock`, injicerad via `config.fcmAuth.fetchImpl`) med slumpad simulerad svarstid på **25–60 ms** (uppmätt snitt ~41–45 ms). **Inga** riktiga anrop gjordes till Google OAuth2 eller `fcm.googleapis.com`, och inga verkliga Android-enheter väcktes.

---

## 3. Uppmätta resultat (10 → 500 simulerade användare)

### 3.1 Översikt: Användare, öppna WebSockets, resurser, fel och SQLite (uppmätta värden)

| Mätvärde (uppmätt) | 10 anv. | 25 anv. | 50 anv. | 100 anv. | 300 anv. | 500 anv. |
|---|---:|---:|---:|---:|---:|---:|
| **Faktiska öppna WebSocket-anslutningar** | **8** | **19** | **38** | **75** | **225** | **375** |
| **Simulerade bakgrunds-FCM-enheter (utan WS)** | 2 | 6 | 12 | 25 | 75 | 125 |
| **Generator-workers** | 1 | 1 | 1 | 1 | 4 | 4 |
| **Ramp-up / mätfönster** | 5 s / 66,5 s | 10 s / 67,7 s | 15 s / 81,8 s | 25 s / 98,2 s | 40 s / 145,7 s | 60 s / 170,4 s |
| **Totala API-anrop** | 162 | 435 | 1 064 | 2 511 | 7 523 | **12 547** |
| **Lyckade `2xx`-svar** | 156* | 435 | 1 064 | 2 511 | 7 523 | **12 547** |
| **Oväntade fel (`5xx` / nätverk / `429` / `413`)** | **0 (0,00 %)** | **0 (0,00 %)** | **0 (0,00 %)** | **0 (0,00 %)** | **0 (0,00 %)** | **0 (0,00 %)** |
| **WS oväntade frånkopplingar / WS-fel** | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | **0 / 0** |
| **WS ritoperationer skickade (`submit_ops`)** | 188 | 456 | 1 136 | 2 604 | 7 801 | **13 017** |
| **WS `ops_broadcast` mottagna** | 314 | 817 | 2 054 | 4 612 | 13 816 | **23 061** |
| **WS broadcast-latens p50 / p95 / p99 (ms)** | 0,88 / 1,38 / 1,84 | 0,76 / 1,24 / 3,14 | 0,74 / 1,31 / 4,74 | 0,66 / 1,27 / 9,80 | 0,76 / 3,90 / 32,21 | **0,90 / 14,18 / 62,32** |
| **Bilduppladdningar (`sharp` EXIF-rensning, fel)** | 12 (0) | 27 (0) | 72 (0) | 180 (0) | 540 (0) | **900 (0)** |
| **Bildnedladdningar (fel)** | 6 (6*) | 32 (0) | 72 (0) | 180 (0) | 540 (0) | **900 (0)** |
| **Mockade FCM-utskick i minnet (snitt ms)** | 17 (45,2 ms) | 38 (41,2 ms) | 86 (42,3 ms) | 199 (42,0 ms) | 299 (43,8 ms) | **494 (42,9 ms)** |
| **Värd-CPU snitt / topp (16 trådar)** | 8,3 % / 26,7 % | 4,6 % / 14,6 % | 5,1 % / 17,2 % | 4,8 % / 16,3 % | 7,1 % / 34,5 % | **6,7 % / 32,3 %** |
| **Server-CPU snitt / topp (1 kärna = 100 %)** | 1,8 % / 42,2 % | 3,3 % / 101,1 % | 5,5 % / 94,3 % | 8,3 % / 94,6 % | 22,9 % / 395,1 % | **32,8 % / 393,0 %** |
| **Generator-workers CPU snitt / topp** | *(ej separat)* | *(ej separat)* | *(ej separat)* | *(ej separat)* | 4,5 % / 28,1 % | **5,9 % / 39,1 %** |
| **Server event-loop-lag max p95 / p99 (ms)** | 28,9 / 37,0 | 29,0 / 31,6 | 29,6 / 32,3 | 29,1 / 30,9 | 28,6 / 30,6 | **29,3 / 34,1** |
| **Generator event-loop-lag max p95 / p99 (ms)** | *(ej separat)* | *(ej separat)* | *(ej separat)* | *(ej separat)* | 28,7 / 32,1 | **28,9 / 34,4** |
| **Server-RAM topp RSS / Heap (MB)** | 108,4 / 24,9 | 100,1 / 24,6 | 116,0 / 25,0 | 112,6 / 26,6 | 147,6 / 29,4 | **183,8 / 36,3** |
| **Kombinerat test-RAM topp RSS (MB)** | 190,6 | 183,6 | 204,9 | 229,0 | 605,7 | **749,8** |
| **Lägsta lediga värd-RAM (MB)** | 3 425,9 | 3 598,5 | 3 569,0 | 3 784,9 | 3 996,3 | **4 292,8** |
| **Topp testdisk (DB + WAL + uploads)** | 9,84 MB | 15,51 MB | 34,40 MB | 79,57 MB | 230,37 MB | **381,24 MB** |
| **SQLite `pane.db` / `WAL` toppstorlek** | 0,30 / 3,96 MB | 0,57 / 3,96 MB | 1,20 / 3,96 MB | 2,57 / 3,95 MB | 7,34 / 3,97 MB | **12,18 / 3,98 MB** |
| **SQLite låsningar / FK-fel / `integrity_check`** | 0 / 0 / `ok` | 0 / 0 / `ok` | 0 / 0 / `ok` | 0 / 0 / `ok` | 0 / 0 / `ok` | **0 / 0 / `ok`** |

*\*Vid 10-användarnivån blockerade Panes anti-IDOR-skydd korrekt 6 bildhämtningar med `403 Forbidden` eftersom första versionen av testskriptet inte kopplade uppladdade bilder till den delade Panen före partnerhämtning. Från och med 25 användare fästes varje uppladdad bild först via `POST /api/panes/:id/ops` (`set_background`), vilket gav 0 fel genom 25, 50, 100, 300 och 500 användare.*

### 3.2 API-svarstider: Ren server-handlertid vs. klient-end-to-end-tid (uppmätta värden)

| Nivå | Ren server-handlertid p50 / p95 / p99 / max (ms) | Klient-end-to-end p50 / p95 / p99 / max (ms) |
|---:|---:|---:|
| **10 anv.** | *(mättes enbart end-to-end)* | 1,34 / 37,37 / 63,86 / 66,35 |
| **25 anv.** | *(mättes enbart end-to-end)* | 1,20 / 36,47 / 54,70 / 68,89 |
| **50 anv.** | *(mättes enbart end-to-end)* | 1,19 / 36,69 / 55,65 / 73,35 |
| **100 anv.** | *(mättes enbart end-to-end)* | 1,17 / 40,90 / 61,61 / 79,00 |
| **300 anv.** | **0,47 / 36,97 / 59,73 / 106,03** | **1,55 / 38,76 / 62,01 / 139,79** |
| **500 anv.** | **0,45 / 36,05 / 59,00 / 162,42** | **1,87 / 46,14 / 75,02 / 163,88** |

#### Detaljerad nedbrytning per endpoint vid 300 och 500 användare (uppmätta värden)

| Endpoint | 300 anv. Server p50 / p95 / p99 (ms) | 300 anv. Klient p50 / p95 / p99 (ms) | 500 anv. Server p50 / p95 / p99 (ms) | 500 anv. Klient p50 / p95 / p99 (ms) |
|---|---:|---:|---:|---:|
| `POST /api/auth/login` (`scrypt`) | 36,59 / 39,26 / 42,79 | 37,61 / 41,19 / 52,50 | 35,76 / 38,30 / 41,06 | 36,61 / 39,62 / 42,62 |
| `POST /api/auth/refresh` (F-01) | 0,34 / 0,51 / 0,68 | 1,01 / 2,60 / 4,74 | 0,35 / 0,48 / 0,56 | 1,25 / 6,47 / 21,80 |
| `POST /api/auth/logout` (F-01, utspridd) | 0,59 / 0,88 / 1,08 | 1,51 / 22,29 / 63,93 | 0,53 / 0,76 / 1,09 | 1,38 / 43,98 / 86,27 |
| `GET/POST /api/panes` + `ops` | 0,36 / 0,71 / 0,96 | 1,16 / 4,94 / 28,64 | 0,33 / 0,73 / 0,96 | 1,39 / 10,35 / 57,58 |
| `GET /api/friends` | 0,37 / 0,54 / 0,66 | 1,30 / 4,61 / 38,13 | 0,35 / 0,50 / 0,60 | 1,56 / 17,70 / 73,32 |
| `POST /api/assets` (**F-03 `sharp`**) | 4,19 / 10,55 / 23,26 | 5,86 / 19,30 / 42,68 | 4,71 / 20,47 / 42,29 | 7,05 / 40,62 / 77,72 |
| `GET /api/assets/:id` (korshämtning) | 1,33 / 2,40 / 5,04 | 2,44 / 6,71 / 25,37 | 1,34 / 4,55 / 11,01 | 2,86 / 14,84 / 58,51 |
| `POST /api/sticky-notes` (+ mockad FCM) | 0,57 / 60,29 / 67,95 | 2,13 / 62,53 / 70,98 | 0,55 / 59,43 / 68,82 | 2,59 / 63,23 / 89,52 |
| `GET /api/sticky-notes` | 0,43 / 0,60 / 0,72 | 1,36 / 3,28 / 35,12 | 0,42 / 0,59 / 0,69 | 1,62 / 25,17 / 73,81 |
| `POST /api/panes/:id/send` (+ mockad FCM) | 1,05 / 64,19 / 80,93 | 30,58 / 66,15 / 99,23 | 9,74 / 64,22 / 88,78 | 32,68 / 77,89 / 108,57 |
| `GET /api/devices/:id/pending-sync` | 0,40 / 0,58 / 0,77 | 1,32 / 6,83 / 38,34 | 0,37 / 0,57 / 0,75 | 1,58 / 23,15 / 63,26 |

---

## 4. Lokal loopback-trafik (`127.0.0.1` — strikt skild från extern nätverkstrafik)

> **Viktigt:** Samtliga trafikvärden nedan uppmättes **uteslutande över lokal loopback (`127.0.0.1`)** mellan testservern och generatorprocesserna på samma dator. De belastar inte hemmanätverket eller internetuppkopplingen och **får inte tolkas som uppmätt extern WAN-, router- eller Cloudflare Tunnel-kapacitet**.

| Nivå | Mätfönster | Loopback inkommande totalt | Loopback utgående totalt | Snitt loopback in / ut | Uppdelning vid 300 & 500 (HTTP / WS) |
|---:|---:|---:|---:|---:|---|
| **10 anv.** | 66,5 s | 5,66 MB | 2,30 MB | 0,09 / 0,03 MB/s | *(total loopback HTTP + WS)* |
| **25 anv.** | 67,7 s | 11,22 MB | 14,66 MB | 0,17 / 0,22 MB/s | *(total loopback HTTP + WS)* |
| **50 anv.** | 81,8 s | 29,87 MB | 33,53 MB | 0,37 / 0,41 MB/s | *(total loopback HTTP + WS)* |
| **100 anv.** | 98,2 s | 74,55 MB | 79,37 MB | 0,76 / 0,81 MB/s | *(total loopback HTTP + WS)* |
| **300 anv.** | 145,7 s | **223,54 MB** | **236,94 MB** | **1,53 / 1,63 MB/s** | HTTP: 219,53 in / 227,22 out · WS: 4,01 in / 9,72 out |
| **500 anv.** | 170,4 s | **372,60 MB** | **394,21 MB** | **2,19 / 2,31 MB/s** | HTTP: 365,89 in / 377,94 out · WS: 6,71 in / 16,27 out |

---

## 5. Observerade flaskhalsar och tekniska slutsatser

### Uppmätta fakta (ej uppskattningar)
1. **Läs-API & SQLite WAL:** Även vid 500 simulerade användare (12 547 HTTP-anrop + 13 017 WS-skrivningar + 900 bilduppladdningar) låg serverns egen handlertid för vanliga läsanrop (`panes`, `friends`, `sticky_read`, `pending_sync`) under **1,0 ms vid p99**, med **0** `SQLITE_BUSY`-låsningar och **0** FK-/integritetsfel.
2. **Minnesanvändning:** Pane-servern använde som mest **183,8 MB RSS** (36,3 MB V8-heap) för 500 användare och 375 öppna WebSockets. Inget minnesläckage observerades.
3. **Första tydliga interna resurskö vid 500 användare (`UV_THREADPOOL_SIZE=4`):** Serverns `asset_upload` p95 (F-03 `sharp` EXIF-rensning) ökade från **10,55 ms** (300 anv.) till **20,47 ms** (500 anv.), och serverns CPU-topp planade ut vid **~393–395 %** (~4 trådar = Node.js standardtrådpool för `scrypt` och `sharp`).
4. **Synkron väntan på utgående FCM:** `POST /api/sticky-notes` och `POST /api/panes/:id/send` väntar synkront på FCM-svaret (server p95 ~59–64 ms i mocken).
5. **Skillnad mellan serverlatens och klientlatens vid 500 användare:** Serverns `friends_read` p99 var **0,60 ms** medan klient-p99 var **73,32 ms**. Gapet visar lokal klient-/TCP-poolkö och Windows-schemaläggning under 500 samtidiga loopback-anslutningar — inte långsam databas- eller applikationskod.

### Uppskattningar och rekommenderade optimeringar (tydligt skilda från uppmätta värden)
- **Uppskattning för drift på dedikerad server / VPS:** De uppmätta lokala siffrorna indikerar att **applikationskärnan** (Node.js + Fastify + `ws` + SQLite WAL + `sharp`) har mycket god marginal för mindre och medelstora användargrupper, men den faktiska användargränsen i produktion avgörs dessutom av **externt nätverk, TLS-terminering, reverse proxy / Cloudflare Tunnel, verkliga bildstorlekar (ofta 2–8 MB från mobilkameror) och verkliga Google FCM-svarstider**.
- **Enkla optimeringar vid framtida tillväxt:**
  1. Sätta miljövariabeln `UV_THREADPOOL_SIZE=8` på flerkärnig server (minskar köbildning mellan `scrypt` och `sharp` utan kodändring).
  2. Flytta utgående FCM HTTP v1-anrop till en asynkron bakgrundskö så att `POST /api/sticky-notes` och `POST /api/panes/:id/send` svarar direkt efter SQLite-commit utan att vänta på Google-latens.
  3. Vid mycket hög samtidig skrivlast eller flernodsdrift: migrera från SQLite till PostgreSQL samt flytta `uploads/` till S3/Cloudflare R2.

---

## 6. Begränsningar — vad detta test INTE bevisar

Detta belastningstest **bevisar inte** att Pane (eller denna dator + hemnätverk) klarar 500 verkliga användare över internet:

1. **Ingen extern nätverksbelastning:** All trafik gick över `127.0.0.1` (loopback) med < 1 ms RTT, 0 % paketförlust, utan TLS-kryptering och utan Cloudflare Tunnel, NAT eller mobilnät. Verkliga internetanvändare med 20–150 ms RTT, återanslutningar på mobilnät och samtidiga bildhämtningar över Cloudflare Tunnel eller en hem-router har helt annan nätverksprofil.
2. **Mockad FCM istället för riktiga Google-servrar:** Verkliga `fcm.googleapis.com`-anrop har varierande latens (ofta 80–300+ ms), OAuth2-tokenförnyelse, nätverkstimeouts och Google-rate-limits som inte inträffar i en lokal mock.
3. **Syntetiska bilder och syntetisk användarrytm:** Testbilderna var ~160–650 KB JPEG-filer och användarna rampades upp kontrollerat över 40–60 s. Verkliga mobilfoton (3–10 MB) och plötsliga samtidiga toppar (t.ex. många inloggningar eller bilddelningar exakt samma sekund) ger högre disk-, `sharp`- och bandbreddstoppar.
4. **Kortvariga körningar (1–3 minuter per nivå):** Testet mätte stabilitet under 66–170 sekunder per nivå, inte långtidsdrift över veckor/månader (t.ex. långvarig databastillväxt, backup-fönster eller diskfragmentering).
5. **Klient och server på samma maskin:** Trots att 4 generator-workers hölls under 6 % snitt-CPU och < 29 ms p95 event-loop-lag delar processerna fortfarande samma OS-kärna, minnesbuss och loopback-stack.
