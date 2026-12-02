import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import {
  sampleTrackAtS,
  type QualityPreset,
  type TrackGeometryData
} from '@apexline/shared';
import { sharedAssetLoader } from './AssetLoader.js';
import { buildInstancedGltfProp } from './GltfInstancer.js';
import { buildTrackRings, ringAtS, TrackProximityGrid, type TrackRing } from './world/TrackRings.js';
import { TextureLibrary, canvasTexture, createNoiseCanvas, makeRng, type PbrSetName } from './world/TextureLibrary.js';
import {
  buildRoadsideTerrain,
  GROUND_Y,
  SLOT_CLIFF,
  SLOT_SLOPE,
  SLOT_VERGE,
  type TerrainBuildResult
} from './world/RoadsideTerrain.js';
import { atmosphereFor, buildFarField, type Atmosphere } from './world/FarField.js';

interface PropPlacementBatch {
  url: string;
  targetHeight: number;
  transforms: THREE.Matrix4[];
}

const CURB_W = 1.65;
const BILLBOARD_ART_URL = '/art/billboards.webp';

export class TrackBuilder {
  public readonly group = new THREE.Group();
  private geometries: THREE.BufferGeometry[] = [];
  private materials: THREE.Material[] = [];
  private textures: THREE.Texture[] = [];
  private asyncDisposables: Array<() => void> = [];
  private startLights: THREE.InstancedMesh | null = null;
  private disposed = false;

  private readonly quality: QualityPreset;
  private readonly kind: 'harbor' | 'canyon' | 'gridway';
  private readonly halfW: number;
  private readonly rings: TrackRing[];
  private readonly ringLength: number;
  /** Rings per shared track sample. */
  private readonly ringSub: number;
  private readonly grid: TrackProximityGrid;
  private readonly texLib: TextureLibrary;
  private readonly atmo: Atmosphere;
  private terrain: TerrainBuildResult | null = null;
  private terrainMats: Array<THREE.MeshStandardMaterial | null> = [null, null, null];

  private readonly onAddedToScene = (): void => {
    const parent = this.group.parent;
    if (!parent || !(parent as THREE.Scene).isScene) return;
    const fog = (parent as THREE.Scene).fog;
    if (fog instanceof THREE.FogExp2) {
      fog.color.copy(this.atmo.fogColor);
      fog.density = this.atmo.fogDensity;
    } else if (fog instanceof THREE.Fog) {
      fog.color.copy(this.atmo.fogColor);
    }
  };

  constructor(
    private track: TrackGeometryData,
    quality: QualityPreset
  ) {
    this.quality = quality;
    this.kind = track.theme.sceneryKind;
    this.halfW = track.width * 0.5;
    this.ringSub = quality === 'high' ? 3 : 2;
    const built = buildTrackRings(track, this.ringSub);
    this.rings = built.rings;
    this.ringLength = built.length;
    this.grid = new TrackProximityGrid(this.rings);
    this.texLib = new TextureLibrary(quality);
    this.atmo = atmosphereFor(this.kind);
    this.group.addEventListener('added', this.onAddedToScene);

    this.buildFarField();
    this.buildGround();
    this.buildTerrain();
    this.buildRoad();
    this.buildLaneMarkings();
    this.buildCurbs();
    this.buildBarriers();
    this.buildStartGantry();
    this.buildStartingGridBoxes();
    this.buildRamps();
    this.buildBoostPads();
    this.buildInstancedArches(quality);
    this.buildCornerChevrons();
    this.buildCheckpointBeacons();
    this.buildBillboards();
    this.buildLamps(quality);
    this.buildRocks(quality);
    this.buildRealWorldScenery(quality);
  }

