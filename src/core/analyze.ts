/** End-to-end analysis of a clip: impact (sound or motion) → ball at address → flight → tracer path. */
import { findTransients } from './audio';
import { estimateHorizon, sceneGeometry } from './camera';
import { clubPrior, findClub, type ClubTip } from './club';
import {
  CHANNELS,
  MotionDetector,
  SwingMap,
  ballAtTap,
  ballSignal,
  channelPlane,
  discLevel,
  findAddressBalls,
  findDeparture,
  findImpactIndex,
  findSwingPeak,
  invert,
  medianPlane,
  motionEnergy,
  whiteness,
  zonePrior,
  type AddressBall,
  type Channel,
  type FrameCandidates,
  type Plane,
  type Zone,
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
  /** First instant of the clip, when it is only part of a file. */
  start?: number;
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
    start: Math.max(0, start),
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

  const sounds = await soundAnchors(src);
  if (opts.manualBall) return attempt(src, opts, { t: opts.manualBall.t }, size, progress, check, sounds);

  progress('swing', 0);
  let lastError: unknown = null;
  // The strike is usually the loudest click of the clip; on a busy range it may be the second or the third.
  for (const t of sounds) {
    try {
      return await attempt(src, opts, { t, sound: t }, size, progress, check, sounds);
    } catch (e) {
      if (e instanceof AnalysisError && e.code === 'aborted') throw e;
      opts.debug?.('fail', { t, why: (e as Error).message });
      lastError = e;
    }
  }
  // No sound, or none of the clicks was the strike: find the swing by what moves in the picture.
  const seen = await motionAnchor(src, progress, check);
  progress('swing', 1);
  if (seen !== null) {
    try {
      return await attempt(src, opts, { t: seen }, size, progress, check, sounds);
    } catch (e) {
      if (e instanceof AnalysisError && e.code === 'aborted') throw e;
      lastError ??= e;
    }
  }
  throw lastError ?? new AnalysisError('no-impact', 'Impact introuvable');
}

/** Instant of the swing, from coarse motion over the whole clip. */
async function motionAnchor(src: FrameSource, progress: (stage: Stage, fraction: number) => void, check: () => void): Promise<number | null> {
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
  return times.length < 5 ? null : findSwingPeak(times, energy);
}

type Looks = Record<Channel, Plane>;

/** The three readings of a frame, each brought back to scene coordinates. */
function looks(f: Frame, white: Plane, sim: Sim, horizon: number | null): Looks {
  return {
    white: aligned(white, sim, horizon),
    warm: aligned(channelPlane(f.rgba, f.w, f.h, 'warm'), sim, horizon),
    luma: aligned(channelPlane(f.rgba, f.w, f.h, 'luma'), sim, horizon),
  };
}

/**
 * Every spot that could be the ball at address: something small and round that was there before
 * the swing and is not after it, whether it shows white, yellow, or dark against the light.
 */
