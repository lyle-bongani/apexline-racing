// Headless bot race on every track using the shared physics: reports lap times, top speed, stalls.
import { buildTrackGeometryData, createInitialVehicleState, stepVehiclePhysics, computeBotInput, FIXED_DT } from '../shared/dist/index.js';

for (const trackId of ['sunset-circuit', 'apex-switchback', 'neon-gridway']) {
  const track = buildTrackGeometryData(trackId);
  const cars = [0, 1, 2].map((s) => createInitialVehicleState(s, track));
  const laps = 2;
  let tick = 0, top = 0, slowTicks = 0;
  const speeds = [];
  let spike = null;
  const limit = 60 * 240;
  while (tick < limit && !cars.every((c) => c.finished)) {
    tick++;
    const elapsedMs = tick * FIXED_DT * 1000;
    const lead = Math.max(...cars.map((c) => c.raceProgress));
    for (const c of cars) {
      const input = computeBotInput(c, track, tick, lead, elapsedMs);
      stepVehiclePhysics(c, input, track, FIXED_DT, laps, elapsedMs, 1, false);
      if (c.speed > top) { top = c.speed; spike = { grounded: c.grounded, boosting: c.boosting, drifting: c.drifting, y: c.y.toFixed(1), tick }; }
      speeds.push(c.speed);
      if (tick > 300 && !c.finished && c.speed < 5) slowTicks++;
    }
  }
  const res = cars.map((c) => (c.finished ? (c.finishTimeMs / 1000 / laps).toFixed(1) + 's/lap' : 'DNF'));
  speeds.sort((a, b) => a - b);
  const p = (q) => (speeds[Math.floor(speeds.length * q)] * 3.6).toFixed(0);
  const over = speeds.filter((s) => s * 3.6 > 260).length;
  console.log(`${trackId}: ${res.join(', ')} | p50 ${p(0.5)} p99 ${p(0.99)} top ${(top * 3.6).toFixed(0)} km/h | ticks>260kmh ${over} | top-state ${JSON.stringify(spike)} | stalled ${(slowTicks / 60).toFixed(1)}s`);
}
