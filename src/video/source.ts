/** Frame-accurate access to a video file in the browser (WebCodecs through Mediabunny). */
import { ALL_FORMATS, AudioSampleSink, BlobSource, Input, VideoSampleSink, type InputAudioTrack, type InputVideoTrack } from 'mediabunny';
import type { Frame, FrameSource } from '../core/analyze';

export class VideoFileSource implements FrameSource {
  width = 0;
  height = 0;
  duration = 0;
  firstTimestamp = 0;
  private canvas: OffscreenCanvas | HTMLCanvasElement | null = null;
  private ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null;

  private constructor(
    readonly blob: Blob,
    readonly input: Input,
    readonly video: InputVideoTrack,
    readonly audioTrack: InputAudioTrack | null,
  ) {}

  static async open(blob: Blob): Promise<VideoFileSource> {
    const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new Error('Aucune piste vidéo dans ce fichier');
    if (!(await video.canDecode())) throw new Error('Ce format vidéo ne peut pas être décodé sur cet appareil');
    let audio: InputAudioTrack | null = null;
    try {
      audio = await input.getPrimaryAudioTrack();
    } catch {
      audio = null;
    }
    const src = new VideoFileSource(blob, input, video, audio);
    src.width = await video.getDisplayWidth();
    src.height = await video.getDisplayHeight();
    src.firstTimestamp = await video.getFirstTimestamp();
    src.duration = await video.computeDuration();
    return src;
  }

  /** Size of the analysis frames for a given long-side cap. */
  scaled(maxLongSide: number): { w: number; h: number } {
    const k = Math.min(1, maxLongSide / Math.max(this.width, this.height));
    return { w: Math.max(2, Math.round(this.width * k)), h: Math.max(2, Math.round(this.height * k)) };
  }

  async *frames(start: number, end: number, maxLongSide: number): AsyncGenerator<Frame, void, unknown> {
    const { w, h } = this.scaled(maxLongSide);
    if (!this.canvas || this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
      this.ctx = this.canvas.getContext('2d', { willReadFrequently: true }) as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D;
    }
    const ctx = this.ctx as CanvasRenderingContext2D;
    ctx.imageSmoothingQuality = 'high';
    const sink = new VideoSampleSink(this.video);
    for await (const sample of sink.samples(Math.max(start, this.firstTimestamp), end)) {
      const t = sample.timestamp;
      sample.draw(ctx, 0, 0, w, h);
      sample.close();
      if (t < start - 1e-4) continue;
      yield { t, w, h, rgba: ctx.getImageData(0, 0, w, h).data };
    }
  }

  /** Mono mix of the sound track (capped to 3 minutes). */
  async audio(): Promise<{ sampleRate: number; samples: Float32Array } | null> {
    const track = this.audioTrack;
    if (!track || !(await track.canDecode())) return null;
    const sink = new AudioSampleSink(track);
    const chunks: Float32Array[] = [];
    let rate = 0;
    let total = 0;
    let origin = -1;
    for await (const s of sink.samples(0, Math.min(this.duration, 180))) {
      rate = s.sampleRate;
      if (origin < 0) origin = s.timestamp;
      const n = s.numberOfFrames;
      const mono = new Float32Array(n);
      const tmp = new Float32Array(n);
      for (let c = 0; c < s.numberOfChannels; c++) {
        s.copyTo(tmp, { planeIndex: c, format: 'f32-planar' });
        for (let i = 0; i < n; i++) mono[i] += tmp[i];
      }
      s.close();
      chunks.push(mono);
      total += n;
    }
    if (!rate || !total) return null;
    // Pad the start so that sample index maps to media time.
    const lead = Math.max(0, Math.round(origin * rate));
    const samples = new Float32Array(lead + total);
    let o = lead;
    for (const c of chunks) {
      samples.set(c, o);
      o += c.length;
    }
    return { sampleRate: rate, samples };
  }

  dispose(): void {
    try {
      this.input.dispose();
    } catch {
      /* already released */
    }
  }
}