function addressCandidates(before: Looks[], after: Looks[], strike: { pre: Looks; post: Looks } | null, scale: number, zone: Zone | null, tips: ClubTip[]): AddressBall[] {
  const all: AddressBall[] = [];
  const ways: [Channel, 1 | -1][] = [
    ['white', 1],
    // A yellow ball on pale, dry ground is the least white thing around.
    ['white', -1],
    ['warm', 1],
    ['luma', 1],
    ['luma', -1],
  ];
  const medians = {} as Record<Channel, { b: Plane; a: Plane }>;
  for (const channel of CHANNELS) medians[channel] = { b: medianPlane(before.map((l) => l[channel])), a: medianPlane(after.map((l) => l[channel])) };
  const W = medians.white.b.w;
  const H = medians.white.b.h;
  const part = (p: Plane, x0: number, y0: number, w: number, h: number, sign: number): Plane => {
    const data = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data[y * w + x] = sign > 0 ? p.data[(y + y0) * p.w + x + x0] : 255 - p.data[(y + y0) * p.w + x + x0];
    return { w, h, data };
  };
  for (const [channel, sign] of ways) {
    // The usual look of a ball: white in the white plane, where grass and sky are both dark.
    const taste = channel !== 'white' ? 0.8 : sign > 0 ? 1 : 0.6;
    const add = (c: AddressBall, dx: number, dy: number) => {
      const ball: AddressBall = { ...c, x: c.x + dx, y: c.y + dy, channel, sign };
      if (sign < 0) {
        ball.level = 255 - c.level;
        ball.background = 255 - c.background;
      }
      // In front of the club head, at the player's feet: that is where a ball is.
      ball.score = (c.score ?? 0) * taste * (zone ? zonePrior(zone, ball.x, ball.y) : 1) * clubPrior(tips, ball.x, ball.y, Math.max(W, H));
      all.push(ball);
    };
    const whole = (p: Plane) => (sign > 0 ? p : invert(p));
    const pair = strike ? { pre: whole(strike.pre[channel]), post: whole(strike.post[channel]) } : undefined;
    for (const c of findAddressBalls(whole(medians[channel].b), whole(medians[channel].a), scale, pair, 6)) add(c, 0, 0);
    // A closer look right in front of each club head, where a faint ball is still a ball.
    for (const tip of tips.slice(0, 2)) {
      const R = Math.round(0.04 * Math.max(W, H));
      const x0 = Math.max(0, Math.round(tip.x) - R);
      const y0 = Math.max(0, Math.round(tip.y) - R);
      const w = Math.min(W, Math.round(tip.x) + R) - x0;
      const h = Math.min(H, Math.round(tip.y) + R) - y0;
      if (w < 16 || h < 16) continue;
      const near = strike ? { pre: part(strike.pre[channel], x0, y0, w, h, sign), post: part(strike.post[channel], x0, y0, w, h, sign) } : undefined;
      for (const c of findAddressBalls(part(medians[channel].b, x0, y0, w, h, sign), part(medians[channel].a, x0, y0, w, h, sign), scale, near, 3, undefined, true)) add(c, x0, y0);
    }
  }
  all.sort((p, q) => (q.score ?? 0) - (p.score ?? 0));
  const kept: AddressBall[] = [];
  for (const c of all) {
    if (kept.some((k) => Math.hypot(k.x - c.x, k.y - c.y) < 0.75 * Math.max(k.diameter, c.diameter) + 2)) continue;
    kept.push(c);
    if (kept.length >= 8) break;
  }
  return kept;
}

/**
 * How cleanly a spot empties at the strike: 0 when it does not. A ball lies perfectly still, then
 * is gone from one frame to the next and never comes back; a shoe, a glove or a patch of light
 * that the player uncovers does none of that.
 */
function leaves(signal: number[], times: number[], c: AddressBall, near: number | null, within: number): { q: number; t: number } {
  const i = findImpactIndex(signal, c);
  if (i < 1) return { q: 0, t: -1 };
  if (near !== null && Math.abs(times[i] - near) > within) return { q: 0, t: times[i] };
  const span = c.level - c.background;
  const head = signal.slice(Math.max(0, i - 10), i);
  const tail = signal.slice(i + 1, i + 14);
  if (!tail.length) return { q: 0, t: times[i] };
  const mean = (v: number[]) => v.reduce((p, q) => p + q, 0) / v.length;
  const mb = mean(head);
  const ma = mean(tail);
  const sd = Math.sqrt(mean(head.map((v) => (v - mb) ** 2)));
  const step = Math.min(1, Math.max(0, (mb - ma) / span));
  const calm = Math.exp((-2.5 * sd) / Math.abs(span));
  // Struck, a ball is there in one frame and gone in the next but one; what is merely covered
  // by the player, or by a shadow, fades over several.
  const sharp = Math.min(1, Math.max(0.1, ((signal[i - 1] - signal[Math.min(signal.length - 1, i + 1)]) / span) * 1.4));
  return { q: step * step * calm * sharp, t: times[i] };
}

