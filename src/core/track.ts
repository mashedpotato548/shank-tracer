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
  /** How much the detection looks like the ball (0..1): bright enough for a white ball seen from this close. */
  quality: number;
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
  /** Club family chosen by the player; guessed from the launch when absent. */
  club?: Club;
  /** Diagnostics sink used by the test harness. */
  debug?: (line: string) => void;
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

/** Kind of club, when the player tells us: it decides how much backspin to expect. */
export type Club = 'auto' | 'driver' | 'iron';

/** Fastest ball an iron sends off at a given launch angle (tour level): beyond it, the club is a wood. */
function ironLine(launchDeg: number): number {
  return Math.min(70, Math.max(30, 63.5 - 1.33 * (launchDeg - 10.4)));
}

/**
 * How likely a launch is to come off a driver or fairway wood (0..1): the ball leaves faster than
 * an iron could send it at that angle, and not steeply.
 */
export function driverWeight(launchDeg: number, speed: number): number {
  const k = Math.min(1, Math.max(0, (speed / ironLine(launchDeg) - 0.95) / 0.2));
  const q = Math.min(1, Math.max(0, (launchDeg - 18) / 6));
  return k * k * (3 - 2 * k) * (1 - q * q * (3 - 2 * q));
}

/**
 * Typical backspin (krpm) for a launch angle and ball speed. Irons follow their loft: the steeper
 * the launch, the more spin, scaled by how hard the ball was hit. Woods spin two to three times
 * less; `wood` (0..1) says how much the shot is believed to be one.
 */
export function spinPrior(launchDeg: number, speed: number, wood = 0): number {
  const iron = Math.min(10, Math.max(2.2, 1.5 + 0.33 * launchDeg)) * Math.min(1.05, Math.max(0.7, speed / ironLine(launchDeg)));
  const driver = Math.min(3.6, Math.max(2.2, 2.0 + 0.06 * launchDeg));
  return iron * (1 - wood) + driver * wood;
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
  /** Robust cost of the fit, priors included. */
  cost: number;
  /** Typical residual in pixels, insensitive to a few outliers. */
  spread: number;
  /** Number of detections the model explains, each weighted by how well and by how ball-like it is. */
  support: number;
  /** The same, restricted to the first 0.3 s of flight. */
  early: number;
}

