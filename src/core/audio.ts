/**
 * Impact detection from sound. A struck golf ball produces a very sharp, loud click that stands far
 * above anything else in a typical clip, which pins the impact to a millisecond or so — far better
 * than what a 30 or 60 fps video can resolve.
 */

export interface Transient {
  /** Time of the onset in seconds. */
  t: number;
  /** High-frequency energy of the click. */
  energy: number;
  /** Energy relative to the typical loudness of the clip. */
  prominence: number;
}

export function findTransients(samples: Float32Array, sampleRate: number, max = 3): Transient[] {
  const win = Math.max(8, Math.round(sampleRate * 0.002));
  const n = Math.floor(samples.length / win);
  if (n < 20) return [];
  const e = new Float32Array(n);
  let prev = samples[0];
  for (let i = 0; i < n; i++) {
    let s = 0;
    const o = i * win;
    for (let k = 0; k < win; k++) {
      // First difference = crude high-pass: keeps the click, drops wind rumble and voices.
      const d = samples[o + k] - prev;
      prev = samples[o + k];
      s += d * d;
    }
    e[i] = s;
  }
  const sorted = Float32Array.from(e).sort();
  const median = sorted[n >> 1] + 1e-12;
  const order = Array.from(e.keys()).sort((a, b) => e[b] - e[a]);
  const out: Transient[] = [];
  for (const i of order) {
    if (out.length >= max) break;
    const prominence = e[i] / median;
    if (prominence < 200) break;
    // Walk back to the onset: the first window of the burst that rises above 10 % of the peak.
    let j = i;
    while (j > 0 && i - j < 10 && e[j - 1] > 0.1 * e[i]) j--;
    const t = (j * win) / sampleRate;
    if (out.some((p) => Math.abs(p.t - t) < 0.25)) continue;
    // Refine inside the onset window to the first sample that jumps.
    let peak = 0;
    for (let k = 0; k < win; k++) peak = Math.max(peak, Math.abs(samples[j * win + k] - samples[Math.max(0, j * win + k - 1)]));
    let k0 = 0;
    for (let k = 0; k < win; k++) {
      if (Math.abs(samples[j * win + k] - samples[Math.max(0, j * win + k - 1)]) > 0.25 * peak) {
        k0 = k;
        break;
      }
    }
    out.push({ t: t + k0 / sampleRate, energy: e[i], prominence });
  }
  // Only keep clicks comparable to the loudest one.
  return out.filter((p) => p.energy >= 0.05 * out[0].energy);
}
