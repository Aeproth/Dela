import type { FastifyInstance } from 'fastify';
import { deleteAccountSchema } from '@dela/shared';
import type { SurfacePushDispatcher } from '../push/push-transport.js';
import type { RealtimeWsHub } from '../realtime/ws-hub.js';
import type { AssetRepository } from '../repositories/asset-repository.js';
import type { UserRepository } from '../repositories/user-repository.js';
import { executeAccountDeletion } from '../security/account-deletion.js';
import { verifyDummyPassword, verifyPassword } from '../security/password.js';
import { SlidingWindowRateLimiter } from '../security/rate-limit.js';
import { resolveSafeClientIp } from '../security/trust-proxy.js';
import type { WsTicketStore } from '../security/ws-ticket-store.js';
import type { MediaStorage } from '../storage/media-storage.js';

interface LegalRouteDeps {
  users: UserRepository;
  assets?: AssetRepository;
  storage?: MediaStorage;
  wsHub?: RealtimeWsHub;
  wsTickets?: WsTicketStore;
  surfaceDispatcher?: SurfacePushDispatcher;
}

export const LEGAL_EFFECTIVE_DATE = '2026-12-05';
export const LEGAL_HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function getContactEmail(): string {
  return (
    process.env.DELA_SUPPORT_EMAIL?.trim() ||
    '[FYLL I: support-epostadress anges i DELA_SUPPORT_EMAIL]'
  );
}

function getOperatorName(): string {
  return (
    process.env.DELA_OPERATOR_NAME?.trim() ||
    '[FYLL I: Personuppgiftsansvarig anges i DELA_OPERATOR_NAME]'
  );
}

