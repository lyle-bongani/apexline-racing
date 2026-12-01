import { performance } from 'node:perf_hooks';
import { WebSocket } from 'ws';
import {
  FIXED_DT,
  buildTrackGeometryData,
  computeBotInput,
  computeBotSpeedScale,
  createInitialVehicleState,
  resolveCarCollisions,
  sampleTrackAtS,
  stepVehiclePhysics,
  type ControlInput,
  type PowerUpNodeState,
  type PowerUpType,
  type ProjectileState,
  type RaceEvent,
  type ServerToClientMessage,
  type TrackGeometryData,
  type VehicleNetState
} from '@apexline/shared';
import type { Room, RoomManager } from './roomManager.js';

interface InternalPowerUpNode extends PowerUpNodeState {
  respawnTimer: number;
}

interface InternalProjectile extends ProjectileState {
  s: number;
  speed: number;
}

interface ActiveRaceState {
  track: TrackGeometryData;
  vehicles: Map<number, VehicleNetState>;
  powerUps: InternalPowerUpNode[];
  projectiles: InternalProjectile[];
  nextProjectileId: number;
  tick: number;
  elapsedMs: number;
  countdownSeconds: number;
  lastStepTime: number;
  lastStateBroadcastAt: number;
  lastTelemetryBroadcastAt: number;
  accumulator: number;
}

export class RaceEngine {
  private activeRaces = new Map<string, ActiveRaceState>();

  constructor(private roomManager: RoomManager) {}

