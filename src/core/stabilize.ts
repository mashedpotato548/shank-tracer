/**
 * Global image motion between frames (hand-held camera). Textured blocks of a key frame are
 * searched in each new frame; the median displacement is robust to the golfer moving.
 */
import { defaultFocal } from './camera';
import type { Plane } from './detect';

/**
 * Image motion of a hand-held camera, scene → frame.
 *
 * Turning the phone (shake, or a pan to follow the ball) moves the picture by a homography
 * K·R·K⁻¹: near the centre it looks like a slide and a roll, but towards the edges the picture
 * stretches, and over a pan of a few hundred pixels that stretch reaches tens of pixels. `m` is
 * that 3×3 matrix, row-major.
 *
 * A small sideways or vertical movement of the phone adds parallax: near things shift more than
 * far ones. For the ground that shift grows linearly with the distance below the horizon, hence
 * the extra (px, py) per row; an object at depth Z gets (px, py)·f·h/Z (see `depthRows`).
 */
export interface Sim {
  m: readonly number[];
  px: number;
  py: number;
}

export const IDENTITY: Sim = { m: [1, 0, 0, 0, 1, 0, 0, 0, 1], px: 0, py: 0 };

/** Far-field motion (no parallax): what the sky, the horizon and a distant ball follow. */
export function simApply(s: Sim, x: number, y: number, out: { x: number; y: number }, rows = 0): void {
  const m = s.m;
  const w = m[6] * x + m[7] * y + m[8];
  out.x = (m[0] * x + m[1] * y + m[2]) / w + s.px * rows;
  out.y = (m[3] * x + m[4] * y + m[5]) / w + s.py * rows;
}

function mul3(a: readonly number[], b: readonly number[]): number[] {
  const o = new Array<number>(9);
  for (let r = 0; r < 3; r++)
    for (let c = 0; c < 3; c++) o[r * 3 + c] = a[r * 3] * b[c] + a[r * 3 + 1] * b[3 + c] + a[r * 3 + 2] * b[6 + c];
  return o;
}

function norm3(m: number[]): number[] {
  const k = m[8];
  return Math.abs(k) > 1e-12 ? m.map((v) => v / k) : m;
}

export function simInvert(s: Sim): Sim {
  const [a, b, c, d, e, f, g, h, i] = s.m;
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-12) return IDENTITY;
  // Parallax is tiny and simply changes sign.
  return {
    m: norm3([A, -(b * i - c * h), b * f - c * e, B, a * i - c * g, -(a * f - c * d), C, -(a * h - b * g), a * e - b * d].map((v) => v / det)),
    px: -s.px,
    py: -s.py,
  };
}

/** p ↦ outer(inner(p)). */
export function simCompose(outer: Sim, inner: Sim): Sim {
  return { m: norm3(mul3(outer.m, inner.m)), px: outer.px + inner.px, py: outer.py + inner.py };
}

/** Homography of a camera turned by the rotation vector (wx, wy, wz): K·R·K⁻¹. */
function turn(wx: number, wy: number, wz: number, f: number, cx: number, cy: number): number[] {
  const th = Math.hypot(wx, wy, wz);
  let R: number[];
  if (th < 1e-12) R = [1, -wz, wy, wz, 1, -wx, -wy, wx, 1];
  else {
    const x = wx / th;
    const y = wy / th;
    const z = wz / th;
    const c = Math.cos(th);
    const s = Math.sin(th);
    const t = 1 - c;
    R = [c + x * x * t, x * y * t - z * s, x * z * t + y * s, y * x * t + z * s, c + y * y * t, y * z * t - x * s, z * x * t - y * s, z * y * t + x * s, c + z * z * t];
  }
  const K = [f, 0, cx, 0, f, cy, 0, 0, 1];
  const Ki = [1 / f, 0, -cx / f, 0, 1 / f, -cy / f, 0, 0, 1];
  return mul3(mul3(K, R), Ki);
}

/** Solves a small dense linear system; returns null when singular. */
function solve(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-12) return null;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let v = M[r][n];
    for (let k = r + 1; k < n; k++) v -= M[r][k] * x[k];
    x[r] = v / M[r][r];
  }
  return x;
}

interface Block {
  x: number;
  y: number;
  /** Rows below the horizon, in scene coordinates (0 at and above it). */
  rows: number;
  /**
   * Well above the horizon. What stands that tall in the picture is often close (the canopy of a
   * tree by the tee, the golfer): it shifts with every step of the camera, unlike the skyline, and
   * is only used when nothing better is in view.
   */
  high: boolean;
  /** Scene cell the block sits in (see `heat`). */
  cell: number;
  /** Seen moving on its own since the key frame: no longer trusted. */
  bad: boolean;
  data: Uint8Array;
}

