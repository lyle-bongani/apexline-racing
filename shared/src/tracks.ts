import type { PowerUpType, TrackId } from './protocol.js';

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface RampDef {
  id: number;
  sStart: number;
  sEnd: number;
  uMin: number;
  uMax: number;
  height: number;
}

export interface BoostPadDef {
  id: number;
  sStart: number;
  sEnd: number;
  uMin: number;
  uMax: number;
}

export interface PowerUpSpawnDef {
  id: number;
  s: number;
  u: number;
  type: PowerUpType;
}

export interface TrackTheme {
  skyHex: string;
  fogHex: string;
  fogDensity: number;
  groundHex: string;
  roadHex: string;
  curbPrimaryHex: string;
  curbSecondaryHex: string;
  accentHex: string;
  ambientHex: string;
  sunHex: string;
  sunPosition: [number, number, number];
  sceneryKind: 'harbor' | 'canyon' | 'gridway';
}

export interface TrackDefinition {
  id: TrackId;
  name: string;
  subtitle: string;
  width: number;
  checkpoints: number;
  controlPoints: Vec3[];
  rampsFraction: Array<{ startFrac: number; endFrac: number; uMin: number; uMax: number; height: number }>;
  boostPadsFraction: Array<{ startFrac: number; endFrac: number; uMin: number; uMax: number }>;
  powerUpsFraction: Array<{ frac: number; u: number; type: PowerUpType }>;
  theme: TrackTheme;
}

export interface TrackSample {
  index: number;
  x: number;
  y: number;
  z: number;
  tx: number;
  ty: number;
  tz: number;
  nx: number;
  nz: number;
  width: number;
  s: number;
  slope: number;
}

export interface TrackGeometryData {
  id: TrackId;
  name: string;
  subtitle: string;
  width: number;
  length: number;
  checkpoints: number;
  samples: TrackSample[];
  ramps: RampDef[];
  boostPads: BoostPadDef[];
  powerUpSpawns: PowerUpSpawnDef[];
  theme: TrackTheme;
}

export interface NearestTrackPoint {
  index: number;
  s: number;
  lateralOffset: number;
  groundY: number;
  slope: number;
  tangentX: number;
  tangentZ: number;
  rightX: number;
  rightZ: number;
  width: number;
}

const SAMPLE_COUNT = 240;

function catmullRomPoint(p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3, t: number): Vec3 {
  const t2 = t * t;
  const t3 = t2 * t;
  return {
    x:
      0.5 *
      (2 * p1.x +
        (-p0.x + p2.x) * t +
        (2 * p0.x - 5 * p1.x + 4 * p2.x - p3.x) * t2 +
        (-p0.x + 3 * p1.x - 3 * p2.x + p3.x) * t3),
    y:
      0.5 *
      (2 * p1.y +
        (-p0.y + p2.y) * t +
        (2 * p0.y - 5 * p1.y + 4 * p2.y - p3.y) * t2 +
        (-p0.y + 3 * p1.y - 3 * p2.y + p3.y) * t3),
    z:
      0.5 *
      (2 * p1.z +
        (-p0.z + p2.z) * t +
        (2 * p0.z - 5 * p1.z + 4 * p2.z - p3.z) * t2 +
        (-p0.z + 3 * p1.z - 3 * p2.z + p3.z) * t3)
  };
}

function sampleClosedSpline(controlPoints: Vec3[], denseCount: number): Vec3[] {
  const n = controlPoints.length;
  const pts: Vec3[] = [];
  for (let i = 0; i < denseCount; i++) {
    const u = (i / denseCount) * n;
    const seg = Math.floor(u) % n;
    const t = u - Math.floor(u);
    const p0 = controlPoints[(seg - 1 + n) % n];
    const p1 = controlPoints[seg];
    const p2 = controlPoints[(seg + 1) % n];
    const p3 = controlPoints[(seg + 2) % n];
    pts.push(catmullRomPoint(p0, p1, p2, p3, t));
  }
  return pts;
}

