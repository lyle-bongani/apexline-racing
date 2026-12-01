import type { ControlInput } from '@apexline/shared';
import { haptics } from './haptics.js';
import type { SwipeCanvas } from './swipeCanvas.js';

interface TrackedPointer {
  id: number;
  side: 'left' | 'right';
  startX: number;
  startY: number;
  startTime: number;
  lastX: number;
  lastY: number;
  gesture: 'none' | 'boost' | 'brake';
}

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

  public onInputChange?: (input: ControlInput, visual: TouchInputVisualState) => void;

  constructor(
    private surfaceEl: HTMLElement,
    private swipeCanvas: SwipeCanvas
  ) {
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
    this.emitNow();
  }

  toggleAutoGas(): boolean {
    this.autoGas = !this.autoGas;
    this.emitNow();
    return this.autoGas;
  }

  private onPointerDown = (e: PointerEvent): void => {
    if ((e.target as HTMLElement)?.closest('[data-no-steer="true"]')) return;
    e.preventDefault();
    try {
      this.surfaceEl.setPointerCapture(e.pointerId);
    } catch {
      // ignore if capture unavailable
    }

    const side = e.clientX < window.innerWidth * 0.5 ? 'left' : 'right';
    this.pointers.set(e.pointerId, {
      id: e.pointerId,
      side,
      startX: e.clientX,
      startY: e.clientY,
      startTime: performance.now(),
      lastX: e.clientX,
      lastY: e.clientY,
      gesture: 'none'
    });

    haptics.steerTap();
    this.swipeCanvas.spawnPoint(e.clientX, e.clientY, '#38BDF8', 18, 0.35);
    this.emitNow();
  };

  private onPointerMove = (e: PointerEvent): void => {
    const ptr = this.pointers.get(e.pointerId);
    if (!ptr) return;
    e.preventDefault();

    ptr.lastX = e.clientX;
    ptr.lastY = e.clientY;
    const dy = e.clientY - ptr.startY;
    const elapsed = performance.now() - ptr.startTime;

    if (ptr.gesture === 'none' && elapsed < 420) {
      if (dy <= -34) {
        ptr.gesture = 'boost';
        this.boostPulseUntil = performance.now() + 550;
        haptics.boost();
      } else if (dy >= 34) {
        ptr.gesture = 'brake';
        haptics.brake();
      }
    }

    const color =
      ptr.gesture === 'boost'
        ? '#E5A93C'
        : ptr.gesture === 'brake'
          ? '#E85D6C'
          : '#38BDF8';
    this.swipeCanvas.spawnPoint(e.clientX, e.clientY, color, 11, 0.28);
    this.emitNow();
  };

  private onPointerUp = (e: PointerEvent): void => {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.delete(e.pointerId);
    this.emitNow();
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
    const steer = (steerRight ? 1 : 0) - (steerLeft ? 1 : 0);
    const brake = heldBrake ? 1 : 0;
    const throttle = brake > 0 ? 0 : this.autoGas || boostActive ? 1 : 0;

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

  private emitNow(): void {
    if (!this.onInputChange) return;
    const snap = this.getSnapshot();
    this.onInputChange(snap.input, snap.visual);
  }

  dispose(): void {
    this.surfaceEl.removeEventListener('pointerdown', this.onPointerDown);
    this.surfaceEl.removeEventListener('pointermove', this.onPointerMove);
    this.surfaceEl.removeEventListener('pointerup', this.onPointerUp);
    this.surfaceEl.removeEventListener('pointercancel', this.onPointerUp);
    this.surfaceEl.removeEventListener('contextmenu', this.preventDefault);
  }
}
