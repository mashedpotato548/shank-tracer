// Usage: tsx scripts/run-video.ts <video> <outDir> [ballX ballY ballT]
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { analyze } from '../src/core/analyze';
import { FfmpegSource } from './ffsource';

const [file, out, bx, by, bt] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const src = new FfmpegSource(file);
console.log(`video ${src.width}x${src.height} ${src.duration.toFixed(2)}s ${src.pts.length} frames`);
const t0 = Date.now();
const res = await analyze(src, { debug: (w, d) => {
    if (w === 'refs') {
      const r = d as { before: { w: number; h: number; data: Uint8Array }; after: { w: number; h: number; data: Uint8Array } };
      for (const k of ['before', 'after'] as const) writeFileSync(`${out}/${k}.pgm`, Buffer.concat([Buffer.from(`P5\n${r[k].w} ${r[k].h}\n255\n`), Buffer.from(r[k].data)]));
    } else if (w === 'frames') {
      const r = d as { frames: { t: number; cands: { x: number; y: number; area: number; peak: number; sign: number }[] }[]; impactIndex: number };
      writeFileSync(`${out}/frames.json`, JSON.stringify(r));
    } else console.log(w, JSON.stringify(d));
  }, manualBall: bx ? { x: Number(bx), y: Number(by), t: Number(bt) } : undefined });
const l = res.path.launch;
console.log(
  `ball ${res.ball.x.toFixed(1)},${res.ball.y.toFixed(1)} d=${res.ball.diameter.toFixed(1)} conf=${res.ballConfidence.toFixed(2)} | t0=${res.path.t0.toFixed(3)} obs=${res.track.observations.length} ` +
    `seen=${(res.path.seenUntil - res.path.t0).toFixed(2)}s rms=${res.track.rms.toFixed(2)} | speed ${l.speed.toFixed(1)} launch ${l.launchDeg.toFixed(1)} az ${l.azimuthDeg.toFixed(1)} spin ${l.spinRpm.toFixed(0)} tilt ${l.axisTiltDeg.toFixed(1)} | ` +
    `carry ${res.path.stats.carry.toFixed(0)} apex ${res.path.stats.apex.toFixed(1)} flight ${res.path.stats.flightTime.toFixed(1)}s cam h=${res.track.calibration.camera.h.toFixed(2)} z=${res.track.calibration.ball.z.toFixed(1)} pitch=${((res.track.calibration.camera.pitch * 180) / Math.PI).toFixed(1)} ${Date.now() - t0}ms`,
);
console.log(res.track.observations.map((o) => `${(o.t - res.path.t0).toFixed(3)}:${o.x.toFixed(0)},${o.y.toFixed(0)}`).join(' '));
writeFileSync(`${out}/result.json`, JSON.stringify({ ball: res.ball, t0: res.path.t0, tEnd: res.path.tEnd, step: res.path.step, xs: Array.from(res.path.xs), ys: Array.from(res.path.ys), obs: res.track.observations, w: res.width, h: res.height, horizonY: res.shake.horizon, shake: { t: Array.from(res.shake.t), a: Array.from(res.shake.a), b: Array.from(res.shake.b), tx: Array.from(res.shake.tx), ty: Array.from(res.shake.ty), px: Array.from(res.shake.px), py: Array.from(res.shake.py) }, rows: Array.from(res.path.rows), seenUntil: res.path.seenUntil, stats: res.path.stats, launch: res.path.launch, cam: res.track.calibration }));
void execFileSync;
{
  // Model-vs-observation residuals (pixels), to judge the quality of the fit.
  const { simulate, positionAt } = await import('../src/core/physics');
  const { project } = await import('../src/core/camera');
  const cal = res.track.calibration;
  const traj = simulate(res.track.launch, cal.ball, cal.ball.y, 3);
  const w = { x: 0, y: 0, z: 0 };
  const p = { x: 0, y: 0 };
  console.log(
    'residuals ' +
      res.track.observations
        .map((o) => {
          positionAt(traj, Math.max(0, o.t - res.track.t0), w);
          project(cal.camera, w, p);
          return `${(o.t - res.track.t0).toFixed(2)}:${(o.x - p.x).toFixed(1)},${(o.y - p.y).toFixed(1)}`;
        })
        .join(' '),
  );
}
