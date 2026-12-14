import { IDENTITY, simApply, simCompose, simInvert, type Sim } from './stabilize';

/**
 * Image-level detection: ball at address, impact instant, and in-flight ball candidates.
 *
 * Everything works on a single "whiteness" channel, min(R, G, B): a white ball scores high while
 * grass, foliage and blue sky score low, which gives far more contrast than plain luminance.
 */

export interface Plane {
  w: number;
  h: number;
  data: Uint8Array;
}

export interface Candidate {
  x: number;
  y: number;
  area: number;
  /** Integrated contrast over the blob. */
  sum: number;
  peak: number;
  /** +1 brighter than the background, -1 darker. */
  sign: number;
  /** Brightness of the blob itself (whiteness channel, 0..255). */
  level: number;
  bw: number;
  bh: number;
}

export interface FrameCandidates {
  t: number;
  cands: Candidate[];
  /** Small blobs seen in this frame before truncation to the strongest ones. */
  clutter: number;
}

/**
 * The ways a frame is read as a single plane. A golf ball is not always white on screen: in
 * evening light or as a coloured ball it is yellow, and against the light it is a dark dot.
 *  - `white`: min(R, G, B). A white ball scores high; grass, foliage and blue sky score low.
 *  - `warm`:  min(R, G). Yellow counts as bright too (its blue is low, its red and green are not).
 *  - `luma`:  plain brightness, the one in which a ball in silhouette stands out from lit turf.
 */
export type Channel = 'white' | 'warm' | 'luma';
export const CHANNELS: Channel[] = ['white', 'warm', 'luma'];

/** One channel of a frame, followed by a 3×3 box blur, which triples the signal-to-noise for a ≥2 px ball. */
export function channelPlane(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number, channel: Channel, out?: Plane, tmp?: Uint8Array): Plane {
  const n = w * h;
  const raw = tmp && tmp.length >= n ? tmp : new Uint8Array(n);
  if (channel === 'white') {
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const r = rgba[j];
      const g = rgba[j + 1];
      const b = rgba[j + 2];
      raw[i] = r < g ? (r < b ? r : b) : g < b ? g : b;
    }
  } else if (channel === 'warm') {
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const r = rgba[j];
      const g = rgba[j + 1];
      raw[i] = r < g ? r : g;
    }
  } else {
    for (let i = 0, j = 0; i < n; i++, j += 4) raw[i] = (rgba[j] + 2 * rgba[j + 1] + rgba[j + 2]) >> 2;
  }
  const dst = out && out.data.length === n ? out : { w, h, data: new Uint8Array(n) };
  dst.w = w;
  dst.h = h;
  boxBlur3(raw, dst.data, w, h);
  return dst;
}

export function whiteness(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number, out?: Plane, tmp?: Uint8Array): Plane {
  return channelPlane(rgba, w, h, 'white', out, tmp);
}

/** Mean of one channel over a small disc of a frame: how a spot of the picture reads at one instant. */
export function discLevel(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number, cx: number, cy: number, r: number, channel: Channel): number {
  const x0 = Math.max(0, Math.floor(cx - r));
  const x1 = Math.min(w - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r));
  const y1 = Math.min(h - 1, Math.ceil(cy + r));
  let sum = 0;
  let count = 0;
  for (let y = y0; y <= y1; y++)
    for (let x = x0; x <= x1; x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 > r * r) continue;
      const j = (y * w + x) * 4;
      const R = rgba[j];
      const G = rgba[j + 1];
      const B = rgba[j + 2];
      sum += channel === 'white' ? Math.min(R, G, B) : channel === 'warm' ? Math.min(R, G) : (R + 2 * G + B) >> 2;
      count++;
    }
  return count ? sum / count : 0;
}

/** The negative of a plane: what is dark becomes bright, so that one search serves both. */
export function invert(p: Plane): Plane {
  const data = new Uint8Array(p.data.length);
  for (let i = 0; i < data.length; i++) data[i] = 255 - p.data[i];
  return { w: p.w, h: p.h, data };
}

export interface Zone {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * Where the golfer swings. The picture is cut into coarse cells and the cells that keep changing
 * during the swing are gathered: the largest such patch is the player, from the head down to the
 * legs. The ball is never anywhere else than at their feet, in front of the club.
 */
export class SwingMap {
  private cell: number;
  private cw: number;
  private ch: number;
  private prev: Float32Array | null = null;
  private cur: Float32Array;
  private hits: Uint16Array;
  private pairs = 0;

  constructor(
    private w: number,
    h: number,
  ) {
    this.cell = Math.max(4, Math.round(Math.max(w, h) / 120));
    this.cw = Math.floor(w / this.cell);
    this.ch = Math.floor(h / this.cell);
    this.cur = new Float32Array(this.cw * this.ch);
    this.hits = new Uint16Array(this.cw * this.ch);
  }

  /** One frame of the swing; call it about twenty times a second. */
  push(plane: Plane): void {
    const { cell, cw, ch, w } = this;
    const cur = this.cur;
    const step = cell >= 8 ? 2 : 1;
    for (let cy = 0; cy < ch; cy++)
      for (let cx = 0; cx < cw; cx++) {
        let sum = 0;
        let n = 0;
        for (let y = cy * cell; y < (cy + 1) * cell; y += step) {
          const row = y * w;
          for (let x = cx * cell; x < (cx + 1) * cell; x += step) {
            sum += plane.data[row + x];
            n++;
          }
        }
        cur[cy * cw + cx] = sum / n;
      }
    if (this.prev) {
      for (let i = 0; i < cur.length; i++) if (Math.abs(cur[i] - this.prev[i]) > 7) this.hits[i]++;
      this.pairs++;
    }
    const spare = this.prev ?? new Float32Array(cur.length);
    this.prev = cur;
    this.cur = spare;
  }

