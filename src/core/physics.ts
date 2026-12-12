/**
 * Golf ball flight model: gravity + aerodynamic drag + Magnus lift, with spin decay.
 *
 * World frame (metres): X right, Y up, Z forward (away from the camera).
 * The aerodynamic coefficients are simple functions of the spin ratio S = r·ω / v and were
 * calibrated against published tour launch-monitor averages (see tests/physics.test.ts).
 */

export const BALL_RADIUS = 0.02134;
export const BALL_DIAMETER = 2 * BALL_RADIUS;
const BALL_MASS = 0.04593;
const AIR_DENSITY = 1.225;
const GRAVITY = 9.81;
const AREA = Math.PI * BALL_RADIUS * BALL_RADIUS;
const K_AERO = (AIR_DENSITY * AREA) / (2 * BALL_MASS);

export interface AeroModel {
  cd0: number;
  cd1: number;
  clA: number;
  clB: number;
  clMax: number;
  /** Spin decay rate, 1/s per (m/s)/r — dω/dt = -decay · ω · v / r. */
  decay: number;
}

export const AERO: AeroModel = { cd0: 0.232, cd1: 0.243, clA: 0.594, clB: 0.538, clMax: 0.326, decay: 2.0e-5 };

export interface Launch {
  /** Ball speed, m/s. */
  speed: number;
  /** Vertical launch angle, degrees. */
  launchDeg: number;
  /** Horizontal direction relative to the camera axis, degrees, positive = right. */
  azimuthDeg: number;
  /** Total spin, rpm. */
  spinRpm: number;
  /** Spin-axis tilt, degrees, positive = ball curves right. */
  axisTiltDeg: number;
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface Trajectory {
  dt: number;
  /** Packed [x, y, z] per step. */
  pos: Float64Array;
  /** Number of valid steps. */
  n: number;
  /** Flight time until the ball returns to ground level (s). */
  flightTime: number;
  landed: boolean;
}

const DEG = Math.PI / 180;

/**
 * Integrates the flight with RK4 from `start` until the ball comes back down to `groundY`
 * or `maxTime` is reached.
 */
export function simulate(
  launch: Launch,
  start: Vec3,
  groundY: number,
  maxTime = 12,
  dt = 0.005,
  aero: AeroModel = AERO,
): Trajectory {
  const g = launch.launchDeg * DEG;
  const a = launch.azimuthDeg * DEG;
  const tilt = launch.axisTiltDeg * DEG;
  const ch = Math.cos(a);
  const sh = Math.sin(a);
  // Spin axis: pure backspin is -right; tilt mixes in the vertical axis (side spin).
  const ax = -ch * Math.cos(tilt);
  const ay = Math.sin(tilt);
  const az = sh * Math.cos(tilt);

  const maxSteps = Math.ceil(maxTime / dt) + 1;
  const pos = new Float64Array(maxSteps * 3);
  let x = start.x;
  let y = start.y;
  let z = start.z;
  let vx = launch.speed * Math.cos(g) * sh;
  let vy = launch.speed * Math.sin(g);
  let vz = launch.speed * Math.cos(g) * ch;
  let omega = (launch.spinRpm * 2 * Math.PI) / 60;

  const acc = (ux: number, uy: number, uz: number, w: number, out: Float64Array) => {
    const v = Math.hypot(ux, uy, uz) || 1e-9;
    const s = (BALL_RADIUS * w) / v;
    const cd = aero.cd0 + aero.cd1 * s;
    const cl = Math.min(aero.clMax, aero.clA * Math.pow(s, aero.clB));
    // Lift direction: spinAxis × velocity (unit).
    let lx = ay * uz - az * uy;
    let ly = az * ux - ax * uz;
    let lz = ax * uy - ay * ux;
    const ln = Math.hypot(lx, ly, lz) || 1e-9;
    lx /= ln;
    ly /= ln;
    lz /= ln;
    const kd = K_AERO * cd * v;
    const kl = K_AERO * cl * v * v;
    out[0] = -kd * ux + kl * lx;
    out[1] = -GRAVITY - kd * uy + kl * ly;
    out[2] = -kd * uz + kl * lz;
  };

  const k1 = new Float64Array(3);
  const k2 = new Float64Array(3);
  const k3 = new Float64Array(3);
  const k4 = new Float64Array(3);
  let n = 0;
  let flightTime = maxTime;
  let landed = false;
  pos[0] = x;
  pos[1] = y;
  pos[2] = z;
  n = 1;
  for (let i = 1; i < maxSteps; i++) {
    const px = x;
    const py = y;
    const pz = z;
    acc(vx, vy, vz, omega, k1);
    acc(vx + 0.5 * dt * k1[0], vy + 0.5 * dt * k1[1], vz + 0.5 * dt * k1[2], omega, k2);
    acc(vx + 0.5 * dt * k2[0], vy + 0.5 * dt * k2[1], vz + 0.5 * dt * k2[2], omega, k3);
    acc(vx + dt * k3[0], vy + dt * k3[1], vz + dt * k3[2], omega, k4);
    const nvx = vx + (dt / 6) * (k1[0] + 2 * k2[0] + 2 * k3[0] + k4[0]);
    const nvy = vy + (dt / 6) * (k1[1] + 2 * k2[1] + 2 * k3[1] + k4[1]);
    const nvz = vz + (dt / 6) * (k1[2] + 2 * k2[2] + 2 * k3[2] + k4[2]);
    // Position via the same RK4 velocities (trapezoid on k-averaged velocity is adequate at dt=5ms).
    x += (dt / 2) * (vx + nvx);
    y += (dt / 2) * (vy + nvy);
    z += (dt / 2) * (vz + nvz);
    const v = Math.hypot(vx, vy, vz);
    omega *= Math.exp((-aero.decay * v * dt) / BALL_RADIUS);
    vx = nvx;
    vy = nvy;
    vz = nvz;
    if (y <= groundY && vy < 0) {
      // Interpolate the exact landing point.
      const f = py - y > 1e-12 ? (py - groundY) / (py - y) : 0;
      x = px + (x - px) * f;
      y = groundY;
      z = pz + (z - pz) * f;
      pos[i * 3] = x;
      pos[i * 3 + 1] = y;
      pos[i * 3 + 2] = z;
      n = i + 1;
      flightTime = (i - 1 + f) * dt;
      landed = true;
      break;
    }
    pos[i * 3] = x;
    pos[i * 3 + 1] = y;
    pos[i * 3 + 2] = z;
    n = i + 1;
  }
  return { dt, pos, n, flightTime, landed };
}

/** Position at time t (linear interpolation between steps, clamped to the flight). */
export function positionAt(traj: Trajectory, t: number, out: Vec3): Vec3 {
  const tc = Math.max(0, Math.min(t, traj.flightTime));
  const f = tc / traj.dt;
  let i = Math.floor(f);
  if (i >= traj.n - 1) i = traj.n - 2;
  if (i < 0) i = 0;
  let w = f - i;
  if (traj.landed && i === traj.n - 2) {
    // Last step is a partial one ending exactly at flightTime.
    const span = traj.flightTime / traj.dt - i;
    w = span > 1e-9 ? Math.min(1, (f - i) / span) : 1;
  }
  const p = traj.pos;
  const a = i * 3;
  out.x = p[a] + (p[a + 3] - p[a]) * w;
  out.y = p[a + 1] + (p[a + 4] - p[a + 1]) * w;
  out.z = p[a + 2] + (p[a + 5] - p[a + 2]) * w;
  return out;
}

export interface FlightStats {
  carry: number;
  apex: number;
  flightTime: number;
  /** Lateral deviation at landing relative to the launch direction (m, positive = right). */
  curve: number;
  /** Lateral offset at landing relative to the start line straight ahead of the camera axis. */
  side: number;
  landingAngleDeg: number;
}

export function flightStats(traj: Trajectory, launch: Launch): FlightStats {
  const p = traj.pos;
  const x0 = p[0];
  const y0 = p[1];
  const z0 = p[2];
  let apex = 0;
  for (let i = 0; i < traj.n; i++) apex = Math.max(apex, p[i * 3 + 1] - y0);
  const e = (traj.n - 1) * 3;
  const dx = p[e] - x0;
  const dz = p[e + 2] - z0;
  const a = launch.azimuthDeg * DEG;
  // Decompose landing displacement along / across the launch direction.
  const along = dx * Math.sin(a) + dz * Math.cos(a);
  const across = dx * Math.cos(a) - dz * Math.sin(a);
  const q = Math.max(0, traj.n - 2) * 3;
  const hd = Math.hypot(p[e] - p[q], p[e + 2] - p[q + 2]);
  const landingAngleDeg = Math.atan2(p[q + 1] - p[e + 1], hd || 1e-9) / DEG;
  return { carry: Math.hypot(along, across), apex, flightTime: traj.flightTime, curve: across, side: dx, landingAngleDeg };
}
