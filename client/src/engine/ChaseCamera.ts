import * as THREE from 'three';
import { sampleTrackAtS, type TrackGeometryData, type VehicleNetState } from '@apexline/shared';

const _desiredPos = new THREE.Vector3();
const _desiredTarget = new THREE.Vector3();

/** Reference top speed (m/s) for speed-scaled framing (shared MAX_SPEED). */
const REF_TOP_SPEED = 55;

// Framing (metres / degrees). Low-ish, close chase in the style of modern arcade racers.
const BASE_DISTANCE = 5.5;
const SPEED_DISTANCE = 0.9;
const BOOST_DISTANCE = 0.45;
const BASE_HEIGHT = 1.75;
const SPEED_HEIGHT = 0.12;
const TARGET_HEIGHT = 0.9;
const LOOK_AHEAD = 7.0;
const SPEED_LOOK_AHEAD = 2.5;
const BASE_FOV = 60;
const SPEED_FOV = 10;
const BOOST_FOV = 5;
const DRAFT_FOV = 1.5;

function wrapAngle(a: number): number {
  a = (a + Math.PI) % (Math.PI * 2);
  if (a < 0) a += Math.PI * 2;
  return a - Math.PI;
}

/**
 * Stable cinematic chase camera.
 *
 * The camera is placed in a frame anchored to the car's position (never lerped in world space, so it
 * cannot fall behind at high speed) and rotated by a smoothed heading that lags the car's yaw a little
 * in turns. Offsets are smoothed in that car-relative frame, so jitter is filtered without the car ever
 * drifting out of frame. No camera roll.
 */
export class ChaseCamera {
  private currentPos = new THREE.Vector3(0, 8, -14);
  private currentTarget = new THREE.Vector3(0, 1, 0);
  private posOffset = new THREE.Vector3();
  private targetOffset = new THREE.Vector3();
  private shakeIntensity = 0;
  private shakeTime = 0;
  private orbitAngle = 0;
  private camYaw = 0;
  private smoothY = 0;
  private smoothPitch = 0;
  private lateral = 0;
  private boostAmount = 0;
  private landingDip = 0;
  private wasGrounded = true;
  private initialized = false;
  private lastCarX = 0;
  private lastCarZ = 0;

  triggerShake(amount: number): void {
    this.shakeIntensity = Math.min(1, this.shakeIntensity + amount);
  }

  snapToCar(car: VehicleNetState, camera: THREE.PerspectiveCamera): void {
    this.shakeIntensity = 0;
    this.lateral = 0;
    this.landingDip = 0;
    this.boostAmount = car.boosting ? 1 : 0;
    this.wasGrounded = car.grounded;
    this.camYaw = car.yaw;
    this.smoothY = car.y;
    this.smoothPitch = car.grounded ? car.pitch : 0;
    this.computeDesired(car);
    this.posOffset.set(_desiredPos.x - car.x, _desiredPos.y - this.smoothY, _desiredPos.z - car.z);
    this.targetOffset.set(_desiredTarget.x - car.x, _desiredTarget.y - this.smoothY, _desiredTarget.z - car.z);
    this.lastCarX = car.x;
    this.lastCarZ = car.z;
    this.initialized = true;

    this.currentPos.set(car.x, this.smoothY, car.z).add(this.posOffset);
    this.currentTarget.set(car.x, this.smoothY, car.z).add(this.targetOffset);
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
    // Next chase frame must re-anchor instead of blending from the orbit
    this.initialized = false;

    if (heroCar) {
      // Low-angle garage orbit sweeping rear-3/4 & side-3/4 angles
      this.orbitAngle = (this.orbitAngle + safeDt * 0.045) % 1;
      const phase = this.orbitAngle * Math.PI * 2;
      const azimuth = Math.sin(phase) * 1.05;
      const radius = 7.3 + Math.cos(phase * 2) * 0.48;
      const height = 1.85 + Math.sin(phase * 2 + 0.6) * 0.28;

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

      this.applyFov(camera, 56, safeDt * 4);
      camera.position.copy(this.currentPos);
      camera.lookAt(this.currentTarget);
      return;
    }

    this.orbitAngle = (this.orbitAngle + safeDt * 0.045) % 1;
    const s = this.orbitAngle * track.length;
    const sp = sampleTrackAtS(track, s);
    const ahead = sampleTrackAtS(track, s + 34);

    _desiredPos.set(sp.x - sp.tx * 24 + sp.nx * 14, sp.y + 14, sp.z - sp.tz * 24 + sp.nz * 14);
    _desiredTarget.set(ahead.x, ahead.y + 1.2, ahead.z);

    this.currentPos.lerp(_desiredPos, Math.min(1, safeDt * 3));
    this.currentTarget.lerp(_desiredTarget, Math.min(1, safeDt * 4));
    this.applyFov(camera, 60, safeDt * 4);
    camera.position.copy(this.currentPos);
    camera.lookAt(this.currentTarget);
  }

