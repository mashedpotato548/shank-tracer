// Usage: tsx scripts/dbg-ts.ts <video> — container timestamps of the first video and audio packets.
import { ALL_FORMATS, EncodedPacketSink, FilePathSource, Input } from 'mediabunny';
const input = new Input({ source: new FilePathSource(process.argv[2]), formats: ALL_FORMATS });
const v = await input.getPrimaryVideoTrack();
const a = await input.getPrimaryAudioTrack();
if (v) {
  const s = new EncodedPacketSink(v);
  const out: number[] = [];
  for await (const p of s.packets()) {
    out.push(p.timestamp);
    if (out.length >= 400) break;
  }
  out.sort((x, y) => x - y);
  console.log('video first', out.slice(0, 4).map((t) => t.toFixed(4)).join(' '), 'firstTimestamp', await v.getFirstTimestamp(), 'codec', v.codec, 'rot', v.rotation, 'display', await v.getDisplayWidth?.(), await v.getDisplayHeight?.());
}
if (a) {
  const s = new EncodedPacketSink(a);
  const out: number[] = [];
  for await (const p of s.packets()) {
    out.push(p.timestamp);
    if (out.length >= 4) break;
  }
  console.log('audio first', out.map((t) => t.toFixed(4)).join(' '), 'codec', a.codec, 'rate', a.sampleRate);
}
