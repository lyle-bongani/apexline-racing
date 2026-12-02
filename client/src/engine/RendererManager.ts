import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';
import { FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import type { QualityPreset } from '@apexline/shared';

/**
 * Per-preset rendering budget.
 * - Render scale = renderer pixel ratio (CSS px -> drawing-buffer px). It is driven at runtime by
 *   the dynamic-resolution controller between `minScale` and `maxScale` (both capped by devicePixelRatio).
 * - Bloom runs as a tiny mip chain: level 0 is `bloomDiv` times smaller than the drawing buffer on each axis.
 */
interface PresetConfig {
  minScale: number;
  maxScale: number;
  startScale: number;
  post: boolean;
  msaa: number;
  fxaa: boolean;
  bloomDiv: number;
  bloomLevels: number;
  bloomStrength: number;
  bloomThreshold: number;
  bloomKnee: number;
  shadows: boolean;
}

const PRESETS: Record<QualityPreset, PresetConfig> = {
  low: {
    minScale: 0.5,
    maxScale: 0.85,
    startScale: 0.75,
    post: false,
    msaa: 0,
    fxaa: false,
    bloomDiv: 4,
    bloomLevels: 0,
    bloomStrength: 0,
    bloomThreshold: 1,
    bloomKnee: 0.5,
    shadows: false
  },
  medium: {
    minScale: 0.6,
    maxScale: 1.0,
    startScale: 0.85,
    post: true,
    msaa: 0,
    fxaa: true,
    bloomDiv: 4,
    bloomLevels: 2,
    bloomStrength: 0.62,
    bloomThreshold: 1.0,
    bloomKnee: 0.45,
    shadows: false
  },
  high: {
    minScale: 0.75,
    maxScale: 1.5,
    startScale: 1.0,
    post: true,
    msaa: 4,
    fxaa: false,
    bloomDiv: 2,
    bloomLevels: 3,
    bloomStrength: 0.7,
    bloomThreshold: 0.95,
    bloomKnee: 0.5,
    shadows: true
  }
};

/** Frame budget the dynamic-resolution controller tries to hold (60 FPS). */
const TARGET_FRAME_MS = 16.6;
/** Median frame time above this -> drop render scale. */
const OVER_BUDGET_MS = 17.6;
/** Median frame time below this (vsync-locked at 60Hz or faster) -> eligible to raise render scale. */
const UNDER_BUDGET_MS = 16.95;
const DRS_WINDOW_MS = 1000;
const DRS_STEP = 0.05;
const SHADOW_HALF_EXTENT = 72;
const SHADOW_MAP_SIZE = 1024;
const SUN_OFFSET = new THREE.Vector3(95, 130, -85);

const FULLSCREEN_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

/** 4-tap bilinear box downsample (covers 4x4 source texels). PREFILTER adds soft-knee threshold + Karis anti-firefly weighting. */
const DOWNSAMPLE_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 srcTexel;
uniform float threshold;
uniform float knee;
varying vec2 vUv;

#ifdef PREFILTER
vec3 prefilter(vec3 c) {
  c = min(c, vec3(64.0));
  float br = max(c.r, max(c.g, c.b));
  float rq = clamp(br - threshold + knee, 0.0, 2.0 * knee);
  rq = (rq * rq) / (4.0 * knee + 1e-4);
  float contrib = max(rq, br - threshold) / max(br, 1e-4);
  return c * contrib;
}
float karis(vec3 c) {
  return 1.0 / (1.0 + dot(c, vec3(0.2126, 0.7152, 0.0722)));
}
#endif

void main() {
  vec3 a = texture2D(tSrc, vUv + srcTexel * vec2(-1.0, -1.0)).rgb;
  vec3 b = texture2D(tSrc, vUv + srcTexel * vec2( 1.0, -1.0)).rgb;
  vec3 c = texture2D(tSrc, vUv + srcTexel * vec2(-1.0,  1.0)).rgb;
  vec3 d = texture2D(tSrc, vUv + srcTexel * vec2( 1.0,  1.0)).rgb;
#ifdef PREFILTER
  a = prefilter(a); b = prefilter(b); c = prefilter(c); d = prefilter(d);
  float wa = karis(a), wb = karis(b), wc = karis(c), wd = karis(d);
  vec3 col = (a * wa + b * wb + c * wc + d * wd) / (wa + wb + wc + wd);
#else
  vec3 col = (a + b + c + d) * 0.25;
#endif
  gl_FragColor = vec4(col, 1.0);
}
`;

/** 9-tap gaussian in 5 bilinear fetches. */
const BLUR_FRAG = /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 dir;
varying vec2 vUv;
void main() {
  vec2 o1 = dir * 1.3846153846;
  vec2 o2 = dir * 3.2307692308;
  vec3 col = texture2D(tSrc, vUv).rgb * 0.2270270270;
  col += texture2D(tSrc, vUv + o1).rgb * 0.3162162162;
  col += texture2D(tSrc, vUv - o1).rgb * 0.3162162162;
  col += texture2D(tSrc, vUv + o2).rgb * 0.0702702703;
  col += texture2D(tSrc, vUv - o2).rgb * 0.0702702703;
  gl_FragColor = vec4(col, 1.0);
}
`;

/**
 * Single full-res finishing pass: (optional FXAA) + bloom add + vignette + ACES tonemap (via three's
 * renderer.toneMapping, injected because we draw to the screen) + subtle filmic grade + sRGB encode + dither.
 * Replaces both UnrealBloom's full-res additive blend and OutputPass.
 */
const COMPOSITE_FRAG = /* glsl */ `
uniform sampler2D tScene;
uniform sampler2D tBloom0;
uniform sampler2D tBloom1;
uniform sampler2D tBloom2;
uniform vec2 texel;
uniform vec3 bloomWeights;
uniform float bloomStrength;
uniform float vignetteStrength;
uniform float saturation;
uniform float contrast;
uniform vec3 shadowTint;
uniform vec3 highlightTint;
varying vec2 vUv;

float lumaOf(vec3 c) {
  c = c / (1.0 + c);
  return dot(c, vec3(0.299, 0.587, 0.114));
}

vec3 sampleScene(vec2 uv) {
#ifdef USE_FXAA
  vec3 rgbM = texture2D(tScene, uv).rgb;
  vec3 rgbNW = texture2D(tScene, uv + vec2(-1.0, -1.0) * texel).rgb;
  vec3 rgbNE = texture2D(tScene, uv + vec2( 1.0, -1.0) * texel).rgb;
  vec3 rgbSW = texture2D(tScene, uv + vec2(-1.0,  1.0) * texel).rgb;
  vec3 rgbSE = texture2D(tScene, uv + vec2( 1.0,  1.0) * texel).rgb;
  float lM = lumaOf(rgbM);
  float lNW = lumaOf(rgbNW);
  float lNE = lumaOf(rgbNE);
  float lSW = lumaOf(rgbSW);
  float lSE = lumaOf(rgbSE);
  float lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE)));
  float lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));
  if (lMax - lMin < max(0.0312, lMax * 0.125)) return rgbM;
  vec2 d = vec2(-((lNW + lNE) - (lSW + lSE)), ((lNW + lSW) - (lNE + lSE)));
  float dirReduce = max((lNW + lNE + lSW + lSE) * (0.25 * 0.125), 1.0 / 128.0);
  float rcpDirMin = 1.0 / (min(abs(d.x), abs(d.y)) + dirReduce);
  d = clamp(d * rcpDirMin, vec2(-8.0), vec2(8.0)) * texel;
  vec3 rgbA = 0.5 * (texture2D(tScene, uv + d * (1.0 / 3.0 - 0.5)).rgb +
                     texture2D(tScene, uv + d * (2.0 / 3.0 - 0.5)).rgb);
  vec3 rgbB = rgbA * 0.5 + 0.25 * (texture2D(tScene, uv - d * 0.5).rgb +
                                   texture2D(tScene, uv + d * 0.5).rgb);
  float lB = lumaOf(rgbB);
  return (lB < lMin || lB > lMax) ? rgbA : rgbB;
#else
  return texture2D(tScene, uv).rgb;
#endif
}

void main() {
  vec3 col = sampleScene(vUv);

#if BLOOM_LEVELS > 0
  vec3 bloom = texture2D(tBloom0, vUv).rgb * bloomWeights.x;
#if BLOOM_LEVELS > 1
  bloom += texture2D(tBloom1, vUv).rgb * bloomWeights.y;
#endif
#if BLOOM_LEVELS > 2
  bloom += texture2D(tBloom2, vUv).rgb * bloomWeights.z;
#endif
  col += bloom * bloomStrength;
#endif

  // Soft cinematic vignette (linear, pre-tonemap so highlights still punch through)
  vec2 vc = vUv - 0.5;
  float vig = 1.0 - vignetteStrength * smoothstep(0.18, 0.62, dot(vc, vc) * 1.6);
  col *= vig;

  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>

  // Filmic grade in display-referred linear: gentle contrast S, saturation, split-tone
  vec3 g = clamp(gl_FragColor.rgb, 0.0, 1.0);
  float l = dot(g, vec3(0.2126, 0.7152, 0.0722));
  g = mix(vec3(l), g, saturation);
  g = clamp((g - 0.18) * contrast + 0.18, 0.0, 1.0);
  g *= mix(shadowTint, highlightTint, smoothstep(0.05, 0.6, l));
  gl_FragColor.rgb = g;

  #include <colorspace_fragment>

  // Ordered-ish hash dither kills 8-bit banding in sky gradients and bloom falloff
  float n = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  gl_FragColor.rgb += (n - 0.5) / 255.0;
}
`;

interface BloomLevel {
  a: THREE.WebGLRenderTarget;
  b: THREE.WebGLRenderTarget;
}

export interface EnvironmentHDROptions {
  /** Also use the HDR panorama as the visible sky (scene.background). Default false. */
  background?: boolean;
  /** scene.environmentIntensity while the HDR is active. Default 0.65. */
  intensity?: number;
  /** Y rotation (radians) applied to environment and background. Default 0. */
  rotationY?: number;
}

export interface RenderScaleInfo {
  scale: number;
  min: number;
  max: number;
  dynamic: boolean;
}

export class RendererManager {
  public readonly renderer: THREE.WebGLRenderer;
  public readonly scene: THREE.Scene;
  public readonly camera: THREE.PerspectiveCamera;
  public readonly ambientLight: THREE.HemisphereLight;
  public readonly sunLight: THREE.DirectionalLight;
  public quality: QualityPreset = 'medium';
  public fps = 60;

  private frames = 0;
  private fpsAccum = 0;
  private resizeObserver: ResizeObserver;
  private cfg: PresetConfig = PRESETS.medium;

  // ---- Environment / IBL ----
  private roomEnvRT: THREE.WebGLRenderTarget;
  private hdrEnvRT: THREE.WebGLRenderTarget | null = null;
  private hdrBackground: THREE.Texture | null = null;
  private hdrPrevBackground: THREE.Scene['background'] = null;
  private envLoadToken = 0;
  private readonly roomEnvIntensity = 0.58;

  // ---- Post pipeline (custom, replaces EffectComposer + UnrealBloom + OutputPass) ----
  private sceneRT: THREE.WebGLRenderTarget;
  private bloomLevels: BloomLevel[] = [];
  private quad: FullScreenQuad;
  private prefilterMat: THREE.ShaderMaterial;
  private downsampleMat: THREE.ShaderMaterial;
  private blurMat: THREE.ShaderMaterial;
  private compositeMat: THREE.ShaderMaterial;
  private readonly bufSize = new THREE.Vector2();

  // ---- Dynamic resolution ----
  private dynamicRes = true;
  private scale = 0.85;
  private minScale = 0.6;
  private maxScale = 1.0;
  private drsSamples: number[] = [];
  private drsWindowStart = 0;
  private drsLastChangeAt = 0;
  private drsLastIncreaseAt = -1e9;
  private drsGoodStreak = 0;
  private drsCeiling = Infinity;
  private drsCeilingUntil = 0;
  private drsHoldDecreaseUntil = 0;
  private drsPendingCheck: { prevMedian: number } | null = null;
  private lastRenderAt = 0;

  // scratch
  private readonly sx = new THREE.Vector3();
  private readonly sy = new THREE.Vector3();
  private readonly sz = new THREE.Vector3();
  private readonly sp = new THREE.Vector3();

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance'
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.94;
    // Stats accumulate across all passes of a frame; reset once per frame in render().
    this.renderer.info.autoReset = false;

    this.scene = new THREE.Scene();

    // Pre-bake lightweight IBL RoomEnvironment once so real PBR GLB cars & metallic trim gleam cleanly
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const roomEnv = new RoomEnvironment();
    this.roomEnvRT = pmrem.fromScene(roomEnv, 0.04);
    this.scene.environment = this.roomEnvRT.texture;
    this.scene.environmentIntensity = this.roomEnvIntensity;
    roomEnv.dispose();
    pmrem.dispose();

    this.camera = new THREE.PerspectiveCamera(64, window.innerWidth / Math.max(1, window.innerHeight), 0.3, 950);

    this.ambientLight = new THREE.HemisphereLight('#d8e2ff', '#1b202a', 0.58);
    this.scene.add(this.ambientLight);

    this.sunLight = new THREE.DirectionalLight('#ffdcb3', 1.22);
    this.sunLight.position.copy(SUN_OFFSET);
    this.sunLight.castShadow = true;
    const sc = this.sunLight.shadow.camera;
    sc.near = 20;
    sc.far = 340;
    sc.left = -SHADOW_HALF_EXTENT;
    sc.right = SHADOW_HALF_EXTENT;
    sc.top = SHADOW_HALF_EXTENT;
    sc.bottom = -SHADOW_HALF_EXTENT;
    this.sunLight.shadow.bias = -0.0004;
    this.sunLight.shadow.normalBias = 0.025;
    this.sunLight.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);

    // ---- Post resources ----
    this.sceneRT = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.HalfFloatType,
      depthBuffer: true,
      stencilBuffer: false
    });
    this.quad = new FullScreenQuad();

    this.prefilterMat = new THREE.ShaderMaterial({
      name: 'ApexBloomPrefilter',
      defines: { PREFILTER: '' },
      uniforms: {
        tSrc: { value: null },
        srcTexel: { value: new THREE.Vector2() },
        threshold: { value: 1 },
        knee: { value: 0.5 }
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: DOWNSAMPLE_FRAG,
      depthTest: false,
      depthWrite: false,
      toneMapped: false
    });
    this.downsampleMat = new THREE.ShaderMaterial({
      name: 'ApexBloomDownsample',
      uniforms: {
        tSrc: { value: null },
        srcTexel: { value: new THREE.Vector2() },
        threshold: { value: 0 },
        knee: { value: 0 }
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: DOWNSAMPLE_FRAG,
      depthTest: false,
      depthWrite: false,
      toneMapped: false
    });
    this.blurMat = new THREE.ShaderMaterial({
      name: 'ApexBloomBlur',
      uniforms: {
        tSrc: { value: null },
        dir: { value: new THREE.Vector2() }
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: BLUR_FRAG,
      depthTest: false,
      depthWrite: false,
      toneMapped: false
    });
    this.compositeMat = new THREE.ShaderMaterial({
      name: 'ApexComposite',
      defines: { BLOOM_LEVELS: 2 },
      uniforms: {
        tScene: { value: null },
        tBloom0: { value: null },
        tBloom1: { value: null },
        tBloom2: { value: null },
        texel: { value: new THREE.Vector2() },
        bloomWeights: { value: new THREE.Vector3(0.55, 0.75, 0.9) },
        bloomStrength: { value: 0.6 },
        vignetteStrength: { value: 0.22 },
        saturation: { value: 1.06 },
        contrast: { value: 1.04 },
        shadowTint: { value: new THREE.Vector3(0.985, 1.0, 1.03) },
        highlightTint: { value: new THREE.Vector3(1.02, 1.0, 0.975) }
      },
      vertexShader: FULLSCREEN_VERT,
      fragmentShader: COMPOSITE_FRAG,
      depthTest: false,
      depthWrite: false,
      toneMapped: true
    });

    this.applyQuality(this.quality);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(document.body);
  }

  // ===================================================================== quality

  applyQuality(preset: QualityPreset): void {
    this.quality = preset;
    const cfg = PRESETS[preset];
    this.cfg = cfg;

    this.scene.environment = preset === 'low' ? null : this.activeEnvTexture();

    // Render-scale range for this preset (capped by the display's real DPR)
    const dpr = window.devicePixelRatio || 1;
    this.maxScale = Math.min(dpr, cfg.maxScale);
    this.minScale = Math.min(this.maxScale, cfg.minScale);
    this.scale = Math.min(this.maxScale, Math.max(this.minScale, cfg.startScale));
    this.resetDrs();
    this.renderer.setPixelRatio(this.scale);

    // Shadows
    const hadShadows = this.renderer.shadowMap.enabled;
    this.renderer.shadowMap.enabled = cfg.shadows;
    this.sunLight.castShadow = cfg.shadows;
    if (cfg.shadows) {
      // PCF (hardware 2x2 compare, few taps) on a tight car-centred frustum: crisper than the old
      // PCFSoft +-140m map at the same 1024 size, and far fewer casters survive frustum culling.
      this.renderer.shadowMap.type = THREE.PCFShadowMap;
      this.sunLight.shadow.mapSize.set(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE);
    }
    if (hadShadows !== cfg.shadows && this.sunLight.shadow.map) {
      this.sunLight.shadow.map.dispose();
      this.sunLight.shadow.map = null;
    }

    // Post
    if (this.sceneRT.samples !== cfg.msaa) {
      this.sceneRT.samples = cfg.msaa;
      this.sceneRT.dispose(); // re-allocated lazily with the new sample count
    }
    this.prefilterMat.uniforms.threshold.value = cfg.bloomThreshold;
    this.prefilterMat.uniforms.knee.value = cfg.bloomKnee;
    this.compositeMat.uniforms.bloomStrength.value = cfg.bloomStrength;
    this.compositeMat.defines.BLOOM_LEVELS = cfg.bloomLevels;
    if (cfg.fxaa) this.compositeMat.defines.USE_FXAA = '';
    else delete this.compositeMat.defines.USE_FXAA;
    this.compositeMat.needsUpdate = true;

    this.rebuildBloomChain();
    this.resize();
  }

  private rebuildBloomChain(): void {
    for (const lvl of this.bloomLevels) {
      lvl.a.dispose();
      lvl.b.dispose();
    }
    this.bloomLevels = [];
    if (!this.cfg.post) {
      // Free the big HDR target entirely on LOW
      this.sceneRT.setSize(1, 1);
      return;
    }
    for (let i = 0; i < this.cfg.bloomLevels; i++) {
      const opts: THREE.RenderTargetOptions = {
        type: THREE.HalfFloatType,
        depthBuffer: false,
        stencilBuffer: false,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter
      };
      this.bloomLevels.push({
        a: new THREE.WebGLRenderTarget(1, 1, opts),
        b: new THREE.WebGLRenderTarget(1, 1, opts)
      });
    }
  }

  // ===================================================================== sizing

  resize(): void {
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    this.resizeTargets();
  }

  private resizeTargets(): void {
    this.renderer.getDrawingBufferSize(this.bufSize);
    const bw = Math.max(1, Math.floor(this.bufSize.x));
    const bh = Math.max(1, Math.floor(this.bufSize.y));
    this.compositeMat.uniforms.texel.value.set(1 / bw, 1 / bh);
    if (!this.cfg.post) return;
    this.sceneRT.setSize(bw, bh);
    let div = this.cfg.bloomDiv;
    for (const lvl of this.bloomLevels) {
      const lw = Math.max(1, Math.round(bw / div));
      const lh = Math.max(1, Math.round(bh / div));
      lvl.a.setSize(lw, lh);
      lvl.b.setSize(lw, lh);
      div *= 2;
    }
  }

  // ===================================================================== dynamic resolution

  /** Current render scale (renderer pixel ratio). Driven by the dynamic-resolution controller. */
  get renderScale(): number {
    return this.scale;
  }

  getRenderScaleInfo(): RenderScaleInfo {
    return { scale: this.scale, min: this.minScale, max: this.maxScale, dynamic: this.dynamicRes };
  }

  /** True when DRS has nothing left to give (used by the auto-quality watchdog). */
  isRenderScaleAtMin(): boolean {
    return !this.dynamicRes || this.scale <= this.minScale + 1e-3;
  }

  setDynamicResolution(enabled: boolean): void {
    this.dynamicRes = enabled;
    this.resetDrs();
    if (!enabled) this.setScale(this.maxScale);
  }

  private resetDrs(): void {
    this.drsSamples.length = 0;
    this.drsWindowStart = performance.now();
    this.drsLastChangeAt = this.drsWindowStart;
    this.drsLastIncreaseAt = -1e9;
    this.drsGoodStreak = 0;
    this.drsCeiling = Infinity;
    this.drsCeilingUntil = 0;
    this.drsHoldDecreaseUntil = 0;
    this.drsPendingCheck = null;
  }

  private setScale(next: number): void {
    const q = Math.round(next / DRS_STEP) * DRS_STEP;
    const clamped = Math.min(this.maxScale, Math.max(this.minScale, q));
    if (Math.abs(clamped - this.scale) < 1e-3) return;
    this.scale = clamped;
    this.renderer.setPixelRatio(clamped);
    this.resizeTargets();
  }

  private updateDynamicResolution(now: number): void {
    const frameMs = now - this.lastRenderAt;
    this.lastRenderAt = now;
    if (!this.dynamicRes) return;
    // Ignore tab switches, track (re)loads and other hitches
    if (frameMs <= 0 || frameMs > 250 || document.visibilityState !== 'visible') {
      this.drsSamples.length = 0;
      this.drsWindowStart = now;
      return;
    }
    this.drsSamples.push(frameMs);
    if (now - this.drsWindowStart < DRS_WINDOW_MS || this.drsSamples.length < 12) return;

    // Robust window stats: median ignores single GC/asset hitches; slowRatio catches stutter
    const sorted = this.drsSamples.slice().sort((a, b) => a - b);
    const median = sorted[sorted.length >> 1];
    let slow = 0;
    for (const s of sorted) if (s > 20) slow += 1;
    const slowRatio = slow / sorted.length;
    this.drsSamples.length = 0;
    this.drsWindowStart = now;

    if (now > this.drsCeilingUntil) this.drsCeiling = Infinity;

    // Did the last decrease actually help? If not we are CPU/driver bound: stop shrinking for a while.
    if (this.drsPendingCheck) {
      const { prevMedian } = this.drsPendingCheck;
      this.drsPendingCheck = null;
      if (median > OVER_BUDGET_MS && median > prevMedian * 0.96) {
        this.drsHoldDecreaseUntil = now + 10000;
      }
    }

    if (now - this.drsLastChangeAt < DRS_WINDOW_MS * 0.95) return;

    const over = median > OVER_BUDGET_MS || slowRatio > 0.3;
    const under = median < UNDER_BUDGET_MS && slowRatio < 0.06;

    if (over) {
      this.drsGoodStreak = 0;
      if (now < this.drsHoldDecreaseUntil || this.scale <= this.minScale + 1e-3) return;
      // A recent step up caused this -> remember the last good scale as a temporary ceiling (anti-oscillation)
      if (now - this.drsLastIncreaseAt < 4000) {
        this.drsCeiling = this.scale - DRS_STEP;
        this.drsCeilingUntil = now + 20000;
      }
      // GPU cost ~ pixel count ~ scale^2
      const target = this.scale * Math.sqrt((TARGET_FRAME_MS * 0.93) / Math.max(median, 1));
      const step = Math.min(-DRS_STEP, Math.max(-0.2, target - this.scale));
      const before = this.scale;
      this.setScale(this.scale + step);
      if (this.scale !== before) {
        this.drsLastChangeAt = now;
        this.drsPendingCheck = { prevMedian: median };
      }
    } else if (under) {
      this.drsGoodStreak += 1;
      const ceiling = Math.min(this.maxScale, this.drsCeiling);
      // High-refresh displays reveal real headroom -> climb faster; 60Hz vsync hides it -> creep up slowly
      const needStreak = median < 12 ? 1 : 2;
      if (this.drsGoodStreak >= needStreak && this.scale + 1e-3 < ceiling) {
        const step = median < 11 ? DRS_STEP * 2 : DRS_STEP;
        const before = this.scale;
        this.setScale(Math.min(ceiling, this.scale + step));
        if (this.scale !== before) {
          this.drsLastChangeAt = now;
          this.drsLastIncreaseAt = now;
        }
        this.drsGoodStreak = 0;
      }
    } else {
      this.drsGoodStreak = 0;
    }
  }

  // ===================================================================== stats

  getRenderStats(): { calls: number; triangles: number; width: number; height: number; dpr: number } {
    return {
      calls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
      width: this.renderer.domElement.width,
      height: this.renderer.domElement.height,
      dpr: this.renderer.getPixelRatio()
    };
  }

  // ===================================================================== environment

  private activeEnvTexture(): THREE.Texture {
    return (this.hdrEnvRT ?? this.roomEnvRT).texture;
  }

  /**
   * Load an equirectangular .hdr (e.g. `/hdri/sunset-circuit.hdr`), prefilter it once with PMREM and use
   * it as scene.environment (and optionally scene.background). Pass `null` to return to the built-in
   * RoomEnvironment. Any failure (404, SPA index.html fallback, parse error) silently keeps/restores the
   * RoomEnvironment. Later calls supersede in-flight loads. Resolves true when the HDR was applied.
   */
  async setEnvironmentHDR(
    url: string | null,
    opts: EnvironmentHDROptions = {}
  ): Promise<boolean> {
    const token = ++this.envLoadToken;
    if (!url) {
      this.clearHdrEnvironment();
      return false;
    }

    let equirect: THREE.DataTexture | null = null;
    try {
      const loader = new RGBELoader().setDataType(THREE.HalfFloatType);
      equirect = await loader.loadAsync(url);
    } catch {
      equirect = null;
    }
    if (token !== this.envLoadToken) {
      equirect?.dispose();
      return false;
    }
    if (!equirect || !equirect.image || !(equirect.image as { width?: number }).width) {
      equirect?.dispose();
      this.clearHdrEnvironment();
      return false;
    }

    let envRT: THREE.WebGLRenderTarget | null = null;
    try {
      equirect.mapping = THREE.EquirectangularReflectionMapping;
      const pmrem = new THREE.PMREMGenerator(this.renderer);
      envRT = pmrem.fromEquirectangular(equirect);
      pmrem.dispose();
    } catch {
      envRT?.dispose();
      equirect.dispose();
      this.clearHdrEnvironment();
      return false;
    }

    this.clearHdrEnvironment();
    this.hdrEnvRT = envRT;
    this.scene.environmentIntensity = opts.intensity ?? 0.65;
    const rotY = opts.rotationY ?? 0;
    this.scene.environmentRotation.set(0, rotY, 0);
    if (this.quality !== 'low') this.scene.environment = envRT.texture;

    if (opts.background) {
      this.hdrPrevBackground = this.scene.background;
      this.hdrBackground = equirect;
      this.scene.background = equirect;
      this.scene.backgroundRotation.set(0, rotY, 0);
    } else {
      equirect.dispose();
    }
    return true;
  }

  private clearHdrEnvironment(): void {
    if (this.hdrBackground) {
      if (this.scene.background === this.hdrBackground) {
        this.scene.background = this.hdrPrevBackground;
      }
      this.hdrBackground.dispose();
      this.hdrBackground = null;
      this.hdrPrevBackground = null;
      this.scene.backgroundRotation.set(0, 0, 0);
    }
    if (this.hdrEnvRT) {
      this.hdrEnvRT.dispose();
      this.hdrEnvRT = null;
    }
    this.scene.environmentIntensity = this.roomEnvIntensity;
    this.scene.environmentRotation.set(0, 0, 0);
    this.scene.environment = this.quality === 'low' ? null : this.roomEnvRT.texture;
  }

  // ===================================================================== per-frame

  updateSunFollow(x: number, z: number): void {
    // Snap the shadow camera centre to whole shadow-map texels in light space -> no shimmer while driving
    const texel = (SHADOW_HALF_EXTENT * 2) / SHADOW_MAP_SIZE;
    this.sz.copy(SUN_OFFSET).normalize();
    this.sx.set(0, 1, 0).cross(this.sz).normalize();
    this.sy.copy(this.sz).cross(this.sx);
    this.sp.set(x, 0, z);
    const a = Math.round(this.sp.dot(this.sx) / texel) * texel;
    const b = Math.round(this.sp.dot(this.sy) / texel) * texel;
    const c = this.sp.dot(this.sz);
    this.sp.set(0, 0, 0).addScaledVector(this.sx, a).addScaledVector(this.sy, b).addScaledVector(this.sz, c);
    this.sunLight.target.position.copy(this.sp);
    this.sunLight.position.copy(this.sp).add(SUN_OFFSET);
  }

  render(dt: number): void {
    this.frames += 1;
    this.fpsAccum += dt;
    if (this.fpsAccum >= 0.5) {
      this.fps = Math.round(this.frames / this.fpsAccum);
      this.frames = 0;
      this.fpsAccum = 0;
    }
    // Minimised / collapsed window: render targets hit zero size and WebGL spams errors
    if (window.innerWidth < 32 || window.innerHeight < 32) return;

    this.updateDynamicResolution(performance.now());
    this.renderer.info.reset();

    if (!this.cfg.post) {
      this.renderer.setRenderTarget(null);
      this.renderer.render(this.scene, this.camera);
      return;
    }

    const r = this.renderer;
    r.setRenderTarget(this.sceneRT);
    r.render(this.scene, this.camera);

    // Bloom mip chain: [prefilter|downsample] -> blur H -> blur V, per level
    let src: THREE.Texture = this.sceneRT.texture;
    let srcW = this.sceneRT.width;
    let srcH = this.sceneRT.height;
    for (let i = 0; i < this.bloomLevels.length; i++) {
      const lvl = this.bloomLevels[i];
      const mat = i === 0 ? this.prefilterMat : this.downsampleMat;
      mat.uniforms.tSrc.value = src;
      // Level 0 reads the full buffer at 1/bloomDiv; deeper levels halve -> offset by ~1 source texel
      const tap = i === 0 ? this.cfg.bloomDiv * 0.25 : 0.5;
      mat.uniforms.srcTexel.value.set(tap / srcW, tap / srcH);
      this.quad.material = mat;
      r.setRenderTarget(lvl.a);
      this.quad.render(r);

      const lw = lvl.a.width;
      const lh = lvl.a.height;
      const spread = 1 + i * 0.35;
      this.blurMat.uniforms.tSrc.value = lvl.a.texture;
      this.blurMat.uniforms.dir.value.set(spread / lw, 0);
      this.quad.material = this.blurMat;
      r.setRenderTarget(lvl.b);
      this.quad.render(r);

      this.blurMat.uniforms.tSrc.value = lvl.b.texture;
      this.blurMat.uniforms.dir.value.set(0, spread / lh);
      r.setRenderTarget(lvl.a);
      this.quad.render(r);

      src = lvl.a.texture;
      srcW = lw;
      srcH = lh;
    }

    const u = this.compositeMat.uniforms;
    u.tScene.value = this.sceneRT.texture;
    u.tBloom0.value = this.bloomLevels[0]?.a.texture ?? null;
    u.tBloom1.value = this.bloomLevels[1]?.a.texture ?? null;
    u.tBloom2.value = this.bloomLevels[2]?.a.texture ?? null;
    this.quad.material = this.compositeMat;
    r.setRenderTarget(null);
    this.quad.render(r);
  }

  dispose(): void {
    this.envLoadToken += 1;
    this.resizeObserver.disconnect();
    this.clearHdrEnvironment();
    for (const lvl of this.bloomLevels) {
      lvl.a.dispose();
      lvl.b.dispose();
    }
    this.bloomLevels = [];
    this.sceneRT.dispose();
    this.prefilterMat.dispose();
    this.downsampleMat.dispose();
    this.blurMat.dispose();
    this.compositeMat.dispose();
    this.quad.dispose();
    this.roomEnvRT.dispose();
    this.renderer.dispose();
  }
}