  updateChase(car: VehicleNetState, camera: THREE.PerspectiveCamera, dt: number): void {
    const safeDt = dt > 0 ? (dt < 0.1 ? dt : 0.1) : 0;

    // Re-anchor on first use or after a teleport/respawn
    const jumpDx = car.x - this.lastCarX;
    const jumpDz = car.z - this.lastCarZ;
    if (!this.initialized || jumpDx * jumpDx + jumpDz * jumpDz > 40 * 40) {
      this.snapToCar(car, camera);
      return;
    }
    this.lastCarX = car.x;
    this.lastCarZ = car.z;

    const speedAbs = Math.abs(car.speed);
    const speedRatio = Math.min(1, speedAbs / REF_TOP_SPEED);

    // Heading: follow car yaw with mild lag; in drifts bias toward travel direction for a side-on view
    let targetYaw = car.yaw;
    if (car.drifting && speedAbs > 8) {
      const velYaw = Math.atan2(car.vx, car.vz);
      targetYaw = car.yaw + wrapAngle(velYaw - car.yaw) * 0.45;
    }
    const yawRate = car.drifting ? 3.6 : 5.0;
    this.camYaw += wrapAngle(targetYaw - this.camYaw) * (1 - Math.exp(-yawRate * safeDt));
    // Hard limit so the car is never seen too side-on / never leaves frame
    const maxLag = car.drifting ? 0.5 : 0.3;
    const lag = wrapAngle(car.yaw - this.camYaw);
    if (lag > maxLag) this.camYaw = car.yaw - maxLag;
    else if (lag < -maxLag) this.camYaw = car.yaw + maxLag;
    this.camYaw = wrapAngle(this.camYaw);

    // Vertical: absorb bumps; float a bit more when airborne but keep the car in frame
    const yRate = car.grounded ? 9 : 3.5;
    this.smoothY += (car.y - this.smoothY) * (1 - Math.exp(-yRate * safeDt));
    const yErr = car.y - this.smoothY;
    if (yErr > 1.4) this.smoothY = car.y - 1.4;
    else if (yErr < -1.4) this.smoothY = car.y + 1.4;

    const targetPitch = car.grounded ? car.pitch : 0;
    this.smoothPitch += (targetPitch - this.smoothPitch) * (1 - Math.exp(-3 * safeDt));

    if (!this.wasGrounded && car.grounded) {
      this.landingDip = 0.14;
    }
    this.wasGrounded = car.grounded;
    this.landingDip *= Math.exp(-6 * safeDt);
    if (this.landingDip < 0.001) this.landingDip = 0;

    this.boostAmount += ((car.boosting ? 1 : 0) - this.boostAmount) * (1 - Math.exp(-2.5 * safeDt));

    const lateralTarget = car.drifting ? car.steerVisual * 0.35 : 0;
    this.lateral += (lateralTarget - this.lateral) * (1 - Math.exp(-2.5 * safeDt));

    this.computeDesired(car, speedRatio);

    // Smooth offsets in the car-anchored frame (no speed-proportional lag)
    const anchorX = car.x;
    const anchorY = this.smoothY;
    const anchorZ = car.z;
    const offAlpha = 1 - Math.exp(-10 * safeDt);
    this.posOffset.x += (_desiredPos.x - anchorX - this.posOffset.x) * offAlpha;
    this.posOffset.y += (_desiredPos.y - anchorY - this.posOffset.y) * offAlpha;
    this.posOffset.z += (_desiredPos.z - anchorZ - this.posOffset.z) * offAlpha;
    this.targetOffset.x += (_desiredTarget.x - anchorX - this.targetOffset.x) * offAlpha;
    this.targetOffset.y += (_desiredTarget.y - anchorY - this.targetOffset.y) * offAlpha;
    this.targetOffset.z += (_desiredTarget.z - anchorZ - this.targetOffset.z) * offAlpha;

    this.currentPos.set(anchorX + this.posOffset.x, anchorY + this.posOffset.y, anchorZ + this.posOffset.z);
    this.currentTarget.set(
      anchorX + this.targetOffset.x,
      anchorY + this.targetOffset.y,
      anchorZ + this.targetOffset.z
    );

    // Gentle speed FOV
    const targetFov =
      BASE_FOV + SPEED_FOV * speedRatio + BOOST_FOV * this.boostAmount + (car.drafting ? DRAFT_FOV : 0);
    this.applyFov(camera, targetFov, safeDt * 2.5);

    camera.position.copy(this.currentPos);

    // Subtle, smooth (not random-per-frame) shake on impacts
    if (this.shakeIntensity > 0.005) {
      this.shakeTime += safeDt;
      const t = this.shakeTime;
      const amp = this.shakeIntensity * 0.11;
      camera.position.x += (Math.sin(t * 41.3) + 0.5 * Math.sin(t * 23.7)) * amp;
      camera.position.y += (Math.sin(t * 37.9 + 1.3) + 0.5 * Math.sin(t * 19.1)) * amp * 0.6;
      this.shakeIntensity *= Math.exp(-5.5 * safeDt);
    } else {
      this.shakeIntensity = 0;
    }

    camera.lookAt(this.currentTarget);
  }

