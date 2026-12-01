interface TrailPoint {
  active: boolean;
  x: number;
  y: number;
  life: number;
  maxLife: number;
  color: string;
  radius: number;
  strokeId: number;
}

interface Ripple {
  active: boolean;
  x: number;
  y: number;
  life: number;
  maxLife: number;
  color: string;
  startRadius: number;
  endRadius: number;
}

const POINT_POOL_SIZE = 40;
const RIPPLE_POOL_SIZE = 8;
const STROKE_TIME_GAP_MS = 110;
const STROKE_DIST_SQ_MAX = 220 * 220;

export class SwipeCanvas {
  public readonly canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private pool: TrailPoint[] = [];
  private ripples: Ripple[] = [];
  private cursor = 0;
  private rippleCursor = 0;
  private rafId = 0;
  private lastTime = performance.now();
  private viewW = window.innerWidth;
  private viewH = window.innerHeight;

  private hasLast = false;
  private lastSpawnMs = 0;
  private lastRippleMs = 0;
  private lastX = 0;
  private lastY = 0;
  private lastColor = '#38BDF8';
  private strokeId = 0;

  constructor() {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'swipe-canvas';
    this.ctx = this.canvas.getContext('2d')!;

    for (let i = 0; i < POINT_POOL_SIZE; i++) {
      this.pool.push({
        active: false,
        x: 0,
        y: 0,
        life: 0,
        maxLife: 0.32,
        color: '#38BDF8',
        radius: 12,
        strokeId: 0
      });
    }

    for (let i = 0; i < RIPPLE_POOL_SIZE; i++) {
      this.ripples.push({
        active: false,
        x: 0,
        y: 0,
        life: 0,
        maxLife: 0.38,
        color: '#38BDF8',
        startRadius: 8,
        endRadius: 44
      });
    }

    this.resize();
    window.addEventListener('resize', this.resize);
    this.loop();
  }

