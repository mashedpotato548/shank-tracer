/**
 * Ball-flight tracking.
 *
 * 1. Early flight (first ~0.2 s): a ball flying in a straight line projects onto a straight image
 *    line through its lie, with distance s(T) = V·T / (1 + κ·T) (κ = closing rate / depth). Pairs of
 *    candidates generate hypotheses that are scored against all early frames (RANSAC).
 * 2. Each good hypothesis seeds a full physical model (speed, launch, direction, spin, spin axis,
 *    impact instant) which is then used as the tracker itself: predict, gate, associate, refit.
 * 3. What the camera cannot see any more is extrapolated by the fitted model.
 */
import { depth, makeCalibration, project, type Calibration, type Geometry, type Point } from './camera';
import type { AddressBall, Candidate, FrameCandidates } from './detect';
import { levenbergMarquardt } from './lm';
import { positionAt, simulate, type Launch, type Vec3 } from './physics';

export interface Observation {
  t: number;
  x: number;
  y: number;
  /** Measurement uncertainty in pixels (motion-blurred streaks are less precise). */
  sigma: number;
}

export interface TrackInput {
  frames: FrameCandidates[];
  /** Index of the first frame in which the ball has left its lie. */
  impactIndex: number;
  ball: AddressBall;
  width: number;
  height: number;
  geometry: Geometry;
  /** Impact instant measured from the sound track, when available. */
  t0Hint?: number;
}

export interface TrackResult {
  launch: Launch;
  /** Impact instant, in video time (s). */
  t0: number;
  observations: Observation[];
  /** RMS distance between the model and the observations (px). */
  rms: number;
  /** Video time of the last frame in which the ball was seen. */
  lastSeen: number;
  calibration: Calibration;
}

const G = 9.81;

/** speed, launch°, azimuth°, spin (krpm), axis tilt°, impact time, camera pitch°, log depth scale */
type Params = [number, number, number, number, number, number, number, number];

function calibrationOf(g: Geometry, p: number[]): Calibration {
  return makeCalibration(g, (p[6] * Math.PI) / 180, Math.exp(p[7]));
}

function toLaunch(p: number[]): Launch {
  return { speed: p[0], launchDeg: p[1], azimuthDeg: p[2], spinRpm: p[3] * 1000, axisTiltDeg: p[4] };
}

/** Typical spin (krpm) for a given launch: low for fast, flat drives, high for lofted shots. */
export function spinPrior(launchDeg: number, speed: number): number {
  const base = Math.min(9.5, Math.max(2.2, 1.5 + 0.33 * launchDeg));
  const fast = Math.min(1, Math.max(0.55, 1 - (speed - 58) / 45));
  return base * fast;
}

class Model {
  private tmp: Vec3 = { x: 0, y: 0, z: 0 };
  private pt: Point = { x: 0, y: 0 };
  constructor(private geo: Geometry) {}

  /** Image positions of the ball at the given video times. */
  predict(p: number[], times: ArrayLike<number>, out: Float64Array): void {
    const cal = calibrationOf(this.geo, p);
    let tMax = 0;
    for (let i = 0; i < times.length; i++) tMax = Math.max(tMax, times[i] - p[5]);
    const traj = simulate(toLaunch(p), cal.ball, cal.ball.y, Math.max(0.05, tMax + 0.02));
    for (let i = 0; i < times.length; i++) {
      positionAt(traj, Math.max(0, times[i] - p[5]), this.tmp);
      project(cal.camera, this.tmp, this.pt);
      out[i * 2] = this.pt.x;
      out[i * 2 + 1] = this.pt.y;
    }
  }

  flightTime(p: number[]): number {
    const cal = calibrationOf(this.geo, p);
    return simulate(toLaunch(p), cal.ball, cal.ball.y).flightTime;
  }
}

interface FitOut {
  p: Params;
  rms: number;
}

