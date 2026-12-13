/** Op-art motifs drawn in SVG: wave stripes, concentric rings, colour cells and the app mark. */

export const INK = '#0B0B0B';
export const PAPER = '#F1EDE2';
export const WALL = '#2D2D2D';

/** Saturated flats, in the spirit of the 1972 Munich posters. */
export const HUES = {
  blue: '#1F39D8',
  red: '#F0442A',
  orange: '#F58A1F',
  lime: '#C9EA6A',
  green: '#2F8F5B',
  violet: '#5B2E91',
  cyan: '#39A9E8',
  navy: '#141A4F',
};

/**
 * Path of a field of wavy stripes, w × h. Each stripe lies between two sine lines that slip out
 * of step with one another, so the bands swell and pinch as they cross the sheet.
 */
export function wavesPath(w: number, h: number, phase: number): string {
  const gap = h / 6.2;
  const step = w / 28;
  const line = (k: number, x: number): number => {
    const u = x / w;
    const a = gap * (0.62 + 0.3 * Math.sin(phase * 0.7 + k * 0.5));
    return k * gap * 0.5 + h * 0.62 - u * h * 0.95 + a * Math.sin(u * 5.4 + phase + k * 0.36) + gap * 0.3 * Math.sin(u * 2.1 - phase * 0.6);
  };
  let d = '';
  for (let k = -8; k < 30; k += 2) {
    d += `M${-step} ${line(k, -step).toFixed(1)}`;
    for (let x = 0; x <= w + step; x += step) d += `L${x.toFixed(1)} ${line(k, x).toFixed(1)}`;
    for (let x = w + step; x >= -step; x -= step) d += `L${x.toFixed(1)} ${line(k + 1, x).toFixed(1)}`;
    d += 'Z';
  }
  return d;
}

/** Concentric rings on a square, with an optional coloured bull's eye. */
export function ringsSvg(rings = 8, eye?: string): string {
  const step = 50 / (rings + 0.5);
  let s = `<svg viewBox="0 0 100 100" aria-hidden="true"><rect width="100" height="100" fill="${INK}"/>`;
  for (let k = rings; k >= 1; k--) s += `<circle cx="50" cy="50" r="${(k * step).toFixed(2)}" fill="${k % 2 ? PAPER : INK}"/>`;
  if (eye) s += `<circle cx="50" cy="50" r="${(step * 0.55).toFixed(2)}" fill="${eye}"/>`;
  return `${s}</svg>`;
}

/**
 * A golf ball as a swelling grid: the dimples are a flat lattice of dots pushed onto a sphere,
 * so they flatten and crowd towards the rim.
 */
export function ballSvg(ground = PAPER, dimple = INK): string {
  const R = 48;
  const gap = 0.168;
  const dot = 0.062;
  let s = `<svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="${R + 1.4}" fill="${dimple}"/><circle cx="50" cy="50" r="${R}" fill="${ground}"/>`;
  for (let j = -8; j <= 8; j++) {
    for (let i = -8; i <= 8; i++) {
      const u = (i + (j & 1 ? 0.5 : 0)) * gap;
      const v = j * gap * 0.866;
      const rho = Math.hypot(u, v);
      if (rho > 0.97) continue;
      // Distance on the flat lattice becomes an angle from the centre of the ball.
      const theta = rho * (Math.PI / 2) * 0.96;
      const r = Math.sin(theta);
      const k = rho > 1e-6 ? r / rho : (Math.PI / 2) * 0.96;
      const turn = (Math.atan2(v, u) * 180) / Math.PI;
      const cx = 50 + u * k * R;
      const cy = 50 + v * k * R;
      s += `<ellipse cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" rx="${(dot * R * Math.cos(theta) * 1.12).toFixed(2)}" ry="${(dot * R).toFixed(2)}" transform="rotate(${turn.toFixed(1)} ${cx.toFixed(2)} ${cy.toFixed(2)})" fill="${dimple}"/>`;
    }
  }
  return `${s}</svg>`;
}

/** A square of colour cells: each holds a diamond that plays against its ground. */
export function cellsSvg(): string {
  const H = HUES;
  const cells: [string, string][] = [
    [H.violet, H.red],
    [H.blue, H.lime],
    [H.navy, H.cyan],
    [H.cyan, H.navy],
    [H.red, H.blue],
    [H.lime, H.violet],
    [H.green, H.orange],
    [H.orange, H.navy],
    [H.blue, H.red],
  ];
  let s = `<svg viewBox="0 0 90 90" aria-hidden="true"><rect width="90" height="90" fill="${H.blue}"/>`;
  cells.forEach(([ground, diamond], i) => {
    const x = (i % 3) * 30;
    const y = Math.floor(i / 3) * 30;
    s += `<rect x="${x}" y="${y}" width="30" height="30" fill="${ground}"/><path d="M${x + 15} ${y + 3}L${x + 27} ${y + 15}L${x + 15} ${y + 27}L${x + 3} ${y + 15}Z" fill="${diamond}"/>`;
  });
  // Stitched lines through the diamonds: the argyle of a golf jumper.
  let stitch = '';
  for (let c = -60; c <= 150; c += 30) stitch += `M${c} 0L${c + 90} 90M${c + 90} 0L${c} 90`;
  s += `<path d="${stitch}" fill="none" stroke="${PAPER}" stroke-width="0.9" stroke-dasharray="2.4 2.2"/>`;
  return `${s}</svg>`;
}

/**
 * The app mark: rings that open out from the ball, off centre, like a flight seen from behind.
 * `ground` is the colour showing between the rings.
 */
export function markSvg(ring = INK, ground = PAPER, ball = HUES.red, frame = false): string {
  const n = 6;
  let s = `<svg viewBox="0 0 64 64" aria-hidden="true">`;
  if (frame) s += `<rect width="64" height="64" fill="${ground}"/>`;
  for (let k = 0; k <= n; k++) {
    const t = k / n;
    const r = 27 * (1 - t) + 3.4 * t;
    const cx = 32 - 15 * t;
    const cy = 32 + 16 * t;
    s += `<circle cx="${cx.toFixed(2)}" cy="${cy.toFixed(2)}" r="${r.toFixed(2)}" fill="${k === n ? ball : k % 2 ? ground : ring}"/>`;
  }
  return `${s}</svg>`;
}
