import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface FirebaseServiceAccount {
  project_id: string;
  client_email: string;
  private_key: string;
  token_uri?: string;
}

export interface FcmAuthConfig {
  serviceAccount?: FirebaseServiceAccount | null;
  projectId?: string | null;
  staticAccessToken?: string | null;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

const DEFAULT_TOKEN_URI = 'https://oauth2.googleapis.com/token';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const REFRESH_BUFFER_MS = 120_000;

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

export function parseServiceAccountJson(raw: string): FirebaseServiceAccount | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let text = trimmed;
  if (!text.startsWith('{')) {
    try {
      const decoded = Buffer.from(text, 'base64').toString('utf8').trim();
      if (decoded.startsWith('{')) {
        text = decoded;
      }
    } catch {
      return null;
    }
  }

  try {
    const parsed = JSON.parse(text) as Partial<FirebaseServiceAccount>;
    if (
      typeof parsed.project_id === 'string' &&
      parsed.project_id.trim().length > 0 &&
      typeof parsed.client_email === 'string' &&
      parsed.client_email.includes('@') &&
      typeof parsed.private_key === 'string' &&
      parsed.private_key.includes('BEGIN') &&
      parsed.private_key.includes('PRIVATE KEY')
    ) {
      return {
        project_id: parsed.project_id.trim(),
        client_email: parsed.client_email.trim(),
        private_key: parsed.private_key.replace(/\\n/g, '\n'),
        token_uri:
          typeof parsed.token_uri === 'string' && parsed.token_uri.startsWith('https://')
            ? parsed.token_uri.trim()
            : DEFAULT_TOKEN_URI,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function loadFcmAuthConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  dataDir?: string,
  opts: { isTestMode?: boolean } = {},
): FcmAuthConfig {
  const disableFlag = env.DELA_DISABLE_FCM?.trim().toLowerCase();
  if (disableFlag === 'true' || disableFlag === '1') {
    return {
      serviceAccount: null,
      projectId: null,
      staticAccessToken: null,
    };
  }

  const rawJson = env.DELA_FCM_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson) {
    const sa = parseServiceAccountJson(rawJson);
    if (sa) {
      return { serviceAccount: sa, projectId: sa.project_id };
    }
  }

  const candidatePaths: string[] = [];
  // In test mode, NEVER auto-discover host-global GOOGLE_APPLICATION_CREDENTIALS (could point to prod!)
  const envPath = opts.isTestMode
    ? env.DELA_FCM_SERVICE_ACCOUNT_PATH?.trim()
    : env.DELA_FCM_SERVICE_ACCOUNT_PATH?.trim() ||
      env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  if (envPath) {
    candidatePaths.push(envPath);
  }
  if (dataDir) {
    candidatePaths.push(path.join(dataDir, 'firebase-service-account.json'));
  }

  for (const saPath of candidatePaths) {
    if (!fs.existsSync(saPath)) continue;
    try {
      const fileContent = fs.readFileSync(saPath, 'utf8');
      const sa = parseServiceAccountJson(fileContent);
      if (sa) {
        return { serviceAccount: sa, projectId: sa.project_id };
      }
    } catch {
      // Try next candidate or fall through cleanly
    }
  }

  const projectId = env.DELA_FCM_PROJECT_ID?.trim() || null;
  const staticAccessToken = env.DELA_FCM_ACCESS_TOKEN?.trim() || null;
  return {
    serviceAccount: null,
    projectId,
    staticAccessToken,
  };
}

/**
 * Generates and caches short-lived Google OAuth2 Bearer access tokens for FCM HTTP v1
 * using RS256-signed Service Account JWTs via Node's built-in `node:crypto` (zero external SDK bloat).
 */
export class FcmAuthProvider {
  private readonly serviceAccount: FirebaseServiceAccount | null;
  private readonly staticAccessToken: string | null;
  private readonly projectIdValue: string | null;
  private readonly fetchImpl: typeof fetch;
  private readonly nowMs: () => number;

  private cachedToken: string | null = null;
  private cachedExpiresAtMs = 0;
  private inflightExchange: Promise<string | null> | null = null;

  constructor(config: FcmAuthConfig) {
    this.serviceAccount = config.serviceAccount ?? null;
    this.staticAccessToken = config.staticAccessToken?.trim() || null;
    this.projectIdValue =
      this.serviceAccount?.project_id ?? config.projectId?.trim() ?? null;
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.nowMs = config.nowMs ?? (() => Date.now());
  }

  public getProjectId(): string | null {
    return this.projectIdValue;
  }

  public isConfigured(): boolean {
    if (!this.projectIdValue) return false;
    return Boolean(this.serviceAccount || this.staticAccessToken);
  }

  public authMode(): 'service_account' | 'static_token' | 'unconfigured' {
    if (!this.projectIdValue) return 'unconfigured';
    if (this.serviceAccount) return 'service_account';
    if (this.staticAccessToken) return 'static_token';
    return 'unconfigured';
  }

  public invalidate(): void {
    this.cachedToken = null;
    this.cachedExpiresAtMs = 0;
  }

  public buildSignedJwtAssertion(): string {
    if (!this.serviceAccount) {
      throw new Error('Firebase Service Account credentials are not configured');
    }

    const iat = Math.floor(this.nowMs() / 1000);
    const exp = iat + 3600;
    const tokenUri = this.serviceAccount.token_uri || DEFAULT_TOKEN_URI;

    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64UrlEncode(
      JSON.stringify({
        iss: this.serviceAccount.client_email,
        scope: FCM_SCOPE,
        aud: tokenUri,
        iat,
        exp,
      }),
    );

    const signingInput = `${header}.${claims}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(signingInput);
    signer.end();
    const signature = signer.sign(this.serviceAccount.private_key);
    return `${signingInput}.${base64UrlEncode(signature)}`;
  }

  public async getAccessToken(forceRefresh = false): Promise<string | null> {
    if (!this.isConfigured()) return null;

    if (!this.serviceAccount) {
      return this.staticAccessToken;
    }

    const now = this.nowMs();
    if (!forceRefresh && this.cachedToken && now < this.cachedExpiresAtMs - REFRESH_BUFFER_MS) {
      return this.cachedToken;
    }

    if (!forceRefresh && this.inflightExchange) {
      return this.inflightExchange;
    }

    const exchangePromise = this.exchangeServiceAccountToken().finally(() => {
      if (this.inflightExchange === exchangePromise) {
        this.inflightExchange = null;
      }
    });
    this.inflightExchange = exchangePromise;
    return exchangePromise;
  }

  private async exchangeServiceAccountToken(): Promise<string | null> {
    if (!this.serviceAccount) return null;
    const tokenUri = this.serviceAccount.token_uri || DEFAULT_TOKEN_URI;
    const assertion = this.buildSignedJwtAssertion();

    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    });

    const res = await this.fetchImpl(tokenUri, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(10_000),
    });

    if (!res.ok) {
      this.invalidate();
      throw new Error(`Google OAuth2 token exchange failed with HTTP ${res.status}`);
    }

    const json = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!json.access_token || typeof json.access_token !== 'string') {
      this.invalidate();
      throw new Error('Google OAuth2 token response missing access_token');
    }

    const ttlSec =
      typeof json.expires_in === 'number' && json.expires_in > 60
        ? json.expires_in
        : 3600;
    this.cachedToken = json.access_token;
    this.cachedExpiresAtMs = this.nowMs() + ttlSec * 1000;
    return this.cachedToken;
  }
}