  /** Desired camera position/target into _desiredPos/_desiredTarget from current smoothed state. */
  private computeDesired(car: VehicleNetState, speedRatio = Math.min(1, Math.abs(car.speed) / REF_TOP_SPEED)): void {
    const fx = Math.sin(this.camYaw);
    const fz = Math.cos(this.camYaw);
    const rx = -fz;
    const rz = fx;

    const dist = BASE_DISTANCE + SPEED_DISTANCE * speedRatio + BOOST_DISTANCE * this.boostAmount;
    const height = BASE_HEIGHT + SPEED_HEIGHT * speedRatio - this.landingDip;
    const ahead = LOOK_AHEAD + SPEED_LOOK_AHEAD * speedRatio;
    // Follow road slope softly so crests/dips don't bury the camera or the car
    const slope = Math.sin(this.smoothPitch * 0.75);

    _desiredPos.set(
      car.x - fx * dist + rx * this.lateral,
      this.smoothY + Math.max(0.9, height - slope * dist),
      car.z - fz * dist + rz * this.lateral
    );
    _desiredTarget.set(
      car.x + fx * ahead,
      this.smoothY + TARGET_HEIGHT + slope * ahead * 0.6,
      car.z + fz * ahead
    );
  }

  private applyFov(camera: THREE.PerspectiveCamera, target: number, alpha: number): void {
    if (Math.abs(camera.fov - target) > 0.02) {
      camera.fov += (target - camera.fov) * Math.min(1, alpha);
      camera.updateProjectionMatrix();
    }
  }
}