  /** Bounding box of the player in plane pixels, or null when no single moving figure stands out. */
  zone(): Zone | null {
    const { cw, ch, cell, hits } = this;
    if (this.pairs < 5) return null;
    const need = Math.max(3, Math.round(this.pairs * 0.12));
    const label = new Int32Array(cw * ch);
    const stack: number[] = [];
    let best: (Zone & { count: number }) | null = null;
    let active = 0;
    for (let i = 0; i < hits.length; i++) if (hits[i] >= need) active++;
    // A camera that pans makes everything move: no figure to speak of.
    if (active > 0.45 * hits.length) return null;
    for (let i = 0; i < hits.length; i++) {
      if (hits[i] < need || label[i]) continue;
      const z = { x0: cw, y0: ch, x1: 0, y1: 0, count: 0 };
      label[i] = 1;
      stack.push(i);
      while (stack.length) {
        const k = stack.pop() as number;
        const y = (k / cw) | 0;
        const x = k - y * cw;
        z.count++;
        if (x < z.x0) z.x0 = x;
        if (x > z.x1) z.x1 = x;
        if (y < z.y0) z.y0 = y;
        if (y > z.y1) z.y1 = y;
        for (let yy = Math.max(0, y - 1); yy <= Math.min(ch - 1, y + 1); yy++)
          for (let xx = Math.max(0, x - 1); xx <= Math.min(cw - 1, x + 1); xx++) {
            const q = yy * cw + xx;
            if (hits[q] >= need && !label[q]) {
              label[q] = 1;
              stack.push(q);
            }
          }
      }
      if (!best || z.count > best.count) best = z;
    }
    if (!best || best.count < 6 || best.y1 - best.y0 < 3) return null;
    return { x0: best.x0 * cell, y0: best.y0 * cell, x1: (best.x1 + 1) * cell, y1: (best.y1 + 1) * cell };
  }
}

/**
 * How well a spot fits "at the player's feet, in front of the club" (1 = it does). The moving
 * figure often stops at the knees, since the feet stay planted, and the ball lies a little
 * closer to the camera or to one side of the feet: hence a generous band around the bottom of
 * the figure, and nothing above the waist or far from the player.
 */
export function zonePrior(z: Zone, x: number, y: number): number {
  const zh = z.y1 - z.y0;
  const side = Math.max(0.5 * zh, 0.5 * (z.x1 - z.x0));
  const dx = Math.max(0, z.x0 - side - x, x - (z.x1 + side));
  const dy = Math.max(0, z.y1 - 0.4 * zh - y, y - (z.y1 + 0.8 * zh));
  const d = Math.hypot(dx, dy) / Math.max(1, 0.25 * zh);
  return 0.2 + 0.8 * Math.exp(-d * d);
}

const rowBuf: { a: Uint16Array | null } = { a: null };

export function boxBlur3(src: Uint8Array, dst: Uint8Array, w: number, h: number): void {
  // Horizontal sums into a 16-bit buffer, then vertical.
  if (!rowBuf.a || rowBuf.a.length < w * h) rowBuf.a = new Uint16Array(w * h);
  const hs = rowBuf.a;
  for (let y = 0; y < h; y++) {
    const o = y * w;
    hs[o] = src[o] * 2 + src[o + 1];
    for (let x = 1; x < w - 1; x++) hs[o + x] = src[o + x - 1] + src[o + x] + src[o + x + 1];
    hs[o + w - 1] = src[o + w - 2] + src[o + w - 1] * 2;
  }
  for (let y = 0; y < h; y++) {
    const o = y * w;
    const up = y > 0 ? o - w : o;
    const dn = y < h - 1 ? o + w : o;
    for (let x = 0; x < w; x++) dst[o + x] = ((hs[up + x] + hs[o + x] + hs[dn + x]) * 7282) >> 16; // ÷9
  }
}

/** Per-pixel median of a few planes (used to erase moving objects from a reference image). */
export function medianPlane(planes: Plane[]): Plane {
  const { w, h } = planes[0];
  const n = w * h;
  const out = new Uint8Array(n);
  const k = planes.length;
  const v = new Uint8Array(k);
  const mid = k >> 1;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < k; j++) v[j] = planes[j].data[i];
    // Insertion sort: k is tiny.
    for (let a = 1; a < k; a++) {
      const x = v[a];
      let b = a - 1;
      while (b >= 0 && v[b] > x) {
        v[b + 1] = v[b];
        b--;
      }
      v[b + 1] = x;
    }
    out[i] = v[mid];
  }
  return { w, h, data: out };
}

export interface AddressBall {
  x: number;
  y: number;
  diameter: number;
  /** Mean whiteness of the ball and of what is left once it is gone. */
  level: number;
  background: number;
  /** 0..1, how clearly this blob beats the runner-up. */
  confidence: number;
  /** The reading of the picture in which the ball was found (white when absent). */
  channel?: Channel;
  /** +1 when the ball is brighter than the ground it lies on in that reading, -1 when darker. */
  sign?: 1 | -1;
  /** How good a ball this spot makes, for ranking several of them. */
  score?: number;
}

