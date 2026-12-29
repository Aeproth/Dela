# Dela – Guide för Android Release-signering & Säker Keystore-backup

## 1. Status före generering
- Ingen produktionsnyckel (release keystore) fanns i projektet före denna arbetsomgång.
- `build.gradle.kts` har skärpts så att `release`-varianten **aldrig längre faller tillbaka tyst på debug-nyckel**.
- `.gitignore` blockerar nu `*.jks`, `*.keystore`, `*.p12`, `keystore.properties`, `*.aab`, `*.apk` och `.dela-keys/`.

---

## 2. Skapa din permanenta Upload Keystore (görs en gång)

Kör det interaktiva skriptet lokalt på din Windows-dator (du väljer själv lösenordet utan att det visas eller loggas):

```powershell
powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Dela\scripts\generate-android-release-keystore.ps1
```

Skriptet:
- Kontrollerar först att ingen nyckel redan finns (skriver aldrig över en befintlig nyckel).
- Skapar `C:\Users\levi\.dela-keys\dela-upload-key.jks` (RSA 4096, PKCS12, 10 000 dagar, alias `dela-upload`).
- Sparar Gradle-konfigurationen i `C:\Users\levi\.dela-keys\keystore.properties` (helt utanför Git).
- Låser filbehörigheterna med `icacls` till endast ditt Windows-konto.
- Skriver enbart ut publika **SHA-1 / SHA-256-fingeravtryck**.

---

## 3. Kritisk backup-rutin för Upload-nyckeln

> Om du förlorar din keystore **och** lösenordet kan framtida uppdateringar inte signeras utan att begära nyckelåterställning via Google Play App Signing.

1. **Lösenordshanterare (t.ex. Bitwarden / 1Password / KeePassXC):**
   - Spara lösenordet, `keyAlias` (`dela-upload`) och en krypterad bilaga av `dela-upload-key.jks`.
2. **Offline-kopia på krypterad USB-sticka (BitLocker / VeraCrypt):**
   - Kopiera `dela-upload-key.jks` (förvara USB-stickan fysiskt separat från datorn).
3. **Google Play App Signing:**
   - Låt Google Play hantera app-signeringsnyckeln (**Play App Signing** – obligatoriskt för nya appar i Google Play). Din lokala `.jks` fungerar som din **Upload Key**.
4. **Firebase Console (`dela-3e545`):**
   - Lägg in både din **Upload Key SHA-256** och (efter första Play Console-uppladdningen) **Google Play App Signing SHA-256** under *Project Settings → Android app `com.dela.app`*.

---

## 4. Bygga signerad `.aab` och `.apk` för Google Play

```powershell
powershell -ExecutionPolicy Bypass -File C:\Users\levi\Desktop\Dela\scripts\build-android-release.ps1 `
  -ProductionServerUrl "https://<DIN-PERMANENTA-DOMÄN>"
```

Skriptet blockerar automatiskt `http://`, `localhost`, `127.0.0.1`, privata LAN-IP och tillfälliga `*.trycloudflare.com`-adresser, samt verifierar 16 KB ELF (`0x4000`) och `zipalign -P 16`.

> För lokal intern testning mot testservern på port `4100` utan produktionsnyckel: använd i stället den separata debug-signerade testversionen `com.dela.app.test` ("Dela Test") via `scripts\build-android-test.ps1` (se [docs/TEST_ENVIRONMENT.md](./TEST_ENVIRONMENT.md)).

Verifiera slutligen signaturen på `.aab`-filen:
```powershell
jarsigner -verify -verbose -certs C:\Users\levi\Desktop\Dela\apps\client\src-tauri\gen\android\app\build\outputs\bundle\universalRelease\app-universal-release.aab
```
Resultatet ska avslutas med `jar verified.` och visa ditt `CN=Dela App`-certifikat (aldrig `Android Debug`).
