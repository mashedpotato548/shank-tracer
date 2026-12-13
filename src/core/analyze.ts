/** End-to-end analysis of a clip: impact (sound or motion) → ball at address → flight → tracer path. */
import { findTransients } from './audio';
import { estimateHorizon, sceneGeometry } from './camera';
import {
  MotionDetector,
  ballAtPoint,
  ballSignal,
  findAddressBall,
  findImpactIndex,
  findSwingPeak,
  medianPlane,
  motionEnergy,
  whiteness,
  type AddressBall,
  type FrameCandidates,
  type Plane,
} from './detect';
import { IDENTITY, Stabilizer, simApply, type Sim } from './stabilize';
import { buildPath, type TracePath } from './tracer';
import { trackFlight, type Club, type TrackInput, type TrackResult } from './track';

export interface Frame {
  /** Presentation time in seconds. */
  t: number;
  w: number;
  h: number;
  /** RGBA pixels; only valid until the next frame is requested. */
  rgba: Uint8ClampedArray | Uint8Array;
}

export interface FrameSource {
  /** Display size of the video (rotation applied). */
  width: number;
  height: number;
  duration: number;
  /** Decodes frames in [start, end], scaled so that the long side is at most `maxLongSide`. */
  frames(start: number, end: number, maxLongSide: number): AsyncGenerator<Frame, void, unknown>;
  /** Mono audio of the clip, when it has a sound track. */
  audio?(): Promise<{ sampleRate: number; samples: Float32Array } | null>;
}

/** The part of a clip the player chose to keep, in the clip's own time (s). */
export interface ClipRange {
  start: number;
  end: number;
}

/**
 * The same clip, seen only between two instants. Times stay those of the whole clip, so nothing
 * downstream has to convert them; frames and sound outside the window simply do not exist.
 */
export function windowed(src: FrameSource, range: ClipRange): FrameSource {
  const { start, end } = range;
  const audio = src.audio?.bind(src);
  return {
    width: src.width,
    height: src.height,
    duration: Math.min(src.duration, end),
    async *frames(a: number, b: number, maxLongSide: number) {
      const from = Math.max(a, start);
      const to = Math.min(b, end);
      if (to <= from) return;
      yield* src.frames(from, to, maxLongSide);
    },
    audio: audio
      ? async () => {
          const sound = await audio();
          if (!sound) return null;
          const samples = sound.samples.slice();
          const n = samples.length;
          samples.fill(0, 0, Math.min(n, Math.max(0, Math.floor(start * sound.sampleRate))));
          samples.fill(0, Math.min(n, Math.max(0, Math.ceil(end * sound.sampleRate))));
          return { sampleRate: sound.sampleRate, samples };
        }
      : undefined,
  };
}

export type Stage = 'swing' | 'ball' | 'flight' | 'model';

export interface AnalyzeOptions {
  onProgress?: (stage: Stage, fraction: number) => void;
  /** Ball designated by the user: normalised image position and the video time of that frame. */
  manualBall?: { x: number; y: number; t: number };
  /** Long side of the analysis frames. */
  analysisSize?: number;
  /** Club family, when the player says which; guessed from the launch otherwise. */
  club?: Club;
  /** Focal length as a fraction of the long side, when known. */
  focalRatio?: number;
  signal?: AbortSignal;
  /** Diagnostics sink used by the test harness. */
  debug?: (what: string, data: unknown) => void;
}

export interface Analysis {
  path: TracePath;
  track: TrackResult;
  ball: AddressBall;
  /** Size of the frames the analysis ran on. */
  width: number;
  height: number;
  /** How sure the automatic ball detection was (0..1); 1 for a manual pick. */
  ballConfidence: number;
  /**
   * Camera shake: rigid motion of the scene in each frame (frame = R·scene + t, analysis pixels,
   * a = cos, b = sin), plus ground parallax (px, py) per row below `horizon`. The path is expressed
   * in scene coordinates.
   */
  shake: { t: Float32Array; m: Float64Array; px: Float32Array; py: Float32Array; horizon: number | null; moved: boolean };
  /** Whether the impact instant came from the sound track. */
  impactFromAudio: boolean;
  /** Image row of the horizon used for the scene geometry (null when it was inferred from the ball alone). */
  horizon: number | null;
  /** Everything needed to fit the flight again with a different horizon. */
  input: TrackInput;
  focal: number | undefined;
}

