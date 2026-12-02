import * as THREE from 'three';
import type { VehicleNetState } from '@apexline/shared';
import { sharedAssetLoader } from './AssetLoader.js';

// Pre-allocated colors & state trackers for zero-allocation per-frame updates
const FLAME_OUTER_AMBER = new THREE.Color('#FF8C24');
const FLAME_OUTER_CYAN = new THREE.Color('#22D3EE');
const FLAME_CORE_WHITE = new THREE.Color('#FFFFFF');
const FLAME_CORE_CYAN = new THREE.Color('#B8F4FF');
const UNDERGLOW_CYAN = new THREE.Color('#22D3EE');
const UNDERGLOW_AMBER = new THREE.Color('#FF9F1C');
const tempUnderglowColor = new THREE.Color();
const tempChassisVec = new THREE.Vector3();
const tempChassisMat4 = new THREE.Matrix4();
const baseUnderglowColors = new WeakMap<THREE.MeshBasicMaterial, THREE.Color>();

/** Height of the body roll/pitch pivot above the ground (m). */
const BODY_PIVOT_Y = 0.45;
/** Visual wheel radius used for spin rate (m). */
const WHEEL_RADIUS = 0.34;
/** Max wheel spin per frame (rad): avoids stroboscopic wagon-wheel aliasing at speed. */
const MAX_WHEEL_SPIN_PER_FRAME = 0.5;
/** Max front-wheel steer angle (rad). */
const MAX_STEER_ANGLE = 0.38;

/**
 * Car model roster. Slot N uses entry N % length. Any entry whose file is missing or fails to
 * parse falls back to the bundled models (ferrari.glb on even slots, chassis/wheel Draco pair on odd).
 * Drop replacement cars at client/public/models/cars/<name>.glb and list them here
 * (or call setCarModelRoster at startup).
 */
export interface CarModelSpec {
  url: string;
  /** Yaw (radians) that makes the model face +Z. Omit to auto-detect from light/mesh names. */
  yaw?: number;
  /** Target body length in metres (default 4.45). */
  length?: number;
  /** Rotate 180° after auto-orientation (model faced backwards in game). */
  flip?: boolean;
}

// Fictional, unbranded cars by mk2design (CC BY 4.0 — see public/models/cars/CREDITS.txt).
// Slot N uses entry N % length; polizia.glb is reserved for a future pursuit mode.
export const CAR_MODEL_ROSTER: CarModelSpec[] = [
  { url: '/models/cars/cheetah.glb', length: 4.5, flip: true },
  { url: '/models/cars/azura.glb', length: 4.55, flip: true },
  { url: '/models/cars/toyama.glb', length: 4.6, flip: true }
];

export function setCarModelRoster(specs: CarModelSpec[]): void {
  CAR_MODEL_ROSTER.length = 0;
  CAR_MODEL_ROSTER.push(...specs);
}

const FERRARI_SPEC: CarModelSpec = { url: '/models/ferrari.glb', yaw: Math.PI, length: 4.45 };
const LEGACY_CHASSIS_URL = '/models/chassis-draco.glb';
const LEGACY_WHEEL_URL = '/models/wheel-draco.glb';
const missingModelUrls = new Set<string>();

export type PowerUpBadgeKind = 'nitro' | 'emp' | 'shield' | 'shockwave';

export interface CarVisualInstance {
  root: THREE.Group;
  /** Body roll/pitch pivot (sprung mass). Wheels and contact shadow live outside it. */
  bodyGroup: THREE.Group;
  frontWheelPivots: [THREE.Group, THREE.Group];
  wheels: THREE.Mesh[];
  tailLightMat: THREE.MeshStandardMaterial;
  tailPoolMat?: THREE.MeshBasicMaterial;
  flameMeshes: [THREE.Mesh, THREE.Mesh];
  flameCoreMeshes?: [THREE.Mesh, THREE.Mesh];
  underglowMat?: THREE.MeshBasicMaterial;
  paintMaterials?: THREE.MeshStandardMaterial[];
  sideSkirtMat?: THREE.MeshStandardMaterial;
  shieldMesh: THREE.Mesh;
  tagSprite: THREE.Sprite;
  powerUpBadgeSprite?: THREE.Sprite;
  modelFrontWheels?: THREE.Object3D[];
  modelAllWheels?: THREE.Object3D[];
  modelWheelSpinDir?: 1 | -1;
  /** Slope-following group (pitch only) holding body, wheels and ground decals. */
  tiltGroup?: THREE.Group;
  shadowMat?: THREE.MeshBasicMaterial;
  dispose: () => void;
}

interface CarAnimState {
  steer: number;
  pitch: number;
  roll: number;
  accelPitch: number;
  prevSpeed: number;
  brake: number;
  shadow: number;
}
const animStates = new WeakMap<CarVisualInstance, CarAnimState>();

type CarMatRole =
  | 'paint'
  | 'glass'
  | 'tail'
  | 'head'
  | 'signal'
  | 'chrome'
  | 'rim'
  | 'rubber'
  | 'trim'
  | 'carbon'
  | 'interior'
  | 'keep';

/** Classify a GLB material slot by mesh/material names (falls back to the original material's look). */
function classifyCarMaterial(meshName: string, mat: THREE.Material | undefined, isWheelModel: boolean): CarMatRole {
  const c = `${meshName} ${mat?.name ?? ''}`.toLowerCase();
  if (/yellow|badge|logo|emblem|decal|license|plate|_0098|dodgerblue/.test(c)) return 'keep';
  if (/\bnuts?\b|bolt|lug/.test(c)) return 'chrome';
  if (/leather|carpet|interior|seat|steering|dashboard|\bdash\b|meter|pointer/.test(c)) return 'interior';
  if (/taillight|tail_?light|brake_?light|lights?_red|rear_?light|lamp_?rear/.test(c)) return 'tail';
  if (/head_?light|projector|front_?light|lamp_?front|\bleds?\b|\bdrl\b/.test(c)) return 'head';
  if (/turn_?signal|indicator|blinker/.test(c)) return 'signal';
  if (/glass|window|windshield|windscreen|canopy/.test(c)) return 'glass';
  if (/tire|tyre|rubber/.test(c)) return 'rubber';
  if (/chrome|exhaust_?tip/.test(c)) return 'chrome';
  if (/\brim|alloy|metal|brake|disc|caliper/.test(c)) return 'rim';
  if (/carbon/.test(c)) return 'carbon';
  if (/accent/.test(c)) return 'trim';
  if (!isWheelModel && /body|paint|livery|shell|hood|bonnet|fender|door|roof|quarter|spoiler|chassis/.test(c)) {
    return 'paint';
  }
  if (/trim|grill|plastic|black|undercarriage|underbody|floor|diffuser|intake|wiper|mirror/.test(c)) return 'trim';

  const std = mat as THREE.MeshStandardMaterial | undefined;
  if (std && std.isMeshStandardMaterial) {
    const lum = std.color ? std.color.r * 0.3 + std.color.g * 0.59 + std.color.b * 0.11 : 0.5;
    if (isWheelModel) return lum < 0.01 ? 'rubber' : 'rim';
    if (std.transparent || std.opacity < 0.9) return 'glass';
    if (std.emissive && std.emissive.r > 0.5 && std.emissive.g < 0.25 && std.emissive.b < 0.25) return 'tail';
    if (lum < 0.12 && (std.roughness ?? 0.5) > 0.45) return 'trim';
  }
  return 'keep';
}

