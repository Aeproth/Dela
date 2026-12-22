# Pane – Komplett checklista för Google Play Console (2026)

Verifierad mot aktuella officiella krav från Google Play Console och Android Developers (december 2026).

---

## 1. Tekniska krav (verifierade i kodbasen)

| Krav | Officiellt Google Play-krav (2026) | Status i Pane |
|---|---|---|
| **Package name / `applicationId`** | Unikt reverse-DNS-namn | `com.pane.app` (OBS: kontrollera i Play Console om namnet redan är upptaget globalt; ändra annars till egen domän t.ex. `se.dindoman.pane` före första uppladdning!) |
| **Target API level** | Android 16 (API 36) eller högre sedan 31 aug 2026 | `compileSdk = 37`, `targetSdk = 37`, `minSdk = 24` (uppfyller >= 36) |
| **Format** | Signerad Android App Bundle (`.aab`) | Stöds via `:app:bundleUniversalRelease` |
| **App-signering** | Play App Signing + egen release Upload Key (ej debug) | Debug-fallback borttagen; inväntar din lokala Upload Key (`scripts/generate-android-release-keystore.ps1`) |
| **16 KB page size (Android 15+)** | Krav på 64-bitars `.so`-bibliotek (blockeras feb 2027) | `apps/client/src-tauri/.cargo/config.toml` + `useLegacyPackaging = false` (verifierat `0x4000` med `llvm-readelf`) |
| **HTTPS i release** | Ingen klartext HTTP | `usesCleartextTraffic="false"` + `network_security_config.xml` + `PanePolicy.isAllowedServerUrl` |
| **R8 / minifiering** | Kod- & resursoptimering utan krascher | `optimization { enable = true }` + komplett `proguard-rules.pro` inkl. alla workers |
| **Versionering** | Stigande `versionCode` per uppladdning | `versionCode = 1000`, `versionName = 0.1.0` (`tauri.properties` / `tauri.conf.json`) |

---

## 2. Konto- och dataskyddskrav (Data Safety & Kontoradering)

### Data Safety-formuläret (`App content → Data safety`)
Fyll i följande sanningsenligt baserat på Panes faktiska implementation:
- **Samlar appen in eller delar användardata?** **Ja** (samlar in, **delar inte** med tredje part för reklam/spårning).
- **Krypteras data under överföring?** **Ja** (HTTPS/WSS med HSTS).
- **Erbjuder appen kontoskapande & kontoradering?** **Ja** – både i appen (**Profil → Delete Account**) och via webben (`https://[DIN-DOMÄN]/delete-account`).
- **Datatyper som samlas in (endast för App functionality & Account management / Fraud prevention):**
  - *Personal info:* Name (`displayName` / `username`), Email address, User IDs.
  - *Photos and videos:* User-uploaded avatars & Pane images (EXIF/GPS stripped on server).
  - *Messages:* Other in-app messages (Sticky Notes & shared Pane text).
  - *Device or other IDs:* App-generated device ID & Firebase Cloud Messaging (FCM) push token.
- **Data som INTE samlas in:** Platsdata (GPS strippas vid uppladdning), kontakter, finansdata, hälso-/träningsdata, ljud, reklam-ID.

### Integritetspolicy & webblänk för kontoradering
- **Privacy Policy URL:** `https://[DIN-DOMÄN]/privacy/en` (svensk version på `/privacy/sv`).
- **Account Deletion URL (Data Safety):** `https://[DIN-DOMÄN]/delete-account`.

---

## 3. UGC-krav (User-Generated Content / Social app)

Google Play granskar sociala appar noggrant. Följande är implementerat i Pane:
- **Godkännande av villkor före UGC:** Obligatorisk kryssruta vid kontoregistrering (`AuthScreen.tsx`) som sparar `terms_accepted_at` & `terms_version` i databasen + publicerade villkor på `/terms`.
- **In-app blockering:** Användare kan blockera i **Vänner** (återkallar omedelbart delade Panes, trust grants och offlineköade Sticky Notes).
- **In-app rapportering:** Användare kan rapportera både **användare** (i Vänner) och enskilda **Sticky Notes** (i Sticky Notes-inkorgen).
- **Modereringsrutin (ditt ansvar som operatör):** Granska `reports`-tabellen i SQLite och svara på support/missbruksmejl på din angivna supportadress.

