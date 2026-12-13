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
  /** The line drawn by hand, when the player placed its points: it then replaces the computed one. */
  manual?: Manual;
}

export interface Manual {
  /** Points the line goes through, in analysis pixels of the scene: the ball before the strike first, then along the flight. */
  pts: Point[];
  /** Seconds between the strike and the last point. */
  time: number;
  /** Correction of the instant of the strike, in seconds. */
  shift: number;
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
  /**
   * Sample indices of the handles the line can be dragged by: half-way up, top, landing (or the end
   * of what the clip shows). For a line drawn by hand: the sample of each of its points.
   */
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

/** A smooth curve through the points (centripetal Catmull-Rom: no loops, no overshoot between close points). */
function spline(pts: Point[], per = 40): { x: number[]; y: number[]; len: number[]; mark: number[] } {
  const x: number[] = [];
  const y: number[] = [];
  const mark: number[] = [];
  const m = pts.length;
  const get = (i: number): Point => {
    if (i < 0) return { x: 2 * pts[0].x - pts[1].x, y: 2 * pts[0].y - pts[1].y };
    if (i >= m) return { x: 2 * pts[m - 1].x - pts[m - 2].x, y: 2 * pts[m - 1].y - pts[m - 2].y };
    return pts[i];
  };
  const knot = (a: Point, b: Point) => Math.sqrt(Math.max(1e-3, Math.hypot(b.x - a.x, b.y - a.y)));
  for (let i = 0; i < m - 1; i++) {
    const p0 = get(i - 1);
    const p1 = get(i);
    const p2 = get(i + 1);
    const p3 = get(i + 2);
    const t1 = knot(p0, p1);
    const t2 = t1 + knot(p1, p2);
    const t3 = t2 + knot(p2, p3);
    mark.push(x.length);
    for (let k = 0; k < per; k++) {
      const t = t1 + ((t2 - t1) * k) / per;
      const mix = (a: number, b: number, ta: number, tb: number) => (a * (tb - t) + b * (t - ta)) / (tb - ta);
      for (const c of ['x', 'y'] as const) {
        const a1 = mix(p0[c], p1[c], 0, t1);
        const a2 = mix(p1[c], p2[c], t1, t2);
        const a3 = mix(p2[c], p3[c], t2, t3);
        const b1 = mix(a1, a2, 0, t2);
        const b2 = mix(a2, a3, t1, t3);
        (c === 'x' ? x : y).push(mix(b1, b2, t1, t2));
      }
    }
  }
  mark.push(x.length);
  x.push(pts[m - 1].x);
  y.push(pts[m - 1].y);
  const len = [0];
  for (let i = 1; i < x.length; i++) len.push(len[i - 1] + Math.hypot(x[i] - x[i - 1], y[i] - y[i - 1]));
  return { x, y, len, mark };
}

/**
 * The line drawn by hand, sampled in time. Its shape is the player's; its pace is borrowed from the
 * computed flight (fast off the club, slow near the top), stretched so that the top of the drawn
 * line is reached when the computed ball is at its highest.
 */
function byHand(man: Manual, xs: Float32Array, ys: Float32Array, rows: Float32Array, end: number, apex: number, step: number): { xs: Float32Array; ys: Float32Array; rows: Float32Array; knots: number[]; apexIndex: number } {
  const curve = spline(man.pts);
  const total = Math.max(1e-6, curve.len[curve.len.length - 1]);
  // Share of the computed line covered at each of its samples.
  const G = new Float64Array(end + 1);
  for (let i = 1; i <= end; i++) G[i] = G[i - 1] + (Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]) || 0);
  const whole = Math.max(1e-6, G[end]);
  let top = 0;
  for (let i = 1; i < curve.y.length; i++) if (curve.y[i] < curve.y[top]) top = i;
  const mine = curve.len[top] / total;
  const theirs = G[Math.min(end, apex)] / whole;
  const inside = (v: number) => v > 0.05 && v < 0.97;
  const a = inside(mine) && inside(theirs) && apex < end - 2 ? Math.min(2.5, Math.max(0.4, (mine * (1 - theirs)) / (theirs * (1 - mine)))) : 1;
  const N = Math.max(8, Math.min(240 * 40, Math.round(man.time / step) + 1));
  const ox = new Float32Array(N);
  const oy = new Float32Array(N);
  const orows = new Float32Array(N);
  const knots: number[] = [];
  let seg = 0;
  let apexIndex = 0;
  for (let i = 0; i < N; i++) {
    const u = (i / (N - 1)) * end;
    const k = Math.min(end - 1, Math.floor(u));
    const f = (G[k] + (G[k + 1] - G[k]) * (u - k)) / whole;
    const fc = ((a * f) / (a * f + (1 - f))) * total;
    while (seg < curve.len.length - 2 && curve.len[seg + 1] < fc) seg++;
    const w = Math.min(1, Math.max(0, (fc - curve.len[seg]) / Math.max(1e-9, curve.len[seg + 1] - curve.len[seg])));
    ox[i] = curve.x[seg] + (curve.x[seg + 1] - curve.x[seg]) * w;
    oy[i] = curve.y[seg] + (curve.y[seg + 1] - curve.y[seg]) * w;
    orows[i] = rows[Math.round(u)];
    if (oy[i] < oy[apexIndex]) apexIndex = i;
    while (knots.length < curve.mark.length && curve.len[curve.mark[knots.length]] <= fc + 1e-6) knots.push(i);
  }
  while (knots.length < curve.mark.length) knots.push(N - 1);
  return { xs: ox, ys: oy, rows: orows, knots, apexIndex };
}

