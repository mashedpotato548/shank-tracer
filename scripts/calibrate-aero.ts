// Grid-search the aero coefficients against tour launch-monitor averages.
import { simulate, flightStats, AERO, type AeroModel, type Launch } from '../src/core/physics';
const MPH = 0.44704, YD = 0.9144;
// [ball speed mph, launch°, spin rpm, carry yd, apex yd, land angle°]
const REF = [
  [167, 10.9, 2686, 275, 32, 38], [158, 9.2, 3655, 243, 30, 37], [146, 10.2, 4437, 225, 29, 43],
  [137, 11.0, 4836, 203, 28, 44], [132, 12.1, 5361, 194, 31, 45], [127, 14.1, 6231, 183, 30, 47],
  [120, 16.3, 7097, 172, 32, 50], [115, 18.1, 7998, 160, 31, 50], [109, 20.4, 8647, 148, 30, 51],
  [102, 24.2, 9304, 136, 30, 52], [140, 13.2, 2611, 218, 25, 37], [104, 19.0, 6699, 141, 26, 47],
];
function err(a: AeroModel, verbose = false) {
  let e = 0;
  for (const [mph, la, spin, carry, apex, land] of REF) {
    const l: Launch = { speed: mph * MPH, launchDeg: la, azimuthDeg: 0, spinRpm: spin, axisTiltDeg: 0 };
    const s = flightStats(simulate(l, { x: 0, y: 0, z: 0 }, 0, 15, 0.005, a), l);
    const ec = (s.carry / YD - carry) / carry, ea = (s.apex / YD - apex) / apex, el = (s.landingAngleDeg - land) / land;
    e += ec * ec * 4 + ea * ea + el * el * 0.5;
    if (verbose) console.log(`${mph}mph ${la}° ${spin}rpm: carry ${(s.carry / YD).toFixed(0)} (${carry}) apex ${(s.apex / YD).toFixed(1)} (${apex}) land ${s.landingAngleDeg.toFixed(0)} (${land}) t=${s.flightTime.toFixed(1)}`);
  }
  return e;
}
// Coordinate descent with shrinking steps (a full grid is needlessly slow).
let best = { ...AERO }, bestE = err(best);
const keys = ['cd0', 'cd1', 'clA', 'clB', 'clMax'] as const;
let step = { cd0: 0.03, cd1: 0.1, clA: 0.15, clB: 0.1, clMax: 0.06 } as Record<string, number>;
for (let round = 0; round < 60; round++) {
  let improved = false;
  for (const k of keys) for (const d of [-1, 1]) {
    const a = { ...best, [k]: Math.max(0, best[k] + d * step[k]) }; const e = err(a);
    if (e < bestE) { bestE = e; best = a; improved = true; }
  }
  if (!improved) for (const k of keys) step[k] *= 0.6;
}
console.log(bestE, JSON.stringify(best)); err(best, true);
