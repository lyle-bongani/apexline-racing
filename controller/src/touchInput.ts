import type { ControlInput } from '@apexline/shared';
import { haptics } from './haptics.js';
import type { SwipeCanvas } from './swipeCanvas.js';

interface TrackedPointer {
  id: number;
  side: 'left' | 'right';
  anchorX: number;
  anchorY: number;
  anchorTime: number;
  prevY: number;
  gesture: 'none' | 'boost' | 'brake';
}

export type SteerSensitivity = 'low' | 'med' | 'high';

const SENSITIVITY_SCALE: Record<SteerSensitivity, number> = {
  low: 0.55,
  med: 0.78,
  high: 1.0
};

export interface TouchInputVisualState {
  steerLeft: boolean;
  steerRight: boolean;
  boosting: boolean;
  braking: boolean;
  autoGas: boolean;
}

export class TouchInputManager {
  private pointers = new Map<number, TrackedPointer>();
  private seq = 0;
  private boostPulseUntil = 0;
  private pendingPowerUp = false;
  public autoGas = true;
  public sensitivity: SteerSensitivity = 'med';

  private lastStateKey = '';

  public onInputChange?: (input: ControlInput, visual: TouchInputVisualState) => void;

  constructor(
    private surfaceEl: HTMLElement,
    private swipeCanvas: SwipeCanvas
  ) {
    try {
      const saved = localStorage.getItem('apex_steer_sens');
      if (saved === 'low' || saved === 'med' || saved === 'high') {
        this.sensitivity = saved;
      }
    } catch {
      // ignore storage restrictions
    }
    this.surfaceEl.addEventListener('pointerdown', this.onPointerDown);
    this.surfaceEl.addEventListener('pointermove', this.onPointerMove);
    this.surfaceEl.addEventListener('pointerup', this.onPointerUp);
    this.surfaceEl.addEventListener('pointercancel', this.onPointerUp);
    this.surfaceEl.addEventListener('contextmenu', this.preventDefault);
  }

  private preventDefault = (e: Event): void => {
    e.preventDefault();
  };

  triggerPowerUp(): void {
    this.pendingPowerUp = true;
    haptics.powerUpFire();
    this.emitNow(true);
  }

  toggleAutoGas(): boolean {
    this.autoGas = !this.autoGas;
    this.emitNow(true);
    return this.autoGas;
  }

  cycleSensitivity(): SteerSensitivity {
    const order: SteerSensitivity[] = ['low', 'med', 'high'];
    const idx = order.indexOf(this.sensitivity);
    this.sensitivity = order[(idx + 1) % order.length];
    try {
      localStorage.setItem('apex_steer_sens', this.sensitivity);
    } catch {
      // ignore storage restrictions
    }
    this.emitNow(true);
    return this.sensitivity;
  }

  private onPointerDown = (e: PointerEvent): void => {
    if ((e.target as HTMLElement)?.closest('[data-no-steer="true"]')) return;
    e.preventDefault();
    try {
      this.surfaceEl.setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture unavailable
    }

    const now = performance.now();
    const side = e.clientX < window.innerWidth * 0.5 ? 'left' : 'right';
    this.pointers.set(e.pointerId, {
      id: e.pointerId,
      side,
      anchorX: e.clientX,
      anchorY: e.clientY,
      anchorTime: now,
      prevY: e.clientY,
      gesture: 'none'
    });

    haptics.steerTap();
    this.swipeCanvas.spawnPoint(e.clientX, e.clientY, '#38BDF8', 18, 0.35);
    this.emitNow(false);
  };

