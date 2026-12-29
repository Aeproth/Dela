import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  api,
  getApiBaseUrl,
  getConfiguredServerUrl,
  normalizeServerUrl,
  persistAuthTokens,
  setConfiguredServerUrl,
} from '../lib/api.js';
import { buildWsUrl, DelaRealtimeClient } from '../lib/realtime.js';

describe('Client API & WebSocket URL resolution for LAN and Desktop', () => {
  afterEach(() => {
    setConfiguredServerUrl(null);
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it('uses same-origin relative API and window.location.host WS with one-time ticket (never JWT token) in browser mode by default', () => {
    expect(getConfiguredServerUrl()).toBeNull();
    expect(getApiBaseUrl()).toBe('');
    const wsUrl = buildWsUrl('ticket-abc123');
    expect(wsUrl).toBe(`ws://${window.location.host}/ws?ticket=ticket-abc123`);
    expect(wsUrl).not.toContain('token=');
  });

  it('defaults to isolated http://127.0.0.1:4100 in Tauri desktop dev mode (never production 4000)', () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    expect(getApiBaseUrl()).toBe('http://127.0.0.1:4100');
    expect(buildWsUrl('ticket-desktop')).toBe(
      'ws://127.0.0.1:4100/ws?ticket=ticket-desktop',
    );
  });

  it('supports overriding server URL to a LAN IPv4 address for both HTTP and WebSockets', () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const saved = setConfiguredServerUrl('  http://192.168.3.2:4000/  ');
    expect(saved).toBe('http://192.168.3.2:4000');
    expect(getApiBaseUrl()).toBe('http://192.168.3.2:4000');
    expect(buildWsUrl('lan-ticket')).toBe(
      'ws://192.168.3.2:4000/ws?ticket=lan-ticket',
    );

    expect(setConfiguredServerUrl('https://192.168.3.2:4443')).toBe(
      'https://192.168.3.2:4443',
    );
    expect(buildWsUrl('sec-ticket')).toBe(
      'wss://192.168.3.2:4443/ws?ticket=sec-ticket',
    );
    expect(buildWsUrl('sec-ticket', 'dev-pixel-8')).toBe(
      'wss://192.168.3.2:4443/ws?ticket=sec-ticket&deviceId=dev-pixel-8',
    );
  });

  it('sanitizes invisible copy-paste characters and trailing keyboard dots on LAN and localhost URLs', () => {
    expect(normalizeServerUrl('\uFEFFhttp://192.168.3.2\u200B:4100/')).toBe(
      'http://192.168.3.2:4100',
    );
    expect(normalizeServerUrl('http://192.168.3.2.:4100')).toBe('http://192.168.3.2:4100');
    expect(normalizeServerUrl('http://localhost.:4100')).toBe('http://localhost:4100');
    expect(normalizeServerUrl('http://127.0.0.1.:4100')).toBe('http://127.0.0.1:4100');
  });

  it('rejects non-HTTP(S) server URLs cleanly', () => {
    expect(() => normalizeServerUrl('javascript:alert(1)')).toThrow();
    expect(() => normalizeServerUrl('ftp://192.168.3.2:4000')).toThrow();
    expect(() => normalizeServerUrl('192.168.3.2:4000')).toThrow();
  });

  it('requests a one-time WS ticket before opening WebSocket and never puts JWT in WS URL (F-11)', async () => {
    const fakeJwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.secret-signature';
    await persistAuthTokens({
      accessToken: fakeJwt,
      refreshToken: 'refresh-token-placeholder-123456',
      expiresInSeconds: 900,
    });

    const ticketSpy = vi
      .spyOn(api, 'requestWsTicket')
      .mockResolvedValue({ ticket: 'opaque-single-use-ticket-xyz', expiresInSeconds: 30 });

    const openedUrls: string[] = [];
    const OriginalWebSocket = globalThis.WebSocket;
    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = MockWebSocket.CONNECTING;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) {
        openedUrls.push(url);
      }
      close() {
        this.readyState = MockWebSocket.CLOSED;
      }
      send() {}
    }
    (globalThis as unknown as Record<string, unknown>).WebSocket = MockWebSocket;

    const client = new DelaRealtimeClient();
    try {
      client.connect();
      await vi.waitFor(() => {
        expect(openedUrls).toHaveLength(1);
      });
      expect(ticketSpy).toHaveBeenCalledTimes(1);
      expect(openedUrls[0]).toContain('/ws?ticket=opaque-single-use-ticket-xyz');
      expect(openedUrls[0]).not.toContain('token=');
      expect(openedUrls[0]).not.toContain(fakeJwt);
    } finally {
      client.disconnect();
      ticketSpy.mockRestore();
      (globalThis as unknown as Record<string, unknown>).WebSocket = OriginalWebSocket;
      await persistAuthTokens(null);
    }
  });
});