interface Blob {
  x: number;
  y: number;
  area: number;
  sum: number;
  peak: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** 8-connected components of `mask > 0` inside the given rows. Blobs above maxArea are reported with area = -1. */
function components(mask: Uint8Array, w: number, y0: number, y1: number, maxArea: number, visit: (b: Blob) => void): void {
  const stack = scratchStack(w * (y1 - y0));
  // Each pixel is pushed once, as an (index, value) pair.
  for (let y = y0; y < y1; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const i = row + x;
      if (mask[i] === 0) continue;
      let sp = 0;
      stack[sp++] = i;
      stack[sp++] = mask[i];
      mask[i] = 0;
      let area = 0;
      let sum = 0;
      let sx = 0;
      let sy = 0;
      let peak = 0;
      let bx0 = x;
      let bx1 = x;
      let by0 = y;
      let by1 = y;
      while (sp > 0) {
        const m = stack[--sp];
        const pi = stack[--sp];
        const py = (pi / w) | 0;
        const px = pi - py * w;
        area++;
        sum += m;
        sx += m * px;
        sy += m * py;
        if (m > peak) peak = m;
        if (px < bx0) bx0 = px;
        if (px > bx1) bx1 = px;
        if (py < by0) by0 = py;
        if (py > by1) by1 = py;
        const xa = px > 0 ? px - 1 : px;
        const xb = px < w - 1 ? px + 1 : px;
        const ya = py > y0 ? py - 1 : py;
        const yb = py < y1 - 1 ? py + 1 : py;
        for (let yy = ya; yy <= yb; yy++) {
          const r = yy * w;
          for (let xx = xa; xx <= xb; xx++) {
            const q = r + xx;
            if (mask[q] !== 0) {
              stack[sp++] = q;
              stack[sp++] = mask[q];
              mask[q] = 0;
            }
          }
        }
      }
      if (area > maxArea) {
        visit({ x: sx / sum, y: sy / sum, area: -1, sum, peak, x0: bx0, y0: by0, x1: bx1, y1: by1 });
      } else {
        visit({ x: sx / sum, y: sy / sum, area, sum, peak, x0: bx0, y0: by0, x1: bx1, y1: by1 });
      }
    }
  }
}

let stackBuf: Int32Array | null = null;
function scratchStack(pixels: number): Int32Array {
  const need = pixels * 2 + 4;
  if (!stackBuf || stackBuf.length < need) stackBuf = new Int32Array(need);
  return stackBuf;
}

/**
 * Bright spots of a change map: every local maximum above `minPeak` grows into the region that
 * stays above half of its own height. Unlike a fixed threshold, this keeps a small ball separate
 * from the texture around it, whatever the contrast of the scene.
 */
function peakBlobs(map: Uint8Array, w: number, h: number, minPeak: number, maxArea: number, owner: Int32Array, out: Blob[]): void {
  const peaks: number[] = [];
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const i = row + x;
      const v = map[i];
      if (v < minPeak) continue;
      if (map[i - 1] > v || map[i + 1] >= v || map[i - w] > v || map[i + w] >= v) continue;
      if (map[i - w - 1] > v || map[i - w + 1] > v || map[i + w - 1] >= v || map[i + w + 1] >= v) continue;
      peaks.push(i);
    }
  }
  peaks.sort((a, b) => map[b] - map[a]);
  if (peaks.length > 4000) peaks.length = 4000;
  const stack = scratchStack(Math.ceil(maxArea) + 64);
  for (const p of peaks) {
    if (owner[p] !== 0) continue;
    const id = out.length + 1;
    const peak = map[p];
    const half = peak * 0.5;
    let sp = 0;
    stack[sp++] = p;
    owner[p] = id;
    let area = 0;
    let sum = 0;
    let sx = 0;
    let sy = 0;
    let x0 = w;
    let x1 = 0;
    let y0 = h;
    let y1 = 0;
    let merged = false;
    while (sp > 0) {
      const i = stack[--sp];
      const py = (i / w) | 0;
      const px = i - py * w;
      const m = map[i];
      area++;
      sum += m;
      sx += m * px;
      sy += m * py;
      if (px < x0) x0 = px;
      if (px > x1) x1 = px;
      if (py < y0) y0 = py;
      if (py > y1) y1 = py;
      if (area > maxArea) continue;
      for (let yy = Math.max(0, py - 1); yy <= Math.min(h - 1, py + 1); yy++)
        for (let xx = Math.max(0, px - 1); xx <= Math.min(w - 1, px + 1); xx++) {
          const q = yy * w + xx;
          if (map[q] < half) continue;
          if (owner[q] === 0) {
            owner[q] = id;
            if (sp < stack.length) stack[sp++] = q;
          } else if (owner[q] !== id && Math.min(m, map[q]) >= 0.8 * peak) merged = true;
        }
    }
    // A spot that runs into a stronger one without a dip in between is a shoulder of it, not an
    // object of its own. With a dip it is a neighbour: a ball next to the scuff left by the club.
    out.push({ x: sx / sum, y: sy / sum, area: merged || area > maxArea ? -1 : area, sum, peak, x0, y0, x1, y1 });
  }
}

/**
 * Finds the ball at address as the compact white disc that is present before the swing and gone
 * after it. `before`/`after` are reference images with moving objects already filtered out.
 */
export function findAddressBall(
  before: Plane,
  after: Plane,
  scale = 1,
  /** Frames just before and just after the strike, when its instant is known from the sound. */
  strike?: { pre: Plane; post: Plane },
  log?: (o: unknown) => void,
): AddressBall | null {
  return findAddressBalls(before, after, scale, strike, 1, log)[0] ?? null;
}

