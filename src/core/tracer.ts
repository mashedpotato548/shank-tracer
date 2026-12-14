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

/** A place where the ball was pointed, with the instant of the video at which it was there (s). */
export interface TimedPoint extends Point {
  t: number;
}

export interface Manual {
  /**
   * Where the player pointed the ball, in analysis pixels of the scene, each with its instant:
   * the ball at rest at the instant of the strike first, then along the flight.
   */
  pts: TimedPoint[];
  /** Lines drawn before the points carried their instant: seconds from the strike to the last point, and correction of the strike. */
  time?: number;
  shift?: number;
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
 * A line drawn before its points carried an instant gets them now: spread from the strike to the
 * end in proportion to the way covered. Points in the order of time, no two at the same instant.
 */
export function timedManual(man: Manual, t0: number): Manual {
  let pts = man.pts.map((q) => ({ ...q }));
  if (pts.some((q) => !Number.isFinite(q.t))) {
    const start = t0 + (man.shift ?? 0);
    const along = [0];
    for (let i = 1; i < pts.length; i++) along.push(along[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y));
    const whole = Math.max(1e-6, along[along.length - 1]);
    pts = pts.map((q, i) => ({ ...q, t: start + (man.time ?? 3) * (along[i] / whole) }));
  }
  pts.sort((p, q) => p.t - q.t);
  for (let i = 1; i < pts.length; i++) if (pts[i].t < pts[i - 1].t + 0.004) pts[i].t = pts[i - 1].t + 0.004;
  return { pts };
}

/**
 * Way covered as a function of time, through the pointed instants: the pace changes smoothly from
 * one point to the next and the line never goes back on itself (monotone cubic).
 *
 * Seen from behind, a ball flying away covers the picture as t / (t + tau): half of its way in
 * the first tenth of a second, then slower and slower. The curve is drawn against that clock, so
 * that between two points a second apart the line still leaves as fast as the ball does.
 */
function pacer(times: number[], s: number[], tau: number): (at: number) => number {
  const warp = (at: number) => {
    const d = Math.max(0, at - times[0]);
    return d / (d + tau);
  };
  const t = times.map(warp);
  const n = t.length;
  const h: number[] = [];
  const d: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    h.push(Math.max(1e-7, t[i + 1] - t[i]));
    d.push((s[i + 1] - s[i]) / h[i]);
  }
  const m = new Array<number>(n).fill(d[0] ?? 0);
  if (n > 2) {
    for (let i = 1; i < n - 1; i++) {
      if (d[i - 1] * d[i] <= 0) m[i] = 0;
      else {
        const w1 = 2 * h[i] + h[i - 1];
        const w2 = h[i] + 2 * h[i - 1];
        m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]);
      }
    }
    const edge = (h0: number, h1: number, d0: number, d1: number): number => {
      const v = ((2 * h0 + h1) * d0 - h0 * d1) / (h0 + h1);
      if (v * d0 <= 0) return 0;
      return d0 * d1 <= 0 && Math.abs(v) > 3 * Math.abs(d0) ? 3 * d0 : v;
    };
    // Off the club the law of perspective is all there is to go by: the line leaves exactly as it says.
    m[0] = d[0];
    m[n - 1] = edge(h[n - 2], h[n - 3], d[n - 2], d[n - 3]);
  }
  let k = 0;
  return (instant: number): number => {
    const at = warp(instant);
    if (at <= t[0]) return s[0];
    if (at >= t[n - 1]) return s[n - 1];
    if (at < t[k]) k = 0;
    while (k < n - 2 && at > t[k + 1]) k++;
    const u = (at - t[k]) / h[k];
    const u2 = u * u;
    const u3 = u2 * u;
    return (2 * u3 - 3 * u2 + 1) * s[k] + (u3 - 2 * u2 + u) * h[k] * m[k] + (-2 * u3 + 3 * u2) * s[k + 1] + (u3 - u2) * h[k] * m[k + 1];
  };
}

/**
 * The line pointed by hand, sampled in time. Its shape is a smooth curve through the points; the
 * head is on each point at the instant it was pointed for, and in between its speed changes
 * evenly: the flight lasts from the first instant to the last.
 */