export const TRACK_DEFINITIONS: Record<TrackId, TrackDefinition> = {
  'sunset-circuit': {
    id: 'sunset-circuit',
    name: 'Sunset Harbor',
    subtitle: 'Wide flowing coastal loop with twin launch ramps',
    width: 34,
    checkpoints: 6,
    controlPoints: [
      { x: 0, y: 0, z: 0 },
      { x: 156, y: 0, z: -18 },
      { x: 294, y: 2.5, z: -108 },
      { x: 318, y: 5, z: -270 },
      { x: 204, y: 3, z: -378 },
      { x: 42, y: 0, z: -348 },
      { x: -78, y: 2, z: -438 },
      { x: -240, y: 4, z: -396 },
      { x: -294, y: 1.5, z: -234 },
      { x: -210, y: 0, z: -84 },
      { x: -114, y: 0, z: 6 }
    ],
    rampsFraction: [
      { startFrac: 0.14, endFrac: 0.165, uMin: -0.45, uMax: 0.45, height: 3.4 },
      { startFrac: 0.61, endFrac: 0.635, uMin: -0.45, uMax: 0.45, height: 3.6 }
    ],
    boostPadsFraction: [
      { startFrac: 0.08, endFrac: 0.1, uMin: -0.5, uMax: -0.1 },
      { startFrac: 0.34, endFrac: 0.36, uMin: 0.1, uMax: 0.5 },
      { startFrac: 0.54, endFrac: 0.56, uMin: -0.25, uMax: 0.25 },
      { startFrac: 0.84, endFrac: 0.86, uMin: -0.25, uMax: 0.25 }
    ],
    powerUpsFraction: [
      { frac: 0.11, u: 0.45, type: 'nitro' },
      { frac: 0.22, u: -0.45, type: 'emp' },
      { frac: 0.29, u: 0.0, type: 'shield' },
      { frac: 0.42, u: -0.4, type: 'shockwave' },
      { frac: 0.49, u: 0.4, type: 'nitro' },
      { frac: 0.58, u: 0.0, type: 'shield' },
      { frac: 0.7, u: -0.45, type: 'emp' },
      { frac: 0.77, u: 0.45, type: 'nitro' },
      { frac: 0.89, u: 0.0, type: 'shockwave' },
      { frac: 0.94, u: -0.35, type: 'nitro' }
    ],
    theme: {
      skyHex: '#242031',
      fogHex: '#2C2434',
      fogDensity: 0.0022,
      groundHex: '#1D2129',
      roadHex: '#242934',
      curbPrimaryHex: '#E5A93C',
      curbSecondaryHex: '#E8E9F4',
      accentHex: '#E5A93C',
      ambientHex: '#D8C7B8',
      sunHex: '#FFB668',
      sunPosition: [180, 120, -220],
      sceneryKind: 'harbor'
    }
  },
  'apex-switchback': {
    id: 'apex-switchback',
    name: 'Apex Canyon',
    subtitle: 'Technical S-bends, elevation climbs, and crest jumps',
    width: 30,
    checkpoints: 6,
    controlPoints: [
      { x: 0, y: 0, z: 0 },
      { x: 174, y: 2, z: 0 },
      { x: 312, y: 9, z: -90 },
      { x: 258, y: 14, z: -234 },
      { x: 114, y: 8, z: -210 },
      { x: 66, y: 11, z: -354 },
      { x: -90, y: 15, z: -456 },
      { x: -264, y: 8, z: -390 },
      { x: -210, y: 3, z: -240 },
      { x: -318, y: 1, z: -114 },
      { x: -198, y: 0, z: 12 }
    ],
    rampsFraction: [
      { startFrac: 0.25, endFrac: 0.275, uMin: -0.42, uMax: 0.42, height: 3.8 },
      { startFrac: 0.72, endFrac: 0.745, uMin: -0.42, uMax: 0.42, height: 3.5 }
    ],
    boostPadsFraction: [
      { startFrac: 0.12, endFrac: 0.14, uMin: -0.25, uMax: 0.25 },
      { startFrac: 0.51, endFrac: 0.53, uMin: 0.1, uMax: 0.5 },
      { startFrac: 0.88, endFrac: 0.9, uMin: -0.25, uMax: 0.25 }
    ],
    powerUpsFraction: [
      { frac: 0.09, u: 0.0, type: 'nitro' },
      { frac: 0.19, u: -0.42, type: 'shield' },
      { frac: 0.32, u: 0.4, type: 'emp' },
      { frac: 0.41, u: -0.38, type: 'shockwave' },
      { frac: 0.49, u: 0.0, type: 'nitro' },
      { frac: 0.61, u: 0.42, type: 'emp' },
      { frac: 0.68, u: -0.42, type: 'shield' },
      { frac: 0.79, u: 0.0, type: 'nitro' },
      { frac: 0.86, u: -0.4, type: 'shockwave' },
      { frac: 0.93, u: 0.38, type: 'nitro' }
    ],
    theme: {
      skyHex: '#202B38',
      fogHex: '#273444',
      fogDensity: 0.0021,
      groundHex: '#262423',
      roadHex: '#292D36',
      curbPrimaryHex: '#B1783F',
      curbSecondaryHex: '#E8E9F4',
      accentHex: '#CFAE7B',
      ambientHex: '#CFE0F5',
      sunHex: '#FFE4B8',
      sunPosition: [-140, 190, -180],
      sceneryKind: 'canyon'
    }
  },
  'neon-gridway': {
    id: 'neon-gridway',
    name: 'Midnight Gridway',
    subtitle: 'High-speed urban circuit with triple ramps and boosts',
    width: 36,
    checkpoints: 6,
    controlPoints: [
      { x: 0, y: 0, z: 0 },
      { x: 216, y: 0, z: 0 },
      { x: 372, y: 3, z: -102 },
      { x: 372, y: 6, z: -312 },
      { x: 210, y: 2, z: -432 },
      { x: 12, y: 0, z: -402 },
      { x: -138, y: 4, z: -486 },
      { x: -336, y: 5, z: -396 },
      { x: -348, y: 1, z: -186 },
      { x: -222, y: 0, z: -36 },
      { x: -114, y: 0, z: 0 }
    ],
    rampsFraction: [
      { startFrac: 0.13, endFrac: 0.155, uMin: -0.45, uMax: 0.45, height: 3.5 },
      { startFrac: 0.47, endFrac: 0.495, uMin: -0.45, uMax: 0.45, height: 3.8 },
      { startFrac: 0.78, endFrac: 0.805, uMin: -0.45, uMax: 0.45, height: 3.4 }
    ],
    boostPadsFraction: [
      { startFrac: 0.07, endFrac: 0.09, uMin: -0.5, uMax: -0.1 },
      { startFrac: 0.27, endFrac: 0.29, uMin: 0.1, uMax: 0.5 },
      { startFrac: 0.41, endFrac: 0.43, uMin: -0.25, uMax: 0.25 },
      { startFrac: 0.65, endFrac: 0.67, uMin: -0.45, uMax: -0.05 },
      { startFrac: 0.9, endFrac: 0.92, uMin: -0.25, uMax: 0.25 }
    ],
    powerUpsFraction: [
      { frac: 0.1, u: 0.45, type: 'nitro' },
      { frac: 0.19, u: -0.4, type: 'emp' },
      { frac: 0.24, u: 0.35, type: 'shield' },
      { frac: 0.33, u: -0.45, type: 'shockwave' },
      { frac: 0.39, u: 0.0, type: 'nitro' },
      { frac: 0.53, u: -0.4, type: 'emp' },
      { frac: 0.59, u: 0.4, type: 'shield' },
      { frac: 0.69, u: 0.0, type: 'nitro' },
      { frac: 0.74, u: -0.45, type: 'shockwave' },
      { frac: 0.84, u: 0.4, type: 'emp' },
      { frac: 0.88, u: -0.4, type: 'nitro' },
      { frac: 0.95, u: 0.0, type: 'shield' }
    ],
    theme: {
      skyHex: '#12151C',
      fogHex: '#161B25',
      fogDensity: 0.0024,
      groundHex: '#141821',
      roadHex: '#1E2430',
      curbPrimaryHex: '#38BDF8',
      curbSecondaryHex: '#E85D6C',
      accentHex: '#38BDF8',
      ambientHex: '#94A3B8',
      sunHex: '#B8D4FF',
      sunPosition: [120, 160, 120],
      sceneryKind: 'gridway'
    }
  }
};

