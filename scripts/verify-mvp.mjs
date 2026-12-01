import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import {
  FIXED_DT,
  buildTrackGeometryData,
  createInitialVehicleState,
  stepVehiclePhysics
} from '../shared/dist/index.js';

const TEST_PORT = 3456;
const BASE_HTTP = `http://127.0.0.1:${TEST_PORT}`;
const BASE_WS = `ws://127.0.0.1:${TEST_PORT}/ws`;

function runPhysicsChecks() {
  for (const trackId of ['sunset-circuit', 'apex-switchback', 'neon-gridway']) {
    const track = buildTrackGeometryData(trackId);
    assert(track.samples.length === 240, `${trackId}: expected 240 samples`);
    assert(track.length > 500, `${trackId}: expected track length > 500m`);

    // 1. Ramp launch test
    const ramp = track.ramps[0];
    const car = createInitialVehicleState(0, track);
    const sBeforeRamp = ramp.sStart - 15;
    const spBefore = track.samples.find((s) => s.s >= sBeforeRamp) ?? track.samples[0];
    car.s = spBefore.s;
    car.trackIndex = spBefore.index;
    car.x = spBefore.x;
    car.y = spBefore.y;
    car.z = spBefore.z;
    car.yaw = Math.atan2(spBefore.tx, spBefore.tz);
    car.vx = Math.sin(car.yaw) * 48;
    car.vz = Math.cos(car.yaw) * 48;

    let sawAirborne = false;
    for (let i = 0; i < 120; i++) {
      stepVehiclePhysics(
        car,
        { seq: i, steer: 0, throttle: 1, brake: 0, boost: true, usePowerUp: false, timestamp: Date.now() },
        track,
        FIXED_DT,
        3,
        i * 16
      );
      if (!car.grounded && car.vy > 1) sawAirborne = true;
    }
    assert(sawAirborne, `${trackId}: expected ramp launch airborne state`);

    // 2. Checkpoint + Lap validation check
    const lapCar = createInitialVehicleState(0, track);
    lapCar.lap = 1;
    lapCar.checkpoint = track.checkpoints - 1;
    lapCar.s = track.length - 5;
    const endSample = track.samples[0];
    lapCar.x = endSample.x + endSample.tx * 4;
    lapCar.z = endSample.z + endSample.tz * 4;
    lapCar.yaw = Math.atan2(endSample.tx, endSample.tz);
    lapCar.vx = endSample.tx * 40;
    lapCar.vz = endSample.tz * 40;
    const res = stepVehiclePhysics(
      lapCar,
      { seq: 1, steer: 0, throttle: 1, brake: 0, boost: false, usePowerUp: false, timestamp: Date.now() },
      track,
      FIXED_DT,
      3,
      5000
    );
    assert(
      lapCar.lap === 2 && res.events.some((e) => e.type === 'lap'),
      `${trackId}: expected crossing start/finish with all checkpoints to increment lap`
    );
  }
  console.log('[VERIFY] Shared physics & 3-track checks passed.');
}

function connectWs() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(BASE_WS);
    const queue = [];
    const waiters = [];

    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      const idx = waiters.findIndex((w) => w.pred(msg));
      if (idx !== -1) {
        const [w] = waiters.splice(idx, 1);
        w.resolve(msg);
      } else {
        queue.push(msg);
      }
    });

    ws.on('open', () => {
      resolve({
        ws,
        send(obj) {
          ws.send(JSON.stringify(obj));
        },
        waitFor(pred, timeoutMs = 6000) {
          const qIdx = queue.findIndex(pred);
          if (qIdx !== -1) {
            return Promise.resolve(queue.splice(qIdx, 1)[0]);
          }
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              const wIdx = waiters.findIndex((w) => w.resolve === res);
              if (wIdx !== -1) waiters.splice(wIdx, 1);
              rej(new Error('Timed out waiting for WS message'));
            }, timeoutMs);
            waiters.push({
              pred,
              resolve: (m) => {
                clearTimeout(timer);
                res(m);
              }
            });
          });
        }
      });
    });
    ws.on('error', reject);
  });
}

