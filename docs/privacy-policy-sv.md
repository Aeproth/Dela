# Integritetspolicy för Pane

**Ikraftträdandedatum:** 2026-12-05  
**Personuppgiftsansvarig:** `[FYLL I: Ditt namn eller företagsnamn]`  
**Kontakt och dataskyddsfrågor:** `[FYLL I: support@din-domän.tld]`  
**Offentlig webbadress (HTTPS):** `https://[FYLL I: din-domän.tld]/privacy/sv`

---

## 1. Översikt

Pane är en social applikation som låter accepterade vänner dela interaktiva skärmar (Panes), bakgrundsbilder och Sticky Notes mellan dator och mobil. Vi tillämpar dataminimering och integritet som standard: inga annonser, inga tredjeparts reklam-SDK:er och ingen försäljning av personuppgifter.

## 2. Vilka personuppgifter vi behandlar

- **Kontouppgifter:** Användarnamn, e-postadress, visningsnamn, valfri bio/statustext, tidpunkt för godkännande av användarvillkor samt kryptografiskt hashat lösenord (`scrypt`, lagras aldrig i klartext).
- **Användargenererat innehåll (UGC):** Profilbilder, bakgrundsbilder, bilder, ritningar, text, emojis, delade Panes och Sticky Notes. EXIF-, GPS- och kamerametadata rensas automatiskt på servern vid uppladdning.
- **Enhets- och leveransuppgifter:** Enhets-ID, enhetsnamn, plattform/OS-version, skärmstorlek samt push-token för Firebase Cloud Messaging (FCM) på Android.
- **Relationer och säkerhet:** Accepterade vänrelationer, inbjudningskoder, uttryckliga enhetsbehörigheter (trust grants), blockeringar och rapporter om missbruk.
- **Tekniska loggar och säkerhetsdata:** Begränsade anslutnings- och felsökningsloggar samt hastighetsbegränsning (rate limiting) per IP-adress och konto för skydd mot intrång.

## 3. Ändamål och rättslig grund (GDPR)

- **Tillhandahållande av tjänsten (art. 6.1 b – avtal):** Registrering, autentisering, synkronisering av delade Panes, bakgrundsuppdatering efter ditt uttryckliga engångsgodkännande samt leverans av Sticky Notes.
- **Säkerhet och missbruksskydd (art. 6.1 f – berättigat intresse):** Skydd mot obehörig åtkomst, kontokapning, spam, otillåtet innehåll samt blockering/moderering av användargenererat innehåll.

## 4. Pushnotiser (Firebase Cloud Messaging)

För att leverera uppdateringar när Android-appen är stängd använder Pane Google Firebase Cloud Messaging (FCM). Pane skickar **enbart dataminimerade väckningssignaler** (enhets-ID samt referens-ID för Pane, trust grant eller Sticky Note) via FCM.

- Meddelandetext, ritningar, bilder och visningsnamn skickas **aldrig** via Google FCM.
- När appen väcks hämtas det faktiska innehållet krypterat över autentiserad HTTPS direkt från Pane-servern.

## 5. Mottagare och tredjeparter

- **Innehåll du delar:** Syns endast för vänner du själv accepterat och gett åtkomst till relevant Pane eller Sticky Note.
- **Google Firebase Cloud Messaging (Google LLC):** Tar enbart emot FCM-enhetstoken och dataminimerade väckningssignaler utan meddelandeinnehåll eller visningsnamn.
- **Cloudflare (Cloudflare, Inc.):** Krypterad HTTPS/WSS-tunnel mellan din enhet och Pane-servern.
- Pane använder inga annonsnätverk eller analys-/spårnings-SDK:er.

## 6. Lagringstid och säkerhetskopior

- Dina uppgifter lagras så länge du har ett aktivt Pane-konto.
- All extern trafik skyddas med HTTPS/WSS och HSTS. Autentiseringstoken på enheten lagras krypterat i Android Keystore eller Windows DPAPI.
- Automatiska krypterade/åtkomstskyddade säkerhetskopior behålls i högst 14 dagar för driftåterställning och rensas därefter automatiskt.

## 7. Dina rättigheter och permanent kontoradering

Enligt GDPR (art. 15–20) har du rätt till tillgång, rättelse, begränsning, dataportabilitet och permanent radering. Du har även rätt att lämna klagomål till Integritetsskyddsmyndigheten (IMY).

Du kan när som helst **radera ditt konto permanent och omedelbart** på två sätt:
1. **Inne i Pane-appen:** Gå till **Profil → Privacy, Terms & Account Deletion → Delete Account**, ange ditt lösenord och skriv `DELETE`.
2. **Via webben (även om appen avinstallerats):** Gå till `https://[FYLL I: din-domän.tld]/delete-account`, logga in med användarnamn/e-post och lösenord och bekräfta med `DELETE`.

Vid radering tas följande bort **omedelbart och permanent**: konto, e-postadress, profil, profilbild, samtliga dina privata uppladdade bildfiler på disk, ägda Panes, ritningar på dina Panes, skickade och mottagna Sticky Notes, vänrelationer, aktiva sessioner, registrerade enheter, FCM-tokens och trust grants. Bilder som du aktivt placerat på en annan användares kvarvarande delade Pane övergår utan koppling till din identitet till den Panens ägare så att andra användares innehåll inte går sönder, och rensas fysiskt från disk så snart den sista referensen tas bort.

## 8. Barn

Pane är inte avsedd för barn under 13 år (eller den högre åldersgräns som gäller i ditt land utan vårdnadshavares samtycke). Kontakta `[FYLL I: support@din-domän.tld]` om ett konto skapats i strid med detta så raderas det omedelbart.
