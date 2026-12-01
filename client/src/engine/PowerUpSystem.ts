import * as THREE from 'three';
import type {
  PowerUpNodeState,
  PowerUpType,
  ProjectileState,
  TrackGeometryData
} from '@apexline/shared';
import { sampleTrackAtS } from '@apexline/shared';

const POWERUP_COLORS: Record<PowerUpType, string> = {
  nitro: '#E5A93C',
  emp: '#38BDF8',
  shield: '#34D399',
  shockwave: '#E85D6C'
};

const MAX_PARTICLES = 240;

interface ParticleSlot {
  active: boolean;
  life: number;
  maxLife: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  scale: number;
  color: THREE.Color;
}

interface OrbEntry {
  mesh: THREE.Mesh;
  baseY: number;
  phase: number;
}

export class PowerUpSystem {
  public readonly group = new THREE.Group();

  private nodeMeshes = new Map<number, OrbEntry>();
  private projectileMeshes = new Map<number, THREE.Mesh>();
  private shockwaveRings: Array<{ mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial; age: number }> = [];

  private orbGeo = new THREE.OctahedronGeometry(0.95, 0);
  private projGeo = new THREE.SphereGeometry(0.65, 10, 10);
  private projMat = new THREE.MeshBasicMaterial({ color: '#38BDF8' });
  private ringGeo = new THREE.RingGeometry(1.2, 2.2, 28);
  private materials: THREE.Material[] = [];

  // Pooled particles via single InstancedMesh (zero GC)
  private particleGeo = new THREE.BoxGeometry(0.32, 0.32, 0.32);
  private particleMat = new THREE.MeshBasicMaterial({ color: '#ffffff' });
  private particleInstanced: THREE.InstancedMesh;
  private particles: ParticleSlot[] = [];
  private particleCursor = 0;
  private dummy = new THREE.Object3D();

  constructor(track: TrackGeometryData) {
    this.ringGeo.rotateX(-Math.PI / 2);

    const matByType = new Map<PowerUpType, THREE.MeshStandardMaterial>();
    for (const t of ['nitro', 'emp', 'shield', 'shockwave'] as PowerUpType[]) {
      const m = new THREE.MeshStandardMaterial({
        color: POWERUP_COLORS[t],
        emissive: POWERUP_COLORS[t],
        emissiveIntensity: 0.9,
        roughness: 0.25,
        metalness: 0.4
      });
      this.materials.push(m);
      matByType.set(t, m);
    }

    for (const sp of track.powerUpSpawns) {
      const sample = sampleTrackAtS(track, sp.s);
      const lat = sp.u * (track.width * 0.5);
      const baseY = sample.y + 1.25;
      const mesh = new THREE.Mesh(this.orbGeo, matByType.get(sp.type)!);
      mesh.position.set(sample.x + sample.nx * lat, baseY, sample.z + sample.nz * lat);
      this.group.add(mesh);
      this.nodeMeshes.set(sp.id, { mesh, baseY, phase: sp.id * 0.8 });
    }

    this.particleInstanced = new THREE.InstancedMesh(this.particleGeo, this.particleMat, MAX_PARTICLES);
    this.particleInstanced.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.particleInstanced.frustumCulled = false;

    const zeroColor = new THREE.Color('#E5A93C');
    for (let i = 0; i < MAX_PARTICLES; i++) {
      this.particles.push({
        active: false,
        life: 0,
        maxLife: 1,
        x: 0,
        y: -999,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        scale: 0,
        color: zeroColor.clone()
      });
      this.dummy.position.set(0, -999, 0);
      this.dummy.scale.set(0, 0, 0);
      this.dummy.updateMatrix();
      this.particleInstanced.setMatrixAt(i, this.dummy.matrix);
      this.particleInstanced.setColorAt(i, zeroColor);
    }
    this.group.add(this.particleInstanced);
  }