/** The best few such discs, best first: the caller checks which one really leaves at the strike. */
export function findAddressBalls(
  before: Plane,
  after: Plane,
  scale = 1,
  strike?: { pre: Plane; post: Plane },
  keep = 4,
  log?: (o: unknown) => void,
  /** For a close look at a small part of the picture: fainter discs count, wherever they lie in it. */
  close = false,
): AddressBall[] {
  const { w, h } = before;
  const n = w * h;
  // Typical level of change across the picture (hand-held shake, compression): the noise floor.
  const hist = new Uint32Array(256);
  let samples = 0;
  for (let i = 0; i < n; i += 53) {
    hist[Math.abs(before.data[i] - after.data[i])]++;
    samples++;
  }
  let floor = 0;
  for (let v = 0, acc = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= samples * 0.6) {
      floor = v;
      break;
    }
  }
  // Change map (what was brighter before the swing), lightly smoothed so that peaks are stable.
  const raw = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const d = before.data[i] - after.data[i];
    raw[i] = d > 0 ? d : 0;
  }
  const diff = new Uint8Array(n);
  boxBlur3(raw, diff, w, h);
  const minR = 1.6 * scale;
  const maxR = 34 * scale;
  const maxArea = Math.PI * maxR * maxR;
  const owner = new Int32Array(n);
  const blobs: Blob[] = [];
  peakBlobs(diff, w, h, close ? Math.max(11, 1.5 * floor) : Math.max(22, 2 * floor), maxArea, owner, blobs);
  const found: { b: Blob; score: number; id: number }[] = [];
  const ringHist = new Uint32Array(256);
  blobs.forEach((b, id) => {
    if (b.area < Math.PI * minR * minR) return;
    const bw = b.x1 - b.x0 + 1;
    const bh = b.y1 - b.y0 + 1;
    const aspect = bw / bh;
    // In strong sun only the top of the ball is brighter than the turf: a flat cap, up to three
    // times as wide as it is high.
    if (aspect < 0.55 || aspect > 3.2) return;
    const fill = b.area / ((Math.PI / 4) * bw * bh);
    if (fill < 0.62) return;
    const contrast = b.sum / b.area;
    // The ball sits on the ground: favour the lower part of the frame without excluding the rest.
    const yn = b.y / h;
    const position = close || yn > 0.35 ? 1 : 0.35;
    const size = Math.min(1, b.area / (Math.PI * 9 * scale * scale));
    const roundness = Math.max(0.45, Math.min(1, fill) * (1 - 0.6 * Math.min(0.6, Math.abs(Math.log(aspect)))));
    // A ball lies alone on the turf: nothing else changes around it, unlike a glove, a shoe or a
    // highlight on the golfer, which sit inside a large area of change.
    const r = Math.max(3 * scale, Math.sqrt(b.area / Math.PI));
    const r1 = 1.7 * r + 1;
    const r2 = 3.4 * r + 2;
    // The level that 60 % of the ring stays under: the ball's own shadow in strong sun changes part
    // of the ring and must not count against it.
    ringHist.fill(0);
    let cnt = 0;
    for (let y = Math.max(0, Math.floor(b.y - r2)); y <= Math.min(h - 1, Math.ceil(b.y + r2)); y++)
      for (let x = Math.max(0, Math.floor(b.x - r2)); x <= Math.min(w - 1, Math.ceil(b.x + r2)); x++) {
        const dd = (x - b.x) ** 2 + (y - b.y) ** 2;
        if (dd < r1 * r1 || dd > r2 * r2) continue;
        ringHist[Math.abs(before.data[y * w + x] - after.data[y * w + x])]++;
        cnt++;
      }
    let ring = 0;
    for (let v = 0, acc = 0; v < 256; v++) {
      acc += ringHist[v];
      if (acc >= cnt * 0.6) {
        ring = v;
        break;
      }
    }
    const isolation = Math.exp(-Math.max(0, ring - floor) / 14);
    // With the strike instant known, the ball must vanish across that very instant.
    let sudden = 1;
    if (strike) {
      let acc = 0;
      let c = 0;
      const rr = Math.max(1, r * 0.7);
      for (let y = Math.max(0, Math.floor(b.y - rr)); y <= Math.min(h - 1, Math.ceil(b.y + rr)); y++)
        for (let x = Math.max(0, Math.floor(b.x - rr)); x <= Math.min(w - 1, Math.ceil(b.x + rr)); x++) {
          acc += strike.pre.data[y * w + x] - strike.post.data[y * w + x];
          c++;
        }
      sudden = Math.min(1, Math.max(0.05, acc / Math.max(1, c) / contrast));
    }
    // Contrast dominates: nothing on a golf course is as white against turf as the ball.
    const score = Math.pow(contrast, 1.5) * roundness * position * (0.4 + 0.6 * size) * isolation * sudden;
    log?.({ x: Math.round(b.x), y: Math.round(b.y), area: b.area, contrast, roundness, isolation, sudden, score });
    found.push({ b, score, id: id + 1 });
  });
  found.sort((a, b) => b.score - a.score);
  return found.slice(0, keep).map((f, k) => {
    const next = found[k + 1]?.score ?? 0;
    return { ...refineBall(before, after, owner, f.id, f.b, f.score / (f.score + next + 1e-6)), score: f.score };
  });
}

function refineBall(before: Plane, after: Plane, owner: Int32Array, id: number, b: Blob, confidence: number): AddressBall {
  const { w, h } = before;
  // Area at half of the peak contrast is a stable estimate of the disc, robust to blur.
  const half = b.peak * 0.5;
  const pad = 3;
  const x0 = Math.max(0, b.x0 - pad);
  const x1 = Math.min(w - 1, b.x1 + pad);
  const y0 = Math.max(0, b.y0 - pad);
  const y1 = Math.min(h - 1, b.y1 + pad);
  let area = 0;
  let sx = 0;
  let sy = 0;
  let sw = 0;
  let lvl = 0;
  let bg = 0;
  for (let y = y0; y <= y1; y++)
    for (let x = x0; x <= x1; x++) {
      const i = y * w + x;
      const d = before.data[i] - after.data[i];
      if (d >= half && owner[i] === id) {
        area++;
        sx += d * x;
        sy += d * y;
        sw += d;
        lvl += before.data[i];
        bg += after.data[i];
      }
    }
  if (!area) return { x: b.x, y: b.y, diameter: 2 * Math.sqrt(b.area / Math.PI), level: 200, background: 60, confidence };
  const cx = sx / sw;
  const cy = sy / sw;
  // Diameter = widest extent of the bright region, in any direction. In low sun only a cap or a
  // crescent of the ball is lit, and a ball sitting down in the grass shows only its top: the
  // area would then understate its size, while the longest chord of what shows still spans it.
  let feret = 0;
  for (let k = 0; k < 8; k++) {
    const ang = (k * Math.PI) / 8;
    const ux = Math.cos(ang);
    const uy = Math.sin(ang);
    let lo = Infinity;
    let hi = -Infinity;
    for (let y = y0; y <= y1; y++)
      for (let x = x0; x <= x1; x++) {
        const i = y * w + x;
        if (owner[i] !== id || before.data[i] - after.data[i] < half) continue;
        const pr = x * ux + y * uy;
        if (pr < lo) lo = pr;
        if (pr > hi) hi = pr;
      }
    if (hi - lo + 1 > feret) feret = hi - lo + 1;
  }
  const byArea = 2 * Math.sqrt(area / Math.PI);
  const diameter = Math.max(byArea, Math.min(feret, byArea * 1.8));
  return { x: cx, y: cy, diameter, level: lvl / area, background: bg / area, confidence };
}