function fitModel(model: Model, geo: Geometry, obs: Observation[], p0: Params, tLo: number, tHi: number, maxIter = 25): FitOut {
  const n = obs.length;
  const times = obs.map((o) => o.t);
  const pred = new Float64Array(n * 2);
  const HUBER = 3;
  const pitch0 = (geo.pitch * 180) / Math.PI;
  const pitchSigma = (geo.pitchSigma * 180) / Math.PI;
  const residuals = (p: number[]): Float64Array => {
    model.predict(p, times, pred);
    const r = new Float64Array(n * 2 + 4);
    for (let i = 0; i < n; i++) {
      let ex = (pred[i * 2] - obs[i].x) / obs[i].sigma;
      let ey = (pred[i * 2 + 1] - obs[i].y) / obs[i].sigma;
      if (!Number.isFinite(ex) || !Number.isFinite(ey)) {
        ex = 50;
        ey = 50;
      }
      const d = Math.hypot(ex, ey);
      if (d > HUBER) {
        const k = Math.sqrt(2 * HUBER * d - HUBER * HUBER) / d;
        ex *= k;
        ey *= k;
      }
      r[i * 2] = ex;
      r[i * 2 + 1] = ey;
    }
    // Weak priors keep spin and curvature sensible when the track is too short to observe them.
    r[n * 2] = (1.8 * (p[3] - spinPrior(p[1], p[0]))) / 2.5;
    r[n * 2 + 1] = (1.8 * p[4]) / 14;
    // Scene geometry may move within what the horizon and the ball size allow.
    r[n * 2 + 2] = (1.8 * (p[6] - pitch0)) / pitchSigma;
    r[n * 2 + 3] = (1.8 * p[7]) / 0.22;
    return r;
  };
  const res = levenbergMarquardt(residuals, p0, {
    steps: [0.05, 0.02, 0.02, 0.05, 0.2, 0.0003, 0.05, 0.004],
    lower: [4, -4, -110, 0.4, -45, tLo, pitch0 - 3 * pitchSigma, -0.6],
    upper: [98, 68, 110, 13, 45, tHi, pitch0 + 3 * pitchSigma, 0.6],
    maxIter,
  });
  model.predict(res.x, times, pred);
  let s = 0;
  for (let i = 0; i < n; i++) s += (pred[i * 2] - obs[i].x) ** 2 + (pred[i * 2 + 1] - obs[i].y) ** 2;
  return { p: res.x as Params, rms: Math.sqrt(s / Math.max(1, n)) };
}

/**
 * Bounds on the impact instant: between the last frame showing the ball on its lie and the first
 * one without it, narrowed to ±12 ms around the sound of the strike when there is one.
 */
function impactWindow(inp: TrackInput): { lo: number; hi: number } {
  const tImp = inp.frames[inp.impactIndex].t;
  const tPrev = inp.impactIndex > 0 ? inp.frames[inp.impactIndex - 1].t : tImp - 1 / 60;
  const dt = Math.max(1e-4, tImp - tPrev);
  let lo = tPrev - 0.25 * dt;
  let hi = tImp + 0.25 * dt;
  if (inp.t0Hint !== undefined) {
    const a = Math.max(lo, inp.t0Hint - 0.012);
    const b = Math.min(hi, inp.t0Hint + 0.012);
    // Sound and picture disagree only when the file's audio/video sync is off: then trust the picture.
    if (b > a) {
      lo = a;
      hi = b;
    }
  }
  return { lo, hi };
}

interface Hypothesis {
  score: number;
  ux: number;
  uy: number;
  V: number;
  kappa: number;
  t0: number;
}

function sigmaOf(c: Candidate): number {
  return 1 + 0.12 * Math.max(c.bw, c.bh);
}

