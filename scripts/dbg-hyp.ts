// Usage: tsx scripts/dbg-hyp.ts <outDir>  — lists the early image-space hypotheses for a saved run.
import { readFileSync } from 'node:fs';
import { sceneGeometry } from '../src/core/camera';
import { earlyHypotheses, impactWindow, type TrackInput } from '../src/core/track';
const dir = process.argv[2];
const fr = JSON.parse(readFileSync(`${dir}/frames.json`, 'utf8'));
const r = JSON.parse(readFileSync(`${dir}/result.json`, 'utf8'));
const geometry = sceneGeometry(r.ball, r.ball.diameter, r.w, r.h, r.horizonY);
const inp: TrackInput = { frames: fr.frames, impactIndex: fr.impactIndex, ball: r.ball, width: r.w, height: r.h, geometry, t0Hint: r.t0Hint };
console.log('window', impactWindow(inp), 'tImp', fr.frames[fr.impactIndex].t, 'ball', r.ball.x, r.ball.y, r.ball.diameter);
for (const h of earlyHypotheses(inp, Math.max(r.w, r.h) / 1920)) console.log(h);
