interface StreakEntry {
  dirX: number;
  dirY: number;
  absDirX: number;
  absDirY: number;
  speedMul: number;
  lengthMul: number;
  offset: number;
}

const STREAK_COUNT = 26;
/** Canvas is rendered at reduced resolution and CSS-upscaled: cheaper and softens streaks like motion blur. */
const RES_SCALE = 0.5;
/** km/h where high-speed streaks begin to fade in (shared MAX_SPEED 78 m/s ~ 281 km/h). */
const STREAK_START_KMH = 175;
const STREAK_FULL_KMH = 245;
const COLOR_SHIELD = '#34D399';
const COLOR_STUN_ROSE = '#E85D6C';
const COLOR_STUN_CYAN = '#38BDF8';

/**
 * Subtle cinematic screen-space speed overlay: thin, soft, peripheral streaks that only appear near
 * top speed or on boost, plus a faint speed vignette and restrained state edge-glows.
 */
export class SpeedLinesOverlay {
  public readonly el: HTMLCanvasElement;
  public enabled = true;

  private readonly ctx: CanvasRenderingContext2D | null;
  private readonly streaks: StreakEntry[];
  private readonly onResizeBound: () => void;

  private width = 1;
  private height = 1;
  private driftEdgeWidth = 1;
  private elapsed = 0;
  private shieldGradient: CanvasGradient | null = null;
  private stunGradient: CanvasGradient | null = null;
  private driftLeftGradient: CanvasGradient | null = null;
  private driftRightGradient: CanvasGradient | null = null;
  private boostFlashGradient: CanvasGradient | null = null;
  private vignetteGradient: CanvasGradient | null = null;
  private wasBoosting = false;
  private boostFlash = 0;
  private driftGlow = 0;
  private streakLevel = 0;
  private visible = false;
  private disposed = false;