/** Stage 1: straight-line hypotheses over the first frames after impact. */
function earlyHypotheses(inp: TrackInput, scale: number): Hypothesis[] {
  const { frames, impactIndex, ball } = inp;
  const calibration = makeCalibration(inp.geometry, inp.geometry.pitch, 1);
  const cam = calibration.camera;
  const z0 = depth(cam, calibration.ball);
  const tImp = frames[impactIndex].t;
  const tPrev = impactIndex > 0 ? frames[impactIndex - 1].t : tImp - 1 / 60;
  const dt = Math.max(1e-4, tImp - tPrev);
  const d0 = ball.diameter;

  // Early frames, thinned to at most 16.
  let idx: number[] = [];
  for (let i = impactIndex; i < frames.length && frames[i].t <= tImp + 0.24; i++) idx.push(i);
  if (idx.length < 3) for (let i = impactIndex + idx.length; i < Math.min(frames.length, impactIndex + 4); i++) idx.push(i);
  if (idx.length > 16) {
    const step = idx.length / 16;
    idx = Array.from({ length: 16 }, (_, k) => idx[Math.floor(k * step)]);
  }
  const maxArea = Math.max(80 * scale * scale, 7 * d0 * d0);
  const sets: Candidate[][] = idx.map((i) =>
    frames[i].cands
      .filter((c) => {
        const dx = c.x - ball.x;
        const dy = c.y - ball.y;
        return dx * dx + dy * dy > (0.9 * d0) ** 2 && dy < 0.6 * d0 && c.area <= maxArea;
      })
      .sort((a, b) => b.sum - a.sum)
      .slice(0, 50),
  );
  const times = idx.map((i) => frames[i].t);

  const win = impactWindow(inp);
  const t0s = [0.1, 0.3, 0.5, 0.7, 0.9].map((k) => win.lo + k * (win.hi - win.lo));
  const best: Hypothesis[] = [];
  const KEEP = 6;
  const sinTol = Math.sin((4 * Math.PI) / 180);
  const fz = cam.f / z0;

  const scoreHyp = (ux: number, uy: number, V: number, kappa: number, t0: number): number => {
    let score = 0;
    let hits = 0;
    for (let f = 0; f < sets.length; f++) {
      const T = times[f] - t0;
      if (T <= 0) continue;
      const s = (V * T) / (1 + kappa * T);
      // Expected sag from gravity (partly cancelled by lift), in pixels at the ball's current depth.
      const gpx = (0.5 * G * T * T * fz) / (1 + kappa * T);
      const px = ball.x + ux * s;
      const py = ball.y + uy * s + 0.6 * gpx;
      const tol = (2.5 + 0.025 * s) * Math.max(1, scale) + 0.7 * gpx;
      const tol2 = tol * tol;
      let bestW = 0;
      const set = sets[f];
      for (let c = 0; c < set.length; c++) {
        const dx = set[c].x - px;
        const dy = set[c].y - py;
        const d2 = dx * dx + dy * dy;
        if (d2 < tol2) {
          const w = 1 - d2 / tol2;
          if (w > bestW) bestW = w;
        }
      }
      if (bestW > 0) {
        score += 0.5 + 0.5 * bestW;
        hits++;
      }
    }
    return hits >= 3 ? score : 0;
  };

  for (let fi = 0; fi < sets.length - 1; fi++) {
    for (let fj = fi + 1; fj < sets.length; fj++) {
      const A = sets[fi];
      const B = sets[fj];
      for (let a = 0; a < A.length; a++) {
        const v1x = A[a].x - ball.x;
        const v1y = A[a].y - ball.y;
        const s1 = Math.hypot(v1x, v1y);
        if (s1 < 1.2 * d0) continue;
        for (let b = 0; b < B.length; b++) {
          const v2x = B[b].x - ball.x;
          const v2y = B[b].y - ball.y;
          const s2 = Math.hypot(v2x, v2y);
          if (s2 < s1 * 1.02 + 1) continue;
          const cross = Math.abs(v1x * v2y - v1y * v2x) / (s1 * s2);
          if (cross > sinTol + 2 / s1) continue;
          if (v1x * v2x + v1y * v2y <= 0) continue;
          let ux = v1x / s1 + v2x / s2;
          let uy = v1y / s1 + v2y / s2;
          const un = Math.hypot(ux, uy);
          ux /= un;
          uy /= un;
          for (const t0 of t0s) {
            const T1 = times[fi] - t0;
            const T2 = times[fj] - t0;
            if (T1 <= 0.02 * dt) continue;
            let kappa = (s1 * T2 - s2 * T1) / (T1 * T2 * (s2 - s1));
            if (kappa < -1.5 || kappa > 90) continue;
            if (kappa < 0) kappa = 0;
            const V = (s1 * (1 + kappa * T1)) / T1;
            // Physical plausibility of the implied ball speed.
            const vcx = (V * ux + (ball.x - cam.cx) * kappa) / fz;
            const vcy = (V * uy + (ball.y - cam.cy) * kappa) / fz;
            const speed = Math.hypot(vcx, vcy, z0 * kappa);
            if (speed < 4 || speed > 105) continue;
            const sc = scoreHyp(ux, uy, V, kappa, t0);
            if (sc <= 0) continue;
            if (best.length < KEEP || sc > best[best.length - 1].score) {
              // Keep hypotheses that describe genuinely different paths.
              const dup = best.findIndex(
                (h) => Math.abs(h.ux * uy - h.uy * ux) < 0.03 && Math.abs(h.V - V) < 0.12 * V && Math.abs(h.kappa - kappa) < 0.25 * (kappa + 2),
              );
              if (dup >= 0) {
                if (best[dup].score < sc) best[dup] = { score: sc, ux, uy, V, kappa, t0 };
              } else {
                best.push({ score: sc, ux, uy, V, kappa, t0 });
              }
              best.sort((p, q) => q.score - p.score);
              if (best.length > KEEP) best.length = KEEP;
            }
          }
        }
      }
    }
  }
  return best;
}

