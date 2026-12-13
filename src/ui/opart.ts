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

/**
 * Concentric rings on a square, with an optional coloured bull's eye. With `pin`, the rings are a
 * green seen from above: a flagstick stands in the hole and throws its shadow across them.
 */
export function ringsSvg(rings = 8, eye?: string, pin = false): string {
  const step = 50 / (rings + 0.5);
  let s = `<svg viewBox="0 0 100 100" aria-hidden="true"><rect width="100" height="100" fill="${INK}"/>`;
  for (let k = rings; k >= 1; k--) s += `<circle cx="50" cy="50" r="${(k * step).toFixed(2)}" fill="${k % 2 ? PAPER : INK}"/>`;
  if (eye) s += `<circle cx="50" cy="50" r="${(step * 0.55).toFixed(2)}" fill="${eye}"/>`;
  if (pin && eye) {
    s += `<path d="M50 50L78 64" stroke="${INK}" stroke-width="2.2" stroke-linecap="round" opacity="0.55"/>`;
    s += `<path d="M50 50V13" stroke="${INK}" stroke-width="4.4" stroke-linecap="round"/><path d="M50 50V13" stroke="${PAPER}" stroke-width="2.2" stroke-linecap="round"/>`;
    s += `<path d="M51 12L73 19.5L51 27Z" fill="${eye}" stroke="${INK}" stroke-width="1.2" stroke-linejoin="round"/>`;
  }
  return `${s}</svg>`;
}

/**
 * A golf hole drawn as on a scorecard, with the three patterns of the house: the fairway in
 * mowing stripes, the bunkers in dots, the green in rings. The tee is on the left, the flag on
 * the right, and a shot runs from one to the other.
 */
export function holeSvg(): string {
  const W = 360;
  const H = 56;
  let s = `<svg viewBox="0 0 ${W} ${H}" aria-hidden="true">`;
  // Fairway: a long shape, widest in the middle, mown in slanted bands.
  const fair = 'M44 30C60 14 96 10 138 14C176 17 206 10 246 15C262 17 270 24 268 31C266 41 244 45 212 42C176 39 150 46 112 44C80 43 54 42 44 30Z';
  s += `<clipPath id="hole-fair"><path d="${fair}"/></clipPath><g clip-path="url(#hole-fair)"><rect width="${W}" height="${H}" fill="${PAPER}"/>`;
  for (let x = 20; x < 300; x += 18) s += `<path d="M${x} 0h9L${x - 11} ${H}h-9Z" fill="${INK}"/>`;
  s += '</g>';
  // Tee: a small box with its two markers, and the ball between them.
  s += `<rect x="6" y="21" width="22" height="16" fill="${PAPER}"/><circle cx="12" cy="24.5" r="1.9" fill="${HUES.red}"/><circle cx="12" cy="33.5" r="1.9" fill="${HUES.red}"/>`;
  // Bunkers: sand as a scatter of dots, larger at the heart.
  const sand = (cx: number, cy: number, rx: number, ry: number) => {
    for (let j = -3; j <= 3; j++)
      for (let i = -5; i <= 5; i++) {
        const x = (i + (j & 1 ? 0.5 : 0)) * 4.2;
        const y = j * 3.6;
        const d = (x / rx) ** 2 + (y / ry) ** 2;
        if (d > 1) continue;
        s += `<circle cx="${(cx + x).toFixed(1)}" cy="${(cy + y).toFixed(1)}" r="${(1.5 - 0.9 * d).toFixed(2)}" fill="${PAPER}"/>`;
      }
  };
  sand(236, 50, 20, 5.5);
  sand(286, 9, 15, 5.5);
  // Green: rings around the hole.
  const gx = 318;
  const gy = 31;
  for (let k = 5; k >= 1; k--) s += `<ellipse cx="${gx}" cy="${gy}" rx="${(k * 6.6).toFixed(1)}" ry="${(k * 4.5).toFixed(1)}" fill="${k % 2 ? PAPER : INK}"/>`;
  // The shot: off the tee, over the fairway, down by the flag.
  s += `<path d="M20 29C110 -4 230 2 ${gx - 3} ${gy - 1}" fill="none" stroke="${INK}" stroke-width="4.6" stroke-linecap="round"/><path d="M20 29C110 -4 230 2 ${gx - 3} ${gy - 1}" fill="none" stroke="${HUES.red}" stroke-width="2.4" stroke-linecap="round"/>`;
  s += `<circle cx="20" cy="29" r="3.1" fill="${PAPER}" stroke="${INK}" stroke-width="1.2"/>`;
  // Flagstick and pennant.
  s += `<circle cx="${gx}" cy="${gy}" r="2.1" fill="${INK}"/><path d="M${gx} ${gy}V7" stroke="${INK}" stroke-width="3.2" stroke-linecap="round"/><path d="M${gx} ${gy}V7" stroke="${PAPER}" stroke-width="1.5" stroke-linecap="round"/><path d="M${gx + 0.8} 6L${gx + 15} 11L${gx + 0.8} 16Z" fill="${HUES.red}" stroke="${INK}" stroke-width="1"/>`;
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
