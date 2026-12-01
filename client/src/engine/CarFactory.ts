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
const prevCarSpeeds = new WeakMap<CarVisualInstance, number>();
const baseUnderglowColors = new WeakMap<THREE.MeshBasicMaterial, THREE.Color>();

export type PowerUpBadgeKind = 'nitro' | 'emp' | 'shield' | 'shockwave';

export interface CarVisualInstance {
  root: THREE.Group;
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
  dispose: () => void;
}

function disposeObject3DResources(obj: THREE.Object3D): void {
  obj.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry?.dispose();
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      m?.dispose();
    }
  });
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

export class CarFactory {
  private sharedWheelGeo = new THREE.CylinderGeometry(0.42, 0.42, 0.34, 16);
  private sharedWheelMat = new THREE.MeshStandardMaterial({
    color: '#161920',
    roughness: 0.78,
    metalness: 0.2
  });
  private sharedRimGeo = new THREE.CylinderGeometry(0.25, 0.25, 0.36, 10);
  private sharedRimMat = new THREE.MeshStandardMaterial({
    color: '#d0d6e2',
    roughness: 0.26,
    metalness: 0.85
  });
  private powerUpBadgeTextures: Record<PowerUpBadgeKind, THREE.CanvasTexture> | null = null;
  private headlightTex: THREE.CanvasTexture | null = null;
  private taillightPoolTex: THREE.CanvasTexture | null = null;

