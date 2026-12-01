import * as THREE from 'three';
import { sampleTrackAtS, type TrackGeometryData, type VehicleNetState } from '@apexline/shared';

export class ChaseCamera {
  private currentPos = new THREE.Vector3(0, 8, -14);
  private currentTarget = new THREE.Vector3(0, 1, 0);
  private shakeIntensity = 0;
  private orbitAngle = 0;

  triggerShake(amount: number): void {
    this.shakeIntensity = Math.min(1.4, this.shakeIntensity + amount);
  }

  snapToCar(car: VehicleNetState, camera: THREE.PerspectiveCamera): void {
    const fx = Math.sin(car.yaw);
    const fz = Math.cos(car.yaw);
    this.currentPos.set(car.x - fx * 9.5, car.y + 4.0, car.z - fz * 9.5);
    this.currentTarget.set(car.x + fx * 7, car.y + 1.2, car.z + fz * 7);
    camera.position.copy(this.currentPos);
    camera.lookAt(this.currentTarget);
  }

  updateOrbitalPreview(track: TrackGeometryData, camera: THREE.PerspectiveCamera, dt: number): void {
    this.orbitAngle = (this.orbitAngle + dt * 0.045) % 1;
    const s = this.orbitAngle * track.length;
    const sp = sampleTrackAtS(track, s);
    const ahead = sampleTrackAtS(track, s + 34);

    const desiredPos = new THREE.Vector3(
      sp.x - sp.tx * 24 + sp.nx * 14,
      sp.y + 14,
      sp.z - sp.tz * 24 + sp.nz * 14
    );
    const desiredTarget = new THREE.Vector3(ahead.x, ahead.y + 1.2, ahead.z);

    this.currentPos.lerp(desiredPos, Math.min(1, dt * 3));
    this.currentTarget.lerp(desiredTarget, Math.min(1, dt * 4));
    camera.fov += (60 - camera.fov) * Math.min(1, dt * 4);
    camera.updateProjectionMatrix();
    camera.position.copy(this.currentPos);
    camera.lookAt(this.currentTarget);
  }

  updateChase(car: VehicleNetState, camera: THREE.PerspectiveCamera, dt: number): void {
    const fx = Math.sin(car.yaw);
    const fz = Math.cos(car.yaw);
    const speedRatio = Math.min(1, car.speed / 75);

    const followDist = 8.8 + speedRatio * 1.6;
    const followHeight = 3.7 + (car.grounded ? 0 : 0.8);

    const desiredPos = new THREE.Vector3(
      car.x - fx * followDist,
      car.y + followHeight,
      car.z - fz * followDist
    );
    const desiredTarget = new THREE.Vector3(
      car.x + fx * 8.5,
      car.y + 1.25,
      car.z + fz * 8.5
    );

    const posAlpha = 1 - Math.exp(-9.5 * dt);
    const tgtAlpha = 1 - Math.exp(-14 * dt);
    this.currentPos.lerp(desiredPos, posAlpha);
    this.currentTarget.lerp(desiredTarget, tgtAlpha);

    // Dynamic FOV punch during boost / high speed
    const targetFov = car.boosting ? 76 : 62 + speedRatio * 8;
    if (Math.abs(camera.fov - targetFov) > 0.05) {
      camera.fov += (targetFov - camera.fov) * Math.min(1, dt * 6);
      camera.updateProjectionMatrix();
    }

    camera.position.copy(this.currentPos);
    if (this.shakeIntensity > 0.01) {
      camera.position.x += (Math.random() - 0.5) * this.shakeIntensity;
      camera.position.y += (Math.random() - 0.5) * this.shakeIntensity * 0.7;
      this.shakeIntensity *= Math.exp(-6 * dt);
    }

    camera.lookAt(this.currentTarget);
  }
}