  /** Number of draw-call-producing objects currently in the group (debug / perf reporting). */
  countDrawables(): number {
    let n = 0;
    this.group.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh || (o as THREE.Sprite).isSprite) {
        n += Array.isArray(m.material) ? m.material.length : 1;
      }
    });
    return n;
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

  private ringIndexForSample(sampleIdx: number): number {
    return (sampleIdx * this.ringSub) % this.rings.length;
  }

  /** Merge geometries (disposing the inputs) and add a single mesh. */
  private addMerged(
    geos: THREE.BufferGeometry[],
    mat: THREE.Material,
    opts: { castShadow?: boolean; receiveShadow?: boolean; parent?: THREE.Object3D } = {}
  ): THREE.Mesh | null {
    if (geos.length === 0) return null;
    const merged = geos.length === 1 ? geos[0] : mergeGeometries(geos, false);
    if (geos.length > 1) for (const g of geos) g.dispose();
    if (!merged) return null;
    this.trackGeo(merged);
    merged.computeBoundingSphere();
    const mesh = new THREE.Mesh(merged, mat);
    mesh.castShadow = opts.castShadow ?? false;
    mesh.receiveShadow = opts.receiveShadow ?? false;
    (opts.parent ?? this.group).add(mesh);
    return mesh;
  }

  private placedClone(geo: THREE.BufferGeometry, m: THREE.Matrix4): THREE.BufferGeometry {
    return geo.clone().applyMatrix4(m);
  }

  // ---------------------------------------------------------------------------------------------
  // Materials
  // ---------------------------------------------------------------------------------------------

  private fallbackNoise: THREE.CanvasTexture | null = null;

  /** Shared grayscale detail texture so un-textured fallbacks are never flat colour. */
  private getFallbackNoise(): THREE.CanvasTexture {
    if (!this.fallbackNoise) {
      this.fallbackNoise = this.trackTex(
        canvasTexture(createNoiseCanvas(256, 777, { octaves: 5, basePeriod: 4, contrast: 1.5, bias: 0.05, speckle: 0.12 }), true)
      );
    }
    return this.fallbackNoise;
  }

  private makeSurfaceMaterial(
    set: PbrSetName | null,
    fallbackHex: string,
    pbrHex: string,
    roughness: number,
    importance: 'hero' | 'terrain' = 'terrain',
    normalScale = 1
  ): THREE.MeshStandardMaterial {
    const mat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: fallbackHex,
        map: this.getFallbackNoise(),
        roughness,
        metalness: 0
      })
    );
    if (set) {
      this.texLib.bind(mat, set, {
        pbrColor: pbrHex,
        normalScale,
        channels: this.texLib.channelsFor(importance)
      });
    }
    return mat;
  }

  // ---------------------------------------------------------------------------------------------
  // Far field, ground, terrain
  // ---------------------------------------------------------------------------------------------

  private buildFarField(): void {
    const objs = buildFarField(this.track, this.quality, this.atmo, {
      geo: (g) => this.trackGeo(g),
      mat: (m) => this.trackMat(m),
      tex: (t) => this.trackTex(t)
    });
    for (const o of objs) this.group.add(o);
  }

  private buildGround(): void {
    const kind = this.kind;
    const size = 2600;
    const groundGeo = this.trackGeo(new THREE.PlaneGeometry(size, size));
    groundGeo.rotateX(-Math.PI / 2);
    let mat: THREE.MeshStandardMaterial;
    if (kind === 'canyon') {
      // Valley floor: grass, UVs in 12 m tiles
      const uv = groundGeo.getAttribute('uv');
      for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * (size / 12), uv.getY(i) * (size / 12));
      uv.needsUpdate = true;
      mat = this.makeSurfaceMaterial('grass', '#44502c', '#7f8a64', 1);
      mat.envMapIntensity = 0.35;
    } else {
      const tex = this.createGroundTexture();
      tex.repeat.set(size / 50, size / 50);
      mat = this.trackMat(
        new THREE.MeshStandardMaterial(
          kind === 'harbor'
            ? { color: '#ffffff', map: tex, roughness: 0.1, metalness: 0.55, envMapIntensity: 1.1 }
            : { color: '#ffffff', map: tex, roughness: 0.32, metalness: 0.3, envMapIntensity: 0.9 }
        )
      );
    }
    const ground = new THREE.Mesh(groundGeo, mat);
    ground.position.set(0, GROUND_Y, -215);
    ground.receiveShadow = this.quality !== 'low';
    this.group.add(ground);
  }

  private buildTerrain(): void {
    const kind = this.kind;
    // Texture tile sizes in metres per slot (verge, slope, cliff)
    const tiles: [number, number, number] = kind === 'gridway' ? [5, 4, 8] : kind === 'harbor' ? [6, 5, 8] : [6, 6, 10];
    const terrain = buildRoadsideTerrain({
      rings: this.rings,
      length: this.ringLength,
      halfW: this.halfW,
      curbW: CURB_W,
      kind,
      grid: this.grid,
      tile: tiles
    });
    this.terrain = terrain;

    let vergeMat: THREE.MeshStandardMaterial;
    let slopeMat: THREE.MeshStandardMaterial;
    if (kind === 'harbor') {
      vergeMat = this.makeSurfaceMaterial('sand', '#9c8466', '#d8c8b2', 0.95);
      slopeMat = this.makeSurfaceMaterial('rock', '#5a5660', '#a8a4ae', 0.9, 'terrain', 1.2);
    } else if (kind === 'gridway') {
      // Wet concrete sidewalks & retaining walls (asphalt maps, lighter tint, lower roughness)
      vergeMat = this.makeSurfaceMaterial('asphalt', '#2c303a', '#8a909e', 0.55, 'terrain', 0.8);
      vergeMat.envMapIntensity = 1.0;
      slopeMat = vergeMat;
    } else {
      vergeMat = this.makeSurfaceMaterial('grass', '#4a562f', '#8e9870', 1);
      slopeMat = vergeMat;
    }
    const cliffMat = this.makeSurfaceMaterial('rock', '#6a5a4e', '#c4b2a2', 0.92, 'terrain', 1.4);
    cliffMat.envMapIntensity = 0.5;
    this.terrainMats = [vergeMat, slopeMat, cliffMat];

    const receive = this.quality !== 'low';
    const g = terrain.geometries;
    const vergeGeos: THREE.BufferGeometry[] = [];
    if (g[SLOT_VERGE]) vergeGeos.push(g[SLOT_VERGE]!);
    if (slopeMat === vergeMat && g[SLOT_SLOPE]) vergeGeos.push(g[SLOT_SLOPE]!);
    this.addMerged(vergeGeos, vergeMat, { receiveShadow: receive });
    if (slopeMat !== vergeMat && g[SLOT_SLOPE]) this.addMerged([g[SLOT_SLOPE]!], slopeMat, { receiveShadow: receive });
    if (g[SLOT_CLIFF]) this.addMerged([g[SLOT_CLIFF]!], cliffMat, { receiveShadow: receive });
  }

  // ---------------------------------------------------------------------------------------------
  // Road surface
  // ---------------------------------------------------------------------------------------------

  private buildRoad(): void {
    const rings = this.rings;
    const n = rings.length;
    const halfW = this.halfW;
    const tile = 7;
    const kind = this.kind;
    const cols = 3; // left, centre, right (centre lets the camber crown catch light)

    const pos: number[] = [];
    const uv: number[] = [];
    const uv1: number[] = [];
    const idx: number[] = [];
    for (let i = 0; i <= n; i++) {
      const r = rings[i % n];
      const s = i === n ? this.ringLength : r.s;
      for (let c = 0; c < cols; c++) {
        const t = c / (cols - 1); // 0..1 left->right
        const d = -halfW + t * 2 * halfW;
        const crown = 0.025 * (1 - Math.abs(t * 2 - 1));
        pos.push(r.x + r.nx * d, r.y + 0.02 + crown, r.z + r.nz * d);
        uv.push((d + halfW) / tile, s / tile);
        uv1.push(t, s / 7);
      }
      if (i < n) {
        for (let c = 0; c < cols - 1; c++) {
          const a = i * cols + c;
          const b = a + 1;
          const cc = a + cols;
          const d2 = cc + 1;
          idx.push(a, b, cc, b, d2, cc);
        }
      }
    }
    const geo = this.trackGeo(new THREE.BufferGeometry());
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setAttribute('uv1', new THREE.Float32BufferAttribute(uv1, 2));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    geo.computeBoundingSphere();

    const fallbackMap = this.trackTex(
      canvasTexture(createNoiseCanvas(256, 1337, { octaves: 5, basePeriod: 8, contrast: 0.7, speckle: 0.35 }), true)
    );
    const fallbackRough = this.trackTex(
      canvasTexture(createNoiseCanvas(256, 4242, { octaves: 4, basePeriod: 4, contrast: 1.4, bias: 0.1, speckle: 0.2 }), false)
    );
    const puddleTex = this.trackTex(
      canvasTexture(createNoiseCanvas(256, 9001, { octaves: 4, basePeriod: 3, contrast: 1.8 }), false)
    );

    const roughness = kind === 'gridway' ? 0.62 : kind === 'harbor' ? 0.78 : 0.9;
    const puddleAmount = this.quality === 'low' ? 0 : kind === 'gridway' ? 0.4 : kind === 'harbor' ? 0.22 : 0.1;
    const mat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: kind === 'gridway' ? '#2a2d35' : '#3a3d45',
        map: fallbackMap,
        roughnessMap: fallbackRough,
        roughness,
        metalness: 0,
        envMapIntensity: kind === 'gridway' ? 1.3 : kind === 'harbor' ? 1.0 : 0.7
      })
    );
    if (kind !== 'canyon') {
      const emissiveTex = this.createRoadEmissiveTexture();
      emissiveTex.channel = 1;
      mat.emissive.set('#ffffff');
      mat.emissiveMap = emissiveTex;
      mat.emissiveIntensity = kind === 'gridway' ? 0.3 : 0.14;
    }
    this.texLib.bind(mat, 'asphalt', {
      pbrColor: kind === 'gridway' ? '#5c606c' : kind === 'harbor' ? '#7c7c84' : '#8c8a88',
      normalScale: 0.9,
      channels: this.texLib.channelsFor('hero')
    });

    if (puddleAmount > 0) {
      const normalChunk = THREE.ShaderChunk.normal_fragment_maps.replace(
        'mapN.xy *= normalScale;',
        'mapN.xy *= normalScale * ( 1.0 - 0.9 * puddleMask );'
      );
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.puddleMap = { value: puddleTex };
        shader.uniforms.puddleAmount = { value: puddleAmount };
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', '#include <common>\nuniform sampler2D puddleMap;\nuniform float puddleAmount;')
          .replace(
            '#include <map_fragment>',
            [
              'float puddleN = texture2D( puddleMap, vRoughnessMapUv * 0.17 ).r;',
              'float puddleMask = smoothstep( 1.0 - puddleAmount - 0.07, 1.0 - puddleAmount + 0.07, puddleN );',
              '#include <map_fragment>',
              'diffuseColor.rgb *= mix( 1.0, 0.55, puddleMask );'
            ].join('\n')
          )
          .replace(
            '#include <roughnessmap_fragment>',
            '#include <roughnessmap_fragment>\nroughnessFactor = mix( roughnessFactor, 0.035, puddleMask );'
          )
          .replace('#include <normal_fragment_maps>', normalChunk);
      };
      mat.customProgramCacheKey = () => `apex-wet-road-${puddleAmount}`;
    }

    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    this.group.add(mesh);
  }

  /** Painted lane lines as thin strips above the asphalt (one draw call, vertex coloured). */
  private buildLaneMarkings(): void {
    const halfW = this.halfW;
    const L = this.ringLength;
    const pos: number[] = [];
    const col: number[] = [];
    const idx: number[] = [];
    const tmp: TrackRing = { x: 0, y: 0, z: 0, tx: 0, tz: 1, nx: -1, nz: 0, s: 0 };
    const step = this.ringLength / this.rings.length;

    const strip = (s0: number, s1: number, dCenter: number, width: number, color: THREE.Color) => {
      const segs = Math.max(1, Math.ceil((s1 - s0) / step));
      const base = pos.length / 3;
      for (let k = 0; k <= segs; k++) {
        const s = s0 + ((s1 - s0) * k) / segs;
        const r = ringAtS(this.rings, L, s, tmp);
        const crownT = 1 - Math.abs(dCenter / halfW);
        const y = r.y + 0.02 + 0.025 * crownT + 0.018;
        for (const off of [-width / 2, width / 2]) {
          const d = dCenter + off;
          pos.push(r.x + r.nx * d, y, r.z + r.nz * d);
          col.push(color.r, color.g, color.b);
        }
        if (k < segs) {
          const a = base + k * 2;
          idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
        }
      }
    };

    const white = new THREE.Color('#d9dce4');
    const dim = new THREE.Color('#b9bcc6');
    const accent = new THREE.Color(this.track.theme.accentHex).multiplyScalar(0.9);
    const startGap = 6; // keep the chequered start line clean
    // Solid edge lines
    for (const side of [-1, 1]) strip(startGap, L - startGap, side * (halfW - 0.75), 0.3, white);
    // Double centre line
    for (const side of [-1, 1]) strip(startGap, L - startGap, side * 0.24, 0.13, accent);
    // Dashed lane dividers (3 m on / 6 m off)
    for (const side of [-1, 1]) {
      for (let s = startGap + 4; s < L - 30; s += 9) strip(s, s + 3, side * halfW * 0.5, 0.16, dim);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    const mat = this.trackMat(
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.42,
        metalness: 0,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -4
      })
    );
    this.addMerged([geo], mat, { receiveShadow: true });
  }

  private buildCurbs(): void {
    const rings = this.rings;
    const n = rings.length;
    const halfW = this.halfW;
    const pos: number[] = [];
    const uv: number[] = [];
    const idx: number[] = [];
    // Cross profile from road edge outward: (lateral offset, height)
    const profile: Array<[number, number]> = [
      [0, 0.03],
      [0.25, 0.1],
      [CURB_W - 0.25, 0.12],
      [CURB_W, 0.05]
    ];
    const cols = profile.length;
    for (const side of [-1, 1]) {
      const base = pos.length / 3;
      for (let i = 0; i <= n; i++) {
        const r = rings[i % n];
        const v = (i === n ? this.ringLength : r.s) / 5;
        for (let k = 0; k < cols; k++) {
          const [d, h] = profile[k];
          const lat = side * (halfW + d);
          pos.push(r.x + r.nx * lat, r.y + h, r.z + r.nz * lat);
          uv.push(k / (cols - 1), v);
        }
        if (i < n) {
          for (let k = 0; k < cols - 1; k++) {
            const a = base + i * cols + k;
            const b = a + 1;
            const c = a + cols;
            const d = c + 1;
            if (side > 0) idx.push(a, b, c, b, d, c);
            else idx.push(a, c, b, b, c, d);
          }
        }
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    const mat = this.trackMat(
      new THREE.MeshStandardMaterial({ map: this.createCurbTexture(), roughness: 0.38, metalness: 0, envMapIntensity: 0.9 })
    );
    this.addMerged([geo], mat, { receiveShadow: true });
  }

  /** Extruded concrete jersey barriers (harbor/gridway) or Armco W-beam + posts (canyon). */
  private buildBarriers(): void {
    const rings = this.rings;
    const n = rings.length;
    const e0 = this.halfW + CURB_W;
    const kind = this.kind;

    const extrude = (profile: Array<[number, number]>, closed: boolean, tileU: number) => {
      const pos: number[] = [];
      const uv: number[] = [];
      const idx: number[] = [];
      const cols = profile.length;
      for (const side of [-1, 1]) {
        const base = pos.length / 3;
        for (let i = 0; i <= n; i++) {
          const r = rings[i % n];
          const v = (i === n ? this.ringLength : r.s) / tileU;
          let acc = 0;
          for (let k = 0; k < cols; k++) {
            const [d, h] = profile[k];
            if (k > 0) acc += Math.hypot(d - profile[k - 1][0], h - profile[k - 1][1]);
            const lat = side * (e0 + d);
            pos.push(r.x + r.nx * lat, r.y + h, r.z + r.nz * lat);
            uv.push(acc / tileU, v);
          }
          if (i < n) {
            for (let k = 0; k < cols - 1; k++) {
              const a = base + i * cols + k;
              const b = a + 1;
              const c = a + cols;
              const d = c + 1;
              if (side > 0) idx.push(a, b, c, b, d, c);
              else idx.push(a, c, b, b, c, d);
            }
          }
        }
      }
      void closed;
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      geo.setIndex(idx);
      geo.computeVertexNormals();
      return geo;
    };

    if (kind === 'canyon') {
      // Galvanised W-beam guardrail facing the road
      const beam = extrude(
        [
          [0.3, 0.42],
          [0.2, 0.5],
          [0.3, 0.6],
          [0.2, 0.7],
          [0.3, 0.8]
        ],
        false,
        4
      );
      const beamMat = this.trackMat(
        new THREE.MeshStandardMaterial({
          color: '#a7afb8',
          map: this.getFallbackNoise(),
          roughness: 0.38,
          metalness: 0.85,
          side: THREE.DoubleSide
        })
      );
      this.addMerged([beam], beamMat);

      const postGeo = this.trackGeo(new THREE.BoxGeometry(0.12, 0.85, 0.14));
      const spacing = 4;
      const count = Math.floor(this.ringLength / spacing);
      const posts = new THREE.InstancedMesh(postGeo, beamMat, count * 2);
      const dummy = new THREE.Object3D();
      const tmp: TrackRing = { x: 0, y: 0, z: 0, tx: 0, tz: 1, nx: -1, nz: 0, s: 0 };
      let k = 0;
      for (let i = 0; i < count; i++) {
        const r = ringAtS(this.rings, this.ringLength, i * spacing, tmp);
        for (const side of [-1, 1]) {
          const lat = side * (e0 + 0.38);
          dummy.position.set(r.x + r.nx * lat, r.y + 0.42, r.z + r.nz * lat);
          dummy.rotation.set(0, Math.atan2(r.tx, r.tz), 0);
          dummy.updateMatrix();
          posts.setMatrixAt(k++, dummy.matrix);
        }
      }
      posts.instanceMatrix.needsUpdate = true;
      posts.computeBoundingSphere();
      this.group.add(posts);
      return;
    }

    // Jersey barrier cross-section (lateral offset beyond curb, height)
    const jersey = extrude(
      [
        [0.05, 0.0],
        [0.1, 0.08],
        [0.2, 0.32],
        [0.26, 0.95],
        [0.44, 0.98],
        [0.5, 0.32],
        [0.6, 0.08],
        [0.66, 0.0]
      ],
      true,
      3
    );
    const concreteMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: kind === 'gridway' ? '#454b58' : '#b0aaa0',
        map: this.getFallbackNoise(),
        roughness: kind === 'gridway' ? 0.55 : 0.85,
        metalness: 0
      })
    );
    this.addMerged([jersey], concreteMat, { receiveShadow: this.quality !== 'low' });

    // Thin LED / reflector strip on the road-facing barrier face
    const stripProfile: Array<[number, number]> = [
      [0.226, 0.66],
      [0.234, 0.74]
    ];
    const strip = extrude(stripProfile, false, 3);
    const stripHex = kind === 'gridway' ? this.track.theme.accentHex : '#FFB347';
    const stripMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        color: new THREE.Color(stripHex).multiplyScalar(kind === 'gridway' ? 2.2 : 1.1),
        toneMapped: false,
        side: THREE.DoubleSide,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -2
      })
    );
    this.addMerged([strip], stripMat);
  }

  // ---------------------------------------------------------------------------------------------
  // Start / finish furniture
  // ---------------------------------------------------------------------------------------------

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
        ctx.fillStyle = (x / sq + y / sq) % 2 === 0 ? '#E8E9F4' : '#12151C';
        ctx.fillRect(x, y, sq, sq);
      }
    }
    const checkTex = this.trackTex(new THREE.CanvasTexture(checkCanvas));
    checkTex.colorSpace = THREE.SRGBColorSpace;
    checkTex.anisotropy = 4;
    const lineGeo = this.trackGeo(new THREE.PlaneGeometry(this.track.width, 3.2));
    lineGeo.rotateX(-Math.PI / 2);
    const lineMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: checkTex,
        roughness: 0.45,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -4
      })
    );
    const lineMesh = new THREE.Mesh(lineGeo, lineMat);
    lineMesh.position.y = 0.1;
    lineMesh.receiveShadow = true;
    gantryGroup.add(lineMesh);

    // Structural frame: pillars + crossbar + light pod housings merged into one draw
    const frameMat = this.trackMat(
      new THREE.MeshStandardMaterial({ color: '#181d27', metalness: 0.55, roughness: 0.38 })
    );
    const halfW = this.track.width * 0.5 + 1.0;
    const frameParts: THREE.BufferGeometry[] = [];
    const m = new THREE.Matrix4();
    for (const x of [-halfW, halfW]) {
      frameParts.push(new THREE.BoxGeometry(1.1, 8.2, 1.4).applyMatrix4(m.makeTranslation(x, 4.1, 0)));
    }
    frameParts.push(new THREE.BoxGeometry(this.track.width + 3.2, 1.55, 1.4).applyMatrix4(m.makeTranslation(0, 8.0, 0)));
    const podXs = [-3.4, -1.7, 0, 1.7, 3.4];
    for (const podX of podXs) {
      frameParts.push(new THREE.BoxGeometry(0.62, 0.52, 0.84).applyMatrix4(m.makeTranslation(podX, 6.96, 0)));
    }
    this.addMerged(frameParts, frameMat, { parent: gantryGroup });

    // Banner (front + back faces merged)
    const bannerTex = this.createStartBannerTexture();
    const bannerMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: bannerTex,
        emissive: '#ffffff',
        emissiveMap: bannerTex,
        emissiveIntensity: 1.4,
        roughness: 0.25,
        metalness: 0.1,
        toneMapped: false
      })
    );
    const front = new THREE.PlaneGeometry(this.track.width + 2.2, 1.28).applyMatrix4(m.makeTranslation(0, 8.0, 0.72));
    const back = new THREE.PlaneGeometry(this.track.width + 2.2, 1.28)
      .applyMatrix4(new THREE.Matrix4().makeRotationY(Math.PI))
      .applyMatrix4(m.makeTranslation(0, 8.0, -0.72));
    this.addMerged([front, back], bannerMat, { parent: gantryGroup });

    // 5 start lights: one instanced draw, per-instance HDR colour drives the bloom
    const bulbGeo = this.trackGeo(new THREE.SphereGeometry(0.21, 12, 10));
    const bulbMat = this.trackMat(new THREE.MeshBasicMaterial({ color: '#ffffff', toneMapped: false }));
    const bulbs = new THREE.InstancedMesh(bulbGeo, bulbMat, podXs.length);
    const dummy = new THREE.Object3D();
    podXs.forEach((podX, i) => {
      dummy.position.set(podX, 6.96, 0);
      dummy.scale.set(1, 1, 2.2);
      dummy.updateMatrix();
      bulbs.setMatrixAt(i, dummy.matrix);
      bulbs.setColorAt(i, new THREE.Color('#FF2A4B'));
    });
    bulbs.instanceMatrix.needsUpdate = true;
    gantryGroup.add(bulbs);
    this.startLights = bulbs;

    this.setStartLights('idle');
    this.group.add(gantryGroup);
  }

  setStartLights(mode: 'idle' | 3 | 2 | 1 | 0): void {
    const bulbs = this.startLights;
    if (!bulbs) return;
    const c = new THREE.Color();
    for (let i = 0; i < bulbs.count; i++) {
      let intensity: number;
      if (mode === 0) {
        c.set('#34D399');
        intensity = 3.4;
      } else {
        c.set('#FF2A4B');
        if (mode === 'idle') intensity = 0.35;
        else if (mode === 3) intensity = i < 2 ? 3.0 : 0.18;
        else if (mode === 2) intensity = i < 4 ? 3.0 : 0.18;
        else intensity = 3.2;
      }
      bulbs.setColorAt(i, c.multiplyScalar(intensity));
    }
    if (bulbs.instanceColor) bulbs.instanceColor.needsUpdate = true;
  }

  private buildStartingGridBoxes(): void {
    const gridTex = this.createGridBoxTexture();
    const gridGeo = this.trackGeo(new THREE.PlaneGeometry(2.65, 4.8));
    gridGeo.rotateX(-Math.PI / 2);
    const gridMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: gridTex,
        transparent: true,
        roughness: 0.5,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -3,
        polygonOffsetUnits: -6
      })
    );
    const boxes = new THREE.InstancedMesh(gridGeo, gridMat, 6);
    const dummy = new THREE.Object3D();
    dummy.rotation.order = 'YXZ';
    for (let slot = 0; slot < 6; slot++) {
      const row = Math.floor(slot / 2);
      const col = slot % 2 === 0 ? -1 : 1;
      const sp = sampleTrackAtS(this.track, this.track.length - 12 - row * 7.5);
      const lateral = col * 5.2;
      dummy.position.set(sp.x + sp.nx * lateral, sp.y + 0.1, sp.z + sp.nz * lateral);
      dummy.rotation.y = Math.atan2(sp.tx, sp.tz);
      dummy.rotation.x = -sp.slope;
      dummy.updateMatrix();
      boxes.setMatrixAt(slot, dummy.matrix);
    }
    boxes.instanceMatrix.needsUpdate = true;
    boxes.computeBoundingSphere();
    boxes.receiveShadow = true;
    this.group.add(boxes);
  }

  private buildRamps(): void {
    if (this.track.ramps.length === 0) return;
    const rampTex = this.createChevronTexture('#E5A93C', '#242934');
    const wedgeMat = this.trackMat(new THREE.MeshStandardMaterial({ color: '#1E2430', roughness: 0.5, metalness: 0.55 }));
    const rampMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: rampTex,
        emissive: '#E5A93C',
        emissiveMap: rampTex,
        emissiveIntensity: 0.24,
        roughness: 0.5,
        polygonOffset: true,
        polygonOffsetFactor: -1
      })
    );
    const amberStripMat = this.trackMat(new THREE.MeshBasicMaterial({ color: new THREE.Color('#FFB347').multiplyScalar(2.1), toneMapped: false }));
    const cyanStripMat = this.trackMat(new THREE.MeshBasicMaterial({ color: new THREE.Color('#2EE8FF').multiplyScalar(2.1), toneMapped: false }));

    const wedges: THREE.BufferGeometry[] = [];
    const decks: THREE.BufferGeometry[] = [];
    const amber: THREE.BufferGeometry[] = [];
    const cyan: THREE.BufferGeometry[] = [];
    const halfW = this.halfW;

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
      const roadPitch = Math.atan2(spEnd.y - spStart.y, length);

      const root = new THREE.Object3D();
      root.position.set(sx, spStart.y + 0.02, sz);
      root.rotation.order = 'YXZ';
      root.rotation.y = yaw;
      root.rotation.x = -roadPitch;
      root.updateMatrixWorld(true);
      const local = (pos: THREE.Vector3, rotX = 0) =>
        new THREE.Matrix4().multiplyMatrices(
          root.matrixWorld,
          new THREE.Matrix4().compose(pos, new THREE.Quaternion().setFromEuler(new THREE.Euler(rotX, 0, 0)), new THREE.Vector3(1, 1, 1))
        );

      const shape = new THREE.Shape();
      shape.moveTo(0, 0);
      shape.lineTo(length, 0);
      shape.lineTo(length, ramp.height);
      shape.closePath();
      const wedgeGeo = new THREE.ExtrudeGeometry(shape, { depth: rampWidth, bevelEnabled: false });
      wedgeGeo.translate(0, 0, -rampWidth * 0.5);
      wedgeGeo.rotateY(-Math.PI / 2);
      wedgeGeo.applyMatrix4(root.matrixWorld);
      wedgeGeo.computeVertexNormals();
      wedges.push(wedgeGeo);

      const slopeLen = Math.hypot(length, ramp.height);
      const slopeAngle = Math.atan2(ramp.height, length);
      const deck = new THREE.PlaneGeometry(Math.max(0.5, rampWidth - 0.34), slopeLen);
      deck.rotateX(-Math.PI / 2);
      deck.rotateY(Math.PI);
      deck.applyMatrix4(local(new THREE.Vector3(0, ramp.height * 0.5 + 0.02, length * 0.5), -slopeAngle));
      decks.push(deck);

      const edgeOffset = Math.max(0.25, rampWidth * 0.5 - 0.08);
      const stripBase = new THREE.BoxGeometry(0.14, 0.1, slopeLen);
      amber.push(this.placedClone(stripBase, local(new THREE.Vector3(-edgeOffset, ramp.height * 0.5 + 0.05, length * 0.5), -slopeAngle)));
      cyan.push(this.placedClone(stripBase, local(new THREE.Vector3(edgeOffset, ramp.height * 0.5 + 0.05, length * 0.5), -slopeAngle)));
      stripBase.dispose();
    }

    this.addMerged(wedges, wedgeMat, { castShadow: this.quality !== 'low', receiveShadow: true });
    this.addMerged(decks, rampMat, { receiveShadow: true });
    this.addMerged(amber, amberStripMat);
    this.addMerged(cyan, cyanStripMat);
  }

  private buildBoostPads(): void {
    if (this.track.boostPads.length === 0) return;
    const padTex = this.createChevronTexture('#38BDF8', '#152030');
    const padMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: padTex,
        emissive: '#38BDF8',
        emissiveMap: padTex,
        // Keep the chevrons readable: high emissive blew out into a solid cyan slab under bloom
        emissiveIntensity: 0.32,
        transparent: true,
        opacity: 0.9,
        roughness: 0.3,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -4
      })
    );
    const halfW = this.halfW;
    const geos: THREE.BufferGeometry[] = [];
    const m = new THREE.Matrix4();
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
      const g = new THREE.PlaneGeometry(padW, len);
      g.rotateX(-Math.PI / 2);
      g.rotateY(Math.atan2(ex - sx, ez - sz));
      g.applyMatrix4(m.makeTranslation((sx + ex) * 0.5, (spStart.y + spEnd.y) * 0.5 + 0.1, (sz + ez) * 0.5));
      geos.push(g);
    }
    this.addMerged(geos, padMat);
  }

  // ---------------------------------------------------------------------------------------------
  // Track-side furniture (all instanced)
  // ---------------------------------------------------------------------------------------------

  private buildInstancedArches(quality: QualityPreset): void {
    const step = quality === 'low' ? 18 : 11;
    const samples = this.track.samples;
    const halfW = this.halfW;
    const kind = this.kind;
    const primaryHex = kind === 'gridway' ? '#2EE8FF' : kind === 'harbor' ? '#FFB347' : '#FFA94D';
    const secondaryHex = kind === 'gridway' ? '#FF3B9A' : kind === 'harbor' ? '#FF5E7E' : '#EAF6FF';

    const archIndices: number[] = [];
    for (let i = 0; i < samples.length; i += step) {
      if (i < 6 || i > samples.length - 8) continue;
      archIndices.push(i);
    }
    if (archIndices.length === 0) return;

    const frameMat = this.trackMat(new THREE.MeshStandardMaterial({ color: '#171c26', roughness: 0.42, metalness: 0.62 }));
    const primaryGlowMat = this.trackMat(
      new THREE.MeshBasicMaterial({ color: new THREE.Color(primaryHex).multiplyScalar(2.2), toneMapped: false })
    );
    const secondaryGlowMat = this.trackMat(
      new THREE.MeshBasicMaterial({ color: new THREE.Color(secondaryHex).multiplyScalar(2.2), toneMapped: false })
    );
    const poolMat = this.trackMat(
      new THREE.MeshBasicMaterial({
        map: this.createArchPoolTexture(primaryHex, secondaryHex),
        transparent: true,
        opacity: 0.36,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        toneMapped: false
      })
    );

    // Arch-local geometry (local +Z = travel direction, local -X = track right-normal)
    const spanW = this.track.width + 4.4;
    const lateralDist = halfW + 2.2;
    const tubeLateral = halfW + 1.75;
    const topQuarter = spanW * 0.22;
    const tilt = (x: number, y: number, rz: number) =>
      new THREE.Matrix4().compose(
        new THREE.Vector3(x, y, 0),
        new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, rz)),
        new THREE.Vector3(1, 1, 1)
      );
    const frameParts: THREE.BufferGeometry[] = [];
    const primParts: THREE.BufferGeometry[] = [];
    const secParts: THREE.BufferGeometry[] = [];
    for (const side of [-1, 1]) {
      frameParts.push(new THREE.BoxGeometry(0.55, 8.6, 0.72).applyMatrix4(tilt(-side * lateralDist, 4.3, side * 0.14)));
      const inner = new THREE.BoxGeometry(0.26, 6.2, 0.32).applyMatrix4(tilt(-side * tubeLateral, 4.0, side * 0.14));
      const outer = new THREE.BoxGeometry(0.26, 6.2, 0.32).applyMatrix4(tilt(-side * (tubeLateral + 0.55), 4.1, side * 0.14));
      if (side === -1) {
        primParts.push(inner);
        secParts.push(outer);
      } else {
        secParts.push(inner);
        primParts.push(outer);
      }
    }
    frameParts.push(new THREE.BoxGeometry(spanW, 0.52, 0.78).applyMatrix4(tilt(0, 8.35, 0)));
    primParts.push(new THREE.BoxGeometry(spanW * 0.42, 0.26, 0.34).applyMatrix4(tilt(topQuarter, 7.85, 0.16)));
    secParts.push(new THREE.BoxGeometry(spanW * 0.42, 0.26, 0.34).applyMatrix4(tilt(-topQuarter, 7.85, -0.16)));

    const mergeLocal = (parts: THREE.BufferGeometry[]) => {
      const g = mergeGeometries(parts, false);
      for (const p of parts) p.dispose();
      return g ? this.trackGeo(g) : null;
    };
    const frameGeo = mergeLocal(frameParts);
    const primGeo = mergeLocal(primParts);
    const secGeo = mergeLocal(secParts);
    const poolGeo = this.trackGeo(new THREE.PlaneGeometry(this.track.width + 1.5, 11));
    poolGeo.rotateX(-Math.PI / 2);

    const count = archIndices.length;
    const meshes: THREE.InstancedMesh[] = [];
    if (frameGeo) meshes.push(new THREE.InstancedMesh(frameGeo, frameMat, count));
    if (primGeo) meshes.push(new THREE.InstancedMesh(primGeo, primaryGlowMat, count));
    if (secGeo) meshes.push(new THREE.InstancedMesh(secGeo, secondaryGlowMat, count));
    const pools = new THREE.InstancedMesh(poolGeo, poolMat, count);

    const mtx = new THREE.Matrix4();
    const rotY = new THREE.Matrix4();
    const rotX = new THREE.Matrix4();
    for (let a = 0; a < count; a++) {
      const sp = samples[archIndices[a]];
      const yaw = Math.atan2(sp.tx, sp.tz);
      rotY.makeRotationY(yaw);
      mtx.copy(rotY).setPosition(sp.x, sp.y, sp.z);
      for (const im of meshes) im.setMatrixAt(a, mtx);
      rotX.makeRotationX(-sp.slope);
      mtx.multiplyMatrices(rotY, rotX).setPosition(sp.x, sp.y + 0.1, sp.z);
      pools.setMatrixAt(a, mtx);
    }
    for (const im of [...meshes, pools]) {
      im.instanceMatrix.needsUpdate = true;
      im.computeBoundingSphere();
      this.group.add(im);
    }
  }

  private buildCornerChevrons(): void {
    const samples = this.track.samples;
    const n = samples.length;
    const halfW = this.halfW;
    const placements: Array<{ sp: (typeof samples)[number]; side: number; yaw: number }> = [];
    for (let i = 0; i < n; i += 2) {
      const prev = samples[(i - 2 + n) % n];
      const sp = samples[i];
      const next = samples[(i + 2) % n];
      const cross = prev.tx * next.tz - prev.tz * next.tx;
      if (Math.abs(cross) <= 0.055) continue;
      placements.push({ sp, side: cross > 0 ? -1 : 1, yaw: Math.atan2(sp.tx, sp.tz) });
    }
    if (placements.length === 0) return;

    const chevronTex = this.createCornerChevronTexture();
    const signMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: chevronTex,
        emissive: '#ffffff',
        emissiveMap: chevronTex,
        emissiveIntensity: 1.05,
        roughness: 0.35,
        toneMapped: false
      })
    );
    // Sign board + its post merged in sign-local space; post uses a dark strip of the sign texture border
    const signGeo = this.trackGeo(new THREE.BoxGeometry(2.8, 1.45, 0.16));
    const postMat = this.trackMat(new THREE.MeshStandardMaterial({ color: '#1b202b', roughness: 0.55, metalness: 0.45 }));
    const postGeo = this.trackGeo(new THREE.BoxGeometry(0.16, 1.9, 0.16));

    const signs = new THREE.InstancedMesh(signGeo, signMat, placements.length);
    const posts = new THREE.InstancedMesh(postGeo, postMat, placements.length);
    const dummy = new THREE.Object3D();
    const lateral = halfW + CURB_W + 1.6; // behind the barrier

    for (let k = 0; k < placements.length; k++) {
      const { sp, side, yaw } = placements[k];
      const sx = sp.x + sp.nx * side * lateral;
      const sz = sp.z + sp.nz * side * lateral;
      const faceYaw = yaw + (side > 0 ? -0.32 : 0.32);
      dummy.position.set(sx, sp.y + 1.95, sz);
      dummy.rotation.set(0, faceYaw, 0);
      dummy.scale.set(side < 0 ? -1 : 1, 1, 1);
      dummy.updateMatrix();
      signs.setMatrixAt(k, dummy.matrix);
      dummy.position.set(sx, sp.y + 0.95, sz);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      posts.setMatrixAt(k, dummy.matrix);
    }
    for (const im of [signs, posts]) {
      im.instanceMatrix.needsUpdate = true;
      im.computeBoundingSphere();
    }
    this.group.add(signs, posts);
  }

  private buildCheckpointBeacons(): void {
    const cpCount = Math.max(1, this.track.checkpoints);
    const halfW = this.halfW;
    const total = cpCount * 2;
    const baseGeo = this.trackGeo(new THREE.BoxGeometry(0.42, 1.35, 0.42));
    const baseMat = this.trackMat(new THREE.MeshStandardMaterial({ color: '#202634', roughness: 0.4, metalness: 0.55 }));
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
    const bases = new THREE.InstancedMesh(baseGeo, baseMat, total);
    const fins = new THREE.InstancedMesh(finGeo, finMat, total);
    const dummy = new THREE.Object3D();
    let idx = 0;
    for (let k = 0; k < cpCount; k++) {
      const sp = sampleTrackAtS(this.track, (k / cpCount) * this.track.length);
      const yaw = Math.atan2(sp.tx, sp.tz);
      const lateralDist = halfW + CURB_W + (k === 0 ? 1.4 : 1.1);
      for (const side of [-1, 1]) {
        const bx = sp.x + sp.nx * side * lateralDist;
        const bz = sp.z + sp.nz * side * lateralDist;
        dummy.position.set(bx, sp.y + 0.68, bz);
        dummy.rotation.set(0, yaw, 0);
        dummy.updateMatrix();
        bases.setMatrixAt(idx, dummy.matrix);
        dummy.position.set(bx, sp.y + 3.4, bz);
        dummy.updateMatrix();
        fins.setMatrixAt(idx, dummy.matrix);
        idx++;
      }
    }
    for (const im of [bases, fins]) {
      im.instanceMatrix.needsUpdate = true;
      im.computeBoundingSphere();
    }
    this.group.add(bases, fins);
  }

  /** Portrait poster billboards using the shared billboard art atlas (VOLTRUSH | APEXGRIP). */
  private buildBillboards(): void {
    const samples = this.track.samples;
    const n = samples.length;
    if (n < 20) return;
    const halfW = this.halfW;
    const kind = this.kind;
    const lateral = halfW + CURB_W + 4.2;
    const minSampleGap = Math.max(4, Math.floor(n / (kind === 'canyon' ? 10 : 18)));
    const maxBoards = kind === 'canyon' ? 8 : this.quality === 'low' ? 10 : 16;
    const outer = this.terrain?.outerSide ?? 1;

    const placements: Array<{ px: number; py: number; pz: number; faceYaw: number }> = [];
    const picked: number[] = [];
    const tryCollect = (maxCross: number) => {
      for (let i = 8; i < n - 10; i += 2) {
        if (placements.length >= maxBoards) break;
        if (picked.some((p) => Math.abs(p - i) < minSampleGap)) continue;
        const prev = samples[(i - 2 + n) % n];
        const sp = samples[i];
        const next = samples[(i + 2) % n];
        const cross = prev.tx * next.tz - prev.tz * next.tx;
        if (Math.abs(cross) > maxCross) continue;
        // Canyon: never on the cliff side
        const side = kind === 'canyon' ? -outer : placements.length % 2 === 0 ? 1 : -1;
        const px = sp.x + sp.nx * side * lateral;
        const pz = sp.z + sp.nz * side * lateral;
        if (!this.grid.isClear(px, pz, halfW + CURB_W + 2.5)) continue;
        const ringIdx = this.ringIndexForSample(i);
        const y = this.terrain ? this.terrain.surfaceAt(ringIdx, side, lateral).y : sp.y;
        placements.push({ px, py: y, pz, faceYaw: Math.atan2(sp.tx, sp.tz) + side * 0.3 });
        picked.push(i);
      }
    };
    tryCollect(0.05);
    if (placements.length < maxBoards * 0.6) tryCollect(0.12);
    if (placements.length === 0) return;

    const emissiveIntensity = kind === 'gridway' ? 0.95 : kind === 'harbor' ? 0.32 : 0.22;
    const fallbackA = this.createBillboardTexture('VOLTRUSH', 'ENERGY // ZERO SUGAR', '#2EE8FF', '#FF3B9A');
    const fallbackB = this.createBillboardTexture('APEXGRIP', 'TYRES // WET GRIP', '#FFB347', '#2EE8FF');
    const mkMat = (tex: THREE.Texture) =>
      this.trackMat(
        new THREE.MeshStandardMaterial({
          map: tex,
          emissive: '#ffffff',
          emissiveMap: tex,
          emissiveIntensity,
          roughness: 0.35,
          metalness: 0.05
        })
      );
    const matA = mkMat(fallbackA);
    const matB = mkMat(fallbackB);

    new THREE.TextureLoader().load(
      BILLBOARD_ART_URL,
      (atlas) => {
        if (this.disposed) {
          atlas.dispose();
          return;
        }
        atlas.colorSpace = THREE.SRGBColorSpace;
        atlas.anisotropy = 4;
        atlas.repeat.set(0.5, 1);
        atlas.offset.set(0, 0);
        const right = atlas.clone();
        right.offset.set(0.5, 0);
        right.needsUpdate = true;
        this.trackTex(atlas);
        this.trackTex(right);
        for (const [mat, tex] of [
          [matA, atlas],
          [matB, right]
        ] as const) {
          mat.map = tex;
          mat.emissiveMap = tex;
          mat.needsUpdate = true;
        }
      },
      undefined,
      () => {
        /* keep procedural posters */
      }
    );

    // Each poster is ~688x768 (portrait)
    const boardW = 4.3;
    const boardH = boardW * (768 / 688);
    const boardGeo = this.trackGeo(new THREE.BoxGeometry(boardW, boardH, 0.22));
    const frameMat = this.trackMat(new THREE.MeshStandardMaterial({ color: '#141922', roughness: 0.5, metalness: 0.6 }));
    // Frame: two legs + header rail merged in board-local space
    const legH = 2.6;
    const fm = new THREE.Matrix4();
    const frameGeo = mergeGeometries(
      [
        new THREE.BoxGeometry(0.22, legH + boardH, 0.22).applyMatrix4(fm.makeTranslation(-boardW * 0.42, (legH + boardH) / 2, -0.2)),
        new THREE.BoxGeometry(0.22, legH + boardH, 0.22).applyMatrix4(fm.makeTranslation(boardW * 0.42, (legH + boardH) / 2, -0.2)),
        new THREE.BoxGeometry(boardW + 0.3, 0.18, 0.4).applyMatrix4(fm.makeTranslation(0, legH + boardH + 0.05, 0))
      ],
      false
    );

    const countA = Math.ceil(placements.length / 2);
    const countB = placements.length - countA;
    const boardsA = new THREE.InstancedMesh(boardGeo, matA, countA);
    const boardsB = countB > 0 ? new THREE.InstancedMesh(boardGeo, matB, countB) : null;
    const frames = frameGeo ? new THREE.InstancedMesh(this.trackGeo(frameGeo), frameMat, placements.length) : null;
    const dummy = new THREE.Object3D();
    let ia = 0;
    let ib = 0;
    placements.forEach((p, k) => {
      dummy.rotation.set(0, p.faceYaw, 0);
      dummy.position.set(p.px, p.py + legH + boardH / 2, p.pz);
      dummy.updateMatrix();
      if (k % 2 === 0 || !boardsB) boardsA.setMatrixAt(ia++, dummy.matrix);
      else boardsB.setMatrixAt(ib++, dummy.matrix);
      dummy.position.set(p.px, p.py, p.pz);
      dummy.updateMatrix();
      frames?.setMatrixAt(k, dummy.matrix);
    });
    for (const im of [boardsA, boardsB, frames]) {
      if (!im) continue;
      im.instanceMatrix.needsUpdate = true;
      im.computeBoundingSphere();
      this.group.add(im);
    }
  }

  private buildLamps(quality: QualityPreset): void {
    const kind = this.kind;
    const samples = this.track.samples;
    const step = quality === 'low' ? 6 : quality === 'medium' ? 3 : 2;
    const lampHex = kind === 'gridway' ? '#7FEFFF' : kind === 'harbor' ? '#FFC27A' : '#FFE0A3';
    const outer = this.terrain?.outerSide ?? 1;
    const poleDist = this.halfW + CURB_W + 1.15;

    // Lamp-local geometry: pole at origin, arm reaching along +X (toward the road)
    const m = new THREE.Matrix4();
    const armLen = 3.4;
    const bodyGeo = mergeGeometries(
      [
        new THREE.CylinderGeometry(0.26, 0.3, 0.5, 8).applyMatrix4(m.makeTranslation(0, 0.25, 0)),
        new THREE.CylinderGeometry(0.08, 0.13, 7.2, 8).applyMatrix4(m.makeTranslation(0, 3.6, 0)),
        new THREE.BoxGeometry(armLen, 0.12, 0.14)
          .applyMatrix4(new THREE.Matrix4().makeRotationZ(0.05))
          .applyMatrix4(m.makeTranslation(armLen / 2 - 0.1, 7.15, 0)),
        new THREE.BoxGeometry(1.1, 0.16, 0.42).applyMatrix4(m.makeTranslation(armLen - 0.4, 7.28, 0))
      ],
      false
    );
    if (!bodyGeo) return;
    this.trackGeo(bodyGeo);
    const headGeo = this.trackGeo(new THREE.BoxGeometry(0.95, 0.06, 0.34));
    headGeo.translate(armLen - 0.4, 7.18, 0);

    const placements: Array<{ x: number; y: number; z: number; yaw: number }> = [];
    for (let i = 0; i < samples.length; i += step) {
      const sp = samples[i];
      const yaw = Math.atan2(sp.tx, sp.tz);
      for (const side of [-1, 1]) {
        if (kind === 'canyon' && side === outer) continue;
        if (kind === 'canyon' && (i / step) % 2 === 1) continue;
        const px = sp.x + sp.nx * side * poleDist;
        const pz = sp.z + sp.nz * side * poleDist;
        if (!this.grid.isClear(px, pz, this.halfW + CURB_W + 0.6)) continue;
        // Local +X must point at the road (−side * n). Ry(yaw) maps +X to −n.
        placements.push({ x: px, y: sp.y, z: pz, yaw: side > 0 ? yaw : yaw + Math.PI });
      }
    }
    if (placements.length === 0) return;

    const bodyMat = this.trackMat(new THREE.MeshStandardMaterial({ color: '#2a303c', roughness: 0.42, metalness: 0.7 }));
    const headMat = this.trackMat(
      new THREE.MeshBasicMaterial({ color: new THREE.Color(lampHex).multiplyScalar(2.4), toneMapped: false })
    );
    const bodies = new THREE.InstancedMesh(bodyGeo, bodyMat, placements.length);
    const heads = new THREE.InstancedMesh(headGeo, headMat, placements.length);
    const mtx = new THREE.Matrix4();
    placements.forEach((p, k) => {
      mtx.makeRotationY(p.yaw).setPosition(p.x, p.y, p.z);
      bodies.setMatrixAt(k, mtx);
      heads.setMatrixAt(k, mtx);
    });
    for (const im of [bodies, heads]) {
      im.instanceMatrix.needsUpdate = true;
      im.computeBoundingSphere();
      this.group.add(im);
    }
  }

  /** Instanced displaced boulders (canyon cliff bases / harbor riprap). Shares the rock cliff material. */
  private buildRocks(quality: QualityPreset): void {
    const terrain = this.terrain;
    if (!terrain || this.kind === 'gridway') return;
    const rockMat = this.terrainMats[this.kind === 'harbor' ? SLOT_SLOPE : SLOT_CLIFF];
    if (!rockMat) return;
    const count = quality === 'low' ? 70 : quality === 'medium' ? 170 : 300;

    const geo = this.trackGeo(new THREE.IcosahedronGeometry(1, quality === 'low' ? 1 : 2));
    const p = geo.getAttribute('position');
    const v = new THREE.Vector3();
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i);
      const h = Math.sin(v.x * 12.9898 + v.y * 78.233 + v.z * 37.719) * 43758.5453;
      const jitter = 0.78 + (h - Math.floor(h)) * 0.4;
      const flat = v.y < -0.2 ? 0.55 : 1; // flatter underside so rocks sit on the ground
      v.multiplyScalar(jitter);
      v.y *= flat;
      p.setXYZ(i, v.x, v.y, v.z);
    }
    geo.computeVertexNormals();

    const rand = makeRng(this.kind === 'harbor' ? 2024 : 6060);
    const rings = this.rings;
    const outer = terrain.outerSide;
    const mats: THREE.Matrix4[] = [];
    const q = new THREE.Quaternion();
    const e = new THREE.Euler();
    const sc = new THREE.Vector3();
    const pos = new THREE.Vector3();
    let guard = 0;
    while (mats.length < count && guard++ < count * 6) {
      const ri = Math.floor(rand() * rings.length);
      const r = rings[ri];
      let side: number;
      let d: number;
      let scale: number;
      if (this.kind === 'harbor') {
        side = rand() < 0.5 ? -1 : 1;
        const a = terrain.vergeEnd(ri, side);
        const b = terrain.profileEnd(ri, side);
        if (b - a < 1) continue;
        d = a + rand() * (b - a);
        scale = 0.7 + rand() * 1.4;
      } else {
        side = rand() < 0.7 ? outer : -outer;
        if (side === outer) {
          d = terrain.vergeEnd(ri, side) - 0.6 + rand() * 2.2;
          scale = 0.6 + rand() * 1.8;
        } else {
          const a = terrain.vergeEnd(ri, side);
          d = a + rand() * Math.max(1, terrain.profileEnd(ri, side) - a + 10);
          scale = 0.5 + rand() * 1.2;
        }
      }
      const px = r.x + r.nx * side * d;
      const pz = r.z + r.nz * side * d;
      if (!this.grid.isClear(px, pz, this.halfW + CURB_W + 0.8 + scale)) continue;
      const y = terrain.surfaceAt(ri, side, d).y;
      e.set(rand() * 0.6, rand() * Math.PI * 2, rand() * 0.6);
      q.setFromEuler(e);
      sc.set(scale * (0.8 + rand() * 0.6), scale * (0.55 + rand() * 0.5), scale * (0.8 + rand() * 0.6));
      pos.set(px, y + sc.y * 0.25, pz);
      mats.push(new THREE.Matrix4().compose(pos, q, sc));
    }
    if (mats.length === 0) return;
    const rocks = new THREE.InstancedMesh(geo, rockMat, mats.length);
    mats.forEach((mm, i) => rocks.setMatrixAt(i, mm));
    rocks.instanceMatrix.needsUpdate = true;
    rocks.computeBoundingSphere();
    rocks.receiveShadow = quality !== 'low';
    this.group.add(rocks);
  }

  // ---------------------------------------------------------------------------------------------
  // GLB scenery (one InstancedMesh per sub-mesh per model)
  // ---------------------------------------------------------------------------------------------

  private buildRealWorldScenery(quality: QualityPreset): void {
    const samples = this.track.samples;
    const halfW = this.halfW;
    const kind = this.kind;
    const terrain = this.terrain;
    const outer = terrain?.outerSide ?? 1;
    const dummy = new THREE.Object3D();

    const makeMatrix = (x: number, y: number, z: number, yaw: number, scale = 1): THREE.Matrix4 => {
      dummy.position.set(x, y, z);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.setScalar(scale);
      dummy.updateMatrix();
      return dummy.matrix.clone();
    };
    /** Ground height under a prop at lateral distance `dist` from sample `sIdx`. */
    const groundAt = (sIdx: number, side: number, dist: number, fallbackY: number): number => {
      if (!terrain) return fallbackY;
      const s = terrain.surfaceAt(this.ringIndexForSample(sIdx), side, dist);
      return s.slot === SLOT_CLIFF ? fallbackY : s.y - 0.05;
    };
    const isClear = (px: number, pz: number, r: number) => this.grid.isClear(px, pz, r);

    const batches: PropPlacementBatch[] = [];
    const addBatch = (url: string, targetHeight: number) => {
      const b: PropPlacementBatch = { url, targetHeight, transforms: [] };
      batches.push(b);
      return b;
    };
    const clearanceFor = (targetH: number, whRatio: number, maxScale = 1): number =>
      halfW + 3.2 + 0.5 * Math.SQRT2 * (targetH * maxScale * whRatio);

    // Paddock tents & pit garages flanking Start/Finish straight
    const tentsBatch = addBatch('/models/env/decoration-tents.glb', 4.8);
    const tentsClear = clearanceFor(4.8, 2.38);
    const garageBatch = addBatch('/models/env/building-garage.glb', 6.5);
    const garageClear = clearanceFor(6.5, 1.82);
    for (const sFrac of [0.95, 0.985, 0.02]) {
      const s = sFrac * this.track.length;
      const sp = sampleTrackAtS(this.track, s);
      const sIdx = Math.round((s / this.track.length) * samples.length) % samples.length;
      const yaw = Math.atan2(sp.tx, sp.tz);
      const isGarage = sFrac === 0.985;
      const minClear = isGarage ? garageClear : tentsClear;
      for (const side of [-1, 1]) {
        if (kind === 'canyon' && side === outer) continue;
        const dist = minClear + 1.0;
        const px = sp.x + sp.nx * side * dist;
        const pz = sp.z + sp.nz * side * dist;
        if (!isClear(px, pz, minClear)) continue;
        const y = groundAt(sIdx, side, dist, sp.y - 0.35);
        const m = makeMatrix(px, y, pz, yaw + (side === 1 ? -Math.PI / 2 : Math.PI / 2));
        (isGarage ? garageBatch : tentsBatch).transforms.push(m);
      }
    }

    const baseCount = quality === 'low' ? 50 : quality === 'medium' ? 110 : 170;
    const sampleFor = (i: number, count: number, phase: number) =>
      Math.floor(((i + phase) / count) * samples.length) % samples.length;

    if (kind === 'gridway') {
      // Midnight Gridway: dense downtown towers behind lit sidewalks, boulevard trees on the kerb
      const maxScale = 1.3;
      const bSpecs = [
        { batch: addBatch('/models/env/office-tower.glb', 28), clearance: clearanceFor(28, 0.61, maxScale) },
        { batch: addBatch('/models/env/hotel.glb', 22), clearance: clearanceFor(22, 0.59, maxScale) },
        { batch: addBatch('/models/env/shopping.glb', 8.5), clearance: clearanceFor(8.5, 3.31, maxScale) },
        { batch: addBatch('/models/env/building-small-a.glb', 11), clearance: clearanceFor(11, 1.05, maxScale) },
        { batch: addBatch('/models/env/building-small-b.glb', 14), clearance: clearanceFor(14, 0.61, maxScale) },
        { batch: addBatch('/models/env/building-small-c.glb', 16), clearance: clearanceFor(16, 0.57, maxScale) },
        { batch: addBatch('/models/env/building-small-d.glb', 11.5), clearance: clearanceFor(11.5, 1.05, maxScale) }
      ];
      const treesBatch = addBatch('/models/env/grass-trees.glb', 5.5);
      const treeClear = clearanceFor(5.5, 1.56);

      const count = baseCount;
      for (let i = 0; i < count; i++) {
        const sIdx = sampleFor(i, count, 0.5);
        const sp = samples[sIdx];
        const yaw = Math.atan2(sp.tx, sp.tz);
        const side = i % 2 === 0 ? 1 : -1;
        const spec = bSpecs[i % bSpecs.length];
        const dist = spec.clearance + 1.0 + ((i * 7) % 10.5);
        const px = sp.x + sp.nx * side * dist;
        const pz = sp.z + sp.nz * side * dist;
        if (isClear(px, pz, spec.clearance)) {
          const s = 0.9 + ((i * 17) % 5) * 0.1;
          const y = Math.min(GROUND_Y, groundAt(sIdx, side, dist, GROUND_Y));
          spec.batch.transforms.push(makeMatrix(px, y, pz, yaw + (side === 1 ? -Math.PI / 2 : Math.PI / 2), s));
        }
        // Second, deeper row of towers for a dense skyline wall (medium/high)
        if (quality !== 'low' && i % 2 === 0) {
          const spec2 = bSpecs[(i + 3) % 2 === 0 ? 0 : 1];
          const dist2 = dist + 26 + ((i * 11) % 14);
          const qx = sp.x + sp.nx * -side * dist2;
          const qz = sp.z + sp.nz * -side * dist2;
          if (isClear(qx, qz, spec2.clearance + 4)) {
            spec2.batch.transforms.push(makeMatrix(qx, GROUND_Y, qz, yaw + (side === 1 ? Math.PI / 2 : -Math.PI / 2), 1.1 + ((i * 13) % 4) * 0.12));
          }
        }
        const treeDist = treeClear + 1.0 + ((i * 3) % 5);
        const tx = sp.x - sp.nx * side * treeDist;
        const tz = sp.z - sp.nz * side * treeDist;
        if (isClear(tx, tz, treeClear)) {
          treesBatch.transforms.push(makeMatrix(tx, groundAt(sIdx, -side, treeDist, GROUND_Y), tz, (i * 1.3) % Math.PI));
        }
      }
    } else if (kind === 'canyon') {
      // Apex Canyon: forest on the valley side, pines crowning the cliff tops, turbines on the ridge
      const maxScale = 1.48;
      const pineBatch = addBatch('/models/env/alpine-pine.glb', 13);
      const pineClear = clearanceFor(13, 0.76, maxScale);
      const tallTreeBatch = addBatch('/models/env/grass-trees-tall.glb', 8.0);
      const tallTreeClear = clearanceFor(8.0, 1.41, maxScale);
      const forestBatch = addBatch('/models/env/decoration-forest.glb', 9.0);
      const forestClear = clearanceFor(9.0, 1.88, maxScale);
      const turbineBatch = addBatch('/models/env/wind-turbine.glb', 26);
      const turbineClear = clearanceFor(26, 0.7, 1);
      const inner = -outer;

      const count = baseCount;
      for (let i = 0; i < count; i++) {
        const sIdx = sampleFor(i, count, 0.3);
        const sp = samples[sIdx];
        const isTurbine = i % 11 === 0;
        const isForest = !isTurbine && i % 3 === 0;
        const isPine = !isTurbine && !isForest && i % 2 === 0;
        const minClear = isTurbine ? turbineClear : isForest ? forestClear : isPine ? pineClear : tallTreeClear;
        const offset = isTurbine ? 10 + ((i * 7) % 16) : (i * 5) % 9;
        const dist = minClear + 1.0 + offset;
        const px = sp.x + sp.nx * inner * dist;
        const pz = sp.z + sp.nz * inner * dist;
        if (!isClear(px, pz, minClear)) continue;
        const y = groundAt(sIdx, inner, dist, GROUND_Y);
        const rot = (i * 0.9) % (Math.PI * 2);
        const scale = 0.88 + ((i * 23) % 6) * 0.12;
        if (isTurbine) turbineBatch.transforms.push(makeMatrix(px, y, pz, rot, 1));
        else if (isForest) forestBatch.transforms.push(makeMatrix(px, y, pz, rot, scale));
        else if (isPine) pineBatch.transforms.push(makeMatrix(px, y, pz, rot, scale));
        else tallTreeBatch.transforms.push(makeMatrix(px, y, pz, rot, scale));
      }

      // Pines along the cliff-top plateau (outer side)
      if (terrain) {
        const topCount = quality === 'low' ? 30 : quality === 'medium' ? 80 : 140;
        const rand = makeRng(31337);
        const rings = this.rings;
        let placed = 0;
        let guard = 0;
        while (placed < topCount && guard++ < topCount * 5) {
          const ri = Math.floor(rand() * rings.length);
          const top = terrain.cliffTop(ri, outer);
          if (!top || top.dEnd - top.dStart < 2) continue;
          const r = rings[ri];
          const d = top.dStart + rand() * (top.dEnd - top.dStart);
          const px = r.x + r.nx * outer * d;
          const pz = r.z + r.nz * outer * d;
          if (!isClear(px, pz, halfW + 8)) continue;
          const y = terrain.surfaceAt(ri, outer, d).y - 0.4;
          const sc = 0.8 + rand() * 0.6;
          (rand() < 0.75 ? pineBatch : tallTreeBatch).transforms.push(makeMatrix(px, y, pz, rand() * Math.PI * 2, sc));
          placed++;
        }
      }
    } else {
      // Sunset Harbor: promenade hotels & palms on the land strip, boats moored past the riprap
      const turbineBatch = addBatch('/models/env/wind-turbine.glb', 26);
      const turbineClear = clearanceFor(26, 0.7, 1);
      const hotelBatch = addBatch('/models/env/hotel.glb', 21);
      const hotelClear = clearanceFor(21, 0.59, 1);
      const smallABatch = addBatch('/models/env/building-small-a.glb', 11);
      const smallAClear = clearanceFor(11, 1.05, 1);
      const smallCBatch = addBatch('/models/env/building-small-c.glb', 15);
      const smallCClear = clearanceFor(15, 0.57, 1);
      const forestBatch = addBatch('/models/env/decoration-forest.glb', 9.0);
      const forestClear = clearanceFor(9.0, 1.88, 1);
      const tallTreeBatch = addBatch('/models/env/grass-trees-tall.glb', 8.0);
      const tallTreeClear = clearanceFor(8.0, 1.41, 1);
      const boatBatch = addBatch('/models/env/harbor-boat.glb', 4.2);
      const boatClear = clearanceFor(4.2, 2.88, 1.2);

      const count = baseCount;
      for (let i = 0; i < count; i++) {
        const sIdx = sampleFor(i, count, 0.4);
        const sp = samples[sIdx];
        const yaw = Math.atan2(sp.tx, sp.tz);
        const side = i % 2 === 0 ? 1 : -1;
        const isTurbine = i % 10 === 0;
        const isBoat = !isTurbine && i % 4 === 1;
        const isHotel = !isTurbine && !isBoat && i % 5 === 0;
        const isSmallA = !isTurbine && !isBoat && !isHotel && i % 6 === 0;
        const isSmallC = !isTurbine && !isBoat && !isHotel && !isSmallA && i % 3 === 0;
        const isForest = !isTurbine && !isBoat && !isHotel && !isSmallA && !isSmallC && i % 2 === 0;

        if (isBoat) {
          const ri = this.ringIndexForSample(sIdx);
          const edge = terrain ? terrain.profileEnd(ri, side) : halfW + 30;
          const dist = edge + 5 + ((i * 7) % 12);
          const px = sp.x + sp.nx * side * dist;
          const pz = sp.z + sp.nz * side * dist;
          if (isClear(px, pz, Math.max(boatClear, halfW + 10))) {
            boatBatch.transforms.push(makeMatrix(px, GROUND_Y - 0.15, pz, yaw + 0.4 + (i % 3) * 0.5, 1.2));
          }
          continue;
        }

        const minClear = isTurbine
          ? turbineClear
          : isHotel
            ? hotelClear
            : isSmallA
              ? smallAClear
              : isSmallC
                ? smallCClear
                : isForest
                  ? forestClear
                  : tallTreeClear;
        const isBuilding = isHotel || isSmallA || isSmallC;
        const offset = isBuilding ? (i * 7) % 8 : (i * 5) % 6.7;
        const dist = minClear + 1.0 + offset;
        const px = sp.x + sp.nx * side * dist;
        const pz = sp.z + sp.nz * side * dist;
        if (!isClear(px, pz, minClear)) continue;
        const y = groundAt(sIdx, side, dist, GROUND_Y);

        if (isTurbine) turbineBatch.transforms.push(makeMatrix(px, y, pz, yaw, 1));
        else if (isHotel) hotelBatch.transforms.push(makeMatrix(px, y, pz, yaw + (side === 1 ? -Math.PI / 2 : Math.PI / 2)));
        else if (isSmallA) smallABatch.transforms.push(makeMatrix(px, y, pz, yaw + (side === 1 ? -Math.PI / 2 : Math.PI / 2)));
        else if (isSmallC) smallCBatch.transforms.push(makeMatrix(px, y, pz, yaw + (side === 1 ? -Math.PI / 2 : Math.PI / 2)));
        else if (isForest) forestBatch.transforms.push(makeMatrix(px, y, pz, (i * 1.1) % Math.PI));
        else tallTreeBatch.transforms.push(makeMatrix(px, y, pz, (i * 1.7) % Math.PI));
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
    this.group.removeEventListener('added', this.onAddedToScene);
    this.group.traverse((o) => {
      if ((o as THREE.InstancedMesh).isInstancedMesh) (o as THREE.InstancedMesh).dispose();
    });
    for (const fn of this.asyncDisposables) fn();
    this.asyncDisposables = [];
    for (const g of this.geometries) g.dispose();
    for (const m of this.materials) m.dispose();
    for (const t of this.textures) t.dispose();
    this.texLib.dispose();
    this.geometries = [];
    this.materials = [];
    this.textures = [];
    this.startLights = null;
  }

  // ---------------------------------------------------------------------------------------------
  // Procedural canvas textures
  // ---------------------------------------------------------------------------------------------

  private createRoadEmissiveTexture(): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 512;
    const ctx = canvas.getContext('2d')!;

    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, 512, 512);

    const kind = this.track.theme.sceneryKind;
    const palette =
      kind === 'gridway'
        ? ['#2EE8FF', '#FF3B9A']
        : kind === 'harbor'
          ? ['#FFA94D', '#FF5E7E']
          : ['#E6A15C'];

    let seed = 4242;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };
    // Advance seed past damp micro-speckle so reflection streaks align with wet sheen lanes
    for (let i = 0; i < 1600; i++) {
      rand();
      rand();
      rand();
    }

    // Long, narrow vertical neon/sunset reflection streaks along the 4 lanes (zero dots/ovals)
    const laneCenters = [88, 194, 316, 420];
    for (let i = 0; i < 26; i++) {
      const lane = laneCenters[i % laneCenters.length];
      const cx = lane + (rand() - 0.5) * 40;
      const cy = rand() * 512;
      const rx = 7 + rand() * 6; // 7..13
      const ry = 160 + rand() * 160; // 160..320
      const alpha = 0.16 + rand() * 0.12; // 0.16..0.28

      const hex = palette[i % palette.length];
      const r = parseInt(hex.slice(1, 3), 16);
      const g = parseInt(hex.slice(3, 5), 16);
      const b = parseInt(hex.slice(5, 7), 16);

      for (const offsetY of [-512, 0, 512]) {
        ctx.save();
        ctx.translate(cx, cy + offsetY);
        ctx.scale(rx, ry);
        const grad = ctx.createRadialGradient(0, 0, 0.04, 0, 0, 1);
        grad.addColorStop(0, `rgba(${r},${g},${b},${alpha.toFixed(3)})`);
        grad.addColorStop(0.5, `rgba(${r},${g},${b},${(alpha * 0.42).toFixed(3)})`);
        grad.addColorStop(1, `rgba(${r},${g},${b},0)`);
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(0, 0, 1, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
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

  private createGroundTexture(): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 512;
    const ctx = canvas.getContext('2d')!;
    const kind = this.track.theme.sceneryKind;

    let seed = 9187;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    if (kind === 'harbor') {
      // Shimmering dusk coastal ocean ripples & subtle amber-gold water glint striations
      ctx.fillStyle = '#112030';
      ctx.fillRect(0, 0, 512, 512);

      for (let i = 0; i < 42; i++) {
        const y = rand() * 512;
        const h = 4 + rand() * 10;
        const useWarm = rand() > 0.62;
        ctx.fillStyle = useWarm ? 'rgba(60, 52, 64, 0.34)' : 'rgba(30, 56, 82, 0.42)';
        for (const oy of [-512, 0, 512]) {
          ctx.beginPath();
          ctx.moveTo(0, y + oy);
          for (let x = 0; x <= 512; x += 32) {
            const wave = Math.sin((x / 512) * Math.PI * 4 + i * 0.9) * 3.5;
            ctx.lineTo(x, y + oy + wave);
          }
          for (let x = 512; x >= 0; x -= 32) {
            const wave = Math.sin((x / 512) * Math.PI * 4 + i * 0.9 + 0.6) * 3.5;
            ctx.lineTo(x, y + oy + h + wave);
          }
          ctx.closePath();
          ctx.fill();
        }
      }

      for (let i = 0; i < 110; i++) {
        const cx = rand() * 512;
        const cy = rand() * 512;
        const len = 28 + rand() * 76;
        const isGlint = rand() > 0.72;
        ctx.fillStyle = isGlint
          ? `rgba(244, 162, 89, ${(0.08 + rand() * 0.14).toFixed(3)})`
          : `rgba(88, 138, 178, ${(0.08 + rand() * 0.12).toFixed(3)})`;
        for (const ox of [-512, 0, 512]) {
          ctx.fillRect(cx + ox - len * 0.5, cy, len, isGlint ? 1.5 : 2);
        }
      }
    } else if (kind === 'canyon') {
      // Warm sun-baked ochre terrain with desert scrub patches & red-rock strata
      ctx.fillStyle = '#2C221B';
      ctx.fillRect(0, 0, 512, 512);

      for (let i = 0; i < 18; i++) {
        const baseY = (i / 18) * 512;
        const bandH = 12 + rand() * 18;
        ctx.fillStyle = i % 2 === 0 ? 'rgba(62, 46, 34, 0.55)' : 'rgba(74, 55, 39, 0.45)';
        for (const oy of [-512, 0, 512]) {
          ctx.beginPath();
          ctx.moveTo(0, baseY + oy);
          for (let x = 0; x <= 512; x += 32) {
            const dy = Math.sin((x / 512) * Math.PI * 2 + i * 0.7) * 8;
            ctx.lineTo(x, baseY + oy + dy);
          }
          for (let x = 512; x >= 0; x -= 32) {
            const dy = Math.sin((x / 512) * Math.PI * 2 + i * 0.7) * 8;
            ctx.lineTo(x, baseY + oy + bandH + dy);
          }
          ctx.closePath();
          ctx.fill();
        }
      }

      for (let i = 0; i < 3200; i++) {
        const x = rand() * 512;
        const y = rand() * 512;
        ctx.fillStyle =
          rand() > 0.48
            ? `rgba(112, 82, 56, ${(0.06 + rand() * 0.1).toFixed(3)})`
            : `rgba(28, 20, 15, ${(0.08 + rand() * 0.12).toFixed(3)})`;
        ctx.fillRect(x, y, 2, 2);
      }

      for (let i = 0; i < 36; i++) {
        const px = rand() * 512;
        const py = rand() * 512;
        const r = 6 + rand() * 14;
        const scrubColor = rand() > 0.45 ? 'rgba(68, 72, 44, 0.42)' : 'rgba(92, 62, 40, 0.36)';
        for (const ox of [-512, 0, 512]) {
          for (const oy of [-512, 0, 512]) {
            if (px + ox < -r || px + ox > 512 + r || py + oy < -r || py + oy > 512 + r) continue;
            ctx.fillStyle = scrubColor;
            ctx.beginPath();
            ctx.arc(px + ox, py + oy, r, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }
    } else {
      // Dark wet urban asphalt/concrete city grid blocks
      ctx.fillStyle = '#060910';
      ctx.fillRect(0, 0, 512, 512);

      const block = 128;
      for (let gy = 0; gy < 512; gy += block) {
        for (let gx = 0; gx < 512; gx += block) {
          const grad = ctx.createLinearGradient(gx, gy, gx + block, gy + block);
          grad.addColorStop(0, 'rgba(18, 28, 46, 0.45)');
          grad.addColorStop(0.5, 'rgba(10, 16, 28, 0.15)');
          grad.addColorStop(1, 'rgba(22, 34, 56, 0.38)');
          ctx.fillStyle = grad;
          ctx.fillRect(gx + 2, gy + 2, block - 4, block - 4);
        }
      }

      for (let i = 0; i < 2400; i++) {
        const x = rand() * 512;
        const y = rand() * 512;
        ctx.fillStyle =
          rand() > 0.5
            ? `rgba(42, 64, 96, ${(0.04 + rand() * 0.08).toFixed(3)})`
            : `rgba(2, 4, 8, ${(0.1 + rand() * 0.14).toFixed(3)})`;
        ctx.fillRect(x, y, 2, 2);
      }

      ctx.strokeStyle = '#0F1624';
      ctx.lineWidth = 3;
      for (let g = 0; g <= 512; g += 64) {
        ctx.beginPath();
        ctx.moveTo(g, 0);
        ctx.lineTo(g, 512);
        ctx.stroke();

        ctx.beginPath();
        ctx.moveTo(0, g);
        ctx.lineTo(512, g);
        ctx.stroke();
      }

      ctx.strokeStyle = 'rgba(46, 232, 255, 0.08)';
      ctx.lineWidth = 1;
      for (let g = 0; g < 512; g += 128) {
        ctx.beginPath();
        ctx.moveTo(g + 2, 0);
        ctx.lineTo(g + 2, 512);
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(0, g + 2);
        ctx.lineTo(512, g + 2);
        ctx.stroke();
      }
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(36, 36);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return this.trackTex(tex);
  }

  private createStartBannerTexture(): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 128;
    const ctx = canvas.getContext('2d')!;

    ctx.fillStyle = '#0A0E17';
    ctx.fillRect(0, 0, 512, 128);

    // Diagonal motorsport race stripes on left & right wings
    ctx.save();
    ctx.beginPath();
    ctx.rect(8, 10, 496, 108);
    ctx.clip();

    const stripePalette = ['#2EE8FF', '#FF3B9A', '#E8EDF8'];
    for (let i = 0; i < 3; i++) {
      ctx.fillStyle = stripePalette[i];
      ctx.globalAlpha = i === 2 ? 0.22 : 0.85;
      const lx = 18 + i * 22;
      ctx.beginPath();
      ctx.moveTo(lx, 128);
      ctx.lineTo(lx + 12, 128);
      ctx.lineTo(lx + 42, 0);
      ctx.lineTo(lx + 30, 0);
      ctx.closePath();
      ctx.fill();

      const rx = 494 - i * 22;
      ctx.beginPath();
      ctx.moveTo(rx, 128);
      ctx.lineTo(rx - 12, 128);
      ctx.lineTo(rx - 42, 0);
      ctx.lineTo(rx - 30, 0);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
    ctx.globalAlpha = 1;

    // Cyan & magenta neon edge lines
    ctx.fillStyle = '#2EE8FF';
    ctx.fillRect(0, 4, 512, 5);
    ctx.fillStyle = '#FF3B9A';
    ctx.fillRect(0, 119, 512, 5);

    ctx.strokeStyle = 'rgba(232, 237, 248, 0.22)';
    ctx.lineWidth = 2;
    ctx.strokeRect(10, 13, 492, 102);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '900 28px "Arial Black", "Segoe UI", sans-serif';
    ctx.fillStyle = '#2EE8FF';
    ctx.fillText('APEXLINE // START-FINISH', 256, 66);
    ctx.fillStyle = '#F8FAFC';
    ctx.fillText('APEXLINE // START-FINISH', 256, 63);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return this.trackTex(tex);
  }

  private createCornerChevronTexture(): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 128;
    const ctx = canvas.getContext('2d')!;

    ctx.fillStyle = '#0D111A';
    ctx.fillRect(0, 0, 256, 128);

    // Thin luminous Blur/NFS border strip
    ctx.strokeStyle = this.track.theme.accentHex;
    ctx.lineWidth = 6;
    ctx.strokeRect(4, 4, 248, 120);

    // Bold high-contrast white chevron arrows
    ctx.fillStyle = '#F2F6FF';
    for (const cx of [62, 134, 206]) {
      ctx.beginPath();
      ctx.moveTo(cx - 26, 20);
      ctx.lineTo(cx, 20);
      ctx.lineTo(cx + 26, 64);
      ctx.lineTo(cx, 108);
      ctx.lineTo(cx - 26, 108);
      ctx.lineTo(cx, 64);
      ctx.closePath();
      ctx.fill();
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return this.trackTex(tex);
  }

  private createArchPoolTexture(primaryHex: string, secondaryHex: string): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 128;
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, 256, 128);

    const gradL = ctx.createRadialGradient(64, 64, 4, 64, 64, 62);
    gradL.addColorStop(0, primaryHex);
    gradL.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = gradL;
    ctx.fillRect(0, 0, 140, 128);

    const gradR = ctx.createRadialGradient(192, 64, 4, 192, 64, 62);
    gradR.addColorStop(0, secondaryHex);
    gradR.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = gradR;
    ctx.fillRect(116, 0, 140, 128);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return this.trackTex(tex);
  }

  private createBillboardTexture(
    headline: string,
    subline: string,
    frameHex: string,
    accentHex: string
  ): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 256;
    canvas.height = 128;
    const ctx = canvas.getContext('2d')!;

    ctx.fillStyle = '#090D16';
    ctx.fillRect(0, 0, 256, 128);

    // Subtle diagonal speed-line accents
    ctx.fillStyle = accentHex;
    ctx.globalAlpha = 0.14;
    for (let x = -30; x < 280; x += 28) {
      ctx.beginPath();
      ctx.moveTo(x, 128);
      ctx.lineTo(x + 12, 128);
      ctx.lineTo(x + 42, 0);
      ctx.lineTo(x + 30, 0);
      ctx.closePath();
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Glowing neon outer frame & inner bracket
    ctx.strokeStyle = frameHex;
    ctx.lineWidth = 6;
    ctx.strokeRect(4, 4, 248, 120);

    ctx.strokeStyle = accentHex;
    ctx.lineWidth = 2;
    ctx.strokeRect(12, 12, 232, 104);

    ctx.fillStyle = accentHex;
    ctx.fillRect(12, 12, 36, 5);
    ctx.fillRect(208, 111, 36, 5);

    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '900 24px "Arial Black", "Segoe UI", sans-serif';
    ctx.fillStyle = frameHex;
    ctx.fillText(headline, 128, 52);
    ctx.fillStyle = '#F8FAFC';
    ctx.fillText(headline, 128, 50);

    ctx.fillStyle = accentHex;
    ctx.fillRect(38, 77, 180, 24);
    ctx.font = '800 13px "Arial Black", "Segoe UI", sans-serif';
    ctx.fillStyle = '#080B12';
    ctx.fillText(subline, 128, 90);

    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return this.trackTex(tex);
  }
}
