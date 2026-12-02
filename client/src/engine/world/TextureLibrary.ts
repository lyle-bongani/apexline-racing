import * as THREE from 'three';
import type { QualityPreset } from '@apexline/shared';

/** PBR texture set folders under client/public/textures/<name>/{diff,nor,rough}.jpg */
export type PbrSetName = 'asphalt' | 'rock' | 'grass' | 'sand';
export type PbrChannel = 'diff' | 'nor' | 'rough';

export interface PbrBindOptions {
  /** Albedo tint applied once the real diffuse texture arrives (procedural fallback keeps its own colour). */
  pbrColor?: THREE.ColorRepresentation;
  normalScale?: number;
  /** Which channels to request; defaults depend on quality. */
  channels?: PbrChannel[];
  /** Called after any texture is applied (e.g. to tweak roughness). */
  onApplied?: (channel: PbrChannel) => void;
}

const TEXTURE_ROOT = '/textures';

/** Deterministic PRNG so procedural textures are identical every load. */
export function makeRng(seed: number): () => number {
  let s = seed % 2147483647;
  if (s <= 0) s += 2147483646;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

/** Tileable 2D value noise in [0,1] on an integer lattice of `period`. */
export function tileableValueNoise(period: number, seed: number): (x: number, y: number) => number {
  const rand = makeRng(seed);
  const lattice = new Float32Array(period * period);
  for (let i = 0; i < lattice.length; i++) lattice[i] = rand();
  const at = (ix: number, iy: number) => lattice[((iy % period) + period) % period * period + (((ix % period) + period) % period)];
  return (x: number, y: number) => {
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const sx = fx * fx * (3 - 2 * fx);
    const sy = fy * fy * (3 - 2 * fy);
    const a = at(x0, y0);
    const b = at(x0 + 1, y0);
    const c = at(x0, y0 + 1);
    const d = at(x0 + 1, y0 + 1);
    return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
  };
}

/**
 * Loads optional PBR maps with silent fallback. Every texture is shared per builder and disposed with it.
 */
export class TextureLibrary {
  private loader = new THREE.TextureLoader();
  private cache = new Map<string, Promise<THREE.Texture | null>>();
  private owned: THREE.Texture[] = [];
  private disposed = false;
  private readonly anisotropy: number;

  constructor(private quality: QualityPreset) {
    this.anisotropy = quality === 'low' ? 2 : 4;
  }

  /** Which channels a surface should use at the current quality. */
  channelsFor(importance: 'hero' | 'terrain'): PbrChannel[] {
    if (this.quality === 'low') return [];
    if (importance === 'hero') return ['diff', 'nor', 'rough'];
    return this.quality === 'high' ? ['diff', 'nor', 'rough'] : ['diff', 'nor'];
  }

  load(name: PbrSetName, channel: PbrChannel): Promise<THREE.Texture | null> {
    const key = `${name}/${channel}`;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const url = `${TEXTURE_ROOT}/${name}/${channel}.jpg`;
    const p = new Promise<THREE.Texture | null>((resolve) => {
      try {
        this.loader.load(
          url,
          (tex) => {
            if (this.disposed) {
              tex.dispose();
              resolve(null);
              return;
            }
            tex.wrapS = THREE.RepeatWrapping;
            tex.wrapT = THREE.RepeatWrapping;
            tex.anisotropy = this.anisotropy;
            tex.colorSpace = channel === 'diff' ? THREE.SRGBColorSpace : THREE.NoColorSpace;
            tex.needsUpdate = true;
            this.owned.push(tex);
            resolve(tex);
          },
          undefined,
          () => resolve(null)
        );
      } catch {
        resolve(null);
      }
    });
    this.cache.set(key, p);
    return p;
  }

  /**
   * Upgrades a material in place with the PBR set as each map arrives. If a map 404s/fails to decode the
   * material simply keeps its procedural fallback.
   */
  bind(mat: THREE.MeshStandardMaterial, name: PbrSetName, opts: PbrBindOptions = {}): void {
    const channels = opts.channels ?? this.channelsFor('terrain');
    for (const ch of channels) {
      void this.load(name, ch).then((tex) => {
        if (!tex || this.disposed) return;
        if (ch === 'diff') {
          mat.map = tex;
          if (opts.pbrColor !== undefined) mat.color.set(opts.pbrColor);
        } else if (ch === 'nor') {
          mat.normalMap = tex;
          const ns = opts.normalScale ?? 1;
          mat.normalScale.set(ns, ns);
        } else {
          mat.roughnessMap = tex;
        }
        mat.needsUpdate = true;
        opts.onApplied?.(ch);
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const t of this.owned) t.dispose();
    this.owned = [];
    this.cache.clear();
  }
}

/** Grayscale tileable fBm noise canvas (used as fallback albedo/roughness detail and puddle masks). */
export function createNoiseCanvas(
  size: number,
  seed: number,
  opts: { octaves?: number; basePeriod?: number; contrast?: number; bias?: number; speckle?: number } = {}
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(size, size);
  const octaves = opts.octaves ?? 4;
  const basePeriod = opts.basePeriod ?? 4;
  const contrast = opts.contrast ?? 1;
  const bias = opts.bias ?? 0;
  const speckle = opts.speckle ?? 0;
  const noises: Array<(x: number, y: number) => number> = [];
  for (let o = 0; o < octaves; o++) noises.push(tileableValueNoise(basePeriod << o, seed + o * 101));
  const rand = makeRng(seed * 7 + 3);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let v = 0;
      let amp = 0.5;
      let norm = 0;
      for (let o = 0; o < octaves; o++) {
        const period = basePeriod << o;
        v += noises[o]((x / size) * period, (y / size) * period) * amp;
        norm += amp;
        amp *= 0.5;
      }
      v = v / norm;
      v = (v - 0.5) * contrast + 0.5 + bias;
      if (speckle > 0) v += (rand() - 0.5) * speckle;
      const c = Math.max(0, Math.min(255, Math.round(v * 255)));
      const idx = (y * size + x) * 4;
      img.data[idx] = c;
      img.data[idx + 1] = c;
      img.data[idx + 2] = c;
      img.data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

export function canvasTexture(canvas: HTMLCanvasElement, srgb: boolean, anisotropy = 4): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.anisotropy = anisotropy;
  return tex;
}
