// tsx scripts/zz-stab.ts <video> <out.json> <start> <end>
import { writeFileSync } from 'node:fs';
import { estimateHorizon } from '../src/core/camera';
import { whiteness } from '../src/core/detect';
import { Stabilizer } from '../src/core/stabilize';
import { FfmpegSource } from './ffsource';
const [file, out, a, b] = process.argv.slice(2);
const src = new FfmpegSource(file);
let stab: Stabilizer | null = null;
const t: number[] = [];
const m: number[] = [];
const px: number[] = [];
const py: number[] = [];
let hz: number | null = null;
let w = 0, h = 0;
for await (const f of src.frames(Number(a), Number(b), 1920)) {
  w = f.w; h = f.h;
  if (!stab) { hz = process.env.NOHZ ? null : estimateHorizon(f.rgba, f.w, f.h); stab = new Stabilizer(hz); }
  const s = stab.push(whiteness(f.rgba, f.w, f.h));
  t.push(f.t); m.push(...s.m); px.push(s.px); py.push(s.py);
}
writeFileSync(out, JSON.stringify({ w, h, t0: t[0], horizonY: hz, shake: { t, m, px, py } }));
console.log('frames', t.length, 'horizon', hz);
