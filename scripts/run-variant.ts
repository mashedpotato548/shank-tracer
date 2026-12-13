// Stress test of the ball detection on a real clip made harder.
// Usage: tsx scripts/run-variant.ts <video> <plain|yellow|dark> [start end]
//   yellow: everything white turns yellow (a coloured ball, or low evening light)
//   dark:   the picture in negative (a ball in silhouette on bright ground)
//   start/end: only that part of the clip is given to the analysis, as after trimming
import { analyze, windowed, type Frame, type FrameSource } from '../src/core/analyze';
import { FfmpegSource } from './ffsource';

const [file, mode = 'plain', a, b] = process.argv.slice(2);
const base = new FfmpegSource(file);

function alter(rgba: Uint8ClampedArray | Uint8Array): void {
  if (mode === 'dark') {
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = 255 - rgba[i];
      rgba[i + 1] = 255 - rgba[i + 1];
      rgba[i + 2] = 255 - rgba[i + 2];
    }
  } else if (mode === 'yellow') {
    for (let i = 0; i < rgba.length; i += 4) {
      const r = rgba[i];
      const g = rgba[i + 1];
      const bl = rgba[i + 2];
      const lo = Math.min(r, g, bl);
      const hi = Math.max(r, g, bl);
      const w = Math.min(1, Math.max(0, (lo - 80) / 60)) * Math.max(0, 1 - (hi - lo) / 90);
      rgba[i + 2] = bl * (1 - 0.8 * w);
    }
  }
}

let src: FrameSource = {
  width: base.width,
  height: base.height,
  duration: base.duration,
  audio: () => base.audio(),
  async *frames(s: number, e: number, m: number): AsyncGenerator<Frame, void, unknown> {
    for await (const f of base.frames(s, e, m)) {
      alter(f.rgba);
      yield f;
    }
  },
};
if (a) src = windowed(src, { start: Number(a), end: Number(b) });

const t0 = Date.now();
try {
  const res = await analyze(src, {
    debug: (w, d) => {
      if (w === 'balls' || w === 'anchor' || w === 'fail') console.log(w, JSON.stringify(d));
    },
  });
  console.log(
    `OK ${mode} ball ${res.ball.x.toFixed(1)},${res.ball.y.toFixed(1)} d=${res.ball.diameter.toFixed(1)} ${res.ball.channel}${res.ball.sign} conf=${res.ballConfidence.toFixed(2)} t0=${res.path.t0.toFixed(3)} obs=${res.track.observations.length} ` +
      `seen=${(res.path.seenUntil - res.path.t0).toFixed(2)}s flight ${res.path.stats.flightTime.toFixed(1)}s apex ${res.path.stats.apex.toFixed(1)} rms=${res.track.rms.toFixed(2)} ${Date.now() - t0}ms`,
  );
} catch (e) {
  console.log(`FAIL ${mode} ${(e as Error).message}`);
}