export class AnalysisError extends Error {
  constructor(
    public code: 'no-ball' | 'no-impact' | 'no-flight' | 'aborted',
    message: string,
  ) {
    super(message);
  }
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** Resamples a plane back into scene coordinates (nearest neighbour; borders repeat the edge). */
function aligned(p: Plane, sim: Sim, horizon: number | null): Plane {
  if (sim === IDENTITY) return { w: p.w, h: p.h, data: p.data.slice() };
  const out = new Uint8Array(p.w * p.h);
  const m = sim.m;
  for (let y = 0; y < p.h; y++) {
    const rows = horizon === null ? 0 : Math.max(0, y - horizon);
    let nx = m[1] * y + m[2];
    let ny = m[4] * y + m[5];
    let nw = m[7] * y + m[8];
    const ox = sim.px * rows;
    const oy = sim.py * rows;
    for (let x = 0; x < p.w; x++) {
      const sx = Math.min(p.w - 1, Math.max(0, Math.round(nx / nw + ox)));
      const sy = Math.min(p.h - 1, Math.max(0, Math.round(ny / nw + oy)));
      out[y * p.w + x] = p.data[sy * p.w + sx];
      nx += m[0];
      ny += m[3];
      nw += m[6];
    }
  }
  return { w: p.w, h: p.h, data: out };
}

interface Anchor {
  /** Approximate impact time. */
  t: number;
  /** Set when the time comes from the impact sound (precise to a few ms, before sound-travel correction). */
  sound?: number;
}

export async function analyze(src: FrameSource, opts: AnalyzeOptions = {}): Promise<Analysis> {
  const progress = opts.onProgress ?? (() => {});
  const size = opts.analysisSize ?? 1920;
  const check = () => {
    if (opts.signal?.aborted) throw new AnalysisError('aborted', 'Analyse interrompue');
  };

  if (opts.manualBall) return attempt(src, opts, { t: opts.manualBall.t }, size, progress, check, await soundAnchors(src));

  progress('swing', 0);
  const anchors: Anchor[] = (await soundAnchors(src)).map((t) => ({ t, sound: t }));
  if (!anchors.length) {
    // No usable sound: locate the swing from coarse motion.
    const times: number[] = [];
    const energy: number[] = [];
    let prev: Plane | null = null;
    let spare: Plane | undefined;
    let n = 0;
    for await (const f of src.frames(0, src.duration, 160)) {
      const cur = whiteness(f.rgba, f.w, f.h, spare);
      if (prev) {
        times.push(f.t);
        energy.push(motionEnergy(cur, prev));
        spare = prev;
      }
      prev = cur;
      if (++n % 30 === 0) {
        progress('swing', Math.min(1, f.t / Math.max(0.1, src.duration)));
        check();
        await tick();
      }
    }
    if (times.length < 5) throw new AnalysisError('no-impact', 'Vidéo trop courte');
    anchors.push({ t: findSwingPeak(times, energy) });
  }
  progress('swing', 1);
  let lastError: unknown = null;
  for (const a of anchors) {
    try {
      return await attempt(src, opts, a, size, progress, check, []);
    } catch (e) {
      if (e instanceof AnalysisError && e.code === 'aborted') throw e;
      lastError = e;
    }
  }
  throw lastError ?? new AnalysisError('no-impact', 'Impact introuvable');
}

async function soundAnchors(src: FrameSource): Promise<number[]> {
  try {
    const a = src.audio ? await src.audio() : null;
    if (!a || a.samples.length < a.sampleRate * 0.5) return [];
    return findTransients(a.samples, a.sampleRate).map((x) => x.t);
  } catch {
    return [];
  }
}

async function attempt(
  src: FrameSource,
  opts: AnalyzeOptions,
  anchor: Anchor,
  size: number,
  progress: (stage: Stage, fraction: number) => void,
  check: () => void,
  sounds: number[],
): Promise<Analysis> {
  let ball: AddressBall | null = null;
  let W = 0;
  let H = 0;
  let confidence = 1;
  let horizon: number | null = null;
  let horizonDone = false;
  let start: number;
  let dt = 1 / 30;

  if (opts.manualBall) {
    // The user pointed at the ball: read it from that frame; the impact comes later in the clip.
    progress('ball', 0);
    start = Math.max(0, opts.manualBall.t - 0.02);
    let firstT = -1;
    for await (const f of src.frames(start, start + 0.5, size)) {
      if (firstT < 0) {
        firstT = f.t;
        W = f.w;
        H = f.h;
        horizon = estimateHorizon(f.rgba, f.w, f.h);
        horizonDone = true;
        const plane = whiteness(f.rgba, f.w, f.h);
        ball = ballAtPoint(plane, opts.manualBall.x * f.w, opts.manualBall.y * f.h, Math.max(W, H) / 1920);
        start = f.t;
      } else {
        dt = Math.max(1e-3, f.t - firstT);
        break;
      }
    }
    if (!ball) throw new AnalysisError('no-ball', 'Image introuvable');
  } else {
    // Ball at address: the white disc present before the swing and gone after it.
    progress('ball', 0);
    const T = anchor.t;
    const before: Plane[] = [];
    const after: Plane[] = [];
    const want = (t: number, lo: number, hi: number, arr: Plane[]) => t >= lo && t <= hi && arr.length <= Math.min(4, Math.floor(((t - lo) / (hi - lo)) * 5));
    const lo = Math.max(0, T - 0.95);
    const hi = Math.min(src.duration, T + 0.95);
    let stab: Stabilizer | null = null;
    const offs: { t: number; sim: Sim }[] = [];
    let spare: Plane | undefined;
    let pre: Plane | null = null;
    let post: Plane | null = null;
    for await (const f of src.frames(lo, hi, size)) {
      W = f.w;
      H = f.h;
      if (!horizonDone) {
        horizon = estimateHorizon(f.rgba, f.w, f.h);
        horizonDone = true;
      }
      const plane = whiteness(f.rgba, f.w, f.h, spare);
      stab ??= new Stabilizer(horizon);
      const o = stab.push(plane);
      offs.push({ t: f.t, sim: o });
      if (want(f.t, T - 0.95, T - 0.35, before)) before.push(aligned(plane, o, horizon));
      else if (want(f.t, T + 0.35, T + 0.95, after)) after.push(aligned(plane, o, horizon));
      else if (anchor.sound !== undefined) {
        // Keep the frames that straddle the sound of the strike.
        if (f.t < T - 0.045) pre = aligned(plane, o, horizon);
        else if (!post && f.t > T + 0.06) post = aligned(plane, o, horizon);
      }
      spare = plane;
      progress('ball', (f.t - lo) / Math.max(0.1, hi - lo));
      check();
      await tick();
    }
    if (!before.length || !after.length || offs.length < 3) throw new AnalysisError('no-ball', 'Le swing est trop près du début ou de la fin de la vidéo');
    const refBefore = medianPlane(before);
    const refAfter = medianPlane(after);
    opts.debug?.('refs', { before: refBefore, after: refAfter });
    ball = findAddressBall(refBefore, refAfter, Math.max(W, H) / 1920, pre && post ? { pre, post } : undefined);
    if (!ball) throw new AnalysisError('no-ball', 'Balle introuvable');
    confidence = ball.confidence;
    const gaps = offs.slice(1).map((o, i) => o.t - offs[i].t).sort((a, b) => a - b);
    dt = Math.max(1e-3, gaps[gaps.length >> 1]);
    // The flight pass restarts shortly before impact; express the ball in that frame's coordinates.
    start = Math.max(lo, T - 0.35);
    let first = offs[0];
    for (const o of offs) if (o.t >= start - 1e-6) {
      first = o;
      break;
    }
    start = first.t;
    const moved = { x: 0, y: 0 };
    simApply(first.sim, ball.x, ball.y, moved, horizon === null ? 0 : Math.max(0, ball.y - horizon));
    ball = { ...ball, x: moved.x, y: moved.y };
  }

  // Impact instant and in-flight candidates, in the coordinates of the first frame of this pass.
  progress('flight', 0);
  const end = Math.min(src.duration, start + (opts.manualBall ? 16 : 9.5));
  const fps = 1 / dt;
  const scale = Math.max(W, H) / 1920;
  const detector = new MotionDetector({
    // One frame for the fast early flight, then ~0.1 s and ~0.3 s for when the ball crawls across the image.
    gaps: [...new Set([1, Math.max(2, Math.min(8, Math.round(0.1 * fps))), Math.max(3, Math.min(20, Math.round(0.3 * fps)))])],
    maxCandidates: 500,
    maxArea: Math.max(140 * scale * scale, 9 * ball.diameter * ball.diameter),
    maxY: ball.y + 2 * ball.diameter + 12,
    horizon,
  });
  const stab = new Stabilizer(horizon);
  const ballRows = horizon === null ? 0 : Math.max(0, ball.y - horizon);
  const frames: FrameCandidates[] = [];
  const signal: number[] = [];
  const shakeT: number[] = [];
  const sims: Sim[] = [];
  let lastT = -1;
  let count = 0;
  let goneSince = -1;
  const mid = ball.background + (ball.level - ball.background) * 0.5;
  const probe = { ...ball };
  for await (const f of src.frames(start, end, size)) {
    if (f.t <= lastT) continue;
    lastT = f.t;
    const plane = whiteness(f.rgba, f.w, f.h, detector.recycled.pop());
    const o = stab.push(plane);
    shakeT.push(f.t);
    sims.push(o);
    simApply(o, ball.x, ball.y, probe, ballRows);
    const sig = ballSignal(plane, probe);
    signal.push(sig);
    frames.push(...detector.push(plane, f.t, o));
    // With a manual pick the clip may run long before the swing: stop 8 s after the ball leaves.
    if (sig < mid) {
      if (goneSince < 0) goneSince = f.t;
    } else goneSince = -1;
    if (goneSince >= 0 && f.t - goneSince > 8) break;
    if (++count % 4 === 0) {
      progress('flight', (f.t - start) / Math.max(0.1, end - start));
      check();
      await tick();
    }
  }
  frames.push(...detector.flush());
  const impactIndex = findImpactIndex(signal, ball);
  opts.debug?.('impact', { ball, start, dt, impactIndex, signal: signal.slice(0, 30).map((v, i) => [Number(shakeT[i].toFixed(3)), Math.round(v)]), shake: sims.slice(0, 60).map((m) => [Number((m.m[2] / m.m[8]).toFixed(1)), Number((m.m[5] / m.m[8]).toFixed(1)), Number(((Math.atan2(m.m[3], m.m[0]) * 180) / Math.PI).toFixed(2)), Number((m.px * 300).toFixed(1)), Number((m.py * 300).toFixed(1))]) });
  if (impactIndex < 1 || impactIndex >= frames.length - 3) throw new AnalysisError('no-impact', 'Impact introuvable');
  const tImp = frames[impactIndex].t;
  if (anchor.sound !== undefined && Math.abs(tImp - anchor.sound) > 0.25) throw new AnalysisError('no-impact', 'Impact introuvable');

  // Track and model the flight.
  progress('model', 0);
  await tick();
  const focal = opts.focalRatio ? opts.focalRatio * Math.max(W, H) : undefined;
  const geometry = sceneGeometry(ball, ball.diameter, W, H, horizon, focal);
  // The click reaches the microphone a few milliseconds after the strike.
  const range = geometry.depth * Math.hypot((ball.x - geometry.cx) / geometry.f, (ball.y - geometry.cy) / geometry.f, 1);
  let sound = anchor.sound;
  if (sound === undefined) sound = sounds.find((t) => Math.abs(t - tImp) < 0.2);
  const t0Hint = sound !== undefined ? sound - range / 343 : undefined;
  opts.debug?.('geometry', { geometry, horizon, t0Hint });
  opts.debug?.('frames', { frames, impactIndex });
  const input: TrackInput = { frames, impactIndex, ball, width: W, height: H, geometry, t0Hint, club: opts.club, debug: opts.debug ? (line) => opts.debug?.('track', line) : undefined };
  const track = trackFlight(input);
  if (!track) throw new AnalysisError('no-flight', 'Vol de balle introuvable');
  const path = buildPath(track, W, H);
  progress('model', 1);
  return {
    path,
    track,
    ball,
    width: W,
    height: H,
    ballConfidence: confidence,
    shake: {
      t: Float32Array.from(shakeT),
      m: Float64Array.from(sims.flatMap((s) => s.m)),
      px: Float32Array.from(sims, (m) => m.px),
      py: Float32Array.from(sims, (m) => m.py),
      horizon,
      moved: stab.moved,
    },
    impactFromAudio: t0Hint !== undefined,
    horizon,
    input,
    focal,
  };
}

/**
 * Fits the flight again without decoding the video: with the horizon placed by hand (where the far
 * ground meets the trees or the sky decides where the tracer comes back down to earth), or with
 * the kind of club stated by the player.
 */
export function refit(a: Analysis, change: { horizon?: number; club?: Club }): Analysis | null {
  const horizon = change.horizon ?? a.horizon;
  const geometry = change.horizon === undefined ? a.input.geometry : sceneGeometry(a.ball, a.ball.diameter, a.width, a.height, horizon, a.focal);
  const input: TrackInput = { ...a.input, geometry, club: change.club ?? a.input.club };
  const track = trackFlight(input);
  if (!track) return null;
  return { ...a, track, input, horizon, path: buildPath(track, a.width, a.height), shake: { ...a.shake, horizon: a.shake.horizon } };
}
