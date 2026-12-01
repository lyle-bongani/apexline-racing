import * as THREE from 'three';
import {
  DEFAULT_INPUT,
  FIXED_DT,
  buildTrackGeometryData,
  stepVehiclePhysics,
  type ControlInput,
  type LobbyState,
  type PowerUpNodeState,
  type ProjectileState,
  type QualityPreset,
  type RaceEvent,
  type RacePhase,
  type TrackGeometryData,
  type TrackId,
  type VehicleNetState
} from '@apexline/shared';
import { CarFactory, type CarVisualInstance } from './CarFactory.js';
import { ChaseCamera } from './ChaseCamera.js';
import { PowerUpSystem } from './PowerUpSystem.js';
import { RendererManager } from './RendererManager.js';
import { TrackBuilder } from './TrackBuilder.js';

interface SnapshotSample {
  time: number;
  vehicles: Map<number, VehicleNetState>;
}

export class GameScene {
  public readonly rendererMgr: RendererManager;
  public readonly chaseCam = new ChaseCamera();
  public currentTrackId: TrackId = 'sunset-circuit';
  public trackData: TrackGeometryData;

  private trackBuilder: TrackBuilder | null = null;
  private powerUpSystem: PowerUpSystem | null = null;
  private carFactory = new CarFactory();
  private carVisuals = new Map<number, CarVisualInstance>();

  private phase: RacePhase = 'lobby';
  private localSlot = 0;
  private totalLaps = 3;
  private elapsedMs = 0;

  private localCar: VehicleNetState | null = null;
  private predictedCar: VehicleNetState | null = null;
  private snapshots: SnapshotSample[] = [];
  private latestPowerUps: PowerUpNodeState[] = [];
  private latestProjectiles: ProjectileState[] = [];

  private keyboardInput: ControlInput = { ...DEFAULT_INPUT };
  private phoneInput: ControlInput | null = null;
  private phoneInputTimestamp = 0;
  private keysDown = new Set<string>();
  private inputSeq = 0;
  private physicsAccum = 0;
  private lastFrameTime = performance.now();
  private rafId = 0;
  private lobbySlotsRef: LobbyState['slots'] = [];

  public onLocalTelemetry?: (car: VehicleNetState, usingPhone: boolean) => void;
  public onSendInput?: (input: ControlInput) => void;

