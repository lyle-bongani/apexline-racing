import * as THREE from 'three';
import { DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

/**
 * Shared GLTF + Draco asset loader with in-flight deduplication and caching.
 * Uses locally hosted Draco decoders at /draco/gltf/ so zero external CDN calls are required.
 */
export class AssetLoader {
  private gltfLoader: GLTFLoader;
  private dracoLoader: DRACOLoader;
  private cache = new Map<string, THREE.Group>();
  private pending = new Map<string, Promise<THREE.Group | null>>();

  constructor(dracoDecoderPath = '/draco/gltf/') {
    this.dracoLoader = new DRACOLoader();
    this.dracoLoader.setDecoderPath(dracoDecoderPath);
    this.gltfLoader = new GLTFLoader();
    this.gltfLoader.setDRACOLoader(this.dracoLoader);
  }

  async loadDracoModel(url: string): Promise<THREE.Group | null> {
    const cached = this.cache.get(url);
    if (cached) {
      return cached.clone(true);
    }

    let inflight = this.pending.get(url);
    if (!inflight) {
      inflight = this.gltfLoader
        .loadAsync(url)
        .then((gltf) => {
          gltf.scene.updateMatrixWorld(true);
          this.cache.set(url, gltf.scene);
          this.pending.delete(url);
          return gltf.scene;
        })
        .catch(() => {
          this.pending.delete(url);
          return null;
        });
      this.pending.set(url, inflight);
    }

    const base = await inflight;
    return base ? base.clone(true) : null;
  }

  preload(urls: string[]): void {
    for (const url of urls) {
      void this.loadDracoModel(url);
    }
  }

  dispose(): void {
    this.dracoLoader.dispose();
    this.cache.clear();
    this.pending.clear();
  }
}

export const sharedAssetLoader = new AssetLoader('/draco/gltf/');