  sendToSocket(ws: WebSocket | null, msg: ServerToClientMessage): void {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(msg));
  }

  broadcastLobby(room: Room): void {
    const msg: ServerToClientMessage = {
      type: 'lobby_state',
      lobby: this.roomManager.toLobbyState(room)
    };
    for (const slot of room.slots) {
      this.sendToSocket(slot.desktopWs, msg);
      this.sendToSocket(slot.controllerWs, msg);
    }
  }

  broadcastDesktop(room: Room, msg: ServerToClientMessage): void {
    for (const slot of room.slots) {
      this.sendToSocket(slot.desktopWs, msg);
    }
  }

  broadcastAll(room: Room, msg: ServerToClientMessage): void {
    for (const slot of room.slots) {
      this.sendToSocket(slot.desktopWs, msg);
      this.sendToSocket(slot.controllerWs, msg);
    }
  }

  startRace(room: Room): void {
    this.stopRace(room);
    const track = buildTrackGeometryData(room.trackId);
    const vehicles = new Map<number, VehicleNetState>();

    for (const slot of room.slots) {
      vehicles.set(slot.slot, createInitialVehicleState(slot.slot, track));
    }

    const powerUps: InternalPowerUpNode[] = track.powerUpSpawns.map((sp) => {
      const sample = sampleTrackAtS(track, sp.s);
      const lat = sp.u * (track.width * 0.5);
      return {
        id: sp.id,
        type: sp.type,
        x: sample.x + sample.nx * lat,
        y: sample.y + 1.15,
        z: sample.z + sample.nz * lat,
        active: true,
        respawnTimer: 0
      };
    });

    const race: ActiveRaceState = {
      track,
      vehicles,
      powerUps,
      projectiles: [],
      nextProjectileId: 1,
      tick: 0,
      elapsedMs: 0,
      countdownSeconds: 3,
      lastStepTime: performance.now(),
      lastStateBroadcastAt: 0,
      lastTelemetryBroadcastAt: 0,
      accumulator: 0
    };

    this.activeRaces.set(room.code, race);
    room.phase = 'countdown';
    this.broadcastLobby(room);

    const emitCountdown = () => {
      const vehList = Array.from(race.vehicles.values());
      this.broadcastAll(room, {
        type: 'race_countdown',
        seconds: race.countdownSeconds,
        trackId: room.trackId,
        totalLaps: room.totalLaps,
        vehicles: vehList
      });
      this.pushControllerTelemetry(room, race);
    };

    emitCountdown();

    room.countdownTimer = setInterval(() => {
      race.countdownSeconds -= 1;
      if (race.countdownSeconds > 0) {
        emitCountdown();
      } else {
        if (room.countdownTimer) {
          clearInterval(room.countdownTimer);
          room.countdownTimer = null;
        }
        room.phase = 'racing';
        race.countdownSeconds = 0;
        for (const s of room.slots) s.inputQueue = [];
        emitCountdown();
        this.broadcastLobby(room);
        race.lastStepTime = performance.now();
        race.lastStateBroadcastAt = race.lastStepTime;
        race.lastTelemetryBroadcastAt = race.lastStepTime;
        room.raceInterval = setInterval(() => this.stepRoomRace(room), 16);
      }
    }, 1000);
  }

  syncReconnectedClient(room: Room, slot: { slot: number; desktopWs: WebSocket | null; controllerWs: WebSocket | null; name: string; color: string }, role: 'desktop' | 'controller'): void {
    const race = this.activeRaces.get(room.code);
    if (!race) return;

    const vehList = Array.from(race.vehicles.values());
    if (role === 'desktop' && slot.desktopWs) {
      if (room.phase === 'countdown') {
        this.sendToSocket(slot.desktopWs, {
          type: 'race_countdown',
          seconds: race.countdownSeconds,
          trackId: room.trackId,
          totalLaps: room.totalLaps,
          vehicles: vehList
        });
      } else if (room.phase === 'racing') {
        this.sendToSocket(slot.desktopWs, {
          type: 'race_countdown',
          seconds: 0,
          trackId: room.trackId,
          totalLaps: room.totalLaps,
          vehicles: vehList
        });
        this.sendToSocket(slot.desktopWs, {
          type: 'race_state',
          tick: race.tick,
          elapsedMs: Math.round(race.elapsedMs),
          vehicles: vehList,
          powerUps: race.powerUps.map(({ respawnTimer: _r, ...p }) => p),
          projectiles: race.projectiles.map(({ s: _s, speed: _sp, ...pr }) => pr)
        });
      }
    } else if (role === 'controller' && slot.controllerWs) {
      this.pushControllerTelemetry(room, race);
    }
  }

  stopRace(room: Room): void {
    if (room.countdownTimer) {
      clearInterval(room.countdownTimer);
      room.countdownTimer = null;
    }
    if (room.raceInterval) {
      clearInterval(room.raceInterval);
      room.raceInterval = null;
    }
    this.activeRaces.delete(room.code);
  }

  returnToLobby(room: Room): void {
    this.stopRace(room);
    room.phase = 'lobby';
    this.broadcastLobby(room);
  }

  private stepRoomRace(room: Room): void {
    const race = this.activeRaces.get(room.code);
    if (!race || room.phase !== 'racing') return;

    const now = performance.now();
    const frameDt = Math.min(0.1, (now - race.lastStepTime) / 1000);
    race.lastStepTime = now;
    race.accumulator += frameDt;

    let stepped = false;
    while (race.accumulator >= FIXED_DT) {
      race.accumulator -= FIXED_DT;
      race.tick += 1;
      race.elapsedMs += FIXED_DT * 1000;
      stepped = true;

      const allEvents: RaceEvent[] = [];
      const vehList = Array.from(race.vehicles.values());

      let leaderHumanProgress: number | null = null;
      for (const slot of room.slots) {
        if (slot.isBot) continue;
        const hCar = race.vehicles.get(slot.slot);
        if (hCar && (leaderHumanProgress === null || hCar.raceProgress > leaderHumanProgress)) {
          leaderHumanProgress = hCar.raceProgress;
        }
      }

      for (const slot of room.slots) {
        const car = race.vehicles.get(slot.slot);
        if (!car) continue;

        let input: ControlInput;
        if (slot.isBot) {
          input = computeBotInput(car, race.track, race.tick, leaderHumanProgress, race.elapsedMs);
        } else {
          // Consume exactly one queued client tick-input per server tick so the server
          // replays the same input stream the desktop predicted with. If the queue runs dry
          // (network jitter), keep repeating the last input.
          const queued = slot.inputQueue && slot.inputQueue.length > 0 ? slot.inputQueue.shift() : undefined;
          if (queued) {
            slot.latestInput = {
              ...queued,
              usePowerUp: queued.usePowerUp || slot.latestInput.usePowerUp
            };
          }
          input = slot.latestInput;
        }

        // Power-up activation
        if (input.usePowerUp && car.heldPowerUp && !car.finished && car.stunTimer <= 0) {
          const power = car.heldPowerUp;
          car.heldPowerUp = null;
          if (!slot.isBot) slot.latestInput.usePowerUp = false;
          this.activatePowerUp(room, race, car, power, allEvents);
        }

        const speedScale = slot.isBot ? computeBotSpeedScale(car, leaderHumanProgress) : 1.0;

        let isDrafting = false;
        if (!car.finished && car.speed > 34) {
          const trackLen = race.track.length;
          const negCosYaw = -Math.cos(car.yaw);
          const sinYaw = Math.sin(car.yaw);
          for (const other of race.vehicles.values()) {
            if (other.slot === car.slot || other.finished) continue;
            const deltaS = ((other.s - car.s) % trackLen + trackLen) % trackLen;
            if (deltaS >= 8 && deltaS <= 34) {
              const latDist = Math.abs((other.x - car.x) * negCosYaw + (other.z - car.z) * sinYaw);
              if (latDist < 3.4) {
                isDrafting = true;
                break;
              }
            }
          }
        }

        const res = stepVehiclePhysics(
          car,
          input,
          race.track,
          FIXED_DT,
          room.totalLaps,
          race.elapsedMs,
          speedScale,
          isDrafting
        );
        allEvents.push(...res.events);
      }

      resolveCarCollisions(vehList);
      this.stepPowerUps(race, vehList, allEvents);
      this.stepProjectiles(race, vehList, allEvents);

      // Update race rankings
      const sorted = [...vehList].sort((a, b) => b.raceProgress - a.raceProgress);
      sorted.forEach((v, idx) => {
        v.rank = idx + 1;
      });

      for (const ev of allEvents) {
        this.broadcastAll(room, { type: 'race_event', event: ev });
      }

      // Check finish condition: all non-bot racers finished (or all racers if solo vs bots)
      const humanCars = room.slots
        .filter((s) => !s.isBot)
        .map((s) => race.vehicles.get(s.slot))
        .filter((v): v is VehicleNetState => Boolean(v));
      if (humanCars.length > 0 && humanCars.every((c) => c.finished)) {
        room.phase = 'finished';
        this.broadcastDesktop(room, {
          type: 'race_state',
          tick: race.tick,
          elapsedMs: Math.round(race.elapsedMs),
          vehicles: vehList,
          powerUps: race.powerUps.map(({ respawnTimer: _r, ...p }) => p),
          projectiles: race.projectiles.map(({ s: _s, speed: _sp, ...pr }) => pr)
        });
        this.broadcastAll(room, {
          type: 'race_finished',
          standings: sorted,
          elapsedMs: Math.round(race.elapsedMs)
        });
        this.pushControllerTelemetry(room, race);
        this.broadcastLobby(room);
        if (room.raceInterval) {
          clearInterval(room.raceInterval);
          room.raceInterval = null;
        }
        return;
      }
    }

    if (!stepped) return;

    // Steady 20Hz desktop snapshot outside inner physics loop (prevents clumped bursts)
    if (now - race.lastStateBroadcastAt >= 48) {
      race.lastStateBroadcastAt = now;
      const vehList = Array.from(race.vehicles.values());
      this.broadcastDesktop(room, {
        type: 'race_state',
        tick: race.tick,
        elapsedMs: Math.round(race.elapsedMs),
        vehicles: vehList,
        powerUps: race.powerUps.map(({ respawnTimer: _r, ...p }) => p),
        projectiles: race.projectiles.map(({ s: _s, speed: _sp, ...pr }) => pr)
      });
    }

    // Steady 10Hz controller telemetry
    if (now - race.lastTelemetryBroadcastAt >= 95) {
      race.lastTelemetryBroadcastAt = now;
      this.pushControllerTelemetry(room, race);
    }
  }

  private activatePowerUp(
    _room: Room,
    race: ActiveRaceState,
    car: VehicleNetState,
    power: PowerUpType,
    events: RaceEvent[]
  ): void {
    if (power === 'nitro') {
      car.nitro = 100;
      car.boostPadTimer = Math.max(car.boostPadTimer, 1.4);
      events.push({ type: 'boost_pad', slot: car.slot, x: car.x, y: car.y, z: car.z });
      return;
    }

    if (power === 'shield') {
      car.shieldTimer = 5.5;
      events.push({ type: 'shield_active', slot: car.slot, x: car.x, y: car.y, z: car.z });
      return;
    }

    if (power === 'shockwave') {
      events.push({ type: 'shockwave', slot: car.slot, x: car.x, y: car.y, z: car.z });
      for (const other of race.vehicles.values()) {
        if (other.slot === car.slot) continue;
        const dx = other.x - car.x;
        const dz = other.z - car.z;
        const dist = Math.hypot(dx, dz);
        if (dist < 22 && dist > 0.01) {
          if (other.shieldTimer > 0) {
            events.push({
              type: 'shield_block',
              slot: other.slot,
              targetSlot: car.slot,
              x: other.x,
              y: other.y,
              z: other.z
            });
          } else {
            const push = (1 - dist / 22) * 28;
            other.vx += (dx / dist) * push;
            other.vz += (dz / dist) * push;
            other.vy = Math.max(other.vy, 5.5);
            other.grounded = false;
            other.stunTimer = Math.max(other.stunTimer, 1.1);
          }
        }
      }
      return;
    }

    if (power === 'emp') {
      // Target nearest car ahead in progress, or fire straight forward along spline
      let bestTarget: VehicleNetState | null = null;
      let bestDelta = Infinity;
      for (const other of race.vehicles.values()) {
        if (other.slot === car.slot || other.finished) continue;
        const delta = other.raceProgress - car.raceProgress;
        if (delta > 0 && delta < 220 && delta < bestDelta) {
          bestDelta = delta;
          bestTarget = other;
        }
      }

      race.projectiles.push({
        id: race.nextProjectileId++,
        ownerSlot: car.slot,
        targetSlot: bestTarget ? bestTarget.slot : null,
        x: car.x + Math.sin(car.yaw) * 3.5,
        y: car.y + 1.0,
        z: car.z + Math.cos(car.yaw) * 3.5,
        yaw: car.yaw,
        ttl: 3.4,
        s: car.s,
        speed: 105
      });
      events.push({ type: 'emp_fired', slot: car.slot, x: car.x, y: car.y, z: car.z });
    }
  }

  private stepPowerUps(
    race: ActiveRaceState,
    vehList: VehicleNetState[],
    events: RaceEvent[]
  ): void {
    for (const node of race.powerUps) {
      if (!node.active) {
        node.respawnTimer -= FIXED_DT;
        if (node.respawnTimer <= 0) {
          node.active = true;
          node.respawnTimer = 0;
        }
        continue;
      }

      for (const car of vehList) {
        if (car.finished) continue;
        const dx = car.x - node.x;
        const dy = car.y - (node.y - 1.0);
        const dz = car.z - node.z;
        if (dx * dx + dz * dz < 9.5 && Math.abs(dy) < 3.5) {
          node.active = false;
          node.respawnTimer = 6.0;
          if (node.type === 'nitro') {
            car.nitro = Math.min(100, car.nitro + 45);
            if (!car.heldPowerUp) car.heldPowerUp = 'nitro';
          } else {
            car.heldPowerUp = node.type;
          }
          events.push({
            type: 'powerup_pickup',
            slot: car.slot,
            powerUp: node.type,
            x: node.x,
            y: node.y,
            z: node.z
          });
          break;
        }
      }
    }
  }

  private stepProjectiles(
    race: ActiveRaceState,
    vehList: VehicleNetState[],
    events: RaceEvent[]
  ): void {
    for (let i = race.projectiles.length - 1; i >= 0; i--) {
      const p = race.projectiles[i];
      p.ttl -= FIXED_DT;
      if (p.ttl <= 0) {
        race.projectiles.splice(i, 1);
        continue;
      }

      const target =
        p.targetSlot !== null ? race.vehicles.get(p.targetSlot) ?? null : null;

      if (target && !target.finished) {
        const dx = target.x - p.x;
        const dz = target.z - p.z;
        const desiredYaw = Math.atan2(dx, dz);
        let diff = desiredYaw - p.yaw;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        p.yaw += diff * Math.min(1, FIXED_DT * 8);
      } else {
        // Guide gently along track forward
        p.s = (p.s + p.speed * FIXED_DT) % race.track.length;
        const ahead = sampleTrackAtS(race.track, p.s + 14);
        const desiredYaw = Math.atan2(ahead.x - p.x, ahead.z - p.z);
        let diff = desiredYaw - p.yaw;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        p.yaw += diff * Math.min(1, FIXED_DT * 5);
      }

      p.x += Math.sin(p.yaw) * p.speed * FIXED_DT;
      p.z += Math.cos(p.yaw) * p.speed * FIXED_DT;

      // Hit check
      let hit = false;
      for (const car of vehList) {
        if (car.slot === p.ownerSlot || car.finished) continue;
        const dx = car.x - p.x;
        const dz = car.z - p.z;
        if (dx * dx + dz * dz < 6.5) {
          hit = true;
          if (car.shieldTimer > 0) {
            car.shieldTimer = 0;
            events.push({
              type: 'shield_block',
              slot: car.slot,
              targetSlot: p.ownerSlot,
              x: car.x,
              y: car.y,
              z: car.z
            });
          } else {
            car.stunTimer = 1.8;
            car.vx *= 0.45;
            car.vz *= 0.45;
            events.push({
              type: 'emp_hit',
              slot: car.slot,
              targetSlot: p.ownerSlot,
              x: car.x,
              y: car.y,
              z: car.z
            });
          }
          break;
        }
      }

      if (hit) {
        race.projectiles.splice(i, 1);
      }
    }
  }

  private pushControllerTelemetry(room: Room, race: ActiveRaceState): void {
    const totalRacers = room.slots.length;
    for (const slot of room.slots) {
      if (!slot.controllerWs || slot.controllerWs.readyState !== WebSocket.OPEN) continue;
      const car = race.vehicles.get(slot.slot);
      if (!car) continue;
      this.sendToSocket(slot.controllerWs, {
        type: 'controller_telemetry',
        telemetry: {
          roomCode: room.code,
          slot: slot.slot,
          color: slot.color,
          name: slot.name,
          racePhase: room.phase,
          countdownSeconds: race.countdownSeconds,
          speedKmh: Math.round(car.speed * 3.6),
          lap: car.lap,
          totalLaps: room.totalLaps,
          rank: car.rank,
          totalRacers,
          nitro: Math.round(car.nitro),
          heldPowerUp: car.heldPowerUp,
          shieldActive: car.shieldTimer > 0,
          stunned: car.stunTimer > 0,
          finished: car.finished,
          drafting: Boolean(car.drafting)
        }
      });
    }
  }
}
