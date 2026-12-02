import * as THREE from 'three';
import type { TrackProximityGrid, TrackRing } from './TrackRings.js';

export type SceneryKind = 'harbor' | 'canyon' | 'gridway';

/** Material slots produced by the terrain builder. */
export const SLOT_VERGE = 0; // grass / sand / sidewalk
export const SLOT_SLOPE = 1; // riprap / retaining wall / grass bank
export const SLOT_CLIFF = 2; // canyon rock walls
export const SLOT_COUNT = 3;

export const GROUND_Y = -0.35;

/** Hash-based smooth 1D value noise in [0,1]. */
export function noise1(x: number, seed: number): number {
  const hash = (i: number) => {
    const v = Math.sin(i * 127.1 + seed * 311.7) * 43758.5453;
    return v - Math.floor(v);
  };
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return hash(i) * (1 - u) + hash(i + 1) * u;
}

/** Periodic variant so noise is seamless around the closed loop. */
function loopNoise(s: number, length: number, wavelength: number, seed: number): number {
  const cycles = Math.max(1, Math.round(length / wavelength));
  const x = (s / length) * cycles;
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  const hash = (k: number) => {
    const kk = ((k % cycles) + cycles) % cycles;
    const v = Math.sin(kk * 127.1 + seed * 311.7) * 43758.5453;
    return v - Math.floor(v);
  };
  return hash(i) * (1 - u) + hash(i + 1) * u;
}

interface ProfilePoint {
  d: number; // lateral distance from centreline
  y: number; // absolute world height
  slot: number;
}

interface SideConfig {
  /** Builds the full-extent profile (f = extent factor 0..1) for a ring. */
  build: (ring: TrackRing, ringIdx: number, f: number) => ProfilePoint[];
  /** Road-clearance radius the profile vertices must respect. */
  clearance: number;
}

export interface TerrainBuildResult {
  geometries: Array<THREE.BufferGeometry | null>;
  /** Surface height & slot at lateral distance d on ring/side (side: -1 left, +1 right). */
  surfaceAt: (ringIdx: number, side: number, d: number) => { y: number; slot: number };
  /** Lateral extent where flat verge ends (for prop placement). */
  vergeEnd: (ringIdx: number, side: number) => number;
  /** Lateral distance where the profile reaches ground / ends. */
  profileEnd: (ringIdx: number, side: number) => number;
  /** Canyon cliff info (height above road and plateau range) for cliff-top props. */
  cliffTop: (ringIdx: number, side: number) => { height: number; dStart: number; dEnd: number } | null;
  /** Which side (-1/+1) faces the outside of the loop. */
  outerSide: number;
}

/** Determine which lateral side faces outside the closed loop (point-in-polygon on XZ). */
export function computeOuterSide(rings: TrackRing[]): number {
  const inside = (px: number, pz: number) => {
    let c = false;
    for (let i = 0, j = rings.length - 1; i < rings.length; j = i++) {
      const a = rings[i];
      const b = rings[j];
      if (a.z > pz !== b.z > pz && px < ((b.x - a.x) * (pz - a.z)) / (b.z - a.z + 1e-9) + a.x) c = !c;
    }
    return c;
  };
  let votes = 0;
  const stride = Math.max(1, Math.floor(rings.length / 24));
  for (let i = 0; i < rings.length; i += stride) {
    const r = rings[i];
    votes += inside(r.x + r.nx * 40, r.z + r.nz * 40) ? -1 : 1;
  }
  return votes >= 0 ? 1 : -1;
}

