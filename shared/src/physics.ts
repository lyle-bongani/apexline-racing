import type { ControlInput, RaceEvent, VehicleNetState } from './protocol.js';
import {
  findNearestTrackPoint,
  sampleTrackAtS,
  type TrackGeometryData
} from './tracks.js';

export const FIXED_DT = 1 / 60;
export const CAR_HALF_WIDTH = 1.15;
export const CAR_COLLISION_RADIUS = 1.75;
export const MAX_SPEED = 62;
export const BOOST_MAX_SPEED = 86;
export const GRAVITY = 28;

export function createInitialVehicleState(
  slot: number,
  track: TrackGeometryData
): VehicleNetState {
  // Staggered 2-column grid behind start/finish line (s = track.length - offset)
  const row = Math.floor(slot / 2);
  const col = slot % 2 === 0 ? -1 : 1;
  const startS = track.length - 12 - row * 7.5;
  const sample = sampleTrackAtS(track, startS);
  const lateral = col * 3.6;
  const x = sample.x + sample.nx * lateral;
  const z = sample.z + sample.nz * lateral;
  const yaw = Math.atan2(sample.tx, sample.tz);

  return {
    slot,
    x,
    y: sample.y,
    z,
    yaw,
    pitch: sample.slope,
    roll: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    speed: 0,
    steerVisual: 0,
    nitro: 60,
    grounded: true,
    drifting: false,
    boosting: false,
    boostPadTimer: 0,
    shieldTimer: 0,
    stunTimer: 0,
    heldPowerUp: null,
    lap: 1,
    checkpoint: 0,
    s: sample.s,
    trackIndex: sample.index,
    onRamp: false,
    raceProgress: sample.s - track.length,
    finished: false,
    finishTimeMs: null,
    rank: slot + 1,
    lastInputSeq: 0
  };
}