function byHand(man: Manual, rows: Float32Array, end: number, step: number, tau: number): { xs: Float32Array; ys: Float32Array; rows: Float32Array; knots: number[]; apexIndex: number; t0: number } {
  const pts = man.pts;
  const curve = spline(pts);
  const times = pts.map((q) => q.t);
  const pace = pacer(
    times,
    curve.mark.map((k) => curve.len[k]),
    tau,
  );
  const t0 = times[0];
  const N = Math.max(2, Math.min(240 * 60, Math.round((times[times.length - 1] - t0) / step) + 1));
  const ox = new Float32Array(N);
  const oy = new Float32Array(N);
  const orows = new Float32Array(N);
  let seg = 0;
  let apexIndex = 0;
  for (let i = 0; i < N; i++) {
    const fc = pace(t0 + i * step);
    while (seg < curve.len.length - 2 && curve.len[seg + 1] < fc) seg++;
    while (seg > 0 && curve.len[seg] > fc) seg--;
    const w = Math.min(1, Math.max(0, (fc - curve.len[seg]) / Math.max(1e-9, curve.len[seg + 1] - curve.len[seg])));
    ox[i] = curve.x[seg] + (curve.x[seg + 1] - curve.x[seg]) * w;
    oy[i] = curve.y[seg] + (curve.y[seg + 1] - curve.y[seg]) * w;
    orows[i] = rows[Math.round((i / (N - 1)) * end)];
    if (oy[i] < oy[apexIndex]) apexIndex = i;
  }
  const knots = times.map((t) => Math.min(N - 1, Math.max(0, Math.round((t - t0) / step))));
  return { xs: ox, ys: oy, rows: orows, knots, apexIndex, t0 };
}

/**
 * Points from which to start pointing by hand, taken from the computed line: the ball at the
 * strike, its first metres, then second after second, the top and the landing (or the last thing
 * the clip shows), plus whatever it takes for the curve through them to lie on the computed line.
 */
export function seedManual(path: TracePath, width: number, height: number): Manual {
  const last = path.knots[path.knots.length - 1];
  const X = (i: number) => path.xs[i] * width;
  const Y = (i: number) => path.ys[i] * height;
  const ok = (i: number) => Number.isFinite(X(i)) && Number.isFinite(Y(i));
  const at = (sec: number) => Math.round(sec / path.step);
  // Points too close together are fiddly under a finger.
  const gap = 0.045 * Math.max(width, height);
  const apart = (i: number, k: number) => Math.hypot(X(i) - X(k), Y(i) - Y(k));
  // The first metres, then second after second: each point is found again by its instant, so
  // they may sit close together where the ball, far away, hardly moves any more.
  const picks = [0, last];
  const far = (i: number) => picks.every((k) => Math.abs(i - k) * path.step >= 0.2);
  for (const sec of [0.25, 0.5]) if (at(sec) < last && ok(at(sec)) && far(at(sec))) picks.push(at(sec));
  for (let sec = 1; at(sec) < last; sec++) if (ok(at(sec)) && Math.abs(last - at(sec)) * path.step >= 0.4) picks.push(at(sec));
  for (let round = 0; round < 2; round++) {
    const idx = picks.filter(ok).sort((p, q) => p - q);
    if (idx.length < 2) break;
    const curve = spline(idx.map((i) => ({ x: X(i), y: Y(i) })));
    let worst = 0;
    let where = -1;
    for (let i = 2; i < last; i += 3) {
      if (!ok(i)) continue;
      let d = Infinity;
      for (let k = 0; k < curve.x.length; k++) d = Math.min(d, (curve.x[k] - X(i)) ** 2 + (curve.y[k] - Y(i)) ** 2);
      if (d > worst) {
        worst = d;
        where = i;
      }
    }
    if (where < 0 || Math.sqrt(worst) < 0.004 * Math.max(width, height)) break;
    if (idx.some((i) => apart(i, where) < gap)) break;
    picks.push(where);
  }
  const idx = picks.filter(ok).sort((p, q) => p - q);
  return { pts: idx.map((i) => ({ x: X(i), y: Y(i), t: path.t0 + i * path.step })) };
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
  const man = adjust.manual && adjust.manual.pts.length >= 2 ? timedManual(adjust.manual, track.t0) : null;
  if (man) {
    // The pace of the line: the time the ball takes to double its distance from the camera, read
    // off the computed flight (how much of its first second is covered in the first tenth), and
    // kept within what a golf shot filmed from behind can give.
    let tau = 0.1;
    const i1 = Math.round(0.1 / step);
    const i2 = Math.round(1 / step);
    if (n > i2) {
      let l1 = 0;
      let l2 = 0;
      for (let i = 1; i <= i2; i++) {
        l2 += Math.hypot(xs[i] - xs[i - 1], ys[i] - ys[i - 1]) || 0;
        if (i === i1) l1 = l2;
      }
      const r = l2 > 0 ? l1 / l2 : 0;
      if (r > 0.12 && r < 0.95) tau = (0.1 * (1 - r)) / (r - 0.1);
    }
    const drawn = byHand(man, rows, last, step, Math.min(0.25, Math.max(0.05, tau)));
    for (let i = 0; i < drawn.xs.length; i++) {
      drawn.xs[i] /= width;
      drawn.ys[i] /= height;
    }
    return {
      t0: drawn.t0,
      tEnd: drawn.t0 + (drawn.xs.length - 1) * step,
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