export function buildRoadsideTerrain(params: {
  rings: TrackRing[];
  length: number;
  halfW: number;
  curbW: number;
  kind: SceneryKind;
  grid: TrackProximityGrid;
  tile: [number, number, number];
}): TerrainBuildResult {
  const { rings, length, halfW, curbW, kind, grid, tile } = params;
  const n = rings.length;
  const e0 = halfW + curbW;
  const outerSide = computeOuterSide(rings);

  const sideCfg = (side: number): SideConfig => {
    const seed = side > 0 ? 17 : 53;
    if (kind === 'harbor') {
      const vergeW = 24;
      return {
        clearance: halfW + curbW + 1.2,
        build: (r, _i, f) => {
          const w = vergeW * f;
          const bump = (loopNoise(r.s, length, 35, seed) - 0.5) * 0.18;
          const drop = r.y + 0.05 - (GROUND_Y - 1.3);
          const run = Math.max(3.5, drop * 1.5) * Math.max(0.25, f);
          const j = (k: number) => (loopNoise(r.s + k * 13, length, 9, seed + k) - 0.5);
          const vEnd = e0 + w;
          return [
            { d: e0, y: r.y + 0.04, slot: SLOT_VERGE },
            { d: e0 + w * 0.45, y: r.y + 0.08 + bump, slot: SLOT_VERGE },
            { d: vEnd, y: r.y - 0.02, slot: SLOT_VERGE },
            { d: vEnd, y: r.y - 0.02, slot: SLOT_SLOPE },
            { d: vEnd + run * 0.3 + j(1) * 0.6, y: r.y - drop * 0.28 + j(2) * 0.5, slot: SLOT_SLOPE },
            { d: vEnd + run * 0.62 + j(3) * 0.8, y: r.y - drop * 0.66 + j(4) * 0.5, slot: SLOT_SLOPE },
            { d: vEnd + run, y: GROUND_Y - 1.3, slot: SLOT_SLOPE }
          ];
        }
      };
    }
    if (kind === 'gridway') {
      const vergeW = 15;
      return {
        clearance: halfW + curbW + 1.0,
        build: (r, _i, f) => {
          const w = vergeW * f;
          const vEnd = e0 + w;
          return [
            { d: e0, y: r.y + 0.05, slot: SLOT_VERGE },
            { d: e0 + 0.35, y: r.y + 0.2, slot: SLOT_VERGE },
            { d: vEnd, y: r.y + 0.2, slot: SLOT_VERGE },
            { d: vEnd, y: r.y + 0.2, slot: SLOT_SLOPE },
            { d: vEnd + 0.5, y: r.y + 0.2, slot: SLOT_SLOPE },
            { d: vEnd + 0.62, y: GROUND_Y - 0.4, slot: SLOT_SLOPE }
          ];
        }
      };
    }
    // Canyon
    if (side === outerSide) {
      return {
        clearance: halfW + curbW + 3.0,
        build: (r, _i, f) => {
          const vergeW = 4.5;
          const cb = e0 + vergeW;
          const hN = loopNoise(r.s, length, 110, seed) * 0.65 + loopNoise(r.s, length, 37, seed + 9) * 0.35;
          const H = (9 + 26 * hN) * f;
          const jit = (k: number, amp: number) => (loopNoise(r.s + k * 7.3, length, 6.5, seed + k * 3) - 0.5) * amp;
          const lat = (x: number) => cb + x * Math.max(0.15, f);
          const plateauEnd = lat(26);
          const back = plateauEnd + (H + r.y - GROUND_Y) * 0.9 + 2;
          return [
            { d: e0, y: r.y + 0.04, slot: SLOT_VERGE },
            { d: cb, y: r.y + 0.06 + jit(1, 0.12), slot: SLOT_VERGE },
            { d: cb, y: r.y - 0.25, slot: SLOT_CLIFF },
            { d: lat(0.8 + jit(2, 0.8)), y: r.y + H * 0.16 + jit(3, 1.2) * f, slot: SLOT_CLIFF },
            { d: lat(2.0 + jit(4, 1.4)), y: r.y + H * 0.42 + jit(5, 2.0) * f, slot: SLOT_CLIFF },
            { d: lat(3.0 + jit(6, 1.6)), y: r.y + H * 0.66 + jit(7, 2.2) * f, slot: SLOT_CLIFF },
            { d: lat(4.6 + jit(8, 1.8)), y: r.y + H * 0.88 + jit(9, 1.8) * f, slot: SLOT_CLIFF },
            { d: lat(7.0 + jit(10, 1.5)), y: r.y + H + jit(11, 1.0) * f, slot: SLOT_CLIFF },
            { d: lat(15), y: r.y + H * 1.04 + jit(12, 0.8) * f, slot: SLOT_CLIFF },
            { d: plateauEnd, y: r.y + H * 0.97, slot: SLOT_CLIFF },
            { d: back, y: GROUND_Y - 1, slot: SLOT_CLIFF }
          ];
        }
      };
    }
    return {
      clearance: halfW + curbW + 1.0,
      build: (r, _i, f) => {
        const vergeW = 8 * f;
        const vEnd = e0 + vergeW;
        const drop = r.y - (GROUND_Y - 0.5);
        const run = Math.max(3, drop * 1.9) * Math.max(0.2, f);
        const j = (k: number) => (loopNoise(r.s + k * 11, length, 12, seed + k) - 0.5);
        return [
          { d: e0, y: r.y + 0.04, slot: SLOT_VERGE },
          { d: e0 + vergeW * 0.5, y: r.y + 0.08 + j(1) * 0.2, slot: SLOT_VERGE },
          { d: vEnd, y: r.y + 0.02, slot: SLOT_VERGE },
          { d: vEnd + run * 0.35, y: r.y - drop * 0.22 + j(2) * 0.3, slot: SLOT_VERGE },
          { d: vEnd + run * 0.7, y: r.y - drop * 0.72 + j(3) * 0.3, slot: SLOT_VERGE },
          { d: vEnd + run, y: GROUND_Y - 0.5, slot: SLOT_VERGE }
        ];
      }
    };
  };

  const sides = [-1, 1];
  const cfgs = new Map<number, SideConfig>();
  const factors = new Map<number, Float32Array>();
  for (const side of sides) {
    const cfg = sideCfg(side);
    cfgs.set(side, cfg);
    const raw = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const r = rings[i];
      let chosen = 0;
      for (const f of [1, 0.7, 0.45, 0.22]) {
        const pts = cfg.build(r, i, f);
        let ok = true;
        for (const p of pts) {
          if (p.d <= e0 + 0.01) continue;
          const px = r.x + r.nx * side * p.d;
          const pz = r.z + r.nz * side * p.d;
          const radius = Math.min(p.d * 0.97, cfg.clearance);
          if (!grid.isClear(px, pz, radius)) {
            ok = false;
            break;
          }
        }
        if (ok) {
          chosen = f;
          break;
        }
      }
      raw[i] = chosen;
    }
    // Erode then blur along the loop so clamped regions taper smoothly (result never exceeds raw).
    const w = 4;
    const eroded = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let m = 1;
      for (let k = -w; k <= w; k++) m = Math.min(m, raw[(i + k + n) % n]);
      eroded[i] = m;
    }
    const smooth = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let sum = 0;
      for (let k = -w; k <= w; k++) sum += eroded[(i + k + n) % n];
      smooth[i] = sum / (2 * w + 1);
    }
    factors.set(side, smooth);
  }

  const profileCache = new Map<number, ProfilePoint[][]>();
  for (const side of sides) {
    const cfg = cfgs.get(side)!;
    const fs = factors.get(side)!;
    const list: ProfilePoint[][] = [];
    for (let i = 0; i < n; i++) list.push(cfg.build(rings[i], i, fs[i]));
    profileCache.set(side, list);
  }

  // Emit one ribbon geometry per material slot (both sides merged).
  const pos: number[][] = [[], [], []];
  const uvs: number[][] = [[], [], []];
  const idx: number[][] = [[], [], []];

  for (const side of sides) {
    const profiles = profileCache.get(side)!;
    const template = profiles[0];
    // Contiguous runs per slot
    const runs: Array<{ slot: number; start: number; end: number }> = [];
    for (let k = 0; k < template.length; k++) {
      const slot = template[k].slot;
      const last = runs[runs.length - 1];
      if (last && last.slot === slot && last.end === k - 1) last.end = k;
      else runs.push({ slot, start: k, end: k });
    }
    for (const run of runs) {
      const cols = run.end - run.start + 1;
      if (cols < 2) continue;
      const P = pos[run.slot];
      const U = uvs[run.slot];
      const I = idx[run.slot];
      const base = P.length / 3;
      const t = tile[run.slot];
      for (let i = 0; i <= n; i++) {
        const r = rings[i % n];
        const prof = profiles[i % n];
        const sCoord = (i === n ? length : r.s) / t;
        let acc = 0;
        for (let k = run.start; k <= run.end; k++) {
          const p = prof[k];
          if (k > run.start) {
            const q = prof[k - 1];
            acc += Math.hypot(p.d - q.d, p.y - q.y);
          }
          P.push(r.x + r.nx * side * p.d, p.y, r.z + r.nz * side * p.d);
          U.push(sCoord, acc / t);
        }
      }
      for (let i = 0; i < n; i++) {
        for (let k = 0; k < cols - 1; k++) {
          const a = base + i * cols + k;
          const b = a + 1;
          const c = a + cols;
          const d = c + 1;
          if (side > 0) I.push(a, b, c, b, d, c);
          else I.push(a, c, b, b, c, d);
        }
      }
    }
  }

  const geometries: Array<THREE.BufferGeometry | null> = [];
  for (let s = 0; s < SLOT_COUNT; s++) {
    if (idx[s].length === 0) {
      geometries.push(null);
      continue;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos[s], 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs[s], 2));
    g.setIndex(idx[s]);
    g.computeVertexNormals();
    g.computeBoundingSphere();
    geometries.push(g);
  }

  const wrap = (i: number) => ((i % n) + n) % n;
  const surfaceAt = (ringIdx: number, side: number, d: number) => {
    const prof = profileCache.get(side > 0 ? 1 : -1)![wrap(ringIdx)];
    if (d <= prof[0].d) return { y: prof[0].y, slot: prof[0].slot };
    for (let k = 1; k < prof.length; k++) {
      const a = prof[k - 1];
      const b = prof[k];
      if (d <= b.d) {
        const span = b.d - a.d;
        const t = span > 1e-4 ? (d - a.d) / span : 1;
        return { y: a.y + (b.y - a.y) * t, slot: b.slot };
      }
    }
    return { y: GROUND_Y, slot: -1 };
  };

  const vergeEnd = (ringIdx: number, side: number) => {
    const prof = profileCache.get(side > 0 ? 1 : -1)![wrap(ringIdx)];
    let last = prof[0].d;
    for (const p of prof) {
      if (p.slot === SLOT_VERGE) last = Math.max(last, p.d);
      else break;
    }
    return last;
  };

  const profileEnd = (ringIdx: number, side: number) => {
    const prof = profileCache.get(side > 0 ? 1 : -1)![wrap(ringIdx)];
    return prof[prof.length - 1].d;
  };

  const cliffTop = (ringIdx: number, side: number) => {
    if (kind !== 'canyon' || side !== outerSide) return null;
    const prof = profileCache.get(side)![wrap(ringIdx)];
    const r = rings[wrap(ringIdx)];
    const top = prof[8];
    const end = prof[9];
    const start = prof[7];
    if (!top || !end || !start) return null;
    const height = Math.min(start.y, top.y, end.y) - r.y;
    if (height < 4) return null;
    return { height, dStart: start.d + 1.5, dEnd: end.d - 1.5 };
  };

  return { geometries, surfaceAt, vergeEnd, profileEnd, cliffTop, outerSide };
}
