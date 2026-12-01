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
  private driftLateral = 0;
  private boostPulse = 0;
  private landingDip = 0;
  private wasBoosting = false;
  private wasGrounded = true;

  triggerShake(amount: number): void {
    this.shakeIntensity = Math.min(1.4, this.shakeIntensity + amount);
  }

  snapToCar(car: VehicleNetState, camera: THREE.PerspectiveCamera): void {
    const fx = Math.sin(car.yaw);
    const fz = Math.cos(car.yaw);
    this.shakeIntensity = 0;
    this.currentRoll = 0;
    this.driftLateral = 0;
    this.boostPulse = 0;
    this.landingDip = 0;
    this.wasBoosting = car.boosting;
    this.wasGrounded = car.grounded;
    this.currentPos.set(car.x - fx * 8.2, car.y + 3.25, car.z - fz * 8.2);
    this.currentTarget.set(car.x + fx * 10.0, car.y + 1.25, car.z + fz * 10.0);
    camera.position.copy(this.currentPos);
    camera.lookAt(this.currentTarget);
  }

  updateOrbitalPreview(
    track: TrackGeometryData,
    camera: THREE.PerspectiveCamera,
    dt: number,
    heroCar?: VehicleNetState | null
  ): void {
    const safeDt = dt > 0 ? (dt < 0.25 ? dt : 0.25) : 0;

    if (heroCar) {
      // Dramatic low-angle NFS Heat / Forza garage orbit sweeping rear-3/4 & side-3/4 angles
      this.orbitAngle = (this.orbitAngle + safeDt * 0.045) % 1;
      const phase = this.orbitAngle * Math.PI * 2;
      const azimuth = Math.sin(phase) * 1.05;
      const radius = 7.3 + Math.cos(phase * 2) * 0.48; // 6.82..7.78m
      const height = 1.85 + Math.sin(phase * 2 + 0.6) * 0.28; // 1.57..2.13m

      const fx = Math.sin(heroCar.yaw);
      const fz = Math.cos(heroCar.yaw);
      const rx = -fz;
      const rz = fx;

      _desiredPos.set(
        heroCar.x - fx * (Math.cos(azimuth) * radius) + rx * (Math.sin(azimuth) * radius),
        heroCar.y + height,
        heroCar.z - fz * (Math.cos(azimuth) * radius) + rz * (Math.sin(azimuth) * radius)
      );
      _desiredTarget.set(heroCar.x + fx * 1.85, heroCar.y + 0.88, heroCar.z + fz * 1.85);

      if (this.currentPos.distanceToSquared(_desiredPos) > 900) {
        this.currentPos.copy(_desiredPos);
        this.currentTarget.copy(_desiredTarget);
      } else {
        this.currentPos.lerp(_desiredPos, Math.min(1, safeDt * 3.5));
        this.currentTarget.lerp(_desiredTarget, Math.min(1, safeDt * 4.5));
      }

      if (Math.abs(camera.fov - 56) > 0.05) {
        camera.fov += (56 - camera.fov) * Math.min(1, safeDt * 4);
        camera.updateProjectionMatrix();
      }
      camera.position.copy(this.currentPos);
      camera.lookAt(this.currentTarget);
      return;
    }

    this.orbitAngle = (this.orbitAngle + safeDt * 0.045) % 1;
    const s = this.orbitAngle * track.length;
    const sp = sampleTrackAtS(track, s);
    const ahead = sampleTrackAtS(track, s + 34);

    _desiredPos.set(
      sp.x - sp.tx * 24 + sp.nx * 14,
      sp.y + 14,
      sp.z - sp.tz * 24 + sp.nz * 14
    );
    _desiredTarget.set(ahead.x, ahead.y + 1.2, ahead.z);

    this.currentPos.lerp(_desiredPos, Math.min(1, safeDt * 3));
    this.currentTarget.lerp(_desiredTarget, Math.min(1, safeDt * 4));
    if (Math.abs(camera.fov - 60) > 0.05) {
      camera.fov += (60 - camera.fov) * Math.min(1, safeDt * 4);
      camera.updateProjectionMatrix();
    }
    camera.position.copy(this.currentPos);
    camera.lookAt(this.currentTarget);
  }

  updateChase(car: VehicleNetState, camera: THREE.PerspectiveCamera, dt: number): void {
    const safeDt = dt > 0 ? (dt < 0.25 ? dt : 0.25) : 0;
    const fx = Math.sin(car.yaw);
    const fz = Math.cos(car.yaw);
    const rx = -fz;
    const rz = fx;
    const speedRatio = Math.min(1, car.speed / 95);

    // Drift swing-out lateral framing along horizontal right vector (-fz, fx)
    const driftAlpha = 1 - Math.exp(-6.5 * safeDt);
    this.driftLateral += ((car.drifting ? car.steerVisual * 1.45 : 0) - this.driftLateral) * driftAlpha;

    // Nitro kick-back pulse on boost onset
    if (car.boosting && !this.wasBoosting) {
      this.boostPulse = 1.1;
    }
    this.wasBoosting = car.boosting;

    // Suspension landing bump on touchdown
    if (!this.wasGrounded && car.grounded) {
      this.landingDip = 0.35;
    }
    this.wasGrounded = car.grounded;

    const followDist = 6.2 + speedRatio * 1.1 + this.boostPulse;
    const followHeight = 2.55 + (car.grounded ? 0 : 0.45) - this.landingDip;

    this.boostPulse *= Math.exp(-3.8 * safeDt);
    if (this.boostPulse < 0.001) this.boostPulse = 0;

    this.landingDip *= Math.exp(-7.5 * safeDt);
    if (this.landingDip < 0.001) this.landingDip = 0;

    _desiredPos.set(
      car.x - fx * followDist + rx * this.driftLateral,
      car.y + followHeight,
      car.z - fz * followDist + rz * this.driftLateral
    );
    _desiredTarget.set(
      car.x + fx * 10.5,
      car.y + 1.25,
      car.z + fz * 10.5
    );

    const posAlpha = 1 - Math.exp(-14 * safeDt);
    const tgtAlpha = 1 - Math.exp(-18 * safeDt);
    this.currentPos.lerp(_desiredPos, posAlpha);
    this.currentTarget.lerp(_desiredTarget, tgtAlpha);

    // Dynamic NFS-style speed FOV expansion (66 deg -> 88 deg on Nitro/Boost)
    const targetFov = car.boosting ? 88 : 66 + speedRatio * 12 + (car.drafting ? 4 : 0);
    if (Math.abs(camera.fov - targetFov) > 0.03) {
      camera.fov += (targetFov - camera.fov) * Math.min(1, safeDt * 9);
      camera.updateProjectionMatrix();
    }

    camera.position.copy(this.currentPos);
    if (this.shakeIntensity > 0.01) {
      camera.position.x += (Math.random() - 0.5) * this.shakeIntensity;
      camera.position.y += (Math.random() - 0.5) * this.shakeIntensity * 0.7;
      this.shakeIntensity *= Math.exp(-6 * safeDt);
    }

    camera.lookAt(this.currentTarget);

    // Subtle arcade camera lean into corners & drifts
    const targetRoll = -car.steerVisual * (car.drifting ? 0.065 : 0.035);
    this.currentRoll += (targetRoll - this.currentRoll) * Math.min(1, safeDt * 8);
    camera.rotateZ(this.currentRoll);
  }
}
