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

  /**
   * The frames between two instants, each drawn on the same canvas and handed over without being
   * read back: what a preview needs to play the clip by itself.
   */
  async *shots(start: number, end: number, maxLongSide: number): AsyncGenerator<{ t: number; canvas: HTMLCanvasElement }, void, unknown> {
    const { w, h } = this.scaled(maxLongSide);
    const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
    const sink = new VideoSampleSink(this.video);
    for await (const sample of sink.samples(Math.max(start, this.firstTimestamp), end)) {
      const t = sample.timestamp;
      if (t < start - 1e-4) {
        sample.close();
        continue;
      }
      sample.draw(ctx, 0, 0, w, h);
      sample.close();
      yield { t, canvas };
    }
  }

  /** One frame, the one shown at time `t`, on a canvas of its own. */
  async still(t: number, maxLongSide: number): Promise<{ canvas: HTMLCanvasElement; t: number } | null> {
    const { w, h } = this.scaled(maxLongSide);
    const sink = new VideoSampleSink(this.video);
    const sample = (await sink.getSample(Math.max(t, this.firstTimestamp))) ?? (await sink.getSample(this.firstTimestamp));
    if (!sample) return null;
    const canvas = Object.assign(document.createElement('canvas'), { width: w, height: h });
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
    ctx.imageSmoothingQuality = 'high';
    sample.draw(ctx, 0, 0, w, h);
    const at = sample.timestamp;
    sample.close();
    return { canvas, t: at };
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
    // Sample index must map to media time: pad a late start, and drop what comes before time zero
    // (codec priming such as AAC's or Opus's lead-in carries negative timestamps).
    const lead = Math.round(origin * rate);
    const skip = Math.max(0, -lead);
    const samples = new Float32Array(Math.max(0, lead) + Math.max(0, total - skip));
    let o = Math.max(0, lead);
    let drop = skip;
    for (const c of chunks) {
      if (drop >= c.length) {
        drop -= c.length;
        continue;
      }
      const part = drop ? c.subarray(drop) : c;
      drop = 0;
      samples.set(part, o);
      o += part.length;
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
