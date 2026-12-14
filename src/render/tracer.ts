/** Draws the shot tracer over a video frame. Shared by the on-screen player and the exporter. */
import type { Analysis } from '../core/analyze';
import type { TracePath } from '../core/tracer';

export interface TracerStyle {
  /** CSS colour of the line. */
  color: string;
  /** Line width as a fraction of the frame's short side. */
  weight: number;
  /** Black and white bands along the line instead of a flat colour. */
  zebra?: boolean;
}

export const TRACER_COLORS: { name: string; value: string; zebra?: boolean }[] = [
  { name: 'Vermillon', value: '#FF4A2B' },
  { name: 'Blanc', value: '#FFFFFF' },
  { name: 'Citron', value: '#D9F25A' },
  { name: 'Outremer', value: '#3F5BFF' },
  { name: 'Zèbre', value: '#FFFFFF', zebra: true },
];

export const DEFAULT_STYLE: TracerStyle = { color: TRACER_COLORS[0].value, weight: 0.0056 };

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
 * Where a point of the scene (analysis pixels, with its parallax factor) falls on the canvas for
 * the frame shown at time `t`, given where the video sits in the canvas.
 */
export function projector(shake: Shake, aw: number, ah: number, t: number, dx: number, dy: number, dw: number, dh: number): (x: number, y: number, rows: number) => { x: number; y: number } {
  const si = shake.moved ? shakeIndex(shake, t) : -1;
  const o = si >= 0 ? si * 9 : -1;
  const m = shake.m;
  const px = si >= 0 ? shake.px[si] : 0;
  const py = si >= 0 ? shake.py[si] : 0;
  const sx = dw / aw;
  const sy = dh / ah;
  return (x, y, rows) => {
    if (o < 0) return { x: dx + x * sx, y: dy + y * sy };
    const w = m[o + 6] * x + m[o + 7] * y + m[o + 8];
    return { x: dx + ((m[o] * x + m[o + 1] * y + m[o + 2]) / w + px * rows) * sx, y: dy + ((m[o + 3] * x + m[o + 4] * y + m[o + 5]) / w + py * rows) * sy };
  };
}

/** Where the ball should be on the line at the instant shown: a ring to compare with the real one. */
export function drawMarker(ctx: CanvasRenderingContext2D, p: { x: number; y: number }, color: string): void {
  ctx.save();
  ctx.lineWidth = 5;
  ctx.strokeStyle = '#0B0B0B';
  ctx.beginPath();
  ctx.arc(p.x, p.y, 11, 0, Math.PI * 2);
  ctx.stroke();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = color;
  ctx.stroke();
  ctx.restore();
}

/** Handles by which the line is dragged: small targets, the one in hand filled with colour. */
export function drawHandles(ctx: CanvasRenderingContext2D, points: ({ x: number; y: number } | null)[], active: number, color: string): void {
  ctx.save();
  points.forEach((p, i) => {
    if (!p) return;
    const disc = (r: number, fill: string) => {
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fill();
    };
    if (i !== active) {
      // Points of other instants: small, so that the ball of the frame shown stays in sight.
      disc(7, '#0B0B0B');
      disc(5.5, '#FFFFFF');
      disc(2.2, '#0B0B0B');
      return;
    }
    // The point of the frame shown: a ring, the ball visible in its middle.
    ctx.lineWidth = 7;
    ctx.strokeStyle = '#0B0B0B';
    ctx.beginPath();
    ctx.arc(p.x, p.y, 13, 0, Math.PI * 2);
    ctx.stroke();
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 13, 0, Math.PI * 2);
    ctx.stroke();
    disc(1.6, '#FFFFFF');
  });
  ctx.restore();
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
  /** Draw the whole line whatever the instant (while it is being corrected). */
  whole = false,
): void {
  if (t < path.t0 && !whole) return;
  const n = path.xs.length;
  const f = whole ? n - 1 : Math.min(n - 1, (t - path.t0) / path.step);
  const last = Math.floor(f);
  const frac = f - last;
  // Camera motion of this frame relative to the scene the path lives in.
  const at = projector(shake, aw, ah, t, dx, dy, dw, dh);
  const X = (i: number) => at(path.xs[i] * aw, path.ys[i] * ah, path.rows[i]).x;
  const Y = (i: number) => at(path.xs[i] * aw, path.ys[i] * ah, path.rows[i]).y;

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
  const INK = '#0B0B0B';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  // A flat, hard-edged line: a dark keyline so it reads on sky and turf alike, then the colour.
  trace();
  ctx.globalAlpha = 0.6;
  ctx.strokeStyle = INK;
  ctx.lineWidth = base * 2.1;
  ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.strokeStyle = style.color;
  ctx.lineWidth = base * 1.3;
  ctx.stroke();
  if (style.zebra) {
    // Bands are laid from the lie outwards, so they stay put while the line grows.
    ctx.lineCap = 'butt';
    ctx.strokeStyle = INK;
    ctx.setLineDash([base * 2.4, base * 2.4]);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.lineCap = 'round';
  }

  // Tip of the tracer: the ball itself while it flies, a target on the ground once it has landed.
  const hi = Math.min(n - 1, last + 1);
  const hx = X(last) + (X(hi) - X(last)) * frac;
  const hy = Y(last) + (Y(hi) - Y(last)) * frac;
  if (Number.isFinite(hx) && Number.isFinite(hy)) {
    if (t < path.tEnd) {
      ctx.fillStyle = INK;
      ctx.beginPath();
      ctx.arc(hx, hy, base * 1.75, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#FFFFFF';
      ctx.beginPath();
      ctx.arc(hx, hy, base * 1.2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      // Concentric rings lying flat on the ground, opening out as the ball comes to rest.
      const k = Math.min(1, (t - path.tEnd) / 0.5);
      const ring = (rx: number, color: string, width: number, alpha: number) => {
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = color;
        ctx.lineWidth = width;
        ctx.beginPath();
        ctx.ellipse(hx, hy, rx, rx * 0.4, 0, 0, Math.PI * 2);
        ctx.stroke();
      };
      const w = Math.max(1, base * 0.55);
      for (let i = 0; i < 3; i++) {
        const rx = base * (1.6 + (1.5 + 2.2 * k) * i);
        ring(rx, INK, w * 2, 0.5);
        ring(rx, i % 2 ? '#FFFFFF' : style.color, w, 1);
      }
      ctx.globalAlpha = 1;
    }
  }
  ctx.restore();
}