  private resize = (): void => {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.viewW = Math.max(1, window.innerWidth);
    this.viewH = Math.max(1, window.innerHeight);
    this.canvas.width = Math.max(1, Math.floor(this.viewW * dpr));
    this.canvas.height = Math.max(1, Math.floor(this.viewH * dpr));
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  private spawnRipple(x: number, y: number, color: string, radius: number, now: number): void {
    const r = this.ripples[this.rippleCursor];
    this.rippleCursor = (this.rippleCursor + 1) % RIPPLE_POOL_SIZE;
    r.active = true;
    r.x = x;
    r.y = y;
    r.life = 0;
    r.maxLife = 0.38;
    r.color = color;
    r.startRadius = Math.max(6, radius * 0.5);
    r.endRadius = Math.max(38, radius * 2.75);
    this.lastRippleMs = now;
  }

  spawnPoint(x: number, y: number, color: string, radius = 14, maxLife = 0.32): void {
    const now = performance.now();
    const dx = x - this.lastX;
    const dy = y - this.lastY;
    const isNewStroke =
      !this.hasLast ||
      now - this.lastSpawnMs > STROKE_TIME_GAP_MS ||
      dx * dx + dy * dy > STROKE_DIST_SQ_MAX ||
      color !== this.lastColor;

    if (isNewStroke) {
      this.strokeId++;
      this.spawnRipple(x, y, color, Math.max(radius, 14), now);
    } else if (radius >= 20 && now - this.lastRippleMs > 130) {
      this.spawnRipple(x, y, color, radius, now);
    }

    this.hasLast = true;
    this.lastSpawnMs = now;
    this.lastX = x;
    this.lastY = y;
    this.lastColor = color;

    const p = this.pool[this.cursor];
    this.cursor = (this.cursor + 1) % POINT_POOL_SIZE;
    p.active = true;
    p.x = x;
    p.y = y;
    p.life = 0;
    p.maxLife = maxLife;
    p.color = color;
    p.radius = radius;
    p.strokeId = this.strokeId;
  }

  private drawSegment(
    ctx: CanvasRenderingContext2D,
    x0: number,
    y0: number,
    cx: number,
    cy: number,
    x1: number,
    y1: number,
    isQuad: boolean,
    color: string,
    width: number,
    alpha: number
  ): void {
    if (alpha <= 0.01 || width <= 0.2) return;

    // Outer neon glow
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    if (isQuad) {
      ctx.quadraticCurveTo(cx, cy, x1, y1);
    } else {
      ctx.lineTo(x1, y1);
    }
    ctx.strokeStyle = color;
    ctx.lineWidth = width * 2.35;
    ctx.globalAlpha = alpha * 0.24;
    ctx.stroke();

    // Main saturated neon ribbon
    ctx.lineWidth = width;
    ctx.globalAlpha = alpha * 0.72;
    ctx.stroke();

    // Hot white-tinted core
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = Math.max(1.2, width * 0.34);
    ctx.globalAlpha = alpha * 0.86;
    ctx.stroke();
  }

  private loop = (): void => {
    this.rafId = requestAnimationFrame(this.loop);
    const now = performance.now();
    const dt = Math.min(0.05, (now - this.lastTime) / 1000);
    this.lastTime = now;

    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.viewW, this.viewH);

    // Advance point lifetimes in chronological order (oldest -> newest)
    for (let k = 0; k < POINT_POOL_SIZE; k++) {
      const p = this.pool[(this.cursor + k) % POINT_POOL_SIZE];
      if (!p.active) continue;
      p.life += dt;
      if (p.life >= p.maxLife) {
        p.active = false;
      }
    }

    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    // Render smooth glowing tapered neon ribbons with zero per-frame allocations
    let prev: TrailPoint | null = null;
    let prevMidX = 0;
    let prevMidY = 0;
    let inStroke = false;

    for (let k = 0; k < POINT_POOL_SIZE; k++) {
      const curr = this.pool[(this.cursor + k) % POINT_POOL_SIZE];
      if (!curr.active) {
        if (prev && inStroke) {
          const tailAlpha = Math.max(0, 1 - prev.life / prev.maxLife);
          const tailWidth = Math.max(1.5, prev.radius * 0.72 * tailAlpha);
          this.drawSegment(ctx, prevMidX, prevMidY, 0, 0, prev.x, prev.y, false, prev.color, tailWidth, tailAlpha);
        } else if (prev) {
          const dotAlpha = Math.max(0, 1 - prev.life / prev.maxLife);
          ctx.beginPath();
          ctx.arc(prev.x, prev.y, prev.radius * 0.45 * (0.6 + dotAlpha * 0.5), 0, Math.PI * 2);
          ctx.fillStyle = prev.color;
          ctx.globalAlpha = dotAlpha * 0.6;
          ctx.fill();
        }
        prev = null;
        inStroke = false;
        continue;
      }

      if (prev && prev.strokeId === curr.strokeId) {
        const midX = (prev.x + curr.x) * 0.5;
        const midY = (prev.y + curr.y) * 0.5;
        const aPrev = Math.max(0, 1 - prev.life / prev.maxLife);
        const aCurr = Math.max(0, 1 - curr.life / curr.maxLife);
        const segAlpha = (aPrev + aCurr) * 0.5;
        const segWidth = Math.max(1.6, curr.radius * 0.75 * segAlpha);

        if (!inStroke) {
          this.drawSegment(ctx, prev.x, prev.y, 0, 0, midX, midY, false, curr.color, segWidth, segAlpha);
          inStroke = true;
        } else {
          this.drawSegment(ctx, prevMidX, prevMidY, prev.x, prev.y, midX, midY, true, curr.color, segWidth, segAlpha);
        }
        prevMidX = midX;
        prevMidY = midY;
      } else {
        if (prev && inStroke) {
          const tailAlpha = Math.max(0, 1 - prev.life / prev.maxLife);
          const tailWidth = Math.max(1.5, prev.radius * 0.72 * tailAlpha);
          this.drawSegment(ctx, prevMidX, prevMidY, 0, 0, prev.x, prev.y, false, prev.color, tailWidth, tailAlpha);
        } else if (prev) {
          const dotAlpha = Math.max(0, 1 - prev.life / prev.maxLife);
          ctx.beginPath();
          ctx.arc(prev.x, prev.y, prev.radius * 0.45 * (0.6 + dotAlpha * 0.5), 0, Math.PI * 2);
          ctx.fillStyle = prev.color;
          ctx.globalAlpha = dotAlpha * 0.6;
          ctx.fill();
        }
        inStroke = false;
      }
      prev = curr;
    }

    if (prev && inStroke) {
      const headAlpha = Math.max(0, 1 - prev.life / prev.maxLife);
      const headWidth = Math.max(1.8, prev.radius * 0.78 * headAlpha);
      this.drawSegment(ctx, prevMidX, prevMidY, 0, 0, prev.x, prev.y, false, prev.color, headWidth, headAlpha);
    } else if (prev) {
      const dotAlpha = Math.max(0, 1 - prev.life / prev.maxLife);
      ctx.beginPath();
      ctx.arc(prev.x, prev.y, prev.radius * 0.45 * (0.6 + dotAlpha * 0.5), 0, Math.PI * 2);
      ctx.fillStyle = prev.color;
      ctx.globalAlpha = dotAlpha * 0.6;
      ctx.fill();
    }

    // Render pooled expanding tap/gesture ring ripples (<= 8)
    for (let i = 0; i < RIPPLE_POOL_SIZE; i++) {
      const r = this.ripples[i];
      if (!r.active) continue;
      r.life += dt;
      if (r.life >= r.maxLife) {
        r.active = false;
        continue;
      }
      const t = r.life / r.maxLife;
      const inv = 1 - t;
      const eased = 1 - inv * inv * inv;
      const radius = r.startRadius + (r.endRadius - r.startRadius) * eased;
      const alpha = inv * inv;

      ctx.beginPath();
      ctx.arc(r.x, r.y, radius, 0, Math.PI * 2);
      ctx.strokeStyle = r.color;
      ctx.lineWidth = Math.max(1.5, 5.5 * inv);
      ctx.globalAlpha = alpha * 0.28;
      ctx.stroke();

      ctx.lineWidth = Math.max(1, 2.2 * inv);
      ctx.globalAlpha = alpha * 0.85;
      ctx.stroke();
    }

    ctx.globalAlpha = 1;
  };

  dispose(): void {
    cancelAnimationFrame(this.rafId);
    this.rafId = 0;
    window.removeEventListener('resize', this.resize);
    for (let i = 0; i < POINT_POOL_SIZE; i++) {
      this.pool[i].active = false;
    }
    for (let i = 0; i < RIPPLE_POOL_SIZE; i++) {
      this.ripples[i].active = false;
    }
    this.ctx.clearRect(0, 0, this.viewW, this.viewH);
  }
}
