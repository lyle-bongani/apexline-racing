import crypto from 'node:crypto';
import type { WebSocket } from 'ws';
import {
  DEFAULT_INPUT,
  LIVERY_COLORS,
  type ControlInput,
  type LobbyState,
  type PlayerSlot,
  type RacePhase,
  type TrackId
} from '@apexline/shared';

const ROOM_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_SLOTS = 6;
const RECONNECT_GRACE_MS = 45_000;

export interface InternalSlot {
  slot: number;
  id: string;
  name: string;
  color: string;
  isHost: boolean;
  isBot: boolean;
  desktopWs: WebSocket | null;
  desktopToken: string | null;
  desktopDisconnectedAt: number | null;
  desktopPingMs: number;
  controllerWs: WebSocket | null;
  controllerToken: string | null;
  controllerDisconnectedAt: number | null;
  controllerPingMs: number;
  latestInput: ControlInput;
  /** Per-physics-tick inputs from a predicting desktop client, consumed one per server tick. */
  inputQueue?: ControlInput[];
}

export interface ClientSessionMeta {
  roomCode: string;
  slot: number;
  role: 'desktop' | 'controller';
  clientToken: string;
}

export interface Room {
  code: string;
  trackId: TrackId;
  totalLaps: number;
  phase: RacePhase;
  slots: InternalSlot[];
  createdAt: number;
  raceInterval: NodeJS.Timeout | null;
  countdownTimer: NodeJS.Timeout | null;
}

export class RoomManager {
  private rooms = new Map<string, Room>();
  private socketMeta = new Map<WebSocket, ClientSessionMeta>();

  private generateRoomCode(): string {
    for (let attempt = 0; attempt < 50; attempt++) {
      let code = '';
      for (let i = 0; i < 5; i++) {
        code += ROOM_CODE_CHARS[Math.floor(Math.random() * ROOM_CODE_CHARS.length)];
      }
      if (!this.rooms.has(code)) return code;
    }
    return crypto.randomBytes(3).toString('hex').toUpperCase().slice(0, 5);
  }

  private generateToken(): string {
    return crypto.randomBytes(16).toString('hex');
  }

  getRoom(code: string): Room | undefined {
    return this.rooms.get(code.trim().toUpperCase());
  }

  getAllRooms(): Room[] {
    return Array.from(this.rooms.values());
  }

  getRoomCount(): number {
    return this.rooms.size;
  }

  getMeta(ws: WebSocket): ClientSessionMeta | undefined {
    return this.socketMeta.get(ws);
  }

  createRoom(
    ws: WebSocket,
    opts?: { name?: string; trackId?: TrackId; totalLaps?: number }
  ): { room: Room; slot: InternalSlot; clientToken: string } {
    this.detachSocket(ws);
    const code = this.generateRoomCode();
    const token = this.generateToken();
    const hostSlot: InternalSlot = {
      slot: 0,
      id: `P1`,
      name: (opts?.name?.trim() || 'Driver 1').slice(0, 16),
      color: LIVERY_COLORS[0],
      isHost: true,
      isBot: false,
      desktopWs: ws,
      desktopToken: token,
      desktopDisconnectedAt: null,
      desktopPingMs: 0,
      controllerWs: null,
      controllerToken: null,
      controllerDisconnectedAt: null,
      controllerPingMs: 0,
      latestInput: { ...DEFAULT_INPUT }
    };

    const room: Room = {
      code,
      trackId: opts?.trackId ?? 'sunset-circuit',
      totalLaps: Math.max(1, Math.min(10, opts?.totalLaps ?? 3)),
      phase: 'lobby',
      slots: [hostSlot],
      createdAt: Date.now(),
      raceInterval: null,
      countdownTimer: null
    };

    this.rooms.set(code, room);
    this.socketMeta.set(ws, { roomCode: code, slot: 0, role: 'desktop', clientToken: token });
    return { room, slot: hostSlot, clientToken: token };
  }