function normalizeAngle(a: number): number {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

export interface StepPhysicsResult {
  events: RaceEvent[];
}

export function stepVehiclePhysics(
  car: VehicleNetState,
  input: ControlInput,
  track: TrackGeometryData,
  dt: number,
  totalLaps: number,
  elapsedMs: number
): StepPhysicsResult {
  const events: RaceEvent[] = [];
  car.lastInputSeq = input.seq;

  if (car.shieldTimer > 0) car.shieldTimer = Math.max(0, car.shieldTimer - dt);
  if (car.stunTimer > 0) car.stunTimer = Math.max(0, car.stunTimer - dt);
  if (car.boostPadTimer > 0) car.boostPadTimer = Math.max(0, car.boostPadTimer - dt);

  const steerInput = Math.max(-1, Math.min(1, input.steer));
  const throttleInput = Math.max(0, Math.min(1, input.throttle));
  const brakeInput = Math.max(0, Math.min(1, input.brake));

  car.steerVisual += (steerInput - car.steerVisual) * Math.min(1, dt * 14);

  // Forward & right unit vectors from car yaw (yaw=0 -> +Z, sin(yaw)=X, cos(yaw)=Z)
  const fx = Math.sin(car.yaw);
  const fz = Math.cos(car.yaw);
  const rx = -fz;
  const rz = fx;

  let forwardVel = car.vx * fx + car.vz * fz;
  let lateralVel = car.vx * rx + car.vz * rz;

  // Boost & nitro logic
  const wantsBoost = input.boost && car.nitro > 4 && car.stunTimer <= 0 && !car.finished;
  const boostPadActive = car.boostPadTimer > 0;
  car.boosting = wantsBoost || boostPadActive;

  if (wantsBoost) {
    car.nitro = Math.max(0, car.nitro - 26 * dt);
  } else {
    const passiveGain = car.drifting ? 11 : 3.2;
    car.nitro = Math.min(100, car.nitro + passiveGain * dt);
  }

  // Drifting condition
  const isDrifting = car.grounded && brakeInput > 0.28 && Math.abs(steerInput) > 0.25 && forwardVel > 16;
  car.drifting = isDrifting;

  // Steering angular rate
  const absSpeed = Math.abs(forwardVel);
  const speedSteerFactor = Math.min(1, absSpeed / 12) * (1 - Math.min(0.45, absSpeed / 135));
  const reverseSign = forwardVel < -1 ? -1 : 1;
  const driftTurnMul = isDrifting ? 1.38 : 1.0;
  const stunSteerMul = car.stunTimer > 0 ? 0.5 : 1.0;

  // In this coordinate convention: positive steer (right) turns yaw clockwise -> negative delta yaw?
  // Wait: fx = sin(yaw), fz = cos(yaw). If yaw = 0 -> (0, 1). Right vector rx = -fz = -1, rz = 0?
  // Let's check right-hand Y-up (Three.js): forward=(0,0,1), up=(0,1,0).
  // forward x up = (0,0,1) x (0,1,0) = (-1, 0, 0).
  // Wait: if camera is behind car at -Z looking toward +Z, +X is LEFT on screen and -X is RIGHT on screen!
  // Let's verify: if camera is at (0, 4, -10) looking at (0, 0, 0), forward is +Z. Up is +Y.
  // Screen RIGHT = cross(forward, up) = (0,0,1) x (0,1,0) = (-1, 0, 0)!
  // So right vector IS (-fz, fx)!
  // And turning RIGHT means rotating forward (0,0,1) toward (-1,0,0), which means decreasing yaw!
  // Check: if yaw = -0.1, sin(-0.1) = -0.1 (moves toward -X = screen right!).
  // Therefore steer = +1 (right) -> yaw decreases; steer = -1 (left) -> yaw increases!
  if (car.grounded) {
    const turnRate = 2.45 * speedSteerFactor * driftTurnMul * stunSteerMul * reverseSign;
    car.yaw = normalizeAngle(car.yaw - steerInput * turnRate * dt);
  } else {
    // Subtle mid-air yaw control
    car.yaw = normalizeAngle(car.yaw - steerInput * 0.6 * dt);
  }

  // Recompute basis after yaw update
  const nfx = Math.sin(car.yaw);
  const nfz = Math.cos(car.yaw);
  const nrx = -nfz;
  const nrz = nfx;

  // Engine force & braking
  const stunSpeedCap = car.stunTimer > 0 ? 0.42 : 1.0;
  const topSpeed = (car.boosting ? BOOST_MAX_SPEED : MAX_SPEED) * stunSpeedCap;

  if (car.grounded) {
    if (car.boosting) {
      const boostAccel = boostPadActive ? 68 : 54;
      forwardVel += boostAccel * dt;
    } else if (throttleInput > 0 && !car.finished) {
      const accelCurve = 36 * (1 - Math.min(0.75, Math.max(0, forwardVel) / topSpeed));
      forwardVel += throttleInput * Math.max(8, accelCurve) * dt;
    }

    if (brakeInput > 0) {
      if (forwardVel > 2) {
        const brakeDecel = isDrifting ? 14 : 46;
        forwardVel = Math.max(0, forwardVel - brakeInput * brakeDecel * dt);
      } else if (!car.finished) {
        // Reverse gear
        forwardVel = Math.max(-22, forwardVel - brakeInput * 24 * dt);
      }
    }

    // Rolling drag / coasting
    if (throttleInput <= 0.05 && !car.boosting) {
      forwardVel *= Math.exp(-1.1 * dt);
    }

    // Clamp top speed smoothly
    if (forwardVel > topSpeed) {
      forwardVel += (topSpeed - forwardVel) * Math.min(1, dt * 4.5);
    }

    // Lateral grip (lower during drift for arcade power-sliding!)
    const lateralGrip = isDrifting ? 2.4 : 8.5;
    lateralVel *= Math.exp(-lateralGrip * dt);
  } else {
    // Mild air drag
    forwardVel *= Math.exp(-0.22 * dt);
    lateralVel *= Math.exp(-0.4 * dt);
  }

  car.vx = nfx * forwardVel + nrx * lateralVel;
  car.vz = nfz * forwardVel + nrz * lateralVel;

  // Integrate XZ position
  car.x += car.vx * dt;
  car.z += car.vz * dt;

  // Sample track surface at new position
  const nearest = findNearestTrackPoint(track, car.x, car.z, car.trackIndex);
  car.trackIndex = nearest.index;

  const halfWidth = nearest.width * 0.5;
  const u = nearest.lateralOffset / halfWidth;

  // Check ramps for elevation boost and lip launch
  let rampElevation = 0;
  let isOnRamp = false;
  for (const ramp of track.ramps) {
    if (nearest.s >= ramp.sStart && nearest.s <= ramp.sEnd && u >= ramp.uMin && u <= ramp.uMax) {
      const progress = (nearest.s - ramp.sStart) / Math.max(0.1, ramp.sEnd - ramp.sStart);
      rampElevation = Math.max(rampElevation, progress * ramp.height);
      isOnRamp = true;
    }
  }

  const surfaceY = nearest.groundY + rampElevation;

  // Ramp lip launch detection
  if (car.onRamp && !isOnRamp && car.grounded && forwardVel > 18) {
    const launchVy = Math.min(17.5, Math.max(8, forwardVel * 0.24));
    car.vy = launchVy;
    car.grounded = false;
    events.push({ type: 'ramp_launch', slot: car.slot, x: car.x, y: car.y, z: car.z });
  }
  car.onRamp = isOnRamp;

  // Vertical integration & ground clamping
  if (!car.grounded || car.y > surfaceY + 0.12) {
    car.vy -= GRAVITY * dt;
    car.y += car.vy * dt;
    if (car.y <= surfaceY) {
      car.y = surfaceY;
      car.vy = 0;
      car.grounded = true;
    } else {
      car.grounded = false;
    }
  } else {
    car.y = surfaceY;
    car.vy = 0;
    car.grounded = true;
  }

  // Smooth pitch & roll visuals
  const targetPitch = car.grounded
    ? (isOnRamp ? 0.22 : nearest.slope)
    : Math.max(-0.35, Math.min(0.35, car.vy * 0.02));
  const targetRoll = car.grounded ? steerInput * Math.min(0.14, absSpeed * 0.0028) : 0;
  car.pitch += (targetPitch - car.pitch) * Math.min(1, dt * 10);
  car.roll += (targetRoll - car.roll) * Math.min(1, dt * 10);

  // Track barrier wall clamping
  const maxLateral = halfWidth - CAR_HALF_WIDTH;
  if (Math.abs(nearest.lateralOffset) > maxLateral) {
    const sign = Math.sign(nearest.lateralOffset);
    const excess = Math.abs(nearest.lateralOffset) - maxLateral;
    car.x -= nearest.rightX * sign * excess;
    car.z -= nearest.rightZ * sign * excess;

    // Reflect outward velocity component gently
    const vOut = car.vx * nearest.rightX + car.vz * nearest.rightZ;
    if (vOut * sign > 0) {
      car.vx -= nearest.rightX * vOut * 1.25;
      car.vz -= nearest.rightZ * vOut * 1.25;
      car.vx *= 0.9;
      car.vz *= 0.9;
    }
  }

  // Boost pad detection
  if (car.grounded) {
    for (const pad of track.boostPads) {
      if (nearest.s >= pad.sStart && nearest.s <= pad.sEnd && u >= pad.uMin && u <= pad.uMax) {
        if (car.boostPadTimer < 0.7) {
          events.push({ type: 'boost_pad', slot: car.slot, x: car.x, y: car.y, z: car.z });
        }
        car.boostPadTimer = 1.1;
        car.nitro = Math.min(100, car.nitro + 12 * dt);
      }
    }
  }

  // Checkpoint & lap validation
  const prevS = car.s;
  car.s = nearest.s;

  const cpCount = track.checkpoints;
  const currentZone = Math.min(cpCount - 1, Math.floor((car.s / track.length) * cpCount));
  if (currentZone === car.checkpoint + 1) {
    car.checkpoint = currentZone;
  }

  // Start/finish crossing detection (prevS near end -> car.s near start)
  if (prevS > track.length * 0.82 && car.s < track.length * 0.18) {
    if (car.checkpoint >= cpCount - 1 && !car.finished) {
      car.checkpoint = 0;
      if (car.lap >= totalLaps) {
        car.finished = true;
        car.finishTimeMs = Math.round(elapsedMs);
        events.push({ type: 'finish', slot: car.slot, lap: car.lap });
      } else {
        car.lap += 1;
        events.push({ type: 'lap', slot: car.slot, lap: car.lap });
      }
    }
  }

  car.speed = Math.hypot(car.vx, car.vz);

  // Race progress calculation
  if (car.finished) {
    car.raceProgress = (totalLaps + 1) * track.length + (1_000_000 - (car.finishTimeMs ?? 0)) * 0.01;
  } else {
    // Handle pre-start-line negative s on lap 1 before crossing start line first time
    const effectiveS = car.lap === 1 && car.checkpoint === 0 && car.s > track.length * 0.85
      ? car.s - track.length
      : car.s;
    car.raceProgress = (car.lap - 1) * track.length + effectiveS;
  }

  return { events };
}

export function resolveCarCollisions(cars: VehicleNetState[]): void {
  const minDist = CAR_COLLISION_RADIUS * 2;
  for (let i = 0; i < cars.length; i++) {
    for (let j = i + 1; j < cars.length; j++) {
      const a = cars[i];
      const b = cars[j];
      if (Math.abs(a.y - b.y) > 2.5) continue;
      const dx = b.x - a.x;
      const dz = b.z - a.z;
      const dist = Math.hypot(dx, dz);
      if (dist > 0.001 && dist < minDist) {
        const nx = dx / dist;
        const nz = dz / dist;
        const overlap = (minDist - dist) * 0.5;
        a.x -= nx * overlap;
        a.z -= nz * overlap;
        b.x += nx * overlap;
        b.z += nz * overlap;

        const rvx = b.vx - a.vx;
        const rvz = b.vz - a.vz;
        const velAlongNormal = rvx * nx + rvz * nz;
        if (velAlongNormal < 0) {
          const restitution = 0.55;
          const impulse = -(1 + restitution) * velAlongNormal * 0.5;
          const aShield = a.shieldTimer > 0 ? 1.5 : 1.0;
          const bShield = b.shieldTimer > 0 ? 1.5 : 1.0;
          a.vx -= impulse * nx * bShield;
          a.vz -= impulse * nz * bShield;
          b.vx += impulse * nx * aShield;
          b.vz += impulse * nz * aShield;
        }
      }
    }
  }
}

export function computeBotInput(
  car: VehicleNetState,
  track: TrackGeometryData,
  seq: number
): ControlInput {
  // Look ahead 28m along spline with a lane offset determined by slot
  const laneBias = ((car.slot % 3) - 1) * 3.2;
  const lookAhead = sampleTrackAtS(track, car.s + 28);
  const targetX = lookAhead.x + lookAhead.nx * laneBias;
  const targetZ = lookAhead.z + lookAhead.nz * laneBias;

  const desiredYaw = Math.atan2(targetX - car.x, targetZ - car.z);
  const yawErr = normalizeAngle(desiredYaw - car.yaw);

  // Recall: steer > 0 turns right (decreases yaw), steer < 0 turns left (increases yaw)
  const steer = Math.max(-1, Math.min(1, -yawErr * 2.1));
  const sharpTurn = Math.abs(yawErr) > 0.55;

  return {
    seq,
    steer,
    throttle: sharpTurn ? 0.72 : 1.0,
    brake: sharpTurn && car.speed > 46 ? 0.35 : 0,
    boost: car.nitro > 45 && Math.abs(yawErr) < 0.22,
    usePowerUp: car.heldPowerUp !== null && Math.abs(yawErr) < 0.35,
    timestamp: Date.now()
  };
}