---

## 4. Känsliga behörigheter att motivera i Play Console

| Behörighet i `AndroidManifest.xml` | Motivering i Play Console |
|---|---|
| `FOREGROUND_SERVICE` + `FOREGROUND_SERVICE_DATA_SYNC` | Används endast som valfri LAN-fallback när Firebase FCM inte är tillgängligt (stängs automatiskt av när FCM är aktivt) för realtidssynkronisering av användargodkända delade Panes. |
| `POST_NOTIFICATIONS` | Meddelar användaren om nya Sticky Notes, väntande godkännanden av bakgrundsåtkomst och uppdaterade bakgrundsbilder (runtime-fråga Android 13+). |
| `SET_WALLPAPER` | Kärnfunktion: applicerar en väns delade Pane på hem-/låsskärmen efter uttryckligt engångsgodkännande. |
| `RECEIVE_BOOT_COMPLETED` | Återställer cachad Sticky Board-widget och gör en engångssynk efter omstart om användaren är inloggad (ingen periodisk polling). |

---

## 5. Uppgifter DU måste fylla i / tillhandahålla själv i Google Play Console

Inget av nedanstående har skapats med påhittade personuppgifter:

1. **Utvecklarkonto & app-ID-kontroll:** Verifiera om `com.pane.app` är ledigt i ditt Play Console-konto (om upptaget: byt `applicationId` + Firebase `google-services.json` till t.ex. `se.<dindoman>.pane`).
2. **Permanent HTTPS-domän** (`https://<DIN-PERMANENTA-DOMÄN>`) + namngiven Cloudflare Tunnel.
3. **Personuppgiftsansvarig & support-e-post:** Ange i `C:\Users\levi\.pane-config\server.env` (`PANE_OPERATOR_NAME`, `PANE_SUPPORT_EMAIL`) samt i Play Console (*Store settings → Contact details*).
4. **Butikstexter (Store listing):** Färdiga förslag på både svenska och engelska finns i `docs/google-play-store-listing.md` (granska och kopiera in i Play Console):
   - Appnamn (t.ex. `Pane – Shared Screen & Notes`)
   - Kort beskrivning (max 80 tecken) & full beskrivning (max 4 000 tecken)
   - Kategori: **Social** (eller **Personalization**)
5. **Grafiskt material för Google Play:**
   - Högupplöst appikon (**512 × 512 px** RGBA PNG): färdiggenererad i `docs/play-store-assets/pane-app-icon-512x512.png`
   - Feature graphic (**1024 × 500 px** RGBA PNG): färdiggenererad i `docs/play-store-assets/pane-feature-graphic-1024x500.png`
   - Minst **2–8 riktiga skärmbilder** från fysisk Android-telefon (se skärmbildslista i `docs/google-play-store-listing.md` — ska tas från riktig telefon, ej syntetiseras)
6. **Formulär i Play Console (`App content`):**
   - *Ads declaration:* **No, my app does not contain ads**
   - *Content rating (IARC):* Fyll i frågeformuläret (social UGC-app med bilddelning)
   - *Target audience:* Rekommenderat **13+** (ej riktad till barn)
   - *Data Safety* (se punkt 2 ovan) + *App access* (skapa ett dedikerat testkonto åt Google Plays granskare om inloggning krävs!)
   - *Foreground service declaration* (välj `dataSync`, skicka kort skärminspelning/beskrivning enligt punkt 4)
7. **Stängd testning (Closed Testing) – beror på din kontotyp i Google Play Console:**
   - *Internal testing:* Kan laddas upp omedelbart utan testgräns (perfekt för din OnePlus 9 + första kompisar!).
   - *Closed testing före offentlig produktion:* Kravet på minst **12 testare kontinuerligt anmälda i 14 dagar i rad** gäller **personliga utvecklarkonton skapade efter 13 november 2023**. Organisationskonton (företag med D-U-N-S) samt personliga konton skapade den 13 november 2023 eller tidigare omfattas normalt **inte** av detta krav. Kontrollera exakt vad som visas under **Dashboard → Production** i ditt eget Google Play Console-konto.