/**
 * Describes a ball the user pointed at, whatever it looks like: each reading of the picture is
 * tried, with the ball brighter and darker than the ground, and the one in which the spot under
 * the finger stands out most is kept.
 */
export function ballAtTap(planes: Record<Channel, Plane>, px: number, py: number, scale = 1): AddressBall {
  let best: AddressBall | null = null;
  let bestScore = -1;
  for (const channel of CHANNELS) {
    const plane = planes[channel];
    for (const sign of [1, -1] as const) {
      let view = plane;
      if (sign < 0) {
        const data = new Uint8Array(plane.data.length);
        for (let i = 0; i < data.length; i++) data[i] = 255 - plane.data[i];
        view = { w: plane.w, h: plane.h, data };
      }
      const b = ballAtPoint(view, px, py, scale);
      if (b.confidence <= 0) continue;
      // The usual case, a ball brighter than the turf in the white reading, wins a near tie.
      const score = (b.level - b.background) * (channel === 'white' ? 1.15 : 1) * (sign > 0 ? 1 : 0.85) * (b.diameter > 70 * scale ? 0.3 : 1);
      if (score > bestScore) {
        bestScore = score;
        best = sign > 0 ? { ...b, channel, sign } : { ...b, level: 255 - b.level, background: 255 - b.background, channel, sign };
      }
    }
  }
  return best ?? { ...ballAtPoint(planes.white, px, py, scale), channel: 'white', sign: 1 };
}

/** Describes a ball the user pointed at: snaps to the nearest bright disc around the tap. */
export function ballAtPoint(frame: Plane, px: number, py: number, scale = 1): AddressBall {
  const { w, h } = frame;
  const R = Math.round(40 * scale);
  const x0 = Math.max(0, Math.round(px) - R);
  const x1 = Math.min(w - 1, Math.round(px) + R);
  const y0 = Math.max(0, Math.round(py) - R);
  const y1 = Math.min(h - 1, Math.round(py) + R);
  // Local background = median of the window; ball = pixels well above it, connected to the brightest spot near the tap.
  const hist = new Uint32Array(256);
  let count = 0;
  for (let y = y0; y <= y1; y++)
    for (let x = x0; x <= x1; x++) {
      hist[frame.data[y * w + x]]++;
      count++;
    }
  let acc = 0;
  let med = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= count / 2) {
      med = v;
      break;
    }
  }
  let best = -1;
  let bx = Math.round(px);
  let by = Math.round(py);
  const r2 = (14 * scale) ** 2;
  for (let y = y0; y <= y1; y++)
    for (let x = x0; x <= x1; x++) {
      const dd = (x - px) ** 2 + (y - py) ** 2;
      if (dd > r2) continue;
      const v = frame.data[y * w + x] - dd * 0.02;
      if (v > best) {
        best = v;
        bx = x;
        by = y;
      }
    }
  const peak = frame.data[by * w + bx];
  const th = med + (peak - med) * 0.5;
  if (peak - med < 12) return { x: px, y: py, diameter: 10 * scale, level: peak, background: med, confidence: 0 };
  const ww = x1 - x0 + 1;
  const wh = y1 - y0 + 1;
  const mask = new Uint8Array(ww * wh);
  for (let y = 0; y < wh; y++)
    for (let x = 0; x < ww; x++) mask[y * ww + x] = frame.data[(y + y0) * w + x + x0] >= th ? 1 : 0;
  // Flood from the seed.
  const stack = [(by - y0) * ww + (bx - x0)];
  mask[stack[0]] = 2;
  let area = 0;
  let sx = 0;
  let sy = 0;
  let lvl = 0;
  while (stack.length) {
    const i = stack.pop() as number;
    const y = (i / ww) | 0;
    const x = i - y * ww;
    area++;
    sx += x;
    sy += y;
    lvl += frame.data[(y + y0) * w + x + x0];
    for (let yy = Math.max(0, y - 1); yy <= Math.min(wh - 1, y + 1); yy++)
      for (let xx = Math.max(0, x - 1); xx <= Math.min(ww - 1, x + 1); xx++) {
        const q = yy * ww + xx;
        if (mask[q] === 1) {
          mask[q] = 2;
          stack.push(q);
        }
      }
  }
  const diameter = Math.min(2 * R, 2 * Math.sqrt(area / Math.PI));
  return { x: x0 + sx / area, y: y0 + sy / area, diameter, level: lvl / area, background: med, confidence: 1 };
}

