/** Renders the clip with the tracer burnt in and encodes it to an MP4 file. */
import {
  BufferTarget,
  CanvasSource,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  Mp4OutputFormat,
  Output,
  QUALITY_HIGH,
  VideoSampleSink,
  canEncodeVideo,
  type VideoCodec,
} from 'mediabunny';
import type { Analysis, ClipRange } from '../core/analyze';
import type { TracePath } from '../core/tracer';
import { drawTracer, type TracerStyle } from '../render/tracer';
import type { VideoFileSource } from './source';

export interface ExportOptions {
  path: TracePath;
  analysis: Analysis;
  style: TracerStyle;
  /** Long side of the exported video. */
  maxLongSide?: number;
  onProgress?: (fraction: number) => void;
  signal?: AbortSignal;
  /** Only this part of the clip is exported, when it was shortened. */
  range?: ClipRange | null;
}

export async function exportVideo(src: VideoFileSource, opts: ExportOptions): Promise<Blob> {
  const cap = opts.maxLongSide ?? 1920;
  const k = Math.min(1, cap / Math.max(src.width, src.height));
  // H.264 wants even dimensions.
  const w = Math.max(2, Math.round((src.width * k) / 2) * 2);
  const h = Math.max(2, Math.round((src.height * k) / 2) * 2);
  const canvas = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
  const ctx = canvas.getContext('2d') as OffscreenCanvasRenderingContext2D;

  let codec: VideoCodec | null = null;
  for (const c of ['avc', 'hevc', 'vp9', 'av1', 'vp8'] as VideoCodec[]) {
    if (await canEncodeVideo(c, { width: w, height: h })) {
      codec = c;
      break;
    }
  }
  if (!codec) throw new Error("L'encodage vidéo n'est pas disponible sur cet appareil");

  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  const video = new CanvasSource(canvas, { codec, bitrate: QUALITY_HIGH, keyFrameInterval: 1 });
  output.addVideoTrack(video);

  // Original sound is copied as is when the container accepts its codec.
  let audio: EncodedAudioPacketSource | null = null;
  const track = src.audioTrack;
  try {
    const ac = track ? await track.getCodec() : null;
    if (track && ac && new Mp4OutputFormat().getSupportedAudioCodecs().includes(ac)) {
      audio = new EncodedAudioPacketSource(ac);
      output.addAudioTrack(audio);
    }
  } catch {
    audio = null;
  }
  await output.start();

  // Phone videos often carry a few frames, and the audio codec's lead-in, before time zero: those
  // are not part of the clip. Video starts at zero; audio keeps its lead-in by shifting everything.
  const from = Math.max(0, opts.range?.start ?? 0);
  const to = opts.range ? opts.range.end : Infinity;
  let shift = 0;
  if (audio && track && from === 0) {
    try {
      shift = Math.max(0, -(await track.getFirstTimestamp()));
    } catch {
      shift = 0;
    }
  }
  const audioDone = (async () => {
    if (!audio || !track) return;
    const sink = new EncodedPacketSink(track);
    const config = await track.getDecoderConfig();
    let first = true;
    for await (const packet of sink.packets()) {
      if (opts.signal?.aborted) return;
      if (packet.timestamp < from) continue;
      if (packet.timestamp >= to) break;
      const moved = shift || from ? packet.clone({ timestamp: packet.timestamp - from + shift }) : packet;
      await audio.add(moved, first && config ? { decoderConfig: config } : undefined);
      first = false;
    }
    audio.close();
  })();

  const sink = new VideoSampleSink(src.video);
  const origin = Math.max(0, src.firstTimestamp, from);
  const span = Math.max(0.1, Math.min(src.duration, to) - origin);
  let n = 0;
  for await (const sample of sink.samples(origin, Number.isFinite(to) ? to : undefined)) {
    if (opts.signal?.aborted) {
      sample.close();
      await output.cancel();
      throw new DOMException('Export annulé', 'AbortError');
    }
    const t = sample.timestamp;
    const d = sample.duration;
    if (t < origin - 1e-4) {
      sample.close();
      continue;
    }
    sample.draw(ctx, 0, 0, w, h);
    sample.close();
    drawTracer(ctx, opts.path, opts.analysis.shake, opts.analysis.width, opts.analysis.height, t, 0, 0, w, h, opts.style);
    await video.add(Math.max(0, t - from + shift), d > 0 ? d : undefined);
    if (++n % 5 === 0) opts.onProgress?.(Math.min(1, (t - origin) / span));
  }
  video.close();
  await audioDone;
  await output.finalize();
  opts.onProgress?.(1);
  const buffer = (output.target as BufferTarget).buffer as ArrayBuffer;
  return new Blob([buffer], { type: 'video/mp4' });
}
