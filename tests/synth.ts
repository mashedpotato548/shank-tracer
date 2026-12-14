/**
 * Synthetic down-the-line golf clip: textured background, a golfer silhouette with a swinging club,
 * and a ball flown by the physics model through a pinhole camera, with motion blur and sensor noise.
 * Ground truth is deliberately generated with a *different* camera and air model than the ones the
 * tracker assumes, so the tests measure robustness rather than self-consistency.
 */
import { project, type Camera, type Point } from '../src/core/camera';
import { AERO, BALL_DIAMETER, BALL_RADIUS, positionAt, simulate, type AeroModel, type Launch, type Trajectory, type Vec3 } from '../src/core/physics';

export interface Scene {
  width: number;
  height: number;
  fps: number;
  duration: number;
  impactTime: number;
  camera: Camera;
  ball: Vec3;
  launch: Launch;
  aero: AeroModel;
  noise: number;
  exposure: number;
  /** Horizontal mirror for a left-handed layout. */
  seed: number;
}

export function defaultScene(over: Partial<Scene> = {}): Scene {
  const width = over.width ?? 1080;
  const height = over.height ?? 1920;
  const long = Math.max(width, height);
  return {
    width,
    height,
    fps: 60,
    duration: 5,
    impactTime: 1.6083,
    camera: { f: 0.76 * long, cx: width / 2, cy: height / 2, h: 1.15, pitch: -0.03 },
    ball: { x: 0.35, y: BALL_RADIUS, z: 3.6 },
    launch: { speed: 52, launchDeg: 17, azimuthDeg: 1.5, spinRpm: 6500, axisTiltDeg: 8 },
    aero: { ...AERO, cd0: AERO.cd0 * 1.06, clA: AERO.clA * 0.94 },
    noise: 2.0,
    exposure: 1 / 400,
    seed: 7,
    ...over,
  };
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class SynthClip {
  readonly bg: Uint8Array; // RGB background
  readonly traj: Trajectory;
  private horizon: number;
  readonly ballPx: Point = { x: 0, y: 0 };
  readonly ballDiameterPx: number;

  constructor(readonly scene: Scene) {
    const { width: w, height: h, camera } = scene;
    this.traj = simulate(scene.launch, scene.ball, scene.ball.y, 14, 0.002, scene.aero);
    project(camera, scene.ball, this.ballPx);
    this.ballDiameterPx = (camera.f * BALL_DIAMETER) / (-(scene.ball.y - camera.h) * Math.sin(camera.pitch) + scene.ball.z * Math.cos(camera.pitch));
    this.horizon = camera.cy - camera.f * Math.tan(camera.pitch);
    const bg = new Uint8Array(w * h * 3);
    const r = rng(scene.seed * 31 + 1);
    // Low-frequency texture field.
    const gw = 48;
    const gh = 86;
    const grid = new Float32Array(gw * gh);
    for (let i = 0; i < grid.length; i++) grid[i] = r();
    const tex = (x: number, y: number) => {
      const fx = (x / w) * (gw - 1);
      const fy = (y / h) * (gh - 1);
      const ix = Math.min(gw - 2, Math.floor(fx));
      const iy = Math.min(gh - 2, Math.floor(fy));
      const ax = fx - ix;
      const ay = fy - iy;
      const a = grid[iy * gw + ix] * (1 - ax) + grid[iy * gw + ix + 1] * ax;
      const b = grid[(iy + 1) * gw + ix] * (1 - ax) + grid[(iy + 1) * gw + ix + 1] * ax;
      return a * (1 - ay) + b * ay;
    };
    const treeTop = this.horizon - 0.09 * h;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 3;
        const t = tex(x, y);
        const fine = r();
        const edge = treeTop + (tex(x * 3.1, 40) - 0.5) * 0.06 * h;
        if (y < edge) {
          // Sky with soft clouds.
          const k = y / Math.max(1, edge);
          const cloud = Math.max(0, tex(x * 0.7, y * 0.5) - 0.55) * 2.2;
          bg[i] = 105 + 60 * k + 90 * cloud;
          bg[i + 1] = 150 + 45 * k + 60 * cloud;
          bg[i + 2] = 215 + 15 * k + 25 * cloud;
        } else if (y < this.horizon) {
          // Tree line: dark, strongly textured.
          const v = 30 + 50 * fine * t;
          bg[i] = v * 0.7;
          bg[i + 1] = v * 1.1 + 12;
          bg[i + 2] = v * 0.55;
        } else {
          // Grass.
          const v = 70 + 40 * t + 26 * (fine - 0.5);
          bg[i] = v * 0.55;
          bg[i + 1] = v * 1.25;
          bg[i + 2] = v * 0.42;
        }
      }
    }
    // Static distractors: a white range marker, other balls lying around, a bright sign.
    const disc = (cx: number, cy: number, rad: number, col: [number, number, number]) => {
      for (let y = Math.max(0, Math.floor(cy - rad - 1)); y <= Math.min(h - 1, Math.ceil(cy + rad + 1)); y++)
        for (let x = Math.max(0, Math.floor(cx - rad - 1)); x <= Math.min(w - 1, Math.ceil(cx + rad + 1)); x++) {
          const a = Math.max(0, Math.min(1, rad + 0.5 - Math.hypot(x - cx, y - cy)));
          if (a <= 0) continue;
          const i = (y * w + x) * 3;
          for (let c = 0; c < 3; c++) bg[i + c] = bg[i + c] * (1 - a) + col[c] * a;
        }
    };
    disc(this.ballPx.x + 0.22 * w, this.ballPx.y + 0.03 * h, this.ballDiameterPx * 0.45, [238, 238, 232]);
    disc(this.ballPx.x - 0.3 * w, this.ballPx.y - 0.08 * h, this.ballDiameterPx * 0.3, [236, 236, 230]);
    disc(0.7 * w, this.horizon + 0.02 * h, 5, [245, 245, 245]);
    this.bg = bg;
  }

  /** Image position of the ball at time t, or null before impact. */
  truth(t: number, out: Point): boolean {
    const T = t - this.scene.impactTime;
    const w: Vec3 = { x: 0, y: 0, z: 0 };
    positionAt(this.traj, Math.max(0, T), w);
    return project(this.scene.camera, w, out);
  }

  /** Renders frame `index` into an RGBA buffer. */
  render(index: number, out: Uint8ClampedArray): number {
    const { width: w, height: h, fps, impactTime, camera, noise, exposure } = this.scene;
    const t = index / fps;
    const bg = this.bg;
    for (let i = 0, j = 0; i < w * h; i++, j += 3) {
      out[i * 4] = bg[j];
      out[i * 4 + 1] = bg[j + 1];
      out[i * 4 + 2] = bg[j + 2];
      out[i * 4 + 3] = 255;
    }
    const blend = (x: number, y: number, a: number, r: number, g: number, b: number) => {
      if (x < 0 || y < 0 || x >= w || y >= h || a <= 0) return;
      const i = (y * w + x) * 4;
      out[i] = out[i] * (1 - a) + r * a;
      out[i + 1] = out[i + 1] * (1 - a) + g * a;
      out[i + 2] = out[i + 2] * (1 - a) + b * a;
    };
    const disc = (cx: number, cy: number, rad: number, alpha: number, r: number, g: number, b: number) => {
      const y0 = Math.floor(cy - rad - 1);
      const y1 = Math.ceil(cy + rad + 1);
      const x0 = Math.floor(cx - rad - 1);
      const x1 = Math.ceil(cx + rad + 1);
      for (let y = y0; y <= y1; y++)
        for (let x = x0; x <= x1; x++) {
          // 3×3 supersampling for sub-pixel balls.
          let cov = 0;
          for (let sy = 0; sy < 3; sy++)
            for (let sx = 0; sx < 3; sx++) {
              const px = x + (sx - 1) / 3;
              const py = y + (sy - 1) / 3;
              if ((px - cx) ** 2 + (py - cy) ** 2 <= rad * rad) cov++;
            }
          blend(x, y, (cov / 9) * alpha, r, g, b);
        }
    };
    const capsule = (ax: number, ay: number, bx: number, by: number, rad: number, r: number, g: number, b: number) => {
      const x0 = Math.floor(Math.min(ax, bx) - rad - 1);
      const x1 = Math.ceil(Math.max(ax, bx) + rad + 1);
      const y0 = Math.floor(Math.min(ay, by) - rad - 1);
      const y1 = Math.ceil(Math.max(ay, by) + rad + 1);
      const dx = bx - ax;
      const dy = by - ay;
      const l2 = dx * dx + dy * dy || 1;
      for (let y = Math.max(0, y0); y <= Math.min(h - 1, y1); y++)
        for (let x = Math.max(0, x0); x <= Math.min(w - 1, x1); x++) {
          const k = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2));
          const d = Math.hypot(x - ax - k * dx, y - ay - k * dy);
          blend(x, y, Math.max(0, Math.min(1, rad + 0.5 - d)), r, g, b);
        }
    };

    // Golfer: stands left of the ball, sways and rotates through the swing.
    const s = this.ballDiameterPx / 22; // scene scale
    const bx = this.ballPx.x;
    const by = this.ballPx.y;
    const phase = Math.max(-1, Math.min(1.4, (t - impactTime) / 0.28)); // -1 top of backswing … 0 impact … follow-through
    const sway = 6 * s * Math.sin(phase * 1.3);
    const feetY = by + 4 * s;
    const hipX = bx - 190 * s + sway;
    const hipY = feetY - 330 * s;
    const headX = hipX + 40 * s + sway;
    const headY = hipY - 290 * s;
    capsule(hipX - 30 * s, feetY, hipX - 10 * s, hipY, 34 * s, 38, 40, 52); // legs
    capsule(hipX + 40 * s, feetY, hipX + 15 * s, hipY, 34 * s, 38, 40, 52);
    capsule(hipX, hipY, headX - 10 * s, headY + 70 * s, 62 * s, 180, 40, 46); // torso (red shirt)
    disc(headX, headY, 44 * s, 1, 205, 170, 140);
    disc(hipX - 28 * s, feetY + 4 * s, 20 * s, 1, 240, 240, 236); // white shoes
    disc(hipX + 44 * s, feetY + 4 * s, 20 * s, 1, 240, 240, 236);
    // Arms + club: the club head passes through the ball at impact.
    const shoulderX = headX - 6 * s;
    const shoulderY = headY + 90 * s;
    const before = t < impactTime - 1.05;
    let ang: number;
    if (before) ang = 0;
    else if (t < impactTime - 0.3) ang = -2.6 * Math.sin((Math.PI / 2) * Math.min(1, (t - (impactTime - 1.05)) / 0.75));
    else if (t < impactTime) ang = -2.6 * (1 - ((t - (impactTime - 0.3)) / 0.3) ** 2);
    else ang = 2.9 * Math.min(1, ((t - impactTime) / 0.32) ** 0.8);
    const reach = Math.hypot(bx - 16 * s - shoulderX, by - shoulderY);
    const baseAng = Math.atan2(by - shoulderY, bx - 16 * s - shoulderX);
    const a = baseAng - ang;
    const handX = shoulderX + Math.cos(a) * reach * 0.42;
    const handY = shoulderY + Math.sin(a) * reach * 0.42;
    const headCX = shoulderX + Math.cos(a) * reach;
    const headCY = shoulderY + Math.sin(a) * reach;
    capsule(shoulderX, shoulderY, handX, handY, 20 * s, 190, 44, 50);
    capsule(handX, handY, headCX, headCY, 3 * s, 150, 150, 155);
    disc(headCX, headCY, 13 * s, 1, 60, 60, 66);

    // Ball.
    if (t < impactTime) {
      disc(bx, by, this.ballDiameterPx / 2, 1, 244, 244, 240);
    } else {
      // Average several sub-exposures for motion blur.
      const N = 6;
      const wpt: Vec3 = { x: 0, y: 0, z: 0 };
      const p: Point = { x: 0, y: 0 };
      for (let k = 0; k < N; k++) {
        const T = t - impactTime + (k / N) * exposure;
        if (T > this.traj.flightTime) break;
        positionAt(this.traj, T, wpt);
        if (!project(camera, wpt, p)) continue;
        const zc = -(wpt.y - camera.h) * Math.sin(camera.pitch) + wpt.z * Math.cos(camera.pitch);
        const rad = (camera.f * BALL_RADIUS) / zc;
        // Sky-lit ball: slightly darker far away (haze), never fully white.
        disc(p.x, p.y, Math.max(rad, 0.25), (1 / N) * (rad < 0.25 ? (rad / 0.25) ** 2 : 1) * N * (1 / N), 240, 240, 236);
      }
    }
    // Sensor noise.
    if (noise > 0) {
      // Each frame has its own noise, whatever the order in which the frames are asked for.
      const r = rng(this.scene.seed * 7919 + index * 104729 + 1);
      for (let i = 0; i < w * h * 4; i += 4) {
        // Sum of uniforms ≈ gaussian.
        const n = (r() + r() + r() - 1.5) * 2 * noise;
        out[i] += n;
        out[i + 1] += n * 0.9;
        out[i + 2] += n * 1.2;
      }
    }
    return t;
  }
}
