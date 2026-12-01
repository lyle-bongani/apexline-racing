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
  private startLightMats: THREE.MeshStandardMaterial[] = [];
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
    this.buildCornerChevrons();
    this.buildCheckpointBeacons();
    this.buildNeonBillboards();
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

  private createRoadRoughnessTexture(): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 512;
    const ctx = canvas.getContext('2d')!;

    // Smooth damp dark asphalt base (95..140)
    ctx.fillStyle = 'rgb(116,116,116)';
    ctx.fillRect(0, 0, 512, 512);

    let seed = 4242;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    // Subtle damp variation & sleek glossy wet tire-track bands (20..42 core) along the 4 lanes
    for (const laneX of [48, 152, 272, 376]) {
      const band = ctx.createLinearGradient(laneX, 0, laneX + 88, 0);
      band.addColorStop(0, 'rgb(138,138,138)');
      band.addColorStop(0.24, 'rgb(96,96,96)');
      band.addColorStop(0.32, 'rgb(34,34,34)');
      band.addColorStop(0.4, 'rgb(98,98,98)');
      band.addColorStop(0.6, 'rgb(98,98,98)');
      band.addColorStop(0.68, 'rgb(30,30,30)');
      band.addColorStop(0.76, 'rgb(96,96,96)');
      band.addColorStop(1, 'rgb(138,138,138)');
      ctx.globalAlpha = 0.55;
      ctx.fillStyle = band;
      ctx.fillRect(laneX, 0, 88, 512);
    }
    ctx.globalAlpha = 1;

    for (let i = 0; i < 1600; i++) {
      const x = rand() * 512;
      const y = rand() * 512;
      const v = Math.round(98 + rand() * 38); // 98..136 damp asphalt micro-grain
      ctx.fillStyle = `rgb(${v},${v},${v})`;
      ctx.fillRect(x, y, 2, 4);
    }

    // Sleek longitudinal wet specular sheen streaks (rx=8..16, ry=180..360, ry > rx * 10)
    const laneCenters = [88, 194, 316, 420];
    for (let i = 0; i < 26; i++) {
      const lane = laneCenters[i % laneCenters.length];
      const cx = lane + (rand() - 0.5) * 40;
      const cy = rand() * 512;
      const rx = 8 + rand() * 8;
      const ry = 180 + rand() * 180;
      const core = Math.round(20 + rand() * 22); // 20..42 glossy wet sheen

      for (const offsetY of [-512, 0, 512]) {
        ctx.save();
        ctx.translate(cx, cy + offsetY);
        ctx.scale(rx, ry);
        const grad = ctx.createRadialGradient(0, 0, 0.08, 0, 0, 1);
        grad.addColorStop(0, `rgba(${core},${core},${core},0.88)`);
        grad.addColorStop(0.55, `rgba(${core + 14},${core + 14},${core + 14},0.52)`);
        grad.addColorStop(1, 'rgba(116,116,116,0)');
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
    tex.anisotropy = 4;
    return this.trackTex(tex);
  }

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
        fog: false,
        toneMapped: false
      })
    );
    const haloMat = this.trackMat(
      new THREE.SpriteMaterial({
        map: haloTex,
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        fog: false,
        toneMapped: false
      })
    );

    const sunElev = kind === 'harbor' ? 26 : kind === 'canyon' ? 34 : 42;
    const sunDist = 700;
    const sx = sunDirX * sunDist;
    const sz = -215 + sunDirZ * sunDist;

    const haloSprite = new THREE.Sprite(haloMat);
    haloSprite.position.set(sx, sunElev, sz);
    haloSprite.scale.set(440, 240, 1);
    haloSprite.castShadow = false;
    this.group.add(haloSprite);

    const discSprite = new THREE.Sprite(discMat);
    discSprite.position.set(sx, sunElev, sz);
    discSprite.scale.set(96, 96, 1);
    discSprite.castShadow = false;
    this.group.add(discSprite);
  }

  private createSkylineTexture(): THREE.CanvasTexture {
    const canvas = document.createElement('canvas');
    canvas.width = 1024;
    canvas.height = 256;
    const ctx = canvas.getContext('2d')!;

    ctx.clearRect(0, 0, 1024, 256);

    let seed = 8080;
    const rand = () => {
      seed = (seed * 16807) % 2147483647;
      return (seed - 1) / 2147483646;
    };

    const windowColors = ['#2EE8FF', '#FF3B9A', '#FFB347'];
    let x = 0;
    while (x < 1024) {
      const bWidth = Math.round(18 + rand() * 34);
      const bHeight = Math.round(78 + rand() * 146);
      const topY = 256 - bHeight;

      // Dark skyscraper silhouette (wrapping cleanly at x=1024)
      const shade = Math.round(8 + rand() * 10);
      const fill = `rgb(${shade},${shade + 3},${shade + 12})`;
      ctx.fillStyle = fill;
      ctx.fillRect(x, topY, bWidth + 1, bHeight);
      if (x + bWidth > 1024) {
        ctx.fillRect(0, topY, x + bWidth - 1024, bHeight);
      }

      // Optional stepped crown / spire on taller towers
      if (bHeight > 165 && rand() > 0.45) {
        const crownW = Math.max(6, Math.round(bWidth * 0.45));
        const crownH = Math.round(10 + rand() * 18);
        const crownX = x + Math.round((bWidth - crownW) * 0.5);
        ctx.fillRect(crownX, topY - crownH, crownW, crownH);
        if (crownX + crownW > 1024) {
          ctx.fillRect(0, topY - crownH, crownX + crownW - 1024, crownH);
        }
      }

      // Tiny lit office windows
      const winColor = windowColors[Math.floor(rand() * windowColors.length)];
      const altColor = windowColors[Math.floor(rand() * windowColors.length)];
      for (let wy = topY + 8; wy < 246; wy += 9) {
        if (rand() < 0.25) continue;
        for (let wx = x + 4; wx < x + bWidth - 5; wx += 6) {
          if (rand() < 0.42) {
            ctx.fillStyle = rand() < 0.78 ? winColor : altColor;
            const drawX = wx >= 1024 ? wx - 1024 : wx;
            ctx.fillRect(drawX, wy, 3, 4);
          }
        }
      }

      x += bWidth - Math.round(rand() * 3);
    }

    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.repeat.set(4, 1);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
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

  private buildEnvironment(): void {
    const kind = this.track.theme.sceneryKind;
    const groundGeo = this.trackGeo(new THREE.PlaneGeometry(1800, 1800));
    groundGeo.rotateX(-Math.PI / 2);

    const groundTex = this.createGroundTexture();
    const groundSpec =
      kind === 'harbor'
        ? { color: '#ffffff', map: groundTex, roughness: 0.16, metalness: 0.72 }
        : kind === 'canyon'
          ? { color: '#ffffff', map: groundTex, roughness: 0.92, metalness: 0.04 }
          : { color: '#ffffff', map: groundTex, roughness: 0.34, metalness: 0.38 };

    const groundMat = this.trackMat(new THREE.MeshStandardMaterial(groundSpec));
    const ground = new THREE.Mesh(groundGeo, groundMat);
    ground.position.set(0, -0.35, -215);
    ground.castShadow = false;
    ground.receiveShadow = true;
    this.group.add(ground);

    // 360-degree Horizon Silhouette Ring
    if (kind === 'gridway') {
      const height = 115;
      const skylineTex = this.createSkylineTexture();
      const horizonGeo = this.trackGeo(new THREE.CylinderGeometry(580, 580, height, 72, 1, true));
      const horizonMat = this.trackMat(
        new THREE.MeshStandardMaterial({
          map: skylineTex,
          emissive: '#ffffff',
          emissiveMap: skylineTex,
          emissiveIntensity: 0.85,
          roughness: 0.85,
          metalness: 0.1,
          alphaTest: 0.5,
          side: THREE.BackSide,
          fog: true
        })
      );
      const horizon = new THREE.Mesh(horizonGeo, horizonMat);
      horizon.position.set(0, height * 0.5 - 5, -215);
      horizon.castShadow = false;
      horizon.receiveShadow = false;
      this.group.add(horizon);
    } else {
      const height = 84;
      const horizonGeo = this.trackGeo(new THREE.CylinderGeometry(580, 580, height, 72, 1, true));
      const posAttr = horizonGeo.getAttribute('position');
      for (let i = 0; i < posAttr.count; i++) {
        const vy = posAttr.getY(i);
        if (vy > 0) {
          const vx = posAttr.getX(i);
          const vz = posAttr.getZ(i);
          const angle = Math.atan2(vx, vz);
          const ridge =
            Math.sin(angle * 3) * 18 +
            Math.cos(angle * 7 + 1.1) * 11 +
            Math.sin(angle * 13) * 6;
          posAttr.setY(i, vy + ridge);
        }
      }
      posAttr.needsUpdate = true;
      horizonGeo.computeVertexNormals();

      const horizonMat = this.trackMat(
        new THREE.MeshStandardMaterial({
          color: kind === 'harbor' ? '#1C1524' : '#24232A',
          roughness: 0.95,
          metalness: 0.04,
          side: THREE.BackSide,
          fog: true
        })
      );
      const horizon = new THREE.Mesh(horizonGeo, horizonMat);
      horizon.position.set(0, height * 0.5 - 8, -215);
      horizon.castShadow = false;
      horizon.receiveShadow = false;
      this.group.add(horizon);
    }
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
    const roadRoughness = kind === 'gridway' ? 0.62 : kind === 'harbor' ? 0.72 : 0.85;
    const roadMetalness = kind === 'gridway' ? 0.34 : kind === 'harbor' ? 0.25 : 0.16;

    const roadMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: this.createAsphaltTexture(),
        roughnessMap: this.createRoadRoughnessTexture(),
        roughness: roadRoughness,
        metalness: roadMetalness,
        emissive: '#ffffff',
        emissiveMap: this.createRoadEmissiveTexture(),
        emissiveIntensity: kind === 'gridway' ? 0.38 : kind === 'harbor' ? 0.22 : 0.12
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

    // Gantry pillars & structural crossbar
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

    const barGeo = this.trackGeo(new THREE.BoxGeometry(this.track.width + 3.2, 1.55, 1.4));
    const barMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#141923',
        metalness: 0.55,
        roughness: 0.38
      })
    );
    const bar = new THREE.Mesh(barGeo, barMat);
    bar.position.set(0, 8.0, 0);
    bar.castShadow = false;
    gantryGroup.add(bar);

    // Glowing LED Motorsport Start/Finish Banner (front & back faces)
    const bannerTex = this.createStartBannerTexture();
    const bannerGeo = this.trackGeo(new THREE.PlaneGeometry(this.track.width + 2.2, 1.28));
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

    const frontBanner = new THREE.Mesh(bannerGeo, bannerMat);
    frontBanner.position.set(0, 8.0, 0.72);
    frontBanner.castShadow = false;
    gantryGroup.add(frontBanner);

    const backBanner = new THREE.Mesh(bannerGeo, bannerMat);
    backBanner.position.set(0, 8.0, -0.72);
    backBanner.rotation.y = Math.PI;
    backBanner.castShadow = false;
    gantryGroup.add(backBanner);

    // 5 Glowing Motorsport Start-Light Pods hanging along bottom of crossbar
    this.startLightMats = [];
    const podHousingGeo = this.trackGeo(new THREE.BoxGeometry(0.62, 0.52, 0.84));
    const podBulbGeo = this.trackGeo(new THREE.SphereGeometry(0.21, 12, 10));

    for (const podX of [-3.4, -1.7, 0, 1.7, 3.4]) {
      const housing = new THREE.Mesh(podHousingGeo, pillarMat);
      housing.position.set(podX, 6.96, 0);
      housing.castShadow = false;
      gantryGroup.add(housing);

      const podMat = this.trackMat(
        new THREE.MeshStandardMaterial({
          color: '#FF2A4B',
          emissive: '#FF2A4B',
          emissiveIntensity: 0.35,
          roughness: 0.2,
          toneMapped: false
        })
      );
      this.startLightMats.push(podMat);

      const bulb = new THREE.Mesh(podBulbGeo, podMat);
      bulb.position.set(podX, 6.96, 0);
      bulb.scale.set(1, 1, 2.2);
      bulb.castShadow = false;
      gantryGroup.add(bulb);
    }

    this.setStartLights('idle');
    this.group.add(gantryGroup);
  }

  setStartLights(mode: 'idle' | 3 | 2 | 1 | 0): void {
    for (let i = 0; i < this.startLightMats.length; i++) {
      const mat = this.startLightMats[i];
      if (mode === 0) {
        mat.color.set('#34D399');
        mat.emissive.set('#34D399');
        mat.emissiveIntensity = 3.4;
      } else {
        mat.color.set('#FF2A4B');
        mat.emissive.set('#FF2A4B');
        if (mode === 'idle') {
          mat.emissiveIntensity = 0.35;
        } else if (mode === 3) {
          mat.emissiveIntensity = i < 2 ? 3.0 : 0.18;
        } else if (mode === 2) {
          mat.emissiveIntensity = i < 4 ? 3.0 : 0.18;
        } else {
          mat.emissiveIntensity = 3.2;
        }
      }
    }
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
    const wedgeMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#1E2430',
        roughness: 0.5,
        metalness: 0.55
      })
    );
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
    const amberStripMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#FFB347',
        emissive: '#FFB347',
        emissiveIntensity: 2.1,
        roughness: 0.2,
        toneMapped: false
      })
    );
    const cyanStripMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#2EE8FF',
        emissive: '#2EE8FF',
        emissiveIntensity: 2.1,
        roughness: 0.2,
        toneMapped: false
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
      const roadPitch = Math.atan2(spEnd.y - spStart.y, length);

      const rampGroup = new THREE.Group();
      rampGroup.position.set(sx, spStart.y + 0.02, sz);
      rampGroup.rotation.order = 'YXZ';
      rampGroup.rotation.y = yaw;
      rampGroup.rotation.x = -roadPitch;

      // Solid sculpted extruded triangle wedge: 0..length runs along +Z up to ramp.height
      const shape = new THREE.Shape();
      shape.moveTo(0, 0);
      shape.lineTo(length, 0);
      shape.lineTo(length, ramp.height);
      shape.closePath();

      const wedgeGeo = this.trackGeo(
        new THREE.ExtrudeGeometry(shape, { depth: rampWidth, bevelEnabled: false })
      );
      wedgeGeo.translate(0, 0, -rampWidth * 0.5);
      wedgeGeo.rotateY(-Math.PI / 2);
      wedgeGeo.computeVertexNormals();

      const wedgeMesh = new THREE.Mesh(wedgeGeo, wedgeMat);
      wedgeMesh.castShadow = true;
      wedgeMesh.receiveShadow = true;
      rampGroup.add(wedgeMesh);

      // Sloped chevron launch deck
      const slopeLen = Math.hypot(length, ramp.height);
      const slopeAngle = Math.atan2(ramp.height, length);
      const deckGeo = this.trackGeo(
        new THREE.PlaneGeometry(Math.max(0.5, rampWidth - 0.34), slopeLen)
      );
      deckGeo.rotateX(-Math.PI / 2);
      deckGeo.rotateY(Math.PI);

      const deckMesh = new THREE.Mesh(deckGeo, rampMat);
      deckMesh.position.set(0, ramp.height * 0.5 + 0.02, length * 0.5);
      deckMesh.rotation.x = -slopeAngle;
      deckMesh.castShadow = false;
      deckMesh.receiveShadow = true;
      rampGroup.add(deckMesh);

      // Twin glowing neon amber & cyan guide strips along left/right sloped top edges
      const stripGeo = this.trackGeo(new THREE.BoxGeometry(0.14, 0.1, slopeLen));
      const edgeOffset = Math.max(0.25, rampWidth * 0.5 - 0.08);

      const leftStrip = new THREE.Mesh(stripGeo, amberStripMat);
      leftStrip.position.set(-edgeOffset, ramp.height * 0.5 + 0.05, length * 0.5);
      leftStrip.rotation.x = -slopeAngle;
      leftStrip.castShadow = false;
      rampGroup.add(leftStrip);

      const rightStrip = new THREE.Mesh(stripGeo, cyanStripMat);
      rightStrip.position.set(edgeOffset, ramp.height * 0.5 + 0.05, length * 0.5);
      rightStrip.rotation.x = -slopeAngle;
      rightStrip.castShadow = false;
      rampGroup.add(rightStrip);

      this.group.add(rampGroup);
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

  private buildInstancedArches(quality: QualityPreset): void {
    const step = quality === 'low' ? 18 : 11;
    const samples = this.track.samples;
    const halfW = this.track.width * 0.5;
    const kind = this.track.theme.sceneryKind;

    const primaryHex =
      kind === 'gridway' ? '#2EE8FF' : kind === 'harbor' ? '#FFB347' : '#FFA94D';
    const secondaryHex =
      kind === 'gridway' ? '#FF3B9A' : kind === 'harbor' ? '#FF5E7E' : '#EAF6FF';

    const archIndices: number[] = [];
    for (let i = 0; i < samples.length; i += step) {
      // Avoid overlapping the start/finish gantry and starting grid zone
      if (i < 6 || i > samples.length - 8) continue;
      archIndices.push(i);
    }
    if (archIndices.length === 0) return;

    const frameMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#171c26',
        roughness: 0.42,
        metalness: 0.62
      })
    );
    const primaryGlowMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: primaryHex,
        emissive: primaryHex,
        emissiveIntensity: 2.2,
        roughness: 0.2,
        toneMapped: false
      })
    );
    const secondaryGlowMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: secondaryHex,
        emissive: secondaryHex,
        emissiveIntensity: 2.2,
        roughness: 0.2,
        toneMapped: false
      })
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

    const spanW = this.track.width + 4.4;
    const pillarGeo = this.trackGeo(new THREE.BoxGeometry(0.55, 8.6, 0.72));
    const beamGeo = this.trackGeo(new THREE.BoxGeometry(spanW, 0.52, 0.78));
    const pillarTubeGeo = this.trackGeo(new THREE.BoxGeometry(0.26, 6.2, 0.32));
    const armTubeGeo = this.trackGeo(new THREE.BoxGeometry(spanW * 0.42, 0.26, 0.34));
    const poolGeo = this.trackGeo(new THREE.PlaneGeometry(this.track.width + 1.5, 11));
    poolGeo.rotateX(-Math.PI / 2);

    const pillars = new THREE.InstancedMesh(pillarGeo, frameMat, archIndices.length * 2);
    const beams = new THREE.InstancedMesh(beamGeo, frameMat, archIndices.length);
    const primaryTubes = new THREE.InstancedMesh(pillarTubeGeo, primaryGlowMat, archIndices.length * 2);
    const secondaryTubes = new THREE.InstancedMesh(pillarTubeGeo, secondaryGlowMat, archIndices.length * 2);
    const primaryTops = new THREE.InstancedMesh(armTubeGeo, primaryGlowMat, archIndices.length);
    const secondaryTops = new THREE.InstancedMesh(armTubeGeo, secondaryGlowMat, archIndices.length);
    const pools = new THREE.InstancedMesh(poolGeo, poolMat, archIndices.length);

    pillars.castShadow = false;
    beams.castShadow = false;
    primaryTubes.castShadow = false;
    secondaryTubes.castShadow = false;
    primaryTops.castShadow = false;
    secondaryTops.castShadow = false;
    pools.castShadow = false;

    const dummy = new THREE.Object3D();
    const lateralDist = halfW + 2.2;
    const tubeLateral = halfW + 1.75;

    let pIdx = 0;
    for (let a = 0; a < archIndices.length; a++) {
      const sp = samples[archIndices[a]];
      const yaw = Math.atan2(sp.tx, sp.tz);

      for (const side of [-1, 1]) {
        dummy.position.set(
          sp.x + sp.nx * side * lateralDist,
          sp.y + 4.3,
          sp.z + sp.nz * side * lateralDist
        );
        dummy.rotation.set(0, yaw, side * 0.14);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        pillars.setMatrixAt(pIdx, dummy.matrix);

        dummy.position.set(
          sp.x + sp.nx * side * tubeLateral,
          sp.y + 4.0,
          sp.z + sp.nz * side * tubeLateral
        );
        dummy.rotation.set(0, yaw, side * 0.14);
        dummy.updateMatrix();
        if (side === -1) {
          primaryTubes.setMatrixAt(a * 2, dummy.matrix);
          dummy.position.set(
            sp.x + sp.nx * side * (tubeLateral + 0.55),
            sp.y + 4.1,
            sp.z + sp.nz * side * (tubeLateral + 0.55)
          );
          dummy.updateMatrix();
          secondaryTubes.setMatrixAt(a * 2, dummy.matrix);
        } else {
          secondaryTubes.setMatrixAt(a * 2 + 1, dummy.matrix);
          dummy.position.set(
            sp.x + sp.nx * side * (tubeLateral + 0.55),
            sp.y + 4.1,
            sp.z + sp.nz * side * (tubeLateral + 0.55)
          );
          dummy.updateMatrix();
          primaryTubes.setMatrixAt(a * 2 + 1, dummy.matrix);
        }
        pIdx++;
      }

      dummy.position.set(sp.x, sp.y + 8.35, sp.z);
      dummy.rotation.set(0, yaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      beams.setMatrixAt(a, dummy.matrix);

      // Angled twin LED roof bars (NFS Heat portal framing)
      const topQuarter = spanW * 0.22;
      dummy.position.set(
        sp.x - sp.nx * topQuarter,
        sp.y + 7.85,
        sp.z - sp.nz * topQuarter
      );
      dummy.rotation.set(0, yaw, 0.16);
      dummy.updateMatrix();
      primaryTops.setMatrixAt(a, dummy.matrix);

      dummy.position.set(
        sp.x + sp.nx * topQuarter,
        sp.y + 7.85,
        sp.z + sp.nz * topQuarter
      );
      dummy.rotation.set(0, yaw, -0.16);
      dummy.updateMatrix();
      secondaryTops.setMatrixAt(a, dummy.matrix);

      // Wet road neon puddle reflection under the gate
      dummy.position.set(sp.x, sp.y + 0.045, sp.z);
      dummy.rotation.set(-sp.slope, yaw, 0);
      dummy.updateMatrix();
      pools.setMatrixAt(a, dummy.matrix);
    }

    pillars.instanceMatrix.needsUpdate = true;
    beams.instanceMatrix.needsUpdate = true;
    primaryTubes.instanceMatrix.needsUpdate = true;
    secondaryTubes.instanceMatrix.needsUpdate = true;
    primaryTops.instanceMatrix.needsUpdate = true;
    secondaryTops.instanceMatrix.needsUpdate = true;
    pools.instanceMatrix.needsUpdate = true;

    this.group.add(pillars, beams, primaryTubes, secondaryTubes, primaryTops, secondaryTops, pools);
  }

  private buildCornerChevrons(): void {
    const samples = this.track.samples;
    const n = samples.length;
    const halfW = this.track.width * 0.5;
    const placements: Array<{ sp: (typeof samples)[number]; side: number; yaw: number }> = [];

    for (let i = 0; i < n; i += 2) {
      const prev = samples[(i - 2 + n) % n];
      const sp = samples[i];
      const next = samples[(i + 2) % n];
      const cross = prev.tx * next.tz - prev.tz * next.tx;
      if (Math.abs(cross) <= 0.055) continue;
      const side = cross > 0 ? -1 : 1;
      const yaw = Math.atan2(sp.tx, sp.tz);
      placements.push({ sp, side, yaw });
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
    const postMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#1b202b',
        roughness: 0.55,
        metalness: 0.45
      })
    );

    const signGeo = this.trackGeo(new THREE.BoxGeometry(2.8, 1.45, 0.16));
    const postGeo = this.trackGeo(new THREE.BoxGeometry(0.16, 1.9, 0.16));

    const signs = new THREE.InstancedMesh(signGeo, signMat, placements.length);
    const posts = new THREE.InstancedMesh(postGeo, postMat, placements.length);
    signs.castShadow = false;
    posts.castShadow = false;

    const dummy = new THREE.Object3D();
    const lateral = halfW + 1.9;

    for (let k = 0; k < placements.length; k++) {
      const { sp, side, yaw } = placements[k];
      const sx = sp.x + sp.nx * side * lateral;
      const sz = sp.z + sp.nz * side * lateral;
      const faceYaw = yaw + (side > 0 ? -0.32 : 0.32);

      dummy.position.set(sx, sp.y + 1.85, sz);
      dummy.rotation.set(0, faceYaw, 0);
      dummy.scale.set(side < 0 ? -1 : 1, 1, 1);
      dummy.updateMatrix();
      signs.setMatrixAt(k, dummy.matrix);

      dummy.position.set(sx, sp.y + 0.95, sz);
      dummy.rotation.set(0, faceYaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      posts.setMatrixAt(k, dummy.matrix);
    }

    signs.instanceMatrix.needsUpdate = true;
    posts.instanceMatrix.needsUpdate = true;
    this.group.add(signs, posts);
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

  private buildNeonBillboards(): void {
    const samples = this.track.samples;
    const n = samples.length;
    if (n < 20) return;

    const halfW = this.track.width * 0.5;
    const lateral = halfW + 4.4;
    const minSampleGap = Math.max(4, Math.floor(n / 18));

    interface BillboardPlacement {
      px: number;
      py: number;
      pz: number;
      faceYaw: number;
    }

    const placements: BillboardPlacement[] = [];
    const pickedIndices: number[] = [];

    const tryCollect = (maxCross: number): void => {
      for (let i = 8; i < n - 10; i += 2) {
        if (placements.length >= 14) break;
        if (pickedIndices.some((prevIdx) => Math.abs(prevIdx - i) < minSampleGap)) continue;

        const prev = samples[(i - 2 + n) % n];
        const sp = samples[i];
        const next = samples[(i + 2) % n];
        const cross = prev.tx * next.tz - prev.tz * next.tx;
        if (Math.abs(cross) > maxCross) continue;

        const side = placements.length % 2 === 0 ? 1 : -1;
        const px = sp.x + sp.nx * side * lateral;
        const pz = sp.z + sp.nz * side * lateral;
        if (!this.isSafePropSpot(px, pz, halfW + 3.5)) continue;

        const yaw = Math.atan2(sp.tx, sp.tz);
        placements.push({
          px,
          py: sp.y + 3.4,
          pz,
          faceYaw: yaw + side * 0.28
        });
        pickedIndices.push(i);
      }
    };

    tryCollect(0.05);
    if (placements.length < 10) {
      tryCollect(0.12);
    }
    if (placements.length === 0) return;

    const texA = this.createBillboardTexture('APEXLINE NITRO', 'TURBO GP // SERIES', '#2EE8FF', '#FF3B9A');
    const texB = this.createBillboardTexture('DRIFT CLUB', 'BLUR ZONE // PRO', '#FFB347', '#2EE8FF');

    const matA = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: texA,
        emissive: '#ffffff',
        emissiveMap: texA,
        emissiveIntensity: 1.35,
        roughness: 0.3,
        metalness: 0.15,
        toneMapped: false
      })
    );
    const matB = this.trackMat(
      new THREE.MeshStandardMaterial({
        map: texB,
        emissive: '#ffffff',
        emissiveMap: texB,
        emissiveIntensity: 1.35,
        roughness: 0.3,
        metalness: 0.15,
        toneMapped: false
      })
    );
    const poleMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#171c26',
        roughness: 0.5,
        metalness: 0.55
      })
    );

    const boardGeo = this.trackGeo(new THREE.BoxGeometry(5.4, 2.5, 0.26));
    const poleGeo = this.trackGeo(new THREE.BoxGeometry(0.24, 3.8, 0.24));

    const countA = Math.ceil(placements.length / 2);
    const countB = Math.floor(placements.length / 2);
    const boardsA = new THREE.InstancedMesh(boardGeo, matA, countA);
    const boardsB = countB > 0 ? new THREE.InstancedMesh(boardGeo, matB, countB) : null;
    const poles = new THREE.InstancedMesh(poleGeo, poleMat, placements.length * 2);

    boardsA.castShadow = false;
    if (boardsB) boardsB.castShadow = false;
    poles.castShadow = false;

    const dummy = new THREE.Object3D();
    let idxA = 0;
    let idxB = 0;
    let poleIdx = 0;

    for (let k = 0; k < placements.length; k++) {
      const p = placements[k];
      dummy.position.set(p.px, p.py, p.pz);
      dummy.rotation.set(0, p.faceYaw, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();

      if (k % 2 === 0 || !boardsB) {
        boardsA.setMatrixAt(idxA++, dummy.matrix);
      } else {
        boardsB.setMatrixAt(idxB++, dummy.matrix);
      }

      const cosY = Math.cos(p.faceYaw);
      const sinY = Math.sin(p.faceYaw);
      for (const offset of [-1.75, 1.75]) {
        dummy.position.set(p.px + cosY * offset, p.py - 1.9, p.pz - sinY * offset);
        dummy.rotation.set(0, p.faceYaw, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        poles.setMatrixAt(poleIdx++, dummy.matrix);
      }
    }

    boardsA.instanceMatrix.needsUpdate = true;
    poles.instanceMatrix.needsUpdate = true;
    this.group.add(boardsA, poles);
    if (boardsB) {
      boardsB.instanceMatrix.needsUpdate = true;
      this.group.add(boardsB);
    }
  }

  private buildInstancedScenery(quality: QualityPreset): void {
    const step = quality === 'low' ? 6 : quality === 'medium' ? 3 : 2;
    const samples = this.track.samples;
    const halfW = this.track.width * 0.5;
    const kind = this.track.theme.sceneryKind;
    const lampHex =
      kind === 'gridway' ? '#2EE8FF' : kind === 'harbor' ? '#FFC27A' : '#FFE0A3';

    // 1. Close-In Roadside Street Lamps (slender pole + overhanging arm + blooming lamp head)
    const lampIndices: number[] = [];
    for (let i = 0; i < samples.length; i += step) {
      lampIndices.push(i);
    }

    const poleGeo = this.trackGeo(new THREE.BoxGeometry(0.24, 6.8, 0.24));
    const armGeo = this.trackGeo(new THREE.BoxGeometry(2.4, 0.16, 0.18));
    const headGeo = this.trackGeo(new THREE.BoxGeometry(0.95, 0.14, 0.36));

    const poleMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: '#202634',
        roughness: 0.45,
        metalness: 0.65
      })
    );
    const headMat = this.trackMat(
      new THREE.MeshStandardMaterial({
        color: lampHex,
        emissive: lampHex,
        emissiveIntensity: 2.2,
        roughness: 0.2,
        toneMapped: false
      })
    );

    const totalLamps = lampIndices.length * 2;
    const poles = new THREE.InstancedMesh(poleGeo, poleMat, totalLamps);
    const arms = new THREE.InstancedMesh(armGeo, poleMat, totalLamps);
    const heads = new THREE.InstancedMesh(headGeo, headMat, totalLamps);
    poles.castShadow = false;
    arms.castShadow = false;
    heads.castShadow = false;

    const dummy = new THREE.Object3D();
    const poleDist = halfW + 2.2;
    const armDist = halfW + 1.15;
    const headDist = halfW + 0.35;

    let pIdx = 0;
    for (const i of lampIndices) {
      const sp = samples[i];
      const yaw = Math.atan2(sp.tx, sp.tz);
      for (const side of [-1, 1]) {
        dummy.position.set(sp.x + sp.nx * side * poleDist, sp.y + 3.4, sp.z + sp.nz * side * poleDist);
        dummy.rotation.set(0, yaw, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        poles.setMatrixAt(pIdx, dummy.matrix);

        dummy.position.set(sp.x + sp.nx * side * armDist, sp.y + 6.72, sp.z + sp.nz * side * armDist);
        dummy.rotation.set(0, yaw, side * -0.08);
        dummy.updateMatrix();
        arms.setMatrixAt(pIdx, dummy.matrix);

        dummy.position.set(sp.x + sp.nx * side * headDist, sp.y + 6.62, sp.z + sp.nz * side * headDist);
        dummy.rotation.set(0, yaw, 0);
        dummy.updateMatrix();
        heads.setMatrixAt(pIdx, dummy.matrix);

        pIdx++;
      }
    }
    poles.instanceMatrix.needsUpdate = true;
    arms.instanceMatrix.needsUpdate = true;
    heads.instanceMatrix.needsUpdate = true;
    this.group.add(poles, arms, heads);

    // 2. Real 3D-modeled GLB world scenery (GPU-instanced per model asset)
    this.buildRealWorldScenery(quality);
  }

  private isSafePropSpot(px: number, pz: number, minClearance: number): boolean {
    const minSq = minClearance * minClearance;
    const samples = this.track.samples;
    for (let i = 0; i < samples.length; i++) {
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

    const clearanceFor = (targetH: number, whRatio: number, maxScale = 1): number =>
      halfW + 3.2 + 0.5 * Math.SQRT2 * (targetH * maxScale * whRatio);

    // Paddock tents & pit garages flanking Start/Finish straight
    const tentsBatch = addBatch('/models/env/decoration-tents.glb', 4.8);
    const tentsClear = clearanceFor(4.8, 2.38);
    const garageBatch = addBatch('/models/env/building-garage.glb', 6.5);
    const garageClear = clearanceFor(6.5, 1.82);
    for (const sFrac of [0.95, 0.985, 0.02]) {
      const sp = sampleTrackAtS(this.track, sFrac * this.track.length);
      const yaw = Math.atan2(sp.tx, sp.tz);
      const isGarage = sFrac === 0.985;
      const minClear = isGarage ? garageClear : tentsClear;
      for (const side of [-1, 1]) {
        const dist = minClear + 1.0;
        const px = sp.x + sp.nx * side * dist;
        const pz = sp.z + sp.nz * side * dist;
        if (this.isSafePropSpot(px, pz, minClear)) {
          if (isGarage) {
            garageBatch.transforms.push(makeMatrix(px, sp.y - 0.35, pz, yaw + (side === 1 ? -Math.PI / 2 : Math.PI / 2)));
          } else {
            tentsBatch.transforms.push(makeMatrix(px, sp.y - 0.35, pz, yaw + (side === 1 ? -Math.PI / 2 : Math.PI / 2)));
          }
        }
      }
    }

    const baseCount = quality === 'low' ? 55 : quality === 'medium' ? 95 : 120;

    if (kind === 'gridway') {
      // Midnight Gridway: Close-in Downtown Street-Racing Skyline & Boulevard Trees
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
        const sIdx = Math.floor(((i + 0.5) / count) * samples.length) % samples.length;
        const sp = samples[sIdx];
        const yaw = Math.atan2(sp.tx, sp.tz);
        const side = i % 2 === 0 ? 1 : -1;
        const spec = bSpecs[i % bSpecs.length];
        const dist = spec.clearance + 1.0 + ((i * 7) % 10.5);
        const px = sp.x + sp.nx * side * dist;
        const pz = sp.z + sp.nz * side * dist;
        if (this.isSafePropSpot(px, pz, spec.clearance)) {
          const s = 0.9 + ((i * 17) % 5) * 0.1;
          spec.batch.transforms.push(makeMatrix(px, -0.35, pz, yaw + (side === 1 ? -Math.PI / 2 : Math.PI / 2), s));
        }

        const treeDist = treeClear + 1.0 + ((i * 3) % 5);
        const tx = sp.x - sp.nx * side * treeDist;
        const tz = sp.z - sp.nz * side * treeDist;
        if (this.isSafePropSpot(tx, tz, treeClear)) {
          treesBatch.transforms.push(makeMatrix(tx, -0.35, tz, (i * 1.3) % Math.PI));
        }
      }
    } else if (kind === 'canyon') {
      // Apex Canyon: Close-In Alpine Pines, Dense Forest Clusters & Summit Wind Turbines
      const maxScale = 1.48;
      const pineBatch = addBatch('/models/env/alpine-pine.glb', 13);
      const pineClear = clearanceFor(13, 0.76, maxScale);
      const tallTreeBatch = addBatch('/models/env/grass-trees-tall.glb', 8.0);
      const tallTreeClear = clearanceFor(8.0, 1.41, maxScale);
      const forestBatch = addBatch('/models/env/decoration-forest.glb', 9.0);
      const forestClear = clearanceFor(9.0, 1.88, maxScale);
      const turbineBatch = addBatch('/models/env/wind-turbine.glb', 26);
      const turbineClear = clearanceFor(26, 0.70, 1);

      const count = baseCount;
      for (let i = 0; i < count; i++) {
        const sIdx = Math.floor(((i + 0.3) / count) * samples.length) % samples.length;
        const sp = samples[sIdx];
        const side = i % 2 === 0 ? 1 : -1;
        const isTurbine = i % 11 === 0;
        const isForest = !isTurbine && i % 3 === 0;
        const isPine = !isTurbine && !isForest && i % 2 === 0;
        const minClear = isTurbine ? turbineClear : isForest ? forestClear : isPine ? pineClear : tallTreeClear;
        const offset = isTurbine ? (i * 7) % 10 : (i * 5) % 6.7;
        const dist = minClear + 1.0 + offset;
        const px = sp.x + sp.nx * side * dist;
        const pz = sp.z + sp.nz * side * dist;
        if (!this.isSafePropSpot(px, pz, minClear)) continue;

        const rot = (i * 0.9) % (Math.PI * 2);
        const scale = 0.88 + ((i * 23) % 6) * 0.12;
        if (isTurbine) {
          turbineBatch.transforms.push(makeMatrix(px, sp.y - 0.35, pz, rot, 1));
        } else if (isForest) {
          forestBatch.transforms.push(makeMatrix(px, sp.y - 0.35, pz, rot, scale));
        } else if (isPine) {
          pineBatch.transforms.push(makeMatrix(px, sp.y - 0.35, pz, rot, scale));
        } else {
          tallTreeBatch.transforms.push(makeMatrix(px, sp.y - 0.35, pz, rot, scale));
        }
      }
    } else {
      // Sunset Harbor: Close-In Coastal Trees, Hotels, Harbor Boats & Wind Turbines
      const turbineBatch = addBatch('/models/env/wind-turbine.glb', 26);
      const turbineClear = clearanceFor(26, 0.70, 1);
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
        const sIdx = Math.floor(((i + 0.4) / count) * samples.length) % samples.length;
        const sp = samples[sIdx];
        const yaw = Math.atan2(sp.tx, sp.tz);
        const side = i % 2 === 0 ? 1 : -1;
        const isTurbine = i % 10 === 0;
        const isBoat = !isTurbine && i % 9 === 0;
        const isHotel = !isTurbine && !isBoat && i % 5 === 0;
        const isSmallA = !isTurbine && !isBoat && !isHotel && i % 6 === 0;
        const isSmallC = !isTurbine && !isBoat && !isHotel && !isSmallA && i % 3 === 0;
        const isForest = !isTurbine && !isBoat && !isHotel && !isSmallA && !isSmallC && i % 2 === 0;

        const minClear = isTurbine
          ? turbineClear
          : isBoat
            ? boatClear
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
        const offset = isBuilding ? (i * 7) % 10 : (i * 5) % 6.7;
        const extraWaterOffset = isBoat ? 4.0 : 0;
        const dist = minClear + 1.0 + extraWaterOffset + offset;
        const px = sp.x + sp.nx * side * dist;
        const pz = sp.z + sp.nz * side * dist;
        if (!this.isSafePropSpot(px, pz, minClear)) continue;

        if (isTurbine) {
          turbineBatch.transforms.push(makeMatrix(px, -0.35, pz, yaw, 1));
        } else if (isBoat) {
          boatBatch.transforms.push(makeMatrix(px, -0.35, pz, yaw + 0.4, 1.2));
        } else if (isHotel) {
          hotelBatch.transforms.push(makeMatrix(px, -0.35, pz, yaw + (side === 1 ? -Math.PI / 2 : Math.PI / 2)));
        } else if (isSmallA) {
          smallABatch.transforms.push(makeMatrix(px, -0.35, pz, yaw + (side === 1 ? -Math.PI / 2 : Math.PI / 2)));
        } else if (isSmallC) {
          smallCBatch.transforms.push(makeMatrix(px, -0.35, pz, yaw + (side === 1 ? -Math.PI / 2 : Math.PI / 2)));
        } else if (isForest) {
          forestBatch.transforms.push(makeMatrix(px, -0.35, pz, (i * 1.1) % Math.PI));
        } else {
          tallTreeBatch.transforms.push(makeMatrix(px, -0.35, pz, (i * 1.7) % Math.PI));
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
