import React, { useEffect, useState } from 'react';
import { Layers } from 'lucide-react';
import {
  ApiError,
  getApiBaseUrl,
  getConfiguredServerUrl,
  loadStoredTokens,
  switchConfiguredServerUrl,
} from '../../lib/api.js';
import { useAuth } from '../../lib/auth-context.js';
import { BackPriority, useBackHandler } from '../../lib/navigation-back.js';
import {
  getNativeServerPolicy,
  isTauriRuntime,
  type RuntimeServerPolicy,
} from '../../lib/platform.js';

type AuthMode = 'login' | 'register';

function formatAuthError(err: unknown, fallback: string): string {
  if (typeof err === 'string' && err.trim().length > 0) return err.trim();
  if (err instanceof Error && err.message.trim().length > 0) return err.message.trim();
  return fallback;
}

export function AuthScreen() {
  const {
    login,
    register,
    securityNotice,
    vaultUnavailable,
    hasStaleSession,
    retrySessionRestore,
    clearLocalSession,
  } = useAuth();
  const isAndroidNative =
    isTauriRuntime() &&
    typeof navigator !== 'undefined' &&
    /android/i.test(navigator.userAgent);
  const [serverPolicy, setServerPolicy] = useState<RuntimeServerPolicy>({
    isDebugTestBuild: Boolean(import.meta.env.DEV),
    allowHttpCleartext: Boolean(import.meta.env.DEV),
    defaultTestServerUrl: null,
  });
  const [mode, setMode] = useState<AuthMode>('login');
  const [identifier, setIdentifier] = useState('');
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [acceptTerms, setAcceptTerms] = useState(false);
  const [showLegalSummary, setShowLegalSummary] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [retryingVault, setRetryingVault] = useState(false);
  const [clearingSession, setClearingSession] = useState(false);
  const [savingServer, setSavingServer] = useState(false);
  const [showServerConfig, setShowServerConfig] = useState(
    () => (isAndroidNative && !getConfiguredServerUrl()) || (isTauriRuntime() && !getApiBaseUrl()),
  );
  const [serverUrlInput, setServerUrlInput] = useState(
    () => getConfiguredServerUrl() ?? getApiBaseUrl() ?? '',
  );
  const [serverSavedNotice, setServerSavedNotice] = useState<string | null>(null);

  useBackHandler(showLegalSummary, BackPriority.MODAL, () => setShowLegalSummary(false));
  useBackHandler(
    showServerConfig && Boolean(getApiBaseUrl()),
    BackPriority.MODAL,
    () => setShowServerConfig(false),
  );

  useEffect(() => {
    let active = true;
    void getNativeServerPolicy().then((policy) => {
      if (!active) return;
      setServerPolicy(policy);
      if (!getConfiguredServerUrl() && policy.defaultTestServerUrl) {
        setServerUrlInput((prev) => (prev.trim() ? prev : policy.defaultTestServerUrl!));
      }
    });
    return () => {
      active = false;
    };
  }, []);

  const blockedByStaleTokens =
    Boolean(hasStaleSession) ||
    loadStoredTokens() !== null ||
    Boolean(error && /sign out before changing/i.test(error));
  const showStaleSessionBanner = !error && !securityNotice && Boolean(hasStaleSession);
  const clearSessionAlreadyShownAbove =
    (Boolean(error || securityNotice) && Boolean(blockedByStaleTokens && clearLocalSession)) ||
    (showStaleSessionBanner && Boolean(clearLocalSession));

  async function handleClearSavedSession() {
    if (!clearLocalSession) return;
    setError(null);
    setServerSavedNotice(null);
    setClearingSession(true);
    try {
      await clearLocalSession();
      setServerSavedNotice('Saved session cleared. You can now change server or sign in.');
    } catch (err) {
      setError(formatAuthError(err, 'Could not clear saved session.'));
    } finally {
      setClearingSession(false);
    }
  }

  async function applyServerUrlChange(nextUrl: string | null) {
    setError(null);
    setServerSavedNotice(null);
    setSavingServer(true);
    try {
      const result = await switchConfiguredServerUrl(nextUrl);
      setServerUrlInput(result.serverUrl ?? '');
      setServerSavedNotice(
        result.serverUrl
          ? `Server saved: ${result.serverUrl}`
          : 'Reset to default server address.',
      );
      if (result.needsReload && typeof window !== 'undefined') {
        try {
          window.location.reload();
        } catch {
          // Ignore reload error in test environments
        }
      }
    } catch (err) {
      setError(formatAuthError(err, 'Invalid server URL'));
    } finally {
      setSavingServer(false);
    }
  }

  function handleSaveServerUrl() {
    void applyServerUrlChange(serverUrlInput);
  }

  async function handleRetryVault() {
    if (!retrySessionRestore) return;
    setError(null);
    setRetryingVault(true);
    try {
      await retrySessionRestore();
    } finally {
      setRetryingVault(false);
    }
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);

    try {
      if (mode === 'login') {
        await login({ identifier, password });
      } else {
        if (!acceptTerms) {
          setError('You must accept the Terms of Service, Community Guidelines, and Privacy Policy.');
          setSubmitting(false);
          return;
        }
        await register({ username, email, displayName, password, acceptTerms: true });
      }
    } catch (err) {
      if (err instanceof ApiError) {
        const detail = err.issues?.[0]?.message;
        setError(detail ? `${err.message}: ${detail}` : err.message);
      } else if (err instanceof TypeError) {
        const target = getApiBaseUrl() || window.location.origin;
        setError(
          `Unable to reach the Pane server at ${target}. Make sure the Pane server is running.`,
        );
      } else if (err instanceof Error && err.name === 'AbortError') {
        const target = getApiBaseUrl() || window.location.origin;
        setError(
          `Connection to ${target} timed out. Check your network and try again.`,
        );
      } else if (err instanceof Error) {
        setError(err.message);
      } else {
        setError('Unable to connect to Pane server');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="auth-page">
      <section className="pane-card auth-card" aria-label="Authentication">
        <div className="auth-brand">
          <div className="brand-mark" aria-hidden="true">
            <Layers size={24} strokeWidth={1.9} />
          </div>
          <h1>Pane</h1>
          <p>Shared wallpaper canvas with friends.</p>
        </div>

        <div className="auth-segmented" role="tablist" aria-label="Auth mode">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'login'}
            onClick={() => {
              setMode('login');
              setError(null);
            }}
          >
            Sign In
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'register'}
            onClick={() => {
              setMode('register');
              setError(null);
            }}
          >
            Create Account
          </button>
        </div>

        <form className="auth-form" onSubmit={handleSubmit}>
          {(error || securityNotice) && (
            <div className="pane-alert pane-alert--error" role="alert">
              <div>{error ?? securityNotice}</div>
              {vaultUnavailable && retrySessionRestore && (
                <button
                  type="button"
                  className="pane-button pane-button--secondary"
                  style={{ marginTop: 8, width: '100%' }}
                  disabled={retryingVault}
                  onClick={() => void handleRetryVault()}
                >
                  {retryingVault ? 'Retrying secure storage…' : 'Retry Secure Storage'}
                </button>
              )}
              {blockedByStaleTokens && clearLocalSession && (
                <button
                  type="button"
                  className="pane-button pane-button--secondary"
                  style={{ marginTop: 8, width: '100%' }}
                  disabled={clearingSession}
                  onClick={() => void handleClearSavedSession()}
                >
                  {clearingSession ? 'Clearing session…' : 'Sign Out / Clear Saved Session'}
                </button>
              )}
            </div>
          )}

          {showStaleSessionBanner && (
            <div className="pane-alert pane-alert--info" role="status">
              <div>
                Your saved Pane session is intact, but the server could not be reached. Retry once
                you are back online, or clear the saved session to switch accounts or servers.
              </div>
              {retrySessionRestore && (
                <button
                  type="button"
                  className="pane-button pane-button--secondary"
                  style={{ marginTop: 8, width: '100%' }}
                  disabled={retryingVault}
                  onClick={() => void handleRetryVault()}
                >
                  {retryingVault ? 'Reconnecting…' : 'Retry Connection'}
                </button>
              )}
              {clearLocalSession && (
                <button
                  type="button"
                  className="pane-button pane-button--secondary"
                  style={{ marginTop: 8, width: '100%' }}
                  disabled={clearingSession}
                  onClick={() => void handleClearSavedSession()}
                >
                  {clearingSession ? 'Clearing session…' : 'Sign Out / Clear Saved Session'}
                </button>
              )}
            </div>
          )}

          {mode === 'login' ? (
            <div className="pane-field">
              <label htmlFor="auth-identifier">Username or Email</label>
              <input
                id="auth-identifier"
                className="pane-input"
                type="text"
                autoComplete="username"
                placeholder="you@example.com or @username"
                value={identifier}
                onChange={(e) => setIdentifier(e.target.value)}
                required
              />
            </div>
          ) : (
            <>
              <div className="pane-field">
                <label htmlFor="auth-display-name">Display Name</label>
                <input
                  id="auth-display-name"
                  className="pane-input"
                  type="text"
                  autoComplete="name"
                  placeholder="How friends see you"
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  required
                />
              </div>

              <div className="pane-field">
                <label htmlFor="auth-username">Username</label>
                <input
                  id="auth-username"
                  className="pane-input"
                  type="text"
                  autoComplete="username"
                  placeholder="letters, numbers, _ or ."
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  required
                />
              </div>

              <div className="pane-field">
                <label htmlFor="auth-email">Email</label>
                <input
                  id="auth-email"
                  className="pane-input"
                  type="email"
                  autoComplete="email"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                />
              </div>
            </>
          )}

          <div className="pane-field">
            <label htmlFor="auth-password">Password</label>
            <input
              id="auth-password"
              className="pane-input"
              type="password"
              autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
              placeholder={mode === 'register' ? 'At least 8 characters' : 'Enter password'}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              minLength={mode === 'register' ? 8 : 1}
              required
            />
          </div>

          {mode === 'register' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <label
                htmlFor="auth-accept-terms"
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 8,
                  fontSize: 12,
                  lineHeight: 1.45,
                  color: 'var(--text-secondary)',
                  cursor: 'pointer',
                }}
              >
                <input
                  id="auth-accept-terms"
                  type="checkbox"
                  checked={acceptTerms}
                  onChange={(e) => setAcceptTerms(e.target.checked)}
                  required
                  style={{ marginTop: 2 }}
                />
                <span>
                  I accept the Pane Terms of Service, Community Guidelines (no harassment, illegal,
                  or abusive content), and Privacy Policy.{' '}
                  <button
                    type="button"
                    className="pane-button pane-button--ghost"
                    style={{
                      display: 'inline',
                      padding: 0,
                      height: 'auto',
                      fontSize: 12,
                      textDecoration: 'underline',
                    }}
                    onClick={() => setShowLegalSummary((prev) => !prev)}
                  >
                    {showLegalSummary ? 'Hide details' : 'View details'}
                  </button>
                </span>
              </label>

              {showLegalSummary && (
                <div
                  className="pane-alert pane-alert--info"
                  style={{ fontSize: 12, lineHeight: 1.5, textAlign: 'left' }}
                >
                  <strong>Privacy &amp; Safety Summary:</strong> Pane stores your account, shared
                  Panes, Sticky Notes, and sanitized images (EXIF/GPS stripped) on the Pane server.
                  FCM wakeups carry only device/object IDs — never message text or names. You can
                  block or report abusive users/content in-app and permanently delete your account
                  at any time under Profile → Delete Account.
                  {getApiBaseUrl() && (
                    <div style={{ marginTop: 6, display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                      <a
                        href={`${getApiBaseUrl()}/privacy`}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Privacy Policy
                      </a>
                      <a
                        href={`${getApiBaseUrl()}/terms`}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        Terms of Service
                      </a>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <button
            className="pane-button pane-button--primary"
            type="submit"
            disabled={submitting || (mode === 'register' && !acceptTerms)}
            style={{ marginTop: 6, width: '100%' }}
          >
            {submitting
              ? mode === 'login'
                ? 'Signing in…'
                : 'Creating account…'
              : mode === 'login'
                ? 'Continue'
                : 'Create Pane Account'}
          </button>
        </form>

        <div
          style={{
            marginTop: 16,
            paddingTop: 12,
            borderTop: '1px solid var(--border-subtle)',
            textAlign: 'center',
          }}
        >
          <button
            type="button"
            className="pane-button pane-button--ghost"
            style={{ fontSize: 12, padding: '4px 8px' }}
            onClick={() => {
              setShowServerConfig((prev) => !prev);
              setServerSavedNotice(null);
            }}
          >
            {getConfiguredServerUrl()
              ? `Server: ${getConfiguredServerUrl()}`
              : getApiBaseUrl()
                ? `Server: ${getApiBaseUrl()}`
                : serverPolicy.allowHttpCleartext
                  ? 'Server Address (Test Mode)'
                  : 'Server Address (HTTPS required)'}
          </button>

          {showServerConfig && (
            <div style={{ marginTop: 10, textAlign: 'left' }}>
              <div className="pane-field">
                <label htmlFor="auth-server-url">
                  {serverPolicy.allowHttpCleartext
                    ? 'Pane Server URL (local test HTTP or HTTPS)'
                    : isTauriRuntime() && !getApiBaseUrl()
                      ? 'Pane Server URL (enter HTTPS server URL)'
                      : 'Pane Server URL (optional)'}
                </label>
                <input
                  id="auth-server-url"
                  className="pane-input"
                  type="url"
                  inputMode="url"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  placeholder={
                    serverPolicy.allowHttpCleartext
                      ? serverPolicy.defaultTestServerUrl ??
                        (isAndroidNative
                          ? 'http://192.168.x.x:4100'
                          : 'http://localhost:4100')
                      : 'https://pane.example.com'
                  }
                  value={serverUrlInput}
                  onChange={(e) => setServerUrlInput(e.target.value)}
                />
              </div>
              <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
                <button
                  type="button"
                  className="pane-button pane-button--secondary"
                  style={{ flex: 1 }}
                  disabled={savingServer}
                  onClick={handleSaveServerUrl}
                >
                  {savingServer ? 'Saving…' : 'Save Server'}
                </button>
                <button
                  type="button"
                  className="pane-button pane-button--ghost"
                  disabled={savingServer}
                  onClick={() => {
                    void applyServerUrlChange(null);
                  }}
                >
                  Reset
                </button>
              </div>
              {blockedByStaleTokens && clearLocalSession && !clearSessionAlreadyShownAbove && (
                <button
                  type="button"
                  className="pane-button pane-button--ghost"
                  style={{ width: '100%', marginTop: 6, height: 34, fontSize: 12 }}
                  disabled={clearingSession}
                  onClick={() => void handleClearSavedSession()}
                >
                  {clearingSession ? 'Clearing session…' : 'Sign Out / Clear Saved Session'}
                </button>
              )}
              {serverSavedNotice && (
                <div
                  className="pane-alert pane-alert--success"
                  role="status"
                  style={{
                    marginTop: 8,
                    fontSize: 12,
                    padding: '8px 10px',
                  }}
                >
                  {serverSavedNotice}
                </div>
              )}
            </div>
          )}
        </div>
      </section>
    </main>
  );
}