function fitModel(model: Model, geo: Geometry, obs: Observation[], p0: Params, tLo: number, tHi: number, maxIter = 25, wood = 0, t0Hint?: number): FitOut {
  const n = obs.length;
  const times = obs.map((o) => o.t);
  const pred = new Float64Array(n * 2);
  const HUBER = 3;
  const pitch0 = (geo.pitch * 180) / Math.PI;
  const pitchSigma = (geo.pitchSigma * 180) / Math.PI;
  const residuals = (p: number[]): Float64Array => {
    model.predict(p, times, pred);
    const r = new Float64Array(n * 2 + 5);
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
    const sp = spinPrior(p[1], p[0], wood);
    r[n * 2] = (1.8 * (p[3] - sp)) / (1 + 0.2 * sp);
    r[n * 2 + 1] = (1.8 * p[4]) / 14;
    // Scene geometry may move within what the horizon and the ball size allow.
    r[n * 2 + 2] = (1.8 * (p[6] - pitch0)) / pitchSigma;
    r[n * 2 + 3] = (1.8 * p[7]) / geo.depthSigma;
    // The click of the strike, corrected for the time sound takes to reach the phone.
    r[n * 2 + 4] = t0Hint === undefined ? 0 : (1.8 * (p[5] - t0Hint)) / 0.02;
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
  let support = 0;
  let early = 0;
  const abs: number[] = [];
  for (let i = 0; i < n; i++) {
    const e2 = (pred[i * 2] - obs[i].x) ** 2 + (pred[i * 2 + 1] - obs[i].y) ** 2;
    s += e2;
    abs.push(Math.sqrt(e2));
    const wgt = obs[i].quality / (1 + e2 / (4 * obs[i].sigma * obs[i].sigma));
    support += wgt;
    if (obs[i].t - res.x[5] < 0.3) early += wgt;
  }
  abs.sort((a, b) => a - b);
  const spread = n ? 1.4826 * abs[n >> 1] : 0;
  return { p: res.x as Params, rms: Math.sqrt(s / Math.max(1, n)), cost: res.cost, spread, support, early };
}

/**
 * Bounds on the impact instant: between the last frame showing the ball on its lie and the first
 * one without it. The sound of the strike, when there is one, is a preference inside that bracket
 * rather than a hard limit: sound and picture are commonly 10-30 ms apart in phone videos, and a
 * good early track pins the instant down by itself.
 */
export function impactWindow(inp: TrackInput): { lo: number; hi: number } {
  const tImp = inp.frames[inp.impactIndex].t;
  const tPrev = inp.impactIndex > 0 ? inp.frames[inp.impactIndex - 1].t : tImp - 1 / 60;
  const dt = Math.max(1e-4, tImp - tPrev);
  return { lo: tPrev - 0.25 * dt, hi: tImp + 0.25 * dt };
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

/**
 * A white ball is never darker than turf or trees: a dark mover is only credible against
 * something brighter than the ball itself (sky, clouds, water). This is what tells the ball from
 * the divot that leaves the ground with it.
 */
function plausible(c: Candidate, ball: AddressBall): boolean {
  // A ball seen in silhouette is dark wherever it flies: the rule only holds for a bright one.
  if (ball.sign === -1) return true;
  return c.sign > 0 || c.level + c.peak >= 0.8 * ball.level;
}

/** Early in the flight the ball is still large and should stand out about as much as it did on its lie. */
function brightness(c: Candidate, ball: AddressBall): number {
  if (c.sign < 0) return 1;
  const expected = 0.3 * Math.max(20, Math.abs(ball.level - ball.background));
  return Math.min(1, Math.max(0.15, c.peak / expected));
}

/** Stage 1: straight-line hypotheses over the first frames after impact. */
export function earlyHypotheses(inp: TrackInput, scale: number): Hypothesis[] {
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
        return dx * dx + dy * dy > (0.9 * d0) ** 2 && dy < 0.6 * d0 && c.area <= maxArea && plausible(c, ball);
      })
      .sort((a, b) => b.sum - a.sum)
      .slice(0, 50),
  );
  const bright: number[][] = sets.map((set) => set.map((c) => brightness(c, ball)));
  const times = idx.map((i) => frames[i].t);

  const win = impactWindow(inp);
  const t0s = [0.1, 0.3, 0.5, 0.7, 0.9].map((k) => win.lo + k * (win.hi - win.lo));
  const best: Hypothesis[] = [];
  const KEEP = 8;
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
          const w = (0.5 + 0.5 * (1 - d2 / tol2)) * bright[f][c];
          if (w > bestW) bestW = w;
        }
      }
      if (bestW > 0) {
        score += bestW;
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
  // Polish each hypothesis against all the early frames at once: a two-point solution is hostage
  // to the noise of its two points, most of all when the first one is a few milliseconds old.
  for (const h of best) {
    let ang = Math.atan2(h.uy, h.ux);
    const steps = [0.012, 0.06, 0.15, 0.004];
    for (let it = 0; it < 16; it++) {
      let improved = false;
      for (let d = 0; d < 4; d++)
        for (const sg of [1, -1]) {
          let a2 = ang;
          let V2 = h.V;
          let k2 = h.kappa;
          let t2 = h.t0;
          if (d === 0) a2 += sg * steps[0];
          else if (d === 1) V2 *= 1 + sg * steps[1];
          else if (d === 2) k2 = Math.min(90, Math.max(0, k2 + sg * steps[2] * (k2 + 1)));
          else t2 = Math.min(win.hi, Math.max(win.lo, t2 + sg * steps[3]));
          const ux = Math.cos(a2);
          const uy = Math.sin(a2);
          const vcx = (V2 * ux + (ball.x - cam.cx) * k2) / fz;
          const vcy = (V2 * uy + (ball.y - cam.cy) * k2) / fz;
          const speed = Math.hypot(vcx, vcy, z0 * k2);
          if (speed < 4 || speed > 105) continue;
          const sc = scoreHyp(ux, uy, V2, k2, t2);
          if (sc > h.score + 1e-6) {
            h.score = sc;
            h.ux = ux;
            h.uy = uy;
            h.V = V2;
            h.kappa = k2;
            h.t0 = t2;
            ang = a2;
            improved = true;
          }
        }
      if (!improved) for (let d = 0; d < 4; d++) steps[d] *= 0.5;
    }
  }
  best.sort((p, q) => q.score - p.score);
  return best.filter(
    (h, i) => !best.slice(0, i).some((g) => Math.abs(g.ux * h.uy - g.uy * h.ux) < 0.02 && Math.abs(g.V - h.V) < 0.08 * h.V && Math.abs(g.kappa - h.kappa) < 0.15 * (h.kappa + 2)),
  );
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
  return [speed, l, az, spinPrior(l, speed, inp.club === 'driver' ? 1 : 0), 0, h.t0, (inp.geometry.pitch * 180) / Math.PI, 0];
}