async function soundAnchors(src: FrameSource): Promise<number[]> {
  try {
    const a = src.audio ? await src.audio() : null;
    if (!a || a.samples.length < a.sampleRate * 0.5) return [];
    return findTransients(a.samples, a.sampleRate, 4).map((x) => x.t);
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
        const planes = { white: whiteness(f.rgba, f.w, f.h), warm: channelPlane(f.rgba, f.w, f.h, 'warm'), luma: channelPlane(f.rgba, f.w, f.h, 'luma') };
        ball = ballAtTap(planes, opts.manualBall.x * f.w, opts.manualBall.y * f.h, Math.max(W, H) / 1920);
        start = f.t;
      } else {
        dt = Math.max(1e-3, f.t - firstT);
        break;
      }
    }
    if (!ball) throw new AnalysisError('no-ball', 'Image introuvable');
  } else {
    // Ball at address: the small disc present before the swing and gone right after the strike.
    progress('ball', 0);
    const T = anchor.t;
    const first0 = src.start ?? 0;
    const lo = Math.max(first0, T - 0.95);
    const hi = Math.min(src.duration, T + 0.95);
    // Further back the player stands at address, club head behind the ball: a few frames of it
    // show where the club is, when the clip goes back that far.
    const adFrom = Math.max(first0, T - 2.3);
    const adTo = T - 1.45 - adFrom >= 0.12 ? T - 1.45 : T - 1.25 - adFrom >= 0.12 ? T - 1.25 : -1;
    const address: Plane[] = [];
    const held: { white: Plane; luma: Plane }[] = [];
    // Usually the player is compared a third of a second either side of the strike; when the clip
    // was cut close to the swing, whatever is left is used.
    const bHi = T - (T - lo > 0.6 ? 0.35 : 0.1);
    const aLo = T + (hi - T > 0.6 ? 0.35 : 0.14);
    const before: Looks[] = [];
    const after: Looks[] = [];
    const want = (t: number, from: number, to: number, arr: Looks[]) => t >= from && t <= to && arr.length <= Math.min(4, Math.floor(((t - from) / Math.max(1e-3, to - from)) * 5));
    let stab: Stabilizer | null = null;
    const offs: { t: number; sim: Sim }[] = [];
    let spare: Plane | undefined;
    let pre: Looks | null = null;
    let post: Looks | null = null;
    let swing: SwingMap | null = null;
    let swingT = -1;
    let seenT = -1;
    const from = adTo > 0 ? adFrom : lo;
    for await (const f of src.frames(from, hi, size)) {
      W = f.w;
      H = f.h;
      if (!horizonDone) {
        horizon = estimateHorizon(f.rgba, f.w, f.h);
        horizonDone = true;
      }
      if (f.t < lo - 1e-6) {
        // Address: five frames are enough, the rest of that stretch is only passed over.
        if (f.t <= adTo && held.length <= Math.min(4, Math.floor(((f.t - adFrom) / Math.max(1e-3, adTo - adFrom)) * 5))) {
          held.push({ white: whiteness(f.rgba, f.w, f.h), luma: channelPlane(f.rgba, f.w, f.h, 'luma') });
          progress('ball', (0.7 * (f.t - from)) / Math.max(0.1, hi - from));
          check();
          await tick();
        }
        continue;
      }
      const plane = whiteness(f.rgba, f.w, f.h, spare);
      stab ??= new Stabilizer(horizon);
      const o = stab.push(plane);
      offs.push({ t: f.t, sim: o });
      if (held.length) {
        // The address frames are brought onto this first frame of the swing, nearest in time
        // first, on their own: the swing itself is then lined up exactly as without them.
        const line = new Stabilizer(horizon);
        line.push(plane);
        for (const a of held.reverse()) address.push(aligned(a.luma, line.push(a.white), horizon));
        held.length = 0;
      }
      if (f.t <= T + 0.4 && f.t - swingT >= 0.045) {
        swing ??= new SwingMap(f.w, f.h);
        swing.push(plane);
        swingT = f.t;
      }
      if (want(f.t, lo, bHi, before)) before.push(looks(f, plane, o, horizon));
      else if (want(f.t, aLo, hi, after)) after.push(looks(f, plane, o, horizon));
      else if (anchor.sound !== undefined) {
        // Keep the frames that straddle the sound of the strike.
        // (the last one before it: the gap to the previous frame tells when the next would be too late)
        if (f.t < T - 0.045 && f.t > bHi && f.t + (f.t - seenT) * 1.01 >= T - 0.045) pre = looks(f, plane, o, horizon);
        else if (!post && f.t > T + 0.06) post = looks(f, plane, o, horizon);
      }
      seenT = f.t;
      spare = plane;
      progress('ball', (0.7 * (f.t - from)) / Math.max(0.1, hi - from));
      check();
      await tick();
    }
    if (!before.length || !after.length || offs.length < 3) throw new AnalysisError('no-ball', 'Le swing est trop près du début ou de la fin de la vidéo');
    const zone = swing?.zone() ?? null;
    const scale1 = Math.max(W, H) / 1920;
    // The club: its shaft is what differs between the address and the backswing.
    const tips = address.length >= 3 ? findClub(medianPlane(address), medianPlane(before.map((l) => l.luma)), zone, scale1, opts.debug ? (o) => opts.debug?.('club', o) : undefined) : [];
    address.length = 0;
    const cands = addressCandidates(before, after, pre && post ? { pre, post } : null, scale1, zone, tips);
    const gaps = offs.slice(1).map((o, i) => o.t - offs[i].t).sort((a, b) => a - b);
    dt = Math.max(1e-3, gaps[gaps.length >> 1]);
    opts.debug?.('refs', { before: medianPlane(before.map((l) => l.white)), after: medianPlane(after.map((l) => l.white)) });
    before.length = 0;
    after.length = 0;
    if (!cands.length) throw new AnalysisError('no-ball', 'Balle introuvable');
    await tick();

    // Which of them really leaves at the strike? Watch each spot through the frames around it.
    const sigs = cands.map(() => [] as number[]);
    const times: number[] = [];
    const spot = { x: 0, y: 0 };
    let k = 0;
    const wFrom = Math.max(lo, T - 0.4);
    const wTo = Math.min(hi, T + (anchor.sound !== undefined ? 0.5 : 0.95));
    for await (const f of src.frames(wFrom, wTo, size)) {
      while (k < offs.length - 1 && offs[k].t < f.t - 1e-4) k++;
      times.push(f.t);
      cands.forEach((c, i) => {
        simApply(offs[k].sim, c.x, c.y, spot, horizon === null ? 0 : Math.max(0, c.y - horizon));
        sigs[i].push(discLevel(f.rgba, f.w, f.h, spot.x, spot.y, Math.max(1.5, c.diameter * 0.35), c.channel ?? 'white'));
      });
      progress('ball', 0.7 + (0.3 * (f.t - wFrom)) / Math.max(0.1, wTo - wFrom));
      check();
      await tick();
    }
    const judged = cands.map((c, i) => {
      // With the click of the strike on the sound track, the ball must leave within a frame or two of it.
      const l = leaves(sigs[i], times, c, anchor.sound ?? null, Math.max(0.085, 2.6 * dt));
      return { c, t: l.t, q: l.q, total: (c.score ?? 0) * l.q, club: clubPrior(tips, c.x, c.y, Math.max(W, H)) };
    });
    opts.debug?.('balls', { zone, tips: tips.map((t) => ({ x: Math.round(t.x), y: Math.round(t.y), len: Math.round(t.length), sure: t.sure })), cands: judged.map((j) => ({ club: Number(j.club.toFixed(2)), x: Math.round(j.c.x), y: Math.round(j.c.y), d: Number(j.c.diameter.toFixed(1)), ch: j.c.channel, sign: j.c.sign, level: Math.round(j.c.level), bg: Math.round(j.c.background), score: Math.round(j.c.score ?? 0), q: Number(j.q.toFixed(2)), t: Number(j.t.toFixed(3)) })) });
    judged.sort((p, q) => q.total - p.total);
    // The ball's own shadow also vanishes at the strike: when a dark spot wins right next to a
    // bright one that leaves at the same instant and stands out about as much, the bright one is the ball.
    const top = judged[0];
    if (top.total > 0 && top.c.sign === -1) {
      const lit = judged.find((j) => j.c.sign !== -1 && j.q > 0.4 && j.total >= 0.3 * top.total && Math.abs(j.t - top.t) < 0.05 && Math.hypot(j.c.x - top.c.x, j.c.y - top.c.y) < 2.2 * Math.max(j.c.diameter, top.c.diameter));
      if (lit) {
        judged.splice(judged.indexOf(lit), 1);
        judged.unshift(lit);
      }
    }
    // With the club in plain sight, nothing away from its head can be the ball: better to ask
    // the player than to start a line from something else.
    const sure = tips.some((t) => t.sure);
    const good = judged.filter((j) => j.total > 0 && (!sure || j.club >= 0.3)).slice(0, 3);
    if (!good.length) throw new AnalysisError('no-ball', 'Balle introuvable');
    // The flight pass restarts shortly before impact; express the ball in that frame's coordinates.
    start = Math.max(lo, T - 0.35);
    let first = offs[0];
    for (const o of offs) if (o.t >= start - 1e-6) {
      first = o;
      break;
    }
    start = first.t;
    // The best spot is followed; should no flight come out of it, the next ones get their chance.
    let failure: unknown = null;
    for (let i = 0; i < good.length; i++) {
      const c = good[i].c;
      const moved = { x: 0, y: 0 };
      simApply(first.sim, c.x, c.y, moved, horizon === null ? 0 : Math.max(0, c.y - horizon));
      const confidence = good[i].total / (good[i].total + (good[i + 1]?.total ?? 0) + 1e-6);
      try {
        return await flight(src, opts, anchor, size, progress, check, sounds, { ball: { ...c, x: moved.x, y: moved.y }, W, H, confidence, horizon, start, dt, leftAt: good[i].t });
      } catch (e) {
        if (e instanceof AnalysisError && e.code === 'aborted') throw e;
        failure ??= e;
        opts.debug?.('fail', { ball: [Math.round(c.x), Math.round(c.y), c.channel, c.sign], why: (e as Error).message });
      }
    }
    throw failure;
  }
  if (!ball) throw new AnalysisError('no-ball', 'Image introuvable');
  return flight(src, opts, anchor, size, progress, check, sounds, { ball, W, H, confidence: 1, horizon, start, dt });
}