  joinDesktop(
    ws: WebSocket,
    roomCode: string,
    name?: string
  ): { room: Room; slot: InternalSlot; clientToken: string } | { error: string } {
    const room = this.getRoom(roomCode);
    if (!room) return { error: `Room "${roomCode}" not found.` };
    if (room.phase !== 'lobby') {
      return { error: 'Race already in progress. Wait for the lobby to reopen.' };
    }

    const usedSlots = new Set(room.slots.map((s) => s.slot));
    let nextSlotIdx = -1;
    for (let i = 0; i < MAX_SLOTS; i++) {
      if (!usedSlots.has(i)) {
        nextSlotIdx = i;
        break;
      }
    }
    if (nextSlotIdx === -1) {
      // Replace a bot if lobby has bots
      const botIdx = room.slots.findIndex((s) => s.isBot);
      if (botIdx !== -1) {
        const replaced = room.slots[botIdx];
        nextSlotIdx = replaced.slot;
        room.slots.splice(botIdx, 1);
      } else {
        return { error: 'Room is full (max 6 racers).' };
      }
    }

    this.detachSocket(ws);
    const token = this.generateToken();
    const slotObj: InternalSlot = {
      slot: nextSlotIdx,
      id: `P${nextSlotIdx + 1}`,
      name: (name?.trim() || `Driver ${nextSlotIdx + 1}`).slice(0, 16),
      color: LIVERY_COLORS[nextSlotIdx % LIVERY_COLORS.length],
      isHost: false,
      isBot: false,
      desktopWs: ws,
      desktopToken: token,
      desktopDisconnectedAt: null,
      desktopPingMs: 0,
      controllerWs: null,
      controllerToken: null,
      controllerDisconnectedAt: null,
      controllerPingMs: 0,
      latestInput: { ...DEFAULT_INPUT }
    };

    room.slots.push(slotObj);
    room.slots.sort((a, b) => a.slot - b.slot);
    this.socketMeta.set(ws, {
      roomCode: room.code,
      slot: slotObj.slot,
      role: 'desktop',
      clientToken: token
    });

    return { room, slot: slotObj, clientToken: token };
  }

  pairController(
    ws: WebSocket,
    roomCode: string,
    requestedSlot?: number,
    name?: string
  ): { room: Room; slot: InternalSlot; clientToken: string } | { error: string } {
    const room = this.getRoom(roomCode);
    if (!room) return { error: `Room "${roomCode}" not found.` };

    let target: InternalSlot | undefined;

    if (typeof requestedSlot === 'number' && !Number.isNaN(requestedSlot)) {
      target = room.slots.find((s) => s.slot === requestedSlot && !s.isBot);
    }

    if (!target) {
      // Prefer a human desktop slot that does not currently have a live controller
      target = room.slots.find(
        (s) => !s.isBot && Boolean(s.desktopWs) && !s.controllerWs && !s.controllerDisconnectedAt
      );
      // Fallback: find any human slot without an active controller
      if (!target) {
        target = room.slots.find((s) => !s.isBot && !s.controllerWs);
      }
    }

    // If all existing human slots already have controllers, allocate a new phone-only slot (couch multiplayer on 1 desktop!)
    if (!target) {
      if (room.phase !== 'lobby') {
        return { error: 'Race in progress and all active slots are paired.' };
      }
      const usedSlots = new Set(room.slots.map((s) => s.slot));
      let nextSlotIdx = -1;
      for (let i = 0; i < MAX_SLOTS; i++) {
        if (!usedSlots.has(i)) {
          nextSlotIdx = i;
          break;
        }
      }
      if (nextSlotIdx === -1) {
        const botIdx = room.slots.findIndex((s) => s.isBot);
        if (botIdx !== -1) {
          nextSlotIdx = room.slots[botIdx].slot;
          room.slots.splice(botIdx, 1);
        } else {
          return { error: 'All 6 racer slots are occupied.' };
        }
      }

      target = {
        slot: nextSlotIdx,
        id: `P${nextSlotIdx + 1}`,
        name: (name?.trim() || `Phone ${nextSlotIdx + 1}`).slice(0, 16),
        color: LIVERY_COLORS[nextSlotIdx % LIVERY_COLORS.length],
        isHost: false,
        isBot: false,
        desktopWs: null,
        desktopToken: null,
        desktopDisconnectedAt: null,
        desktopPingMs: 0,
        controllerWs: null,
        controllerToken: null,
        controllerDisconnectedAt: null,
        controllerPingMs: 0,
        latestInput: { ...DEFAULT_INPUT }
      };
      room.slots.push(target);
      room.slots.sort((a, b) => a.slot - b.slot);
    }

    this.detachSocket(ws);
    if (target.controllerWs && target.controllerWs !== ws) {
      try {
        target.controllerWs.close(4001, 'Replaced by new controller');
      } catch {
        // ignore
      }
      this.socketMeta.delete(target.controllerWs);
    }

    const token = this.generateToken();
    target.controllerWs = ws;
    target.controllerToken = token;
    target.controllerDisconnectedAt = null;
    if (name && name.trim() && !target.desktopWs) {
      target.name = name.trim().slice(0, 16);
    }

    this.socketMeta.set(ws, {
      roomCode: room.code,
      slot: target.slot,
      role: 'controller',
      clientToken: token
    });

    return { room, slot: target, clientToken: token };
  }

