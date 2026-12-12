import { BALL_DIAMETER, BALL_RADIUS, type Vec3 } from './physics';

/**
 * Pinhole camera standing at (0, h, 0), looking along +Z, pitched down by `pitch` radians.
 * Image coordinates are in analysis pixels, v grows downward.
 */
export interface Camera {
  f: number;
  cx: number;
  cy: number;
  h: number;
  pitch: number;
}

export interface Point {
  x: number;
  y: number;
}

/** Projects a world point. Returns false when the point is behind the camera. */
export function project(cam: Camera, p: Vec3, out: Point): boolean {
  const s = Math.sin(cam.pitch);
  const c = Math.cos(cam.pitch);
  const dy = p.y - cam.h;
  const zc = -dy * s + p.z * c;
  const yc = -dy * c - p.z * s;
  if (zc < 0.05) {
    out.x = NaN;
    out.y = NaN;
    return false;
  }
  out.x = cam.cx + (cam.f * p.x) / zc;
  out.y = cam.cy + (cam.f * yc) / zc;
  return true;
}

/** Depth of a world point along the optical axis. */
export function depth(cam: Camera, p: Vec3): number {
  return -(p.y - cam.h) * Math.sin(cam.pitch) + p.z * Math.cos(cam.pitch);
}

/** World-space unit direction of the ray through pixel (u, v). */
export function rayDirection(cam: Camera, u: number, v: number): Vec3 {
  const a = (u - cam.cx) / cam.f;
  const b = (v - cam.cy) / cam.f;
  const s = Math.sin(cam.pitch);
  const c = Math.cos(cam.pitch);
  // right = (1,0,0), down = (0,-c,-s), forward = (0,-s,c)
  const x = a;
  const y = -b * c - s;
  const z = -b * s + c;
  const n = Math.hypot(x, y, z);
  return { x: x / n, y: y / n, z: z / n };
}

/** Typical focal length (in pixels) of a phone main camera shooting video, for a given long side. */
export function defaultFocal(longSide: number): number {
  return 0.72 * longSide;
}

export interface Calibration {
  camera: Camera;
  /** Ball centre at address, world coordinates. */
  ball: Vec3;
}

/** What the image tells about the scene before any flight is observed. */
export interface Geometry {
  f: number;
  cx: number;
  cy: number;
  /** Ball at address, in pixels. */
  ball: Point;
  /** Depth of the ball along the optical axis, from its apparent size (a golf ball is 42.67 mm). */
  depth: number;
  /** Best guess of the camera pitch (rad, positive = looking down) and how far to trust it. */
  pitch: number;
  pitchSigma: number;
  /** Relative uncertainty of the depth: a ball a few pixels wide cannot be measured to better than a pixel. */
  depthSigma: number;
}

/**
 * Scene geometry from the ball at address. The pitch comes from the horizon when one was found,
 * otherwise from assuming the phone is held at a typical height.
 */
export function sceneGeometry(ball: Point, diameterPx: number, width: number, height: number, horizonY: number | null, focal?: number): Geometry {
  const f = focal ?? defaultFocal(Math.max(width, height));
  const cx = width / 2;
  const cy = height / 2;
  const depthM = Math.min(30, Math.max(1.0, (f * BALL_DIAMETER) / Math.max(1.5, diameterPx)));
  let pitch: number;
  let pitchSigma: number;
  if (horizonY !== null) {
    pitch = Math.atan2(cy - horizonY, f);
    pitchSigma = (1.5 * Math.PI) / 180;
  } else {
    const a = (ball.x - cx) / f;
    const b = (ball.y - cy) / f;
    const range = depthM * Math.hypot(a, b, 1);
    const below = Math.atan2(b, Math.hypot(a, 1));
    pitch = Math.asin(Math.min(0.95, (1.35 - BALL_RADIUS) / range)) - below;
    pitchSigma = (8 * Math.PI) / 180;
  }
  pitch = Math.max(-0.6, Math.min(0.75, pitch));
  const depthSigma = Math.min(0.25, Math.max(0.09, 0.04 + 1 / Math.max(1.5, diameterPx)));
  return { f, cx, cy, ball: { x: ball.x, y: ball.y }, depth: depthM, pitch, pitchSigma, depthSigma };
}

