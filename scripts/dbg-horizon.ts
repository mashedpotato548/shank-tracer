import { execFileSync } from 'node:child_process';
import { estimateHorizon } from '../src/core/camera';
const [file, t, w, h] = process.argv.slice(2);
const raw = execFileSync('ffmpeg', ['-v', 'error', '-ss', t, '-i', file, '-frames:v', '1', '-vf', `scale=${w}:${h}`, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], { maxBuffer: 1 << 28 });
const W = +w, H = +h;
console.log('horizon', estimateHorizon(new Uint8Array(raw), W, H));
// Row-median brightness profile, for inspection.
const out: string[] = [];
for (let y = 0; y < H; y += 8) {
  const v: number[] = [];
  for (let x = 0; x < W; x += 4) { const i = (y * W + x) * 4; v.push((raw[i] + 2 * raw[i + 1] + raw[i + 2]) / 4); }
  v.sort((a, b) => a - b);
  out.push(`${y}:${Math.round(v[v.length >> 1])}`);
}
console.log(out.join(' '));
