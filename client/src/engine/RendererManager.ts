import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import type { QualityPreset } from '@apexline/shared';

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
  private envRT: THREE.WebGLRenderTarget;
  private composer: EffectComposer;
  private bloomPass: UnrealBloomPass;
  private useBloom = true;
  private bloomScale = 0.30;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance'
    });
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 0.94;

    this.scene = new THREE.Scene();

    // Pre-bake lightweight IBL RoomEnvironment once so real PBR GLB cars & metallic trim gleam cleanly
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const roomEnv = new RoomEnvironment();
    this.envRT = pmrem.fromScene(roomEnv, 0.04);
    this.scene.environment = this.envRT.texture;
    this.scene.environmentIntensity = 0.58;
    roomEnv.dispose();
    pmrem.dispose();

    this.camera = new THREE.PerspectiveCamera(64, window.innerWidth / Math.max(1, window.innerHeight), 0.3, 950);

    this.ambientLight = new THREE.HemisphereLight('#d8e2ff', '#1b202a', 0.58);
    this.scene.add(this.ambientLight);

    this.sunLight = new THREE.DirectionalLight('#ffdcb3', 1.22);
    this.sunLight.position.set(120, 140, -100);
    this.sunLight.castShadow = true;
    this.sunLight.shadow.camera.near = 10;
    this.sunLight.shadow.camera.far = 420;
    const d = 140;
    this.sunLight.shadow.camera.left = -d;
    this.sunLight.shadow.camera.right = d;
    this.sunLight.shadow.camera.top = d;
    this.sunLight.shadow.camera.bottom = -d;
    this.sunLight.shadow.bias = -0.0005;
    this.scene.add(this.sunLight);
    this.scene.add(this.sunLight.target);

    this.composer = new EffectComposer(this.renderer);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(
        Math.max(1, Math.floor(window.innerWidth * this.bloomScale)),
        Math.max(1, Math.floor(window.innerHeight * this.bloomScale))
      ),
      0.46,
      0.42,
      1.15
    );
    this.composer.addPass(this.bloomPass);
    this.composer.addPass(new OutputPass());

    this.applyQuality(this.quality);
    this.resize();

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(document.body);
  }

  applyQuality(preset: QualityPreset): void {
    this.quality = preset;
    if (preset === 'low') {
      this.scene.environment = null;
      this.useBloom = false;
      this.bloomPass.enabled = false;
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 0.85));
      this.renderer.shadowMap.enabled = false;
    } else if (preset === 'medium') {
      this.scene.environment = this.envRT.texture;
      this.useBloom = true;
      this.bloomPass.enabled = true;
      this.bloomScale = 0.30;
      this.bloomPass.threshold = 1.15;
      this.bloomPass.strength = 0.44;
      this.bloomPass.radius = 0.40;
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 0.92));
      this.renderer.shadowMap.enabled = false;
    } else {
      this.scene.environment = this.envRT.texture;
      this.useBloom = true;
      this.bloomPass.enabled = true;
      this.bloomScale = 0.5;
      this.bloomPass.threshold = 1.10;
      this.bloomPass.strength = 0.62;
      this.bloomPass.radius = 0.50;
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
      this.renderer.shadowMap.enabled = true;
      this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      this.sunLight.shadow.mapSize.set(1024, 1024);
      if (this.sunLight.shadow.map) {
        this.sunLight.shadow.map.dispose();
        this.sunLight.shadow.map = null;
      }
    }
    this.resize();
  }

  getRenderStats(): { calls: number; triangles: number; width: number; height: number; dpr: number } {
    return {
      calls: this.renderer.info.render.calls,
      triangles: this.renderer.info.render.triangles,
      width: this.renderer.domElement.width,
      height: this.renderer.domElement.height,
      dpr: this.renderer.getPixelRatio()
    };
  }

  resize(): void {
    const w = Math.max(1, window.innerWidth);
    const h = Math.max(1, window.innerHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    this.composer.setSize(w, h);
    this.composer.setPixelRatio(this.renderer.getPixelRatio());
    this.bloomPass.setSize(Math.max(1, Math.floor(w * this.bloomScale)), Math.max(1, Math.floor(h * this.bloomScale)));
  }

  updateSunFollow(x: number, z: number): void {
    // Snap shadow camera center to 2m increments to prevent shadow shimmer
    const sx = Math.round(x * 0.5) * 2;
    const sz = Math.round(z * 0.5) * 2;
    this.sunLight.target.position.set(sx, 0, sz);
    this.sunLight.position.set(sx + 95, 130, sz - 85);
  }

  render(dt: number): void {
    this.frames += 1;
    this.fpsAccum += dt;
    if (this.fpsAccum >= 0.5) {
      this.fps = Math.round(this.frames / this.fpsAccum);
      this.frames = 0;
      this.fpsAccum = 0;
    }
    // Minimised / collapsed window: bloom mip targets hit zero size and WebGL spams errors
    if (window.innerWidth < 32 || window.innerHeight < 32) return;
    if (this.useBloom) {
      this.composer.render();
    } else {
      this.renderer.render(this.scene, this.camera);
    }
  }

  dispose(): void {
    this.resizeObserver.disconnect();
    this.bloomPass.dispose();
    this.composer.dispose();
    this.envRT.dispose();
    this.renderer.dispose();
  }
}