/** Converts an image-space hypothesis into physical launch parameters. */
function hypothesisToParams(h: Hypothesis, inp: TrackInput): Params {
  const calibration = makeCalibration(inp.geometry, inp.geometry.pitch, 1);
  const cam = calibration.camera;
  const z0 = depth(cam, calibration.ball);
  const fz = cam.f / z0;
  const vcx = (h.V * h.ux + (inp.ball.x - cam.cx) * h.kappa) / fz;
  const vcy = (h.V * h.uy + (inp.ball.y - cam.cy) * h.kappa) / fz;
  const vcz = z0 * h.kappa;
  const s = Math.sin(cam.pitch);
  const c = Math.cos(cam.pitch);
  // camera axes in world: right (1,0,0), down (0,-c,-s), forward (0,-s,c)
  const wx = vcx;
  const wy = -vcy * c - vcz * s;
  const wz = -vcy * s + vcz * c;
  const speed = Math.min(95, Math.max(5, Math.hypot(wx, wy, wz)));
  const launch = (Math.asin(Math.max(-1, Math.min(1, wy / Math.hypot(wx, wy, wz)))) * 180) / Math.PI;
  const az = (Math.atan2(wx, wz) * 180) / Math.PI;
  const l = Math.min(60, Math.max(0, launch));
  return [speed, l, az, spinPrior(l, speed), 0, h.t0, (inp.geometry.pitch * 180) / Math.PI, 0];
}

interface Candidate2 {
  p: Params;
  obs: Observation[];
  rms: number;
  lastSeen: number;
}