const N = 16; // samples per block side

export class Stabilizer {
  private blocks: Block[] = [];
  /** Scene → key frame. */
  private base: Sim = IDENTITY;
  /** Key frame → latest frame. */
  private last: Sim = IDENTITY;
  private sinceKey = 0;
  private step = 1;
  private started = false;
  private long = 1;
  private f = 1;
  private cx = 0;
  private cy = 0;
  /** Roll of `last` relative to the key frame (radians). */
  private roll = 0;
  private frame = 0;
  /**
   * Parts of the scene seen moving on their own (the golfer, the club, a shadow), as cell → frame
   * number until which no block is taken there.
   */
  private heat = new Map<number, number>();
  /** True once any frame moved by more than a small fraction of a pixel. */
  moved = false;

  /**
   * @param horizon image row of the horizon, when known: enables the parallax term.
   * @param focal focal length in pixels of the frames pushed (a typical phone lens when omitted).
   */
  constructor(
    private horizon: number | null = null,
    private focal?: number,
  ) {}

  /** Motion of the scene in this frame relative to the first frame pushed (scene → frame). */
  push(p: Plane): Sim {
    if (!this.started) {
      this.started = true;
      this.long = Math.max(p.w, p.h);
      this.step = Math.max(1, Math.round(this.long / 960));
      this.f = this.focal ?? defaultFocal(this.long);
      this.cx = p.w / 2;
      this.cy = p.h / 2;
      this.key(p);
      this.sinceKey = 1;
      return IDENTITY;
    }
    this.frame++;
    const roll0 = this.roll;
    let rel = this.match(p, this.last, 4);
    if (!rel) {
      this.roll = roll0;
      rel = this.match(p, this.last, 14);
      if (!rel) {
        this.roll = roll0;
        rel = this.last;
      }
    }
    this.last = rel;
    const out = simCompose(rel, this.base);
    const c = { x: 0, y: 0 };
    const shift = (s: Sim, x: number, y: number) => {
      simApply(s, x, y, c);
      return Math.hypot(c.x - x, c.y - y);
    };
    if (shift(out, this.cx, this.cy) > 0.15 || shift(out, 0, 0) > 0.3) this.moved = true;
    this.sinceKey++;
    if (this.sinceKey > 24 || shift(rel, this.cx, this.cy) > 48 * this.step || Math.abs(this.roll) * this.long > 10) {
      // Re-key on this frame.
      this.base = out;
      this.last = IDENTITY;
      this.roll = 0;
      this.key(p);
      this.sinceKey = 1;
    }
    return out;
  }

