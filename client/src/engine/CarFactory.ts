import * as THREE from 'three';
import type { VehicleNetState } from '@apexline/shared';

export interface CarVisualInstance {
  root: THREE.Group;
  bodyGroup: THREE.Group;
  frontWheelPivots: [THREE.Group, THREE.Group];
  wheels: THREE.Mesh[];
  tailLightMat: THREE.MeshStandardMaterial;
  flameMeshes: [THREE.Mesh, THREE.Mesh];
  shieldMesh: THREE.Mesh;
  tagSprite: THREE.Sprite;
  dispose: () => void;
}

export class CarFactory {
  private sharedWheelGeo = new THREE.CylinderGeometry(0.42, 0.42, 0.34, 14);
  private sharedWheelMat = new THREE.MeshStandardMaterial({
    color: '#171a21',
    roughness: 0.75,
    metalness: 0.2
  });
  private sharedRimGeo = new THREE.CylinderGeometry(0.24, 0.24, 0.36, 8);
  private sharedRimMat = new THREE.MeshStandardMaterial({
    color: '#c8cdd8',
    roughness: 0.3,
    metalness: 0.8
  });

  constructor() {
    this.sharedWheelGeo.rotateZ(Math.PI / 2);
    this.sharedRimGeo.rotateZ(Math.PI / 2);
  }

