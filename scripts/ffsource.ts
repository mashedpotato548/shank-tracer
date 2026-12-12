/** Node-side FrameSource backed by ffmpeg, for running the analysis on real clips outside a browser. */
import { execFileSync, spawn } from 'node:child_process';
import type { Frame, FrameSource } from '../src/core/analyze';

export class FfmpegSource implements FrameSource {
  width: number;
  height: number;
  duration: number;
  pts: number[];
  constructor(readonly file: string) {
    const info = JSON.parse(
      execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:stream_side_data=rotation:frame=pts_time', '-of', 'json', file], {
        maxBuffer: 1 << 28,
      }).toString(),
    );
    const st = info.streams[0];
    const side = (st.side_data_list ?? []).find((d: { rotation?: number }) => d.rotation !== undefined);
    const rot = Math.abs(Number(side?.rotation ?? 0)) % 180 === 90;
    this.width = rot ? st.height : st.width;
    this.height = rot ? st.width : st.height;
    this.pts = info.frames.map((f: { pts_time: string }) => Number(f.pts_time)).sort((a: number, b: number) => a - b);
    this.duration = this.pts[this.pts.length - 1] + (this.pts[1] - this.pts[0]);
  }

  async audio(): Promise<{ sampleRate: number; samples: Float32Array } | null> {
    try {
      const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', this.file, '-ac', '1', '-ar', '48000', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
      return { sampleRate: 48000, samples: new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength >> 2).slice() };
    } catch {
      return null;
    }
  }

  async *frames(start: number, end: number, maxLongSide: number): AsyncGenerator<Frame, void, unknown> {
    const k = Math.min(1, maxLongSide / Math.max(this.width, this.height));
    const w = Math.max(2, Math.round((this.width * k) / 2) * 2);
    const h = Math.max(2, Math.round((this.height * k) / 2) * 2);
    const size = w * h * 4;
    const ff = spawn('ffmpeg', ['-v', 'error', '-i', this.file, '-vf', `scale=${w}:${h}:flags=area`, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const buf = new Uint8Array(size);
    let fill = 0;
    let index = 0;
    try {
      for await (const chunk of ff.stdout as AsyncIterable<Buffer>) {
        let off = 0;
        while (off < chunk.length) {
          const take = Math.min(size - fill, chunk.length - off);
          buf.set(chunk.subarray(off, off + take), fill);
          fill += take;
          off += take;
          if (fill === size) {
            fill = 0;
            const t = this.pts[index++] ?? index / 30;
            if (t > end + 1e-6) return;
            if (t >= start - 1e-6) yield { t, w, h, rgba: buf };
          }
        }
      }
    } finally {
      ff.kill();
    }
  }
}
