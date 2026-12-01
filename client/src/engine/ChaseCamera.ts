import * as THREE from 'three';
import { sampleTrackAtS, type TrackGeometryData, type VehicleNetState } from '@apexline/shared';

const _desiredPos = new THREE.Vector3();
const _desiredTarget = new THREE.Vector3();

export class ChaseCamera {
  private currentPos = new THREE.Vector3(0, 8, -14);
  private currentTarget = new THREE.Vector3(0, 1, 0);
  private shakeIntensity = 0;
  private orbitAngle = 0;
  private currentRoll = 0;

  triggerShake(amount: number): void {
    this.shakeIntensity = Math.min(1.4, this.shakeIntensity + amount);
  }

  snapToCar(car: VehicleNetState, camera: THREE.PerspectiveCamera): void {
    const fx = Math.sin(car.yaw);
    const fz = Math.cos(car.yaw);
    this.currentPos.set(car.x - fx * 8.2, car.y + 3.25, car.z - fz * 8.2);
    this.currentTarget.set(car.x + fx * 10.0, car.y + 1.25, car.z + fz * 10.0);
    camera.position.copy(this.currentPos);
    camera.lookAt(this.currentTarget);
  }

  updateOrbitalPreview(track: TrackGeometryData, camera: THREE.PerspectiveCamera, dt: number): void {
    this.orbitAngle = (this.orbitAngle + dt * 0.045) % 1;
    const s = this.orbitAngle * track.length;
    const sp = sampleTrackAtS(track, s);
    const ahead = sampleTrackAtS(track, s + 34);

    _desiredPos.set(
      sp.x - sp.tx * 24 + sp.nx * 14,
      sp.y + 14,
      sp.z - sp.tz * 24 + sp.nz * 14
    );
    _desiredTarget.set(ahead.x, ahead.y + 1.2, ahead.z);

    this.currentPos.lerp(_desiredPos, Math.min(1, dt * 3));
    this.currentTarget.lerp(_desiredTarget, Math.min(1, dt * 4));
    if (Math.abs(camera.fov - 60) > 0.05) {
      camera.fov += (60 - camera.fov) * Math.min(1, dt * 4);
      camera.updateProjectionMatrix();
    }
    camera.position.copy(this.currentPos);
    camera.lookAt(this.currentTarget);
  }

  updateChase(car: VehicleNetState, camera: THREE.PerspectiveCamera, dt: number): void {
    const fx = Math.sin(car.yaw);
    const fz = Math.cos(car.yaw);
    const speedRatio = Math.min(1, car.speed / 95);

    const followDist = 7.2 + speedRatio * 1.5;
    const followHeight = 3.05 + (car.grounded ? 0 : 0.7);

    _desiredPos.set(
      car.x - fx * followDist,
      car.y + followHeight,
      car.z - fz * followDist
    );
    _desiredTarget.set(
      car.x + fx * 11.0,
      car.y + 1.25,
      car.z + fz * 11.0
    );

    const posAlpha = 1 - Math.exp(-14 * dt);
    const tgtAlpha = 1 - Math.exp(-18 * dt);
    this.currentPos.lerp(_desiredPos, posAlpha);
    this.currentTarget.lerp(_desiredTarget, tgtAlpha);

    // Dynamic NFS-style speed FOV expansion (66 deg -> 88 deg on Nitro/Boost)
    const targetFov = car.boosting ? 88 : 66 + speedRatio * 12;
    if (Math.abs(camera.fov - targetFov) > 0.03) {
      camera.fov += (targetFov - camera.fov) * Math.min(1, dt * 9);
      camera.updateProjectionMatrix();
    }

    camera.position.copy(this.currentPos);
    if (this.shakeIntensity > 0.01) {
      camera.position.x += (Math.random() - 0.5) * this.shakeIntensity;
      camera.position.y += (Math.random() - 0.5) * this.shakeIntensity * 0.7;
      this.shakeIntensity *= Math.exp(-6 * dt);
    }

    camera.lookAt(this.currentTarget);

    // Subtle arcade camera lean into corners & drifts
    const targetRoll = -car.steerVisual * (car.drifting ? 0.065 : 0.035);
    this.currentRoll += (targetRoll - this.currentRoll) * Math.min(1, dt * 8);
    camera.rotateZ(this.currentRoll);
  }
}
