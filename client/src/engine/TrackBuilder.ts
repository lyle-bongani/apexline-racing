import * as THREE from 'three';
import {
  sampleTrackAtS,
  type QualityPreset,
  type TrackGeometryData
} from '@apexline/shared';
import { sharedAssetLoader } from './AssetLoader.js';
import { buildInstancedGltfProp } from './GltfInstancer.js';

interface PropPlacementBatch {
  url: string;
  targetHeight: number;
  transforms: THREE.Matrix4[];
}

export class TrackBuilder {
  public readonly group = new THREE.Group();
  private geometries: THREE.BufferGeometry[] = [];
  private materials: THREE.Material[] = [];
  private textures: THREE.Texture[] = [];
  private asyncDisposables: Array<() => void> = [];
  private disposed = false;

  constructor(
    private track: TrackGeometryData,
    quality: QualityPreset
  ) {
    this.buildSkyDome();
    this.buildEnvironment();
    this.buildRoadAndCurbs();
    this.buildStartGantry();
    this.buildStartingGridBoxes();
    this.buildRamps();
    this.buildBoostPads();
    this.buildInstancedArches(quality);
    this.buildCheckpointBeacons();
    this.buildInstancedScenery(quality);
  }

  private trackGeo<T extends THREE.BufferGeometry>(g: T): T {
    this.geometries.push(g);
    return g;
  }

  private trackMat<T extends THREE.Material>(m: T): T {
    this.materials.push(m);
    return m;
  }

  private trackTex<T extends THREE.Texture>(t: T): T {
    this.textures.push(t);
    return t;
  }

  private createAsphaltTexture(): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 512;
    const ctx = canvas.getContext('2d')!;

    ctx.fillStyle = this.track.theme.roadHex;
    ctx.fillRect(0, 0, 512, 512);

    // Subtle longitudinal tire-wear / road sheen bands across 4 racing lanes
    for (const laneX of [48, 152, 272, 376]) {
      const laneGrad = ctx.createLinearGradient(laneX, 0, laneX + 88, 0);
      laneGrad.addColorStop(0, 'rgba(255,255,255,0)');
      laneGrad.addColorStop(0.5, 'rgba(232,238,255,0.042)');
      laneGrad.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = laneGrad;
      ctx.fillRect(laneX, 0, 88, 512);
    }

