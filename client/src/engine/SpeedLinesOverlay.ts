interface StreakEntry {
  angle: number;
  dirX: number;
  dirY: number;
  absDirX: number;
  absDirY: number;
  speedMul: number;
  lengthMul: number;
  offset: number;
  variant: 0 | 1;
}

const STREAK_COUNT = 36;
const COLOR_HIGH_SPEED_A = '#E8E9F4';
const COLOR_HIGH_SPEED_B = '#38BDF8';
const COLOR_BOOST_A = '#F59E0B';
const COLOR_BOOST_B = '#22D3EE';
const COLOR_SHIELD = '#34D399';
const COLOR_STUN_ROSE = '#E85D6C';
const COLOR_STUN_CYAN = '#38BDF8';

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
  private wasBoosting = false;
  private boostFlash = 0;
  private driftGlow = 0;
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

    // Pre-allocate 36 radial streak entries once (zero per-frame allocations)
    this.streaks = new Array<StreakEntry>(STREAK_COUNT);
    for (let i = 0; i < STREAK_COUNT; i++) {
      const jitter = ((i * 17) % 11) * 0.012 - 0.06;
      const angle = (i / STREAK_COUNT) * Math.PI * 2 + jitter;
      const dirX = Math.cos(angle);
      const dirY = Math.sin(angle);
      this.streaks[i] = {
        angle,
        dirX,
        dirY,
        absDirX: Math.abs(dirX),
        absDirY: Math.abs(dirY),
        speedMul: 0.85 + ((i * 7) % 9) * 0.08,
        lengthMul: 0.72 + ((i * 13) % 7) * 0.1,
        offset: (i * 0.61803398875) % 1,
        variant: (i & 1) === 0 ? 0 : 1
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

    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    const dpr = 1;

    this.width = w;
    this.height = h;
    this.el.width = Math.round(w * dpr);
    this.el.height = Math.round(h * dpr);

    if (!this.ctx) return;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const cx = w * 0.5;
    const cy = h * 0.5;
    const minHalf = Math.min(cx, cy);
    const maxR = Math.hypot(cx, cy);

    const shieldGrad = this.ctx.createRadialGradient(
      cx,
      cy,
      minHalf * 0.72,
      cx,
      cy,
      maxR
    );
    shieldGrad.addColorStop(0, 'rgba(52, 211, 153, 0)');
    shieldGrad.addColorStop(0.72, 'rgba(52, 211, 153, 0.06)');
    shieldGrad.addColorStop(1, 'rgba(52, 211, 153, 0.34)');
    this.shieldGradient = shieldGrad;

    const stunGrad = this.ctx.createRadialGradient(
      cx,
      cy,
      minHalf * 0.7,
      cx,
      cy,
      maxR
    );
    stunGrad.addColorStop(0, 'rgba(232, 93, 108, 0)');
    stunGrad.addColorStop(0.7, 'rgba(56, 189, 248, 0.08)');
    stunGrad.addColorStop(1, 'rgba(232, 93, 108, 0.32)');
    this.stunGradient = stunGrad;

    // Pre-allocate peripheral drift-arc edge glow (center 56% completely clear)
    const driftEdgeW = Math.max(1, w * 0.22);
    this.driftEdgeWidth = driftEdgeW;

    const driftLeftGrad = this.ctx.createRadialGradient(0, cy, 0, 0, cy, driftEdgeW);
    driftLeftGrad.addColorStop(0, 'rgba(229, 169, 60, 0.42)');
    driftLeftGrad.addColorStop(0.55, 'rgba(229, 169, 60, 0.16)');
    driftLeftGrad.addColorStop(1, 'rgba(229, 169, 60, 0)');
    this.driftLeftGradient = driftLeftGrad;

    const driftRightGrad = this.ctx.createRadialGradient(w, cy, 0, w, cy, driftEdgeW);
    driftRightGrad.addColorStop(0, 'rgba(229, 169, 60, 0.42)');
    driftRightGrad.addColorStop(0.55, 'rgba(229, 169, 60, 0.16)');
    driftRightGrad.addColorStop(1, 'rgba(229, 169, 60, 0)');
    this.driftRightGradient = driftRightGrad;

    // Pre-allocate Nitro onset peripheral flash pulse (center 65% minor-axis clear)
    const boostGrad = this.ctx.createRadialGradient(
      cx,
      cy,
      minHalf * 0.65,
      cx,
      cy,
      maxR
    );
    boostGrad.addColorStop(0, 'rgba(34, 211, 238, 0)');
    boostGrad.addColorStop(0.45, 'rgba(34, 211, 238, 0.24)');
    boostGrad.addColorStop(1, 'rgba(245, 158, 11, 0.5)');
    this.boostFlashGradient = boostGrad;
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
      if (this.visible) {
        this.visible = false;
        ctx.clearRect(0, 0, this.width, this.height);
        this.el.style.display = 'none';
      }
      return;
    }

    const safeDt = dt > 0 && dt < 0.25 ? dt : 0.016;

    if (boosting && !this.wasBoosting) {
      this.boostFlash = 1;
    }
    this.wasBoosting = boosting;

    const driftActive = drifting && speedKmh > 120;
    const targetDriftGlow = driftActive ? 0.38 + 0.62 * Math.min(1, (speedKmh - 120) / 140) : 0;
    this.driftGlow += (targetDriftGlow - this.driftGlow) * (1 - Math.exp(-10 * safeDt));
    if (this.driftGlow < 0.005) this.driftGlow = 0;

    const shouldShow =
      speedKmh > 210 ||
      boosting ||
      drafting ||
      driftActive ||
      this.driftGlow > 0.005 ||
      this.boostFlash > 0.005 ||
      shieldActive ||
      stunned;

    if (!shouldShow) {
      if (this.visible) {
        this.visible = false;
        ctx.clearRect(0, 0, this.width, this.height);
        this.el.style.display = 'none';
      }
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

    // 1. Radial velocity streaks around outer perimeter (center 55% kept clear)
    if (speedKmh > 205 || boosting || drafting) {
      const speedNorm = Math.max(0, Math.min(1, (speedKmh - 205) / 185));
      const baseIntensity = boosting
        ? Math.max(0.75, speedNorm)
        : drafting
          ? Math.max(0.45, speedNorm)
          : speedNorm;
      const driftBoost = drifting && speedKmh > 205 ? 0.14 : 0;
      const intensity = Math.min(1, baseIntensity + driftBoost);

      const cx = w * 0.5;
      const cy = h * 0.5;
      const speedScale = 1.45 + intensity * 2.55;
      const colorA = boosting ? COLOR_BOOST_A : drafting ? '#7CEEFF' : COLOR_HIGH_SPEED_A;
      const colorB = boosting ? COLOR_BOOST_B : drafting ? '#2EE8FF' : COLOR_HIGH_SPEED_B;

      ctx.lineCap = 'round';
      ctx.lineWidth = boosting ? 2.4 : drifting ? 2.1 : 1.75;

      for (let i = 0; i < STREAK_COUNT; i++) {
        const s = this.streaks[i];
        s.offset = (s.offset + safeDt * s.speedMul * speedScale) % 1;

        const edgeDist = Math.min(
          s.absDirX > 1e-4 ? cx / s.absDirX : 1e6,
          s.absDirY > 1e-4 ? cy / s.absDirY : 1e6
        );
        const minStartR = edgeDist * 0.56;
        const maxEndR = edgeDist * 1.04;
        const travelSpan = maxEndR - minStartR;

        const r1 = minStartR + s.offset * travelSpan;
        const streakLen = travelSpan * (0.15 + 0.27 * intensity) * s.lengthMul;
        const r2 = Math.min(maxEndR, r1 + streakLen);

        if (r2 <= r1 + 1) continue;

        const edgeFade = Math.sin(s.offset * Math.PI);
        ctx.globalAlpha = (0.18 + 0.54 * intensity) * (0.35 + 0.65 * edgeFade);
        ctx.strokeStyle = s.variant === 0 ? colorA : colorB;

        ctx.beginPath();
        ctx.moveTo(cx + s.dirX * r1, cy + s.dirY * r1);
        ctx.lineTo(cx + s.dirX * r2, cy + s.dirY * r2);
        ctx.stroke();
      }
    }

    // 1b. Drift-arc peripheral warm amber edge glow (left/right edges only, center 56% clear)
    if (this.driftGlow > 0.005 && this.driftLeftGradient && this.driftRightGradient) {
      ctx.globalAlpha = this.driftGlow;
      ctx.fillStyle = this.driftLeftGradient;
      ctx.fillRect(0, 0, this.driftEdgeWidth, h);
      ctx.fillStyle = this.driftRightGradient;
      ctx.fillRect(w - this.driftEdgeWidth, 0, this.driftEdgeWidth, h);
    }

    // 1c. Nitro onset crisp peripheral flash pulse
    if (this.boostFlash > 0.005 && this.boostFlashGradient) {
      ctx.globalAlpha = this.boostFlash;
      ctx.fillStyle = this.boostFlashGradient;
      ctx.fillRect(0, 0, w, h);
      this.boostFlash *= Math.exp(-9.5 * safeDt);
      if (this.boostFlash < 0.005) this.boostFlash = 0;
    }

    // 2. Shield active: subtle emerald outer vignette edge pulse
    if (shieldActive && this.shieldGradient) {
      const pulse = 0.5 + 0.32 * Math.sin(this.elapsed * 5.2);
      ctx.globalAlpha = pulse;
      ctx.fillStyle = this.shieldGradient;
      ctx.fillRect(0, 0, w, h);

      ctx.globalAlpha = 0.22 + 0.16 * Math.sin(this.elapsed * 5.2);
      ctx.strokeStyle = COLOR_SHIELD;
      ctx.lineWidth = 3;
      ctx.strokeRect(1.5, 1.5, Math.max(0, w - 3), Math.max(0, h - 3));
    }

    // 3. Stunned: subtle rose/cyan electrical glitch edge flicker
    if (stunned) {
      const flicker = Math.abs(Math.sin(this.elapsed * 29));
      if (this.stunGradient) {
        ctx.globalAlpha = 0.3 + 0.55 * flicker;
        ctx.fillStyle = this.stunGradient;
        ctx.fillRect(0, 0, w, h);
      }

      const tick = Math.floor(this.elapsed * 24);
      for (let i = 0; i < 6; i++) {
        const hash = Math.abs(Math.sin((tick + 1) * (i + 3.7) * 12.9898) * 43758.5453) % 1;
        const hash2 = Math.abs(Math.cos((tick + 2) * (i + 1.9) * 7.13) * 19341.21) % 1;
        const isHorizontal = (i & 1) === 0;
        ctx.globalAlpha = 0.25 + 0.45 * flicker;
        ctx.fillStyle = i % 2 === 0 ? COLOR_STUN_ROSE : COLOR_STUN_CYAN;

        if (isHorizontal) {
          const barW = 48 + hash * (w * 0.18);
          const barH = 2 + hash2 * 3;
          const x = hash2 * Math.max(1, w - barW);
          const y = i < 3 ? hash * (h * 0.08) : h - barH - hash * (h * 0.08);
          ctx.fillRect(x, y, barW, barH);
        } else {
          const barW = 2 + hash2 * 4;
          const barH = 36 + hash * (h * 0.16);
          const x = i < 3 ? hash * (w * 0.05) : w - barW - hash * (w * 0.05);
          const y = hash2 * Math.max(1, h - barH);
          ctx.fillRect(x, y, barW, barH);
        }
      }
    }

    ctx.globalAlpha = 1;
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
    this.el.remove();
  }
}