/** Detections lying on an image-space hypothesis: what the physical fit starts from. */
function seedObservations(inp: TrackInput, h: Hypothesis, scale: number): Observation[] {
  const { frames, impactIndex, ball } = inp;
  const calibration = makeCalibration(inp.geometry, inp.geometry.pitch, 1);
  const fz = calibration.camera.f / depth(calibration.camera, calibration.ball);
  const tImp = frames[impactIndex].t;
  const d0 = ball.diameter;
  const maxArea = Math.max(80 * scale * scale, 7 * d0 * d0);
  const out: Observation[] = [];
  let misses = 0;
  for (let i = impactIndex; i < frames.length && frames[i].t <= tImp + 0.24; i++) {
    const T = frames[i].t - h.t0;
    if (T <= 0) continue;
    const s = (h.V * T) / (1 + h.kappa * T);
    const gpx = (0.5 * G * T * T * fz) / (1 + h.kappa * T);
    const px = ball.x + h.ux * s;
    const py = ball.y + h.uy * s + 0.6 * gpx;
    const tol = (2.5 + 0.025 * s) * Math.max(1, scale) + 0.7 * gpx;
    let bestC: Candidate | null = null;
    let bestD = tol * tol;
    for (const c of frames[i].cands) {
      const bx = c.x - ball.x;
      const by = c.y - ball.y;
      if (bx * bx + by * by <= (0.9 * d0) ** 2 || by >= 0.6 * d0 || c.area > maxArea || !plausible(c, ball)) continue;
      const d2 = (c.x - px) ** 2 + (c.y - py) ** 2;
      if (d2 < bestD) {
        bestD = d2;
        bestC = c;
      }
    }
    if (bestC) {
      out.push({ t: frames[i].t, x: bestC.x, y: bestC.y, sigma: sigmaOf(bestC), quality: brightness(bestC, ball) });
      misses = 0;
    } else if (out.length && ++misses >= 4) break;
  }
  return out;
}

/**
 * Physical starting points for a hypothesis. How fast the ball recedes is the one thing a short
 * image track pins down poorly (a slow lob and a fast low shot both climb the picture), so the
 * fit is started from several receding speeds and the best outcome kept.
 */
function physicalSeeds(inp: TrackInput, h: Hypothesis, seedObs: Observation[], wood: number): FitOut[] {
  const calibration = makeCalibration(inp.geometry, inp.geometry.pitch, 1);
  const z0 = depth(calibration.camera, calibration.ball);
  const model = new Model(inp.geometry);
  const { lo, hi } = impactWindow(inp);
  const speeds = [h.kappa * z0];
  for (const v of [6, 14, 24, 36, 50, 66]) if (speeds.every((u) => Math.abs(u - v) > 0.15 * Math.max(u, v))) speeds.push(v);
  const fits: FitOut[] = [];
  for (const vz of speeds) {
    const p0 = hypothesisToParams({ ...h, kappa: vz / z0 }, inp);
    if (p0[0] >= 97) continue;
    const f = fitModel(model, inp.geometry, seedObs, p0, lo, hi, 30, wood, inp.t0Hint);
    if (!Number.isFinite(f.cost)) continue;
    if (fits.some((g) => Math.abs(g.p[0] - f.p[0]) < 0.1 * g.p[0] && Math.abs(g.p[1] - f.p[1]) < 3 && Math.abs(g.p[2] - f.p[2]) < 3)) {
      const k = fits.findIndex((g) => Math.abs(g.p[0] - f.p[0]) < 0.1 * g.p[0] && Math.abs(g.p[1] - f.p[1]) < 3 && Math.abs(g.p[2] - f.p[2]) < 3);
      if (f.cost < fits[k].cost) fits[k] = f;
      continue;
    }
    fits.push(f);
  }
  return fits.sort((a, b) => a.cost - b.cost).slice(0, 2);
}

interface Candidate2 {
  p: Params;
  obs: Observation[];
  rms: number;
  support: number;
  early: number;
  lastSeen: number;
}

