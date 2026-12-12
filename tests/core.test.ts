import { describe, expect, it } from 'vitest';
import { analyze, type Frame, type FrameSource } from '../src/core/analyze';
import { headAt } from '../src/core/tracer';
import { flightStats } from '../src/core/physics';
import { SynthClip, defaultScene, type Scene } from './synth';

class SynthSource implements FrameSource {
  width: number;
  height: number;
  duration: number;
  private full: Uint8ClampedArray;
  constructor(readonly clip: SynthClip) {
    this.width = clip.scene.width;
    this.height = clip.scene.height;
    this.duration = clip.scene.duration;
    this.full = new Uint8ClampedArray(this.width * this.height * 4);
  }
  async *frames(start: number, end: number, maxLongSide: number): AsyncGenerator<Frame, void, unknown> {
    const { fps } = this.clip.scene;
    const k = Math.max(1, Math.ceil(Math.max(this.width, this.height) / maxLongSide));
    const w = Math.floor(this.width / k);
    const h = Math.floor(this.height / k);
    const small = k > 1 ? new Uint8ClampedArray(w * h * 4) : this.full;
    for (let i = Math.ceil(start * fps - 1e-6); i / fps <= end + 1e-6 && i / fps < this.duration; i++) {
      const t = this.clip.render(i, this.full);
      if (k > 1)
        for (let y = 0; y < h; y++)
          for (let x = 0; x < w; x++) {
            const s = (y * k * this.width + x * k) * 4;
            const d = (y * w + x) * 4;
            small[d] = this.full[s];
            small[d + 1] = this.full[s + 1];
            small[d + 2] = this.full[s + 2];
            small[d + 3] = 255;
          }
      yield { t, w, h, rgba: small };
    }
  }
}

async function run(over: Partial<Scene>, label: string) {
  const clip = new SynthClip(defaultScene(over));
  const src = new SynthSource(clip);
  const t0 = Date.now();
  const res = await analyze(src);
  const sc = clip.scene;
  const truthStats = flightStats(clip.traj, sc.launch);
  // Compare the drawn path to the true ball position through the whole flight.
  let worst = 0;
  let worstSeen = 0;
  let sum = 0;
  let n = 0;
  const p = { x: 0, y: 0 };
  for (let t = sc.impactTime + 0.02; t < sc.impactTime + clip.traj.flightTime; t += 0.05) {
    const hd = headAt(res.path, t);
    if (!hd || !clip.truth(t, p)) continue;
    if (p.x < 0 || p.y < 0 || p.x > sc.width || p.y > sc.height) continue;
    const e = Math.hypot(hd.x * res.width - p.x, hd.y * res.height - p.y);
    worst = Math.max(worst, e);
    if (t <= res.path.seenUntil) worstSeen = Math.max(worstSeen, e);
    sum += e;
    n++;
  }
  const l = res.path.launch;
  console.log(
    `${label}: obs=${res.track.observations.length} seen=${(res.path.seenUntil - res.path.t0).toFixed(2)}s rms=${res.track.rms.toFixed(2)} ` +
      `pathErr mean=${(sum / n).toFixed(1)} worstSeen=${worstSeen.toFixed(1)} worst=${worst.toFixed(1)}px | ` +
      `t0 ${res.path.t0.toFixed(4)} (${sc.impactTime}) speed ${l.speed.toFixed(1)} (${sc.launch.speed}) launch ${l.launchDeg.toFixed(1)} (${sc.launch.launchDeg}) ` +
      `az ${l.azimuthDeg.toFixed(1)} (${sc.launch.azimuthDeg}) spin ${l.spinRpm.toFixed(0)} (${sc.launch.spinRpm}) tilt ${l.axisTiltDeg.toFixed(1)} (${sc.launch.axisTiltDeg}) | ` +
      `carry ${res.path.stats.carry.toFixed(0)} (${truthStats.carry.toFixed(0)}) apex ${res.path.stats.apex.toFixed(1)} (${truthStats.apex.toFixed(1)}) ` +
      `ball ${res.ball.x.toFixed(1)},${res.ball.y.toFixed(1)} d=${res.ball.diameter.toFixed(1)} (${clip.ballPx.x.toFixed(1)},${clip.ballPx.y.toFixed(1)} d=${clip.ballDiameterPx.toFixed(1)}) ${Date.now() - t0}ms`,
  );
  return { res, clip, worst, worstSeen, mean: sum / n };
}

describe('synthetic clips', () => {
  it('traces a 7-iron', async () => {
    const r = await run({}, '7-iron');
    expect(Math.hypot(r.res.ball.x - r.clip.ballPx.x, r.res.ball.y - r.clip.ballPx.y)).toBeLessThan(2);
    expect(r.worstSeen).toBeLessThan(10);
    expect(r.mean).toBeLessThan(4);
    expect(r.worst).toBeLessThan(25);
  }, 240000);
});
