import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import type { ClientToServerMessage, ControlInput, ServerToClientMessage } from '@apexline/shared';
import { RaceEngine } from './raceEngine.js';
import { RoomManager } from './roomManager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const CLIENT_DIST = path.join(ROOT_DIR, 'client', 'dist');
const CONTROLLER_DIST = path.join(ROOT_DIR, 'controller', 'dist');

const PORT = Number(process.env.PORT ?? 3000);
const CUSTOM_ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function isOriginAllowed(origin: string | undefined): boolean {
  if (!origin) return true;
  if (CUSTOM_ALLOWED_ORIGINS.includes(origin)) return true;
  try {
    const parsed = new URL(origin);
    const host = parsed.hostname;
    if (host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0') return true;
    if (host.endsWith('.trycloudflare.com')) return true;
    if (host.endsWith('.vercel.app')) return true;
    if (host.endsWith('.onrender.com')) return true;
    if (
      host.startsWith('192.168.') ||
      host.startsWith('10.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

function getLanIpAddress(): string | null {
  // Skip virtual adapters (Hyper-V, WSL, Docker, VPNs, VMs) and link-local addresses so the
  // QR code points phones at the real Wi-Fi/Ethernet IP instead of an unreachable one.
  const VIRTUAL = /vethernet|wsl|hyper-v|virtualbox|vmware|vbox|docker|bluetooth|loopback|tailscale|zerotier|hamachi|vpn|tap|tun/i;
  const nets = os.networkInterfaces();
  let best: { address: string; score: number } | null = null;
  for (const name of Object.keys(nets)) {
    const list = nets[name];
    if (!list) continue;
    for (const iface of list) {
      if (iface.family !== 'IPv4' || iface.internal) continue;
      if (iface.address.startsWith('169.254.')) continue;
      let score = 1;
      if (!VIRTUAL.test(name)) score += 4;
      if (/wi-?fi|wlan|wireless|^en|^eth|ethernet/i.test(name)) score += 2;
      if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(iface.address)) score += 1;
      if (!best || score > best.score) best = { address: iface.address, score };
    }
  }
  return best?.address ?? null;
}

function sanitizeInput(raw: unknown, fallbackPowerUp: boolean): ControlInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const i = raw as Partial<ControlInput>;
  const num = (v: unknown, lo: number, hi: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : 0;
  return {
    seq: typeof i.seq === 'number' && Number.isFinite(i.seq) ? i.seq : 0,
    steer: num(i.steer, -1, 1),
    throttle: num(i.throttle, 0, 1),
    brake: num(i.brake, 0, 1),
    boost: Boolean(i.boost),
    usePowerUp: Boolean(i.usePowerUp) || fallbackPowerUp,
    autoGas: i.autoGas ?? true,
    timestamp: typeof i.timestamp === 'number' ? i.timestamp : Date.now()
  };
}

const MAX_INPUT_QUEUE = 6;

const app = express();
app.set('trust proxy', true);
app.use(
  cors({
    origin: (origin, callback) => {
      if (isOriginAllowed(origin)) callback(null, true);
      else callback(new Error(`Origin ${origin} not allowed by CORS`));
    },
    credentials: true
  })
);
app.use(express.json());

const roomManager = new RoomManager();
const raceEngine = new RaceEngine(roomManager);

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    uptimeSec: Math.round(process.uptime()),
    rooms: roomManager.getRoomCount()
  });
});

app.get('/api/network-info', (req, res) => {
  const protoHeader = (req.headers['x-forwarded-proto'] as string | undefined)?.split(',')[0]?.trim();
  const proto = protoHeader || req.protocol || 'http';
  const hostHeader = (req.headers['x-forwarded-host'] as string | undefined) || req.get('host') || `localhost:${PORT}`;
  const lanIp = getLanIpAddress();
  const isTunnel =
    hostHeader.includes('trycloudflare.com') ||
    hostHeader.endsWith('.onrender.com') ||
    hostHeader.endsWith('.vercel.app') ||
    proto === 'https';

  res.json({
    port: PORT,
    lanIp,
    publicOrigin: `${proto}://${hostHeader}`,
    lanOrigin: lanIp ? `http://${lanIp}:${PORT}` : null,
    isTunnel
  });
});