/**
 * Points from which to start drawing by hand: the ball, its first metres, the way up, the top and
 * the landing (or the last thing the clip shows), plus whatever it takes for the curve through
 * them to lie on the computed line.
 */
export function seedManual(path: TracePath, width: number, height: number): Manual {
  const last = path.knots[path.knots.length - 1];
  const X = (i: number) => path.xs[i] * width;
  const Y = (i: number) => path.ys[i] * height;
  let run = 0;
  const upTo: number[] = [0];
  for (let i = 1; i <= last; i++) upTo.push((run += Math.hypot(X(i) - X(i - 1), Y(i) - Y(i - 1)) || 0));
  const firstKnot = Math.min(path.knots[0], last);
  let early = 1;
  while (early < firstKnot - 1 && upTo[early] < 0.35 * upTo[firstKnot]) early++;
  const picks = new Set([0, early, ...path.knots.filter((k) => k <= last), last]);
  for (let round = 0; round < 2; round++) {
    const idx = [...picks].filter((i) => Number.isFinite(X(i))).sort((p, q) => p - q);
    const curve = spline(idx.map((i) => ({ x: X(i), y: Y(i) })));
    let worst = 0;
    let where = -1;
    for (let i = 2; i < last; i += 3) {
      if (!Number.isFinite(X(i))) continue;
      let d = Infinity;
      for (let k = 0; k < curve.x.length; k++) d = Math.min(d, (curve.x[k] - X(i)) ** 2 + (curve.y[k] - Y(i)) ** 2);
      if (d > worst) {
        worst = d;
        where = i;
      }
    }
    if (where < 0 || Math.sqrt(worst) < 0.004 * Math.max(width, height)) break;
    // Points too close together are fiddly under a finger: leave it at that.
    const gap = 0.045 * Math.max(width, height);
    if (idx.some((i) => Math.hypot(X(i) - X(where), Y(i) - Y(where)) < gap)) break;
    picks.add(where);
  }
  const idx = [...picks].filter((i) => Number.isFinite(X(i))).sort((p, q) => p - q);
  return { pts: idx.map((i) => ({ x: X(i), y: Y(i) })), time: last * path.step, shift: 0 };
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
  const man = adjust.manual;
  if (man && man.pts.length >= 2) {
    const drawn = byHand(man, xs, ys, rows, last, apexIndex, step);
    for (let i = 0; i < drawn.xs.length; i++) {
      drawn.xs[i] /= width;
      drawn.ys[i] /= height;
    }
    const t0 = track.t0 + man.shift;
    return {
      t0,
      tEnd: t0 + (drawn.xs.length - 1) * step,
      step,
      xs: drawn.xs,
      ys: drawn.ys,
      rows: drawn.rows,
      apexIndex: drawn.apexIndex,
      knots: drawn.knots,
      launch,
      stats: { ...stats, flightTime: (drawn.xs.length - 1) * step },
      seenUntil: track.lastSeen,
    };
  }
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