/** Stage 2: model-guided association through the whole flight. */
function extend(inp: TrackInput, seed: Params, scale: number, seedEnd: number, seedRms: number, wood: number): Candidate2 | null {
  const { frames, impactIndex, ball, width, height, geometry } = inp;
  const model = new Model(geometry);
  const tImp = frames[impactIndex].t;
  const tPrev = impactIndex > 0 ? frames[impactIndex - 1].t : tImp - 1 / 60;
  const dt = Math.max(1e-4, tImp - tPrev);
  const { lo: tLo, hi: tHi } = impactWindow(inp);
  const d0 = ball.diameter;

  let p = seed;
  let rms = Math.min(3, Math.max(1, seedRms));
  let obs: Observation[] = [];
  const pred = new Float64Array(4);
  const refitEvery = Math.max(2, Math.round(0.06 / dt));
  let flight = model.flightTime(p);
  let last: FitOut | null = null;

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
          if (d2 < bestD && plausible(c, ball)) {
            bestD = d2;
            bestC = c;
          }
        }
        // Chance of a stray blob (foliage, shake) falling inside the gate, from how busy the
        // surroundings are. Past the golfer, only take detections that are unlikely to be strays.
        const stray = ((near - (bestC ? 1 : 0)) * gate * gate) / clutterR2;
        if (bestC && (T < 0.25 || stray < 0.12)) {
          obs.push({ t: fr.t, x: bestC.x, y: bestC.y, sigma: sigmaOf(bestC), quality: T < 0.3 ? brightness(bestC, ball) : 1 });
          lastSeen = fr.t;
          fresh++;
        }
      }
      sinceFit++;
      // The seed already accounts for the first detections: refit only once there is news.
      if (pass === 0 && sinceFit >= refitEvery && fresh > 0 && obs.length >= 4 && fr.t > seedEnd) {
        const f = fitModel(model, geometry, obs, p, tLo, tHi, 8, wood, inp.t0Hint);
        p = f.p;
        rms = f.spread;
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
    let f = fitModel(model, geometry, obs, p, tLo, tHi, 40, wood, inp.t0Hint);
    const times = obs.map((o) => o.t);
    const pr = new Float64Array(obs.length * 2);
    model.predict(f.p, times, pr);
    const lim = Math.max(4 * scale, 3 * f.spread);
    const kept = obs.filter((o, i) => Math.hypot(pr[i * 2] - o.x, pr[i * 2 + 1] - o.y) <= lim + 1.5 * o.sigma);
    if (kept.length >= 3 && kept.length < obs.length) {
      obs = kept;
      f = fitModel(model, geometry, obs, f.p, tLo, tHi, 40, wood, inp.t0Hint);
    }
    p = f.p;
    rms = f.spread;
    flight = model.flightTime(p);
    last = f;
  }
  if (!last) return null;
  return { p, obs, rms: last.rms, support: last.support, early: last.early, lastSeen: obs.length ? obs[obs.length - 1].t : tImp };
}

export function trackFlight(inp: TrackInput): TrackResult | null {
  const scale = Math.max(inp.width, inp.height) / 1920;
  const hyps = earlyHypotheses(inp, scale);
  // With the club unknown, track as if it were an iron, then judge from the launch that comes out.
  const wood0 = inp.club === 'driver' ? 1 : 0;
  let best: Candidate2 | null = null;
  let bestScore = -Infinity;
  for (const h of hyps) {
    const seedObs = seedObservations(inp, h, scale);
    if (seedObs.length < 3) continue;
    const seedEnd = seedObs[seedObs.length - 1].t;
    for (const start of physicalSeeds(inp, h, seedObs, wood0)) {
      const c = extend(inp, start.p, scale, seedEnd, start.spread, wood0);
      inp.debug?.(
        `hyp V=${h.V.toFixed(0)} k=${h.kappa.toFixed(2)} u=${h.ux.toFixed(2)},${h.uy.toFixed(2)} s=${h.score.toFixed(1)} seeds=${seedObs.length} start=${start.p.map((v) => v.toFixed(2)).join(',')} cost=${start.cost.toFixed(1)} -> ` +
          (c ? `n=${c.obs.length} sup=${c.support.toFixed(1)}/${c.early.toFixed(1)} rms=${c.rms.toFixed(2)} last=${(c.lastSeen - c.p[5]).toFixed(2)} p=${c.p.map((v) => v.toFixed(2)).join(',')}` : 'null'),
      );
      if (!c) continue;
      // The ball must be there right after impact; and of everything that leaves the lie at the
      // strike (turf, tee, sand), nothing travels faster than the ball.
      if (c.early < 2.2) continue;
      const score = c.support * Math.pow(Math.min(80, Math.max(8, c.p[0])), 0.3);
      if (score > bestScore) {
        bestScore = score;
        best = c;
      }
    }
  }
  if (!best || best.obs.length < 4) return null;
  if (!inp.club || inp.club === 'auto') {
    const wood = driverWeight(best.p[1], best.p[0]);
    inp.debug?.(`wood=${wood.toFixed(2)} from launch ${best.p[1].toFixed(1)} speed ${best.p[0].toFixed(1)}`);
    if (wood > 0.05) {
      // Decided once, from the iron-like fit: letting the fit move the belief would let speed and spin chase each other.
      const again = extend(inp, best.p, scale, best.obs[Math.min(best.obs.length - 1, 4)].t, best.rms, wood);
      if (again && again.obs.length >= 4 && again.support >= 0.8 * best.support) best = again;
    }
  }
  return {
    launch: toLaunch(best.p),
    t0: best.p[5],
    observations: best.obs,
    rms: best.rms,
    lastSeen: best.lastSeen,
    calibration: calibrationOf(inp.geometry, best.p),
  };
}