  private onPointerMove = (e: PointerEvent): void => {
    const ptr = this.pointers.get(e.pointerId);
    if (!ptr) return;
    e.preventDefault();

    const now = performance.now();
    const stepDy = e.clientY - ptr.prevY;
    ptr.prevY = e.clientY;

    // Rolling swipe anchor: reset if paused >320ms or reversing vertical direction
    if (now - ptr.anchorTime > 320 || (Math.abs(stepDy) > 3 && Math.sign(stepDy) !== Math.sign(e.clientY - ptr.anchorY))) {
      ptr.anchorX = e.clientX;
      ptr.anchorY = e.clientY;
      ptr.anchorTime = now;
    }

    const dx = e.clientX - ptr.anchorX;
    const dy = e.clientY - ptr.anchorY;
    const isVerticalSwipe = Math.abs(dy) > Math.abs(dx) * 1.35;

    if (isVerticalSwipe && dy <= -58) {
      if (ptr.gesture === 'brake') {
        ptr.gesture = 'none';
        ptr.anchorX = e.clientX;
        ptr.anchorY = e.clientY;
        ptr.anchorTime = now;
      } else if (ptr.gesture !== 'boost') {
        ptr.gesture = 'boost';
        this.boostPulseUntil = now + 900;
        ptr.anchorX = e.clientX;
        ptr.anchorY = e.clientY;
        ptr.anchorTime = now;
        haptics.boost();
      }
    } else if (isVerticalSwipe && dy >= 58 && ptr.gesture !== 'brake') {
      ptr.gesture = 'brake';
      this.boostPulseUntil = 0;
      ptr.anchorX = e.clientX;
      ptr.anchorY = e.clientY;
      ptr.anchorTime = now;
      haptics.brake();
    }

    const color =
      ptr.gesture === 'boost'
        ? '#E5A93C'
        : ptr.gesture === 'brake'
          ? '#E85D6C'
          : '#38BDF8';
    this.swipeCanvas.spawnPoint(e.clientX, e.clientY, color, 11, 0.28);
    this.emitNow(false);
  };

  private onPointerUp = (e: PointerEvent): void => {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.delete(e.pointerId);
    this.emitNow(false);
  };

  getSnapshot(): { input: ControlInput; visual: TouchInputVisualState } {
    let steerLeft = false;
    let steerRight = false;
    let heldBoost = false;
    let heldBrake = false;

    for (const ptr of this.pointers.values()) {
      if (ptr.side === 'left') steerLeft = true;
      if (ptr.side === 'right') steerRight = true;
      if (ptr.gesture === 'boost') heldBoost = true;
      if (ptr.gesture === 'brake') heldBrake = true;
    }

    const boostActive = heldBoost || performance.now() < this.boostPulseUntil;
    const rawSteer = (steerRight ? 1 : 0) - (steerLeft ? 1 : 0);
    const steer = Math.max(-1, Math.min(1, rawSteer * SENSITIVITY_SCALE[this.sensitivity]));
    const brake = heldBrake ? 1 : 0;
    // NFS: No Limits style — keep throttle energized with autoGas (even when initiating drift!)
    const throttle = this.autoGas || boostActive ? 1 : 0;

    const usePowerUp = this.pendingPowerUp;
    this.pendingPowerUp = false;

    return {
      input: {
        seq: ++this.seq,
        steer,
        throttle,
        brake,
        boost: boostActive,
        usePowerUp,
        autoGas: this.autoGas,
        timestamp: Date.now()
      },
      visual: {
        steerLeft,
        steerRight,
        boosting: boostActive,
        braking: brake > 0,
        autoGas: this.autoGas
      }
    };
  }

  private emitNow(force: boolean): void {
    if (!this.onInputChange) return;
    const snap = this.getSnapshot();
    const key = `${snap.visual.steerLeft}|${snap.visual.steerRight}|${snap.visual.boosting}|${snap.visual.braking}|${snap.visual.autoGas}|${this.sensitivity}|${snap.input.usePowerUp}`;
    if (force || key !== this.lastStateKey) {
      this.lastStateKey = key;
      this.onInputChange(snap.input, snap.visual);
    }
  }

  dispose(): void {
    this.pointers.clear();
    this.boostPulseUntil = 0;
    this.surfaceEl.removeEventListener('pointerdown', this.onPointerDown);
    this.surfaceEl.removeEventListener('pointermove', this.onPointerMove);
    this.surfaceEl.removeEventListener('pointerup', this.onPointerUp);
    this.surfaceEl.removeEventListener('pointercancel', this.onPointerUp);
    this.surfaceEl.removeEventListener('contextmenu', this.preventDefault);
  }
}