function renderHtmlPage(title: string, lang: 'sv' | 'en', bodyHtml: string): string {
  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} – Dela</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      max-width: 760px;
      margin: 0 auto;
      padding: 28px 20px 64px;
      line-height: 1.6;
      color: #141517;
      background: #fafafa;
    }
    @media (prefers-color-scheme: dark) {
      body { color: #f2f2f5; background: #121316; }
      .card { background: #1b1d22; border-color: #2c2f38; }
      input { background: #121316; color: #f2f2f5; border-color: #3a3e4a; }
      a { color: #7db4ff; }
    }
    .card {
      background: #ffffff;
      border: 1px solid #e4e6eb;
      border-radius: 16px;
      padding: 24px;
      margin-top: 16px;
    }
    h1 { margin-top: 0; font-size: 26px; }
    h2 { margin-top: 24px; font-size: 18px; }
    nav { display: flex; gap: 14px; flex-wrap: wrap; font-size: 14px; margin-bottom: 12px; }
    a { color: #0066cc; text-decoration: none; }
    a:hover { text-decoration: underline; }
    .meta { font-size: 13px; opacity: 0.75; }
    .alert { padding: 12px 14px; border-radius: 10px; margin: 14px 0; font-size: 14px; }
    .alert-ok { background: #e8f7ee; color: #165b33; border: 1px solid #b5e4c7; }
    .alert-err { background: #fdecec; color: #8c1d18; border: 1px solid #f4b8b5; }
    label { display: block; font-weight: 600; font-size: 14px; margin-top: 12px; }
    input {
      width: 100%;
      box-sizing: border-box;
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid #cfd3dc;
      font-size: 15px;
      margin-top: 4px;
    }
    button {
      margin-top: 16px;
      padding: 11px 18px;
      border: none;
      border-radius: 10px;
      background: #c62828;
      color: #ffffff;
      font-weight: 600;
      font-size: 15px;
      cursor: pointer;
    }
  </style>
</head>
<body>
  <nav>
    <a href="/privacy/sv">Integritetspolicy (SV)</a>
    <a href="/privacy/en">Privacy Policy (EN)</a>
    <a href="/terms/sv">Villkor (SV)</a>
    <a href="/terms/en">Terms (EN)</a>
    <a href="/delete-account">Radera konto / Delete Account</a>
  </nav>
  <main class="card">
    ${bodyHtml}
  </main>
</body>
</html>`;
}

function renderPrivacySv(): string {
  const op = escapeHtml(getOperatorName());
  const email = escapeHtml(getContactEmail());
  return renderHtmlPage(
    'Integritetspolicy',
    'sv',
    `<h1>Integritetspolicy för Dela</h1>
    <p class="meta">Gäller från: ${LEGAL_EFFECTIVE_DATE} · Personuppgiftsansvarig: ${op} · Kontakt: ${email}</p>
    <h2>1. Vilka uppgifter vi behandlar</h2>
    <ul>
      <li><strong>Kontouppgifter:</strong> användarnamn, e-postadress, visningsnamn, valfri bio/status och kryptografiskt hashat lösenord (scrypt).</li>
      <li><strong>Innehåll som du skapar och delar:</strong> profilbild, bakgrundsbilder, ritningar, text, emojis, delade Delas och Sticky Notes. EXIF/GPS-metadata rensas automatiskt vid uppladdning.</li>
      <li><strong>Enhets- och anslutningsuppgifter:</strong> enhets-ID, enhetsnamn, plattform, skärmstorlek samt push-token (Firebase Cloud Messaging) när pushnotiser är aktiverade.</li>
      <li><strong>Relationer och säkerhet:</strong> vänrelationer, betrodda enhetsbehörigheter (trust grants), blockeringar och anmälningar (rapporter).</li>
    </ul>
    <h2>2. Varför vi behandlar uppgifterna och rättslig grund</h2>
    <p>Uppgifterna behandlas för att tillhandahålla tjänsten (avtal, GDPR art. 6.1 b) – såsom inloggning, synkronisering av delade skärmar, bakgrundsuppdateringar efter uttryckligt godkännande och leverans av Sticky Notes – samt för säkerhet och missbruksskydd (berättigat intresse, art. 6.1 f).</p>
    <h2>3. Pushnotiser (Firebase Cloud Messaging)</h2>
    <p>För att väcka appen när skärmen är stängd skickar Dela enbart dataminimerade väckningssignaler (enhets-ID samt referens-ID) via Google Firebase Cloud Messaging. Meddelandetext, bilder och användarnamn skickas <strong>aldrig</strong> via FCM utan hämtas krypterat via HTTPS direkt från Dela-servern efter autentisering.</p>
    <h2>4. Lagring, tredjeparter och säkerhet</h2>
    <p>All användardata lagras på Dela-servern med krypterad överföring (HTTPS/WSS). Inga annonser, inga reklam-SDK:er och ingen försäljning av personuppgifter förekommer. Autentiseringstoken lagras krypterat i operativsystemets nyckelhanterare (Android Keystore / Windows DPAPI).</p>
    <h2>5. Dina rättigheter och kontoradering</h2>
    <p>Du har rätt till tillgång, rättelse, dataportabilitet och permanent radering (GDPR art. 15–20). Du kan när som helst radera ditt konto och samtliga uppladdade filer omedelbart inne i Dela under <strong>Profil → Radera konto</strong> eller via webben på <a href="/delete-account">/delete-account</a>. Kontakta ${email} vid integritetsfrågor.</p>`,
  );
}

function renderPrivacyEn(): string {
  const op = escapeHtml(getOperatorName());
  const email = escapeHtml(getContactEmail());
  return renderHtmlPage(
    'Privacy Policy',
    'en',
    `<h1>Dela Privacy Policy</h1>
    <p class="meta">Effective: ${LEGAL_EFFECTIVE_DATE} · Data Controller: ${op} · Contact: ${email}</p>
    <h2>1. Data We Collect</h2>
    <ul>
      <li><strong>Account data:</strong> username, email address, display name, optional bio/status, and salted scrypt password hash.</li>
      <li><strong>User-generated content:</strong> avatar, wallpapers, drawings, text, emojis, shared Delas, and Sticky Notes. EXIF/GPS metadata is automatically stripped on upload.</li>
      <li><strong>Device &amp; delivery data:</strong> device ID, device name, OS/platform, screen dimensions, and Firebase Cloud Messaging (FCM) push token when notifications are enabled.</li>
      <li><strong>Social &amp; safety data:</strong> friendships, explicit device trust grants, user blocks, and abuse reports.</li>
    </ul>
    <h2>2. Purpose &amp; Legal Basis</h2>
    <p>We process your data to provide the Dela service (contract performance, GDPR Art. 6(1)(b)) — authentication, shared canvas sync, user-approved wallpaper updates, and Sticky Notes — and to protect against abuse and unauthorized access (legitimate interest, Art. 6(1)(f)).</p>
    <h2>3. Privacy-First Push Notifications (FCM)</h2>
    <p>When your device is closed, Dela sends strictly minimized wakeup signals (device ID and object ID only) through Google Firebase Cloud Messaging. Message text, images, and display names are <strong>never</strong> transmitted through FCM; the app fetches content directly from the Dela server over authenticated HTTPS.</p>
    <h2>4. Storage, Third Parties &amp; Security</h2>
    <p>Dela contains no ads, no ad trackers, and never sells your data. All traffic uses HTTPS/WSS in production, and session tokens are encrypted using OS hardware/user storage (Android Keystore / Windows DPAPI).</p>
    <h2>5. Your Rights &amp; Account Deletion</h2>
    <p>Under GDPR (Arts. 15–20) you may access, correct, or permanently erase your data. You can delete your account and all uploaded files immediately inside Dela via <strong>Profile → Delete Account</strong> or on the web at <a href="/delete-account">/delete-account</a>. For privacy requests, contact ${email}.</p>`,
  );
}

function renderTermsSv(): string {
  const email = escapeHtml(getContactEmail());
  return renderHtmlPage(
    'Användarvillkor och riktlinjer',
    'sv',
    `<h1>Användarvillkor och community-riktlinjer för Dela</h1>
    <p class="meta">Gäller från: ${LEGAL_EFFECTIVE_DATE} · Support: ${email}</p>
    <h2>1. Tjänsten</h2>
    <p>Dela låter dig dela interaktiva skärmar (Delas), bakgrundsbilder och Sticky Notes med accepterade vänner. Bakgrundsbilder på en mottagares enhet uppdateras endast efter mottagarens uttryckliga engångsgodkännande och kan pausas eller återkallas omedelbart.</p>
    <h2>2. Regler för användargenererat innehåll (UGC)</h2>
    <p>Du ansvarar för allt innehåll du laddar upp eller skickar. Det är strikt förbjudet att dela:</p>
    <ul>
      <li>Olagligt innehåll, hot, trakasserier, hatpropaganda eller våldsförhärligande material.</li>
      <li>Sexuellt explicit innehåll eller material som utnyttjar minderåriga (nolltolerans).</li>
      <li>Intrång i upphovsrätt, integritetsintrång, skadlig kod eller spam.</li>
    </ul>
    <h2>3. Rapportering, blockering och moderering</h2>
    <p>Du kan när som helst <strong>blockera</strong> användare (vilket omedelbart återkallar åtkomst till delade Delas, trust grants och offlineköade Sticky Notes) samt <strong>rapportera</strong> olämpliga användare eller Sticky Notes direkt i appen. Rapporter granskas av administratören och kan leda till borttagning av innehåll eller permanent avstängning. Missbruk kan även anmälas till ${email}.</p>
    <h2>4. Kontoradering</h2>
    <p>Du kan när som helst avsluta tjänsten och permanent radera ditt konto via appen eller <a href="/delete-account">/delete-account</a>.</p>`,
  );
}

function renderTermsEn(): string {
  const email = escapeHtml(getContactEmail());
  return renderHtmlPage(
    'Terms of Service',
    'en',
    `<h1>Dela Terms of Service &amp; Community Guidelines</h1>
    <p class="meta">Effective: ${LEGAL_EFFECTIVE_DATE} · Support: ${email}</p>
    <h2>1. The Service</h2>
    <p>Dela lets you share interactive canvases (Delas), wallpapers, and Sticky Notes with accepted friends. Remote wallpaper updates require explicit one-time device owner approval and can be paused or revoked at any time.</p>
    <h2>2. User-Generated Content (UGC) Rules</h2>
    <p>You are responsible for all content you upload or send. You strictly agree NOT to share:</p>
    <ul>
      <li>Illegal content, harassment, threats, hate speech, or graphic violence.</li>
      <li>Sexually explicit content or any child sexual abuse/exploitation material (zero tolerance).</li>
      <li>Copyright-infringing material, private information of others without consent, malware, or spam.</li>
    </ul>
    <h2>3. Reporting, Blocking &amp; Moderation</h2>
    <p>You can <strong>block</strong> any user at any time (immediately revoking shared Dela access, device trust grants, and queued Sticky Notes) and <strong>report</strong> objectionable users or Sticky Notes in-app. Reports are reviewed by the service operator and may result in content removal or permanent account termination. Support and abuse contact: ${email}.</p>
    <h2>4. Account Deletion</h2>
    <p>You may permanently delete your account and all data at any time in-app or via <a href="/delete-account">/delete-account</a>.</p>`,
  );
}

function renderDeleteAccountPage(notice?: { ok: boolean; text: string }): string {
  const email = escapeHtml(getContactEmail());
  const alertHtml = notice
    ? `<div class="alert ${notice.ok ? 'alert-ok' : 'alert-err'}" role="alert">${escapeHtml(notice.text)}</div>`
    : '';

  return renderHtmlPage(
    'Radera konto / Delete Account',
    'en',
    `<h1>Delete Dela Account / Radera Dela-konto</h1>
    ${alertHtml}
    <p><strong>What is deleted immediately and permanently:</strong> Your user account, email, profile, avatar, all uploaded photos/assets on disk, owned Delas, drawings, Sticky Notes (sent and received), friendships, active sessions, registered devices, FCM push tokens, and device trust grants.</p>
    <p><strong>In-app deletion:</strong> Open Dela → <strong>Profile</strong> → <strong>Delete Account</strong>.</p>
    <p><strong>Web deletion (if you uninstalled Dela):</strong> Authenticate below to permanently delete your account immediately.</p>
    <form method="post" action="/delete-account" autocomplete="off">
      <label for="del-identifier">Username or Email / Användarnamn eller e-post</label>
      <input id="del-identifier" name="identifier" type="text" required maxlength="254" />
      <label for="del-password">Password / Lösenord</label>
      <input id="del-password" name="password" type="password" required maxlength="128" />
      <label for="del-confirm">Type <code>DELETE</code> to confirm / Skriv <code>DELETE</code> för att bekräfta</label>
      <input id="del-confirm" name="confirmation" type="text" required pattern="DELETE" placeholder="DELETE" />
      <button type="submit">Permanently Delete My Account</button>
    </form>
    <p class="meta" style="margin-top:20px;">Need assistance? Contact ${email}.</p>`,
  );
}

export function registerLegalRoutes(
  app: FastifyInstance,
  deps: LegalRouteDeps,
): void {
  const webDeleteLimiter = new SlidingWindowRateLimiter(5, 15 * 60_000);

  // Built-in form-urlencoded parser (zero extra npm dependencies) for POST /delete-account
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string', bodyLimit: 16 * 1024 },
    (_req, body, done) => {
      try {
        const params = new URLSearchParams(String(body));
        const obj: Record<string, string> = {};
        for (const [k, v] of params.entries()) {
          obj[k] = v;
        }
        done(null, obj);
      } catch (err) {
        done(err as Error);
      }
    },
  );

  const sendHtml = (reply: import('fastify').FastifyReply, status: number, html: string) =>
    reply
      .code(status)
      .header('Content-Type', 'text/html; charset=utf-8')
      .header('Cache-Control', 'no-store')
      .send(html);

  app.get('/privacy', async (request, reply) => {
    const lang = (request.query as { lang?: string }).lang?.toLowerCase();
    return sendHtml(reply, 200, lang === 'en' ? renderPrivacyEn() : renderPrivacySv());
  });
  app.get('/privacy/sv', async (_request, reply) => sendHtml(reply, 200, renderPrivacySv()));
  app.get('/privacy/en', async (_request, reply) => sendHtml(reply, 200, renderPrivacyEn()));

  app.get('/terms', async (request, reply) => {
    const lang = (request.query as { lang?: string }).lang?.toLowerCase();
    return sendHtml(reply, 200, lang === 'en' ? renderTermsEn() : renderTermsSv());
  });
  app.get('/terms/sv', async (_request, reply) => sendHtml(reply, 200, renderTermsSv()));
  app.get('/terms/en', async (_request, reply) => sendHtml(reply, 200, renderTermsEn()));

  app.get('/delete-account', async (_request, reply) =>
    sendHtml(reply, 200, renderDeleteAccountPage()),
  );

  app.post('/delete-account', async (request, reply) => {
    const clientIp = resolveSafeClientIp(request);
    const limit = webDeleteLimiter.check(`web-delete-account:${clientIp}`);
    if (!limit.allowed) {
      reply.header('Retry-After', String(limit.retryAfterSeconds));
      return sendHtml(
        reply,
        429,
        renderDeleteAccountPage({
          ok: false,
          text: 'Too many deletion attempts. Please try again later.',
        }),
      );
    }

    const body = (request.body ?? {}) as Record<string, unknown>;
    const identifier = typeof body.identifier === 'string' ? body.identifier.trim() : '';
    const parsed = deleteAccountSchema.safeParse({
      password: typeof body.password === 'string' ? body.password : '',
      confirmation: typeof body.confirmation === 'string' ? body.confirmation.trim() : '',
    });

    if (!identifier || !parsed.success) {
      return sendHtml(
        reply,
        400,
        renderDeleteAccountPage({
          ok: false,
          text: 'Provide your username or email, password, and type DELETE to confirm.',
        }),
      );
    }

    const user = deps.users.findByIdentifier(identifier);
    const valid = user
      ? await verifyPassword(parsed.data.password, user.password_hash)
      : await verifyDummyPassword(parsed.data.password);

    if (!user || !valid) {
      return sendHtml(
        reply,
        401,
        renderDeleteAccountPage({
          ok: false,
          text: 'Invalid username/email or password.',
        }),
      );
    }

    await executeAccountDeletion(user.id, deps);
    return sendHtml(
      reply,
      200,
      renderDeleteAccountPage({
        ok: true,
        text: 'Your Dela account and all associated personal data and uploaded files have been permanently deleted.',
      }),
    );
  });
}
