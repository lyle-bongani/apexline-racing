import * as THREE from 'three';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

/**
 * Phase 2 Asset Pipeline Readiness:
 * Supports loading Draco-compressed .glb/.gltf vehicle & environment models exported from Blender.
 * Phase 1 uses crisp procedural low-poly meshes from CarFactory, falling back cleanly if no URL is supplied.
 */
export class AssetLoader {
  private gltfLoader: GLTFLoader;
  private dracoLoader: DRACOLoader;
  private cache = new Map<string, THREE.Group>();

  constructor(dracoDecoderPath = 'https://www.gstatic.com/draco/versioned/decoders/1.5.7/') {
    this.dracoLoader = new DRACOLoader();
    this.dracoLoader.setDecoderPath(dracoDecoderPath);
    this.gltfLoader = new GLTFLoader();
    this.gltfLoader.setDRACOLoader(this.dracoLoader);
  }

  async loadDracoModel(url: string): Promise<THREE.Group | null> {
    const cached = this.cache.get(url);
    if (cached) return cached.clone(true);

    try {
      const gltf = await this.gltfLoader.loadAsync(url);
      this.cache.set(url, gltf.scene);
      return gltf.scene.clone(true);
    } catch {
      return null;
    }
  }

  dispose(): void {
    this.dracoLoader.dispose();
    this.cache.clear();
  }
}
