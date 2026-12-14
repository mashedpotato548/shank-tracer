/**
 * The club at address. Before the swing the player stands still with the club head set down
 * right behind the ball; a moment later the club is up in the backswing. What differs between
 * those two instants is, among other things, the shaft: a long, thin, straight line whose lower
 * end is the club head. That end points at the ball better than anything else in the picture.
 */
import type { Plane, Zone } from './detect';

export interface ClubTip {
  /** The club head: lower end of the shaft, carried on through the head itself. */
  x: number;
  y: number;
  /** Unit vector from the head up the shaft, towards the hands. */
  ux: number;
  uy: number;
  /** Length of shaft seen (px) and how much of it stands out. */
  length: number;
  fill: number;
  /** Mean change along the shaft (levels). */
  strength: number;
  /** A long, clean line whose upper end is in the player's hands: one to trust. */
  sure: boolean;
}

/**
 * Finds the shaft in what changed between the address and the backswing, and returns where each
 * such line ends on the ground, best first. `zone` is where the player moves, when known.
 */
export function findClub(address: Plane, backswing: Plane, zone: Zone | null, scale = 1, log?: (o: unknown) => void): ClubTip[] {
  const { w, h } = address;
  const long = Math.max(w, h);
  // Where to look: around the player, down to the ground in front of them.
  let x0 = 0;
  let y0 = 0;
  let x1 = w;
  let y1 = h;
  if (zone) {
    const zh = zone.y1 - zone.y0;
    const side = Math.max(0.6 * zh, 0.5 * (zone.x1 - zone.x0));
    x0 = Math.max(0, Math.floor(zone.x0 - side));
    x1 = Math.min(w, Math.ceil(zone.x1 + side));
    y0 = Math.max(0, Math.floor(zone.y0 - 0.1 * zh));
    y1 = Math.min(h, Math.ceil(zone.y1 + 0.9 * zh));
  }
  const rw = x1 - x0;
  const rh = y1 - y0;
  if (rw < 24 || rh < 24) return [];
  const n = rw * rh;
  const D = new Uint8Array(n);
  const hist = new Uint32Array(256);
  for (let y = 0; y < rh; y++) {
    const row = (y + y0) * w + x0;
    for (let x = 0; x < rw; x++) {
      const d = Math.abs(address.data[row + x] - backswing.data[row + x]);
      D[y * rw + x] = d;
      if ((x + y * 3) % 5 === 0) hist[d]++;
    }
  }
  let total = 0;
  for (let v = 0; v < 256; v++) total += hist[v];
  let floor = 0;
  for (let v = 0, acc = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= total * 0.6) {
      floor = v;
      break;
    }
  }
  const thr = Math.max(14, 2.5 * floor + 6);
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) mask[i] = D[i] > thr ? 1 : 0;

  // Keep what is thin: the body, the arms and the shadows are broad patches, the shaft is not.
  const integral = (src: Uint8Array): Int32Array => {
    const I = new Int32Array((rw + 1) * (rh + 1));
    for (let y = 0; y < rh; y++) {
      let run = 0;
      for (let x = 0; x < rw; x++) {
        run += src[y * rw + x];
        I[(y + 1) * (rw + 1) + x + 1] = I[y * (rw + 1) + x + 1] + run;
      }
    }
    return I;
  };
  const boxSum = (I: Int32Array, x: number, y: number, r: number): number => {
    const ax = Math.max(0, x - r);
    const ay = Math.max(0, y - r);
    const bx = Math.min(rw, x + r + 1);
    const by = Math.min(rh, y + r + 1);
    return I[by * (rw + 1) + bx] - I[ay * (rw + 1) + bx] - I[by * (rw + 1) + ax] + I[ay * (rw + 1) + ax];
  };
  // A shaft seen from close is half a dozen pixels wide: the window must be wider than that.
  const r = Math.max(3, Math.round(6 * scale));
  const Im = integral(mask);
  const thick = new Uint8Array(n);
  const full = (2 * r + 1) ** 2;
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) if (mask[y * rw + x] && boxSum(Im, x, y, r) >= 0.8 * full) thick[y * rw + x] = 1;
  const It = integral(thick);
  const thin = new Uint8Array(n);
  const px: number[] = [];
  const py: number[] = [];
  for (let y = 0; y < rh; y++)
    for (let x = 0; x < rw; x++)
      if (mask[y * rw + x] && boxSum(It, x, y, r + 2) === 0) {
        thin[y * rw + x] = 1;
        px.push(x);
        py.push(y);
      }
  if (px.length < 30) return [];

  // Straight lines among the thin points (Hough): one vote per point and per direction.
  const ANG = 180;
  const diag = Math.ceil(Math.hypot(rw, rh));
  const span = 2 * diag + 1;
  const acc = new Int32Array(ANG * span);
  const cos = new Float64Array(ANG);
  const sin = new Float64Array(ANG);
  for (let a = 0; a < ANG; a++) {
    cos[a] = Math.cos((a * Math.PI) / ANG);
    sin[a] = Math.sin((a * Math.PI) / ANG);
  }
  const stride = Math.max(1, Math.ceil(px.length / 40000));
  for (let k = 0; k < px.length; k += stride) for (let a = 0; a < ANG; a++) acc[a * span + Math.round(px[k] * cos[a] + py[k] * sin[a]) + diag]++;

  const minLen = 0.045 * long;
  const gap = Math.max(4, Math.round(8 * scale));
  const tips: ClubTip[] = [];
  const at = (x: number, y: number, src: Uint8Array): number => (x < 0 || y < 0 || x >= rw || y >= rh ? 0 : src[y * rw + x]);
  for (let round = 0; round < 10; round++) {
    let best = 0;
    let bi = -1;
    for (let i = 0; i < acc.length; i++)
      if (acc[i] > best) {
        best = acc[i];
        bi = i;
      }
    if (bi < 0 || best * stride < 0.45 * minLen) break;
    const a = (bi / span) | 0;
    const rho = (bi % span) - diag;
    // This line and its near twins are dealt with.
    for (let da = -5; da <= 5; da++) {
      const aa = (((a + da) % ANG) + ANG) % ANG;
      // Past 180° a line comes back with its offset reversed.
      const rr = a + da < 0 || a + da >= ANG ? -rho : rho;
      for (let dr = -10; dr <= 10; dr++) {
        const q = rr + dr + diag;
        if (q >= 0 && q < span) acc[aa * span + q] = 0;
      }
    }
    // Walk the line and keep its longest unbroken stretch.
    const ux = -sin[a];
    const uy = cos[a];
    const ox = rho * cos[a];
    const oy = rho * sin[a];
    let runStart = 0;
    let runEnd = 0;
    let lastHit = -1e9;
    let hits = 0;
    let top = { s: 0, e: 0, hits: 0 };
    let open = false;
    for (let t = -diag; t <= diag; t++) {
      const x = ox + ux * t;
      const y = oy + uy * t;
      if (x < 0 || y < 0 || x >= rw || y >= rh) continue;
      const xi = Math.round(x);
      const yi = Math.round(y);
      const on = at(xi, yi, thin) || at(Math.round(x - uy), Math.round(y + ux), thin) || at(Math.round(x + uy), Math.round(y - ux), thin);
      if (on) {
        if (!open || t - lastHit > gap) {
          runStart = t;
          hits = 0;
          open = true;
        }
        hits++;
        lastHit = t;
        runEnd = t;
        if (runEnd - runStart > top.e - top.s) top = { s: runStart, e: runEnd, hits };
      }
    }
    const length = top.e - top.s;
    if (length < minLen) continue;
    const fill = top.hits / (length + 1);
    if (fill < 0.55) continue;
    // Which end is on the ground? The lower one; a line lying nearly flat is not a club held at address.
    const down = uy > 0 ? 1 : -1;
    if (Math.abs(uy) < 0.17) continue;
    const tHead = down > 0 ? top.e : top.s;
    const tHands = down > 0 ? top.s : top.e;
    // The shaft ends in the head, a broad patch the thinning removed: carry on through it.
    let tTip = tHead;
    let miss = 0;
    const reach = Math.round(0.03 * long);
    for (let k = 1; k <= reach; k++) {
      const t = tHead + down * k;
      const x = Math.round(ox + ux * t);
      const y = Math.round(oy + uy * t);
      let on = 0;
      for (let s = -2; s <= 2 && !on; s++) on = at(Math.round(x - uy * s), Math.round(y + ux * s), mask);
      if (on) {
        tTip = t;
        miss = 0;
      } else if (++miss > 3) break;
    }
    let strength = 0;
    let cnt = 0;
    for (let t = top.s; t <= top.e; t += 2) {
      const x = Math.round(ox + ux * t);
      const y = Math.round(oy + uy * t);
      if (x < 0 || y < 0 || x >= rw || y >= rh) continue;
      strength += D[y * rw + x];
      cnt++;
    }
    strength /= Math.max(1, cnt);
    const hx = ox + ux * tHands + x0;
    const hy = oy + uy * tHands + y0;
    // The upper end is in the player's hands.
    let held = true;
    if (zone) {
      const m = 0.15 * (zone.y1 - zone.y0);
      held = hx > zone.x0 - m && hx < zone.x1 + m && hy > zone.y0 - m && hy < zone.y1 + m;
    }
    const tip: ClubTip = {
      x: ox + ux * tTip + x0,
      y: oy + uy * tTip + y0,
      ux: -down * ux,
      uy: -down * uy,
      length,
      fill,
      strength,
      sure: held && length >= 1.5 * minLen && fill >= 0.7,
    };
    log?.({ tip: [Math.round(tip.x), Math.round(tip.y)], hands: [Math.round(hx), Math.round(hy)], length, fill: Number(fill.toFixed(2)), strength: Math.round(strength), sure: tip.sure, held });
    if (!held) continue;
    if (tips.some((q) => Math.hypot(q.x - tip.x, q.y - tip.y) < 0.012 * long)) continue;
    tips.push(tip);
  }
  tips.sort((p, q) => Number(q.sure) - Number(p.sure) || q.length * q.fill - p.length * p.fill);
  return tips.slice(0, 4);
}

/**
 * How well a spot sits in front of a club head (1 = right against it). The ball lies within a
 * fraction of the shaft's length of the head, whatever its own size on the picture; further away
 * the odds fall quickly. A club found less surely than the best one counts for less.
 */
export function clubPrior(tips: ClubTip[], x: number, y: number, long: number): number {
  if (!tips.length) return 1;
  let top = 0;
  for (const t of tips) top = Math.max(top, t.length * t.fill);
  let best = 0;
  for (const t of tips) {
    const reach = Math.min(0.05 * long, Math.max(0.16 * t.length, 0.022 * long));
    const far = Math.max(0, Math.hypot(t.x - x, t.y - y) - reach) / (0.6 * reach);
    best = Math.max(best, Math.min(1, (t.length * t.fill) / Math.max(1e-6, top)) * Math.exp(-far * far));
  }
  return 0.06 + 0.94 * best;
}