app.get('/api/rooms/:code', (req, res) => {
  const room = roomManager.getRoom(req.params.code);
  if (!room) {
    res.status(404).json({ exists: false, message: 'Room not found' });
    return;
  }
  res.json({
    exists: true,
    lobby: roomManager.toLobbyState(room)
  });
});

// Ensure /controller (without trailing slash) redirects cleanly to /controller/ preserving query params
app.use((req, res, next) => {
  if (req.path === '/controller') {
    const qIdx = req.originalUrl.indexOf('?');
    const query = qIdx !== -1 ? req.originalUrl.slice(qIdx) : '';
    res.redirect(302, `/controller/${query}`);
    return;
  }
  next();
});

if (fs.existsSync(CONTROLLER_DIST)) {
  app.use('/controller', express.static(CONTROLLER_DIST));
  app.get('/controller/{*splat}', (_req, res) => {
    res.sendFile(path.join(CONTROLLER_DIST, 'index.html'));
  });
}

if (fs.existsSync(CLIENT_DIST)) {
  app.use(express.static(CLIENT_DIST));
  app.get('/{*splat}', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws') || req.path.startsWith('/controller')) {
      next();
      return;
    }
    res.sendFile(path.join(CLIENT_DIST, 'index.html'));
  });
}

const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  path: '/ws',
  verifyClient: (info, done) => {
    const origin = info.origin;
    if (isOriginAllowed(origin)) done(true);
    else done(false, 403, 'Origin not allowed');
  }
});

interface AliveWebSocket extends WebSocket {
  isAlive?: boolean;
}

function sendError(ws: WebSocket, code: string, message: string): void {
  const msg: ServerToClientMessage = { type: 'error', code, message };
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

wss.on('connection', (ws: AliveWebSocket) => {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    let parsed: ClientToServerMessage;
    try {
      parsed = JSON.parse(raw.toString()) as ClientToServerMessage;
    } catch {
      sendError(ws, 'BAD_JSON', 'Invalid JSON payload');
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;

    try {
      handleMessage(ws, parsed);
    } catch (err) {
      // Never let one bad message crash the server for every room
      console.error('[APEXLINE] message handler error:', err);
    }
  });

  ws.on('close', () => {
    const room = roomManager.handleDisconnect(ws);
    if (room) {
      raceEngine.broadcastLobby(room);
    }
  });
});

