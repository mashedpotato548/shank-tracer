/** Turns a fitted flight into a drawable, time-indexed image path plus headline numbers. */
import { depth, project, type Point } from './camera';
import { flightStats, positionAt, simulate, type FlightStats, type Launch, type Vec3 } from './physics';
import type { TrackResult } from './track';

export interface Adjust {
  /** Stretches (> 1) or shortens the part of the flight that was not seen: the ball lands later or sooner. */
  time: number;
  /**
   * Corrections made by hand, in analysis pixels: how far the line was dragged at its three
   * handles (half-way up the picture, top, landing). The line bends smoothly through them; its start stays put.
   */
  nudge: Point[];
}

export const NO_ADJUST: Adjust = { time: 1, nudge: [] };

/** Number of handles a path can be dragged by. */
export const HANDLES = 3;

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
  /** Sample indices of the handles the line can be dragged by: half-way up, top, landing (or the end of what the clip shows). */
  knots: number[];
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

/**
 * `shown` is the video time up to which the line can be seen (the end of the clip): the handles
 * are kept within that part, so a flight cut short by the video can still be corrected.
 */
export function buildPath(track: TrackResult, width: number, height: number, adjust: Adjust = NO_ADJUST, shown = Infinity): TracePath {
  const cal = track.calibration;
  const launch = track.launch;
  const traj = simulate(launch, cal.ball, cal.ball.y, 14);
  const stats = flightStats(traj, launch);
  const step = 1 / 240;
  const res = residualTrack(track, launch);
  const w: Vec3 = { x: 0, y: 0, z: 0 };
  const p: Point = { x: 0, y: 0 };
  let apexIndex = 0;
  let apexY = -Infinity;
  let j = 0;
  const first = res.t.length ? res.t[0] : 0;
  const lastT = res.t.length ? res.t[res.t.length - 1] : 0;
  const seen = res.t.length ? lastT - track.t0 : 0;
  // Flight time as a function of video time. While the ball is seen the two are the same; after
  // that the pace eases towards 1 / time, without a jolt in the speed of the line.
  const pace = 1 / Math.min(3, Math.max(0.3, adjust.time));
  const ease = 0.35;
  const flightAt = (tv: number): number => {
    const u = tv - seen;
    return u <= 0 || pace === 1 ? tv : seen + u * pace + (1 - pace) * ease * (1 - Math.exp(-u / ease));
  };
  let n = 2;
  while (n < 240 * 40 && flightAt((n - 1) * step) < traj.flightTime) n++;
  const xs = new Float32Array(n);
  const ys = new Float32Array(n);
  const rows = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const T = Math.min(traj.flightTime, flightAt(i * step));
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
    xs[i] = p.x + ox;
    ys[i] = p.y + oy;
  }
  // Corrections by hand: each handle carries its neighbourhood with it, fading to nothing at the lie.
  // The handles: half-way up the picture, the top, the landing. Seen from behind, the ball spends
  // most of its climb near the top, so a handle half-way in time would crowd the summit. When the
  // clip ends first, the last handle is the end of what is shown and the others share the way to it.
  const last = Math.max(3, Math.min(n - 1, Math.floor((shown - track.t0) / step)));
  const top = Math.min(apexIndex, last);
  let mid = Math.max(1, Math.round(top / 2));
  const half = (ys[0] + ys[top]) / 2;
  for (let i = 1; i < top; i++) {
    if (ys[i] <= half) {
      mid = i;
      break;
    }
  }
  mid = Math.min(mid, last - 2);
  // Half-way along the drawn line between two samples.
  const between = (a: number, b: number): number => {
    let total = 0;
    for (let i = a + 1; i <= b; i++) total += Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]) || 0;
    let run = 0;
    for (let i = a + 1; i < b; i++) {
      run += Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]) || 0;
      if (run >= total / 2) return i;
    }
    return Math.round((a + b) / 2);
  };
  // The top is a handle of its own only when it stands clear of the last one.
  const clear = Math.hypot(xs[top] - xs[last], ys[top] - ys[last]) > 0.06 * Math.max(width, height);
  const second = top > mid && top < last && clear ? top : Math.min(last - 1, Math.max(mid + 1, between(mid, last)));
  const knots = [mid, second, last];
  const nudge = adjust.nudge;
  if (nudge.some((d) => d && (d.x !== 0 || d.y !== 0))) {
    const kx = [0, ...knots];
    const bend = (vals: number[], i: number): number => {
      const v = [0, ...vals];
      // Monotone cubic through the knots: no overshoot between two handles.
      let k = 0;
      while (k < kx.length - 2 && i > kx[k + 1]) k++;
      const h = Math.max(1, kx[k + 1] - kx[k]);
      const d = (v[k + 1] - v[k]) / h;
      const slope = (j: number): number => {
        if (j <= 0 || j >= kx.length - 1) return 0;
        const a = (v[j] - v[j - 1]) / Math.max(1, kx[j] - kx[j - 1]);
        const b = (v[j + 1] - v[j]) / Math.max(1, kx[j + 1] - kx[j]);
        return a * b <= 0 ? 0 : (2 * a * b) / (a + b);
      };
      const u = Math.min(1, Math.max(0, (i - kx[k]) / h));
      const m0 = k === 0 ? d : slope(k);
      const m1 = slope(k + 1);
      const u2 = u * u;
      const u3 = u2 * u;
      return (2 * u3 - 3 * u2 + 1) * v[k] + (u3 - 2 * u2 + u) * h * m0 + (-2 * u3 + 3 * u2) * v[k + 1] + (u3 - u2) * h * m1;
    };
    const vx = knots.map((_, j) => nudge[j]?.x ?? 0);
    const vy = knots.map((_, j) => nudge[j]?.y ?? 0);
    for (let i = 0; i < n; i++) {
      xs[i] += bend(vx, i);
      ys[i] += bend(vy, i);
    }
  }
  // Height shown follows the line when its top is dragged up or down.
  const rise = ys[0] - (ys[apexIndex] - (nudge[1]?.y ?? 0));
  const lift = knots[1] === apexIndex && rise > 1 ? Math.min(3, Math.max(0.3, (ys[0] - ys[apexIndex]) / rise)) : 1;
  for (let i = 0; i < n; i++) {
    xs[i] /= width;
    ys[i] /= height;
  }
  return {
    t0: track.t0,
    tEnd: track.t0 + (n - 1) * step,
    step,
    xs,
    ys,
    rows,
    apexIndex,
    knots,
    launch,
    stats: { ...stats, apex: stats.apex * lift, flightTime: (n - 1) * step },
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
