import { readFileSync } from 'node:fs';
import { findAddressBall } from '../src/core/detect';
const [dir, bx, by] = process.argv.slice(2);
const load = (f: string) => {
  const b = readFileSync(f);
  const head = b.subarray(0, 20).toString('latin1').match(/^P5\n(\d+) (\d+)\n255\n/)!;
  return { w: +head[1], h: +head[2], data: new Uint8Array(b.subarray(head[0].length)) };
};
const before = load(`${dir}/before.pgm`), after = load(`${dir}/after.pgm`);
const all: Record<string, number>[] = [];
const r = findAddressBall(before, after, Math.max(before.w, before.h) / 1920, undefined, (o) => all.push(o as Record<string, number>));
console.log('picked', r);
console.log('top', all.sort((a, b) => b.score - a.score).slice(0, 4));
console.log('near truth', all.filter((o) => Math.hypot(o.x - +bx, o.y - +by) < 25));