export const TRACK_LIST: TrackDefinition[] = Object.values(TRACK_DEFINITIONS);

const trackCache = new Map<TrackId, TrackGeometryData>();

export function buildTrackGeometryData(trackId: TrackId): TrackGeometryData {
  const cached = trackCache.get(trackId);
  if (cached) return cached;

  const def = TRACK_DEFINITIONS[trackId];
  const dense = sampleClosedSpline(def.controlPoints, 1600);
  const cumLen: number[] = [0];
  let totalLen = 0;
  for (let i = 1; i <= dense.length; i++) {
    const prev = dense[i - 1];
    const curr = dense[i % dense.length];
    const dx = curr.x - prev.x;
    const dy = curr.y - prev.y;
    const dz = curr.z - prev.z;
    totalLen += Math.hypot(dx, dy, dz);
    cumLen.push(totalLen);
  }

  const uniformPts: Array<{ x: number; y: number; z: number; s: number }> = [];
  let denseIdx = 0;
  for (let k = 0; k < SAMPLE_COUNT; k++) {
    const targetS = (k / SAMPLE_COUNT) * totalLen;
    while (denseIdx < dense.length - 1 && cumLen[denseIdx + 1] < targetS) {
      denseIdx++;
    }
    const segLen = Math.max(1e-5, cumLen[denseIdx + 1] - cumLen[denseIdx]);
    const alpha = (targetS - cumLen[denseIdx]) / segLen;
    const a = dense[denseIdx];
    const b = dense[(denseIdx + 1) % dense.length];
    uniformPts.push({
      x: a.x + (b.x - a.x) * alpha,
      y: a.y + (b.y - a.y) * alpha,
      z: a.z + (b.z - a.z) * alpha,
      s: targetS
    });
  }

  const samples: TrackSample[] = [];
  for (let i = 0; i < SAMPLE_COUNT; i++) {
    const prev = uniformPts[(i - 1 + SAMPLE_COUNT) % SAMPLE_COUNT];
    const curr = uniformPts[i];
    const next = uniformPts[(i + 1) % SAMPLE_COUNT];
    const ddx = next.x - prev.x;
    const ddy = next.y - prev.y;
    const ddz = next.z - prev.z;
    const mag = Math.max(1e-5, Math.hypot(ddx, ddy, ddz));
    const tx = ddx / mag;
    const ty = ddy / mag;
    const tz = ddz / mag;
    // Right-hand horizontal normal in XZ plane: ( -tz, tx ) or ( tz, -tx )
    // With forward (tx, tz), right vector perpendicular in XZ is (-tz, tx) normalized
    const hMag = Math.max(1e-5, Math.hypot(tx, tz));
    const nx = -tz / hMag;
    const nz = tx / hMag;
    const slope = Math.asin(Math.max(-0.5, Math.min(0.5, ty)));
    samples.push({
      index: i,
      x: curr.x,
      y: curr.y,
      z: curr.z,
      tx,
      ty,
      tz,
      nx,
      nz,
      width: def.width,
      s: curr.s,
      slope
    });
  }

  const ramps: RampDef[] = def.rampsFraction.map((r, id) => ({
    id,
    sStart: r.startFrac * totalLen,
    sEnd: r.endFrac * totalLen,
    uMin: r.uMin,
    uMax: r.uMax,
    height: r.height
  }));

  const boostPads: BoostPadDef[] = def.boostPadsFraction.map((b, id) => ({
    id,
    sStart: b.startFrac * totalLen,
    sEnd: b.endFrac * totalLen,
    uMin: b.uMin,
    uMax: b.uMax
  }));

  const powerUpSpawns: PowerUpSpawnDef[] = def.powerUpsFraction.map((p, id) => ({
    id,
    s: p.frac * totalLen,
    u: p.u,
    type: p.type
  }));

  const built: TrackGeometryData = {
    id: def.id,
    name: def.name,
    subtitle: def.subtitle,
    width: def.width,
    length: totalLen,
    checkpoints: def.checkpoints,
    samples,
    ramps,
    boostPads,
    powerUpSpawns,
    theme: def.theme
  };

  trackCache.set(trackId, built);
  return built;
}