  spawnParticle(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    colorHex: string,
    maxLife = 0.45,
    scale = 1.0
  ): void {
    const p = this.particles[this.particleCursor];
    this.particleCursor = (this.particleCursor + 1) % MAX_PARTICLES;
    p.active = true;
    p.life = 0;
    p.maxLife = maxLife;
    p.x = x;
    p.y = y;
    p.z = z;
    p.vx = vx;
    p.vy = vy;
    p.vz = vz;
    p.scale = scale;
    p.color.set(colorHex);
  }

  spawnShockwaveRing(x: number, y: number, z: number): void {
    const mat = new THREE.MeshBasicMaterial({
      color: '#E85D6C',
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide
    });
    const mesh = new THREE.Mesh(this.ringGeo, mat);
    mesh.position.set(x, y + 0.35, z);
    this.group.add(mesh);
    this.shockwaveRings.push({ mesh, mat, age: 0 });
  }

  syncState(powerUps: PowerUpNodeState[], projectiles: ProjectileState[], dt: number): void {
    const t = performance.now() * 0.002;
    if (powerUps.length > 0) {
      for (const node of powerUps) {
        const entry = this.nodeMeshes.get(node.id);
        if (entry) entry.mesh.visible = node.active;
      }
    }

    for (const entry of this.nodeMeshes.values()) {
      if (entry.mesh.visible) {
        entry.mesh.rotation.y = t * 1.4;
        entry.mesh.position.y = entry.baseY + Math.sin(t * 2.5 + entry.phase) * 0.25;
      }
    }

    const activeIds = new Set(projectiles.map((p) => p.id));
    for (const [id, mesh] of this.projectileMeshes.entries()) {
      if (!activeIds.has(id)) {
        this.group.remove(mesh);
        this.projectileMeshes.delete(id);
      }
    }

    for (const proj of projectiles) {
      let mesh = this.projectileMeshes.get(proj.id);
      if (!mesh) {
        mesh = new THREE.Mesh(this.projGeo, this.projMat);
        this.group.add(mesh);
        this.projectileMeshes.set(proj.id, mesh);
      }
      mesh.position.set(proj.x, proj.y, proj.z);
    }

    for (let i = this.shockwaveRings.length - 1; i >= 0; i--) {
      const r = this.shockwaveRings[i];
      r.age += dt;
      const prog = r.age / 0.55;
      if (prog >= 1) {
        this.group.remove(r.mesh);
        r.mat.dispose();
        this.shockwaveRings.splice(i, 1);
      } else {
        const s = 1 + prog * 11;
        r.mesh.scale.set(s, s, s);
        r.mat.opacity = (1 - prog) * 0.85;
      }
    }

    let anyDirty = false;
    for (let i = 0; i < MAX_PARTICLES; i++) {
      const p = this.particles[i];
      if (!p.active) continue;
      anyDirty = true;
      p.life += dt;
      if (p.life >= p.maxLife) {
        p.active = false;
        this.dummy.position.set(0, -999, 0);
        this.dummy.scale.set(0, 0, 0);
        this.dummy.updateMatrix();
        this.particleInstanced.setMatrixAt(i, this.dummy.matrix);
        continue;
      }
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      const s = p.scale * (1 - p.life / p.maxLife);
      this.dummy.position.set(p.x, p.y, p.z);
      this.dummy.rotation.set(p.life * 4, p.life * 3, 0);
      this.dummy.scale.set(s, s, s);
      this.dummy.updateMatrix();
      this.particleInstanced.setMatrixAt(i, this.dummy.matrix);
      this.particleInstanced.setColorAt(i, p.color);
    }

    if (anyDirty) {
      this.particleInstanced.instanceMatrix.needsUpdate = true;
      if (this.particleInstanced.instanceColor) {
        this.particleInstanced.instanceColor.needsUpdate = true;
      }
    }
  }

  dispose(): void {
    this.orbGeo.dispose();
    this.projGeo.dispose();
    this.projMat.dispose();
    this.ringGeo.dispose();
    this.particleGeo.dispose();
    this.particleMat.dispose();
    for (const r of this.shockwaveRings) r.mat.dispose();
    for (const m of this.materials) m.dispose();
    this.materials = [];
  }
}