/** Mean whiteness over the ball disc: drops sharply at the frame where the ball leaves. */
export function ballSignal(frame: Plane, ball: AddressBall): number {
  const r = Math.max(1, ball.diameter * 0.35);
  const x0 = Math.max(0, Math.floor(ball.x - r));
  const x1 = Math.min(frame.w - 1, Math.ceil(ball.x + r));
  const y0 = Math.max(0, Math.floor(ball.y - r));
  const y1 = Math.min(frame.h - 1, Math.ceil(ball.y + r));
  let s = 0;
  let c = 0;
  for (let y = y0; y <= y1; y++)
    for (let x = x0; x <= x1; x++) {
      if ((x - ball.x) ** 2 + (y - ball.y) ** 2 > r * r) continue;
      s += frame.data[y * frame.w + x];
      c++;
    }
  return c ? s / c : 0;
}

/**
 * Index of the first frame in which the ball has left its spot. `signal[i]` is ballSignal for
 * frame i. Returns -1 when the ball never leaves.
 */
export function findImpactIndex(signal: number[], ball: AddressBall): number {
  const mid = ball.background + (ball.level - ball.background) * 0.5;
  const n = signal.length;
  const dir = ball.level >= ball.background ? 1 : -1;
  const present = signal.map((s) => dir * (s - mid) > 0);
  // The ball never comes back: impact is right after the last frame of a sustained presence.
  let last = -1;
  for (let i = 0; i < n; i++) {
    if (!present[i]) continue;
    // Require neighbours to agree so that a glint after impact is not mistaken for the ball.
    let agree = 0;
    let tot = 0;
    for (let k = Math.max(0, i - 3); k < i; k++) {
      tot++;
      if (present[k]) agree++;
    }
    if (tot === 0 || agree * 2 >= tot) last = i;
  }
  if (last < 0 || last >= n - 1) return -1;
  // Must stay gone for the rest of the window (allowing rare flickers).
  let back = 0;
  for (let i = last + 1; i < n; i++) if (present[i]) back++;
  if (back > Math.max(1, (n - last - 1) * 0.1)) return -1;
  return last + 1;
}

/**
 * Index of the first frame from which the spot stays empty, after having held the ball for a
 * while: `held` frames mostly with the ball, then `gone` frames mostly without. Unlike
 * findImpactIndex it does not mind what crosses the spot later on (a shadow, the club, a foot),
 * which matters for a dark ball, that many things resemble. Returns -1 when there is no such instant.
 */
export function findDeparture(signal: number[], ball: AddressBall, held: number, gone: number): number {
  const mid = ball.background + (ball.level - ball.background) * 0.5;
  const dir = ball.level >= ball.background ? 1 : -1;
  const n = signal.length;
  const acc = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) acc[i + 1] = acc[i] + (dir * (signal[i] - mid) > 0 ? 1 : 0);
  for (let i = held; i + gone <= n; i++) {
    if (dir * (signal[i] - mid) > 0 || dir * (signal[i - 1] - mid) <= 0) continue;
    const before = acc[i] - acc[i - held];
    const after = acc[i + gone] - acc[i];
    if (before >= 0.8 * held && after <= 0.12 * gone) return i;
  }
  return -1;
}

export interface MotionOptions {
  /** Temporal baselines in frames, ascending (e.g. [1, 3, 9]). */
  gaps: number[];
  maxCandidates: number;
  /** Largest blob area (px²) still considered a ball. */
  maxArea: number;
  /** Only rows above this are analysed (the ball never goes below its lie). */
  maxY: number;
  /** Image row of the horizon when known (ground parallax applies below it). */
  horizon?: number | null;
  threshold?: number;
}

interface Held {
  plane: Plane;
  t: number;
  /** Scene → frame motion measured by the stabiliser. */
  sim: Sim;
  /** 3×3 max / min envelopes, built on demand when the camera is not perfectly still. */
  hi: Uint8Array | null;
  lo: Uint8Array | null;
}

function envelope(src: Uint8Array, w: number, h: number, hi: Uint8Array, lo: Uint8Array, tmpHi: Uint8Array, tmpLo: Uint8Array): void {
  for (let y = 0; y < h; y++) {
    const o = y * w;
    for (let x = 0; x < w; x++) {
      const a = src[o + (x > 0 ? x - 1 : x)];
      const b = src[o + x];
      const c = src[o + (x < w - 1 ? x + 1 : x)];
      tmpHi[o + x] = a > b ? (a > c ? a : c) : b > c ? b : c;
      tmpLo[o + x] = a < b ? (a < c ? a : c) : b < c ? b : c;
    }
  }
  for (let y = 0; y < h; y++) {
    const o = y * w;
    const u = y > 0 ? o - w : o;
    const d = y < h - 1 ? o + w : o;
    for (let x = 0; x < w; x++) {
      const a = tmpHi[u + x];
      const b = tmpHi[o + x];
      const c = tmpHi[d + x];
      hi[o + x] = a > b ? (a > c ? a : c) : b > c ? b : c;
      const e = tmpLo[u + x];
      const f = tmpLo[o + x];
      const g = tmpLo[d + x];
      lo[o + x] = e < f ? (e < g ? e : g) : f < g ? f : g;
    }
  }
}

/**
 * Streaming detector of small moving objects. A pixel belongs to a moving object at frame i when
 * it differs, with the same sign, from both frame i-n and frame i+n. Two baselines are combined:
 * n = 1 catches the fast early flight, n = farGap catches the ball when it barely moves between
 * consecutive frames (far away, near the apex).
 *
 * Frames carry the image motion measured by the stabiliser. References are compared block by block
 * at the matching whole-pixel shift, and when the camera is hand-held the comparison is made against
 * the 3×3 min/max envelope of the reference so that sub-pixel jitter on textured ground does not
 * fire. Candidates are reported in scene coordinates (camera motion removed).
 */
