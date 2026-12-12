/** Small dense Levenberg–Marquardt solver with numerical Jacobian and box constraints. */

export interface LMOptions {
  steps: number[];
  lower: number[];
  upper: number[];
  maxIter?: number;
}

export interface LMResult {
  x: number[];
  cost: number;
  iterations: number;
}

function clampAll(x: number[], lo: number[], hi: number[]): number[] {
  return x.map((v, i) => Math.min(hi[i], Math.max(lo[i], v)));
}

function sumSq(r: Float64Array): number {
  let s = 0;
  for (let i = 0; i < r.length; i++) s += r[i] * r[i];
  return s;
}

/** Solves A·x = b in place for a small symmetric positive-definite system (Gaussian elimination). */
function solve(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let piv = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-14) return null;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k];
    x[r] = s / M[r][r];
  }
  return x;
}

export function levenbergMarquardt(
  residuals: (x: number[]) => Float64Array,
  x0: number[],
  opts: LMOptions,
): LMResult {
  const n = x0.length;
  const maxIter = opts.maxIter ?? 40;
  let x = clampAll(x0, opts.lower, opts.upper);
  let r = residuals(x);
  let cost = sumSq(r);
  let lambda = 1e-2;
  let it = 0;
  for (; it < maxIter; it++) {
    const m = r.length;
    // Numerical Jacobian (forward differences, flipped at the upper bound).
    const J: Float64Array[] = [];
    for (let j = 0; j < n; j++) {
      const xp = x.slice();
      let h = opts.steps[j];
      if (xp[j] + h > opts.upper[j]) h = -h;
      xp[j] += h;
      const rp = residuals(xp);
      const col = new Float64Array(m);
      for (let i = 0; i < m; i++) col[i] = (rp[i] - r[i]) / h;
      J.push(col);
    }
    const JtJ: number[][] = [];
    const Jtr: number[] = [];
    for (let a = 0; a < n; a++) {
      JtJ.push(new Array<number>(n).fill(0));
      let s = 0;
      for (let i = 0; i < m; i++) s += J[a][i] * r[i];
      Jtr.push(-s);
    }
    for (let a = 0; a < n; a++)
      for (let b = a; b < n; b++) {
        let s = 0;
        for (let i = 0; i < m; i++) s += J[a][i] * J[b][i];
        JtJ[a][b] = s;
        JtJ[b][a] = s;
      }
    let improved = false;
    for (let tries = 0; tries < 8; tries++) {
      const A = JtJ.map((row, a) => row.map((v, b) => (a === b ? v * (1 + lambda) + 1e-12 : v)));
      const dx = solve(A, Jtr);
      if (!dx) {
        lambda *= 10;
        continue;
      }
      const xn = clampAll(
        x.map((v, i) => v + dx[i]),
        opts.lower,
        opts.upper,
      );
      const rn = residuals(xn);
      const cn = sumSq(rn);
      if (cn < cost) {
        const rel = (cost - cn) / Math.max(cost, 1e-12);
        x = xn;
        r = rn;
        cost = cn;
        lambda = Math.max(1e-7, lambda * 0.3);
        improved = true;
        if (rel < 1e-7) it = maxIter;
        break;
      }
      lambda *= 10;
    }
    if (!improved) break;
  }
  return { x, cost, iterations: it };
}
