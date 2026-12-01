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

const MAX_PARTICLES = 360;
const MAX_SKIDS = 220;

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
  group: THREE.Group;
  core: THREE.Mesh;
  ring: THREE.Mesh;
  beam: THREE.Mesh;
  baseY: number;
  phase: number;
}

interface ProjectileEntry {
  group: THREE.Group;
  core: THREE.Mesh;
  halo: THREE.Mesh;
  tail: THREE.Mesh;
  prevX: number;
  prevY: number;
  prevZ: number;
  hasPrev: boolean;
}

interface ShockwaveEntry {
  outerMesh: THREE.Mesh;
  outerMat: THREE.MeshBasicMaterial;
  innerMesh: THREE.Mesh;
  innerMat: THREE.MeshBasicMaterial;
  age: number;
}

interface ExplosionEntry {
  coreMesh: THREE.Mesh;
  coreMat: THREE.MeshBasicMaterial;
  shellMesh: THREE.Mesh;
  shellMat: THREE.MeshBasicMaterial;
  age: number;
}

export class PowerUpSystem {
  public readonly group = new THREE.Group();

  private nodeMeshes = new Map<number, OrbEntry>();
  private projectileMeshes = new Map<number, ProjectileEntry>();
  private shockwaveRings: ShockwaveEntry[] = [];
  private explosions: ExplosionEntry[] = [];
  private activeProjIds = new Set<number>();
  private staleProjIds: number[] = [];
  private readonly tempLookTarget = new THREE.Vector3();
  private readonly sparkAxisZ = new THREE.Vector3(0, 0, 1);
  private readonly sparkDir = new THREE.Vector3();

  private orbGeo = new THREE.OctahedronGeometry(0.88, 0);
  private torusGeo = new THREE.TorusGeometry(1.38, 0.09, 10, 28);
  private beamGeo = new THREE.CylinderGeometry(0.42, 0.85, 7.5, 16, 1, true);
  private projGeo = new THREE.SphereGeometry(0.42, 10, 10);
  private projHaloGeo = new THREE.SphereGeometry(0.74, 10, 10);
  private projTailGeo = new THREE.ConeGeometry(0.56, 3.4, 10, 1, true);
  private projMat = new THREE.MeshBasicMaterial({ color: '#E8FAFF', toneMapped: false });
  private projHaloMat = new THREE.MeshBasicMaterial({
    color: '#38BDF8',
    transparent: true,
    opacity: 0.45,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false
  });
  private projTailMat = new THREE.MeshBasicMaterial({
    color: '#38BDF8',
    transparent: true,
    opacity: 0.55,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.DoubleSide,
    toneMapped: false
  });
  private ringGeo = new THREE.RingGeometry(1.2, 2.2, 28);
  private innerRingGeo = new THREE.RingGeometry(0.65, 1.35, 28);
  private explosionGeo = new THREE.SphereGeometry(1, 16, 12);
  private materials: THREE.Material[] = [];

  // Pooled particles via single InstancedMesh (zero GC)
  private particleGeo = new THREE.BoxGeometry(0.16, 0.16, 1.35);
  private particleMat = new THREE.MeshBasicMaterial({ color: '#ffffff', toneMapped: false });
  private particleInstanced: THREE.InstancedMesh;
  private particles: ParticleSlot[] = [];
  private particleCursor = 0;
  private dummy = new THREE.Object3D();

  // Pooled drift skid marks via single InstancedMesh (zero GC)
  private skidGeo = new THREE.PlaneGeometry(0.42, 1.85);
  private skidMat = new THREE.MeshBasicMaterial({
    color: '#090b10',
    transparent: true,
    opacity: 0.72,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1
  });
  private skidInstanced: THREE.InstancedMesh;
  private skidCursor = 0;
  private skidDirty = false;
  private skidDummy = new THREE.Object3D();