function handleMessage(ws: AliveWebSocket, parsed: ClientToServerMessage): void {
    switch (parsed.type) {
      case 'ping': {
        raceEngine.sendToSocket(ws, {
          type: 'pong',
          t: parsed.t,
          serverTime: Date.now()
        });
        const meta = roomManager.getMeta(ws);
        if (meta) {
          const room = roomManager.getRoom(meta.roomCode);
          const slot = room?.slots.find((s) => s.slot === meta.slot);
          if (slot && parsed.t > 0) {
            const est = Math.max(1, Math.min(999, Math.round((Date.now() - parsed.t) * 0.5)));
            if (meta.role === 'controller') slot.controllerPingMs = est;
            else slot.desktopPingMs = est;
          }
        }
        break;
      }

      case 'create_room': {
        const { room, slot, clientToken } = roomManager.createRoom(ws, {
          name: parsed.name,
          trackId: parsed.trackId,
          totalLaps: parsed.totalLaps
        });
        raceEngine.sendToSocket(ws, {
          type: 'room_joined',
          roomCode: room.code,
          slot: slot.slot,
          role: 'desktop',
          clientToken,
          lobby: roomManager.toLobbyState(room)
        });
        break;
      }

      case 'join_room': {
        const res = roomManager.joinDesktop(ws, parsed.roomCode, parsed.name);
        if ('error' in res) {
          sendError(ws, 'JOIN_FAILED', res.error);
          return;
        }
        raceEngine.sendToSocket(ws, {
          type: 'room_joined',
          roomCode: res.room.code,
          slot: res.slot.slot,
          role: 'desktop',
          clientToken: res.clientToken,
          lobby: roomManager.toLobbyState(res.room)
        });
        raceEngine.broadcastLobby(res.room);
        break;
      }

      case 'pair_controller': {
        const res = roomManager.pairController(ws, parsed.roomCode, parsed.slot, parsed.name);
        if ('error' in res) {
          sendError(ws, 'PAIR_FAILED', res.error);
          return;
        }
        raceEngine.sendToSocket(ws, {
          type: 'room_joined',
          roomCode: res.room.code,
          slot: res.slot.slot,
          role: 'controller',
          clientToken: res.clientToken,
          lobby: roomManager.toLobbyState(res.room)
        });
        raceEngine.broadcastLobby(res.room);
        break;
      }

      case 'reconnect': {
        const res = roomManager.reconnect(ws, parsed.roomCode, parsed.clientToken, parsed.role);
        if ('error' in res) {
          sendError(ws, 'RECONNECT_FAILED', res.error);
          return;
        }
        raceEngine.sendToSocket(ws, {
          type: 'room_joined',
          roomCode: res.room.code,
          slot: res.slot.slot,
          role: parsed.role,
          clientToken: parsed.clientToken,
          lobby: roomManager.toLobbyState(res.room)
        });
        raceEngine.broadcastLobby(res.room);
        raceEngine.syncReconnectedClient(res.room, res.slot, parsed.role);
        break;
      }

      case 'select_track': {
        const meta = roomManager.getMeta(ws);
        if (!meta) return;
        const room = roomManager.getRoom(meta.roomCode);
        const slot = room?.slots.find((s) => s.slot === meta.slot);
        if (!room || !slot?.isHost || room.phase !== 'lobby') return;
        room.trackId = parsed.trackId;
        raceEngine.broadcastLobby(room);
        break;
      }

      case 'set_laps': {
        const meta = roomManager.getMeta(ws);
        if (!meta) return;
        const room = roomManager.getRoom(meta.roomCode);
        const slot = room?.slots.find((s) => s.slot === meta.slot);
        if (!room || !slot?.isHost || room.phase !== 'lobby') return;
        room.totalLaps = Math.max(1, Math.min(10, Math.round(parsed.totalLaps)));
        raceEngine.broadcastLobby(room);
        break;
      }

      case 'set_color': {
        const meta = roomManager.getMeta(ws);
        if (!meta) return;
        const room = roomManager.getRoom(meta.roomCode);
        const slot = room?.slots.find((s) => s.slot === meta.slot);
        if (!room || !slot || room.phase !== 'lobby') return;
        if (typeof parsed.color !== 'string' || !/^#[0-9A-Fa-f]{6}$/.test(parsed.color)) return;
        slot.color = parsed.color.toUpperCase();
        raceEngine.broadcastLobby(room);
        break;
      }

      case 'add_bot': {
        const meta = roomManager.getMeta(ws);
        if (!meta) return;
        const room = roomManager.getRoom(meta.roomCode);
        const slot = room?.slots.find((s) => s.slot === meta.slot);
        if (!room || !slot?.isHost || room.phase !== 'lobby') return;
        if (roomManager.addBot(room)) {
          raceEngine.broadcastLobby(room);
        }
        break;
      }

      case 'remove_bot': {
        const meta = roomManager.getMeta(ws);
        if (!meta) return;
        const room = roomManager.getRoom(meta.roomCode);
        const slot = room?.slots.find((s) => s.slot === meta.slot);
        if (!room || !slot?.isHost || room.phase !== 'lobby') return;
        if (roomManager.removeBot(room, parsed.slot)) {
          raceEngine.broadcastLobby(room);
        }
        break;
      }

      case 'start_race': {
        const meta = roomManager.getMeta(ws);
        if (!meta) return;
        const room = roomManager.getRoom(meta.roomCode);
        const slot = room?.slots.find((s) => s.slot === meta.slot);
        if (!room || !slot?.isHost) return;
        raceEngine.startRace(room);
        break;
      }

      case 'return_to_lobby': {
        const meta = roomManager.getMeta(ws);
        if (!meta) return;
        const room = roomManager.getRoom(meta.roomCode);
        const slot = room?.slots.find((s) => s.slot === meta.slot);
        if (!room || !slot?.isHost) return;
        raceEngine.returnToLobby(room);
        break;
      }

      case 'input': {
        const meta = roomManager.getMeta(ws);
        if (!meta) return;
        const room = roomManager.getRoom(meta.roomCode);
        if (!room) return;
        const slot = room.slots.find((s) => s.slot === meta.slot);
        if (!slot) return;

        // Protect paired phone controller from idle desktop keyboard overwrites
        const input = sanitizeInput(parsed.input, slot.latestInput.usePowerUp);
        if (!input) break;

        const controllerOpen =
          slot.controllerWs !== null && slot.controllerWs.readyState === WebSocket.OPEN;
        const isDesktopIdle =
          input.steer === 0 && input.brake === 0 && !input.boost && !input.usePowerUp;
        if (meta.role === 'desktop' && controllerOpen && isDesktopIdle) {
          break;
        }

        // Predicting desktop clients send one input per physics tick; queue them so the
        // server steps exactly the same inputs the client predicted with (no rubber-banding).
        if (meta.role === 'desktop' && Array.isArray(parsed.inputs) && parsed.inputs.length > 0) {
          let queue = (slot.inputQueue ??= []);
          let lastQueuedSeq = queue.length > 0 ? queue[queue.length - 1].seq : slot.latestInput.seq;
          if (input.seq < lastQueuedSeq) {
            // Client reloaded and its sequence counter restarted
            queue = slot.inputQueue = [];
            lastQueuedSeq = -Infinity;
          }
          for (const rawIn of parsed.inputs.slice(-MAX_INPUT_QUEUE * 2)) {
            const qi = sanitizeInput(rawIn, false);
            if (qi && qi.seq > lastQueuedSeq) queue.push(qi);
          }
          // Bound latency: if the queue backs up (tab stall, network burst), drop the oldest
          while (queue.length > MAX_INPUT_QUEUE) queue.shift();
        } else {
          slot.inputQueue = [];
        }

        slot.latestInput = input;
        if (meta.role === 'controller' && slot.desktopWs) {
          raceEngine.sendToSocket(slot.desktopWs, {
            type: 'input_echo',
            slot: slot.slot,
            input: slot.latestInput
          });
        }
        break;
      }
    }
}

// 15s keepalive heartbeat (prevents Cloudflare Tunnel idle WS closes)
const heartbeatTimer = setInterval(() => {
  wss.clients.forEach((client) => {
    const c = client as AliveWebSocket;
    if (c.isAlive === false) {
      c.terminate();
      return;
    }
    c.isAlive = false;
    c.ping();
  });
}, 15_000);

// Prune expired reconnect grace windows every 5s
const pruneTimer = setInterval(() => {
  const updatedRooms = roomManager.pruneExpired((emptyRoom) => {
    raceEngine.stopRace(emptyRoom);
  });
  for (const room of updatedRooms) {
    raceEngine.broadcastLobby(room);
  }
}, 5_000);

server.listen(PORT, '0.0.0.0', () => {
  const lanIp = getLanIpAddress();
  console.log(`[APEXLINE] Server listening on http://localhost:${PORT}`);
  if (lanIp) {
    console.log(`[APEXLINE] LAN URL: http://${lanIp}:${PORT}`);
    console.log(`[APEXLINE] Mobile Controller (LAN): http://${lanIp}:${PORT}/controller/`);
  }
});

function shutdown(): void {
  clearInterval(heartbeatTimer);
  clearInterval(pruneTimer);
  for (const room of roomManager.getAllRooms()) {
    raceEngine.stopRace(room);
  }
  wss.close();
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