  constructor() {
    this.el = document.createElement('canvas');
    this.el.style.position = 'fixed';
    this.el.style.inset = '0';
    this.el.style.width = '100%';
    this.el.style.height = '100%';
    this.el.style.pointerEvents = 'none';
    this.el.style.zIndex = '5';
    this.el.style.display = 'none';

    this.ctx = this.el.getContext('2d');

    // Pre-allocated streaks (zero per-frame allocations)
    this.streaks = new Array<StreakEntry>(STREAK_COUNT);
    for (let i = 0; i < STREAK_COUNT; i++) {
      const jitter = ((i * 17) % 11) * 0.02 - 0.1;
      const angle = (i / STREAK_COUNT) * Math.PI * 2 + jitter;
      const dirX = Math.cos(angle);
      const dirY = Math.sin(angle);
      this.streaks[i] = {
        dirX,
        dirY,
        absDirX: Math.abs(dirX),
        absDirY: Math.abs(dirY),
        speedMul: 0.8 + ((i * 7) % 9) * 0.07,
        lengthMul: 0.7 + ((i * 13) % 7) * 0.09,
        offset: (i * 0.61803398875) % 1
      };
    }

    this.onResizeBound = () => this.resize();
    this.resize();
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', this.onResizeBound);
    }
  }

  private resize(): void {
    if (this.disposed || typeof window === 'undefined') return;

    // Logical size in canvas pixels (already scaled down)
    const w = Math.max(1, Math.round(window.innerWidth * RES_SCALE));
    const h = Math.max(1, Math.round(window.innerHeight * RES_SCALE));
    this.width = w;
    this.height = h;
    this.el.width = w;
    this.el.height = h;

    const ctx = this.ctx;
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);

    const cx = w * 0.5;
    const cy = h * 0.5;
    const minHalf = Math.min(cx, cy);
    const maxR = Math.hypot(cx, cy);

    const shieldGrad = ctx.createRadialGradient(cx, cy, minHalf * 0.75, cx, cy, maxR);
    shieldGrad.addColorStop(0, 'rgba(52, 211, 153, 0)');
    shieldGrad.addColorStop(0.72, 'rgba(52, 211, 153, 0.04)');
    shieldGrad.addColorStop(1, 'rgba(52, 211, 153, 0.26)');
    this.shieldGradient = shieldGrad;

    const stunGrad = ctx.createRadialGradient(cx, cy, minHalf * 0.7, cx, cy, maxR);
    stunGrad.addColorStop(0, 'rgba(232, 93, 108, 0)');
    stunGrad.addColorStop(0.7, 'rgba(56, 189, 248, 0.06)');
    stunGrad.addColorStop(1, 'rgba(232, 93, 108, 0.28)');
    this.stunGradient = stunGrad;

    const driftEdgeW = Math.max(1, w * 0.18);
    this.driftEdgeWidth = driftEdgeW;
    const driftLeftGrad = ctx.createRadialGradient(0, cy, 0, 0, cy, driftEdgeW);
    driftLeftGrad.addColorStop(0, 'rgba(229, 169, 60, 0.22)');
    driftLeftGrad.addColorStop(0.6, 'rgba(229, 169, 60, 0.07)');
    driftLeftGrad.addColorStop(1, 'rgba(229, 169, 60, 0)');
    this.driftLeftGradient = driftLeftGrad;
    const driftRightGrad = ctx.createRadialGradient(w, cy, 0, w, cy, driftEdgeW);
    driftRightGrad.addColorStop(0, 'rgba(229, 169, 60, 0.22)');
    driftRightGrad.addColorStop(0.6, 'rgba(229, 169, 60, 0.07)');
    driftRightGrad.addColorStop(1, 'rgba(229, 169, 60, 0)');
    this.driftRightGradient = driftRightGrad;

    // Boost onset: soft warm-white edge bloom, center clear
    const boostGrad = ctx.createRadialGradient(cx, cy, minHalf * 0.7, cx, cy, maxR);
    boostGrad.addColorStop(0, 'rgba(255, 236, 210, 0)');
    boostGrad.addColorStop(0.55, 'rgba(255, 220, 180, 0.08)');
    boostGrad.addColorStop(1, 'rgba(255, 200, 150, 0.22)');
    this.boostFlashGradient = boostGrad;

    // Speed vignette: darkens corners slightly to focus the eye at speed
    const vig = ctx.createRadialGradient(cx, cy, minHalf * 0.8, cx, cy, maxR);
    vig.addColorStop(0, 'rgba(0, 0, 0, 0)');
    vig.addColorStop(1, 'rgba(0, 0, 0, 0.32)');
    this.vignetteGradient = vig;
  }

  public update(
    dt: number,
    speedKmh: number,
    boosting: boolean,
    drifting: boolean,
    shieldActive: boolean,
    stunned: boolean,
    racing: boolean,
    drafting = false
  ): void {
    const ctx = this.ctx;
    if (!ctx || this.disposed) return;

    if (!this.enabled || !racing) {
      this.wasBoosting = false;
      this.boostFlash = 0;
      this.driftGlow = 0;
      this.streakLevel = 0;
      this.hide();
      return;
    }

    const safeDt = dt > 0 && dt < 0.25 ? dt : 0.016;

    if (boosting && !this.wasBoosting) {
      this.boostFlash = 1;
    }
    this.wasBoosting = boosting;

    // Streak intensity eases in/out (never pops)
    const speedNorm = Math.max(0, Math.min(1, (speedKmh - STREAK_START_KMH) / (STREAK_FULL_KMH - STREAK_START_KMH)));
    let streakTarget = speedNorm;
    if (boosting) streakTarget = Math.max(streakTarget, 0.55 + 0.45 * speedNorm);
    else if (drafting && speedKmh > 180) streakTarget = Math.max(streakTarget, 0.25);
    this.streakLevel += (streakTarget - this.streakLevel) * (1 - Math.exp(-4 * safeDt));
    if (this.streakLevel < 0.01 && streakTarget === 0) this.streakLevel = 0;

    const driftActive = drifting && speedKmh > 140;
    const targetDriftGlow = driftActive ? 0.5 + 0.5 * Math.min(1, (speedKmh - 140) / 140) : 0;
    this.driftGlow += (targetDriftGlow - this.driftGlow) * (1 - Math.exp(-6 * safeDt));
    if (this.driftGlow < 0.005) this.driftGlow = 0;

    const shouldShow =
      this.streakLevel > 0.01 || this.driftGlow > 0.005 || this.boostFlash > 0.005 || shieldActive || stunned;

    if (!shouldShow) {
      this.hide();
      return;
    }
    if (!this.visible) {
      this.visible = true;
      this.el.style.display = 'block';
    }

    const w = this.width;
    const h = this.height;
    ctx.clearRect(0, 0, w, h);
    this.elapsed += safeDt;

    const level = this.streakLevel;
    if (level > 0.01) {
      // 1. Faint speed vignette
      if (this.vignetteGradient) {
        ctx.globalAlpha = 0.55 * level;
        ctx.fillStyle = this.vignetteGradient;
        ctx.fillRect(0, 0, w, h);
      }

      // 2. Thin peripheral streaks (center ~65% stays clean)
      const cx = w * 0.5;
      const cy = h * 0.5;
      const travel = 1.6 + level * 2.2;
      ctx.lineCap = 'butt';
      ctx.lineWidth = 1;
      ctx.strokeStyle = boosting ? '#FFF1DE' : '#EEF3FF';
      const maxAlpha = boosting ? 0.26 : 0.18;

      for (let i = 0; i < STREAK_COUNT; i++) {
        const s = this.streaks[i];
        s.offset = (s.offset + safeDt * s.speedMul * travel) % 1;

        const edgeDist = Math.min(
          s.absDirX > 1e-4 ? cx / s.absDirX : 1e6,
          s.absDirY > 1e-4 ? cy / s.absDirY : 1e6
        );
        const minStartR = edgeDist * 0.66;
        const maxEndR = edgeDist * 1.05;
        const span = maxEndR - minStartR;
        const r1 = minStartR + s.offset * span;
        const r2 = Math.min(maxEndR, r1 + span * (0.22 + 0.3 * level) * s.lengthMul);
        if (r2 <= r1 + 1) continue;

        // Fade in from the inner edge and out at the screen edge
        const fade = Math.sin(s.offset * Math.PI);
        ctx.globalAlpha = maxAlpha * level * fade;
        ctx.beginPath();
        ctx.moveTo(cx + s.dirX * r1, cy + s.dirY * r1);
        ctx.lineTo(cx + s.dirX * r2, cy + s.dirY * r2);
        ctx.stroke();
      }
    }

    // 3. Drift: faint warm side glow
    if (this.driftGlow > 0.005 && this.driftLeftGradient && this.driftRightGradient) {
      ctx.globalAlpha = this.driftGlow;
      ctx.fillStyle = this.driftLeftGradient;
      ctx.fillRect(0, 0, this.driftEdgeWidth, h);
      ctx.fillStyle = this.driftRightGradient;
      ctx.fillRect(w - this.driftEdgeWidth, 0, this.driftEdgeWidth, h);
    }

    // 4. Boost onset: soft edge bloom that decays quickly
    if (this.boostFlash > 0.005 && this.boostFlashGradient) {
      ctx.globalAlpha = this.boostFlash;
      ctx.fillStyle = this.boostFlashGradient;
      ctx.fillRect(0, 0, w, h);
      this.boostFlash *= Math.exp(-6 * safeDt);
      if (this.boostFlash < 0.005) this.boostFlash = 0;
    }

    // 5. Shield: gentle emerald edge pulse
    if (shieldActive && this.shieldGradient) {
      const pulse = 0.55 + 0.2 * Math.sin(this.elapsed * 4);
      ctx.globalAlpha = pulse;
      ctx.fillStyle = this.shieldGradient;
      ctx.fillRect(0, 0, w, h);
      ctx.globalAlpha = 0.14 + 0.08 * Math.sin(this.elapsed * 4);
      ctx.strokeStyle = COLOR_SHIELD;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(0.75, 0.75, Math.max(0, w - 1.5), Math.max(0, h - 1.5));
    }

    // 6. Stunned: electrical glitch edge flicker (gameplay feedback, kept readable)
    if (stunned) {
      const flicker = Math.abs(Math.sin(this.elapsed * 29));
      if (this.stunGradient) {
        ctx.globalAlpha = 0.3 + 0.5 * flicker;
        ctx.fillStyle = this.stunGradient;
        ctx.fillRect(0, 0, w, h);
      }
      const tick = Math.floor(this.elapsed * 24);
      for (let i = 0; i < 6; i++) {
        const hash = Math.abs(Math.sin((tick + 1) * (i + 3.7) * 12.9898) * 43758.5453) % 1;
        const hash2 = Math.abs(Math.cos((tick + 2) * (i + 1.9) * 7.13) * 19341.21) % 1;
        ctx.globalAlpha = 0.2 + 0.4 * flicker;
        ctx.fillStyle = i % 2 === 0 ? COLOR_STUN_ROSE : COLOR_STUN_CYAN;
        if ((i & 1) === 0) {
          const barW = 24 + hash * (w * 0.18);
          const barH = 1 + hash2 * 1.5;
          const x = hash2 * Math.max(1, w - barW);
          const y = i < 3 ? hash * (h * 0.08) : h - barH - hash * (h * 0.08);
          ctx.fillRect(x, y, barW, barH);
        } else {
          const barW = 1 + hash2 * 2;
          const barH = 18 + hash * (h * 0.16);
          const x = i < 3 ? hash * (w * 0.05) : w - barW - hash * (w * 0.05);
          const y = hash2 * Math.max(1, h - barH);
          ctx.fillRect(x, y, barW, barH);
        }
      }
    }

    ctx.globalAlpha = 1;
  }

  private hide(): void {
    if (!this.visible) return;
    this.visible = false;
    this.ctx?.clearRect(0, 0, this.width, this.height);
    this.el.style.display = 'none';
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (typeof window !== 'undefined') {
      window.removeEventListener('resize', this.onResizeBound);
    }
    this.shieldGradient = null;
    this.stunGradient = null;
    this.driftLeftGradient = null;
    this.driftRightGradient = null;
    this.boostFlashGradient = null;
    this.vignetteGradient = null;
    this.el.remove();
  }
}