  private key(p: Plane): void {
    const s = this.step;
    const size = N * s;
    const cols = Math.max(2, Math.floor(p.w / (size * 1.5)));
    const rows = Math.max(2, Math.floor(p.h / (size * 1.5)));
    const cand: { b: Block; e: number }[] = [];
    const margin = 16 * s;
    // The horizon is known in scene coordinates; after a pan it sits elsewhere in this frame.
    const back = simInvert(this.base);
    const sc = { x: 0, y: 0 };
    const hz = this.horizon;
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) {
        const x = Math.round(margin + ((p.w - 2 * margin - size) * (c + 0.5)) / cols);
        const y = Math.round(margin + ((p.h - 2 * margin - size) * (r + 0.5)) / rows);
        if (x < margin || y < margin || x + size > p.w - margin || y + size > p.h - margin) continue;
        const data = new Uint8Array(N * N);
        let e = 0;
        for (let j = 0; j < N; j++)
          for (let i = 0; i < N; i++) {
            const v = p.data[(y + j * s) * p.w + x + i * s];
            data[j * N + i] = v;
            if (i > 0) e += Math.abs(v - data[j * N + i - 1]);
            if (j > 0) e += Math.abs(v - data[(j - 1) * N + i]);
          }
        // Textured blocks only: flat sky cannot be matched.
        if (e <= N * N * 2 * 3) continue;
        simApply(back, x + size / 2, y + size / 2, sc);
        const below = hz === null ? 0 : Math.max(0, sc.y - hz);
        const cell = this.cell(sc.x, sc.y);
        if ((this.heat.get(cell) ?? 0) > this.frame) continue;
        cand.push({ b: { x, y, rows: below, high: hz !== null && sc.y < hz - 0.06 * this.long, cell, bad: false, data }, e });
      }
    cand.sort((a, b) => b.e - a.e);
    // The strongest blocks, spread across the width.
    const pick = (list: { b: Block; e: number }[], quota: number): Block[] => {
      const perCol = new Array<number>(6).fill(0);
      const cap = Math.ceil(quota / 3);
      const out: Block[] = [];
      for (const c of list) {
        const col = Math.min(5, Math.floor((c.b.x * 6) / p.w));
        if (perCol[col] >= cap) continue;
        perCol[col]++;
        out.push(c.b);
        if (out.length >= quota) break;
      }
      return out;
    };
    if (hz === null) this.blocks = pick(cand, 48);
    else {
      // The skyline and the ground each get a quota: together they tell a turn of the camera from
      // a step sideways.
      const sky = pick(cand.filter((c) => !c.b.high && c.b.rows <= 0.01 * this.long), 20);
      const ground = pick(cand.filter((c) => c.b.rows > 0.01 * this.long), 36);
      const high = pick(cand.filter((c) => c.b.high), Math.max(0, 48 - sky.length - ground.length));
      this.blocks = [...sky, ...ground, ...high];
    }
  }

  private cell(x: number, y: number): number {
    const g = 24 * this.step;
    return (Math.floor(y / g) + 512) * 4096 + Math.floor(x / g) + 512;
  }

  private match(p: Plane, guess: Sim, radius: number): Sim | null {
    if (this.blocks.length < 4) return guess;
    const s = this.step;
    const R = radius;
    const D = 2 * R + 1;
    const half = (N * s) / 2;
    const qx: number[] = [];
    const qy: number[] = [];
    const mx: number[] = [];
    const my: number[] = [];
    const qr: number[] = [];
    const qf: boolean[] = [];
    const qb: Block[] = [];
    const lost: Block[] = [];
    let edge = 0;
    const g = { x: 0, y: 0 };
    for (const b of this.blocks) {
      if (b.bad) continue;
      // Predicted position of the block (by its centre) under the previous motion.
      simApply(guess, b.x + half, b.y + half, g, b.rows);
      const gx = Math.round(g.x - half - b.x);
      const gy = Math.round(g.y - half - b.y);
      const x0 = b.x + gx;
      const y0 = b.y + gy;
      if (x0 - R * s - 2 < 0 || y0 - R * s - 2 < 0 || x0 + (N + R) * s + 2 >= p.w || y0 + (N + R) * s + 2 >= p.h) continue;
      const full = (dx: number, dy: number, stop: number): number => {
        let acc = 0;
        const ox = x0 + dx * s;
        const oy = y0 + dy * s;
        for (let j = 0; j < N; j++) {
          const row = (oy + j * s) * p.w + ox;
          const bj = j * N;
          for (let i = 0; i < N; i++) {
            const d = p.data[row + i * s] - b.data[bj + i];
            acc += d < 0 ? -d : d;
          }
          if (acc >= stop) return acc;
        }
        return acc;
      };
      let best = Infinity;
      let bi = 0;
      for (let dy = -R; dy <= R; dy++)
        for (let dx = -R; dx <= R; dx++) {
          const acc = full(dx, dy, best);
          if (acc < best) {
            best = acc;
            bi = (dy + R) * D + dx + R;
          }
        }
      const by = Math.floor(bi / D);
      const bx = bi - by * D;
      if (bx === 0 || by === 0 || bx === D - 1 || by === D - 1) {
        edge++;
        lost.push(b);
        continue;
      }
      // Refine to the pixel, then below it, on squared differences: their minimum is a parabola,
      // where absolute differences would pull the estimate towards whole steps and, hop after hop
      // along a pan, add up to a drift.
      const ssd = (ox: number, oy: number): number => {
        let acc = 0;
        for (let j = 0; j < N; j++) {
          const row = (y0 + oy + j * s) * p.w + x0 + ox;
          const bj = j * N;
          for (let i = 0; i < N; i++) {
            const d = p.data[row + i * s] - b.data[bj + i];
            acc += d * d;
          }
        }
        return acc;
      };
      let ox = (bx - R) * s;
      let oy = (by - R) * s;
      let m0 = ssd(ox, oy);
      if (s > 1) {
        let bo = ox;
        let bp = oy;
        for (let j = -1; j <= 1; j++)
          for (let i = -1; i <= 1; i++) {
            if (!i && !j) continue;
            const v = ssd(ox + i, oy + j);
            if (v < m0) {
              m0 = v;
              bo = ox + i;
              bp = oy + j;
            }
          }
        ox = bo;
        oy = bp;
      }
      const l = ssd(ox - 1, oy);
      const r = ssd(ox + 1, oy);
      const u = ssd(ox, oy - 1);
      const d = ssd(ox, oy + 1);
      const sub = (a: number, m: number, z: number) => {
        const den = a - 2 * m + z;
        return den > 1e-9 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - z)) / den)) : 0;
      };
      qx.push(b.x + half);
      qy.push(b.y + half);
      mx.push(b.x + half + gx + ox + sub(l, m0, r));
      my.push(b.y + half + gy + oy + sub(u, m0, d));
      qr.push(b.rows);
      qf.push(b.high);
      qb.push(b);
    }
    const n = qx.length;
    if (n < 4) return edge > 2 ? null : guess;
    if (edge > n) return null;
    // Robust fit of the camera rotation and of the ground parallax, by Gauss-Newton steps from the
    // guess. Blocks that disagree (the golfer, moving shadows) are dropped iteratively.
    const hz = this.horizon;
    const { f, cx, cy } = this;
    let sim: Sim = guess;
    let roll = this.roll;
    const o = { x: 0, y: 0 };
    const res = new Array<number>(n).fill(0);
    const residuals = (pool: boolean[]): number => {
      const list: number[] = [];
      for (let i = 0; i < n; i++) {
        simApply(sim, qx[i], qy[i], o, qr[i]);
        res[i] = Math.hypot(o.x - mx[i], o.y - my[i]);
        if (pool[i]) list.push(res[i]);
      }
      list.sort((u, v) => u - v);
      return list.length ? list[list.length >> 1] : 0;
    };
    const refine = (pool: boolean[], parFree: boolean): void => {
      const np = parFree ? 5 : 3;
      for (let it = 0; it < 6; it++) {
        // Every block votes with a weight that falls off with its disagreement: what moves on its
        // own (the golfer swaying, a shadow) fades out long before it is plainly an outlier.
        const med = residuals(pool);
        const c = Math.max(0.3 * s, 1.5 * med);
        // Unknowns: a small extra turn (wx, wy, wz) of the camera and a change of parallax (sx, sy).
        const AtA: number[][] = Array.from({ length: np }, () => new Array<number>(np).fill(0));
        const Atb = new Array<number>(np).fill(0);
        let k = 0;
        let sw = 0;
        const add = (row: number[], v: number, wt: number) => {
          for (let i = 0; i < np; i++) {
            Atb[i] += wt * row[i] * v;
            for (let j = 0; j < np; j++) AtA[i][j] += wt * row[i] * row[j];
          }
        };
        for (let i = 0; i < n; i++) {
          if (!pool[i] || res[i] > 4 * c) continue;
          const wt = 1 / (1 + (res[i] / c) ** 2) ** 2;
          k++;
          sw += wt;
          const g = qr[i];
          simApply(sim, qx[i], qy[i], o);
          const X = (o.x - cx) / f;
          const Y = (o.y - cy) / f;
          const rx = mx[i] - o.x - sim.px * g;
          const ry = my[i] - o.y - sim.py * g;
          const jx = [-f * X * Y, f * (1 + X * X), -f * Y];
          const jy = [-f * (1 + Y * Y), f * X * Y, f * X];
          add(parFree ? [...jx, g, 0] : jx, rx, wt);
          add(parFree ? [...jy, 0, g] : jy, ry, wt);
        }
        if (k < 4) break;
        // Ridge terms: do not invent roll or parallax from blocks too clustered to measure them.
        const lr = sw * (0.03 * this.long) ** 2;
        AtA[2][2] += lr;
        Atb[2] -= lr * roll;
        if (parFree) {
          const lp = sw * (0.05 * this.long) ** 2;
          AtA[3][3] += lp;
          Atb[3] -= lp * sim.px;
          AtA[4][4] += lp;
          Atb[4] -= lp * sim.py;
        }
        const x = solve(AtA, Atb);
        if (!x) break;
        sim = {
          m: norm3(mul3(turn(x[0], x[1], x[2], f, cx, cy), sim.m)),
          px: sim.px + (parFree ? x[3] : 0),
          py: sim.py + (parFree ? x[4] : 0),
        };
        roll += x[2];
      }
    };
    let pool = qx.map(() => true);
    if (hz === null) refine(pool, false);
    else {
      const low = qf.map((v) => !v);
      if (low.filter(Boolean).length >= 10) pool = low;
      refine(pool, true);
    }
    // Remember what moved against a clear consensus, so that it is not picked up again.
    const med = residuals(pool);
    const lim = Math.max(0.6 * s, 2.5 * med);
    let total = 0;
    let agree = 0;
    for (let i = 0; i < n; i++)
      if (pool[i]) {
        total++;
        if (res[i] <= lim) agree++;
      }
    if (agree >= 0.6 * total && edge <= n / 3) {
      const until = this.frame + 150;
      const flag = (b: Block) => {
        b.bad = true;
        const cy0 = Math.floor(b.cell / 4096);
        const cx0 = b.cell - cy0 * 4096;
        for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) this.heat.set((cy0 + j) * 4096 + cx0 + i, until);
      };
      for (let i = 0; i < n; i++) if (pool[i] && res[i] > 2 * lim) flag(qb[i]);
      for (const b of lost) flag(b);
    }
    this.roll = roll;
    return sim;
  }
}
