import * as THREE from 'three';
import type { QualityPreset, TrackGeometryData } from '@apexline/shared';
import { makeRng } from './TextureLibrary.js';

export interface ResourceTracker {
  geo<T extends THREE.BufferGeometry>(g: T): T;
  mat<T extends THREE.Material>(m: T): T;
  tex<T extends THREE.Texture>(t: T): T;
}

export interface Atmosphere {
  fogColor: THREE.Color;
  fogDensity: number;
}

const SKY_RADIUS = 890;
const NEAR_RING = 690;
const FAR_RING = 820;
const SUN_DIST = 860;

/** Per-theme haze & palette. Fog colour is matched to the sky just above the horizon so geometry melts into it. */
export function atmosphereFor(kind: 'harbor' | 'canyon' | 'gridway'): Atmosphere {
  if (kind === 'harbor') return { fogColor: new THREE.Color('#9C6460'), fogDensity: 0.0027 };
  if (kind === 'canyon') return { fogColor: new THREE.Color('#9E8A78'), fogDensity: 0.0023 };
  return { fogColor: new THREE.Color('#18204A'), fogDensity: 0.0031 };
}

/**
 * Keep an object centred on the camera in XZ (infinitely distant backdrop): no parallax, never clipped by the far plane.
 * Must be a direct child of an un-transformed group (TrackBuilder.group sits at the origin).
 */
function followCamera(obj: THREE.Object3D, y: number, offX = 0, offZ = 0, scale?: THREE.Vector3): void {
  obj.frustumCulled = false;
  obj.matrixAutoUpdate = false;
  obj.onBeforeRender = (_r, _s, camera) => {
    const e = camera.matrixWorld.elements;
    if (scale) obj.matrixWorld.makeScale(scale.x, scale.y, scale.z);
    else obj.matrixWorld.identity();
    obj.matrixWorld.setPosition(e[12] + offX, y, e[14] + offZ);
  };
}

/** Periodic ridge function of azimuth (seamless at 2*PI). */
function ridgeFn(seed: number, octaves: Array<[number, number]>): (a: number) => number {
  const rand = makeRng(seed);
  const phases = octaves.map(() => rand() * Math.PI * 2);
  return (a: number) => {
    let v = 0;
    let norm = 0;
    octaves.forEach(([freq, amp], i) => {
      // Sharpened sine (ridged) gives craggier peaks than plain sin
      const sv = Math.sin(a * freq + phases[i]);
      v += (1 - Math.abs(sv)) * amp;
      norm += amp;
    });
    return v / norm; // 0..1
  };
}

function createSkylineTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 1024, 256);
  const rand = makeRng(8080);
  const windowColors = ['#2EE8FF', '#FF3B9A', '#FFB347', '#F4F1E8'];
  let x = 0;
  while (x < 1024) {
    const bWidth = Math.round(16 + rand() * 36);
    const bHeight = Math.round(70 + rand() * 160);
    const topY = 256 - bHeight;
    const shade = Math.round(10 + rand() * 12);
    ctx.fillStyle = `rgb(${shade},${shade + 4},${shade + 16})`;
    const drawRect = (rx: number, ry: number, rw: number, rh: number) => {
      ctx.fillRect(rx, ry, rw, rh);
      if (rx + rw > 1024) ctx.fillRect(rx - 1024, ry, rw, rh);
    };
    drawRect(x, topY, bWidth + 1, bHeight);
    if (bHeight > 160 && rand() > 0.4) {
      const crownW = Math.max(6, Math.round(bWidth * 0.45));
      const crownH = Math.round(10 + rand() * 22);
      drawRect(x + Math.round((bWidth - crownW) * 0.5), topY - crownH, crownW, crownH);
      // Aircraft warning beacon
      ctx.fillStyle = '#FF3B4E';
      drawRect(x + Math.round(bWidth * 0.5) - 1, topY - crownH - 3, 3, 3);
    }
    const winColor = windowColors[Math.floor(rand() * windowColors.length)];
    for (let wy = topY + 8; wy < 248; wy += 8) {
      if (rand() < 0.3) continue;
      for (let wx = x + 3; wx < x + bWidth - 4; wx += 5) {
        if (rand() < 0.45) {
          ctx.fillStyle = rand() < 0.8 ? winColor : '#F4F1E8';
          ctx.globalAlpha = 0.55 + rand() * 0.45;
          drawRect(wx, wy, 2, 3);
          ctx.globalAlpha = 1;
        }
      }
    }
    x += bWidth - Math.round(rand() * 3);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

function createGlowTexture(inner: string, outer: string, soft: boolean): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(64, 64, soft ? 4 : 10, 64, 64, soft ? 64 : 58);
  grad.addColorStop(0, inner);
  grad.addColorStop(soft ? 0.3 : 0.55, inner);
  grad.addColorStop(soft ? 0.65 : 0.75, outer);
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/** Builds a ring band (open cylinder, inward-facing) with per-vertex heights & colours. */
function buildRingGeometry(
  radius: number,
  segments: number,
  baseY: number,
  heightAt: (a: number) => number,
  colorBottom: THREE.Color,
  colorTop: (a: number, h: number) => THREE.Color,
  uvRepeat = 1
): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  for (let i = 0; i <= segments; i++) {
    const a = (i / segments) * Math.PI * 2;
    const x = Math.sin(a) * radius;
    const z = Math.cos(a) * radius;
    const h = heightAt(a);
    const top = colorTop(a, h);
    pos.push(x, baseY, z, x, h, z);
    col.push(colorBottom.r, colorBottom.g, colorBottom.b, top.r, top.g, top.b);
    uv.push((i / segments) * uvRepeat, 0, (i / segments) * uvRepeat, 1);
    if (i < segments) {
      const b = i * 2;
      // Inward-facing winding (camera sits inside the ring)
      idx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

export function buildFarField(
  track: TrackGeometryData,
  quality: QualityPreset,
  atmo: Atmosphere,
  res: ResourceTracker,
  /** Procedural sky dome + sun sprites. Disabled when an HDR background is active (medium/high). */
  includeSky = quality === 'low'
): THREE.Object3D[] {
  const out: THREE.Object3D[] = [];
  const kind = track.theme.sceneryKind;
  const sunPos = track.theme.sunPosition;
  const sunLen = Math.max(1e-5, Math.hypot(sunPos[0], sunPos[2]));
  const sunDirX = sunPos[0] / sunLen;
  const sunDirZ = sunPos[2] / sunLen;
  const sunAz = Math.atan2(sunDirX, sunDirZ);
  const fog = atmo.fogColor;

  if (includeSky) buildSkyAndSun();
  function buildSkyAndSun(): void {
  // ---------- Sky dome ----------
  const cHorizon = new THREE.Color();
  const cMid = new THREE.Color();
  const cZenith = new THREE.Color();
  const cSunWarm = new THREE.Color();
  if (kind === 'harbor') {
    cHorizon.set('#F29052');
    cMid.set('#6A3E70');
    cZenith.set('#1B1733');
    cSunWarm.set('#FFC888');
  } else if (kind === 'canyon') {
    cHorizon.set('#E8A866');
    cMid.set('#5878A0');
    cZenith.set('#17294A');
    cSunWarm.set('#FFE2A8');
  } else {
    cHorizon.set('#2A4C8C');
    cMid.set('#141F4C');
    cZenith.set('#060A1A');
    cSunWarm.set('#5AD8FF');
  }

  const skyGeo = res.geo(new THREE.SphereGeometry(SKY_RADIUS, 32, 16));
  const pos = skyGeo.getAttribute('position');
  const colors = new Float32Array(pos.count * 3);
  const tmp = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const vx = pos.getX(i);
    const vy = pos.getY(i);
    const vz = pos.getZ(i);
    const r = Math.max(1e-5, Math.hypot(vx, vy, vz));
    const h = vy / r;
    if (h < 0.0) {
      tmp.copy(fog);
    } else if (h < 0.035) {
      tmp.copy(fog).lerp(cHorizon, h / 0.035);
    } else if (h < 0.26) {
      tmp.copy(cHorizon).lerp(cMid, Math.pow((h - 0.035) / 0.225, 0.8));
    } else {
      tmp.copy(cMid).lerp(cZenith, Math.pow((h - 0.26) / 0.74, 0.85));
    }
    const hl = Math.max(1e-5, Math.hypot(vx, vz));
    const azDot = Math.max(0, (vx / hl) * sunDirX + (vz / hl) * sunDirZ);
    const band = Math.exp(-Math.pow((h - 0.06) * 4.2, 2));
    tmp.lerp(cSunWarm, Math.pow(azDot, 3) * band * 0.55);
    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }
  skyGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const skyMat = res.mat(
    new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, depthWrite: false, fog: false })
  );
  const sky = new THREE.Mesh(skyGeo, skyMat);
  sky.renderOrder = 2; // draw after near opaques: early-z rejects most sky fragments
  followCamera(sky, 0);
  out.push(sky);

  // ---------- Sun / moon ----------
  const sunElevAngle = kind === 'harbor' ? 0.045 : kind === 'canyon' ? 0.075 : 0.16;
  const sunY = Math.tan(sunElevAngle) * SUN_DIST;
  const discTex = res.tex(
    kind === 'harbor'
      ? createGlowTexture('#FFF3D6', '#FF8E42', false)
      : kind === 'canyon'
        ? createGlowTexture('#FFF8E4', '#F5BA64', false)
        : createGlowTexture('#EAF8FF', '#7FD3F8', false)
  );
  const haloTex = res.tex(
    kind === 'harbor'
      ? createGlowTexture('rgba(255,150,80,0.75)', 'rgba(255,110,70,0.18)', true)
      : kind === 'canyon'
        ? createGlowTexture('rgba(255,200,120,0.7)', 'rgba(245,170,90,0.15)', true)
        : createGlowTexture('rgba(90,200,255,0.55)', 'rgba(60,120,255,0.12)', true)
  );
  const haloMat = res.mat(
    new THREE.SpriteMaterial({
      map: haloTex,
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      fog: false,
      toneMapped: false
    })
  );
  const discMat = res.mat(
    new THREE.SpriteMaterial({ map: discTex, transparent: true, depthWrite: false, fog: false, toneMapped: false })
  );
  const halo = new THREE.Sprite(haloMat);
  followCamera(halo, sunY, sunDirX * SUN_DIST, sunDirZ * SUN_DIST, new THREE.Vector3(560, 300, 1));
  const disc = new THREE.Sprite(discMat);
  const discSize = kind === 'gridway' ? 70 : 110;
  followCamera(disc, sunY, sunDirX * SUN_DIST, sunDirZ * SUN_DIST, new THREE.Vector3(discSize, discSize, 1));
  out.push(halo, disc);
  }

  // ---------- Horizon silhouettes ----------
  const segs = quality === 'low' ? 96 : 192;
  const angDist = (a: number) => {
    let d = Math.abs(a - sunAz) % (Math.PI * 2);
    if (d > Math.PI) d = Math.PI * 2 - d;
    return d;
  };

  if (kind === 'gridway') {
    // Near: textured neon skyline ring. Far: hazy stepped-block silhouette ring (vertex coloured).
    const skylineTex = res.tex(createSkylineTexture());
    const nearH = 150;
    const nearGeo = res.geo(
      buildRingGeometry(NEAR_RING, 96, -20, () => nearH - 20, new THREE.Color(1, 1, 1), () => new THREE.Color(1, 1, 1), 5)
    );
    const nearMat = res.mat(
      new THREE.MeshBasicMaterial({
        map: skylineTex,
        color: new THREE.Color(1.35, 1.35, 1.45),
        alphaTest: 0.5,
        side: THREE.FrontSide,
        fog: false
      })
    );
    const near = new THREE.Mesh(nearGeo, nearMat);
    near.renderOrder = 1;
    followCamera(near, 0);
    out.push(near);

    const rand = makeRng(4242);
    const blocks = 140;
    const blockH: number[] = [];
    for (let i = 0; i < blocks; i++) blockH.push(60 + rand() * 170);
    const farTop = fog.clone().lerp(new THREE.Color('#0B1030'), 0.45);
    const farGeo = res.geo(
      buildRingGeometry(
        FAR_RING,
        blocks * 4,
        -30,
        (a) => {
          const t = (a / (Math.PI * 2)) * blocks;
          return blockH[Math.floor(t) % blocks];
        },
        fog,
        () => farTop
      )
    );
    const farMat = res.mat(new THREE.MeshBasicMaterial({ vertexColors: true, fog: false }));
    const far = new THREE.Mesh(farGeo, farMat);
    far.renderOrder = 1;
    followCamera(far, 0);
    out.push(far);
    return out;
  }

  const nearRidge = ridgeFn(kind === 'canyon' ? 911 : 313, [
    [3, 1],
    [7, 0.55],
    [13, 0.3],
    [29, 0.16],
    [53, 0.08]
  ]);
  const farRidge = ridgeFn(kind === 'canyon' ? 577 : 191, [
    [2, 1],
    [5, 0.6],
    [11, 0.3],
    [23, 0.14]
  ]);

  const nearTopCol = kind === 'canyon' ? new THREE.Color('#3E3C48') : new THREE.Color('#3A2638');
  const farTopCol = kind === 'canyon' ? new THREE.Color('#77768A') : new THREE.Color('#71495A');
  const snowCol = new THREE.Color('#C9CCD8');

  const dip = (a: number) => {
    // Harbor: open sea toward the sunset. Canyon: a valley notch where the sun sets.
    const d = angDist(a);
    const w = kind === 'harbor' ? 1.1 : 0.45;
    const depth = kind === 'harbor' ? 0.96 : 0.6;
    return 1 - depth * Math.exp(-Math.pow(d / w, 2));
  };

  const nearMax = kind === 'canyon' ? 150 : 70;
  const farMax = kind === 'canyon' ? 260 : 120;

  const nearGeo = buildRingGeometry(
    NEAR_RING,
    segs,
    -40,
    (a) => (12 + nearRidge(a) * nearMax) * dip(a),
    fog,
    (_a, h) => fog.clone().lerp(nearTopCol, Math.min(1, 0.55 + h / (nearMax * 2.2)))
  );
  const farGeo = buildRingGeometry(
    FAR_RING,
    segs,
    -40,
    (a) => (30 + farRidge(a) * farMax) * dip(a),
    fog,
    (_a, h) => {
      const c = fog.clone().lerp(farTopCol, 0.42);
      if (kind === 'canyon' && h > farMax * 0.72) c.lerp(snowCol, Math.min(0.55, (h - farMax * 0.72) / (farMax * 0.4)));
      return c;
    }
  );
  // Merge both silhouette rings into a single draw call
  const merged = new THREE.BufferGeometry();
  const np = nearGeo.getAttribute('position').array as Float32Array;
  const fp = farGeo.getAttribute('position').array as Float32Array;
  const nc = nearGeo.getAttribute('color').array as Float32Array;
  const fc = farGeo.getAttribute('color').array as Float32Array;
  const mp = new Float32Array(np.length + fp.length);
  mp.set(fp, 0);
  mp.set(np, fp.length);
  const mc = new Float32Array(nc.length + fc.length);
  mc.set(fc, 0);
  mc.set(nc, fc.length);
  const ni = nearGeo.getIndex()!.array;
  const fi = farGeo.getIndex()!.array;
  const off = fp.length / 3;
  const mi: number[] = Array.from(fi);
  for (let i = 0; i < ni.length; i++) mi.push(ni[i] + off);
  merged.setAttribute('position', new THREE.BufferAttribute(mp, 3));
  merged.setAttribute('color', new THREE.BufferAttribute(mc, 3));
  merged.setIndex(mi);
  nearGeo.dispose();
  farGeo.dispose();
  res.geo(merged);

  const mtnMat = res.mat(new THREE.MeshBasicMaterial({ vertexColors: true, fog: false }));
  const mountains = new THREE.Mesh(merged, mtnMat);
  mountains.renderOrder = 1;
  followCamera(mountains, 0);
  out.push(mountains);
  return out;
}