/** Places camera and ball in the world for a given pitch and depth scale. The ground passes under the ball. */
export function makeCalibration(g: Geometry, pitch: number, scale: number): Calibration {
  const camera: Camera = { f: g.f, cx: g.cx, cy: g.cy, h: 0, pitch };
  const a = (g.ball.x - g.cx) / g.f;
  const b = (g.ball.y - g.cy) / g.f;
  const range = g.depth * scale * Math.hypot(a, b, 1);
  const dir = rayDirection(camera, g.ball.x, g.ball.y);
  // Camera height such that the ball rests on the ground; a camera below the ball is not credible.
  camera.h = Math.max(0.15, BALL_RADIUS - dir.y * range);
  return { camera, ball: { x: dir.x * range, y: camera.h + dir.y * range, z: dir.z * range } };
}

/**
 * Estimates the image row of the horizon from the sky: the lowest row still showing sky that is
 * connected to the top of the frame. Returns null when no sky is visible.
 */
export function estimateHorizon(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number): number | null {
  const cell = Math.max(2, Math.round(Math.max(w, h) / 240));
  const gw = Math.floor(w / cell);
  const gh = Math.floor(h / cell);
  const sky = new Uint8Array(gw * gh);
  for (let gy = 0; gy < gh; gy++)
    for (let gx = 0; gx < gw; gx++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let lo = 255;
      let hi = 0;
      for (let y = 0; y < cell; y++)
        for (let x = 0; x < cell; x++) {
          const i = ((gy * cell + y) * w + gx * cell + x) * 4;
          r += rgba[i];
          g += rgba[i + 1];
          b += rgba[i + 2];
          const l = rgba[i + 1];
          if (l < lo) lo = l;
          if (l > hi) hi = l;
        }
      const n = cell * cell;
      r /= n;
      g /= n;
      b /= n;
      const smooth = hi - lo < 26;
      const blue = b > 110 && b > r + 18 && b >= g - 4;
      const overcast = r > 165 && g > 165 && b > 165 && Math.abs(r - b) < 28;
      sky[gy * gw + gx] = smooth && (blue || overcast) ? 1 : 0;
    }
  // Flood from the top row.
  const stack: number[] = [];
  for (let gx = 0; gx < gw; gx++)
    if (sky[gx] === 1) {
      sky[gx] = 2;
      stack.push(gx);
    }
  let count = 0;
  const rows = new Uint32Array(gh);
  while (stack.length) {
    const i = stack.pop() as number;
    const gy = (i / gw) | 0;
    const gx = i - gy * gw;
    count++;
    rows[gy]++;
    const nb = [gx > 0 ? i - 1 : -1, gx < gw - 1 ? i + 1 : -1, gy > 0 ? i - gw : -1, gy < gh - 1 ? i + gw : -1];
    for (const q of nb)
      if (q >= 0 && sky[q] === 1) {
        sky[q] = 2;
        stack.push(q);
      }
  }
  if (count < gw * gh * 0.03) return null;
  // Lowest row with a meaningful run of sky; the horizon sits just under it.
  let low = -1;
  for (let gy = gh - 1; gy >= 0; gy--)
    if (rows[gy] >= Math.max(2, gw * 0.02)) {
      low = gy;
      break;
    }
  if (low < 0) return null;
  const skyBottom = (low + 1) * cell;
  // Trees often stand between the sky and the far ground. Their foot shows as the first clear
  // dark → bright step of the row brightness below the sky (far fairway, water).
  const rowsL = new Float32Array(gh);
  const tmp = new Float32Array(gw);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const i = ((gy * cell + (cell >> 1)) * w + gx * cell + (cell >> 1)) * 4;
      tmp[gx] = (rgba[i] + 2 * rgba[i + 1] + rgba[i + 2]) / 4;
    }
    rowsL[gy] = Float32Array.from(tmp).sort()[gw >> 1];
  }
  const k = Math.max(2, Math.round(gh * 0.012));
  const from = low + 1;
  const to = Math.min(gh - k - 1, Math.round(low + gh * 0.35));
  let best = -1;
  for (let gy = from + k; gy <= to; gy++) {
    let above = 0;
    let below = 0;
    for (let j = 1; j <= k; j++) {
      above += rowsL[gy - j];
      below += rowsL[gy + j - 1];
    }
    // The first clear step is the foot of the far tree line.
    if ((below - above) / k > 22) {
      best = gy;
      break;
    }
  }
  return best >= 0 ? best * cell : skyBottom + 0.012 * h;
}