export class MotionDetector {
  private ring: Held[] = [];
  private mask: Uint8Array | null = null;
  private signs: Int8Array | null = null;
  private tmpA: Uint8Array | null = null;
  private tmpB: Uint8Array | null = null;
  private thMap: Uint8Array | null = null;
  private noise = 0;
  private emitted = 0;
  private count = 0;
  private base = 0; // absolute index of ring[0]
  private pool: Uint8Array[] = [];
  /** Planes dropped from the ring, free for the caller to reuse. */
  recycled: Plane[] = [];

  constructor(private opts: MotionOptions) {}

  private get reach(): number {
    return this.opts.gaps[this.opts.gaps.length - 1];
  }

  /** Feeds a frame (the plane is retained). Returns candidates for frames that became computable. */
  push(frame: Plane, t: number, sim: Sim = IDENTITY): FrameCandidates[] {
    this.ring.push({ plane: frame, t, sim, hi: null, lo: null });
    this.count++;
    const out: FrameCandidates[] = [];
    while (this.emitted + this.reach < this.count) {
      out.push(this.compute(this.emitted));
      this.emitted++;
      this.trim();
    }
    return out;
  }

  /** Emits the remaining frames using whatever neighbours exist. */
  flush(): FrameCandidates[] {
    const out: FrameCandidates[] = [];
    while (this.emitted < this.count) {
      out.push(this.compute(this.emitted));
      this.emitted++;
    }
    return out;
  }

  private trim(): void {
    const keepFrom = this.emitted - this.reach;
    while (this.base < keepFrom) {
      const h = this.ring.shift() as Held;
      this.recycled.push(h.plane);
      if (h.hi) this.pool.push(h.hi);
      if (h.lo) this.pool.push(h.lo);
      this.base++;
    }
  }

  private at(abs: number): Held | null {
    const i = abs - this.base;
    return i >= 0 && i < this.ring.length ? this.ring[i] : null;
  }

  private withEnvelope(h: Held): Held {
    if (!h.hi || !h.lo) {
      const n = h.plane.data.length;
      const take = () => {
        const b = this.pool.pop();
        return b && b.length === n ? b : new Uint8Array(n);
      };
      h.hi = take();
      h.lo = take();
      if (!this.tmpA || this.tmpA.length !== n) {
        this.tmpA = new Uint8Array(n);
        this.tmpB = new Uint8Array(n);
      }
      envelope(h.plane.data, h.plane.w, h.plane.h, h.hi, h.lo, this.tmpA, this.tmpB as Uint8Array);
    }
    return h;
  }

  private estimateNoise(a: Plane, b: Plane): number {
    const hist = new Uint32Array(64);
    let c = 0;
    const n = a.data.length;
    for (let i = 0; i < n; i += 97) {
      const d = Math.abs(a.data[i] - b.data[i]);
      hist[d > 63 ? 63 : d]++;
      c++;
    }
    let acc = 0;
    for (let v = 0; v < 64; v++) {
      acc += hist[v];
      if (acc >= c / 2) return (v + 0.5) * 1.4826;
    }
    return 4;
  }

