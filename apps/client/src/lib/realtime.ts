import type {
  CanvasOpInput,
  StrokeObject,
  WsClientMessage,
  WsServerMessage,
} from '@dela/shared';
import { api, ApiError, getApiBaseUrl, loadStoredTokens } from './api.js';
import { getExistingLocalDeviceId } from './device.js';

export type RealtimeStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'offline';

type MessageListener = (msg: WsServerMessage) => void;
type StatusListener = (status: RealtimeStatus) => void;

export function buildWsUrl(ticket: string, deviceId?: string | null): string {
  const params = new URLSearchParams({ ticket });
  if (deviceId) {
    params.set('deviceId', deviceId);
  }
  const apiBase = getApiBaseUrl();
  if (apiBase) {
    const wsBase = apiBase.replace(/^http/i, 'ws');
    return `${wsBase}/ws?${params.toString()}`;
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws?${params.toString()}`;
}

export class DelaRealtimeClient {
  private ws: WebSocket | null = null;
  private status: RealtimeStatus = 'disconnected';
  private shouldConnect = false;
  private connectGeneration = 0;
  private reconnectAttempt = 0;
  private openedSinceConnect = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pongWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private boundDeviceId: string | null = null;
  private readonly messageListeners = new Set<MessageListener>();
  private readonly statusListeners = new Set<StatusListener>();
  private browserListenersBound = false;

  public getStatus(): RealtimeStatus {
    return this.status;
  }

  public getBoundDeviceId(): string | null {
    return this.boundDeviceId;
  }

  private clearHeartbeatTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.pongWatchdogTimer) {
      clearTimeout(this.pongWatchdogTimer);
      this.pongWatchdogTimer = null;
    }
  }

  private sendHeartbeatProbe(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.pongWatchdogTimer) return;
    try {
      this.ws.send(JSON.stringify({ type: 'ping' }));
      const targetWs = this.ws;
      this.pongWatchdogTimer = setTimeout(() => {
        this.pongWatchdogTimer = null;
        if (this.ws === targetWs && this.shouldConnect) {
          try {
            targetWs.close();
          } catch {
            // ignore
          }
          if (this.ws === targetWs) {
            this.ws = null;
            this.boundDeviceId = null;
            this.scheduleReconnect();
          }
        }
      }, 10_000);
    } catch {
      // ignore; close handler reconnects
    }
  }

  private startHeartbeat(): void {
    this.clearHeartbeatTimers();
    this.heartbeatTimer = setInterval(() => {
      this.sendHeartbeatProbe();
    }, 20_000);
  }

  public ensureConnected(): void {
    if (!this.shouldConnect) {
      this.connect();
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.setStatus('offline');
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.sendHeartbeatProbe();
      return;
    }
    if (!this.ws || this.ws.readyState !== WebSocket.CONNECTING) {
      this.reconnectAttempt = 0;
      this.openSocket();
    }
  }

  private setStatus(next: RealtimeStatus): void {
    if (this.status === next) return;
    this.status = next;
    for (const listener of this.statusListeners) {
      listener(next);
    }
  }

  public onMessage(listener: MessageListener): () => void {
    this.messageListeners.add(listener);
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  public onStatusChange(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    listener(this.status);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  private bindBrowserNetworkListeners(): void {
    if (this.browserListenersBound || typeof window === 'undefined') return;
    this.browserListenersBound = true;

    window.addEventListener('offline', () => {
      if (!this.shouldConnect) return;
      this.setStatus('offline');
      if (this.ws) {
        try {
          this.ws.close();
        } catch {
          // ignore
        }
      }
    });

    window.addEventListener('online', () => {
      if (!this.shouldConnect) return;
      this.reconnectAttempt = 0;
      // Do NOT unconditionally call refreshSession() on every online event — doing so races
      // with native background workers/agents. openSocket() obtains a WS ticket via authedFetch(),
      // which transparently refreshes through the serialized native lock only if needed.
      this.openSocket();
    });

    window.addEventListener('focus', () => {
      if (!this.shouldConnect) return;
      this.ensureConnected();
    });

    window.addEventListener('pageshow', () => {
      if (!this.shouldConnect) return;
      this.ensureConnected();
    });

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (!this.shouldConnect || document.visibilityState !== 'visible') return;
        this.ensureConnected();
      });
    }
  }

  public connect(): void {
    if (typeof WebSocket === 'undefined') return;
    this.shouldConnect = true;
    this.bindBrowserNetworkListeners();

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.setStatus('offline');
      return;
    }

    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN ||
        this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    this.openSocket();
  }

  public disconnect(): void {
    this.shouldConnect = false;
    this.connectGeneration += 1;
    this.boundDeviceId = null;
    this.clearHeartbeatTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.setStatus('disconnected');
  }

  private openSocket(): void {
    void this.openSocketAsync();
  }

  private async openSocketAsync(): Promise<void> {
    if (!this.shouldConnect) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    const tokens = loadStoredTokens();
    if (!tokens?.accessToken) {
      this.setStatus('disconnected');
      return;
    }

    const generation = ++this.connectGeneration;
    this.setStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    const localDeviceId = getExistingLocalDeviceId();
    let ticket: string;
    try {
      const ticketRes = await api.requestWsTicket(localDeviceId);
      ticket = ticketRes.ticket;
    } catch (err) {
      if (!this.shouldConnect || generation !== this.connectGeneration) return;
      if (err instanceof ApiError && err.status === 401 && !loadStoredTokens()) {
        this.setStatus('disconnected');
        return;
      }
      this.scheduleReconnect();
      return;
    }

    if (!this.shouldConnect || generation !== this.connectGeneration) {
      return;
    }

    try {
      const prevWs = this.ws;
      if (prevWs) {
        this.ws = null;
        try {
          prevWs.close(1000, 'Reconnecting');
        } catch {
          // ignore
        }
      }
      const ws = new WebSocket(buildWsUrl(ticket, localDeviceId));
      this.ws = ws;
      this.openedSinceConnect = false;

      ws.onopen = () => {
        if (this.ws !== ws) return;
        this.openedSinceConnect = true;
        this.reconnectAttempt = 0;
        this.startHeartbeat();
        this.setStatus('connected');
      };

      ws.onmessage = (event) => {
        if (this.ws !== ws) return;
        if (this.pongWatchdogTimer) {
          clearTimeout(this.pongWatchdogTimer);
          this.pongWatchdogTimer = null;
        }
        try {
          const parsed = JSON.parse(String(event.data)) as WsServerMessage;
          if (parsed.type === 'connected') {
            this.boundDeviceId = parsed.deviceId ?? null;
          } else if (parsed.type === 'device_bound') {
            this.boundDeviceId = parsed.deviceId;
          }
          for (const listener of this.messageListeners) {
            listener(parsed);
          }
        } catch {
          // Ignore unparseable frames
        }
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.boundDeviceId = null;
        this.clearHeartbeatTimers();
        if (!this.shouldConnect) {
          this.setStatus('disconnected');
          return;
        }
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          this.setStatus('offline');
          return;
        }
        this.scheduleReconnect();
      };

      ws.onerror = () => {
        if (this.ws !== ws) return;
        // Close event handles reconnection cleanly
      };
    } catch {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (!this.shouldConnect) return;
    this.setStatus('reconnecting');
    const delayMs = Math.min(15_000, 1000 * 2 ** Math.min(this.reconnectAttempt, 4));
    this.reconnectAttempt += 1;

    this.reconnectTimer = setTimeout(() => {
      if (!this.shouldConnect) return;
      // Do NOT blindly rotate refresh tokens on reconnect — openSocketAsync() calls
      // api.requestWsTicket(), which automatically refreshes via the serialized native lock
      // ONLY if the server genuinely returns 401.
      this.openSocket();
    }, delayMs);
  }

  public send(msg: WsClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  public joinDela(delaId: string, lastSeq = 0): boolean {
    return this.send({ type: 'join_dela', delaId, lastSeq });
  }

  public leaveDela(delaId: string): boolean {
    return this.send({ type: 'leave_dela', delaId });
  }

  public syncDela(delaId: string, lastSeq: number): boolean {
    return this.send({ type: 'sync_request', delaId, lastSeq });
  }

  public submitOps(delaId: string, ops: CanvasOpInput[]): boolean {
    return this.send({ type: 'submit_ops', delaId, ops });
  }

  public sendCursor(
    delaId: string,
    x: number,
    y: number,
    activeTool?: string,
  ): boolean {
    return this.send({ type: 'cursor_move', delaId, x, y, activeTool });
  }

  public sendLiveStroke(delaId: string, stroke: StrokeObject | null): boolean {
    return this.send({ type: 'live_stroke', delaId, stroke });
  }

  public bindDevice(deviceId: string): boolean {
    return this.send({ type: 'register_device', deviceId });
  }

  public sendSurfaceReceived(params: {
    deviceId: string;
    delaId: string;
    seq: number;
    syncUpdatedAt?: string;
    tempWallpaperId?: string;
  }): boolean {
    return this.send({
      type: 'surface_received',
      deviceId: params.deviceId,
      delaId: params.delaId,
      seq: params.seq,
      ...(params.syncUpdatedAt ? { syncUpdatedAt: params.syncUpdatedAt } : {}),
      ...(params.tempWallpaperId ? { tempWallpaperId: params.tempWallpaperId } : {}),
    });
  }
}

export const realtimeClient = new DelaRealtimeClient();