  constructor(track: TrackGeometryData) {
    this.ringGeo.rotateX(-Math.PI / 2);
    this.innerRingGeo.rotateX(-Math.PI / 2);
    this.projTailGeo.rotateX(-Math.PI / 2);
    this.projTailGeo.translate(0, 0, -1.7);

    const coreMatByType = new Map<PowerUpType, THREE.MeshStandardMaterial>();
    const ringMatByType = new Map<PowerUpType, THREE.MeshStandardMaterial>();
    const beamMatByType = new Map<PowerUpType, THREE.MeshBasicMaterial>();

    for (const t of ['nitro', 'emp', 'shield', 'shockwave'] as PowerUpType[]) {
      const coreMat = new THREE.MeshStandardMaterial({
        color: POWERUP_COLORS[t],
        emissive: POWERUP_COLORS[t],
        emissiveIntensity: 2.6,
        roughness: 0.22,
        metalness: 0.45
      });
      const ringMat = new THREE.MeshStandardMaterial({
        color: POWERUP_COLORS[t],
        emissive: POWERUP_COLORS[t],
        emissiveIntensity: 2.6,
        roughness: 0.15,
        metalness: 0.25,
        transparent: true,
        opacity: 0.88,
        toneMapped: false
      });
      const beamMat = new THREE.MeshBasicMaterial({
        color: POWERUP_COLORS[t],
        transparent: true,
        opacity: 0.30,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false
      });
      this.materials.push(coreMat, ringMat, beamMat);
      coreMatByType.set(t, coreMat);
      ringMatByType.set(t, ringMat);
      beamMatByType.set(t, beamMat);
    }

    for (const sp of track.powerUpSpawns) {
      const sample = sampleTrackAtS(track, sp.s);
      const lat = sp.u * (track.width * 0.5);
      const baseY = sample.y + 1.25;

      const beaconGroup = new THREE.Group();
      beaconGroup.position.set(sample.x + sample.nx * lat, baseY, sample.z + sample.nz * lat);

      const core = new THREE.Mesh(this.orbGeo, coreMatByType.get(sp.type)!);
      const ring = new THREE.Mesh(this.torusGeo, ringMatByType.get(sp.type)!);
      ring.rotation.x = Math.PI * 0.32;

      const beam = new THREE.Mesh(this.beamGeo, beamMatByType.get(sp.type)!);
      beam.position.y = 2.5;

      beaconGroup.add(core, ring, beam);
      this.group.add(beaconGroup);
      this.nodeMeshes.set(sp.id, {
        group: beaconGroup,
        core,
        ring,
        beam,
        baseY,
        phase: sp.id * 0.8
      });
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

    this.skidGeo.rotateX(-Math.PI / 2);
    this.skidInstanced = new THREE.InstancedMesh(this.skidGeo, this.skidMat, MAX_SKIDS);
    this.skidInstanced.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.skidInstanced.frustumCulled = false;

    this.skidDummy.position.set(0, -999, 0);
    this.skidDummy.scale.set(0, 0, 0);
    this.skidDummy.updateMatrix();
    for (let i = 0; i < MAX_SKIDS; i++) {
      this.skidInstanced.setMatrixAt(i, this.skidDummy.matrix);
    }
    this.group.add(this.skidInstanced);
  }

  spawnSkidMark(x: number, y: number, z: number, yaw: number): void {
    this.skidDummy.position.set(x, y + 0.035, z);
    this.skidDummy.rotation.set(0, yaw, 0);
    this.skidDummy.scale.set(1, 1, 1);
    this.skidDummy.updateMatrix();
    this.skidInstanced.setMatrixAt(this.skidCursor, this.skidDummy.matrix);
    this.skidCursor = (this.skidCursor + 1) % MAX_SKIDS;
    this.skidDirty = true;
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
    const outerMat = new THREE.MeshBasicMaterial({
      color: '#E85D6C',
      transparent: true,
      opacity: 0.9,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false
    });
    const outerMesh = new THREE.Mesh(this.ringGeo, outerMat);
    outerMesh.position.set(x, y + 0.35, z);

    const innerMat = new THREE.MeshBasicMaterial({
      color: '#FFE4B8',
      transparent: true,
      opacity: 0.95,
      side: THREE.DoubleSide,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false
    });
    const innerMesh = new THREE.Mesh(this.innerRingGeo, innerMat);
    innerMesh.position.set(x, y + 0.42, z);

    this.group.add(outerMesh, innerMesh);
    this.shockwaveRings.push({ outerMesh, outerMat, innerMesh, innerMat, age: 0 });

    const sparkCount = 16;
    for (let i = 0; i < sparkCount; i++) {
      const angle = (i / sparkCount) * Math.PI * 2 + (Math.random() - 0.5) * 0.2;
      const speed = 16 + Math.random() * 14;
      const vy = 3.5 + Math.random() * 5.5;
      const color = i % 2 === 0 ? '#FFE4B8' : '#E85D6C';
      this.spawnParticle(
        x + Math.cos(angle) * 0.6,
        y + 0.45,
        z + Math.sin(angle) * 0.6,
        Math.cos(angle) * speed,
        vy,
        Math.sin(angle) * speed,
        color,
        0.42 + Math.random() * 0.18,
        0.9 + Math.random() * 0.45
      );
    }
  }

  spawnExplosion(x: number, y: number, z: number, colorHex = '#FF3B9A'): void {
    const coreMat = new THREE.MeshBasicMaterial({
      color: '#FFF6E0',
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false
    });
    const coreMesh = new THREE.Mesh(this.explosionGeo, coreMat);
    coreMesh.position.set(x, y + 0.45, z);
    coreMesh.scale.setScalar(1.4 * 0.68);

    const shellMat = new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: 0.85,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false
    });
    const shellMesh = new THREE.Mesh(this.explosionGeo, shellMat);
    shellMesh.position.set(x, y + 0.45, z);
    shellMesh.scale.setScalar(1.4);

