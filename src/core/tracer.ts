/** Turns a fitted flight into a drawable, time-indexed image path plus headline numbers. */
import { depth, project, type Point } from './camera';
import { flightStats, positionAt, simulate, type FlightStats, type Launch, type Vec3 } from './physics';
import type { TrackResult } from './track';

export interface Adjust {
  /** Multiplies the fitted spin: > 1 flies higher and lands steeper. */
  height: number;
  /** Added to the spin-axis tilt (degrees): bends the flight right (+) or left (-). */
  curve: number;
}

export const NO_ADJUST: Adjust = { height: 1, curve: 0 };

export interface TracePath {
  /** Impact and landing instants in video time (s). */
  t0: number;
  tEnd: number;
  /** Sample period (s). */
  step: number;
  /** Image positions normalised to [0, 1] of the frame; NaN when behind the camera. */
  xs: Float32Array;
  ys: Float32Array;
  /**
   * Per sample, how many rows below the horizon a ground point at the same depth would be:
   * the factor by which hand-held parallax applies to that sample.
   */
  rows: Float32Array;
  /** Index of the highest point of the flight. */
  apexIndex: number;
  launch: Launch;
  stats: FlightStats;
  /** Video time until which the ball was actually seen; beyond it the path is a prediction. */
  seenUntil: number;
}

/** Smoothed model-vs-observation offsets, so the drawn line hugs the ball wherever it was seen. */
function residualTrack(track: TrackResult, launch: Launch): { t: number[]; dx: number[]; dy: number[] } {
  const cal = track.calibration;
  const obs = track.observations;
  const last = obs.length ? obs[obs.length - 1].t - track.t0 : 0;
  const traj = simulate(launch, cal.ball, cal.ball.y, Math.max(0.1, last + 0.05));
  const w: Vec3 = { x: 0, y: 0, z: 0 };
  const p: Point = { x: 0, y: 0 };
  const rx: number[] = [];
  const ry: number[] = [];
  for (const o of obs) {
    positionAt(traj, Math.max(0, o.t - track.t0), w);
    project(cal.camera, w, p);
    rx.push(o.x - p.x);
    ry.push(o.y - p.y);
  }
  const t: number[] = [];
  const dx: number[] = [];
  const dy: number[] = [];
  const R = 3;
  for (let i = 0; i < obs.length; i++) {
    let sx = 0;
    let sy = 0;
    let sw = 0;
    for (let k = Math.max(0, i - R); k <= Math.min(obs.length - 1, i + R); k++) {
      const wt = (R + 1 - Math.abs(k - i)) / obs[k].sigma;
      sx += rx[k] * wt;
      sy += ry[k] * wt;
      sw += wt;
    }
    t.push(obs[i].t);
    dx.push(sx / sw);
    dy.push(sy / sw);
  }
  return { t, dx, dy };
}

export function buildPath(track: TrackResult, width: number, height: number, adjust: Adjust = NO_ADJUST): TracePath {
  const cal = track.calibration;
  const adjusted = adjust.height !== 1 || adjust.curve !== 0;
  const launch: Launch = {
    ...track.launch,
    spinRpm: track.launch.spinRpm * adjust.height,
    axisTiltDeg: track.launch.axisTiltDeg + adjust.curve,
  };
  const traj = simulate(launch, cal.ball, cal.ball.y, 14);
  const stats = flightStats(traj, launch);
  const step = 1 / 240;
  const n = Math.max(2, Math.ceil(traj.flightTime / step) + 1);
  const xs = new Float32Array(n);
  const ys = new Float32Array(n);
  const rows = new Float32Array(n);
  // Offsets are measured against the unadjusted fit so that manual tweaks leave the seen part alone.
  const res = residualTrack(track, track.launch);
  const base = adjusted ? simulate(track.launch, cal.ball, cal.ball.y, 14) : traj;
  const w: Vec3 = { x: 0, y: 0, z: 0 };
  const p: Point = { x: 0, y: 0 };
  const q: Point = { x: 0, y: 0 };
  let apexIndex = 0;
  let apexY = -Infinity;
  let j = 0;
  const first = res.t.length ? res.t[0] : 0;
  const lastT = res.t.length ? res.t[res.t.length - 1] : 0;
  const seen = res.t.length ? lastT - track.t0 : 0;
  for (let i = 0; i < n; i++) {
    const T = Math.min(traj.flightTime, i * step);
    positionAt(traj, T, w);
    if (w.y > apexY) {
      apexY = w.y;
      apexIndex = i;
    }
    rows[i] = (cal.camera.f * cal.camera.h) / Math.max(0.5, depth(cal.camera, w));
    if (!project(cal.camera, w, p)) {
      xs[i] = NaN;
      ys[i] = NaN;
      continue;
    }
    let ox = 0;
    let oy = 0;
    const tv = track.t0 + T;
    if (res.t.length) {
      if (tv <= first) {
        const k = first > track.t0 ? Math.max(0, (tv - track.t0) / (first - track.t0)) : 1;
        ox = res.dx[0] * k;
        oy = res.dy[0] * k;
      } else if (tv >= lastT) {
        const k = Math.exp(-(tv - lastT) / 0.5);
        ox = res.dx[res.dx.length - 1] * k;
        oy = res.dy[res.dy.length - 1] * k;
      } else {
        while (j < res.t.length - 2 && res.t[j + 1] < tv) j++;
        const k = (tv - res.t[j]) / Math.max(1e-6, res.t[j + 1] - res.t[j]);
        ox = res.dx[j] + (res.dx[j + 1] - res.dx[j]) * k;
        oy = res.dy[j] + (res.dy[j + 1] - res.dy[j]) * k;
      }
    }
    let x = p.x + ox;
    let y = p.y + oy;
    if (adjusted) {
      // Blend from the fitted path (where the ball was seen) into the adjusted one.
      positionAt(base, T, w);
      if (project(cal.camera, w, q)) {
        const k = seen > 0 ? Math.min(1, Math.max(0, (T - seen * 0.6) / Math.max(0.2, seen * 0.8))) : 1;
        const e = k * k * (3 - 2 * k);
        x = (q.x + ox) * (1 - e) + x * e;
        y = (q.y + oy) * (1 - e) + y * e;
      }
    }
    xs[i] = x / width;
    ys[i] = y / height;
  }
  return {
    t0: track.t0,
    tEnd: track.t0 + traj.flightTime,
    step,
    xs,
    ys,
    rows,
    apexIndex,
    launch,
    stats,
    seenUntil: track.lastSeen,
  };
}

/** Position of the tracer head at video time t (normalised), or null before impact. */
export function headAt(path: TracePath, t: number): { x: number; y: number; index: number } | null {
  if (t < path.t0) return null;
  const f = Math.min(path.xs.length - 1, (t - path.t0) / path.step);
  const i = Math.min(path.xs.length - 2, Math.floor(f));
  const k = f - i;
  return { x: path.xs[i] + (path.xs[i + 1] - path.xs[i]) * k, y: path.ys[i] + (path.ys[i + 1] - path.ys[i]) * k, index: f };
}
