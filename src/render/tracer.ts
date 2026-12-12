/** Draws the shot tracer over a video frame. Shared by the on-screen player and the exporter. */
import type { Analysis } from '../core/analyze';
import type { TracePath } from '../core/tracer';

export interface TracerStyle {
  /** CSS colour of the line. */
  color: string;
  /** Line width as a fraction of the frame's short side. */
  weight: number;
}

export const TRACER_COLORS: { name: string; value: string }[] = [
  { name: 'Or', value: '#F2D488' },
  { name: 'Ivoire', value: '#FFF9EC' },
  { name: 'Carmin', value: '#F0473F' },
  { name: 'Glacier', value: '#8ED8FF' },
  { name: 'Menthe', value: '#86F5B5' },
];

export const DEFAULT_STYLE: TracerStyle = { color: TRACER_COLORS[0].value, weight: 0.0052 };

type Shake = Analysis['shake'];

/** Index of the stabilisation sample closest to time t (the arrays are sorted by time). */
function shakeIndex(sh: Shake, t: number): number {
  const n = sh.t.length;
  if (n === 0) return -1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sh.t[mid] < t) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(sh.t[lo - 1] - t) < Math.abs(sh.t[lo] - t)) lo--;
  return lo;
}

/**
 * Draws the tracer as it stands at video time `t`: the line runs from the lie to where the ball is
 * at that instant, so its tip travels at the ball's own speed.
 *
 * (aw, ah) is the size of the frames the analysis ran on; (dx, dy, dw, dh) is where the video frame
 * sits in the canvas.
 */
export function drawTracer(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  path: TracePath,
  shake: Shake,
  aw: number,
  ah: number,
  t: number,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  style: TracerStyle = DEFAULT_STYLE,
): void {
  if (t < path.t0) return;
  const n = path.xs.length;
  const f = Math.min(n - 1, (t - path.t0) / path.step);
  const last = Math.floor(f);
  const frac = f - last;
  // Camera motion of this frame relative to the scene the path lives in.
  const si = shake.moved ? shakeIndex(shake, t) : -1;
  const o = si >= 0 ? si * 9 : -1;
  const m = shake.m;
  const px = si >= 0 ? shake.px[si] : 0;
  const py = si >= 0 ? shake.py[si] : 0;
  const sx = dw / aw;
  const sy = dh / ah;
  const X = (i: number) => {
    const x = path.xs[i] * aw;
    const y = path.ys[i] * ah;
    if (o < 0) return dx + x * sx;
    const w = m[o + 6] * x + m[o + 7] * y + m[o + 8];
    return dx + ((m[o] * x + m[o + 1] * y + m[o + 2]) / w + px * path.rows[i]) * sx;
  };
  const Y = (i: number) => {
    const x = path.xs[i] * aw;
    const y = path.ys[i] * ah;
    if (o < 0) return dy + y * sy;
    const w = m[o + 6] * x + m[o + 7] * y + m[o + 8];
    return dy + ((m[o + 3] * x + m[o + 4] * y + m[o + 5]) / w + py * path.rows[i]) * sy;
  };

  ctx.save();
  ctx.beginPath();
  ctx.rect(dx, dy, dw, dh);
  ctx.clip();
  const trace = () => {
    ctx.beginPath();
    let pen = false;
    for (let i = 0; i <= last; i++) {
      const x = X(i);
      const y = Y(i);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        pen = false;
        continue;
      }
      if (pen) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
      pen = true;
    }
    if (last < n - 1 && pen) {
      const x = X(last) + (X(last + 1) - X(last)) * frac;
      const y = Y(last) + (Y(last + 1) - Y(last)) * frac;
      if (Number.isFinite(x) && Number.isFinite(y)) ctx.lineTo(x, y);
    }
  };
  const base = Math.max(1.5, Math.min(dw, dh) * style.weight);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  // Soft halo, coloured body, then a hot white core.
  trace();
  ctx.strokeStyle = style.color;
  ctx.globalAlpha = 0.28;
  ctx.lineWidth = base * 3.4;
  ctx.shadowColor = style.color;
  ctx.shadowBlur = base * 3;
  ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.globalAlpha = 0.95;
  ctx.lineWidth = base * 1.25;
  ctx.stroke();
  ctx.globalAlpha = 0.85;
  ctx.strokeStyle = '#FFFFFF';
  ctx.lineWidth = base * 0.42;
  ctx.stroke();

  // Tip of the tracer: the ball itself while it flies, a quiet ring once it has landed.
  const hi = Math.min(n - 1, last + 1);
  const hx = X(last) + (X(hi) - X(last)) * frac;
  const hy = Y(last) + (Y(hi) - Y(last)) * frac;
  if (Number.isFinite(hx) && Number.isFinite(hy)) {
    ctx.globalAlpha = 1;
    if (t < path.tEnd) {
      ctx.fillStyle = '#FFFFFF';
      ctx.shadowColor = style.color;
      ctx.shadowBlur = base * 4;
      ctx.beginPath();
      ctx.arc(hx, hy, base * 1.05, 0, Math.PI * 2);
      ctx.fill();
    } else {
      const k = Math.min(1, (t - path.tEnd) / 0.5);
      ctx.strokeStyle = style.color;
      ctx.lineWidth = Math.max(1, base * 0.5);
      ctx.globalAlpha = 0.9 * (1 - 0.6 * k);
      ctx.beginPath();
      ctx.ellipse(hx, hy, base * (2 + 3.5 * k), base * (0.8 + 1.4 * k), 0, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
  ctx.restore();
}