  private compute(abs: number): FrameCandidates {
    const curH = this.at(abs) as Held;
    const cur = curH.plane;
    const { w, h } = cur;
    const n = w * h;
    if (!this.mask || this.mask.length !== n) {
      this.mask = new Uint8Array(n);
      this.signs = new Int8Array(n);
    }
    const mask = this.mask;
    const signs = this.signs as Int8Array;
    const t = curH.t;
    const prev = this.at(abs - 1);
    if (!prev || !this.at(abs + 1)) return { t, cands: [], clutter: 0 };
    const inv = simInvert(curH.sim);
    const pt = { x: 0, y: 0 };
    const hz = this.opts.horizon ?? null;
    // maxY is given in scene coordinates; take the lowest image row it reaches in this frame.
    simApply(curH.sim, 0, this.opts.maxY, pt);
    let my = pt.y;
    simApply(curH.sim, w, this.opts.maxY, pt);
    my = Math.max(my, pt.y);
    const maxY = Math.max(1, Math.min(h, Math.round(my)));
    const nz = this.estimateNoise(cur, prev.plane);
    this.noise = this.noise ? this.noise * 0.9 + Math.min(nz, 12) * 0.1 : nz;
    const thGlobal = this.opts.threshold ?? Math.min(16, Math.max(5, Math.round(this.noise * 3.2)));
    mask.fill(0, 0, maxY * w);
    const c = cur.data;
    // Local threshold: low over smooth sky (a distant ball is only a few grey levels of contrast),
    // higher over texture, where shake and compression make every edge flicker.
    const B = 16;
    const bw = Math.ceil(w / B);
    const bh = Math.ceil(maxY / B);
    if (!this.thMap || this.thMap.length < bw * bh) this.thMap = new Uint8Array(bw * Math.ceil(h / B));
    const thMap = this.thMap;
    for (let by = 0; by < bh; by++) {
      const ya = by * B;
      const yb = Math.min(h - 1, ya + B);
      for (let bx = 0; bx < bw; bx++) {
        const xa = bx * B;
        const xb = Math.min(w - 1, xa + B);
        let g = 0;
        let cnt = 0;
        for (let y = ya; y < yb; y += 2) {
          const row = y * w;
          for (let x = xa; x < xb; x += 2) {
            const v = c[row + x];
            g += Math.abs(v - c[row + x + 1]) + Math.abs(v - c[row + x + w]);
            cnt += 2;
          }
        }
        const tex = cnt ? g / cnt : 0;
        thMap[by * bw + bx] = this.opts.threshold ?? Math.min(thGlobal + 4, Math.max(3, Math.round(2.2 + 1.1 * tex)));
      }
    }
    for (const gap of this.opts.gaps) {
      const ra = this.at(abs - gap);
      const rb = this.at(abs + gap);
      if (!ra || !rb) continue;
      // Motion from this frame to each reference: ref = M(cur). Evaluated per block.
      const side = (r: Held) => {
        const m = simCompose(r.sim, inv);
        // Largest displacement over the frame corners tells whether the pair is effectively still.
        let worst = 0;
        for (const [x, y] of [[0, 0], [w, 0], [0, h], [w, h]]) {
          simApply(m, x, y, pt);
          worst = Math.max(worst, Math.abs(pt.x - x), Math.abs(pt.y - y));
        }
        worst += (Math.abs(m.px) + Math.abs(m.py)) * h;
        if (worst < 0.2) return { hi: r.plane.data, lo: r.plane.data, m, still: true };
        const e = this.withEnvelope(r);
        return { hi: e.hi as Uint8Array, lo: e.lo as Uint8Array, m, still: false };
      };
      const A = side(ra);
      const Bs = side(rb);
      for (let by = 0; by < bh; by++) {
        const ya = by * B;
        const yb = Math.min(maxY, ya + B);
        for (let bx = 0; bx < bw; bx++) {
          const xa = bx * B;
          const xb = Math.min(w, xa + B);
          const mxc = (xa + xb) / 2;
          const myc = (ya + yb) / 2;
          let rows = 0;
          if (hz !== null) {
            // The horizon is a scene row: bring this block back to the scene to compare.
            simApply(inv, mxc, myc, pt);
            rows = Math.max(0, pt.y - hz);
          }
          let sA = 0;
          let sB = 0;
          if (!A.still) {
            simApply(A.m, mxc, myc, pt, rows);
            const ix = Math.round(pt.x - mxc);
            const iy = Math.round(pt.y - myc);
            if (xa + ix < 0 || xb + ix > w || ya + iy < 0 || yb + iy > h) continue;
            sA = iy * w + ix;
          }
          if (!Bs.still) {
            simApply(Bs.m, mxc, myc, pt, rows);
            const ix = Math.round(pt.x - mxc);
            const iy = Math.round(pt.y - myc);
            if (xa + ix < 0 || xb + ix > w || ya + iy < 0 || yb + iy > h) continue;
            sB = iy * w + ix;
          }
          const th = thMap[by * bw + bx];
          const hA = A.hi;
          const lA = A.lo;
          const hB = Bs.hi;
          const lB = Bs.lo;
          for (let y = ya; y < yb; y++) {
            const row = y * w;
            for (let x = xa; x < xb; x++) {
              const i = row + x;
              const v = c[i];
              let a = v - hA[i + sA];
              let b = v - hB[i + sB];
              let m = 0;
              let s = 0;
              if (a > th && b > th) {
                m = a < b ? a : b;
                s = 1;
              } else {
                a = lA[i + sA] - v;
                b = lB[i + sB] - v;
                if (a > th && b > th) {
                  m = a < b ? a : b;
                  s = -1;
                }
              }
              if (m > mask[i]) {
                mask[i] = m > 255 ? 255 : m;
                signs[i] = s;
              }
            }
          }
        }
      }
    }
    const cands: Candidate[] = [];
    let clutter = 0;
    components(mask, w, 0, maxY, this.opts.maxArea, (b) => {
      if (b.area < 0) return;
      clutter++;
      const sign = signs[Math.round(b.y) * w + Math.round(b.x)] || 1;
      simApply(inv, b.x, b.y, pt);
      cands.push({
        x: pt.x,
        y: pt.y,
        area: b.area,
        sum: b.sum,
        peak: b.peak,
        sign,
        level: c[Math.round(b.y) * w + Math.round(b.x)],
        bw: b.x1 - b.x0 + 1,
        bh: b.y1 - b.y0 + 1,
      });
    });
    return { t, cands: this.thin(cands, w, h), clutter };
  }

  /**
   * Keeps the strongest candidates of each image region rather than of the whole frame, so that a
   * faint ball in the sky is never crowded out by flickering turf or foliage elsewhere.
   */
  private thin(cands: Candidate[], w: number, h: number): Candidate[] {
    if (cands.length <= this.opts.maxCandidates) return cands;
    const cell = Math.max(24, Math.round(Math.max(w, h) / 14));
    const cols = Math.ceil(w / cell) + 2;
    const perCell = Math.max(3, Math.floor(this.opts.maxCandidates / (Math.ceil(w / cell) * Math.ceil(h / cell))));
    const counts = new Map<number, number>();
    cands.sort((p, q) => q.sum - p.sum);
    const out: Candidate[] = [];
    for (const c of cands) {
      const key = (Math.floor(c.y / cell) + 1) * cols + Math.floor(c.x / cell) + 1;
      const n = counts.get(key) ?? 0;
      if (n >= perCell) continue;
      counts.set(key, n + 1);
      out.push(c);
    }
    return out;
  }
}

/**
 * Locates the swing in a clip from coarse frame-to-frame motion: returns the time at which the
 * motion energy, smoothed over ~0.2 s, peaks.
 */
export function findSwingPeak(times: number[], energy: number[]): number {
  const n = times.length;
  if (n === 0) return 0;
  let best = 0;
  let bestV = -1;
  let lo = 0;
  let hi = 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    while (hi < n && times[hi] <= times[i] + 0.1) sum += energy[hi++];
    while (times[lo] < times[i] - 0.1) sum -= energy[lo++];
    const v = sum / (hi - lo);
    if (v > bestV) {
      bestV = v;
      best = i;
    }
  }
  return times[best];
}

/** Fraction of pixels that changed noticeably between two small planes. */
export function motionEnergy(a: Plane, b: Plane): number {
  let c = 0;
  const n = a.data.length;
  for (let i = 0; i < n; i++) if (Math.abs(a.data[i] - b.data[i]) > 14) c++;
  return c / n;
}