  reconnect(
    ws: WebSocket,
    roomCode: string,
    clientToken: string,
    role: 'desktop' | 'controller'
  ): { room: Room; slot: InternalSlot } | { error: string } {
    const room = this.getRoom(roomCode);
    if (!room) return { error: 'Room expired or closed.' };

    const slot = room.slots.find((s) =>
      role === 'desktop' ? s.desktopToken === clientToken : s.controllerToken === clientToken
    );
    if (!slot) return { error: 'Session token no longer valid for this room.' };

    this.detachSocket(ws);
    if (role === 'desktop') {
      slot.desktopWs = ws;
      slot.desktopDisconnectedAt = null;
    } else {
      slot.controllerWs = ws;
      slot.controllerDisconnectedAt = null;
    }

    this.socketMeta.set(ws, {
      roomCode: room.code,
      slot: slot.slot,
      role,
      clientToken
    });
    return { room, slot };
  }

  addBot(room: Room): InternalSlot | null {
    if (room.phase !== 'lobby') return null;
    const usedSlots = new Set(room.slots.map((s) => s.slot));
    let nextSlotIdx = -1;
    for (let i = 0; i < MAX_SLOTS; i++) {
      if (!usedSlots.has(i)) {
        nextSlotIdx = i;
        break;
      }
    }
    if (nextSlotIdx === -1) return null;

    const bot: InternalSlot = {
      slot: nextSlotIdx,
      id: `BOT${nextSlotIdx + 1}`,
      name: `APEX BOT ${nextSlotIdx + 1}`,
      color: LIVERY_COLORS[nextSlotIdx % LIVERY_COLORS.length],
      isHost: false,
      isBot: true,
      desktopWs: null,
      desktopToken: null,
      desktopDisconnectedAt: null,
      desktopPingMs: 0,
      controllerWs: null,
      controllerToken: null,
      controllerDisconnectedAt: null,
      controllerPingMs: 0,
      latestInput: { ...DEFAULT_INPUT }
    };
    room.slots.push(bot);
    room.slots.sort((a, b) => a.slot - b.slot);
    return bot;
  }

  removeBot(room: Room, slotNum?: number): boolean {
    if (room.phase !== 'lobby') return false;
    const idx =
      typeof slotNum === 'number'
        ? room.slots.findIndex((s) => s.isBot && s.slot === slotNum)
        : [...room.slots].reverse().findIndex((s) => s.isBot);
    if (idx === -1) return false;
    const actualIdx = typeof slotNum === 'number' ? idx : room.slots.length - 1 - idx;
    room.slots.splice(actualIdx, 1);
    return true;
  }

