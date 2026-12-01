import * as THREE from 'three';

export interface InstancedGltfResult {
  group: THREE.Group;
  dispose: () => void;
}

const _box = new THREE.Box3();
const _size = new THREE.Vector3();
const _center = new THREE.Vector3();
const _normMat = new THREE.Matrix4();
const _partMat = new THREE.Matrix4();
const _finalMat = new THREE.Matrix4();

/**
 * Converts a loaded GLTF scene into GPU-instanced InstancedMeshes across all supplied world matrices.
 * Normalizes scale (optional targetHeight in meters), centers X/Z, and places min.y flush at y=0.
 */
export function buildInstancedGltfProp(
  sourceScene: THREE.Object3D,
  transforms: THREE.Matrix4[],
  targetHeight?: number
): InstancedGltfResult {
  const group = new THREE.Group();
  if (transforms.length === 0) {
    return { group, dispose: () => {} };
  }

  sourceScene.updateMatrixWorld(true);
  _box.setFromObject(sourceScene);
  _box.getSize(_size);
  _box.getCenter(_center);

  const safeH = Math.max(0.05, _size.y);
  const scale = targetHeight ? targetHeight / safeH : 1;

  // Normalization matrix: center X/Z, sit min.y at 0, then scale uniformly
  _normMat.makeScale(scale, scale, scale);
  _normMat.multiply(
    new THREE.Matrix4().makeTranslation(-_center.x, -_box.min.y, -_center.z)
  );

  const disposablesGeo: THREE.BufferGeometry[] = [];
  const disposablesMat: THREE.Material[] = [];

  const meshes: THREE.Mesh[] = [];
  sourceScene.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) {
      meshes.push(obj as THREE.Mesh);
    }
  });

  for (const srcMesh of meshes) {
    // Skip shadow/AO catcher planes if any
    if (/shadow|ao/i.test(srcMesh.name)) continue;

    const geo = srcMesh.geometry.clone();
    disposablesGeo.push(geo);

    const groundMat = (src: THREE.Material): THREE.Material => {
      const cloned = src.clone();
      if (cloned instanceof THREE.MeshStandardMaterial) {
        cloned.roughness = Math.max(0.76, cloned.roughness ?? 0.8);
        cloned.envMapIntensity = 0.42;
        if (!cloned.map && cloned.color.r > 0.92 && cloned.color.g > 0.92 && cloned.color.b > 0.92) {
          cloned.color.set('#7d8799');
        }
      }
      disposablesMat.push(cloned);
      return cloned;
    };

    let mat: THREE.Material | THREE.Material[];
    if (Array.isArray(srcMesh.material)) {
      mat = srcMesh.material.map(groundMat);
    } else {
      mat = groundMat(srcMesh.material);
    }

    const inst = new THREE.InstancedMesh(geo, mat, transforms.length);
    inst.castShadow = false;
    inst.receiveShadow = false;

    // Combine normalization matrix with the sub-mesh's local transform inside the GLB
    _partMat.multiplyMatrices(_normMat, srcMesh.matrixWorld);

    for (let i = 0; i < transforms.length; i++) {
      _finalMat.multiplyMatrices(transforms[i], _partMat);
      inst.setMatrixAt(i, _finalMat);
    }
    inst.instanceMatrix.needsUpdate = true;
    inst.computeBoundingSphere();
    group.add(inst);
  }

  return {
    group,
    dispose: () => {
      for (const g of disposablesGeo) g.dispose();
      for (const m of disposablesMat) m.dispose();
    }
  };
}
