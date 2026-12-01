import * as THREE from 'three';
import {
  sampleTrackAtS,
  type QualityPreset,
  type TrackGeometryData
} from '@apexline/shared';

export class TrackBuilder {
  public readonly group = new THREE.Group();
  private geometries: THREE.BufferGeometry[] = [];
  private materials: THREE.Material[] = [];
  private textures: THREE.Texture[] = [];

  constructor(
    private track: TrackGeometryData,
    quality: QualityPreset
  ) {
    this.buildEnvironment();
    this.buildRoadAndCurbs();
    this.buildStartGantry();
    this.buildRamps();
    this.buildBoostPads();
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
    canvas.width = 256;
    canvas.height = 256;
    const ctx = canvas.getContext('2d')!;

    ctx.fillStyle = this.track.theme.roadHex;
    ctx.fillRect(0, 0, 256, 256);

    // Subtle aggregate grain
    for (let i = 0; i < 1800; i++) {
      const x = Math.random() * 256;
      const y = Math.random() * 256;
      const alpha = Math.random() * 0.08;
      ctx.fillStyle = `rgba(232,233,244,${alpha.toFixed(3)})`;
      ctx.fillRect(x, y, 2, 2);
    }

    // Crisp shoulder edge lines
    ctx.fillStyle = 'rgba(232,233,244,0.45)';
    ctx.fillRect(10, 0, 5, 256);
    ctx.fillRect(241, 0, 5, 256);

    // Center dashed lane line
    ctx.fillStyle = this.track.theme.accentHex;
    ctx.globalAlpha = 0.72;
    ctx.fillRect(125, 20, 6, 92);
    ctx.fillRect(125, 148, 6, 92);
    ctx.globalAlpha = 1;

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

  private buildEnvironment(): void {
    const groundGeo = this.trackGeo(new THREE.PlaneGeometry(1200, 1200));
    groundGeo.rotateX(-Math.PI / 2);
    const groundMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: this.track.theme.groundHex,
        roughness: 0.95,
        metalness: 0.05
      })
    );
    const ground = new THREE.Mesh(groundGeo, groundMat);
    ground.position.y = -0.35;
    ground.receiveShadow = true;
    this.group.add(ground);

    // Subtle spatial reference grid for speed sensation
    const grid = new THREE.GridHelper(960, 48, 0x2c3444, 0x1e2430);
    grid.position.y = -0.25;
    this.group.add(grid);
  }

  private buildRoadAndCurbs(): void {
    const samples = this.track.samples;
    const n = samples.length;
    const halfW = this.track.width * 0.5;
    const curbW = 1.35;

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

    const roadMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: this.createAsphaltTexture(),
        roughness: 0.78,
        metalness: 0.12
      })
    );
    const roadMesh = new THREE.Mesh(roadGeo, roadMat);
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
      new THREE.MeshStandardMaterial({ map: checkTex, roughness: 0.6 })
    );
    const lineMesh = new THREE.Mesh(lineGeo, lineMat);
    lineMesh.position.y = 0.05;
    gantryGroup.add(lineMesh);

    // Gantry pillars & crossbar
    const pillarGeo = this.trackGeo(new THREE.BoxGeometry(1.1, 8.2, 1.4));
    const pillarMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: '#1b202a', metalness: 0.5, roughness: 0.4 })
    );
    const halfW = this.track.width * 0.5 + 1.0;

    const leftPillar = new THREE.Mesh(pillarGeo, pillarMat);
    leftPillar.position.set(-halfW, 4.1, 0);
    leftPillar.castShadow = true;
    gantryGroup.add(leftPillar);

    const rightPillar = new THREE.Mesh(pillarGeo, pillarMat);
    rightPillar.position.set(halfW, 4.1, 0);
    rightPillar.castShadow = true;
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
    bar.castShadow = true;
    gantryGroup.add(bar);

    this.group.add(gantryGroup);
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
        emissiveIntensity: 0.6,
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
      this.group.add(mesh);
    }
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
    const dummy = new THREE.Object3D();

    let pIdx = 0;
    for (const i of pylonIndices) {
      const sp = samples[i];
      for (const side of [-1, 1]) {
        const dist = halfW + 2.4;
        dummy.position.set(sp.x + sp.nx * side * dist, sp.y + 2.5, sp.z + sp.nz * side * dist);
        dummy.rotation.set(0, Math.atan2(sp.tx, sp.tz), 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        pylons.setMatrixAt(pIdx++, dummy.matrix);
      }
    }
    pylons.instanceMatrix.needsUpdate = true;
    this.group.add(pylons);

    // 2. Stylized Monoliths / Cliffs / Towers outside the track (InstancedMesh)
    const propCount = quality === 'low' ? 28 : quality === 'medium' ? 54 : 80;
    const propGeo =
      this.track.theme.sceneryKind === 'canyon'
        ? this.trackGeo(new THREE.ConeGeometry(8, 22, 5))
        : this.trackGeo(new THREE.BoxGeometry(10, 26, 10));
    const propMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: this.track.theme.sceneryKind === 'canyon' ? '#3a302c' : '#1b212e',
        roughness: 0.85,
        metalness: 0.1
      })
    );
    const props = new THREE.InstancedMesh(propGeo, propMat, propCount);
    props.castShadow = false;

    for (let i = 0; i < propCount; i++) {
      const sp = samples[Math.floor((i / propCount) * samples.length)];
      const side = i % 2 === 0 ? 1 : -1;
      const dist = halfW + 24 + ((i * 19) % 45);
      const hScale = 0.65 + ((i * 37) % 100) / 70;
      dummy.position.set(sp.x + sp.nx * side * dist, sp.y + 11 * hScale - 2, sp.z + sp.nz * side * dist);
      dummy.rotation.set(0, (i * 0.7) % Math.PI, 0);
      dummy.scale.set(0.8 + (i % 3) * 0.3, hScale, 0.8 + (i % 2) * 0.4);
      dummy.updateMatrix();
      props.setMatrixAt(i, dummy.matrix);
    }
    props.instanceMatrix.needsUpdate = true;
    this.group.add(props);
  }

  dispose(): void {
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    for (const t of this.textures) t.dispose();
    this.geometries = [];
    this.materials = [];
    this.textures = [];
  }
}