  handleDisconnect(ws: WebSocket): Room | null {
    const meta = this.socketMeta.get(ws);
    if (!meta) return null;
    this.socketMeta.delete(ws);

    const room = this.rooms.get(meta.roomCode);
    if (!room) return null;

    const slot = room.slots.find((s) => s.slot === meta.slot);
    if (!slot) return null;

    const now = Date.now();
    if (meta.role === 'desktop' && slot.desktopWs === ws) {
      slot.desktopWs = null;
      slot.desktopDisconnectedAt = now;
    } else if (meta.role === 'controller' && slot.controllerWs === ws) {
      slot.controllerWs = null;
      slot.controllerDisconnectedAt = now;
      // Keep safe cruise during mid-race reconnect grace window instead of slamming brakes
      slot.latestInput = {
        ...DEFAULT_INPUT,
        steer: 0,
        brake: 0,
        boost: false,
        usePowerUp: false,
        throttle: room.phase === 'racing' ? 1 : slot.latestInput.throttle,
        autoGas: slot.latestInput.autoGas ?? true
      };
    }

    return room;
  }

  private detachSocket(ws: WebSocket): void {
    if (this.socketMeta.has(ws)) {
      this.handleDisconnect(ws);
    }
  }

  pruneExpired(onRoomEmpty: (room: Room) => void): Room[] {
    const now = Date.now();
    const changedRooms: Room[] = [];

    for (const [code, room] of this.rooms.entries()) {
      let changed = false;

      for (const slot of room.slots) {
        if (slot.desktopDisconnectedAt && now - slot.desktopDisconnectedAt > RECONNECT_GRACE_MS) {
          slot.desktopDisconnectedAt = null;
          slot.desktopToken = null;
          changed = true;
        }
        if (slot.controllerDisconnectedAt && now - slot.controllerDisconnectedAt > RECONNECT_GRACE_MS) {
          slot.controllerDisconnectedAt = null;
          slot.controllerToken = null;
          changed = true;
        }
      }

      // Remove human slots that have neither desktop nor controller (active or reconnecting)
      const beforeLen = room.slots.length;
      room.slots = room.slots.filter((s) => {
        if (s.isBot) return true;
        const hasDesktop = Boolean(s.desktopWs || s.desktopDisconnectedAt);
        const hasController = Boolean(s.controllerWs || s.controllerDisconnectedAt);
        return hasDesktop || hasController;
      });
      if (room.slots.length !== beforeLen) {
        changed = true;
      }

      // Ensure at least one human desktop (or human) holds host
      const hasAnyHuman = room.slots.some((s) => !s.isBot);
      if (!hasAnyHuman) {
        onRoomEmpty(room);
        this.rooms.delete(code);
        continue;
      }

      if (!room.slots.some((s) => s.isHost)) {
        const nextHost = room.slots.find((s) => !s.isBot && s.desktopWs) ?? room.slots.find((s) => !s.isBot);
        if (nextHost) {
          nextHost.isHost = true;
          changed = true;
        }
      }

      if (changed) changedRooms.push(room);
    }

    return changedRooms;
  }

  toLobbyState(room: Room): LobbyState {
    const slots: PlayerSlot[] = room.slots.map((s) => ({
      slot: s.slot,
      id: s.id,
      name: s.name,
      color: s.color,
      isHost: s.isHost,
      isBot: s.isBot,
      hasDesktop: Boolean(s.desktopWs),
      hasController: Boolean(s.controllerWs),
      controllerStatus: s.controllerWs
        ? 'connected'
        : s.controllerDisconnectedAt
          ? 'reconnecting'
          : 'none',
      desktopStatus: s.desktopWs
        ? 'connected'
        : s.desktopDisconnectedAt
          ? 'reconnecting'
          : 'none',
      ready: s.isBot || Boolean(s.desktopWs || s.controllerWs),
      pingMs: s.controllerWs ? s.controllerPingMs : s.desktopPingMs
    }));

    return {
      roomCode: room.code,
      trackId: room.trackId,
      totalLaps: room.totalLaps,
      phase: room.phase,
      slots
    };
  }
}
