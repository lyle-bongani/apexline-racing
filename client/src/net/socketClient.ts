import type { ClientToServerMessage, ServerToClientMessage } from '@apexline/shared';

type MessageListener = (msg: ServerToClientMessage) => void;
type StatusListener = (status: 'connecting' | 'connected' | 'reconnecting') => void;

export function getApiBaseUrl(): string {
  const param = new URLSearchParams(window.location.search).get('server')?.trim();
  const configured = (param || import.meta.env.VITE_SERVER_URL || '').trim().replace(/\/+$/, '');
  return configured;
}

export function getWebSocketUrl(): string {
  const base = getApiBaseUrl();
  if (base) {
    const parsed = new URL(base);
    const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${wsProto}//${parsed.host}/ws`;
  }
  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProto}//${window.location.host}/ws`;
}

export class SocketClient {
  private ws: WebSocket | null = null;
  private listeners = new Set<MessageListener>();
  private statusListeners = new Set<StatusListener>();
  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private reconnectAttempts = 0;
  private status: 'connecting' | 'connected' | 'reconnecting' = 'connecting';
  public pingMs = 0;

  private sessionRoomCode: string | null = sessionStorage.getItem('apexline_room');
  private sessionToken: string | null = sessionStorage.getItem('apexline_token');

  connect(): void {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const url = getWebSocketUrl();

    this.setStatus(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting');
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.reconnectAttempts = 0;
      this.setStatus('connected');

      if (this.sessionRoomCode && this.sessionToken) {
        this.send({
          type: 'reconnect',
          roomCode: this.sessionRoomCode,
          clientToken: this.sessionToken,
          role: 'desktop'
        });
      }

      if (this.pingTimer) window.clearInterval(this.pingTimer);
      this.pingTimer = window.setInterval(() => {
        this.send({ type: 'ping', t: Date.now() });
      }, 2000);
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data as string) as ServerToClientMessage;
        if (msg.type === 'pong') {
          this.pingMs = Math.max(1, Math.round((Date.now() - msg.t) * 0.5));
          return;
        }
        if (msg.type === 'room_joined') {
          this.sessionRoomCode = msg.roomCode;
          this.sessionToken = msg.clientToken;
          sessionStorage.setItem('apexline_room', msg.roomCode);
          sessionStorage.setItem('apexline_token', msg.clientToken);
        }
        if (msg.type === 'error' && msg.code === 'RECONNECT_FAILED') {
          this.clearSession();
        }
        this.listeners.forEach((fn) => fn(msg));
      } catch {
        // ignore malformed frames
      }
    };

    ws.onclose = () => {
      if (this.pingTimer) {
        window.clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      this.setStatus('reconnecting');
      this.scheduleReconnect();
    };
  }

  clearSession(): void {
    this.sessionRoomCode = null;
    this.sessionToken = null;
    sessionStorage.removeItem('apexline_room');
    sessionStorage.removeItem('apexline_token');
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const delay = Math.min(5000, 400 * Math.pow(1.5, this.reconnectAttempts));
    this.reconnectAttempts += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  send(msg: ClientToServerMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  onMessage(fn: MessageListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onStatus(fn: StatusListener): () => void {
    this.statusListeners.add(fn);
    fn(this.status);
    return () => this.statusListeners.delete(fn);
  }

  private setStatus(s: 'connecting' | 'connected' | 'reconnecting'): void {
    this.status = s;
    this.statusListeners.forEach((fn) => fn(s));
  }
}