/** Stage 2: model-guided association through the whole flight. */
function extend(inp: TrackInput, seed: Params, scale: number): Candidate2 | null {
  const { frames, impactIndex, ball, width, height, geometry } = inp;
  const model = new Model(geometry);
  const tImp = frames[impactIndex].t;
  const tPrev = impactIndex > 0 ? frames[impactIndex - 1].t : tImp - 1 / 60;
  const dt = Math.max(1e-4, tImp - tPrev);
  const { lo: tLo, hi: tHi } = impactWindow(inp);
  const d0 = ball.diameter;

  let p = seed;
  let rms = 3;
  let obs: Observation[] = [];
  const pred = new Float64Array(4);
  const refitEvery = Math.max(2, Math.round(0.06 / dt));
  let flight = model.flightTime(p);

  for (let pass = 0; pass < 2; pass++) {
    obs = [];
    let lastSeen = tImp;
    let sinceFit = 0;
    let fresh = 0;
    for (let i = impactIndex; i < frames.length; i++) {
      const fr = frames[i];
      const T = fr.t - p[5];
      if (T <= 0) continue;
      if (T > flight + 0.1) break;
      if (fr.t - lastSeen > 1.6 && obs.length > 0) break;
      model.predict(p, [fr.t, fr.t + dt], pred);
      const px = pred[0];
      const py = pred[1];
      if (Number.isFinite(px) && px > -8 && py > -8 && px < width + 8 && py < height + 8) {
        const speedPx = Math.hypot(pred[2] - px, pred[3] - py);
        const gap = Math.min(1, (fr.t - lastSeen) / 0.5);
        const gate = (Math.min(8, Math.max(3, 2 + 2.5 * rms)) + 3 * gap) * Math.max(1, scale) + 0.1 * speedPx + (T < 0.1 ? 0.3 * d0 : 0);
        let bestC: Candidate | null = null;
        let bestD = gate * gate;
        let near = 0;
        const R = 8 * gate;
        const clutterR2 = R * R;
        for (const c of fr.cands) {
          const dx = c.x - px;
          const dy = c.y - py;
          const d2 = dx * dx + dy * dy;
          if (d2 < clutterR2) near++;
          if (d2 < bestD) {
            bestD = d2;
            bestC = c;
          }
        }
        // Chance of a stray blob (foliage, shake) falling inside the gate, from how busy the
        // surroundings are. Past the golfer, only take detections that are unlikely to be strays.
        const stray = ((near - (bestC ? 1 : 0)) * gate * gate) / clutterR2;
        if (bestC && (T < 0.25 || stray < 0.12)) {
          obs.push({ t: fr.t, x: bestC.x, y: bestC.y, sigma: sigmaOf(bestC) });
          lastSeen = fr.t;
          fresh++;
        }
      }
      sinceFit++;
      if (pass === 0 && sinceFit >= refitEvery && fresh > 0 && obs.length >= 3) {
        const f = fitModel(model, geometry, obs, p, tLo, tHi, 8);
        p = f.p;
        rms = f.rms;
        flight = model.flightTime(p);
        sinceFit = 0;
        fresh = 0;
      }
    }
    // A real ball is seen in runs of frames; a lone detection far from any other is a stray.
    obs = obs.filter((o, i) => {
      const a = i > 0 ? o.t - obs[i - 1].t : Infinity;
      const b = i < obs.length - 1 ? obs[i + 1].t - o.t : Infinity;
      return Math.min(a, b) <= 4.5 * dt;
    });
    if (obs.length < 3) return null;
    // Full refit, then drop outliers and refit once more.
    let f = fitModel(model, geometry, obs, p, tLo, tHi, 40);
    const times = obs.map((o) => o.t);
    const pr = new Float64Array(obs.length * 2);
    model.predict(f.p, times, pr);
    const lim = Math.max(4 * scale, 3 * f.rms);
    const kept = obs.filter((o, i) => Math.hypot(pr[i * 2] - o.x, pr[i * 2 + 1] - o.y) <= lim + 1.5 * o.sigma);
    if (kept.length >= 3 && kept.length < obs.length) {
      obs = kept;
      f = fitModel(model, geometry, obs, f.p, tLo, tHi, 40);
    }
    p = f.p;
    rms = f.rms;
    flight = model.flightTime(p);
  }
  return { p, obs, rms, lastSeen: obs.length ? obs[obs.length - 1].t : tImp };
}

export function trackFlight(inp: TrackInput): TrackResult | null {
  const scale = Math.max(inp.width, inp.height) / 1920;
  const hyps = earlyHypotheses(inp, scale);
  let best: Candidate2 | null = null;
  let bestScore = -Infinity;
  for (const h of hyps) {
    const seed = hypothesisToParams(h, inp);
    const c = extend(inp, seed, scale);
    if (!c) continue;
    // Prefer long, tight tracks.
    const score = c.obs.length - 1.5 * c.rms;
    if (score > bestScore) {
      bestScore = score;
      best = c;
    }
  }
  if (!best || best.obs.length < 4) return null;
  return {
    launch: toLaunch(best.p),
    t0: best.p[5],
    observations: best.obs,
    rms: best.rms,
    lastSeen: best.lastSeen,
    calibration: calibrationOf(inp.geometry, best.p),
  };
}