  private lastInputSentAt = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.rendererMgr = new RendererManager(canvas);
    this.trackData = buildTrackGeometryData(this.currentTrackId);
    this.loadTrack(this.currentTrackId);
    this.bindKeyboard();
    this.loop();
  }

  private bindKeyboard(): void {
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
  }

  private handleKeyDown = (e: KeyboardEvent): void => {
    if (['INPUT', 'TEXTAREA'].includes((e.target as HTMLElement)?.tagName)) return;
    this.keysDown.add(e.code);
    if (e.code === 'KeyE' || e.code === 'ShiftLeft' || e.code === 'ShiftRight') {
      this.keyboardInput.usePowerUp = true;
    }
  };

  private handleKeyUp = (e: KeyboardEvent): void => {
    this.keysDown.delete(e.code);
  };

  private readKeyboardInput(): ControlInput {
    const left = this.keysDown.has('ArrowLeft') || this.keysDown.has('KeyA') ? 1 : 0;
    const right = this.keysDown.has('ArrowRight') || this.keysDown.has('KeyD') ? 1 : 0;
    const up = this.keysDown.has('ArrowUp') || this.keysDown.has('KeyW') ? 1 : 0;
    const down = this.keysDown.has('ArrowDown') || this.keysDown.has('KeyS') ? 1 : 0;
    const boost = this.keysDown.has('Space');
    const usePowerUp = this.keyboardInput.usePowerUp;
    this.keyboardInput.usePowerUp = false;

    return {
      seq: ++this.inputSeq,
      steer: right - left,
      throttle: up,
      brake: down,
      boost,
      usePowerUp,
      timestamp: Date.now()
    };
  }

  loadTrack(trackId: TrackId): void {
    this.currentTrackId = trackId;
    this.trackData = buildTrackGeometryData(trackId);

    if (this.trackBuilder) {
      this.rendererMgr.scene.remove(this.trackBuilder.group);
      this.trackBuilder.dispose();
      this.trackBuilder = null;
    }
    if (this.powerUpSystem) {
      this.rendererMgr.scene.remove(this.powerUpSystem.group);
      this.powerUpSystem.dispose();
      this.powerUpSystem = null;
    }

    const theme = this.trackData.theme;
    this.rendererMgr.scene.background = new THREE.Color(theme.skyHex);
    this.rendererMgr.scene.fog = new THREE.FogExp2(theme.fogHex, theme.fogDensity);
    this.rendererMgr.ambientLight.color.set(theme.ambientHex);
    this.rendererMgr.sunLight.color.set(theme.sunHex);

    this.trackBuilder = new TrackBuilder(this.trackData, this.rendererMgr.quality);
    this.rendererMgr.scene.add(this.trackBuilder.group);

    this.powerUpSystem = new PowerUpSystem(this.trackData);
    this.rendererMgr.scene.add(this.powerUpSystem.group);
  }

  setQuality(preset: QualityPreset): void {
    this.rendererMgr.applyQuality(preset);
    this.loadTrack(this.currentTrackId);
  }

  syncLobby(lobby: LobbyState, localSlot: number): void {
    this.localSlot = localSlot;
    this.totalLaps = lobby.totalLaps;
    this.lobbySlotsRef = lobby.slots;
    if (lobby.trackId !== this.currentTrackId) {
      this.loadTrack(lobby.trackId);
    }
    if (lobby.phase === 'lobby') {
      this.phase = 'lobby';
      this.clearCars();
    }
  }

  private ensureCars(vehicles: VehicleNetState[]): void {
    const activeSlots = new Set(vehicles.map((v) => v.slot));
    for (const [slot, inst] of this.carVisuals.entries()) {
      if (!activeSlots.has(slot)) {
        this.rendererMgr.scene.remove(inst.root);
        inst.dispose();
        this.carVisuals.delete(slot);
      }
    }

    for (const v of vehicles) {
      if (!this.carVisuals.has(v.slot)) {
        const slotInfo = this.lobbySlotsRef.find((s) => s.slot === v.slot);
        const inst = this.carFactory.createCar(
          v.slot,
          slotInfo?.name ?? `P${v.slot + 1}`,
          slotInfo?.color ?? '#E5A93C'
        );
        this.rendererMgr.scene.add(inst.root);
        this.carVisuals.set(v.slot, inst);
      }
    }
  }

  private clearCars(): void {
    for (const inst of this.carVisuals.values()) {
      this.rendererMgr.scene.remove(inst.root);
      inst.dispose();
    }
    this.carVisuals.clear();
    this.snapshots = [];
    this.predictedCar = null;
    this.localCar = null;
  }

  onCountdown(vehicles: VehicleNetState[], trackId: TrackId, totalLaps: number): void {
    if (trackId !== this.currentTrackId) {
      this.loadTrack(trackId);
    }
    this.totalLaps = totalLaps;
    this.phase = 'countdown';
    this.snapshots = [];
    this.ensureCars(vehicles);

    const mine = vehicles.find((v) => v.slot === this.localSlot) ?? vehicles[0];
    if (mine) {
      this.localCar = { ...mine };
      this.predictedCar = { ...mine };
      this.chaseCam.snapToCar(mine, this.rendererMgr.camera);
    }

    for (const v of vehicles) {
      const inst = this.carVisuals.get(v.slot);
      if (inst) {
        this.carFactory.updateVisuals(inst, v, 0.016, false);
      }
    }
  }

  setRacingPhase(): void {
    this.phase = 'racing';
  }

  setFinishedPhase(): void {
    this.phase = 'finished';
  }

  onPhoneInputEcho(slot: number, input: ControlInput): void {
    if (slot !== this.localSlot) return;
    this.phoneInput = input;
    this.phoneInputTimestamp = performance.now();
  }

  onRaceState(
    elapsedMs: number,
    vehicles: VehicleNetState[],
    powerUps: PowerUpNodeState[],
    projectiles: ProjectileState[]
  ): void {
    if (this.phase === 'countdown') this.phase = 'racing';
    this.elapsedMs = elapsedMs;
    this.latestPowerUps = powerUps;
    this.latestProjectiles = projectiles;
    this.ensureCars(vehicles);

    const map = new Map<number, VehicleNetState>();
    for (const v of vehicles) {
      map.set(v.slot, v);
      if (v.slot === this.localSlot) {
        this.localCar = v;
        if (!this.predictedCar) {
          this.predictedCar = { ...v };
        } else {
          // Smooth reconciliation toward authoritative server state
          const err = Math.hypot(v.x - this.predictedCar.x, v.z - this.predictedCar.z);
          if (err > 8) {
            this.predictedCar = { ...v };
          } else {
            const blend = 0.24;
            this.predictedCar.x += (v.x - this.predictedCar.x) * blend;
            this.predictedCar.y += (v.y - this.predictedCar.y) * 0.35;
            this.predictedCar.z += (v.z - this.predictedCar.z) * blend;
            this.predictedCar.vx += (v.vx - this.predictedCar.vx) * 0.3;
            this.predictedCar.vy += (v.vy - this.predictedCar.vy) * 0.35;
            this.predictedCar.vz += (v.vz - this.predictedCar.vz) * 0.3;
            this.predictedCar.nitro = v.nitro;
            this.predictedCar.heldPowerUp = v.heldPowerUp;
            this.predictedCar.shieldTimer = v.shieldTimer;
            this.predictedCar.stunTimer = v.stunTimer;
            this.predictedCar.lap = v.lap;
            this.predictedCar.checkpoint = v.checkpoint;
            this.predictedCar.rank = v.rank;
            this.predictedCar.finished = v.finished;
            this.predictedCar.finishTimeMs = v.finishTimeMs;
            this.predictedCar.boostPadTimer = v.boostPadTimer;
          }
        }
      }
    }

    this.snapshots.push({ time: performance.now(), vehicles: map });
    if (this.snapshots.length > 6) {
      this.snapshots.shift();
    }
  }

  onRaceEvent(ev: RaceEvent): void {
    if (ev.type === 'shockwave' && ev.x !== undefined && ev.y !== undefined && ev.z !== undefined) {
      this.powerUpSystem?.spawnShockwaveRing(ev.x, ev.y, ev.z);
      this.chaseCam.triggerShake(0.65);
    }
    if ((ev.type === 'emp_hit' || ev.type === 'ramp_launch') && ev.slot === this.localSlot) {
      this.chaseCam.triggerShake(ev.type === 'emp_hit' ? 0.85 : 0.3);
    }
  }

  getActiveVehiclesForMinimap(): VehicleNetState[] {
    if (this.snapshots.length === 0) return this.predictedCar ? [this.predictedCar] : [];
    const latest = this.snapshots[this.snapshots.length - 1];
    const list: VehicleNetState[] = [];
    for (const [slot, v] of latest.vehicles.entries()) {
      list.push(slot === this.localSlot && this.predictedCar ? this.predictedCar : v);
    }
    return list;
  }

  private getEffectiveInput(): { input: ControlInput; usingPhone: boolean } {
    const phoneActive =
      this.phoneInput !== null && performance.now() - this.phoneInputTimestamp < 800;
    const kb = this.readKeyboardInput();
    const kbActive =
      kb.steer !== 0 || kb.throttle !== 0 || kb.brake !== 0 || kb.boost || kb.usePowerUp;

    if (kbActive || !phoneActive || !this.phoneInput) {
      return { input: kb, usingPhone: false };
    }
    return { input: this.phoneInput, usingPhone: true };
  }

  private loop = (): void => {
    this.rafId = requestAnimationFrame(this.loop);
    const now = performance.now();
    const dt = Math.min(0.05, (now - this.lastFrameTime) / 1000);
    this.lastFrameTime = now;

    if (this.phase === 'lobby') {
      this.chaseCam.updateOrbitalPreview(this.trackData, this.rendererMgr.camera, dt);
      this.powerUpSystem?.syncState([], [], dt);
      this.rendererMgr.render(dt);
      return;
    }

    const { input, usingPhone } = this.getEffectiveInput();

    // Send keyboard input to server at 30Hz when not driven by phone
    if (this.phase === 'racing' && !usingPhone && this.onSendInput && now - this.lastInputSentAt >= 33) {
      this.lastInputSentAt = now;
      this.onSendInput(input);
    }

    // Local fixed-timestep prediction for local car
    if (this.phase === 'racing' && this.predictedCar) {
      this.physicsAccum += dt;
      while (this.physicsAccum >= FIXED_DT) {
        this.physicsAccum -= FIXED_DT;
        stepVehiclePhysics(
          this.predictedCar,
          input,
          this.trackData,
          FIXED_DT,
          this.totalLaps,
          this.elapsedMs
        );
      }
    }

    // Interpolate remote cars (~90ms render buffer)
    const renderTime = now - 90;
    let snapA: SnapshotSample | null = null;
    let snapB: SnapshotSample | null = null;
    for (let i = 0; i < this.snapshots.length; i++) {
      if (this.snapshots[i].time <= renderTime) snapA = this.snapshots[i];
      else {
        snapB = this.snapshots[i];
        break;
      }
    }
    if (!snapA && this.snapshots.length > 0) snapA = this.snapshots[0];

    for (const [slot, inst] of this.carVisuals.entries()) {
      let drawState: VehicleNetState | null = null;
      if (slot === this.localSlot && this.predictedCar) {
        drawState = this.predictedCar;
      } else if (snapA && snapB) {
        const a = snapA.vehicles.get(slot);
        const b = snapB.vehicles.get(slot);
        if (a && b) {
          const alpha = Math.max(0, Math.min(1, (renderTime - snapA.time) / Math.max(1, snapB.time - snapA.time)));
          drawState = {
            ...b,
            x: a.x + (b.x - a.x) * alpha,
            y: a.y + (b.y - a.y) * alpha,
            z: a.z + (b.z - a.z) * alpha,
            yaw: a.yaw + Math.atan2(Math.sin(b.yaw - a.yaw), Math.cos(b.yaw - a.yaw)) * alpha,
            pitch: a.pitch + (b.pitch - a.pitch) * alpha,
            roll: a.roll + (b.roll - a.roll) * alpha
          };
        } else {
          drawState = b ?? a ?? null;
        }
      } else if (snapA) {
        drawState = snapA.vehicles.get(slot) ?? null;
      }

      if (drawState) {
        const braking = slot === this.localSlot ? input.brake > 0.2 : drawState.drifting;
        this.carFactory.updateVisuals(inst, drawState, dt, braking);

        // Spawn pooled particles for boost flames / drift smoke
        if (this.powerUpSystem && drawState.boosting && Math.random() < 0.7) {
          const fx = Math.sin(drawState.yaw);
          const fz = Math.cos(drawState.yaw);
          this.powerUpSystem.spawnParticle(
            drawState.x - fx * 2.4 + (Math.random() - 0.5) * 0.7,
            drawState.y + 0.45,
            drawState.z - fz * 2.4 + (Math.random() - 0.5) * 0.7,
            -fx * 8,
            1.2,
            -fz * 8,
            '#38BDF8',
            0.28,
            0.85
          );
        } else if (this.powerUpSystem && drawState.drifting && Math.random() < 0.55) {
          this.powerUpSystem.spawnParticle(
            drawState.x + (Math.random() - 0.5) * 1.4,
            drawState.y + 0.2,
            drawState.z + (Math.random() - 0.5) * 1.4,
            (Math.random() - 0.5) * 3,
            1.8,
            (Math.random() - 0.5) * 3,
            '#A6ABB8',
            0.42,
            1.15
          );
        }
      }
    }

    const focusCar = this.predictedCar ?? this.localCar;
    if (focusCar) {
      this.chaseCam.updateChase(focusCar, this.rendererMgr.camera, dt);
      this.rendererMgr.updateSunFollow(focusCar.x, focusCar.z);
      if (this.onLocalTelemetry) {
        this.onLocalTelemetry(focusCar, usingPhone);
      }
    }

    this.powerUpSystem?.syncState(this.latestPowerUps, this.latestProjectiles, dt);
    this.rendererMgr.render(dt);
  };

  dispose(): void {
    cancelAnimationFrame(this.rafId);
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    this.clearCars();
    this.trackBuilder?.dispose();
    this.powerUpSystem?.dispose();
    this.carFactory.disposeShared();
    this.rendererMgr.dispose();
  }
}