/** From a ball at address to its flight: the instant it leaves, what moves afterwards, and the fitted trajectory. */
async function flight(
  src: FrameSource,
  opts: AnalyzeOptions,
  anchor: Anchor,
  size: number,
  progress: (stage: Stage, fraction: number) => void,
  check: () => void,
  sounds: number[],
  at: { ball: AddressBall; W: number; H: number; confidence: number; horizon: number | null; start: number; dt: number; leftAt?: number },
): Promise<Analysis> {
  const { ball, W, H, confidence, horizon, start, dt } = at;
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
  const dir = ball.level >= ball.background ? 1 : -1;
  const channel: Channel = ball.channel ?? 'white';
  const probe = { ...ball };
  for await (const f of src.frames(start, end, size)) {
    if (f.t <= lastT) continue;
    lastT = f.t;
    const plane = channelPlane(f.rgba, f.w, f.h, channel, detector.recycled.pop());
    const o = stab.push(plane);
    shakeT.push(f.t);
    sims.push(o);
    simApply(o, ball.x, ball.y, probe, ballRows);
    const sig = ballSignal(plane, probe);
    signal.push(sig);
    frames.push(...detector.push(plane, f.t, o));
    // With a manual pick the clip may run long before the swing: stop 8 s after the ball leaves.
    if (dir * (sig - mid) < 0) {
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
  // The instant the ball left is already known when it was found by watching it leave; with a ball
  // pointed at by hand, it is the first time the spot empties for good.
  let impactIndex = -1;
  if (at.leftAt !== undefined) impactIndex = shakeT.findIndex((t) => t >= (at.leftAt as number) - dt * 0.5);
  else {
    impactIndex = findDeparture(signal, ball, Math.max(3, Math.round(0.15 / dt)), Math.max(5, Math.round(0.4 / dt)));
    if (impactIndex < 0) impactIndex = findImpactIndex(signal, ball);
  }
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