  constructor() {
    this.sharedWheelGeo.rotateZ(Math.PI / 2);
    this.sharedRimGeo.rotateZ(Math.PI / 2);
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

  createCar(slot: number, label: string, colorHex: string): CarVisualInstance {
    const disposablesGeo: THREE.BufferGeometry[] = [];
    const disposablesMat: THREE.Material[] = [];
    const disposablesTex: THREE.Texture[] = [];

    const root = new THREE.Group();
    const bodyGroup = new THREE.Group();
    root.add(bodyGroup);

    // Placeholder group (shown instantaneously while Ferrari .glb decodes, then hidden)
    const placeholderGroup = new THREE.Group();
    bodyGroup.add(placeholderGroup);
    const placeholderWheelGroup = new THREE.Group();
    root.add(placeholderWheelGroup);

    let isDisposed = false;
    const asyncDisposablesGeo: THREE.BufferGeometry[] = [];
    const asyncDisposablesMat: THREE.Material[] = [];
    const asyncDisposablesTex: THREE.Texture[] = [];

    const paintMat = new THREE.MeshStandardMaterial({
      color: colorHex,
      roughness: 0.16,
      metalness: 0.72,
      envMapIntensity: 1.35
    });
    const darkTrimMat = new THREE.MeshStandardMaterial({
      color: '#171b23',
      roughness: 0.56,
      metalness: 0.38
    });
    const exhaustMat = new THREE.MeshStandardMaterial({
      color: '#252b36',
      roughness: 0.32,
      metalness: 0.82
    });
    const glassMat = new THREE.MeshStandardMaterial({
      color: '#070b12',
      roughness: 0.06,
      metalness: 0.94,
      envMapIntensity: 1.45
    });
    const tailLightMat = new THREE.MeshStandardMaterial({
      color: '#FF3B5C',
      emissive: '#FF2A4D',
      emissiveIntensity: 1.3,
      roughness: 0.18,
      metalness: 0.25,
      toneMapped: false
    });
    const headLightMat = new THREE.MeshStandardMaterial({
      color: '#F1F5FF',
      emissive: '#E6F0FF',
      emissiveIntensity: 1.15
    });
    const outerFlameMat = new THREE.MeshBasicMaterial({
      color: '#FF8C24',
      transparent: true,
      opacity: 0.78,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false
    });
    const innerFlameMat = new THREE.MeshBasicMaterial({
      color: '#FFFFFF',
      transparent: true,
      opacity: 0.96,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false
    });
    const underglowTex = createUnderglowTexture();
    disposablesTex.push(underglowTex);
    const underglowMat = new THREE.MeshBasicMaterial({
      map: underglowTex,
      color: colorHex,
      transparent: true,
      opacity: 0.18,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false
    });
    baseUnderglowColors.set(underglowMat, new THREE.Color(colorHex));
    const shieldMat = new THREE.MeshBasicMaterial({
      color: '#38BDF8',
      wireframe: true,
      transparent: true,
      opacity: 0.45
    });

    disposablesMat.push(
      paintMat,
      darkTrimMat,
      exhaustMat,
      glassMat,
      tailLightMat,
      headLightMat,
      outerFlameMat,
      innerFlameMat,
      underglowMat,
      shieldMat
    );

    // 1. Sculpted central lower chassis & sloped front aero nose (+Z forward)
    const chassisGeo = createExtrudedProfile(
      [
        [2.24, 0.24],
        [2.28, 0.41],
        [1.72, 0.60],
        [0.86, 0.77],
        [-0.92, 0.80],
        [-1.84, 0.87],
        [-2.20, 0.81],
        [-2.23, 0.44],
        [-1.88, 0.24]
      ],
      1.54,
      0.045
    );
    disposablesGeo.push(chassisGeo);
    const chassis = new THREE.Mesh(chassisGeo, paintMat);
    chassis.castShadow = true;
    chassis.receiveShadow = true;
    placeholderGroup.add(chassis);

    // 2. Wide mid-body side pods between wheel wells
    const midBodyGeo = createExtrudedProfile(
      [
        [0.80, 0.27],
        [0.82, 0.68],
        [0.45, 0.76],
        [-0.78, 0.78],
        [-0.84, 0.27]
      ],
      1.92,
      0.035
    );
    disposablesGeo.push(midBodyGeo);
    const midBody = new THREE.Mesh(midBodyGeo, paintMat);
    midBody.castShadow = false;
    midBody.receiveShadow = true;
    placeholderGroup.add(midBody);

    // Side aero intake scoops tucked behind the doors
    const intakeGeo = new THREE.BoxGeometry(0.16, 0.28, 0.42);
    disposablesGeo.push(intakeGeo);
    for (const sx of [-0.95, 0.95]) {
      const intake = new THREE.Mesh(intakeGeo, darkTrimMat);
      intake.position.set(sx, 0.54, -0.58);
      placeholderGroup.add(intake);
    }

    // 3. Front aero splitter + endplate winglets
    const splitterGeo = new THREE.BoxGeometry(2.14, 0.08, 0.64);
    disposablesGeo.push(splitterGeo);
    const splitter = new THREE.Mesh(splitterGeo, darkTrimMat);
    splitter.position.set(0, 0.21, 2.02);
    placeholderGroup.add(splitter);

    const wingletGeo = new THREE.BoxGeometry(0.06, 0.16, 0.42);
    disposablesGeo.push(wingletGeo);
    for (const sx of [-1.06, 1.06]) {
      const winglet = new THREE.Mesh(wingletGeo, darkTrimMat);
      winglet.position.set(sx, 0.27, 2.0);
      placeholderGroup.add(winglet);
    }

    // 4. Flared front & rear wheel arches
    const archGeo = createWheelArchGeometry();
    disposablesGeo.push(archGeo);
    const archPositions: Array<[number, number]> = [
      [0.95, 1.35],
      [-0.95, 1.35],
      [0.97, -1.35],
      [-0.97, -1.35]
    ];
    for (const [ax, az] of archPositions) {
      const arch = new THREE.Mesh(archGeo, paintMat);
      arch.position.set(ax, 0, az);
      arch.castShadow = false;
      placeholderGroup.add(arch);
    }

    // 5. Side skirt aero blades
    const skirtGeo = new THREE.BoxGeometry(0.18, 0.06, 1.72);
    disposablesGeo.push(skirtGeo);
    for (const sx of [-1.03, 1.03]) {
      const skirt = new THREE.Mesh(skirtGeo, darkTrimMat);
      skirt.position.set(sx, 0.21, 0);
      placeholderGroup.add(skirt);
    }

    // 6. Muscular wide rear haunches framing the tail fascia
    const rearHaunchGeo = new THREE.BoxGeometry(0.38, 0.44, 0.48);
    disposablesGeo.push(rearHaunchGeo);
    for (const sx of [-0.90, 0.90]) {
      const haunch = new THREE.Mesh(rearHaunchGeo, paintMat);
      haunch.position.set(sx, 0.56, -2.01);
      haunch.castShadow = false;
      placeholderGroup.add(haunch);
    }

    // 7. Raked dark-tinted cockpit canopy + fastback roofline
    const canopyGeo = createExtrudedProfile(
      [
        [0.94, 0.76],
        [0.24, 1.15],
        [-0.44, 1.17],
        [-1.64, 0.84],
        [-1.64, 0.75]
      ],
      1.34,
      0.035
    );
    disposablesGeo.push(canopyGeo);
    const canopy = new THREE.Mesh(canopyGeo, glassMat);
    canopy.castShadow = false;
    placeholderGroup.add(canopy);

    // Painted fastback roof buttress rails framing the glass canopy
    const roofRailGeo = createExtrudedProfile(
      [
        [0.42, 1.03],
        [0.20, 1.16],
        [-0.46, 1.18],
        [-1.78, 0.83],
        [-1.78, 0.78],
        [-0.46, 1.10],
        [0.18, 1.08]
      ],
      0.10,
      0.015
    );
    disposablesGeo.push(roofRailGeo);
    for (const sx of [-0.64, 0.64]) {
      const rail = new THREE.Mesh(roofRailGeo, paintMat);
      rail.position.set(sx, 0, 0);
      placeholderGroup.add(rail);
    }

    // 8. Sculpted rear diffuser with strakes and twin dark exhaust barrels
    const diffuserGeo = new THREE.BoxGeometry(1.72, 0.14, 0.44);
    disposablesGeo.push(diffuserGeo);
    const diffuser = new THREE.Mesh(diffuserGeo, darkTrimMat);
    diffuser.position.set(0, 0.25, -2.08);
    diffuser.rotation.x = 0.22;
    placeholderGroup.add(diffuser);

    const strakeGeo = new THREE.BoxGeometry(0.05, 0.18, 0.40);
    disposablesGeo.push(strakeGeo);
    for (const sx of [-0.60, -0.20, 0.20, 0.60]) {
      const strake = new THREE.Mesh(strakeGeo, darkTrimMat);
      strake.position.set(sx, 0.25, -2.10);
      placeholderGroup.add(strake);
    }

    const exhaustGeo = new THREE.CylinderGeometry(0.11, 0.125, 0.30, 12);
    exhaustGeo.rotateX(Math.PI / 2);
    disposablesGeo.push(exhaustGeo);
    for (const sx of [-0.42, 0.42]) {
      const pipe = new THREE.Mesh(exhaustGeo, exhaustMat);
      pipe.position.set(sx, 0.36, -2.18);
      placeholderGroup.add(pipe);
    }

    // 9. Elevated GT rear wing with endplates & swept swan-neck struts
    const wingGeo = new THREE.BoxGeometry(2.08, 0.07, 0.44);
    disposablesGeo.push(wingGeo);
    const wing = new THREE.Mesh(wingGeo, darkTrimMat);
    wing.position.set(0, 1.26, -2.04);
    wing.rotation.x = -0.09;
    wing.castShadow = false;
    placeholderGroup.add(wing);

    const endplateGeo = new THREE.BoxGeometry(0.06, 0.24, 0.52);
    disposablesGeo.push(endplateGeo);
    for (const sx of [-1.05, 1.05]) {
      const ep = new THREE.Mesh(endplateGeo, paintMat);
      ep.position.set(sx, 1.24, -2.04);
      placeholderGroup.add(ep);
    }

    const strutGeo = new THREE.BoxGeometry(0.07, 0.42, 0.22);
    disposablesGeo.push(strutGeo);
    for (const sx of [-0.54, 0.54]) {
      const strut = new THREE.Mesh(strutGeo, darkTrimMat);
      strut.position.set(sx, 1.04, -1.96);
      strut.rotation.x = 0.22;
      placeholderGroup.add(strut);
    }

    // 10. Sharp twin LED headlight strips (+Z front)
    const headLightGeo = new THREE.BoxGeometry(0.46, 0.06, 0.16);
    disposablesGeo.push(headLightGeo);
    for (const side of [-1, 1]) {
      const hl = new THREE.Mesh(headLightGeo, headLightMat);
      hl.position.set(side * 0.58, 0.48, 2.08);
      hl.rotation.y = side * -0.26;
      hl.rotation.x = 0.16;
      placeholderGroup.add(hl);
    }

    // 11. Full-width glowing LED tail-light bar (-Z rear)
    const tailBarGeo = new THREE.BoxGeometry(1.76, 0.065, 0.08);
    disposablesGeo.push(tailBarGeo);
    const tailBar = new THREE.Mesh(tailBarGeo, tailLightMat);
    tailBar.position.set(0, 0.68, -2.24);
    placeholderGroup.add(tailBar);

    const tailEdgeGeo = new THREE.BoxGeometry(0.30, 0.12, 0.09);
    disposablesGeo.push(tailEdgeGeo);
    for (const sx of [-0.79, 0.79]) {
      const edge = new THREE.Mesh(tailEdgeGeo, tailLightMat);
      edge.position.set(sx, 0.68, -2.24);
      placeholderGroup.add(edge);
    }

    // 12. Subtle additive underglow plane beneath chassis
    const underglowGeo = new THREE.PlaneGeometry(2.6, 4.9);
    underglowGeo.rotateX(-Math.PI / 2);
    disposablesGeo.push(underglowGeo);
    const underglowMesh = new THREE.Mesh(underglowGeo, underglowMat);
    underglowMesh.position.set(0, 0.045, 0);
    underglowMesh.castShadow = false;
    underglowMesh.receiveShadow = false;
    bodyGroup.add(underglowMesh);

    // 12b. Projected twin headlight cones on wet asphalt
    const headlightGeo = new THREE.PlaneGeometry(4.6, 15.5);
    headlightGeo.rotateX(-Math.PI / 2);
    disposablesGeo.push(headlightGeo);
    const headlightMat = new THREE.MeshBasicMaterial({
      map: this.getHeadlightTexture(),
      transparent: true,
      opacity: 0.42,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false
    });
    disposablesMat.push(headlightMat);
    const headlightMesh = new THREE.Mesh(headlightGeo, headlightMat);
    headlightMesh.position.set(0, 0.06, 9.8);
    headlightMesh.castShadow = false;
    headlightMesh.receiveShadow = false;
    root.add(headlightMesh);

    // 12c. Crimson rear brake-light wet-asphalt reflection pool
    const tailPoolGeo = new THREE.PlaneGeometry(3.4, 4.2);
    tailPoolGeo.rotateX(-Math.PI / 2);
    disposablesGeo.push(tailPoolGeo);
    const tailPoolMat = new THREE.MeshBasicMaterial({
      map: this.getTaillightPoolTexture(),
      transparent: true,
      opacity: 0.24,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false
    });
    disposablesMat.push(tailPoolMat);
    const tailPoolMesh = new THREE.Mesh(tailPoolGeo, tailPoolMat);
    tailPoolMesh.position.set(0, 0.055, -3.8);
    tailPoolMesh.castShadow = false;
    tailPoolMesh.receiveShadow = false;
    root.add(tailPoolMesh);

    // 12d. Custom per-slot neon side-skirt trim strips
    const sideSkirtTrimGeo = new THREE.BoxGeometry(0.08, 0.07, 2.7);
    disposablesGeo.push(sideSkirtTrimGeo);
    const sideSkirtTrimMat = new THREE.MeshStandardMaterial({
      color: colorHex,
      emissive: colorHex,
      emissiveIntensity: 1.8,
      roughness: 0.22,
      metalness: 0.35,
      toneMapped: false
    });
    disposablesMat.push(sideSkirtTrimMat);
    for (const sx of [-1.08, 1.08]) {
      const trimStrip = new THREE.Mesh(sideSkirtTrimGeo, sideSkirtTrimMat);
      trimStrip.position.set(sx, 0.24, 0.05);
      trimStrip.castShadow = false;
      trimStrip.receiveShadow = false;
      bodyGroup.add(trimStrip);
    }

    // 13. Dual-core Nitro afterburner cones (outer amber + inner bright cyan core)
    const outerFlameGeo = new THREE.ConeGeometry(0.20, 1.38, 10);
    outerFlameGeo.rotateX(-Math.PI / 2);
    outerFlameGeo.translate(0, 0, -0.69);
    disposablesGeo.push(outerFlameGeo);

    const innerFlameGeo = new THREE.ConeGeometry(0.105, 0.92, 10);
    innerFlameGeo.rotateX(-Math.PI / 2);
    innerFlameGeo.translate(0, 0, -0.46);
    disposablesGeo.push(innerFlameGeo);

    const flameL = new THREE.Mesh(outerFlameGeo, outerFlameMat);
    flameL.position.set(-0.42, 0.36, -2.26);
    flameL.visible = false;
    flameL.castShadow = false;
    const flameCoreL = new THREE.Mesh(innerFlameGeo, innerFlameMat);
    flameCoreL.castShadow = false;
    flameL.add(flameCoreL);
    bodyGroup.add(flameL);

    const flameR = new THREE.Mesh(outerFlameGeo, outerFlameMat);
    flameR.position.set(0.42, 0.36, -2.26);
    flameR.visible = false;
    flameR.castShadow = false;
    const flameCoreR = new THREE.Mesh(innerFlameGeo, innerFlameMat);
    flameCoreR.castShadow = false;
    flameR.add(flameCoreR);
    bodyGroup.add(flameR);

    // 14. 4 Wheels (Front Left/Right have steer pivots)
    const wheels: THREE.Mesh[] = [];
    const makeWheel = () => {
      const tire = new THREE.Mesh(this.sharedWheelGeo, this.sharedWheelMat);
      const rim = new THREE.Mesh(this.sharedRimGeo, this.sharedRimMat);
      tire.add(rim);
      tire.castShadow = false;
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

    // 15. Shield dome
    const shieldGeo = new THREE.IcosahedronGeometry(2.75, 1);
    disposablesGeo.push(shieldGeo);
    const shieldMesh = new THREE.Mesh(shieldGeo, shieldMat);
    shieldMesh.position.set(0, 0.9, 0);
    shieldMesh.visible = false;
    root.add(shieldMesh);

    // 16. Overhead slot tag sprite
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
      dispose: () => {
        isDisposed = true;
        for (const g of disposablesGeo) g.dispose();
        for (const m of disposablesMat) m.dispose();
        for (const t of disposablesTex) t.dispose();
        for (const g of asyncDisposablesGeo) g.dispose();
        for (const m of asyncDisposablesMat) m.dispose();
        for (const t of asyncDisposablesTex) t.dispose();
      }
    };

    if (slot % 2 === 0) {
      // Asynchronously load & swap in the real Draco-compressed Ferrari 458 Italia .glb
      void sharedAssetLoader.loadDracoModel('/models/ferrari.glb').then((carScene) => {
        if (!carScene || isDisposed) {
          if (carScene) disposeObject3DResources(carScene);
          return;
        }

        // Normalize Ferrari scale (~4.45m length), center X/Z, sit tires flush on y=0, orient forward +Z
        carScene.rotation.y = Math.PI;
        carScene.updateMatrixWorld(true);
        const box = new THREE.Box3().setFromObject(carScene);
        const size = box.getSize(new THREE.Vector3());
        const center = box.getCenter(new THREE.Vector3());
        const scale = 4.45 / Math.max(0.1, size.z);

        const ferrariHolder = new THREE.Group();
        carScene.scale.setScalar(scale);
        carScene.position.set(-center.x * scale, -box.min.y * scale, -center.z * scale);
        ferrariHolder.add(carScene);

        const bodyPbrMat = new THREE.MeshStandardMaterial({
          color: paintMat.color,
          metalness: 0.72,
          roughness: 0.16,
          envMapIntensity: 1.35
        });
        const ferrariGlassMat = new THREE.MeshStandardMaterial({
          color: '#070b12',
          metalness: 0.94,
          roughness: 0.06,
          envMapIntensity: 1.45
        });
        asyncDisposablesMat.push(bodyPbrMat, ferrariGlassMat);
        instance.paintMaterials?.push(bodyPbrMat);

        carScene.traverse((obj) => {
          const mesh = obj as THREE.Mesh;
          if (!mesh.isMesh) return;
          asyncDisposablesGeo.push(mesh.geometry);
          const origMats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          for (const m of origMats) {
            if (m) asyncDisposablesMat.push(m);
          }

          // Remove any baked flat floor shadow plane shipped inside ferrari.glb
          if (/shadow/i.test(mesh.name)) {
            mesh.visible = false;
            return;
          }

          mesh.castShadow = mesh.name === 'body';
          mesh.receiveShadow = false;

          const matName = !Array.isArray(mesh.material) ? mesh.material?.name || '' : '';
          if (mesh.name === 'body' || matName === 'Body_Color') {
            mesh.material = bodyPbrMat;
          } else if (mesh.name === 'glass' || matName === 'Glass_Gray') {
            mesh.material = ferrariGlassMat;
          } else if (mesh.name === 'lights_red' || matName === 'Taillight_Glass') {
            mesh.material = tailLightMat;
          }
        });

        const wFl = carScene.getObjectByName('wheel_fl');
        const wFr = carScene.getObjectByName('wheel_fr');
        const wRl = carScene.getObjectByName('wheel_rl');
        const wRr = carScene.getObjectByName('wheel_rr');

        if (wFl) wFl.rotation.order = 'YXZ';
        if (wFr) wFr.rotation.order = 'YXZ';
        if (wFl && wFr) instance.modelFrontWheels = [wFl, wFr];
        instance.modelAllWheels = [wFl, wFr, wRl, wRr].filter((w): w is THREE.Object3D => Boolean(w));
        instance.modelWheelSpinDir = -1;

        placeholderGroup.visible = false;
        placeholderWheelGroup.visible = false;
        bodyGroup.add(ferrariHolder);
      });
    } else {
      // Alternating rival vehicles use lightweight Draco chassis + separate wheel clones for Vega 8 triangle savings
      void Promise.all([
        sharedAssetLoader.loadDracoModel('/models/chassis-draco.glb'),
        sharedAssetLoader.loadDracoModel('/models/wheel-draco.glb')
      ]).then(([chassisScene, wheelScene]) => {
        if (isDisposed) {
          if (chassisScene) disposeObject3DResources(chassisScene);
          if (wheelScene) disposeObject3DResources(wheelScene);
          return;
        }

        if (chassisScene) {
          orientChassisForwardZ(chassisScene);
          chassisScene.updateMatrixWorld(true);
          const box = new THREE.Box3().setFromObject(chassisScene);
          const size = box.getSize(new THREE.Vector3());
          const center = box.getCenter(new THREE.Vector3());
          const scale = 4.4 / Math.max(0.1, size.z);

          const chassisHolder = new THREE.Group();
          chassisScene.scale.setScalar(scale);
          chassisScene.position.set(-center.x * scale, -box.min.y * scale + 0.20, -center.z * scale);
          chassisHolder.add(chassisScene);

          const chassisPaintMat = new THREE.MeshStandardMaterial({
            color: paintMat.color,
            metalness: 0.72,
            roughness: 0.16,
            envMapIntensity: 1.35
          });
          const chassisGlassMat = new THREE.MeshStandardMaterial({
            color: '#070b12',
            metalness: 0.94,
            roughness: 0.06,
            envMapIntensity: 1.45
          });
          const chassisTrimMat = new THREE.MeshStandardMaterial({
            color: '#171b23',
            roughness: 0.56,
            metalness: 0.38
          });
          asyncDisposablesMat.push(chassisPaintMat, chassisGlassMat, chassisTrimMat);
          instance.paintMaterials?.push(chassisPaintMat);

          chassisScene.traverse((obj) => {
            const mesh = obj as THREE.Mesh;
            if (!mesh.isMesh) return;
            asyncDisposablesGeo.push(mesh.geometry);
            const origMats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            for (const m of origMats) {
              if (m) asyncDisposablesMat.push(m);
            }

            const firstOrigMat = origMats[0] as THREE.MeshStandardMaterial | undefined;
            const matName = firstOrigMat?.name || '';
            const combinedName = `${mesh.name} ${matName}`;

            if (/shadow/i.test(combinedName)) {
              mesh.visible = false;
              return;
            }

            mesh.receiveShadow = false;

            if (/tail|rear_?light|brake|lights?_?red|lamp_?rear/i.test(combinedName)) {
              mesh.castShadow = false;
              mesh.material = tailLightMat;
            } else if (/head_?light|front_?light|lights?_?front|lamp_?front/i.test(combinedName)) {
              mesh.castShadow = false;
              mesh.material = headLightMat;
            } else if (/glass|windshield|windscreen|window|canopy|cockpit_?glass/i.test(combinedName)) {
              mesh.castShadow = false;
              mesh.material = chassisGlassMat;
            } else if (
              /trim|grille|grill|carbon|diffuser|exhaust|pipe|intake|interior|seat|dash|underbody|floor|plastic|rubber/i.test(
                combinedName
              )
            ) {
              mesh.castShadow = false;
              mesh.material = chassisTrimMat;
            } else if (/body|paint|livery|shell|hood|bonnet|fender|door|roof|quarter|skirt|wing|spoiler|chassis/i.test(combinedName)) {
              mesh.castShadow = true;
              mesh.material = chassisPaintMat;
            } else if (firstOrigMat && (firstOrigMat.transparent || firstOrigMat.opacity < 0.9)) {
              mesh.castShadow = false;
              mesh.material = chassisGlassMat;
            } else if (
              firstOrigMat &&
              firstOrigMat.emissive &&
              firstOrigMat.emissive.r > 0.5 &&
              firstOrigMat.emissive.g < 0.25 &&
              firstOrigMat.emissive.b < 0.25
            ) {
              mesh.castShadow = false;
              mesh.material = tailLightMat;
            } else if (
              firstOrigMat &&
              firstOrigMat.color &&
              firstOrigMat.color.r < 0.12 &&
              firstOrigMat.color.g < 0.12 &&
              firstOrigMat.color.b < 0.12 &&
              (firstOrigMat.roughness ?? 0.5) > 0.45
            ) {
              mesh.castShadow = false;
              mesh.material = chassisTrimMat;
            } else {
              mesh.castShadow = true;
              mesh.material = chassisPaintMat;
            }
          });

          placeholderGroup.visible = false;
          bodyGroup.add(chassisHolder);
        }

        if (wheelScene) {
          wheelScene.traverse((obj) => {
            const mesh = obj as THREE.Mesh;
            if (!mesh.isMesh) return;
            asyncDisposablesGeo.push(mesh.geometry);
            const origMats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
            for (const m of origMats) {
              if (m) asyncDisposablesMat.push(m);
            }
            mesh.castShadow = false;
            mesh.receiveShadow = false;
          });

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

          const dracoWheelGroup = new THREE.Group();
          const makeDracoWheel = (x: number, y: number, z: number, isLeft: boolean) => {
            const steerPivot = new THREE.Group();
            steerPivot.position.set(x, y, z);

            const spinGroup = new THREE.Group();
            steerPivot.add(spinGroup);

            const wheelNorm = new THREE.Group();
            if (!isLeft) {
              wheelNorm.rotation.y = Math.PI;
            }
            spinGroup.add(wheelNorm);

            const clone = wheelScene.clone();
            clone.scale.setScalar(wScale);
            clone.position.set(-wCenter.x * wScale, -wCenter.y * wScale, -wCenter.z * wScale);
            wheelNorm.add(clone);

            dracoWheelGroup.add(steerPivot);
            return { steerPivot, spinGroup };
          };

          const wFl = makeDracoWheel(0.86, 0.38, 1.36, true);
          const wFr = makeDracoWheel(-0.86, 0.38, 1.36, false);
          const wRl = makeDracoWheel(0.86, 0.38, -1.36, true);
          const wRr = makeDracoWheel(-0.86, 0.38, -1.36, false);

          instance.modelFrontWheels = [wFl.steerPivot, wFr.steerPivot];
          instance.modelAllWheels = [wFl.spinGroup, wFr.spinGroup, wRl.spinGroup, wRr.spinGroup];
          instance.modelWheelSpinDir = 1;

          placeholderWheelGroup.visible = false;
          root.add(dracoWheelGroup);
        }
      });
    }

    return instance;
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
    inst.root.position.set(state.x, state.y, state.z);
    inst.root.rotation.order = 'YXZ';
    inst.root.rotation.y = state.yaw;
    inst.bodyGroup.rotation.x = state.pitch;
    inst.bodyGroup.rotation.z = state.roll;

    // Front wheel steer (positive steer turns right -> negative Y rotation)
    const steerAngle = -state.steerVisual * 0.42;
    inst.frontWheelPivots[0].rotation.y = steerAngle;
    inst.frontWheelPivots[1].rotation.y = steerAngle;

    // Spin wheels proportionally to speed
    const wheelDelta = (state.speed / 0.42) * dt;
    for (const w of inst.wheels) {
      w.rotation.x += wheelDelta;
    }

    if (inst.modelFrontWheels) {
      for (const fw of inst.modelFrontWheels) {
        fw.rotation.y = steerAngle;
      }
    }
    if (inst.modelAllWheels) {
      const spinDelta = wheelDelta * (inst.modelWheelSpinDir ?? -1);
      for (const mw of inst.modelAllWheels) {
        mw.rotation.x += spinDelta;
      }
    }

    // Brake & drift full-width tail-light bar
    const prevSpeed = prevCarSpeeds.get(inst);
    const isDecelerating =
      isBraking ||
      (prevSpeed !== undefined && prevSpeed - state.speed > Math.max(0.35, 12 * dt));
    prevCarSpeeds.set(inst, state.speed);
    const tailActive = isDecelerating || state.drifting;
    inst.tailLightMat.emissiveIntensity = tailActive ? 2.8 : 0.9;
    if (inst.tailPoolMat) {
      const targetPoolOpacity = tailActive ? 0.62 : 0.24;
      const poolLerpAlpha = Math.min(1, dt * 12);
      inst.tailPoolMat.opacity += (targetPoolOpacity - inst.tailPoolMat.opacity) * poolLerpAlpha;
    }

    // Dual-core Nitro afterburners (outer cyan/amber + inner white-hot core flicker)
    const nowSec = performance.now() * 0.001;
    const showFlames = state.boosting;
    const flamePulse = 0.5 + 0.5 * Math.sin(nowSec * 42.0);
    if (showFlames) {
      const outerMat = inst.flameMeshes[0].material as THREE.MeshBasicMaterial;
      outerMat.color.lerpColors(FLAME_OUTER_CYAN, FLAME_OUTER_AMBER, 0.28 + 0.72 * Math.random());
      outerMat.opacity = 0.64 + 0.28 * flamePulse;

      for (let i = 0; i < inst.flameMeshes.length; i++) {
        const f = inst.flameMeshes[i];
        f.visible = true;
        const flickerZ = 0.85 + flamePulse * 0.34 + Math.random() * 0.34;
        const flickerXY = 0.90 + Math.random() * 0.20;
        f.scale.set(flickerXY, flickerXY, flickerZ);
      }

      if (inst.flameCoreMeshes) {
        const coreMat = inst.flameCoreMeshes[0].material as THREE.MeshBasicMaterial;
        coreMat.color.lerpColors(FLAME_CORE_CYAN, FLAME_CORE_WHITE, 0.52 + 0.48 * Math.random());
        coreMat.opacity = 0.86 + 0.14 * Math.random();

        for (let i = 0; i < inst.flameCoreMeshes.length; i++) {
          const c = inst.flameCoreMeshes[i];
          c.visible = true;
          const coreZ = 0.88 + (1.0 - flamePulse) * 0.26 + Math.random() * 0.34;
          const coreXY = 0.90 + Math.random() * 0.22;
          c.scale.set(coreXY, coreXY, coreZ);
        }
      }
    } else {
      for (let i = 0; i < inst.flameMeshes.length; i++) {
        inst.flameMeshes[i].visible = false;
      }
      if (inst.flameCoreMeshes) {
        for (let i = 0; i < inst.flameCoreMeshes.length; i++) {
          inst.flameCoreMeshes[i].visible = false;
        }
      }
    }

    // Underglow speed ramp (speed > 45) + boost/drift cyan/amber surge
    if (inst.underglowMat) {
      const speedAbs = Math.abs(state.speed);
      const speedFactor = THREE.MathUtils.clamp((speedAbs - 45) / 45, 0, 1);
      let targetOpacity = 0.16 + speedFactor * 0.28;
      if (state.drifting) {
        targetOpacity = Math.max(targetOpacity, 0.54) + 0.06 * Math.sin(nowSec * 14.0);
      }
      if (showFlames) {
        targetOpacity = Math.max(targetOpacity, 0.68) + 0.07 * Math.sin(nowSec * 28.0);
      }
      const lerpAlpha = Math.min(1, dt * 10);
      inst.underglowMat.opacity += (targetOpacity - inst.underglowMat.opacity) * lerpAlpha;

      const baseCol = baseUnderglowColors.get(inst.underglowMat);
      if (showFlames) {
        inst.underglowMat.color.lerp(UNDERGLOW_CYAN, lerpAlpha);
      } else if (state.drifting) {
        inst.underglowMat.color.lerp(UNDERGLOW_AMBER, lerpAlpha);
      } else if (speedFactor > 0.05) {
        if (baseCol) {
          tempUnderglowColor.copy(baseCol).lerp(UNDERGLOW_CYAN, speedFactor * 0.55);
          inst.underglowMat.color.lerp(tempUnderglowColor, lerpAlpha);
        } else {
          inst.underglowMat.color.lerp(UNDERGLOW_CYAN, lerpAlpha);
        }
      } else if (baseCol) {
        inst.underglowMat.color.lerp(baseCol, lerpAlpha);
      }
    }

    // Shield dome
    inst.shieldMesh.visible = state.shieldTimer > 0;
    if (state.shieldTimer > 0) {
      inst.shieldMesh.rotation.y += dt * 1.8;
    }

    // EMP stun flicker
    if (state.stunTimer > 0) {
      inst.bodyGroup.visible = Math.floor(performance.now() / 65) % 2 === 0;
    } else {
      inst.bodyGroup.visible = true;
    }
  }

  disposeShared(): void {
    this.sharedWheelGeo.dispose();
    this.sharedWheelMat.dispose();
    this.sharedRimGeo.dispose();
    this.sharedRimMat.dispose();
    if (this.headlightTex) {
      this.headlightTex.dispose();
      this.headlightTex = null;
    }
    if (this.taillightPoolTex) {
      this.taillightPoolTex.dispose();
      this.taillightPoolTex = null;
    }
    if (this.powerUpBadgeTextures) {
      for (const tex of Object.values(this.powerUpBadgeTextures)) {
        tex.dispose();
      }
      this.powerUpBadgeTextures = null;
    }
  }
}
