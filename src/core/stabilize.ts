/**
 * Global image motion between frames (hand-held camera). Textured blocks of a key frame are
 * searched in each new frame; the median displacement is robust to the golfer moving.
 */
import type { Plane } from './detect';

/**
 * Image motion of a hand-held camera, scene → frame.
 *
 * Rotation of the phone moves the whole picture rigidly:
 *   xf = a·xs − b·ys + tx,  yf = b·xs + a·ys + ty   (a = cos, b = sin).
 * A small sideways or vertical movement of the phone adds parallax: near things shift more than
 * far ones. For the ground that shift grows linearly with the distance below the horizon, hence
 * the extra (px, py) per row; an object at depth Z gets (px, py)·f·h/Z (see `depthRows`).
 */
export interface Sim {
  a: number;
  b: number;
  tx: number;
  ty: number;
  px: number;
  py: number;
}

export const IDENTITY: Sim = { a: 1, b: 0, tx: 0, ty: 0, px: 0, py: 0 };

/** Far-field motion (no parallax): what the sky, the horizon and a distant ball follow. */
export function simApply(s: Sim, x: number, y: number, out: { x: number; y: number }, rows = 0): void {
  out.x = s.a * x - s.b * y + s.tx + s.px * rows;
  out.y = s.b * x + s.a * y + s.ty + s.py * rows;
}

export function simInvert(s: Sim): Sim {
  // Inverse rotation, then un-translate. Parallax is tiny and simply changes sign.
  return { a: s.a, b: -s.b, tx: -(s.a * s.tx + s.b * s.ty), ty: -(-s.b * s.tx + s.a * s.ty), px: -s.px, py: -s.py };
}