  createCar(slot: number, label: string, colorHex: string): CarVisualInstance {
    const disposablesGeo: THREE.BufferGeometry[] = [];
    const disposablesMat: THREE.Material[] = [];
    const disposablesTex: THREE.Texture[] = [];

    const root = new THREE.Group();
    const bodyGroup = new THREE.Group();
    root.add(bodyGroup);

    const paintMat = new THREE.MeshStandardMaterial({
      color: colorHex,
      roughness: 0.28,
      metalness: 0.55
    });
    const darkTrimMat = new THREE.MeshStandardMaterial({
      color: '#181c24',
      roughness: 0.6,
      metalness: 0.35
    });
    const glassMat = new THREE.MeshStandardMaterial({
      color: '#0e131b',
      roughness: 0.12,
      metalness: 0.85
    });
    const tailLightMat = new THREE.MeshStandardMaterial({
      color: '#E85D6C',
      emissive: '#E85D6C',
      emissiveIntensity: 0.5,
      roughness: 0.3
    });
    const headLightMat = new THREE.MeshStandardMaterial({
      color: '#E8E9F4',
      emissive: '#E8E9F4',
      emissiveIntensity: 0.9
    });
    const flameMat = new THREE.MeshBasicMaterial({
      color: '#38BDF8',
      transparent: true,
      opacity: 0.85
    });
    const shieldMat = new THREE.MeshBasicMaterial({
      color: '#38BDF8',
      wireframe: true,
      transparent: true,
      opacity: 0.45
    });

    disposablesMat.push(paintMat, darkTrimMat, glassMat, tailLightMat, headLightMat, flameMat, shieldMat);

    // Main lower chassis (oriented forward along +Z)
    const chassisGeo = new THREE.BoxGeometry(2.0, 0.58, 4.35);
    disposablesGeo.push(chassisGeo);
    const chassis = new THREE.Mesh(chassisGeo, paintMat);
    chassis.position.set(0, 0.58, 0);
    chassis.castShadow = true;
    chassis.receiveShadow = true;
    bodyGroup.add(chassis);

    // Front splitter
    const splitterGeo = new THREE.BoxGeometry(2.08, 0.14, 0.6);
    disposablesGeo.push(splitterGeo);
    const splitter = new THREE.Mesh(splitterGeo, darkTrimMat);
    splitter.position.set(0, 0.28, 2.02);
    bodyGroup.add(splitter);

    // Cabin canopy
    const cabinGeo = new THREE.BoxGeometry(1.52, 0.48, 2.05);
    disposablesGeo.push(cabinGeo);
    const cabin = new THREE.Mesh(cabinGeo, glassMat);
    cabin.position.set(0, 1.05, -0.15);
    cabin.castShadow = true;
    bodyGroup.add(cabin);

    // Rear wing spoiler
    const wingGeo = new THREE.BoxGeometry(1.98, 0.1, 0.48);
    disposablesGeo.push(wingGeo);
    const wing = new THREE.Mesh(wingGeo, darkTrimMat);
    wing.position.set(0, 1.24, -1.95);
    wing.castShadow = true;
    bodyGroup.add(wing);

    const strutGeo = new THREE.BoxGeometry(0.1, 0.36, 0.24);
    disposablesGeo.push(strutGeo);
    for (const sx of [-0.62, 0.62]) {
      const strut = new THREE.Mesh(strutGeo, darkTrimMat);
      strut.position.set(sx, 1.02, -1.92);
      bodyGroup.add(strut);
    }

    // Headlights (+Z front)
    const lightGeo = new THREE.BoxGeometry(0.42, 0.14, 0.08);
    disposablesGeo.push(lightGeo);
    for (const sx of [-0.68, 0.68]) {
      const hl = new THREE.Mesh(lightGeo, headLightMat);
      hl.position.set(sx, 0.62, 2.18);
      bodyGroup.add(hl);
    }

    // Tail lights (-Z rear)
    const tailGeo = new THREE.BoxGeometry(0.55, 0.14, 0.08);
    disposablesGeo.push(tailGeo);
    for (const sx of [-0.65, 0.65]) {
      const tl = new THREE.Mesh(tailGeo, tailLightMat);
      tl.position.set(sx, 0.68, -2.18);
      bodyGroup.add(tl);
    }

    // Nitro exhaust flames (-Z rear)
    const flameGeo = new THREE.ConeGeometry(0.18, 1.25, 8);
    flameGeo.rotateX(-Math.PI / 2);
    disposablesGeo.push(flameGeo);
    const flameL = new THREE.Mesh(flameGeo, flameMat);
    flameL.position.set(-0.42, 0.42, -2.75);
    flameL.visible = false;
    bodyGroup.add(flameL);

    const flameR = new THREE.Mesh(flameGeo, flameMat);
    flameR.position.set(0.42, 0.42, -2.75);
    flameR.visible = false;
    bodyGroup.add(flameR);

    // 4 Wheels (Front Left/Right have steer pivots)
    const wheels: THREE.Mesh[] = [];
    const makeWheel = () => {
      const tire = new THREE.Mesh(this.sharedWheelGeo, this.sharedWheelMat);
      const rim = new THREE.Mesh(this.sharedRimGeo, this.sharedRimMat);
      tire.add(rim);
      tire.castShadow = true;
      wheels.push(tire);
      return tire;
    };

    const flPivot = new THREE.Group();
    flPivot.position.set(1.02, 0.42, 1.35);
    flPivot.add(makeWheel());
    root.add(flPivot);

    const frPivot = new THREE.Group();
    frPivot.position.set(-1.02, 0.42, 1.35);
    frPivot.add(makeWheel());
    root.add(frPivot);

    const rl = makeWheel();
    rl.position.set(1.02, 0.42, -1.35);
    root.add(rl);

    const rr = makeWheel();
    rr.position.set(-1.02, 0.42, -1.35);
    root.add(rr);

    // Shield dome
    const shieldGeo = new THREE.IcosahedronGeometry(2.75, 1);
    disposablesGeo.push(shieldGeo);
    const shieldMesh = new THREE.Mesh(shieldGeo, shieldMat);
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

    return {
      root,
      bodyGroup,
      frontWheelPivots: [flPivot, frPivot],
      wheels,
      tailLightMat,
      flameMeshes: [flameL, flameR],
      shieldMesh,
      tagSprite,
      dispose: () => {
        for (const g of disposablesGeo) g.dispose();
        for (const m of disposablesMat) m.dispose();
        for (const t of disposablesTex) t.dispose();
      }
    };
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

    // Brake tail lights
    inst.tailLightMat.emissiveIntensity = isBraking || state.drifting ? 2.4 : 0.45;

    // Nitro flames
    const showFlames = state.boosting;
    const flicker = 0.85 + Math.random() * 0.45;
    for (const f of inst.flameMeshes) {
      f.visible = showFlames;
      if (showFlames) {
        f.scale.set(1, 1, flicker);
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
  }
}