    // Fine multi-tone aggregate speckle (deterministic pseudo-random for crisp consistency)
    let seed = 1337;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };
    for (let i = 0; i < 4200; i++) {
      const x = rand() * 512;
      const y = rand() * 512;
      const light = rand() > 0.42;
      const alpha = 0.02 + rand() * 0.065;
      ctx.fillStyle = light
        ? `rgba(232,236,248,${alpha.toFixed(3)})`
        : `rgba(8,10,14,${(alpha * 1.35).toFixed(3)})`;
      ctx.fillRect(x, y, 2, 2);
    }

    // Crisp outer shoulder lines + subtle inner edge pinstripe
    ctx.fillStyle = 'rgba(238, 241, 250, 0.72)';
    ctx.fillRect(14, 0, 8, 512);
    ctx.fillRect(490, 0, 8, 512);

    ctx.fillStyle = 'rgba(238, 241, 250, 0.22)';
    ctx.fillRect(28, 0, 3, 512);
    ctx.fillRect(481, 0, 3, 512);

    // Double accent center divider for 4-lane boulevard
    ctx.fillStyle = this.track.theme.accentHex;
    ctx.globalAlpha = 0.85;
    ctx.fillRect(244, 0, 5, 512);
    ctx.fillRect(260, 0, 5, 512);

    // Two dashed inner lane dividers at x=132 and x=376
    ctx.fillStyle = 'rgba(232, 236, 248, 0.38)';
    ctx.globalAlpha = 1;
    for (let y = 24; y < 512; y += 128) {
      ctx.fillRect(132, y, 5, 64);
      ctx.fillRect(376, y, 5, 64);
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return this.trackTex(tex);
  }

  private createCurbTexture(): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 128;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = this.track.theme.curbPrimaryHex;
    ctx.fillRect(0, 0, 64, 64);
    ctx.fillStyle = this.track.theme.curbSecondaryHex;
    ctx.fillRect(0, 64, 64, 64);

    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    return this.trackTex(tex);
  }

  private createChevronTexture(primary: string, bg: string): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 256;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, 128, 256);

    ctx.strokeStyle = primary;
    ctx.lineWidth = 14;
    ctx.lineCap = 'round';
    for (let y = 46; y <= 230; y += 64) {
      ctx.beginPath();
      ctx.moveTo(20, y + 28);
      ctx.lineTo(64, y);
      ctx.lineTo(108, y + 28);
      ctx.stroke();
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return this.trackTex(tex);
  }

  private createGridBoxTexture(): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 256;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, 128, 256);

    // Subtle dark tarmac pad inside box
    ctx.fillStyle = 'rgba(12, 15, 22, 0.25)';
    ctx.fillRect(10, 14, 108, 232);

    // Crisp front U-shaped GT starting grid bracket (top edge = +Z forward)
    ctx.strokeStyle = 'rgba(238, 241, 250, 0.85)';
    ctx.lineWidth = 10;
    ctx.lineCap = 'square';
    ctx.beginPath();
    ctx.moveTo(14, 198);
    ctx.lineTo(14, 18);
    ctx.lineTo(114, 18);
    ctx.lineTo(114, 198);
    ctx.stroke();

    // Accent threshold bar at front nose line
    ctx.fillStyle = this.track.theme.accentHex;
    ctx.globalAlpha = 0.85;
    ctx.fillRect(24, 28, 80, 6);
    ctx.globalAlpha = 1;

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return this.trackTex(tex);
  }

  private createSunDiscTexture(coreHex: string, rimHex: string): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, 128, 128);

    const grad = ctx.createRadialGradient(64, 64, 12, 64, 64, 58);
    grad.addColorStop(0, coreHex);
    grad.addColorStop(0.55, coreHex);
    grad.addColorStop(0.74, rimHex);
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(64, 64, 58, 0, Math.PI * 2);
    ctx.fill();

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return this.trackTex(tex);
  }

  private createSunHaloTexture(glowRgb: string): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, 128, 128);

    const grad = ctx.createRadialGradient(64, 64, 6, 64, 64, 64);
    grad.addColorStop(0, `rgba(${glowRgb}, 0.72)`);
    grad.addColorStop(0.35, `rgba(${glowRgb}, 0.32)`);
    grad.addColorStop(0.7, `rgba(${glowRgb}, 0.08)`);
    grad.addColorStop(1, `rgba(${glowRgb}, 0)`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 128, 128);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return this.trackTex(tex);
  }

  private buildSkyDome(): void {
    const skyGeo = this.trackGeo(new THREE.SphereGeometry(820, 24, 14));
    const pos = skyGeo.getAttribute('position');
    const colors = new Float32Array(pos.count * 3);

    const kind = this.track.theme.sceneryKind;
    const sunPos = this.track.theme.sunPosition;
    const sunLen = Math.max(1e-5, Math.hypot(sunPos[0], sunPos[2]));
    const sunDirX = sunPos[0] / sunLen;
    const sunDirZ = sunPos[2] / sunLen;

    const cGround = new THREE.Color();
    const cHorizon = new THREE.Color();
    const cMid = new THREE.Color();
    const cZenith = new THREE.Color();
    const cSunWarm = new THREE.Color();
    const tmp = new THREE.Color();

    if (kind === 'harbor') {
      // Far Cry 6 golden-hour horizon
      cGround.set('#1a1423');
      cHorizon.set('#F4944E');
      cMid.set('#613A6C');
      cZenith.set('#1B1733');
      cSunWarm.set('#FFC27A');
    } else if (kind === 'canyon') {
      // Far Cry 5 Montana alpine golden hour
      cGround.set('#221f1e');
      cHorizon.set('#E69E56');
      cMid.set('#4C6B8A');
      cZenith.set('#16263A');
      cSunWarm.set('#FFE0A3');
    } else {
      // NFS Heat electric midnight skyline
      cGround.set('#0c1018');
      cHorizon.set('#1EAAD4');
      cMid.set('#152350');
      cZenith.set('#090E1F');
      cSunWarm.set('#68E0FF');
    }

    for (let i = 0; i < pos.count; i++) {
      const vx = pos.getX(i);
      const vy = pos.getY(i);
      const vz = pos.getZ(i);
      const r = Math.max(1e-5, Math.hypot(vx, vy, vz));
      const h = vy / r; // -1..1

      if (h < 0) {
        const t = Math.min(1, -h * 4);
        tmp.copy(cHorizon).lerp(cGround, t);
      } else if (h < 0.24) {
        const t = h / 0.24;
        tmp.copy(cHorizon).lerp(cMid, Math.pow(t, 0.82));
      } else {
        const t = (h - 0.24) / 0.76;
        tmp.copy(cMid).lerp(cZenith, Math.pow(t, 0.88));
      }

      // Subtle directional horizon warmth toward the sun/moon azimuth
      const horizLen = Math.max(1e-5, Math.hypot(vx, vz));
      const azDot = Math.max(0, (vx / horizLen) * sunDirX + (vz / horizLen) * sunDirZ);
      const horizonBand = Math.exp(-Math.pow((h - 0.05) * 4.5, 2));
      tmp.lerp(cSunWarm, azDot * horizonBand * 0.42);

      colors[i * 3] = tmp.r;
      colors[i * 3 + 1] = tmp.g;
      colors[i * 3 + 2] = tmp.b;
    }

    skyGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    const skyMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        vertexColors: true,
        side: THREE.BackSide,
        depthWrite: false,
        fog: false
      })
    );
    const skyDome = new THREE.Mesh(skyGeo, skyMat);
    skyDome.position.set(0, -20, -215);
    skyDome.castShadow = false;
    skyDome.receiveShadow = false;
    this.group.add(skyDome);

    // Glowing horizon sun / moon disc + additive halo
    const discTex =
      kind === 'harbor'
        ? this.createSunDiscTexture('#FFF3D6', '#FF8E42')
        : kind === 'canyon'
          ? this.createSunDiscTexture('#FFF8E4', '#F5BA64')
          : this.createSunDiscTexture('#EAF8FF', '#38BDF8');

    const haloTex =
      kind === 'harbor'
        ? this.createSunHaloTexture('255, 146, 72')
        : kind === 'canyon'
          ? this.createSunHaloTexture('245, 190, 108')
          : this.createSunHaloTexture('56, 189, 248');

    const discMat = this.trackMat(
      new THREE.SpriteMaterial({
        map: discTex,
        transparent: true,
        depthWrite: false,
        fog: false
      })
    );
    const haloMat = this.trackMat(
      new THREE.SpriteMaterial({
        map: haloTex,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        fog: false
      })
    );

    const sunElev = kind === 'harbor' ? 58 : kind === 'canyon' ? 88 : 78;
    const sunDist = 700;
    const sx = sunDirX * sunDist;
    const sz = -215 + sunDirZ * sunDist;

    const haloSprite = new THREE.Sprite(haloMat);
    haloSprite.position.set(sx, sunElev, sz);
    haloSprite.scale.set(220, 220, 1);
    haloSprite.castShadow = false;
    this.group.add(haloSprite);

    const discSprite = new THREE.Sprite(discMat);
    discSprite.position.set(sx, sunElev, sz);
    discSprite.scale.set(66, 66, 1);
    discSprite.castShadow = false;
    this.group.add(discSprite);
  }

  private buildEnvironment(): void {
    const groundGeo = this.trackGeo(new THREE.PlaneGeometry(1800, 1800));
    groundGeo.rotateX(-Math.PI / 2);
    const groundMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: this.track.theme.groundHex,
        roughness: 0.95,
        metalness: 0.05
      })
    );
    const ground = new THREE.Mesh(groundGeo, groundMat);
    ground.position.set(0, -0.35, -215);
    ground.castShadow = false;
    ground.receiveShadow = true;
    this.group.add(ground);

    // Subtle spatial reference grid for speed sensation
    const grid = new THREE.GridHelper(1500, 60, 0x2c3444, 0x1e2430);
    grid.position.set(0, -0.25, -215);
    this.trackGeo(grid.geometry);
    if (Array.isArray(grid.material)) {
      for (const m of grid.material) this.trackMat(m);
    } else {
      this.trackMat(grid.material);
    }
    this.group.add(grid);
  }

  private buildRoadAndCurbs(): void {
    const samples = this.track.samples;
    const n = samples.length;
    const halfW = this.track.width * 0.5;
    const curbW = 1.65;

    const roadPositions: number[] = [];
    const roadUvs: number[] = [];
    const roadIndices: number[] = [];

    const curbPositions: number[] = [];
    const curbUvs: number[] = [];
    const curbIndices: number[] = [];

    const railPositions: number[] = [];
    const railIndices: number[] = [];

    for (let i = 0; i <= n; i++) {
      const sp = samples[i % n];
      // Tighter 7m repeat creates high-frequency road flow for strong speed perception
      const vCoord = (i / n) * (this.track.length / 7);

      // Left and right road edge
      const lx = sp.x - sp.nx * halfW;
      const lz = sp.z - sp.nz * halfW;
      const rx = sp.x + sp.nx * halfW;
      const rz = sp.z + sp.nz * halfW;

      roadPositions.push(lx, sp.y + 0.02, lz, rx, sp.y + 0.02, rz);
      roadUvs.push(0, vCoord, 1, vCoord);

      // Outer curb edges (left outer, left inner, right inner, right outer)
      const lox = sp.x - sp.nx * (halfW + curbW);
      const loz = sp.z - sp.nz * (halfW + curbW);
      const rox = sp.x + sp.nx * (halfW + curbW);
      const roz = sp.z + sp.nz * (halfW + curbW);

      curbPositions.push(
        lox, sp.y + 0.09, loz,
        lx, sp.y + 0.03, lz,
        rx, sp.y + 0.03, rz,
        rox, sp.y + 0.09, roz
      );
      const curbV = (i / n) * (this.track.length / 5);
      curbUvs.push(0, curbV, 1, curbV, 0, curbV, 1, curbV);

      // Low-poly side guard rails (vertical strips)
      const rHeight = 0.85;
      railPositions.push(
        lox, sp.y + 0.05, loz,
        lox, sp.y + rHeight, loz,
        rox, sp.y + 0.05, roz,
        rox, sp.y + rHeight, roz
      );

      if (i < n) {
        const base = i * 2;
        roadIndices.push(base, base + 1, base + 2, base + 1, base + 3, base + 2);

        const cBase = i * 4;
        // Left curb quad
        curbIndices.push(cBase, cBase + 1, cBase + 4, cBase + 1, cBase + 5, cBase + 4);
        // Right curb quad
        curbIndices.push(cBase + 2, cBase + 3, cBase + 6, cBase + 3, cBase + 7, cBase + 6);

        // Left & right guard rail quads
        railIndices.push(cBase, cBase + 1, cBase + 4, cBase + 1, cBase + 5, cBase + 4);
        railIndices.push(cBase + 2, cBase + 6, cBase + 3, cBase + 3, cBase + 6, cBase + 7);
      }
    }

    const roadGeo = this.trackGeo(new THREE.BufferGeometry());
    roadGeo.setAttribute('position', new THREE.Float32BufferAttribute(roadPositions, 3));
    roadGeo.setAttribute('uv', new THREE.Float32BufferAttribute(roadUvs, 2));
    roadGeo.setIndex(roadIndices);
    roadGeo.computeVertexNormals();

    const kind = this.track.theme.sceneryKind;
    const roadRoughness = kind === 'gridway' ? 0.36 : kind === 'harbor' ? 0.48 : 0.64;
    const roadMetalness = kind === 'gridway' ? 0.30 : kind === 'harbor' ? 0.22 : 0.14;

    const roadMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: this.createAsphaltTexture(),
        roughness: roadRoughness,
        metalness: roadMetalness
      })
    );
    const roadMesh = new THREE.Mesh(roadGeo, roadMat);
    roadMesh.castShadow = false;
    roadMesh.receiveShadow = true;
    this.group.add(roadMesh);

    const curbGeo = this.trackGeo(new THREE.BufferGeometry());
    curbGeo.setAttribute('position', new THREE.Float32BufferAttribute(curbPositions, 3));
    curbGeo.setAttribute('uv', new THREE.Float32BufferAttribute(curbUvs, 2));
    curbGeo.setIndex(curbIndices);
    curbGeo.computeVertexNormals();

    const curbMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: this.createCurbTexture(),
        roughness: 0.65,
        metalness: 0.1
      })
    );
    const curbMesh = new THREE.Mesh(curbGeo, curbMat);
    curbMesh.castShadow = false;
    curbMesh.receiveShadow = true;
    this.group.add(curbMesh);

    const railGeo = this.trackGeo(new THREE.BufferGeometry());
    railGeo.setAttribute('position', new THREE.Float32BufferAttribute(railPositions, 3));
    railGeo.setIndex(railIndices);
    railGeo.computeVertexNormals();

    const railMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#2d3544',
        roughness: 0.5,
        metalness: 0.4,
        side: THREE.DoubleSide
      })
    );
    const railMesh = new THREE.Mesh(railGeo, railMat);
    railMesh.castShadow = false;
    this.group.add(railMesh);
  }

  private buildStartGantry(): void {
    const start = sampleTrackAtS(this.track, 0);
    const yaw = Math.atan2(start.tx, start.tz);

    const gantryGroup = new THREE.Group();
    gantryGroup.position.set(start.x, start.y, start.z);
    gantryGroup.rotation.y = yaw;

    // Checkered line on road
    const checkCanvas = document.createElement('canvas');
    checkCanvas.width = 256;
    checkCanvas.height = 64;
    const ctx = checkCanvas.getContext('2d')!;
    const sq = 16;
    for (let y = 0; y < 64; y += sq) {
      for (let x = 0; x < 256; x += sq) {
        ctx.fillStyle = ((x / sq + y / sq) % 2 === 0) ? '#E8E9F4' : '#12151C';
        ctx.fillRect(x, y, sq, sq);
      }
    }
    const checkTex = this.trackTex(new THREE.CanvasTexture(checkCanvas));
    checkTex.colorSpace = THREE.SRGBColorSpace;
    const lineGeo = this.trackGeo(new THREE.PlaneGeometry(this.track.width, 3.2));
    lineGeo.rotateX(-Math.PI / 2);
    const lineMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: checkTex,
        roughness: 0.6,
        polygonOffset: true,
        polygonOffsetFactor: -1
      })
    );
    const lineMesh = new THREE.Mesh(lineGeo, lineMat);
    lineMesh.position.y = 0.05;
    lineMesh.castShadow = false;
    lineMesh.receiveShadow = true;
    gantryGroup.add(lineMesh);

    // Gantry pillars & crossbar
    const pillarGeo = this.trackGeo(new THREE.BoxGeometry(1.1, 8.2, 1.4));
    const pillarMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: '#1b202a', metalness: 0.5, roughness: 0.4 })
    );
    const halfW = this.track.width * 0.5 + 1.0;

    const leftPillar = new THREE.Mesh(pillarGeo, pillarMat);
    leftPillar.position.set(-halfW, 4.1, 0);
    leftPillar.castShadow = false;
    gantryGroup.add(leftPillar);

    const rightPillar = new THREE.Mesh(pillarGeo, pillarMat);
    rightPillar.position.set(halfW, 4.1, 0);
    rightPillar.castShadow = false;
    gantryGroup.add(rightPillar);

    const barGeo = this.trackGeo(new THREE.BoxGeometry(this.track.width + 3.2, 1.5, 1.4));
    const barMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#1b202a',
        emissive: this.track.theme.accentHex,
        emissiveIntensity: 0.45,
        metalness: 0.4,
        roughness: 0.35
      })
    );
    const bar = new THREE.Mesh(barGeo, barMat);
    bar.position.set(0, 8.0, 0);
    bar.castShadow = false;
    gantryGroup.add(bar);

    this.group.add(gantryGroup);
  }

  private buildStartingGridBoxes(): void {
    const gridTex = this.createGridBoxTexture();
    const gridGeo = this.trackGeo(new THREE.PlaneGeometry(2.65, 4.8));
    gridGeo.rotateX(-Math.PI / 2);
    const gridMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: gridTex,
        transparent: true,
        roughness: 0.65,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -2
      })
    );

    // Paint 6 staggered starting grid slots matching shared/physics.ts createInitialVehicleState
    for (let slot = 0; slot < 6; slot++) {
      const row = Math.floor(slot / 2);
      const col = slot % 2 === 0 ? -1 : 1;
      const startS = this.track.length - 12 - row * 7.5;
      const sp = sampleTrackAtS(this.track, startS);
      const lateral = col * 5.2;

      const mesh = new THREE.Mesh(gridGeo, gridMat);
      mesh.position.set(sp.x + sp.nx * lateral, sp.y + 0.045, sp.z + sp.nz * lateral);
      mesh.rotation.order = 'YXZ';
      mesh.rotation.y = Math.atan2(sp.tx, sp.tz);
      mesh.rotation.x = -sp.slope;
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      this.group.add(mesh);
    }
  }

  private buildRamps(): void {
    const rampTex = this.createChevronTexture('#E5A93C', '#242934');
    const rampMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: rampTex,
        emissive: '#E5A93C',
        emissiveIntensity: 0.18,
        roughness: 0.55
      })
    );

    const halfW = this.track.width * 0.5;
    for (const ramp of this.track.ramps) {
      const spStart = sampleTrackAtS(this.track, ramp.sStart);
      const spEnd = sampleTrackAtS(this.track, ramp.sEnd);
      const uMid = (ramp.uMin + ramp.uMax) * 0.5;
      const rampWidth = (ramp.uMax - ramp.uMin) * halfW;

      const sx = spStart.x + spStart.nx * (uMid * halfW);
      const sz = spStart.z + spStart.nz * (uMid * halfW);
      const ex = spEnd.x + spEnd.nx * (uMid * halfW);
      const ez = spEnd.z + spEnd.nz * (uMid * halfW);

      const length = Math.hypot(ex - sx, ez - sz);
      const yaw = Math.atan2(ex - sx, ez - sz);
      const angle = Math.atan2(ramp.height, length);

      // Wedge geometry: box tilted up to height
      const geo = this.trackGeo(new THREE.BoxGeometry(rampWidth, 0.35, length));
      const mesh = new THREE.Mesh(geo, rampMat);
      mesh.position.set((sx + ex) * 0.5, (spStart.y + spEnd.y) * 0.5 + ramp.height * 0.5, (sz + ez) * 0.5);
      mesh.rotation.order = 'YXZ';
      mesh.rotation.y = yaw;
      mesh.rotation.x = -angle;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.group.add(mesh);
    }
  }

  private buildBoostPads(): void {
    const padTex = this.createChevronTexture('#38BDF8', '#152030');
    const padMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: padTex,
        emissive: '#38BDF8',
        emissiveIntensity: 0.85,
        roughness: 0.3
      })
    );
    const halfW = this.track.width * 0.5;

    for (const pad of this.track.boostPads) {
      const spStart = sampleTrackAtS(this.track, pad.sStart);
      const spEnd = sampleTrackAtS(this.track, pad.sEnd);
      const uMid = (pad.uMin + pad.uMax) * 0.5;
      const padW = (pad.uMax - pad.uMin) * halfW;

      const sx = spStart.x + spStart.nx * (uMid * halfW);
      const sz = spStart.z + spStart.nz * (uMid * halfW);
      const ex = spEnd.x + spEnd.nx * (uMid * halfW);
      const ez = spEnd.z + spEnd.nz * (uMid * halfW);
      const len = Math.hypot(ex - sx, ez - sz);

      const geo = this.trackGeo(new THREE.PlaneGeometry(padW, len));
      geo.rotateX(-Math.PI / 2);
      const mesh = new THREE.Mesh(geo, padMat);
      mesh.position.set((sx + ex) * 0.5, (spStart.y + spEnd.y) * 0.5 + 0.08, (sz + ez) * 0.5);
      mesh.rotation.y = Math.atan2(ex - sx, ez - sz);
      mesh.castShadow = false;
      this.group.add(mesh);
    }
  }

  private buildInstancedArches(quality: QualityPreset): void {
    const step = quality === 'low' ? 20 : 12;
    const samples = this.track.samples;
    const halfW = this.track.width * 0.5;

    const archIndices: number[] = [];
    for (let i = 0; i < samples.length; i += step) {
      // Avoid overlapping the start/finish gantry and starting grid zone
      if (i < 6 || i > samples.length - 8) continue;
      archIndices.push(i);
    }
    if (archIndices.length === 0) return;

    const frameMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#1b202b',
        roughness: 0.45,
        metalness: 0.55
      })
    );
    const glowMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#1b202b',
        emissive: this.track.theme.accentHex,
        emissiveIntensity: 1.75,
        roughness: 0.25
      })
    );

    const pillarGeo = this.trackGeo(new THREE.BoxGeometry(0.46, 7.6, 0.56));
    const beamGeo = this.trackGeo(new THREE.BoxGeometry(this.track.width + 3.6, 0.44, 0.62));
    const glowGeo = this.trackGeo(new THREE.BoxGeometry(this.track.width + 2.4, 0.16, 0.70));

    const pillars = new THREE.InstancedMesh(pillarGeo, frameMat, archIndices.length * 2);
    const beams = new THREE.InstancedMesh(beamGeo, frameMat, archIndices.length);
    const glowBars = new THREE.InstancedMesh(glowGeo, glowMat, archIndices.length);

    pillars.castShadow = false;
    beams.castShadow = false;
    glowBars.castShadow = false;

    const dummy = new THREE.Object3D();
    const lateralDist = halfW + 2.1;

    let pIdx = 0;
    for (let a = 0; a < archIndices.length; a++) {
      const sp = samples[archIndices[a]];
      const yaw = Math.atan2(sp.tx, sp.tz);

      for (const side of [-1, 1]) {
        dummy.position.set(
          sp.x + sp.nx * side * lateralDist,
          sp.y + 3.8,
          sp.z + sp.nz * side * lateralDist
        );
        dummy.rotation.set(0, yaw, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        pillars.setMatrixAt(pIdx++, dummy.matrix);
      }

      dummy.position.set(sp.x, sp.y + 7.45, sp.z);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      beams.setMatrixAt(a, dummy.matrix);

      dummy.position.set(sp.x, sp.y + 7.18, sp.z);
      dummy.updateMatrix();
      glowBars.setMatrixAt(a, dummy.matrix);
    }

    pillars.instanceMatrix.needsUpdate = true;
    beams.instanceMatrix.needsUpdate = true;
    glowBars.instanceMatrix.needsUpdate = true;

    this.group.add(pillars, beams, glowBars);
  }

  private buildCheckpointBeacons(): void {
    const cpCount = Math.max(1, this.track.checkpoints);
    const halfW = this.track.width * 0.5;
    const totalInstances = cpCount * 2;

    const baseGeo = this.trackGeo(new THREE.BoxGeometry(0.42, 1.35, 0.42));
    const baseMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#202634',
        roughness: 0.4,
        metalness: 0.55
      })
    );

    const finGeo = this.trackGeo(new THREE.BoxGeometry(0.14, 4.4, 0.22));
    const finMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: this.track.theme.accentHex,
        transparent: true,
        opacity: 0.34,
        blending: THREE.AdditiveBlending,
        depthWrite: false
      })
    );

    const bases = new THREE.InstancedMesh(baseGeo, baseMat, totalInstances);
    const fins = new THREE.InstancedMesh(finGeo, finMat, totalInstances);
    bases.castShadow = false;
    fins.castShadow = false;

    const dummy = new THREE.Object3D();
    let idx = 0;

    for (let k = 0; k < cpCount; k++) {
      const s = (k / cpCount) * this.track.length;
      const sp = sampleTrackAtS(this.track, s);
      const yaw = Math.atan2(sp.tx, sp.tz);
      // Slight extra offset at k=0 so beacons sit cleanly outside the start gantry pillars
      const lateralDist = k === 0 ? halfW + 2.35 : halfW + 1.95;

      for (const side of [-1, 1]) {
        const bx = sp.x + sp.nx * side * lateralDist;
        const bz = sp.z + sp.nz * side * lateralDist;

        dummy.position.set(bx, sp.y + 0.68, bz);
        dummy.rotation.set(0, yaw, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        bases.setMatrixAt(idx, dummy.matrix);

        dummy.position.set(bx, sp.y + 3.4, bz);
        dummy.updateMatrix();
        fins.setMatrixAt(idx, dummy.matrix);
        idx++;
      }
    }

    bases.instanceMatrix.needsUpdate = true;
    fins.instanceMatrix.needsUpdate = true;
    this.group.add(bases, fins);
  }

  private buildInstancedScenery(quality: QualityPreset): void {
    const step = quality === 'low' ? 8 : quality === 'medium' ? 4 : 3;
    const samples = this.track.samples;
    const halfW = this.track.width * 0.5;

    // 1. Trackside Light Pylons (InstancedMesh)
    const pylonIndices: number[] = [];
    for (let i = 0; i < samples.length; i += step) {
      pylonIndices.push(i);
    }

    const pylonGeo = this.trackGeo(new THREE.BoxGeometry(0.45, 5.2, 0.45));
    const pylonMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#2c3340',
        emissive: this.track.theme.accentHex,
        emissiveIntensity: 0.22,
        roughness: 0.45
      })
    );
    const pylons = new THREE.InstancedMesh(pylonGeo, pylonMat, pylonIndices.length * 2);
    pylons.castShadow = false;
    const dummy = new THREE.Object3D();

    let pIdx = 0;
    for (const i of pylonIndices) {
      const sp = samples[i];
      for (const side of [-1, 1]) {
        const dist = halfW + 3.0;
        dummy.position.set(sp.x + sp.nx * side * dist, sp.y + 2.5, sp.z + sp.nz * side * dist);
        dummy.rotation.set(0, Math.atan2(sp.tx, sp.tz), 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        pylons.setMatrixAt(pIdx++, dummy.matrix);
      }
    }
    pylons.instanceMatrix.needsUpdate = true;
    this.group.add(pylons);

    // 2. Real 3D-modeled GLB world scenery (GPU-instanced per model asset)
    this.buildRealWorldScenery(quality);
  }

  private isSafePropSpot(px: number, pz: number, minClearance: number): boolean {
    const minSq = minClearance * minClearance;
    const samples = this.track.samples;
    for (let i = 0; i < samples.length; i += 2) {
      const sp = samples[i];
      const dx = px - sp.x;
      const dz = pz - sp.z;
      if (dx * dx + dz * dz < minSq) return false;
    }
    return true;
  }

  private buildRealWorldScenery(quality: QualityPreset): void {
    const samples = this.track.samples;
    const halfW = this.track.width * 0.5;
    const densityScale = quality === 'low' ? 0.5 : quality === 'medium' ? 0.78 : 1.0;
    const kind = this.track.theme.sceneryKind;
    const dummy = new THREE.Object3D();

    const makeMatrix = (
      x: number,
      y: number,
      z: number,
      yaw: number,
      scale = 1
    ): THREE.Matrix4 => {
      dummy.position.set(x, y, z);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.setScalar(scale);
      dummy.updateMatrix();
      return dummy.matrix.clone();
    };

    const batches: PropPlacementBatch[] = [];
    const addBatch = (url: string, targetHeight: number) => {
      const b: PropPlacementBatch = { url, targetHeight, transforms: [] };
      batches.push(b);
      return b;
    };

    // Paddock tents & pit garages flanking Start/Finish straight
    const tentsBatch = addBatch('/models/env/decoration-tents.glb', 6.5);
    const garageBatch = addBatch('/models/env/building-garage.glb', 9.5);
    for (const sFrac of [0.95, 0.985, 0.02]) {
      const sp = sampleTrackAtS(this.track, sFrac * this.track.length);
      const yaw = Math.atan2(sp.tx, sp.tz);
      for (const side of [-1, 1]) {
        const dist = halfW + 10.5;
        const px = sp.x + sp.nx * side * dist;
        const pz = sp.z + sp.nz * side * dist;
        if (this.isSafePropSpot(px, pz, halfW + 6.5)) {
          if (sFrac === 0.985) {
            garageBatch.transforms.push(makeMatrix(px, sp.y - 0.35, pz, yaw + (side === 1 ? -Math.PI / 2 : Math.PI / 2)));
          } else {
            tentsBatch.transforms.push(makeMatrix(px, sp.y - 0.35, pz, yaw + (side === 1 ? -Math.PI / 2 : Math.PI / 2)));
          }
        }
      }
    }

    if (kind === 'gridway') {
      // Midnight Gridway: Dense Downtown Street-Racing Skyline
      const bSpecs = [
        { batch: addBatch('/models/env/office-tower.glb', 26), clearance: halfW + 11 },
        { batch: addBatch('/models/env/hotel.glb', 21), clearance: halfW + 10 },
        { batch: addBatch('/models/env/shopping.glb', 15), clearance: halfW + 11 },
        { batch: addBatch('/models/env/building-small-a.glb', 12), clearance: halfW + 9 },
        { batch: addBatch('/models/env/building-small-b.glb', 14), clearance: halfW + 9 },
        { batch: addBatch('/models/env/building-small-c.glb', 16), clearance: halfW + 9 },
        { batch: addBatch('/models/env/building-small-d.glb', 13), clearance: halfW + 9 }
      ];
      const treesBatch = addBatch('/models/env/grass-trees.glb', 7);

      const count = Math.round(52 * densityScale);
      for (let i = 0; i < count; i++) {
        const sIdx = Math.floor(((i + 0.5) / count) * samples.length) % samples.length;
        const sp = samples[sIdx];
        const yaw = Math.atan2(sp.tx, sp.tz);
        const side = i % 2 === 0 ? 1 : -1;
        const spec = bSpecs[i % bSpecs.length];
        const dist = halfW + 16 + ((i * 11) % 18);
        const px = sp.x + sp.nx * side * dist;
        const pz = sp.z + sp.nz * side * dist;
        if (this.isSafePropSpot(px, pz, spec.clearance)) {
          const s = 0.85 + ((i * 17) % 5) * 0.1;
          spec.batch.transforms.push(makeMatrix(px, -0.35, pz, yaw + (side === 1 ? -Math.PI / 2 : Math.PI / 2), s));
        }

        const treeDist = halfW + 9.5;
        const tx = sp.x - sp.nx * side * treeDist;
        const tz = sp.z - sp.nz * side * treeDist;
        if (i % 2 === 0 && this.isSafePropSpot(tx, tz, halfW + 6.5)) {
          treesBatch.transforms.push(makeMatrix(tx, -0.35, tz, (i * 1.3) % Math.PI));
        }
      }
    } else if (kind === 'canyon') {
      // Apex Canyon: Dense Alpine Pines, Forest Clusters & Summit Wind Turbines
      const pineBatch = addBatch('/models/env/alpine-pine.glb', 14);
      const tallTreeBatch = addBatch('/models/env/grass-trees-tall.glb', 11);
      const forestBatch = addBatch('/models/env/decoration-forest.glb', 12);
      const turbineBatch = addBatch('/models/env/wind-turbine.glb', 26);

      const count = Math.round(64 * densityScale);
      for (let i = 0; i < count; i++) {
        const sIdx = Math.floor(((i + 0.3) / count) * samples.length) % samples.length;
        const sp = samples[sIdx];
        const side = i % 2 === 0 ? 1 : -1;
        const dist = halfW + 13 + ((i * 13) % 26);
        const px = sp.x + sp.nx * side * dist;
        const pz = sp.z + sp.nz * side * dist;
        if (!this.isSafePropSpot(px, pz, halfW + 8)) continue;

        const rot = (i * 0.9) % (Math.PI * 2);
        const scale = 0.85 + ((i * 23) % 6) * 0.12;
        if (i % 9 === 0) {
          turbineBatch.transforms.push(makeMatrix(px, sp.y - 0.35, pz, rot, 1));
        } else if (i % 3 === 0) {
          forestBatch.transforms.push(makeMatrix(px, sp.y - 0.35, pz, rot, scale));
        } else if (i % 2 === 0) {
          pineBatch.transforms.push(makeMatrix(px, sp.y - 0.35, pz, rot, scale));
        } else {
          tallTreeBatch.transforms.push(makeMatrix(px, sp.y - 0.35, pz, rot, scale));
        }
      }
    } else {
      // Sunset Harbor: Coastal Wind Turbines, Hotels, Harbor Boats & Forest Clusters
      const turbineBatch = addBatch('/models/env/wind-turbine.glb', 27);
      const hotelBatch = addBatch('/models/env/hotel.glb', 20);
      const smallABatch = addBatch('/models/env/building-small-a.glb', 12);
      const smallCBatch = addBatch('/models/env/building-small-c.glb', 15);
      const forestBatch = addBatch('/models/env/decoration-forest.glb', 11);
      const boatBatch = addBatch('/models/env/harbor-boat.glb', 5.5);

      const count = Math.round(52 * densityScale);
      for (let i = 0; i < count; i++) {
        const sIdx = Math.floor(((i + 0.4) / count) * samples.length) % samples.length;
        const sp = samples[sIdx];
        const yaw = Math.atan2(sp.tx, sp.tz);
        const side = i % 2 === 0 ? 1 : -1;
        const dist = halfW + 15 + ((i * 17) % 24);
        const px = sp.x + sp.nx * side * dist;
        const pz = sp.z + sp.nz * side * dist;
        if (!this.isSafePropSpot(px, pz, halfW + 9.5)) continue;

        if (i % 8 === 0) {
          turbineBatch.transforms.push(makeMatrix(px, -0.35, pz, yaw, 1));
        } else if (i % 7 === 0) {
          boatBatch.transforms.push(makeMatrix(px, -0.35, pz, yaw + 0.4, 1.2));
        } else if (i % 5 === 0) {
          hotelBatch.transforms.push(makeMatrix(px, -0.35, pz, yaw + (side === 1 ? -Math.PI / 2 : Math.PI / 2)));
        } else if (i % 3 === 0) {
          smallABatch.transforms.push(makeMatrix(px, -0.35, pz, yaw + (side === 1 ? -Math.PI / 2 : Math.PI / 2)));
        } else if (i % 2 === 0) {
          smallCBatch.transforms.push(makeMatrix(px, -0.35, pz, yaw + (side === 1 ? -Math.PI / 2 : Math.PI / 2)));
        } else {
          forestBatch.transforms.push(makeMatrix(px, -0.35, pz, (i * 1.1) % Math.PI));
        }
      }
    }

    for (const batch of batches) {
      if (batch.transforms.length === 0) continue;
      void sharedAssetLoader.loadDracoModel(batch.url).then((scene) => {
        if (!scene || this.disposed) return;
        const instanced = buildInstancedGltfProp(scene, batch.transforms, batch.targetHeight);
        this.group.add(instanced.group);
        this.asyncDisposables.push(() => {
          this.group.remove(instanced.group);
          instanced.dispose();
        });
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const fn of this.asyncDisposables) fn();
    this.asyncDisposables = [];
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    for (const t of this.textures) t.dispose();
    this.geometries = [];
    this.materials = [];
    this.textures = [];
  }
}