async function runE2E() {
  runPhysicsChecks();

  const srv = spawn('node', ['server/dist/index.js'], {
    env: { ...process.env, PORT: String(TEST_PORT) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    // Wait for server health
    let healthy = false;
    for (let i = 0; i < 30; i++) {
      try {
        const r = await fetch(`${BASE_HTTP}/api/health`);
        if (r.ok) {
          healthy = true;
          break;
        }
      } catch {
        // retry
      }
      await delay(200);
    }
    assert(healthy, 'Server failed to become healthy');

    // HTTP checks
    const rootRes = await fetch(`${BASE_HTTP}/`);
    assert(rootRes.status === 200, 'Expected 200 on /');
    const ctrlRes = await fetch(`${BASE_HTTP}/controller/`);
    assert(ctrlRes.status === 200, 'Expected 200 on /controller/');
    const redirRes = await fetch(`${BASE_HTTP}/controller?room=ABCDE`, { redirect: 'manual' });
    assert(
      redirRes.status === 302 && redirRes.headers.get('location') === '/controller/?room=ABCDE',
      'Expected /controller?room=ABCDE redirect preserving query string'
    );
    const netInfo = await (await fetch(`${BASE_HTTP}/api/network-info`)).json();
    assert(netInfo.port === TEST_PORT, 'Expected network-info port match');
    console.log('[VERIFY] HTTP static routes, redirect, and API checks passed.');

    // WS room creation & pairing
    const host = await connectWs();
    host.send({ type: 'create_room', name: 'HostPlayer' });
    const hostJoined = await host.waitFor((m) => m.type === 'room_joined');
    const roomCode = hostJoined.roomCode;
    assert(typeof roomCode === 'string' && roomCode.length === 5, 'Expected 5-char room code');

    const ctrl = await connectWs();
    ctrl.send({ type: 'pair_controller', roomCode, slot: 0 });
    const ctrlJoined = await ctrl.waitFor((m) => m.type === 'room_joined' && m.role === 'controller');
    assert(ctrlJoined.slot === 0, 'Controller should pair to slot 0');

    const lobbyAfterPair = await host.waitFor(
      (m) => m.type === 'lobby_state' && m.lobby.slots[0]?.hasController === true
    );
    assert(lobbyAfterPair.lobby.slots[0].hasController === true, 'Lobby must reflect paired controller');

    const guest = await connectWs();
    guest.send({ type: 'join_room', roomCode, name: 'GuestPlayer' });
    const guestJoined = await guest.waitFor((m) => m.type === 'room_joined');
    assert(guestJoined.slot === 1, 'Guest desktop should get slot 1');

    host.send({ type: 'add_bot' });
    const lobbyWithBot = await host.waitFor(
      (m) => m.type === 'lobby_state' && m.lobby.slots.some((s) => s.isBot)
    );
    assert(lobbyWithBot.lobby.slots.length === 3, 'Expected 3 racers (Host, Guest, Bot)');

    // Controller reconnect test
    const ctrlToken = ctrlJoined.clientToken;
    ctrl.ws.close();
    await delay(150);
    const ctrl2 = await connectWs();
    ctrl2.send({ type: 'reconnect', roomCode, clientToken: ctrlToken, role: 'controller' });
    const ctrlRejoined = await ctrl2.waitFor((m) => m.type === 'room_joined');
    assert(ctrlRejoined.slot === 0, 'Controller reconnect must preserve slot 0');

    // Start race & drive with controller input
    host.send({ type: 'start_race' });
    const cd3 = await host.waitFor((m) => m.type === 'race_countdown' && m.seconds === 3);
    assert(cd3.vehicles.length === 3, 'Countdown must include all 3 racers');
    await host.waitFor((m) => m.type === 'race_countdown' && m.seconds === 0, 5000);

    // Send swipe-up boost + steer input from controller
    for (let i = 1; i <= 15; i++) {
      ctrl2.send({
        type: 'input',
        input: { seq: i, steer: -0.5, throttle: 1, brake: 0, boost: true, usePowerUp: false, timestamp: Date.now() }
      });
      await delay(35);
    }

    const stateMsg = await host.waitFor(
      (m) => m.type === 'race_state' && m.vehicles.some((v) => v.slot === 0 && v.speed > 10),
      4000
    );
    const hostCar = stateMsg.vehicles.find((v) => v.slot === 0);
    assert(hostCar.speed > 10, 'Host car must accelerate from controller input');

    const ctrlTelemetry = await ctrl2.waitFor(
      (m) => m.type === 'controller_telemetry' && m.telemetry.speedKmh > 20,
      4000
    );
    assert(ctrlTelemetry.telemetry.speedKmh > 20, 'Controller must receive live speed telemetry');

    console.log('[VERIFY] End-to-end multiplayer, controller pairing, reconnect, and race sync passed.');

    host.ws.close();
    guest.ws.close();
    ctrl2.ws.close();
  } finally {
    srv.kill('SIGTERM');
    await delay(200);
  }
}

runE2E().catch((err) => {
  console.error('[VERIFY FAILED]', err);
  process.exit(1);
});