    this.group.add(coreMesh, shellMesh);
    this.explosions.push({ coreMesh, coreMat, shellMesh, shellMat, age: 0 });

    this.spawnShockwaveRing(x, y, z);

    const sparkCount = 44;
    for (let i = 0; i < sparkCount; i++) {
      const azimuth = (i / sparkCount) * Math.PI * 2 + (Math.random() - 0.5) * 0.35;
      const elev = 0.15 + Math.random() * 0.95;
      const cosElev = Math.cos(elev);
      const speed = 16 + Math.random() * 22;
      const sparkColor = i % 2 === 0 ? colorHex : '#FFE4B8';
      this.spawnParticle(
        x + Math.cos(azimuth) * 0.5,
        y + 0.5,
        z + Math.sin(azimuth) * 0.5,
        Math.cos(azimuth) * cosElev * speed,
        Math.sin(elev) * speed + 2.5,
        Math.sin(azimuth) * cosElev * speed,
        sparkColor,
        0.42 + Math.random() * 0.24,
        0.95 + Math.random() * 0.55
      );
    }
  }

  syncState(powerUps: PowerUpNodeState[], projectiles: ProjectileState[], dt: number): void {
    const t = performance.now() * 0.002;
    if (powerUps.length > 0) {
      for (let i = 0; i < powerUps.length; i++) {
        const node = powerUps[i];
        const entry = this.nodeMeshes.get(node.id);
        if (entry) entry.group.visible = node.active;
      }
    }

    for (const entry of this.nodeMeshes.values()) {
      if (entry.group.visible) {
        const bob = Math.sin(t * 2.5 + entry.phase) * 0.25;
        entry.core.position.y = bob;
        entry.core.rotation.y = t * 1.45;
        entry.core.rotation.x = Math.sin(t * 1.1 + entry.phase) * 0.18;

        entry.ring.position.y = bob;
        entry.ring.rotation.y = -t * 1.9 + entry.phase;
        entry.ring.rotation.x = Math.PI * 0.32 + Math.sin(t * 1.3 + entry.phase) * 0.22;
        entry.ring.rotation.z = Math.cos(t * 1.1 + entry.phase) * 0.25;

        const pulse = 1 + Math.sin(t * 3.0 + entry.phase) * 0.08;
        entry.beam.scale.set(pulse, 1, pulse);
      }
    }

    this.activeProjIds.clear();
    for (let i = 0; i < projectiles.length; i++) {
      this.activeProjIds.add(projectiles[i].id);
    }
    this.staleProjIds.length = 0;
    for (const id of this.projectileMeshes.keys()) {
      if (!this.activeProjIds.has(id)) {
        this.staleProjIds.push(id);
      }
    }
    for (let i = 0; i < this.staleProjIds.length; i++) {
      const id = this.staleProjIds[i];
      const entry = this.projectileMeshes.get(id);
      if (entry) {
        this.group.remove(entry.group);
        this.projectileMeshes.delete(id);
      }
    }

    const invDt = dt > 0.0001 ? 1 / dt : 60;
    for (let i = 0; i < projectiles.length; i++) {
      const proj = projectiles[i];
      let entry = this.projectileMeshes.get(proj.id);
      if (!entry) {
        const boltGroup = new THREE.Group();
        const core = new THREE.Mesh(this.projGeo, this.projMat);
        core.scale.set(0.9, 0.9, 2.2);
        const halo = new THREE.Mesh(this.projHaloGeo, this.projHaloMat);
        halo.scale.set(1.0, 1.0, 1.8);
        const tail = new THREE.Mesh(this.projTailGeo, this.projTailMat);
        boltGroup.add(core, halo, tail);
        this.group.add(boltGroup);
        entry = {
          group: boltGroup,
          core,
          halo,
          tail,
          prevX: proj.x,
          prevY: proj.y,
          prevZ: proj.z,
          hasPrev: false
        };
        this.projectileMeshes.set(proj.id, entry);
      }

      entry.group.position.set(proj.x, proj.y, proj.z);

      let trailVx = 0;
      let trailVy = 0;
      let trailVz = 0;
      if (entry.hasPrev) {
        const dx = proj.x - entry.prevX;
        const dy = proj.y - entry.prevY;
        const dz = proj.z - entry.prevZ;
        if (dx * dx + dy * dy + dz * dz > 0.0001) {
          this.tempLookTarget.set(proj.x + dx, proj.y + dy, proj.z + dz);
          entry.group.lookAt(this.tempLookTarget);
          trailVx = -dx * invDt * 0.12;
          trailVy = -dy * invDt * 0.12;
          trailVz = -dz * invDt * 0.12;
        }
      }

      const boltPulse = 1 + Math.sin(t * 14 + proj.id) * 0.15;
      entry.halo.scale.set(boltPulse, boltPulse, 1.8 * boltPulse);
      entry.tail.rotation.z = t * 8 + proj.id;

      this.spawnParticle(
        proj.x + (Math.random() - 0.5) * 0.35,
        proj.y + (Math.random() - 0.5) * 0.25,
        proj.z + (Math.random() - 0.5) * 0.35,
        trailVx + (Math.random() - 0.5) * 2.4,
        trailVy + (Math.random() - 0.5) * 1.6 + 0.5,
        trailVz + (Math.random() - 0.5) * 2.4,
        '#38BDF8',
        0.22,
        0.52
      );
      this.spawnParticle(
        proj.x + (Math.random() - 0.5) * 0.18,
        proj.y + (Math.random() - 0.5) * 0.18,
        proj.z + (Math.random() - 0.5) * 0.18,
        trailVx * 0.5 + (Math.random() - 0.5) * 1.1,
        trailVy * 0.5 + (Math.random() - 0.5) * 1.1,
        trailVz * 0.5 + (Math.random() - 0.5) * 1.1,
        '#E0F7FF',
        0.16,
        0.34
      );

      entry.prevX = proj.x;
      entry.prevY = proj.y;
      entry.prevZ = proj.z;
      entry.hasPrev = true;
    }

    for (let i = this.shockwaveRings.length - 1; i >= 0; i--) {
      const r = this.shockwaveRings[i];
      r.age += dt;
      const prog = r.age / 0.55;
      if (prog >= 1) {
        this.group.remove(r.outerMesh, r.innerMesh);
        r.outerMat.dispose();
        r.innerMat.dispose();
        this.shockwaveRings.splice(i, 1);
      } else {
        const outerScale = 1 + prog * 11;
        r.outerMesh.scale.set(outerScale, outerScale, outerScale);
        r.outerMat.opacity = (1 - prog) * 0.85;

        const innerScale = 0.85 + prog * 15.5;
        r.innerMesh.scale.set(innerScale, innerScale, innerScale);
        const innerFade = 1 - Math.min(1, prog * 1.2);
        r.innerMat.opacity = innerFade * 0.95;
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

    if (this.skidDirty) {
      this.skidInstanced.instanceMatrix.needsUpdate = true;
      this.skidDirty = false;
    }
  }

  dispose(): void {
    this.orbGeo.dispose();
    this.torusGeo.dispose();
    this.beamGeo.dispose();
    this.projGeo.dispose();
    this.projHaloGeo.dispose();
    this.projTailGeo.dispose();
    this.projMat.dispose();
    this.projHaloMat.dispose();
    this.projTailMat.dispose();
    this.ringGeo.dispose();
    this.innerRingGeo.dispose();
    this.particleGeo.dispose();
    this.particleMat.dispose();
    this.skidGeo.dispose();
    this.skidMat.dispose();
    for (const r of this.shockwaveRings) {
      this.group.remove(r.outerMesh, r.innerMesh);
      r.outerMat.dispose();
      r.innerMat.dispose();
    }
    this.shockwaveRings.length = 0;
    for (const m of this.materials) m.dispose();
    this.materials = [];
  }
}
