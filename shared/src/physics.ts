import type { ControlInput, RaceEvent, VehicleNetState } from './protocol.js';
import {
  findNearestTrackPoint,
  sampleTrackAtS,
  type TrackGeometryData
} from './tracks.js';

export const FIXED_DT = 1 / 60;
export const CAR_HALF_WIDTH = 1.15;
export const CAR_COLLISION_RADIUS = 1.75;
// Readable arcade pace: ~198 km/h top, ~252 km/h on boost (was 281 / 389 km/h)
export const MAX_SPEED = 55;
export const BOOST_MAX_SPEED = 70;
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
  const lateral = col * 5.2;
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
    drafting: false,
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
  elapsedMs: number,
  speedScale = 1.0,
  drafting = false
): StepPhysicsResult {
  const events: RaceEvent[] = [];
  car.lastInputSeq = input.seq;

  if (car.shieldTimer > 0) car.shieldTimer = Math.max(0, car.shieldTimer - dt);
  if (car.stunTimer > 0) car.stunTimer = Math.max(0, car.stunTimer - dt);
  if (car.boostPadTimer > 0) car.boostPadTimer = Math.max(0, car.boostPadTimer - dt);

  const steerInput = Math.max(-1, Math.min(1, input.steer));
  const throttleInput = Math.max(0, Math.min(1, input.throttle));
  const brakeInput = Math.max(0, Math.min(1, input.brake));
  const autoGas = input.autoGas !== false;

  // Responsive linear steering ramp: fast crisp turn-in and recentering without non-linear surges
  // Progressive turn-in (~0.4s to full lock on a digital key), quicker self-centering, and
  // counter-steer snaps faster so corrections still feel responsive.
  const counterSteer = steerInput * car.steerVisual < 0;
  const steerRampRate = Math.abs(steerInput) > 0.05 ? (counterSteer ? 9.0 : 5.2) : 8.0;
  car.steerVisual += (steerInput - car.steerVisual) * Math.min(1, dt * steerRampRate);
  // Soft response curve: small inputs (phone tilt/touch) are gentle, full lock is unchanged
  const curvedSteer = car.steerVisual * (0.55 + 0.45 * Math.abs(car.steerVisual));

  // Forward & right unit vectors from car yaw (yaw=0 -> +Z, sin(yaw)=X, cos(yaw)=Z)
  const fx = Math.sin(car.yaw);
  const fz = Math.cos(car.yaw);
  const rx = -fz;
  const rz = fx;

  let forwardVel = car.vx * fx + car.vz * fz;
  let lateralVel = car.vx * rx + car.vz * rz;

  // Drifting condition (NFS: No Limits style — swipe down / brake at speed enters high-speed drift)
  const wasDrifting = car.drifting;
  const isDrifting = car.grounded && brakeInput > 0.25 && forwardVel > 20;
  car.drifting = isDrifting;

  // Drift-exit mini-turbo (deterministic, uses existing boostPadTimer)
  if (wasDrifting && !isDrifting && forwardVel > 35 && car.nitro >= 18 && car.stunTimer <= 0 && !car.finished) {
    car.boostPadTimer = Math.max(car.boostPadTimer, 0.55);
  }

  // Boost & nitro logic
  const wantsBoost = input.boost && car.nitro > 4 && car.stunTimer <= 0 && !car.finished;
  const boostPadActive = car.boostPadTimer > 0;
  car.boosting = wantsBoost || boostPadActive;
  car.drafting = drafting && car.grounded && !car.finished && car.stunTimer <= 0;

  if (wantsBoost) {
    car.nitro = Math.max(0, car.nitro - 24 * dt);
  } else {
    const passiveGain = isDrifting ? 22 : 4.5;
    car.nitro = Math.min(100, car.nitro + passiveGain * dt);
  }
  if (car.drafting) {
    car.nitro = Math.min(100, car.nitro + 10 * dt);
  }

  // Steering angular rate (predictable flat curve across speed range)
  const absSpeed = Math.abs(forwardVel);
  // Speed-sensitive steering: full rate in town-speed, ~55% at top speed (stops 200km/h twitching)
  const speedSteerFactor = Math.min(1, absSpeed / 6) * (1 - Math.min(0.45, absSpeed / 150));
  const reverseSign = forwardVel < -1 ? -1 : 1;
  // Drifting restores most of the lost rate so hairpins are taken by drifting, arcade-style
  const driftTurnMul = isDrifting ? 1.45 : 1.0;
  const stunSteerMul = car.stunTimer > 0 ? 0.5 : 1.0;

  // Positive steer (right) decreases yaw; negative steer (left) increases yaw
  if (car.grounded) {
    const turnRate = 1.38 * speedSteerFactor * driftTurnMul * stunSteerMul * reverseSign;
    car.yaw = normalizeAngle(car.yaw - curvedSteer * turnRate * dt);
  } else {
    car.yaw = normalizeAngle(car.yaw - curvedSteer * 0.45 * dt);
  }

  // Recompute basis after yaw update
  const nfx = Math.sin(car.yaw);
  const nfz = Math.cos(car.yaw);
  const nrx = -nfz;
  const nrz = nfx;

  // Engine force & braking
  const stunSpeedCap = car.stunTimer > 0 ? 0.48 : 1.0;
  const draftMul = car.drafting ? 1.08 : 1.0;
  const topSpeed = (car.boosting ? BOOST_MAX_SPEED : MAX_SPEED) * stunSpeedCap * speedScale * draftMul;
  const effectiveThrottle = brakeInput > 0.25 && !isDrifting ? 0 : autoGas ? Math.max(1, throttleInput) : throttleInput;

  if (car.grounded) {
    const preEngineVel = forwardVel;
    if (car.boosting) {
      const boostAccel = (boostPadActive ? 46 : 36) * speedScale;
      forwardVel += boostAccel * dt;
    } else if (isDrifting && !car.finished) {
      const driftFloor = MAX_SPEED * 0.78 * stunSpeedCap * speedScale;
      if (forwardVel > driftFloor) {
        forwardVel = Math.max(driftFloor, forwardVel - 4 * dt);
      } else {
        forwardVel += 18 * speedScale * dt;
      }
    } else if (effectiveThrottle > 0 && !car.finished) {
      // 0-100 km/h ≈ 1.6s, near top speed after ~5-6s
      const accelCurve = 24 * (1 - Math.min(0.68, Math.max(0, forwardVel) / Math.max(1, topSpeed)));
      forwardVel += effectiveThrottle * Math.max(9, accelCurve) * speedScale * dt;
    }

    if (brakeInput > 0 && !isDrifting) {
      if (forwardVel > 2) {
        forwardVel = Math.max(0, forwardVel - brakeInput * 52 * dt);
      } else if (!car.finished) {
        // Reverse gear
        forwardVel = Math.max(-26, forwardVel - brakeInput * 28 * dt);
      }
    }

    // Rolling drag / coasting
    if (effectiveThrottle <= 0.05 && !car.boosting && !isDrifting) {
      forwardVel *= Math.exp(-0.9 * dt);
    }

    // Clamp top speed: engine/boost can never push past the cap (previously the smooth clamp
    // fought the accel and settled ~9 m/s above it); excess speed (boost ending, downhill) eases off.
    if (forwardVel > topSpeed) {
      const capped = Math.min(forwardVel, Math.max(topSpeed, preEngineVel));
      forwardVel = capped + (topSpeed - capped) * Math.min(1, dt * 5.0);
    }

    // Lateral grip (crisp normal grip, controlled arcade drift)
    const lateralGrip = isDrifting ? 5.0 : 13.5;
    lateralVel *= Math.exp(-lateralGrip * dt);
  } else {
    // Mild air drag
    forwardVel *= Math.exp(-0.2 * dt);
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

  // Gentle straight-tracking lane assist only after steering fully settles (doesn't fight micro-taps)
  if (car.grounded && Math.abs(steerInput) < 0.05 && Math.abs(car.steerVisual) < 0.08 && forwardVel > 16) {
    const trackYaw = Math.atan2(nearest.tangentX, nearest.tangentZ);
    const yawErr = normalizeAngle(trackYaw - car.yaw);
    const assistRate = Math.max(-0.42, Math.min(0.42, yawErr * 0.65));
    car.yaw = normalizeAngle(car.yaw + assistRate * dt);
  }

  // Wrong-way / spin-out recovery when slow or facing backward
  if (car.grounded && forwardVel < 16) {
    const trackYaw = Math.atan2(nearest.tangentX, nearest.tangentZ);
    const yawErr = normalizeAngle(trackYaw - car.yaw);
    if (Math.abs(yawErr) > 2.0) {
      car.yaw = normalizeAngle(car.yaw + Math.sign(yawErr) * 3.2 * dt);
    }
  }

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

    // Reflect outward velocity component gently without draining momentum
    const vOut = car.vx * nearest.rightX + car.vz * nearest.rightZ;
    if (vOut * sign > 0) {
      car.vx -= nearest.rightX * vOut * 1.15;
      car.vz -= nearest.rightZ * vOut * 1.15;
      car.vx *= 0.988;
      car.vz *= 0.988;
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

const BOT_BASE_SKILLS = [0.8, 0.77, 0.83, 0.75, 0.81, 0.73];

export function computeBotSpeedScale(
  car: VehicleNetState,
  leaderHumanProgress: number | null
): number {
  let scale = BOT_BASE_SKILLS[car.slot % BOT_BASE_SKILLS.length];
  if (leaderHumanProgress !== null) {
    const gap = car.raceProgress - leaderHumanProgress;
    if (gap > 25) {
      scale = Math.max(0.64, scale - Math.min(0.14, ((gap - 25) / 100) * 0.14));
    } else if (gap < -90) {
      scale = Math.min(0.88, scale + Math.min(0.08, ((-gap - 90) / 140) * 0.08));
    }
  }
  return scale;
}

export function computeBotInput(
  car: VehicleNetState,
  track: TrackGeometryData,
  seq: number,
  leaderHumanProgress: number | null = null,
  elapsedMs = 0
): ControlInput {
  // Varied multi-lane racing line across wider avenues
  const laneBias =
    ((car.slot % 3) - 1) * 5.6 + Math.sin(elapsedMs * 0.00055 + car.slot * 2.15) * 2.4;
  const lookAhead = sampleTrackAtS(track, car.s + 38);
  const targetX = lookAhead.x + lookAhead.nx * laneBias;
  const targetZ = lookAhead.z + lookAhead.nz * laneBias;

  const desiredYaw = Math.atan2(targetX - car.x, targetZ - car.z);
  const yawErr = normalizeAngle(desiredYaw - car.yaw);

  // Positive steer turns right (decreases yaw), negative steer turns left (increases yaw)
  const steer = Math.max(-1, Math.min(1, -yawErr * 1.9));
  const absYawErr = Math.abs(yawErr);
  const midTurn = absYawErr > 0.32;
  const sharpTurn = absYawErr > 0.52;

  return {
    seq,
    steer,
    throttle: midTurn ? 0.65 : 1.0,
    brake: sharpTurn && car.speed > 44 ? 0.35 : 0,
    boost:
      car.nitro > 82 &&
      absYawErr < 0.14 &&
      (leaderHumanProgress === null || car.raceProgress < leaderHumanProgress + 15),
    usePowerUp: car.heldPowerUp !== null && absYawErr < 0.25 && (seq + car.slot * 37) % 120 === 0,
    autoGas: !midTurn,
    timestamp: Date.now()
  };
}
