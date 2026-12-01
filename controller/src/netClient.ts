import type { ClientToServerMessage, ServerToClientMessage } from '@apexline/shared';

type MsgCb = (msg: ServerToClientMessage) => void;
type StatusCb = (status: 'connecting' | 'connected' | 'reconnecting') => void;

function getServerBaseUrl(): string {
  const param = new URLSearchParams(window.location.search).get('server')?.trim();
  return (param || import.meta.env.VITE_SERVER_URL || '').trim().replace(/\/+$/, '');
}

function getControllerWsUrl(): string {
  const base = getServerBaseUrl();
  if (base) {
    const parsed = new URL(base);
    const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${wsProto}//${parsed.host}/ws`;
  }
  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProto}//${window.location.host}/ws`;
}

export class ControllerNetClient {
  private ws: WebSocket | null = null;
  private msgListeners = new Set<MsgCb>();
  private statusListeners = new Set<StatusCb>();
  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private attempts = 0;
  public pingMs = 0;
  public status: 'connecting' | 'connected' | 'reconnecting' = 'connecting';

  private roomCode: string | null = sessionStorage.getItem('apex_ctrl_room');
  private clientToken: string | null = sessionStorage.getItem('apex_ctrl_token');
  private pendingPair: { roomCode: string; slot?: number } | null = null;

  constructor(urlRoom?: string | null) {
    if (urlRoom && this.roomCode && this.roomCode !== urlRoom) {
      this.clearSession();
    }
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
          this.connect();
        }
      }
    });
  }

  connect(): void {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const base = getServerBaseUrl();
    if (base) {
      fetch(`${base}/api/health`).catch(() => {});
    }

    const url = getControllerWsUrl();
    this.setStatus(this.attempts > 0 ? 'reconnecting' : 'connecting');

    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.attempts = 0;
      this.setStatus('connected');

      if (this.pendingPair) {
        const p = this.pendingPair;
        this.pendingPair = null;
        this.send({ type: 'pair_controller', roomCode: p.roomCode, slot: p.slot });
      } else if (this.roomCode && this.clientToken) {
        this.send({
          type: 'reconnect',
          roomCode: this.roomCode,
          clientToken: this.clientToken,
          role: 'controller'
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
        if (msg.type === 'room_joined' && msg.role === 'controller') {
          this.roomCode = msg.roomCode;
          this.clientToken = msg.clientToken;
          sessionStorage.setItem('apex_ctrl_room', msg.roomCode);
          sessionStorage.setItem('apex_ctrl_token', msg.clientToken);
        }
        if (msg.type === 'error' && msg.code === 'RECONNECT_FAILED') {
          this.clearSession();
        }
        this.msgListeners.forEach((cb) => cb(msg));
      } catch {
        // ignore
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
    this.roomCode = null;
    this.clientToken = null;
    sessionStorage.removeItem('apex_ctrl_room');
    sessionStorage.removeItem('apex_ctrl_token');
  }

  pair(roomCode: string, slot?: number): void {
    this.clearSession();
    const cleanCode = roomCode.trim().toUpperCase();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.pendingPair = null;
      this.send({
        type: 'pair_controller',
        roomCode: cleanCode,
        slot
      });
    } else {
      this.pendingPair = { roomCode: cleanCode, slot };
    }
  }

  send(msg: ClientToServerMessage): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  onMessage(cb: MsgCb): () => void {
    this.msgListeners.add(cb);
    return () => this.msgListeners.delete(cb);
  }

  onStatus(cb: StatusCb): () => void {
    this.statusListeners.add(cb);
    cb(this.status);
    return () => this.statusListeners.delete(cb);
  }

  private setStatus(s: 'connecting' | 'connected' | 'reconnecting'): void {
    this.status = s;
    this.statusListeners.forEach((cb) => cb(s));
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const delay = Math.min(4000, 350 * Math.pow(1.45, this.attempts));
    this.attempts += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }
}