/** p ↦ outer(inner(p)). */
export function simCompose(outer: Sim, inner: Sim): Sim {
  return {
    a: outer.a * inner.a - outer.b * inner.b,
    b: outer.b * inner.a + outer.a * inner.b,
    tx: outer.a * inner.tx - outer.b * inner.ty + outer.tx,
    ty: outer.b * inner.tx + outer.a * inner.ty + outer.ty,
    px: outer.px + inner.px,
    py: outer.py + inner.py,
  };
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
  /** True once any frame moved by more than a small fraction of a pixel. */
  moved = false;

  /** @param horizon image row of the horizon, when known: enables the parallax term. */
  constructor(private horizon: number | null = null) {}

  /** Motion of the scene in this frame relative to the first frame pushed (scene → frame). */
  push(p: Plane): Sim {
    if (!this.started) {
      this.started = true;
      this.long = Math.max(p.w, p.h);
      this.step = Math.max(1, Math.round(this.long / 960));
      this.key(p);
      this.sinceKey = 1;
      return IDENTITY;
    }
    let rel = this.match(p, this.last, 4);
    if (!rel) rel = this.match(p, this.last, 14) ?? this.last;
    this.last = rel;
    const out = simCompose(rel, this.base);
    if (Math.abs(out.tx) > 0.15 || Math.abs(out.ty) > 0.15 || Math.abs(out.b) * this.long > 0.3) this.moved = true;
    this.sinceKey++;
    if (this.sinceKey > 24 || Math.hypot(rel.tx, rel.ty) > 10 * this.step || Math.abs(rel.b) * this.long > 10) {
      // Re-key on this frame.
      this.base = out;
      this.last = IDENTITY;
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
        cand.push({ b: { x, y, data }, e });
      }
    cand.sort((a, b) => b.e - a.e);
    // Textured blocks only: flat sky cannot be matched.
    this.blocks = cand.filter((c) => c.e > N * N * 2 * 3).slice(0, 48).map((c) => c.b);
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
    let edge = 0;
    const g = { x: 0, y: 0 };
    for (const b of this.blocks) {
      // Predicted position of the block (by its centre) under the previous motion.
      simApply(guess, b.x + half, b.y + half, g, this.horizon === null ? 0 : Math.max(0, b.y + half - this.horizon));
      const gx = Math.round(g.x - half - b.x);
      const gy = Math.round(g.y - half - b.y);
      const x0 = b.x + gx;
      const y0 = b.y + gy;
      if (x0 - R * s < 0 || y0 - R * s < 0 || x0 + (N + R) * s >= p.w || y0 + (N + R) * s >= p.h) continue;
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
        continue;
      }
      const cx = bx - R;
      const cy = by - R;
      const l = full(cx - 1, cy, Infinity);
      const r = full(cx + 1, cy, Infinity);
      const u = full(cx, cy - 1, Infinity);
      const d = full(cx, cy + 1, Infinity);
      const sub = (a: number, m: number, z: number) => {
        const den = a - 2 * m + z;
        return den > 1e-9 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - z)) / den)) : 0;
      };
      qx.push(b.x + half);
      qy.push(b.y + half);
      mx.push(b.x + half + gx + (cx + sub(l, best, r)) * s);
      my.push(b.y + half + gy + (cy + sub(u, best, d)) * s);
    }
    const n = qx.length;
    if (n < 4) return edge > 2 ? null : guess;
    if (edge > n) return null;
    // Robust fit of rotation + translation (+ ground parallax), linearised around the image centre.
    // Blocks that disagree (the golfer, moving shadows) are dropped iteratively.
    const cxm = p.w / 2;
    const cym = p.h / 2;
    const hz = this.horizon;
    const np = hz === null ? 3 : 5;
    let use = qx.map(() => true);
    let sim: Sim = guess;
    const o = { x: 0, y: 0 };
    const rowsOf = (y: number) => (hz === null ? 0 : Math.max(0, y - hz));
    for (let it = 0; it < 4; it++) {
      // Unknowns: tx, ty, θ, (sx, sy). dx = tx − θ·(y−cy) + sx·g ; dy = ty + θ·(x−cx) + sy·g
      const AtA: number[][] = Array.from({ length: np }, () => new Array<number>(np).fill(0));
      const Atb = new Array<number>(np).fill(0);
      let k = 0;
      const add = (row: number[], v: number) => {
        for (let i = 0; i < np; i++) {
          Atb[i] += row[i] * v;
          for (let j = 0; j < np; j++) AtA[i][j] += row[i] * row[j];
        }
      };
      for (let i = 0; i < n; i++) {
        if (!use[i]) continue;
        k++;
        const g = rowsOf(qy[i]);
        add(np === 5 ? [1, 0, -(qy[i] - cym), g, 0] : [1, 0, -(qy[i] - cym)], mx[i] - qx[i]);
        add(np === 5 ? [0, 1, qx[i] - cxm, 0, g] : [0, 1, qx[i] - cxm], my[i] - qy[i]);
      }
      if (k < 4) break;
      // Ridge terms: do not invent rotation or parallax from blocks too clustered to measure them.
      AtA[2][2] += k * (0.03 * this.long) ** 2;
      if (np === 5) {
        AtA[3][3] += k * (0.05 * this.long) ** 2;
        AtA[4][4] += k * (0.05 * this.long) ** 2;
      }
      const x = solve(AtA, Atb);
      if (!x) break;
      const a = Math.cos(x[2]);
      const b = Math.sin(x[2]);
      // Rotation about the image centre, then translation.
      sim = {
        a,
        b,
        tx: cxm - (a * cxm - b * cym) + x[0],
        ty: cym - (b * cxm + a * cym) + x[1],
        px: np === 5 ? x[3] : 0,
        py: np === 5 ? x[4] : 0,
      };
      const res: number[] = [];
      for (let i = 0; i < n; i++) {
        simApply(sim, qx[i], qy[i], o, rowsOf(qy[i]));
        res.push(Math.hypot(o.x - mx[i], o.y - my[i]));
      }
      const sorted = res.filter((_, i) => use[i]).sort((u, v) => u - v);
      const lim = Math.max(0.6 * s, 2.5 * sorted[sorted.length >> 1]);
      use = res.map((v) => v <= lim);
    }
    return sim;
  }
}
