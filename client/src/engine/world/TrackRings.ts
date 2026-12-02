import type { TrackGeometryData } from '@apexline/shared';

/** A smoothed cross-section frame along the track centreline. */
export interface TrackRing {
  x: number;
  y: number;
  z: number;
  /** Horizontal unit tangent. */
  tx: number;
  tz: number;
  /** Horizontal unit right-normal (matches shared TrackSample nx/nz convention). */
  nx: number;
  nz: number;
  /** Cumulative arc length from ring 0. */
  s: number;
}

function catmull(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
}

/**
 * Builds a Catmull-Rom smoothed, subdivided ring list from the shared track samples.
 * Rings are NOT closed (ring[n-1] -> ring[0] wraps); `length` is the full loop length.
 */
export function buildTrackRings(track: TrackGeometryData, subdivisions: number): { rings: TrackRing[]; length: number } {
  const src = track.samples;
  const n = src.length;
  const sub = Math.max(1, Math.floor(subdivisions));
  const pts: Array<{ x: number; y: number; z: number }> = [];
  for (let i = 0; i < n; i++) {
    const p0 = src[(i - 1 + n) % n];
    const p1 = src[i];
    const p2 = src[(i + 1) % n];
    const p3 = src[(i + 2) % n];
    for (let k = 0; k < sub; k++) {
      const t = k / sub;
      pts.push({
        x: catmull(p0.x, p1.x, p2.x, p3.x, t),
        y: catmull(p0.y, p1.y, p2.y, p3.y, t),
        z: catmull(p0.z, p1.z, p2.z, p3.z, t)
      });
    }
  }

  const m = pts.length;
  const rings: TrackRing[] = [];
  let s = 0;
  for (let i = 0; i < m; i++) {
    const prev = pts[(i - 1 + m) % m];
    const next = pts[(i + 1) % m];
    const cur = pts[i];
    if (i > 0) {
      const p = pts[i - 1];
      s += Math.hypot(cur.x - p.x, cur.y - p.y, cur.z - p.z);
    }
    let tx = next.x - prev.x;
    let tz = next.z - prev.z;
    const h = Math.max(1e-5, Math.hypot(tx, tz));
    tx /= h;
    tz /= h;
    rings.push({ x: cur.x, y: cur.y, z: cur.z, tx, tz, nx: -tz, nz: tx, s });
  }
  const last = pts[m - 1];
  const first = pts[0];
  const length = s + Math.hypot(first.x - last.x, first.y - last.y, first.z - last.z);
  return { rings, length };
}

/** Interpolates a ring at an arbitrary arc-length (wrapping). */
export function ringAtS(rings: TrackRing[], length: number, rawS: number, out?: TrackRing): TrackRing {
  const s = ((rawS % length) + length) % length;
  let lo = 0;
  let hi = rings.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (rings[mid].s <= s) lo = mid;
    else hi = mid - 1;
  }
  const a = rings[lo];
  const b = rings[(lo + 1) % rings.length];
  const segEnd = lo + 1 < rings.length ? b.s : length;
  const t = Math.min(1, Math.max(0, (s - a.s) / Math.max(1e-5, segEnd - a.s)));
  const r = out ?? { x: 0, y: 0, z: 0, tx: 0, tz: 1, nx: -1, nz: 0, s: 0 };
  r.x = a.x + (b.x - a.x) * t;
  r.y = a.y + (b.y - a.y) * t;
  r.z = a.z + (b.z - a.z) * t;
  let tx = a.tx + (b.tx - a.tx) * t;
  let tz = a.tz + (b.tz - a.tz) * t;
  const h = Math.max(1e-5, Math.hypot(tx, tz));
  tx /= h;
  tz /= h;
  r.tx = tx;
  r.tz = tz;
  r.nx = -tz;
  r.nz = tx;
  r.s = s;
  return r;
}

/**
 * Uniform XZ grid over the track centreline samples for fast "how close is the nearest road" queries.
 */
export class TrackProximityGrid {
  private cells = new Map<number, number[]>();
  private xs: Float32Array;
  private zs: Float32Array;

  constructor(points: ReadonlyArray<{ x: number; z: number }>, private cellSize = 24) {
    this.xs = new Float32Array(points.length);
    this.zs = new Float32Array(points.length);
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      this.xs[i] = p.x;
      this.zs[i] = p.z;
      const key = this.key(Math.floor(p.x / cellSize), Math.floor(p.z / cellSize));
      let list = this.cells.get(key);
      if (!list) {
        list = [];
        this.cells.set(key, list);
      }
      list.push(i);
    }
  }

  private key(cx: number, cz: number): number {
    return (cx + 4096) * 8192 + (cz + 4096);
  }

  /** True if no centreline point lies within `radius` of (x,z). */
  isClear(x: number, z: number, radius: number): boolean {
    const r2 = radius * radius;
    const cs = this.cellSize;
    const reach = Math.ceil(radius / cs);
    const cx = Math.floor(x / cs);
    const cz = Math.floor(z / cs);
    for (let gx = cx - reach; gx <= cx + reach; gx++) {
      for (let gz = cz - reach; gz <= cz + reach; gz++) {
        const list = this.cells.get(this.key(gx, gz));
        if (!list) continue;
        for (const i of list) {
          const dx = this.xs[i] - x;
          const dz = this.zs[i] - z;
          if (dx * dx + dz * dz < r2) return false;
        }
      }
    }
    return true;
  }
}
