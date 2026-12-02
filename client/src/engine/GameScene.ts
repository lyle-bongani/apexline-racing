import * as THREE from 'three';
import {
  DEFAULT_INPUT,
  FIXED_DT,
  buildTrackGeometryData,
  createInitialVehicleState,
  sampleTrackAtS,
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
import { PerfMonitor } from './PerfMonitor.js';
import { PowerUpSystem } from './PowerUpSystem.js';
import { RendererManager } from './RendererManager.js';
import { TrackBuilder } from './TrackBuilder.js';

interface SnapshotSample {
  serverMs: number;
  recvTime: number;
  vehicles: Map<number, VehicleNetState>;
}

interface PendingInputFrame {
  seq: number;
  input: ControlInput;
}

const DRIFT_SPARK_COLORS = ['#2EE8FF', '#FF3B9A', '#FFB347'] as const;
const SKID_SPACING_SQ = 1.45 * 1.45;

export class GameScene {
  public readonly rendererMgr: RendererManager;
  public readonly perf: PerfMonitor;
  public readonly chaseCam = new ChaseCamera();
  public currentTrackId: TrackId = 'sunset-circuit';
  public trackData: TrackGeometryData;
  public desktopAutoGas = true;
  public pingMs = 40;

  private trackBuilder: TrackBuilder | null = null;
  private powerUpSystem: PowerUpSystem | null = null;
  private carFactory = new CarFactory();
  private carVisuals = new Map<number, CarVisualInstance>();
  private showroomCar: CarVisualInstance | null = null;
  private showroomCarState: VehicleNetState | null = null;
  private showroomColorOverride: string | null = null;
  private lastColorPickAt = 0;

  private phase: RacePhase = 'lobby';
  private localSlot = 0;
  private totalLaps = 3;
  private elapsedMs = 0;
  private phonePaired = false;

  private localCar: VehicleNetState | null = null;
  private predictedCar: VehicleNetState | null = null;
  private pendingInputs: PendingInputFrame[] = [];
  private visualErrX = 0;
  private visualErrY = 0;
  private visualErrZ = 0;

  private snapshots: SnapshotSample[] = [];
  private scratchStates = new Map<number, VehicleNetState>();
  private lastSkidPos = new Map<number, { x: number; z: number }>();
  private serverClockOffset: number | null = null;
  private latestPowerUps: PowerUpNodeState[] = [];
  private latestProjectiles: ProjectileState[] = [];

  private keyboardInput: ControlInput = { ...DEFAULT_INPUT };
  private phoneInput: ControlInput | null = null;
  private phoneInputTimestamp = 0;
  private keysDown = new Set<string>();
  private inputSeq = 0;
  private physicsAccum = 0;
  private lastFrameTime = performance.now();
  private lastHudUpdateAt = 0;
  private lastInputSentAt = 0;
  private lowFpsTimer = 0;
  private rafId = 0;
  private lobbySlotsRef: LobbyState['slots'] = [];

  public onLocalTelemetry?: (car: VehicleNetState, usingPhone: boolean, elapsedMs: number) => void;
  public onFrameJuice?: (
    dt: number,
    car: VehicleNetState | null,
    racing: boolean
  ) => { speedLinesMs: number; audioMs: number } | void;
  public onAutoQualityDrop?: (newPreset: QualityPreset, reason: string) => void;
  public onSendInput?: (input: ControlInput, tickInputs: ControlInput[]) => void;
  private outboundInputs: ControlInput[] = [];
  private lastPhoneActive = false;

  constructor(canvas: HTMLCanvasElement) {
    this.rendererMgr = new RendererManager(canvas);
    this.perf = new PerfMonitor(this.rendererMgr.renderer);
    this.trackData = buildTrackGeometryData(this.currentTrackId);
    this.loadTrack(this.currentTrackId);
    this.ensureShowroomCar();
    this.bindKeyboard();
    this.loop();
  }

  private bindKeyboard(): void {
    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    window.addEventListener('blur', this.clearKeys);
    document.addEventListener('visibilitychange', this.clearKeys);
  }

  private clearKeys = (): void => {
    this.keysDown.clear();
  };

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

  setAutoGas(on: boolean): void {
    this.desktopAutoGas = on;
  }

  private readKeyboardInput(): { input: ControlInput; kbActive: boolean } {
    const left = this.keysDown.has('ArrowLeft') || this.keysDown.has('KeyA') ? 1 : 0;
    const right = this.keysDown.has('ArrowRight') || this.keysDown.has('KeyD') ? 1 : 0;
    const up = this.keysDown.has('ArrowUp') || this.keysDown.has('KeyW') ? 1 : 0;
    const down = this.keysDown.has('ArrowDown') || this.keysDown.has('KeyS') ? 1 : 0;
    const boost = this.keysDown.has('Space');
    const usePowerUp = this.keyboardInput.usePowerUp;
    this.keyboardInput.usePowerUp = false;

    const steer = right - left;
    const kbActive = steer !== 0 || up !== 0 || down !== 0 || boost || usePowerUp;
    const throttle = down > 0 ? 0 : this.desktopAutoGas || up > 0 ? 1 : 0;

    return {
      kbActive,
      input: {
        seq: ++this.inputSeq,
        steer,
        throttle,
        brake: down,
        boost,
        usePowerUp,
        autoGas: this.desktopAutoGas,
        timestamp: Date.now()
      }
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
    // Real photographed sky + image-based lighting per track (CC0 Poly Haven HDRIs);
    // silently falls back to the procedural sky colour if the file is missing.
    if (this.rendererMgr.quality !== 'low') {
      void this.rendererMgr.setEnvironmentHDR(`/hdri/${trackId}.hdr`, { background: true });
    }

    this.trackBuilder = new TrackBuilder(this.trackData, this.rendererMgr.quality);
    this.rendererMgr.scene.add(this.trackBuilder.group);

    this.powerUpSystem = new PowerUpSystem(this.trackData);
    this.rendererMgr.scene.add(this.powerUpSystem.group);

    this.clearShowroomCar();
    if (this.phase === 'lobby') {
      this.ensureShowroomCar();
    }
  }

  setQuality(preset: QualityPreset): void {
    this.rendererMgr.applyQuality(preset);
    this.loadTrack(this.currentTrackId);
    this.perf.updateSessionMeta(preset, Math.max(1, this.carVisuals.size));
  }

  setShowroomColor(colorHex: string): void {
    this.showroomColorOverride = colorHex;
    this.lastColorPickAt = performance.now();
    if (this.showroomCar) {
      this.carFactory.setCarColor(this.showroomCar, colorHex);
    }
  }

  private ensureShowroomCar(): void {
    if (this.phase !== 'lobby' || this.showroomCar) return;

    const mySlot = this.lobbySlotsRef.find((s) => s.slot === this.localSlot);
    const defaultTrackColor =
      this.currentTrackId === 'neon-gridway'
        ? '#FF3B9A'
        : this.currentTrackId === 'apex-switchback'
          ? '#2EE8FF'
          : '#FFB347';
    const color = this.showroomColorOverride ?? mySlot?.color ?? defaultTrackColor;

    const sp = sampleTrackAtS(this.trackData, this.trackData.length - 14);
    const state = createInitialVehicleState(0, this.trackData);
    state.x = sp.x;
    state.y = sp.y;
    state.z = sp.z;
    state.yaw = Math.atan2(sp.tx, sp.tz);
    state.pitch = sp.slope;
    state.speed = 0;
    state.boosting = false;
    state.drifting = false;

    const inst = this.carFactory.createCar(0, 'HERO', color);
    inst.tagSprite.visible = false;
    this.rendererMgr.scene.add(inst.root);
    this.carFactory.updateVisuals(inst, state, 0.016, false);

    this.showroomCar = inst;
    this.showroomCarState = state;
  }

  private clearShowroomCar(): void {
    if (this.showroomCar) {
      this.rendererMgr.scene.remove(this.showroomCar.root);
      this.showroomCar.dispose();
      this.showroomCar = null;
    }
    this.showroomCarState = null;
  }

  syncLobby(lobby: LobbyState, localSlot: number): void {
    this.localSlot = localSlot;
    this.totalLaps = lobby.totalLaps;
    this.lobbySlotsRef = lobby.slots;
    const mySlot = lobby.slots.find((s) => s.slot === localSlot);
    this.phonePaired = Boolean(mySlot?.hasController);
    if (
      mySlot?.color &&
      (this.showroomColorOverride === null || performance.now() - this.lastColorPickAt > 600)
    ) {
      if (this.showroomColorOverride !== mySlot.color) {
        this.showroomColorOverride = mySlot.color;
        if (this.showroomCar) {
          this.carFactory.setCarColor(this.showroomCar, mySlot.color);
        }
      }
    }

    if (lobby.trackId !== this.currentTrackId) {
      this.loadTrack(lobby.trackId);
    }
    if (lobby.phase === 'lobby') {
      this.phase = 'lobby';
      this.perf.stopRaceSession();
      this.lowFpsTimer = 0;
      this.clearCars();
      this.ensureShowroomCar();
      this.trackBuilder?.setStartLights('idle');
    } else if (lobby.phase === 'racing') {
      this.clearShowroomCar();
      this.phase = 'racing';
      if (!this.perf.isRecording()) {
        this.perf.startRaceSession(this.currentTrackId, this.rendererMgr.quality, lobby.slots.length);
      }
    } else if (lobby.phase === 'countdown') {
      this.clearShowroomCar();
      this.phase = 'countdown';
    }
  }

  private ensureCars(vehicles: VehicleNetState[]): void {
    const activeSlots = new Set(vehicles.map((v) => v.slot));
    for (const [slot, inst] of this.carVisuals.entries()) {
      if (!activeSlots.has(slot)) {
        this.rendererMgr.scene.remove(inst.root);
        inst.dispose();
        this.carVisuals.delete(slot);
        this.scratchStates.delete(slot);
        this.lastSkidPos.delete(slot);
      }
    }

    for (const v of vehicles) {
      if (!this.carVisuals.has(v.slot)) {
        const slotInfo = this.lobbySlotsRef.find((s) => s.slot === v.slot);
        const carColor =
          v.slot === this.localSlot
            ? (this.showroomColorOverride ?? slotInfo?.color ?? '#E5A93C')
            : (slotInfo?.color ?? '#E5A93C');
        const inst = this.carFactory.createCar(
          v.slot,
          slotInfo?.name ?? `P${v.slot + 1}`,
          carColor
        );
        this.rendererMgr.scene.add(inst.root);
        this.carVisuals.set(v.slot, inst);
        this.scratchStates.set(v.slot, { ...v });
      }
    }
  }

  private clearCars(): void {
    for (const inst of this.carVisuals.values()) {
      this.rendererMgr.scene.remove(inst.root);
      inst.dispose();
    }
    this.carVisuals.clear();
    this.scratchStates.clear();
    this.lastSkidPos.clear();
    this.snapshots = [];
    this.pendingInputs = [];
    this.serverClockOffset = null;
    this.predictedCar = null;
    this.localCar = null;
    this.visualErrX = 0;
    this.visualErrY = 0;
    this.visualErrZ = 0;
  }

  setCountdownLight(seconds: number): void {
    this.trackBuilder?.setStartLights(
      seconds >= 3 ? 3 : seconds === 2 ? 2 : seconds === 1 ? 1 : 0
    );
  }

  onCountdown(vehicles: VehicleNetState[], trackId: TrackId, totalLaps: number): void {
    this.clearShowroomCar();
    if (trackId !== this.currentTrackId) {
      this.loadTrack(trackId);
    }
    this.totalLaps = totalLaps;
    this.phase = 'countdown';
    this.lowFpsTimer = 0;
    this.snapshots = [];
    this.pendingInputs = [];
    this.lastSkidPos.clear();
    this.serverClockOffset = null;
    this.visualErrX = 0;
    this.visualErrY = 0;
    this.visualErrZ = 0;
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
    this.clearShowroomCar();
    this.phase = 'racing';
    this.lastFrameTime = performance.now();
    this.perf.startRaceSession(
      this.currentTrackId,
      this.rendererMgr.quality,
      Math.max(1, this.carVisuals.size)
    );
  }

  setFinishedPhase(): void {
    this.phase = 'finished';
    this.perf.stopRaceSession();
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

    const recvTime = performance.now();
    const measuredOffset = recvTime - elapsedMs;
    if (this.serverClockOffset === null) {
      this.serverClockOffset = measuredOffset;
    } else {
      // Smoothly track clock drift while filtering out jitter spikes
      const diff = measuredOffset - this.serverClockOffset;
      this.serverClockOffset += diff * (diff < 0 ? 0.2 : 0.08);
    }

    const map = new Map<number, VehicleNetState>();
    let localErrDist = 0;
    for (const v of vehicles) {
      map.set(v.slot, v);
      if (v.slot === this.localSlot) {
        this.localCar = v;
        if (!this.predictedCar || this.lastPhoneActive) {
          // Phone is driving (no local prediction): keep the predicted car parked on the
          // authoritative state so switching back to keyboard never teleports.
          this.predictedCar = { ...v };
          this.pendingInputs = [];
          this.visualErrX = 0;
          this.visualErrY = 0;
          this.visualErrZ = 0;
        } else {
          // Sequence-based reconciliation: replay unacknowledged local inputs over server state
          while (this.pendingInputs.length > 0 && this.pendingInputs[0].seq <= v.lastInputSeq) {
            this.pendingInputs.shift();
          }

          const prevX = this.predictedCar.x + this.visualErrX;
          const prevY = this.predictedCar.y + this.visualErrY;
          const prevZ = this.predictedCar.z + this.visualErrZ;

          const reconciled: VehicleNetState = { ...v };
          for (let i = 0; i < this.pendingInputs.length; i++) {
            stepVehiclePhysics(
              reconciled,
              this.pendingInputs[i].input,
              this.trackData,
              FIXED_DT,
              this.totalLaps,
              elapsedMs,
              1.0,
              v.drafting ?? false
            );
          }
          reconciled.drafting = v.drafting ?? false;

          const dx = prevX - reconciled.x;
          const dy = prevY - reconciled.y;
          const dz = prevZ - reconciled.z;
          const errDist = Math.hypot(dx, dz);
          localErrDist = errDist;

          if (errDist < 16) {
            // Absorb small residual divergence into visual error offset (zero snap!)
            const clampScale = errDist > 4 ? 4 / errDist : 1;
            this.visualErrX = dx * clampScale;
            this.visualErrY = Math.max(-2, Math.min(2, dy));
            this.visualErrZ = dz * clampScale;
          } else {
            this.visualErrX = 0;
            this.visualErrY = 0;
            this.visualErrZ = 0;
          }
          this.predictedCar = reconciled;
        }
      }
    }

    this.perf.recordNetSnapshot(recvTime, this.pingMs, localErrDist);

    this.snapshots.push({ serverMs: elapsedMs, recvTime, vehicles: map });
    if (this.snapshots.length > 14) {
      this.snapshots.shift();
    }
  }

  onRaceEvent(ev: RaceEvent): void {
    if (ev.type === 'shockwave') {
      if (ev.x !== undefined && ev.y !== undefined && ev.z !== undefined) {
        this.powerUpSystem?.spawnShockwaveRing(ev.x, ev.y, ev.z);
        this.powerUpSystem?.spawnExplosion(ev.x, ev.y, ev.z, '#FF3B9A');
      }
      this.chaseCam.triggerShake(0.85);
    } else if (ev.type === 'emp_hit') {
      if (ev.x !== undefined && ev.y !== undefined && ev.z !== undefined) {
        this.powerUpSystem?.spawnExplosion(ev.x, ev.y, ev.z, '#2EE8FF');
      }
      if (ev.slot === this.localSlot) {
        this.chaseCam.triggerShake(0.95);
      }
    } else if (ev.type === 'shield_block') {
      if (ev.x !== undefined && ev.y !== undefined && ev.z !== undefined) {
        this.powerUpSystem?.spawnExplosion(ev.x, ev.y, ev.z, '#34D399');
      }
    } else if (ev.type === 'powerup_pickup') {
      if (ev.x !== undefined && ev.y !== undefined && ev.z !== undefined && this.powerUpSystem) {
        let color = '#FFB347';
        if (ev.powerUp === 'emp') color = '#2EE8FF';
        else if (ev.powerUp === 'shield') color = '#34D399';
        else if (ev.powerUp === 'shockwave') color = '#FF3B9A';
        for (let i = 0; i < 12; i++) {
          const ang = (i / 12) * Math.PI * 2 + (Math.random() - 0.5) * 0.35;
          const spd = 6 + Math.random() * 6;
          this.powerUpSystem.spawnParticle(
            ev.x,
            ev.y + 0.6,
            ev.z,
            Math.cos(ang) * spd,
            3.5 + Math.random() * 4.5,
            Math.sin(ang) * spd,
            color,
            0.35 + Math.random() * 0.15,
            0.95
          );
        }
      }
    } else if (ev.type === 'ramp_launch' && ev.slot === this.localSlot) {
      this.chaseCam.triggerShake(0.30);
    }
  }

  getActiveVehiclesForMinimap(): VehicleNetState[] {
    if (this.snapshots.length === 0) return this.predictedCar ? [this.predictedCar] : [];
    const latest = this.snapshots[this.snapshots.length - 1];
    const list: VehicleNetState[] = [];
    for (const [slot, v] of latest.vehicles.entries()) {
      list.push(slot === this.localSlot && !this.phonePaired && this.predictedCar ? this.predictedCar : v);
    }
    return list;
  }

  private sampleInterpolatedCar(slot: number, targetServerMs: number): VehicleNetState | null {
    if (this.snapshots.length === 0) return null;

    let snapA: SnapshotSample | null = null;
    let snapB: SnapshotSample | null = null;
    for (let i = 0; i < this.snapshots.length; i++) {
      if (this.snapshots[i].serverMs <= targetServerMs) {
        snapA = this.snapshots[i];
      } else {
        snapB = this.snapshots[i];
        break;
      }
    }

    let scratch = this.scratchStates.get(slot);
    if (!scratch) return null;

    if (snapA && snapB) {
      const a = snapA.vehicles.get(slot);
      const b = snapB.vehicles.get(slot);
      if (a && b) {
        const span = Math.max(1, snapB.serverMs - snapA.serverMs);
        const alpha = Math.max(0, Math.min(1, (targetServerMs - snapA.serverMs) / span));
        Object.assign(scratch, b);
        scratch.x = a.x + (b.x - a.x) * alpha;
        scratch.y = a.y + (b.y - a.y) * alpha;
        scratch.z = a.z + (b.z - a.z) * alpha;
        scratch.yaw = a.yaw + Math.atan2(Math.sin(b.yaw - a.yaw), Math.cos(b.yaw - a.yaw)) * alpha;
        scratch.pitch = a.pitch + (b.pitch - a.pitch) * alpha;
        scratch.roll = a.roll + (b.roll - a.roll) * alpha;
        scratch.speed = a.speed + (b.speed - a.speed) * alpha;
        return scratch;
      }
      if (b) {
        Object.assign(scratch, b);
        return scratch;
      }
      if (a) {
        Object.assign(scratch, a);
        return scratch;
      }
    }

    const latest = snapA ?? this.snapshots[this.snapshots.length - 1];
    const lastState = latest.vehicles.get(slot);
    if (!lastState) return null;

    // Bounded short velocity extrapolation (<= 120ms) prevents freezes on packet jitter
    const extrapSec = Math.max(0, Math.min(0.12, (targetServerMs - latest.serverMs) / 1000));
    Object.assign(scratch, lastState);
    scratch.x += lastState.vx * extrapSec;
    scratch.z += lastState.vz * extrapSec;
    return scratch;
  }

  private loop = (): void => {
    this.rafId = requestAnimationFrame(this.loop);
    const now = performance.now();
    const rawFrameMs = Math.max(0.5, now - this.lastFrameTime);
    const dt = Math.min(0.05, rawFrameMs / 1000);
    this.lastFrameTime = now;

    if (this.phase === 'lobby') {
      const r0 = performance.now();
      if (this.showroomCar && this.showroomCarState) {
        this.carFactory.updateVisuals(this.showroomCar, this.showroomCarState, dt, false);
      }
      this.chaseCam.updateOrbitalPreview(
        this.trackData,
        this.rendererMgr.camera,
        dt,
        this.showroomCarState
      );
      this.powerUpSystem?.syncState([], [], dt);
      this.onFrameJuice?.(dt, null, false);
      this.rendererMgr.render(dt);
      const rMs = performance.now() - r0;
      this.perf.recordFrame(rawFrameMs, 0, rMs, 0, 0, 0, 0);
      return;
    }

    const { input: kbInput, kbActive } = this.readKeyboardInput();
    const phoneActive = this.phonePaired && !kbActive;
    if (phoneActive !== this.lastPhoneActive) {
      this.physicsAccum = 0;
      this.outboundInputs = [];
    }
    this.lastPhoneActive = phoneActive;
    const activeInput =
      phoneActive && this.phoneInput && now - this.phoneInputTimestamp < 2000
        ? this.phoneInput
        : kbInput;

    // Client-side fixed-timestep prediction only when driving on desktop keyboard
    const physStart = performance.now();
    if (this.phase === 'racing' && !phoneActive && this.predictedCar) {
      // Advance prediction on real elapsed time (not the 50ms-clamped render dt) so the
      // client never falls behind the server's real-time simulation when FPS dips.
      this.physicsAccum = Math.min(this.physicsAccum + rawFrameMs / 1000, FIXED_DT * 15);
      let lastSteppedSeq = kbInput.seq;
      if (kbInput.usePowerUp && this.physicsAccum < FIXED_DT) {
        // No physics tick this frame: carry the power-up press into the next one
        this.keyboardInput.usePowerUp = true;
      }
      while (this.physicsAccum >= FIXED_DT) {
        this.physicsAccum -= FIXED_DT;
        const stepIn: ControlInput = { ...kbInput, seq: ++this.inputSeq };
        lastSteppedSeq = stepIn.seq;
        stepVehiclePhysics(
          this.predictedCar,
          stepIn,
          this.trackData,
          FIXED_DT,
          this.totalLaps,
          this.elapsedMs,
          1.0,
          this.localCar?.drafting ?? false
        );
        this.pendingInputs.push({ seq: stepIn.seq, input: stepIn });
        if (this.pendingInputs.length > 120) {
          this.pendingInputs.shift();
        }
        this.outboundInputs.push(stepIn);
        if (this.outboundInputs.length > 12) this.outboundInputs.shift();
      }
      // Transmit every predicted tick-input in 30Hz batches (or immediately on power-up)
      if (
        this.onSendInput &&
        this.outboundInputs.length > 0 &&
        (now - this.lastInputSentAt >= 33 || kbInput.usePowerUp)
      ) {
        this.lastInputSentAt = now;
        this.onSendInput({ ...kbInput, seq: lastSteppedSeq }, this.outboundInputs);
        this.outboundInputs = [];
      }
    }
    const physicsMs = performance.now() - physStart;

    // Smoothly decay visual reconciliation error
    const errDecay = Math.exp(-11 * dt);
    this.visualErrX *= errDecay;
    this.visualErrY *= errDecay;
    this.visualErrZ *= errDecay;

    // Adaptive interpolation timestamp based on server clock & RTT
    const interpDelayMs = Math.max(85, Math.min(180, this.pingMs * 0.45 + 75));
    const targetServerMs =
      this.serverClockOffset !== null ? now - this.serverClockOffset - interpDelayMs : this.elapsedMs;

    let focusCar: VehicleNetState | null = null;

    for (const [slot, inst] of this.carVisuals.entries()) {
      inst.tagSprite.visible = slot !== this.localSlot;
      let drawState: VehicleNetState | null = null;

      if (slot === this.localSlot && !phoneActive && this.predictedCar) {
        let scratch = this.scratchStates.get(slot);
        if (!scratch) {
          scratch = { ...this.predictedCar };
          this.scratchStates.set(slot, scratch);
        } else {
          Object.assign(scratch, this.predictedCar);
        }
        scratch.x += this.visualErrX;
        scratch.y += this.visualErrY;
        scratch.z += this.visualErrZ;
        if (this.localCar) {
          scratch.drafting = this.localCar.drafting;
        }
        drawState = scratch;
      } else {
        drawState = this.sampleInterpolatedCar(slot, targetServerMs);
        if (!drawState && slot === this.localSlot) {
          drawState = this.predictedCar ?? this.localCar;
        }
      }

      if (drawState) {
        if (slot === this.localSlot) focusCar = drawState;
        const braking = slot === this.localSlot ? activeInput.brake > 0.2 : drawState.drifting;
        this.carFactory.updateVisuals(inst, drawState, dt, braking);

        if (this.powerUpSystem && drawState.boosting && Math.random() < 0.7) {
          const fx = Math.sin(drawState.yaw);
          const fz = Math.cos(drawState.yaw);
          const rx = fz;
          const rz = -fx;
          const side = Math.random() < 0.5 ? -0.42 : 0.42;
          const sparkSpeed = 10 + Math.random() * 4;
          const sparkColor = Math.random() < 0.65 ? '#2EE8FF' : '#FFB347';
          this.powerUpSystem.spawnParticle(
            drawState.x - fx * 2.4 + rx * side + (Math.random() - 0.5) * 0.25,
            drawState.y + 0.42,
            drawState.z - fz * 2.4 + rz * side + (Math.random() - 0.5) * 0.25,
            -fx * sparkSpeed + (Math.random() - 0.5) * 1.4,
            0.8 + Math.random() * 1.2,
            -fz * sparkSpeed + (Math.random() - 0.5) * 1.4,
            sparkColor,
            0.22 + Math.random() * 0.1,
            0.78
          );
        } else if (this.powerUpSystem && drawState.drifting && Math.random() < 0.55) {
          const fx = Math.sin(drawState.yaw);
          const fz = Math.cos(drawState.yaw);
          const rearX = drawState.x - fx * 1.45 + (Math.random() - 0.5) * 1.4;
          const rearZ = drawState.z - fz * 1.45 + (Math.random() - 0.5) * 1.4;
          this.powerUpSystem.spawnParticle(
            rearX,
            drawState.y + 0.2,
            rearZ,
            (Math.random() - 0.5) * 3,
            1.8,
            (Math.random() - 0.5) * 3,
            '#B6C0D4',
            0.4,
            1.1
          );
        } else if (this.powerUpSystem && drawState.drafting && Math.random() < 0.65) {
          const fx = Math.sin(drawState.yaw);
          const fz = Math.cos(drawState.yaw);
          const rx = -fz;
          const rz = fx;
          const side = Math.random() < 0.5 ? -0.96 : 0.96;
          this.powerUpSystem.spawnParticle(
            drawState.x + fx * 2.1 + rx * side,
            drawState.y + 0.55 + Math.random() * 0.35,
            drawState.z + fz * 2.1 + rz * side,
            -fx * 24 + (Math.random() - 0.5) * 1.4,
            0.25 + Math.random() * 0.6,
            -fz * 24 + (Math.random() - 0.5) * 1.4,
            '#7CEEFF',
            0.18 + Math.random() * 0.08,
            0.85
          );
        }

        if (this.powerUpSystem && drawState.grounded && drawState.drifting && drawState.speed > 25) {
          const fx = Math.sin(drawState.yaw);
          const fz = Math.cos(drawState.yaw);
          const rx = -fz;
          const rz = fx;
          const rearDist = -1.45;
          const halfTrack = 0.85;
          const rearX = drawState.x + fx * rearDist;
          const rearZ = drawState.z + fz * rearDist;

          let last = this.lastSkidPos.get(slot);
          if (!last) {
            last = { x: rearX, z: rearZ };
            this.lastSkidPos.set(slot, last);
            this.powerUpSystem.spawnSkidMark(
              rearX + rx * halfTrack,
              drawState.y,
              rearZ + rz * halfTrack,
              drawState.yaw
            );
            this.powerUpSystem.spawnSkidMark(
              rearX - rx * halfTrack,
              drawState.y,
              rearZ - rz * halfTrack,
              drawState.yaw
            );
          } else {
            const dx = rearX - last.x;
            const dz = rearZ - last.z;
            if (dx * dx + dz * dz >= SKID_SPACING_SQ) {
              last.x = rearX;
              last.z = rearZ;
              this.powerUpSystem.spawnSkidMark(
                rearX + rx * halfTrack,
                drawState.y,
                rearZ + rz * halfTrack,
                drawState.yaw
              );
              this.powerUpSystem.spawnSkidMark(
                rearX - rx * halfTrack,
                drawState.y,
                rearZ - rz * halfTrack,
                drawState.yaw
              );
            }
          }

          if (Math.random() < 0.35) {
            const side = Math.random() < 0.5 ? halfTrack : -halfTrack;
            const sparkColor = DRIFT_SPARK_COLORS[(Math.random() * 3) | 0];
            this.powerUpSystem.spawnParticle(
              rearX + rx * side,
              drawState.y + 0.16,
              rearZ + rz * side,
              -fx * (6 + Math.random() * 5) + (Math.random() - 0.5) * 3.5,
              1.8 + Math.random() * 2.6,
              -fz * (6 + Math.random() * 5) + (Math.random() - 0.5) * 3.5,
              sparkColor,
              0.2 + Math.random() * 0.1,
              0.68
            );
          }
        }
      }
    }

    let hudMs = 0;
    if (!focusCar) focusCar = this.predictedCar ?? this.localCar;
    if (focusCar) {
      this.chaseCam.updateChase(focusCar, this.rendererMgr.camera, dt);
      this.rendererMgr.updateSunFollow(focusCar.x, focusCar.z);
      if (this.onLocalTelemetry && now - this.lastHudUpdateAt >= 66) {
        this.lastHudUpdateAt = now;
        const h0 = performance.now();
        this.onLocalTelemetry(focusCar, phoneActive, this.elapsedMs);
        hudMs = performance.now() - h0;
      }
    }

    const juice = this.onFrameJuice?.(dt, focusCar, this.phase === 'racing');
    const speedLinesMs = juice ? juice.speedLinesMs : 0;
    const audioMs = juice ? juice.audioMs : 0;

    const r0 = performance.now();
    this.powerUpSystem?.syncState(this.latestPowerUps, this.latestProjectiles, dt);
    this.rendererMgr.render(dt);
    const renderMs = performance.now() - r0;

    const speedKmh = focusCar ? focusCar.speed * 3.6 : 0;
    if (document.visibilityState === 'visible') {
      this.perf.recordFrame(rawFrameMs, physicsMs, renderMs, speedLinesMs, hudMs, audioMs, speedKmh);
    }

    // Gentle Auto-FPS Watchdog during active racing.
    // Dynamic resolution absorbs GPU load first; only drop a preset once render scale is exhausted
    // (or the frame rate is catastrophically low for several seconds).
    if (this.phase === 'racing' && this.rendererMgr.quality !== 'low') {
      const fps = this.rendererMgr.fps;
      const scaleExhausted = this.rendererMgr.isRenderScaleAtMin();
      const starving = scaleExhausted && fps < 40;
      const severe = fps < 20;
      if (starving || severe) {
        this.lowFpsTimer += dt;
        if (this.lowFpsTimer >= (severe ? 5 : 6)) {
          this.lowFpsTimer = 0;
          const nextQuality: QualityPreset = this.rendererMgr.quality === 'high' ? 'medium' : 'low';
          this.setQuality(nextQuality);
          this.onAutoQualityDrop?.(nextQuality, 'Low FPS detected');
        }
      } else {
        this.lowFpsTimer = Math.max(0, this.lowFpsTimer - dt * 0.5);
      }
    }
  };

  dispose(): void {
    cancelAnimationFrame(this.rafId);
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    window.removeEventListener('blur', this.clearKeys);
    document.removeEventListener('visibilitychange', this.clearKeys);
    this.clearShowroomCar();
    this.clearCars();
    this.trackBuilder?.dispose();
    this.powerUpSystem?.dispose();
    this.carFactory.disposeShared();
    this.rendererMgr.dispose();
  }
}