export function sampleTrackAtS(track: TrackGeometryData, rawS: number): TrackSample {
  const len = track.length;
  const s = ((rawS % len) + len) % len;
  const exactIdx = (s / len) * track.samples.length;
  const idx0 = Math.floor(exactIdx) % track.samples.length;
  const idx1 = (idx0 + 1) % track.samples.length;
  const t = exactIdx - Math.floor(exactIdx);
  const a = track.samples[idx0];
  const b = track.samples[idx1];
  return {
    index: idx0,
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: a.z + (b.z - a.z) * t,
    tx: a.tx + (b.tx - a.tx) * t,
    ty: a.ty + (b.ty - a.ty) * t,
    tz: a.tz + (b.tz - a.tz) * t,
    nx: a.nx + (b.nx - a.nx) * t,
    nz: a.nz + (b.nz - a.nz) * t,
    width: a.width,
    s,
    slope: a.slope + (b.slope - a.slope) * t
  };
}

export function findNearestTrackPoint(
  track: TrackGeometryData,
  x: number,
  z: number,
  hintIndex?: number
): NearestTrackPoint {
  const samples = track.samples;
  const n = samples.length;
  let bestIdx = 0;
  let bestDistSq = Infinity;

  if (hintIndex !== undefined && hintIndex >= 0 && hintIndex < n) {
    const windowRadius = 18;
    for (let offset = -windowRadius; offset <= windowRadius; offset++) {
      const idx = (hintIndex + offset + n) % n;
      const sp = samples[idx];
      const dx = x - sp.x;
      const dz = z - sp.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestIdx = idx;
      }
    }
    // Global fallback if car teleported or strayed far
    if (bestDistSq > track.width * track.width * 2.5) {
      bestDistSq = Infinity;
    }
  }

  if (bestDistSq === Infinity) {
    for (let i = 0; i < n; i++) {
      const sp = samples[i];
      const dx = x - sp.x;
      const dz = z - sp.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestIdx = i;
      }
    }
  }

  const curr = samples[bestIdx];
  const next = samples[(bestIdx + 1) % n];
  const segDx = next.x - curr.x;
  const segDz = next.z - curr.z;
  const segLenSq = Math.max(1e-5, segDx * segDx + segDz * segDz);
  const relX = x - curr.x;
  const relZ = z - curr.z;
  let projT = (relX * segDx + relZ * segDz) / segLenSq;

  // Also check previous segment if projT < 0
  if (projT < 0) {
    const prev = samples[(bestIdx - 1 + n) % n];
    const pDx = curr.x - prev.x;
    const pDz = curr.z - prev.z;
    const pLenSq = Math.max(1e-5, pDx * pDx + pDz * pDz);
    const pT = Math.max(0, Math.min(1, ((x - prev.x) * pDx + (z - prev.z) * pDz) / pLenSq));
    const cx = prev.x + pDx * pT;
    const cy = prev.y + (curr.y - prev.y) * pT;
    const cz = prev.z + pDz * pT;
    const tx = prev.tx + (curr.tx - prev.tx) * pT;
    const tz = prev.tz + (curr.tz - prev.tz) * pT;
    const hMag = Math.max(1e-5, Math.hypot(tx, tz));
    const tangentX = tx / hMag;
    const tangentZ = tz / hMag;
    const rightX = -tangentZ;
    const rightZ = tangentX;
    const lateralOffset = (x - cx) * rightX + (z - cz) * rightZ;
    const segStep = track.length / n;
    const s = (prev.s + pT * segStep) % track.length;
    return {
      index: (bestIdx - 1 + n) % n,
      s,
      lateralOffset,
      groundY: cy,
      slope: prev.slope + (curr.slope - prev.slope) * pT,
      tangentX,
      tangentZ,
      rightX,
      rightZ,
      width: curr.width
    };
  }

  projT = Math.max(0, Math.min(1, projT));
  const cx = curr.x + segDx * projT;
  const cy = curr.y + (next.y - curr.y) * projT;
  const cz = curr.z + segDz * projT;
  const tx = curr.tx + (next.tx - curr.tx) * projT;
  const tz = curr.tz + (next.tz - curr.tz) * projT;
  const hMag = Math.max(1e-5, Math.hypot(tx, tz));
  const tangentX = tx / hMag;
  const tangentZ = tz / hMag;
  const rightX = -tangentZ;
  const rightZ = tangentX;
  const lateralOffset = (x - cx) * rightX + (z - cz) * rightZ;
  const segStep = track.length / n;
  const s = (curr.s + projT * segStep) % track.length;

  return {
    index: bestIdx,
    s,
    lateralOffset,
    groundY: cy,
    slope: curr.slope + (next.slope - curr.slope) * projT,
    tangentX,
    tangentZ,
    rightX,
    rightZ,
    width: curr.width
  };
}