function orientChassisForwardZ(chassisScene: THREE.Object3D): void {
  chassisScene.updateMatrixWorld(true);
  const rawBox = new THREE.Box3().setFromObject(chassisScene);
  const rawSize = rawBox.getSize(new THREE.Vector3());

  if (rawSize.x > rawSize.z * 1.15) {
    chassisScene.rotation.y = Math.PI / 2;
    chassisScene.updateMatrixWorld(true);
  }

  const box = new THREE.Box3().setFromObject(chassisScene);
  const centerZ = (box.min.z + box.max.z) * 0.5;
  const lenZ = Math.max(0.1, box.max.z - box.min.z);

  let rearHintZ = 0;
  let rearHintCount = 0;
  let frontHintZ = 0;
  let frontHintCount = 0;
  const meshBox = new THREE.Box3();
  const meshCenter = new THREE.Vector3();

  chassisScene.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    const n = mesh.name;
    if (/tail|rear|brake/i.test(n)) {
      meshBox.setFromObject(mesh);
      meshBox.getCenter(meshCenter);
      rearHintZ += meshCenter.z;
      rearHintCount++;
    } else if (/head|front/i.test(n)) {
      meshBox.setFromObject(mesh);
      meshBox.getCenter(meshCenter);
      frontHintZ += meshCenter.z;
      frontHintCount++;
    }
  });

  if (rearHintCount > 0 || frontHintCount > 0) {
    const rearAvg = rearHintCount > 0 ? rearHintZ / rearHintCount : centerZ;
    const frontAvg = frontHintCount > 0 ? frontHintZ / frontHintCount : centerZ;
    if ((rearHintCount > 0 && rearAvg > centerZ) || (frontHintCount > 0 && frontAvg < centerZ)) {
      chassisScene.rotation.y += Math.PI;
    }
    return;
  }

  const posZLimit = box.max.z - lenZ * 0.2;
  const negZLimit = box.min.z + lenZ * 0.2;
  let posZMaxY = -Infinity;
  let negZMaxY = -Infinity;

  chassisScene.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry || /shadow/i.test(mesh.name)) return;
    const pos = mesh.geometry.attributes.position;
    if (!pos) return;
    tempChassisMat4.copy(mesh.matrixWorld);
    const step = Math.max(1, Math.floor(pos.count / 2000));
    for (let i = 0; i < pos.count; i += step) {
      tempChassisVec.fromBufferAttribute(pos, i).applyMatrix4(tempChassisMat4);
      if (tempVecInRange(tempChassisVec.z, posZLimit, true) && tempChassisVec.y > posZMaxY) {
        posZMaxY = tempChassisVec.y;
      }
      if (tempVecInRange(tempChassisVec.z, negZLimit, false) && tempChassisVec.y > negZMaxY) {
        negZMaxY = tempChassisVec.y;
      }
    }
  });

  const height = Math.max(0.1, box.max.y - box.min.y);
  if (posZMaxY > -Infinity && negZMaxY > -Infinity && posZMaxY > negZMaxY + height * 0.05) {
    chassisScene.rotation.y += Math.PI;
  }
}

function tempVecInRange(z: number, limit: number, greater: boolean): boolean {
  return greater ? z >= limit : z <= limit;
}

function createExtrudedProfile(
  points: ReadonlyArray<readonly [number, number]>,
  width: number,
  _bevelSize = 0
): THREE.ExtrudeGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i++) {
    shape.lineTo(points[i][0], points[i][1]);
  }
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: width,
    bevelEnabled: false,
    curveSegments: 1
  });
  // Map 2D (x -> +Z forward, y -> +Y up) and center symmetrically along X
  geo.rotateY(-Math.PI / 2);
  geo.translate(width * 0.5, 0, 0);
  geo.computeVertexNormals();
  return geo;
}

function createWheelArchGeometry(): THREE.ExtrudeGeometry {
  const rInner = 0.47;
  const rOuter = 0.60;
  const shape = new THREE.Shape();
  const segs = 6;
  // Outer arch from rear (-0.58) to front (+0.58)
  for (let i = 0; i <= segs; i++) {
    const a = Math.PI - (i / segs) * Math.PI;
    const x = Math.cos(a) * rOuter;
    const y = 0.42 + Math.sin(a) * (rOuter * 0.88);
    if (i === 0) shape.moveTo(x, y);
    else shape.lineTo(x, y);
  }
  // Inner wheel well clearance arc back to start
  for (let i = segs; i >= 0; i--) {
    const a = Math.PI - (i / segs) * Math.PI;
    const x = Math.cos(a) * rInner;
    const y = 0.42 + Math.sin(a) * (rInner * 0.92);
    shape.lineTo(x, y);
  }
  shape.closePath();

  const width = 0.34;
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: width,
    bevelEnabled: false,
    curveSegments: 1
  });
  geo.rotateY(-Math.PI / 2);
  geo.translate(width * 0.5, 0, 0);
  geo.computeVertexNormals();
  return geo;
}

function createUnderglowTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  ctx.clearRect(0, 0, 128, 256);
  ctx.save();
  ctx.translate(64, 128);
  ctx.scale(0.62, 1.15);
  const grad = ctx.createRadialGradient(0, 0, 14, 0, 0, 96);
  grad.addColorStop(0, 'rgba(255, 255, 255, 0.92)');
  grad.addColorStop(0.45, 'rgba(255, 255, 255, 0.48)');
  grad.addColorStop(0.78, 'rgba(255, 255, 255, 0.12)');
  grad.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(0, 0, 96, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createHeadlightConeTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  ctx.clearRect(0, 0, 256, 256);

  // UV v=1 (top of canvas, y=0) sits near the front bumper (+Z); y=256 is far forward
  for (const side of [-1, 1]) {
    ctx.save();
    ctx.translate(128 + side * 44, 118);
    ctx.rotate(-side * 0.08);
    ctx.scale(0.46, 1.05);
    const beamGrad = ctx.createRadialGradient(0, -18, 4, 0, 0, 108);
    beamGrad.addColorStop(0, 'rgba(234, 244, 255, 0.92)');
    beamGrad.addColorStop(0.28, 'rgba(234, 244, 255, 0.56)');
    beamGrad.addColorStop(0.62, 'rgba(234, 244, 255, 0.18)');
    beamGrad.addColorStop(1, 'rgba(234, 244, 255, 0)');
    ctx.fillStyle = beamGrad;
    ctx.beginPath();
    ctx.arc(0, 0, 108, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();

    // Brighter inner hotspot right ahead of each LED strip
    ctx.save();
    ctx.translate(128 + side * 34, 46);
    ctx.rotate(-side * 0.06);
    ctx.scale(0.32, 0.65);
    const coreGrad = ctx.createRadialGradient(0, 0, 2, 0, 0, 54);
    coreGrad.addColorStop(0, 'rgba(234, 244, 255, 0.85)');
    coreGrad.addColorStop(0.45, 'rgba(234, 244, 255, 0.32)');
    coreGrad.addColorStop(1, 'rgba(234, 244, 255, 0)');
    ctx.fillStyle = coreGrad;
    ctx.beginPath();
    ctx.arc(0, 0, 54, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // Smooth fade-in at bumper and gradual falloff forward to prevent quad seams
  ctx.save();
  ctx.globalCompositeOperation = 'destination-in';
  const fadeMask = ctx.createLinearGradient(0, 0, 0, 256);
  fadeMask.addColorStop(0, 'rgba(255, 255, 255, 0)');
  fadeMask.addColorStop(0.06, 'rgba(255, 255, 255, 1)');
  fadeMask.addColorStop(0.45, 'rgba(255, 255, 255, 0.72)');
  fadeMask.addColorStop(0.82, 'rgba(255, 255, 255, 0.22)');
  fadeMask.addColorStop(1, 'rgba(255, 255, 255, 0)');
  ctx.fillStyle = fadeMask;
  ctx.fillRect(0, 0, 256, 256);
  ctx.restore();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createTaillightPoolTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;

  ctx.clearRect(0, 0, 128, 128);

  // Wide crimson reflection pool trailing behind the rear tail-light bar
  ctx.save();
  ctx.translate(64, 76);
  ctx.scale(1.0, 0.9);
  const poolGrad = ctx.createRadialGradient(0, 0, 6, 0, 0, 56);
  poolGrad.addColorStop(0, 'rgba(255, 42, 77, 0.95)');
  poolGrad.addColorStop(0.35, 'rgba(255, 42, 77, 0.56)');
  poolGrad.addColorStop(0.72, 'rgba(255, 42, 77, 0.16)');
  poolGrad.addColorStop(1, 'rgba(255, 42, 77, 0)');
  ctx.fillStyle = poolGrad;
  ctx.beginPath();
  ctx.arc(0, 0, 56, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Subtle twin left/right tail-cluster reflections
  for (const cx of [40, 88]) {
    const sideGrad = ctx.createRadialGradient(cx, 88, 2, cx, 88, 28);
    sideGrad.addColorStop(0, 'rgba(255, 42, 77, 0.45)');
    sideGrad.addColorStop(0.55, 'rgba(255, 42, 77, 0.16)');
    sideGrad.addColorStop(1, 'rgba(255, 42, 77, 0)');
    ctx.fillStyle = sideGrad;
    ctx.beginPath();
    ctx.arc(cx, 88, 28, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function createPowerUpBadgeTexture(kind: PowerUpBadgeKind): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 128, 128);

  const palettes: Record<PowerUpBadgeKind, { primary: string; core: string; glow: string; glowZero: string }> = {
    nitro: {
      primary: '#FFB347',
      core: '#FFF3D6',
      glow: 'rgba(255, 179, 71, 0.52)',
      glowZero: 'rgba(255, 179, 71, 0)'
    },
    emp: {
      primary: '#2EE8FF',
      core: '#E4FCFF',
      glow: 'rgba(46, 232, 255, 0.52)',
      glowZero: 'rgba(46, 232, 255, 0)'
    },
    shield: {
      primary: '#34D399',
      core: '#D1FAE5',
      glow: 'rgba(52, 211, 153, 0.50)',
      glowZero: 'rgba(52, 211, 153, 0)'
    },
    shockwave: {
      primary: '#FF3B9A',
      core: '#FFD6EB',
      glow: 'rgba(255, 59, 154, 0.52)',
      glowZero: 'rgba(255, 59, 154, 0)'
    }
  };
  const palette = palettes[kind];

  const aura = ctx.createRadialGradient(64, 64, 6, 64, 64, 58);
  aura.addColorStop(0, palette.glow);
  aura.addColorStop(0.65, palette.glowZero);
  aura.addColorStop(1, palette.glowZero);
  ctx.fillStyle = aura;
  ctx.beginPath();
  ctx.arc(64, 64, 58, 0, Math.PI * 2);
  ctx.fill();

  ctx.save();
  ctx.strokeStyle = palette.primary;
  ctx.globalAlpha = 0.45;
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.arc(64, 64, 48, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.shadowColor = palette.primary;
  ctx.shadowBlur = 14;

  if (kind === 'nitro') {
    const drawChevron = (cy: number, stroke: string, width: number) => {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = width;
      ctx.beginPath();
      ctx.moveTo(36, cy + 16);
      ctx.lineTo(64, cy - 12);
      ctx.lineTo(92, cy + 16);
      ctx.stroke();
    };
    drawChevron(50, palette.primary, 10);
    drawChevron(76, palette.primary, 10);
    ctx.shadowBlur = 0;
    drawChevron(50, palette.core, 3.5);
    drawChevron(76, palette.core, 3.5);
  } else if (kind === 'emp') {
    const traceBolt = () => {
      ctx.beginPath();
      ctx.moveTo(72, 24);
      ctx.lineTo(40, 68);
      ctx.lineTo(62, 68);
      ctx.lineTo(52, 104);
      ctx.lineTo(88, 56);
      ctx.lineTo(66, 56);
      ctx.closePath();
    };
    ctx.fillStyle = palette.primary;
    traceBolt();
    ctx.fill();
    ctx.shadowBlur = 0;
    ctx.strokeStyle = palette.core;
    ctx.lineWidth = 2.5;
    ctx.stroke();
  } else if (kind === 'shield') {
    const traceHex = (r: number) => {
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = -Math.PI / 2 + (i * Math.PI) / 3;
        const x = 64 + Math.cos(a) * r;
        const y = 64 + Math.sin(a) * r;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
    };
    traceHex(33);
    ctx.fillStyle = 'rgba(52, 211, 153, 0.22)';
    ctx.fill();
    ctx.strokeStyle = palette.primary;
    ctx.lineWidth = 6;
    ctx.stroke();

    ctx.shadowBlur = 0;
    traceHex(21);
    ctx.strokeStyle = palette.core;
    ctx.lineWidth = 2.5;
    ctx.stroke();
  } else {
    ctx.strokeStyle = palette.primary;
    ctx.lineWidth = 5;
    ctx.beginPath();
    ctx.arc(64, 64, 34, 0, Math.PI * 2);
    ctx.stroke();

    ctx.lineWidth = 4;
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      const r0 = i % 2 === 0 ? 12 : 16;
      const r1 = i % 2 === 0 ? 44 : 28;
      ctx.beginPath();
      ctx.moveTo(64 + Math.cos(a) * r0, 64 + Math.sin(a) * r0);
      ctx.lineTo(64 + Math.cos(a) * r1, 64 + Math.sin(a) * r1);
      ctx.stroke();
    }

    ctx.shadowBlur = 0;
    ctx.fillStyle = palette.core;
    ctx.beginPath();
    ctx.arc(64, 64, 9, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.restore();

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}


/** Soft contact-shadow blob (black with alpha): overall footprint plus darker tyre contact patches. */
function createContactShadowTexture(): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;
  ctx.clearRect(0, 0, 128, 256);

  ctx.save();
  ctx.translate(64, 128);
  ctx.scale(0.5, 1.0);
  const body = ctx.createRadialGradient(0, 0, 20, 0, 0, 124);
  body.addColorStop(0, 'rgba(0, 0, 0, 0.78)');
  body.addColorStop(0.55, 'rgba(0, 0, 0, 0.55)');
  body.addColorStop(0.82, 'rgba(0, 0, 0, 0.18)');
  body.addColorStop(1, 'rgba(0, 0, 0, 0)');
  ctx.fillStyle = body;
  ctx.beginPath();
  ctx.arc(0, 0, 124, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // Plane is 2.5m x 5.2m -> wheel contact patches at x=±0.86, z=±1.36
  for (const wx of [-0.86, 0.86]) {
    for (const wz of [-1.36, 1.36]) {
      const px = (wx / 2.5 + 0.5) * 128;
      const py = (wz / 5.2 + 0.5) * 256;
      const g = ctx.createRadialGradient(px, py, 2, px, py, 22);
      g.addColorStop(0, 'rgba(0, 0, 0, 0.6)');
      g.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = g;
      ctx.fillRect(px - 22, py - 22, 44, 44);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

interface SharedCarMaterials {
  glass: THREE.MeshPhysicalMaterial;
  chrome: THREE.MeshStandardMaterial;
  rim: THREE.MeshStandardMaterial;
  rubber: THREE.MeshStandardMaterial;
  trim: THREE.MeshStandardMaterial;
  carbon: THREE.MeshStandardMaterial;
  head: THREE.MeshStandardMaterial;
  signal: THREE.MeshStandardMaterial;
  exhaust: THREE.MeshStandardMaterial;
  headCone: THREE.MeshBasicMaterial;
  shield: THREE.MeshBasicMaterial;
}

type LoadedCarModel =
  | { kind: 'gltf'; spec: CarModelSpec; scene: THREE.Group }
  | { kind: 'legacy'; chassis: THREE.Group; wheel: THREE.Group | null };

async function loadSpec(spec: CarModelSpec): Promise<THREE.Group | null> {
  if (missingModelUrls.has(spec.url)) return null;
  const scene = await sharedAssetLoader.loadDracoModel(spec.url);
  if (!scene) missingModelUrls.add(spec.url);
  return scene;
}

async function loadCarModelForSlot(slot: number): Promise<LoadedCarModel | null> {
  if (CAR_MODEL_ROSTER.length > 0) {
    const spec = CAR_MODEL_ROSTER[slot % CAR_MODEL_ROSTER.length];
    const scene = await loadSpec(spec);
    if (scene) return { kind: 'gltf', spec, scene };
  }
  if (slot % 2 === 0) {
    const scene = await loadSpec(FERRARI_SPEC);
    if (scene) return { kind: 'gltf', spec: FERRARI_SPEC, scene };
  }
  const [chassis, wheel] = await Promise.all([
    sharedAssetLoader.loadDracoModel(LEGACY_CHASSIS_URL),
    sharedAssetLoader.loadDracoModel(LEGACY_WHEEL_URL)
  ]);
  if (chassis) return { kind: 'legacy', chassis, wheel };
  const scene = await loadSpec(FERRARI_SPEC);
  return scene ? { kind: 'gltf', spec: FERRARI_SPEC, scene } : null;
}

function hasAncestorIn(obj: THREE.Object3D, set: Set<THREE.Object3D>): boolean {
  let p = obj.parent;
  while (p) {
    if (set.has(p)) return true;
    p = p.parent;
  }
  return false;
}

export class CarFactory {
  private sharedWheelGeo = new THREE.CylinderGeometry(0.42, 0.42, 0.34, 16);
  private sharedRimGeo = new THREE.CylinderGeometry(0.25, 0.25, 0.36, 10);
  private geoCache = new Map<string, THREE.BufferGeometry>();
  private sharedMats: SharedCarMaterials | null = null;
  private powerUpBadgeTextures: Record<PowerUpBadgeKind, THREE.CanvasTexture> | null = null;
  private headlightTex: THREE.CanvasTexture | null = null;
  private taillightPoolTex: THREE.CanvasTexture | null = null;
  private underglowTex: THREE.CanvasTexture | null = null;
  private shadowTex: THREE.CanvasTexture | null = null;

  constructor() {
    this.sharedWheelGeo.rotateZ(Math.PI / 2);
    this.sharedRimGeo.rotateZ(Math.PI / 2);
  }

  private geo<T extends THREE.BufferGeometry>(key: string, make: () => T): T {
    let g = this.geoCache.get(key);
    if (!g) {
      g = make();
      this.geoCache.set(key, g);
    }
    return g as T;
  }

  private getSharedMats(): SharedCarMaterials {
    if (!this.sharedMats) {
      this.sharedMats = {
        // Dark tinted, near-mirror glass: reflects scene.environment, hides the (culled) interior
        glass: new THREE.MeshPhysicalMaterial({
          color: '#05080d',
          metalness: 0.35,
          roughness: 0.04,
          envMapIntensity: 1.6,
          name: 'car_glass'
        }),
        chrome: new THREE.MeshStandardMaterial({
          color: '#eef1f6',
          metalness: 1,
          roughness: 0.12,
          envMapIntensity: 1.3,
          name: 'car_chrome'
        }),
        rim: new THREE.MeshStandardMaterial({
          color: '#aeb4bf',
          metalness: 1,
          roughness: 0.28,
          envMapIntensity: 1.15,
          name: 'car_rim'
        }),
        rubber: new THREE.MeshStandardMaterial({
          color: '#0c0d0f',
          metalness: 0,
          roughness: 0.92,
          envMapIntensity: 0.35,
          name: 'car_rubber'
        }),
        trim: new THREE.MeshStandardMaterial({
          color: '#101216',
          metalness: 0.15,
          roughness: 0.55,
          envMapIntensity: 0.7,
          name: 'car_trim'
        }),
        carbon: new THREE.MeshStandardMaterial({
          color: '#16181c',
          metalness: 0.45,
          roughness: 0.3,
          envMapIntensity: 1.0,
          name: 'car_carbon'
        }),
        head: new THREE.MeshStandardMaterial({
          color: '#F1F5FF',
          emissive: '#E6F0FF',
          emissiveIntensity: 1.6,
          roughness: 0.1,
          metalness: 0.2,
          name: 'car_headlight'
        }),
        signal: new THREE.MeshStandardMaterial({
          color: '#FF9A2E',
          emissive: '#FF8A1C',
          emissiveIntensity: 0.55,
          roughness: 0.2,
          metalness: 0.2,
          name: 'car_signal'
        }),
        exhaust: new THREE.MeshStandardMaterial({
          color: '#252b36',
          roughness: 0.32,
          metalness: 0.82
        }),
        headCone: new THREE.MeshBasicMaterial({
          map: this.getHeadlightTexture(),
          transparent: true,
          opacity: 0.3,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
          toneMapped: false
        }),
        shield: new THREE.MeshBasicMaterial({
          color: '#38BDF8',
          wireframe: true,
          transparent: true,
          opacity: 0.45
        })
      };
    }
    return this.sharedMats;
  }

  private getHeadlightTexture(): THREE.CanvasTexture {
    if (!this.headlightTex) {
      this.headlightTex = createHeadlightConeTexture();
    }
    return this.headlightTex;
  }

  private getTaillightPoolTexture(): THREE.CanvasTexture {
    if (!this.taillightPoolTex) {
      this.taillightPoolTex = createTaillightPoolTexture();
    }
    return this.taillightPoolTex;
  }

  private getUnderglowTexture(): THREE.CanvasTexture {
    if (!this.underglowTex) {
      this.underglowTex = createUnderglowTexture();
    }
    return this.underglowTex;
  }

  private getShadowTexture(): THREE.CanvasTexture {
    if (!this.shadowTex) {
      this.shadowTex = createContactShadowTexture();
    }
    return this.shadowTex;
  }

  private getPowerUpBadgeTextures(): Record<PowerUpBadgeKind, THREE.CanvasTexture> {
    if (!this.powerUpBadgeTextures) {
      this.powerUpBadgeTextures = {
        nitro: createPowerUpBadgeTexture('nitro'),
        emp: createPowerUpBadgeTexture('emp'),
        shield: createPowerUpBadgeTexture('shield'),
        shockwave: createPowerUpBadgeTexture('shockwave')
      };
    }
    return this.powerUpBadgeTextures;
  }

  /** Pick the shared/per-car material for a role; null = keep the GLB's own material. */
  private materialForRole(
    role: CarMatRole,
    paint: THREE.MeshPhysicalMaterial,
    tail: THREE.MeshStandardMaterial
  ): THREE.Material | null {
    const m = this.getSharedMats();
    switch (role) {
      case 'paint':
        return paint;
      case 'tail':
        return tail;
      case 'glass':
        return m.glass;
      case 'head':
        return m.head;
      case 'signal':
        return m.signal;
      case 'chrome':
        return m.chrome;
      case 'rim':
        return m.rim;
      case 'rubber':
        return m.rubber;
      case 'trim':
        return m.trim;
      case 'carbon':
        return m.carbon;
      default:
        return null;
    }
  }

  /** Remap a loaded GLB's materials in place. Interior parts are hidden (opaque glass covers them). */
  private remapModelMaterials(
    scene: THREE.Object3D,
    paint: THREE.MeshPhysicalMaterial,
    tail: THREE.MeshStandardMaterial,
    isWheelModel: boolean
  ): void {
    scene.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const name = `${mesh.name} ${mesh.parent?.name ?? ''}`;
      if (/shadow/i.test(name)) {
        mesh.visible = false;
        return;
      }
      mesh.receiveShadow = false;
      mesh.castShadow = false;

      const remap = (src: THREE.Material | undefined): THREE.Material | undefined => {
        const role = classifyCarMaterial(name, src, isWheelModel);
        if (role === 'interior') return undefined;
        if (role === 'paint') mesh.castShadow = true;
        return this.materialForRole(role, paint, tail) ?? src;
      };

      if (Array.isArray(mesh.material)) {
        const next = mesh.material.map((m) => remap(m) ?? this.getSharedMats().trim);
        if (mesh.material.every((m) => classifyCarMaterial(name, m, isWheelModel) === 'interior')) {
          mesh.visible = false;
        }
        mesh.material = next;
      } else {
        const next = remap(mesh.material);
        if (!next) {
          mesh.visible = false;
        } else {
          mesh.material = next;
        }
      }
    });
  }

  /** Build the low-poly procedural placeholder (shown until the GLB decodes). Geometry is shared. */
  private buildPlaceholder(
    group: THREE.Group,
    paint: THREE.MeshStandardMaterial,
    tail: THREE.MeshStandardMaterial
  ): void {
    const m = this.getSharedMats();
    const add = (geo: THREE.BufferGeometry, mat: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh => {
      const mesh = new THREE.Mesh(geo, mat);
      mesh.position.set(x, y, z);
      group.add(mesh);
      return mesh;
    };

    const chassis = add(
      this.geo('ph_chassis', () =>
        createExtrudedProfile(
          [
            [2.24, 0.24],
            [2.28, 0.41],
            [1.72, 0.6],
            [0.86, 0.77],
            [-0.92, 0.8],
            [-1.84, 0.87],
            [-2.2, 0.81],
            [-2.23, 0.44],
            [-1.88, 0.24]
          ],
          1.54
        )
      ),
      paint
    );
    chassis.castShadow = true;

    add(
      this.geo('ph_mid', () =>
        createExtrudedProfile(
          [
            [0.8, 0.27],
            [0.82, 0.68],
            [0.45, 0.76],
            [-0.78, 0.78],
            [-0.84, 0.27]
          ],
          1.92
        )
      ),
      paint
    );

    const intakeGeo = this.geo('ph_intake', () => new THREE.BoxGeometry(0.16, 0.28, 0.42));
    for (const sx of [-0.95, 0.95]) add(intakeGeo, m.trim, sx, 0.54, -0.58);

    add(this.geo('ph_splitter', () => new THREE.BoxGeometry(2.14, 0.08, 0.64)), m.trim, 0, 0.21, 2.02);
    const wingletGeo = this.geo('ph_winglet', () => new THREE.BoxGeometry(0.06, 0.16, 0.42));
    for (const sx of [-1.06, 1.06]) add(wingletGeo, m.trim, sx, 0.27, 2.0);

    const archGeo = this.geo('ph_arch', () => createWheelArchGeometry());
    for (const [ax, az] of [
      [0.95, 1.35],
      [-0.95, 1.35],
      [0.97, -1.35],
      [-0.97, -1.35]
    ] as const) {
      add(archGeo, paint, ax, 0, az);
    }

    const skirtGeo = this.geo('ph_skirt', () => new THREE.BoxGeometry(0.18, 0.06, 1.72));
    for (const sx of [-1.03, 1.03]) add(skirtGeo, m.trim, sx, 0.21, 0);

    const haunchGeo = this.geo('ph_haunch', () => new THREE.BoxGeometry(0.38, 0.44, 0.48));
    for (const sx of [-0.9, 0.9]) add(haunchGeo, paint, sx, 0.56, -2.01);

    add(
      this.geo('ph_canopy', () =>
        createExtrudedProfile(
          [
            [0.94, 0.76],
            [0.24, 1.15],
            [-0.44, 1.17],
            [-1.64, 0.84],
            [-1.64, 0.75]
          ],
          1.34
        )
      ),
      m.glass
    );

    const railGeo = this.geo('ph_rail', () =>
      createExtrudedProfile(
        [
          [0.42, 1.03],
          [0.2, 1.16],
          [-0.46, 1.18],
          [-1.78, 0.83],
          [-1.78, 0.78],
          [-0.46, 1.1],
          [0.18, 1.08]
        ],
        0.1
      )
    );
    for (const sx of [-0.64, 0.64]) add(railGeo, paint, sx, 0, 0);

    const diffuser = add(this.geo('ph_diffuser', () => new THREE.BoxGeometry(1.72, 0.14, 0.44)), m.trim, 0, 0.25, -2.08);
    diffuser.rotation.x = 0.22;
    const strakeGeo = this.geo('ph_strake', () => new THREE.BoxGeometry(0.05, 0.18, 0.4));
    for (const sx of [-0.6, -0.2, 0.2, 0.6]) add(strakeGeo, m.trim, sx, 0.25, -2.1);

    const exhaustGeo = this.geo('ph_exhaust', () => {
      const g = new THREE.CylinderGeometry(0.11, 0.125, 0.3, 12);
      g.rotateX(Math.PI / 2);
      return g;
    });
    for (const sx of [-0.42, 0.42]) add(exhaustGeo, m.exhaust, sx, 0.36, -2.18);

    const wing = add(this.geo('ph_wing', () => new THREE.BoxGeometry(2.08, 0.07, 0.44)), m.carbon, 0, 1.26, -2.04);
    wing.rotation.x = -0.09;
    const endplateGeo = this.geo('ph_endplate', () => new THREE.BoxGeometry(0.06, 0.24, 0.52));
    for (const sx of [-1.05, 1.05]) add(endplateGeo, paint, sx, 1.24, -2.04);
    const strutGeo = this.geo('ph_strut', () => new THREE.BoxGeometry(0.07, 0.42, 0.22));
    for (const sx of [-0.54, 0.54]) {
      const strut = add(strutGeo, m.trim, sx, 1.04, -1.96);
      strut.rotation.x = 0.22;
    }

    const headGeo = this.geo('ph_head', () => new THREE.BoxGeometry(0.46, 0.06, 0.16));
    for (const side of [-1, 1]) {
      const hl = add(headGeo, m.head, side * 0.58, 0.48, 2.08);
      hl.rotation.y = side * -0.26;
      hl.rotation.x = 0.16;
    }

    add(this.geo('ph_tailbar', () => new THREE.BoxGeometry(1.76, 0.065, 0.08)), tail, 0, 0.68, -2.24);
    const tailEdgeGeo = this.geo('ph_tailedge', () => new THREE.BoxGeometry(0.3, 0.12, 0.09));
    for (const sx of [-0.79, 0.79]) add(tailEdgeGeo, tail, sx, 0.68, -2.24);
  }

  createCar(slot: number, label: string, colorHex: string): CarVisualInstance {
    const shared = this.getSharedMats();
    const disposablesMat: THREE.Material[] = [];
    const disposablesTex: THREE.Texture[] = [];

    // Hierarchy: root (position + yaw) -> tilt (slope pitch) -> { shadow, decals, wheels, bodyGroup (roll/squat pivot) -> bodyContent }
    const root = new THREE.Group();
    const tilt = new THREE.Group();
    root.add(tilt);
    const bodyGroup = new THREE.Group();
    bodyGroup.position.y = BODY_PIVOT_Y;
    tilt.add(bodyGroup);
    const bodyContent = new THREE.Group();
    bodyContent.position.y = -BODY_PIVOT_Y;
    bodyGroup.add(bodyContent);

    const placeholderGroup = new THREE.Group();
    bodyContent.add(placeholderGroup);
    const placeholderWheelGroup = new THREE.Group();
    tilt.add(placeholderWheelGroup);

    let isDisposed = false;

    // Per-car materials (only those whose parameters differ per car or animate per car)
    const paintMat = new THREE.MeshPhysicalMaterial({
      color: colorHex,
      metalness: 0.6,
      roughness: 0.34,
      clearcoat: 1,
      clearcoatRoughness: 0.05,
      envMapIntensity: 1.25,
      name: 'car_paint'
    });
    const tailLightMat = new THREE.MeshStandardMaterial({
      color: '#FF3B5C',
      emissive: '#FF2A4D',
      emissiveIntensity: 0.8,
      roughness: 0.15,
      metalness: 0.2,
      toneMapped: false,
      name: 'car_taillight'
    });
    // Tone-mapped, low-opacity additive flames: un-tone-mapped white cores bloomed into solid spikes
    const outerFlameMat = new THREE.MeshBasicMaterial({
      color: '#FF8C24',
      transparent: true,
      opacity: 0.38,
      blending: THREE.AdditiveBlending,
      depthWrite: false
    });
    const innerFlameMat = new THREE.MeshBasicMaterial({
      color: '#B8F4FF',
      transparent: true,
      opacity: 0.45,
      blending: THREE.AdditiveBlending,
      depthWrite: false
    });
    const underglowMat = new THREE.MeshBasicMaterial({
      map: this.getUnderglowTexture(),
      color: colorHex,
      transparent: true,
      opacity: 0.07,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false
    });
    baseUnderglowColors.set(underglowMat, new THREE.Color(colorHex));
    const shadowMat = new THREE.MeshBasicMaterial({
      color: '#000000',
      map: this.getShadowTexture(),
      transparent: true,
      opacity: 0.85,
      depthWrite: false,
      toneMapped: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2
    });
    const tailPoolMat = new THREE.MeshBasicMaterial({
      map: this.getTaillightPoolTexture(),
      transparent: true,
      opacity: 0.16,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false
    });
    const sideSkirtTrimMat = new THREE.MeshStandardMaterial({
      color: colorHex,
      emissive: colorHex,
      emissiveIntensity: 1.2,
      roughness: 0.22,
      metalness: 0.35,
      toneMapped: false
    });
    disposablesMat.push(
      paintMat,
      tailLightMat,
      outerFlameMat,
      innerFlameMat,
      underglowMat,
      shadowMat,
      tailPoolMat,
      sideSkirtTrimMat
    );

    this.buildPlaceholder(placeholderGroup, paintMat, tailLightMat);

    // Thin neon skirt accent only on the procedural placeholder (GLB cars keep a clean silhouette)
    const skirtTrimGeo = this.geo('ph_skirt_trim', () => new THREE.BoxGeometry(0.08, 0.07, 2.7));
    for (const sx of [-1.08, 1.08]) {
      const trimStrip = new THREE.Mesh(skirtTrimGeo, sideSkirtTrimMat);
      trimStrip.position.set(sx, 0.24, 0.05);
      placeholderGroup.add(trimStrip);
    }

    // Contact shadow: soft blob grounding the car on the road (no shadow-map cost)
    const shadowGeo = this.geo('contact_shadow', () => {
      const g = new THREE.PlaneGeometry(2.5, 5.2);
      g.rotateX(-Math.PI / 2);
      return g;
    });
    const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
    shadowMesh.position.y = 0.025;
    shadowMesh.renderOrder = -1;
    tilt.add(shadowMesh);

    // Subtle additive underglow
    const underglowGeo = this.geo('underglow', () => {
      const g = new THREE.PlaneGeometry(2.6, 4.9);
      g.rotateX(-Math.PI / 2);
      return g;
    });
    const underglowMesh = new THREE.Mesh(underglowGeo, underglowMat);
    underglowMesh.position.y = 0.045;
    tilt.add(underglowMesh);

    // Projected headlight cones on the asphalt
    const headConeGeo = this.geo('head_cone', () => {
      const g = new THREE.PlaneGeometry(4.6, 15.5);
      g.rotateX(-Math.PI / 2);
      return g;
    });
    const headlightMesh = new THREE.Mesh(headConeGeo, shared.headCone);
    headlightMesh.position.set(0, 0.06, 9.8);
    tilt.add(headlightMesh);

    // Rear brake-light reflection pool
    const tailPoolGeo = this.geo('tail_pool', () => {
      const g = new THREE.PlaneGeometry(3.4, 4.2);
      g.rotateX(-Math.PI / 2);
      return g;
    });
    const tailPoolMesh = new THREE.Mesh(tailPoolGeo, tailPoolMat);
    tailPoolMesh.position.set(0, 0.055, -3.8);
    tilt.add(tailPoolMesh);

    // Nitro afterburner cones (outer + inner core)
    const outerFlameGeo = this.geo('flame_outer', () => {
      const g = new THREE.ConeGeometry(0.12, 0.62, 10);
      g.rotateX(-Math.PI / 2);
      g.translate(0, 0, -0.31);
      return g;
    });
    const innerFlameGeo = this.geo('flame_inner', () => {
      const g = new THREE.ConeGeometry(0.06, 0.38, 10);
      g.rotateX(-Math.PI / 2);
      g.translate(0, 0, -0.19);
      return g;
    });
    const makeFlame = (x: number): [THREE.Mesh, THREE.Mesh] => {
      const outer = new THREE.Mesh(outerFlameGeo, outerFlameMat);
      outer.position.set(x, 0.36, -2.26);
      outer.visible = false;
      const core = new THREE.Mesh(innerFlameGeo, innerFlameMat);
      outer.add(core);
      bodyContent.add(outer);
      return [outer, core];
    };
    const [flameL, flameCoreL] = makeFlame(-0.42);
    const [flameR, flameCoreR] = makeFlame(0.42);

    // Placeholder wheels (front pairs on steer pivots)
    const wheels: THREE.Mesh[] = [];
    const makeWheel = (): THREE.Mesh => {
      const tire = new THREE.Mesh(this.sharedWheelGeo, shared.rubber);
      tire.add(new THREE.Mesh(this.sharedRimGeo, shared.rim));
      wheels.push(tire);
      return tire;
    };
    const flPivot = new THREE.Group();
    flPivot.position.set(1.02, 0.42, 1.35);
    flPivot.add(makeWheel());
    placeholderWheelGroup.add(flPivot);
    const frPivot = new THREE.Group();
    frPivot.position.set(-1.02, 0.42, 1.35);
    frPivot.add(makeWheel());
    placeholderWheelGroup.add(frPivot);
    const rl = makeWheel();
    rl.position.set(1.02, 0.42, -1.35);
    placeholderWheelGroup.add(rl);
    const rr = makeWheel();
    rr.position.set(-1.02, 0.42, -1.35);
    placeholderWheelGroup.add(rr);

    // Shield dome
    const shieldGeo = this.geo('shield', () => new THREE.IcosahedronGeometry(2.75, 1));
    const shieldMesh = new THREE.Mesh(shieldGeo, shared.shield);
    shieldMesh.position.set(0, 0.9, 0);
    shieldMesh.visible = false;
    root.add(shieldMesh);

    // Overhead slot tag sprite
    const tagCanvas = document.createElement('canvas');
    tagCanvas.width = 256;
    tagCanvas.height = 64;
    const ctx = tagCanvas.getContext('2d')!;
    ctx.fillStyle = 'rgba(18, 21, 28, 0.78)';
    ctx.fillRect(16, 10, 224, 44);
    ctx.strokeStyle = colorHex;
    ctx.lineWidth = 4;
    ctx.strokeRect(16, 10, 224, 44);
    ctx.fillStyle = '#E8E9F4';
    ctx.font = '700 24px Inter, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`P${slot + 1} · ${label.slice(0, 10)}`, 128, 33);
    const tagTex = new THREE.CanvasTexture(tagCanvas);
    tagTex.colorSpace = THREE.SRGBColorSpace;
    disposablesTex.push(tagTex);
    const spriteMat = new THREE.SpriteMaterial({ map: tagTex, transparent: true, depthTest: false });
    disposablesMat.push(spriteMat);
    const tagSprite = new THREE.Sprite(spriteMat);
    tagSprite.position.set(0, 2.55, 0);
    tagSprite.scale.set(3.2, 0.8, 1);
    root.add(tagSprite);

    const instance: CarVisualInstance = {
      root,
      bodyGroup,
      frontWheelPivots: [flPivot, frPivot],
      wheels,
      tailLightMat,
      tailPoolMat,
      flameMeshes: [flameL, flameR],
      flameCoreMeshes: [flameCoreL, flameCoreR],
      underglowMat,
      paintMaterials: [paintMat],
      sideSkirtMat: sideSkirtTrimMat,
      shieldMesh,
      tagSprite,
      modelFrontWheels: [],
      modelAllWheels: [],
      modelWheelSpinDir: 1,
      tiltGroup: tilt,
      shadowMat,
      dispose: () => {
        // GLB geometry/materials come from the shared AssetLoader cache and shared factory materials:
        // only per-car resources are released here.
        isDisposed = true;
        for (const m of disposablesMat) m.dispose();
        for (const t of disposablesTex) t.dispose();
        animStates.delete(instance);
      }
    };

    void loadCarModelForSlot(slot).then((model) => {
      if (!model || isDisposed) return;
      if (model.kind === 'gltf') {
        this.attachGltfCar(instance, model.spec, model.scene, bodyContent, tilt, paintMat, tailLightMat);
      } else {
        this.attachLegacyCar(instance, model.chassis, model.wheel, bodyContent, tilt, paintMat, tailLightMat);
      }
      placeholderGroup.visible = false;
      placeholderWheelGroup.visible = false;
    });

    return instance;
  }

  /** Normalize a full car GLB (body + wheels in one file), remap materials, rig wheels for steer/spin. */
  private attachGltfCar(
    inst: CarVisualInstance,
    spec: CarModelSpec,
    carScene: THREE.Group,
    bodyContent: THREE.Group,
    tilt: THREE.Group,
    paint: THREE.MeshPhysicalMaterial,
    tail: THREE.MeshStandardMaterial
  ): void {
    if (spec.yaw !== undefined) {
      carScene.rotation.y = spec.yaw;
    } else {
      orientChassisForwardZ(carScene);
      // Name-based front/rear detection can't see some exports; allow an explicit 180° correction
      if (spec.flip) carScene.rotation.y += Math.PI;
    }
    carScene.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(carScene);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const scale = (spec.length ?? 4.45) / Math.max(0.1, size.z);

    const holder = new THREE.Group();
    carScene.scale.multiplyScalar(scale);
    carScene.position.set(-center.x * scale, -box.min.y * scale, -center.z * scale);
    holder.add(carScene);

    this.remapModelMaterials(carScene, paint, tail, false);

    // Find the 4 top-most wheel nodes and move them out of the sprung body onto steer/spin pivots
    const candidates: THREE.Object3D[] = [];
    carScene.traverse((o) => {
      if (o !== carScene && /wheel|tire|tyre/i.test(o.name) && !/steer/i.test(o.name)) candidates.push(o);
    });
    const candSet = new Set(candidates);
    const wheelNodes = candidates.filter((c) => !hasAncestorIn(c, candSet));

    if (wheelNodes.length === 4) {
      holder.updateMatrixWorld(true);
      const wheelsGroup = new THREE.Group();
      wheelsGroup.updateMatrixWorld(true);
      const front: THREE.Object3D[] = [];
      const spins: THREE.Object3D[] = [];
      const wBox = new THREE.Box3();
      const wCenter = new THREE.Vector3();
      for (const node of wheelNodes) {
        wBox.setFromObject(node);
        wBox.getCenter(wCenter);
        const pivot = new THREE.Group();
        pivot.position.copy(wCenter);
        wheelsGroup.add(pivot);
        pivot.updateMatrixWorld(true);
        const spin = new THREE.Group();
        pivot.add(spin);
        spin.updateMatrixWorld(true);

        const fixedParts: THREE.Object3D[] = [];
        node.traverse((o) => {
          if (o !== node && /caliper|brake/i.test(o.name) && (o as THREE.Mesh).isMesh) fixedParts.push(o);
        });
        spin.attach(node);
        for (const p of fixedParts) pivot.attach(p);

        spins.push(spin);
        if (wCenter.z > 0) front.push(pivot);
      }
      inst.modelFrontWheels = front;
      inst.modelAllWheels = spins;
      inst.modelWheelSpinDir = 1;
      tilt.add(wheelsGroup);
    } else {
      inst.modelFrontWheels = [];
      inst.modelAllWheels = [];
    }

    bodyContent.add(holder);
  }

  /** Bundled lightweight Draco chassis + separate wheel model (rival cars). */
  private attachLegacyCar(
    inst: CarVisualInstance,
    chassisScene: THREE.Group,
    wheelScene: THREE.Group | null,
    bodyContent: THREE.Group,
    tilt: THREE.Group,
    paint: THREE.MeshPhysicalMaterial,
    tail: THREE.MeshStandardMaterial
  ): void {
    orientChassisForwardZ(chassisScene);
    chassisScene.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(chassisScene);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const scale = 4.4 / Math.max(0.1, size.z);

    const chassisHolder = new THREE.Group();
    chassisScene.scale.multiplyScalar(scale);
    chassisScene.position.set(-center.x * scale, -box.min.y * scale + 0.2, -center.z * scale);
    chassisHolder.add(chassisScene);
    this.remapModelMaterials(chassisScene, paint, tail, false);
    bodyContent.add(chassisHolder);

    if (!wheelScene) return;
    this.remapModelMaterials(wheelScene, paint, tail, true);

    wheelScene.updateMatrixWorld(true);
    const rawWBox = new THREE.Box3().setFromObject(wheelScene);
    const rawWSize = rawWBox.getSize(new THREE.Vector3());
    if (rawWSize.z < rawWSize.x * 0.75 && rawWSize.z < rawWSize.y * 0.75) {
      wheelScene.rotation.y = Math.PI / 2;
    } else if (rawWSize.y < rawWSize.x * 0.75 && rawWSize.y < rawWSize.z * 0.75) {
      wheelScene.rotation.z = Math.PI / 2;
    }
    wheelScene.updateMatrixWorld(true);
    const wBox = new THREE.Box3().setFromObject(wheelScene);
    const wSize = wBox.getSize(new THREE.Vector3());
    const wCenter = wBox.getCenter(new THREE.Vector3());
    const wScale = 0.76 / Math.max(0.05, Math.max(wSize.y, wSize.z));

    const wheelsGroup = new THREE.Group();
    const makeWheel = (x: number, y: number, z: number, isLeft: boolean) => {
      const steerPivot = new THREE.Group();
      steerPivot.position.set(x, y, z);
      const spinGroup = new THREE.Group();
      steerPivot.add(spinGroup);
      const wheelNorm = new THREE.Group();
      if (!isLeft) wheelNorm.rotation.y = Math.PI;
      spinGroup.add(wheelNorm);
      const clone = wheelScene.clone();
      clone.scale.setScalar(wScale);
      clone.position.set(-wCenter.x * wScale, -wCenter.y * wScale, -wCenter.z * wScale);
      wheelNorm.add(clone);
      wheelsGroup.add(steerPivot);
      return { steerPivot, spinGroup };
    };
    const wFl = makeWheel(0.86, 0.38, 1.36, true);
    const wFr = makeWheel(-0.86, 0.38, 1.36, false);
    const wRl = makeWheel(0.86, 0.38, -1.36, true);
    const wRr = makeWheel(-0.86, 0.38, -1.36, false);

    inst.modelFrontWheels = [wFl.steerPivot, wFr.steerPivot];
    inst.modelAllWheels = [wFl.spinGroup, wFr.spinGroup, wRl.spinGroup, wRr.spinGroup];
    inst.modelWheelSpinDir = 1;
    tilt.add(wheelsGroup);
  }

  setCarColor(inst: CarVisualInstance, colorHex: string): void {
    if (inst.paintMaterials) {
      for (let i = 0; i < inst.paintMaterials.length; i++) {
        inst.paintMaterials[i].color.set(colorHex);
      }
    }
    if (inst.sideSkirtMat) {
      inst.sideSkirtMat.color.set(colorHex);
      inst.sideSkirtMat.emissive.set(colorHex);
    }
    if (inst.underglowMat) {
      baseUnderglowColors.set(inst.underglowMat, new THREE.Color(colorHex));
      inst.underglowMat.color.set(colorHex);
    }
  }

  updateVisuals(inst: CarVisualInstance, state: VehicleNetState, dt: number, isBraking: boolean): void {
    const safeDt = dt > 0 ? Math.min(dt, 0.1) : 0;
    let anim = animStates.get(inst);
    const firstFrame = !anim;
    if (!anim) {
      anim = {
        steer: state.steerVisual,
        pitch: state.pitch,
        roll: state.roll,
        accelPitch: 0,
        prevSpeed: state.speed,
        brake: 0,
        shadow: state.grounded ? 1 : 0.3
      };
      animStates.set(inst, anim);
    }
    const k = (rate: number) => (firstFrame ? 1 : 1 - Math.exp(-rate * safeDt));

    inst.root.position.set(state.x, state.y, state.z);
    inst.root.rotation.order = 'YXZ';
    inst.root.rotation.y = state.yaw;

    // Slope pitch (positive slope = uphill = nose up = negative X rotation), smoothed
    anim.pitch += (state.pitch - anim.pitch) * k(12);
    if (inst.tiltGroup) {
      inst.tiltGroup.rotation.x = -anim.pitch;
    } else {
      inst.bodyGroup.rotation.x = -anim.pitch;
    }

    // Sprung-body motion: outward roll in corners, squat/dive under accel/brake
    anim.roll += (state.roll - anim.roll) * k(7);
    const accel = safeDt > 0 ? (state.speed - anim.prevSpeed) / safeDt : 0;
    const targetSquat = THREE.MathUtils.clamp(-accel * 0.0014, -0.03, 0.035);
    anim.accelPitch += (targetSquat - anim.accelPitch) * k(5);
    if (inst.tiltGroup) {
      inst.bodyGroup.rotation.x = anim.accelPitch;
    }
    inst.bodyGroup.rotation.z = THREE.MathUtils.clamp(-anim.roll * 0.55, -0.075, 0.075);

    // Smoothed front-wheel steer
    anim.steer += (state.steerVisual - anim.steer) * k(14);
    const steerAngle = -anim.steer * MAX_STEER_ANGLE;
    inst.frontWheelPivots[0].rotation.y = steerAngle;
    inst.frontWheelPivots[1].rotation.y = steerAngle;

    // Wheel spin, clamped per frame to avoid wagon-wheel strobing
    const wheelDelta = THREE.MathUtils.clamp(
      (state.speed / WHEEL_RADIUS) * safeDt,
      -MAX_WHEEL_SPIN_PER_FRAME,
      MAX_WHEEL_SPIN_PER_FRAME
    );
    for (const w of inst.wheels) {
      w.rotation.x += wheelDelta;
    }
    if (inst.modelFrontWheels) {
      for (const fw of inst.modelFrontWheels) {
        fw.rotation.y = steerAngle;
      }
    }
    if (inst.modelAllWheels) {
      const spinDelta = wheelDelta * (inst.modelWheelSpinDir ?? 1);
      for (const mw of inst.modelAllWheels) {
        mw.rotation.x += spinDelta;
      }
    }

    // Contact shadow fades when airborne
    if (inst.shadowMat) {
      anim.shadow += ((state.grounded ? 1 : 0.3) - anim.shadow) * k(8);
      inst.shadowMat.opacity = 0.85 * anim.shadow;
    }

    // Brake lights: brighten smoothly when braking / hard decel / drifting
    const isDecelerating = isBraking || (!firstFrame && anim.prevSpeed - state.speed > Math.max(0.35, 12 * safeDt));
    anim.prevSpeed = state.speed;
    const tailActive = isDecelerating || state.drifting;
    anim.brake += ((tailActive ? 1 : 0) - anim.brake) * k(tailActive ? 20 : 8);
    inst.tailLightMat.emissiveIntensity = 0.8 + 2.6 * anim.brake;
    if (inst.tailPoolMat) {
      inst.tailPoolMat.opacity = 0.14 + 0.34 * anim.brake;
    }

    // Nitro afterburners
    const nowSec = performance.now() * 0.001;
    const showFlames = state.boosting;
    const flamePulse = 0.5 + 0.5 * Math.sin(nowSec * 42.0);
    if (showFlames) {
      const outerMat = inst.flameMeshes[0].material as THREE.MeshBasicMaterial;
      outerMat.color.lerpColors(FLAME_OUTER_CYAN, FLAME_OUTER_AMBER, 0.28 + 0.72 * Math.random());
      outerMat.opacity = 0.26 + 0.16 * flamePulse;
      for (let i = 0; i < inst.flameMeshes.length; i++) {
        const f = inst.flameMeshes[i];
        f.visible = true;
        const flickerZ = 0.85 + flamePulse * 0.34 + Math.random() * 0.34;
        const flickerXY = 0.9 + Math.random() * 0.2;
        f.scale.set(flickerXY, flickerXY, flickerZ);
      }
      if (inst.flameCoreMeshes) {
        const coreMat = inst.flameCoreMeshes[0].material as THREE.MeshBasicMaterial;
        coreMat.color.lerpColors(FLAME_CORE_CYAN, FLAME_CORE_WHITE, 0.52 + 0.48 * Math.random());
        coreMat.opacity = 0.34 + 0.14 * Math.random();
        for (let i = 0; i < inst.flameCoreMeshes.length; i++) {
          const c = inst.flameCoreMeshes[i];
          c.visible = true;
          const coreZ = 0.88 + (1.0 - flamePulse) * 0.26 + Math.random() * 0.34;
          const coreXY = 0.9 + Math.random() * 0.22;
          c.scale.set(coreXY, coreXY, coreZ);
        }
      }
    } else {
      for (let i = 0; i < inst.flameMeshes.length; i++) {
        inst.flameMeshes[i].visible = false;
      }
    }

    // Underglow: restrained, only surges on boost/drift
    if (inst.underglowMat) {
      const speedAbs = Math.abs(state.speed);
      const speedFactor = THREE.MathUtils.clamp((speedAbs - 45) / 45, 0, 1);
      let targetOpacity = 0.06 + speedFactor * 0.1;
      if (state.drifting) targetOpacity = Math.max(targetOpacity, 0.26);
      if (showFlames) targetOpacity = Math.max(targetOpacity, 0.34);
      const lerpAlpha = k(10);
      inst.underglowMat.opacity += (targetOpacity - inst.underglowMat.opacity) * lerpAlpha;

      const baseCol = baseUnderglowColors.get(inst.underglowMat);
      if (showFlames) {
        inst.underglowMat.color.lerp(UNDERGLOW_CYAN, lerpAlpha);
      } else if (state.drifting) {
        inst.underglowMat.color.lerp(UNDERGLOW_AMBER, lerpAlpha);
      } else if (baseCol) {
        tempUnderglowColor.copy(baseCol).lerp(UNDERGLOW_CYAN, speedFactor * 0.35);
        inst.underglowMat.color.lerp(tempUnderglowColor, lerpAlpha);
      }
    }

    // Shield dome
    inst.shieldMesh.visible = state.shieldTimer > 0;
    if (state.shieldTimer > 0) {
      inst.shieldMesh.rotation.y += safeDt * 1.8;
    }

    // EMP stun flicker (whole car incl. wheels)
    const flickerTarget = inst.tiltGroup ?? inst.bodyGroup;
    flickerTarget.visible = state.stunTimer > 0 ? Math.floor(performance.now() / 65) % 2 === 0 : true;
  }

  disposeShared(): void {
    this.sharedWheelGeo.dispose();
    this.sharedRimGeo.dispose();
    for (const g of this.geoCache.values()) g.dispose();
    this.geoCache.clear();
    if (this.sharedMats) {
      for (const m of Object.values(this.sharedMats)) (m as THREE.Material).dispose();
      this.sharedMats = null;
    }
    for (const tex of [this.headlightTex, this.taillightPoolTex, this.underglowTex, this.shadowTex]) {
      tex?.dispose();
    }
    this.headlightTex = null;
    this.taillightPoolTex = null;
    this.underglowTex = null;
    this.shadowTex = null;
    if (this.powerUpBadgeTextures) {
      for (const tex of Object.values(this.powerUpBadgeTextures)) {
        tex.dispose();
      }
      this.powerUpBadgeTextures = null;
    }
  }
}
