import {
  ALL_FORMATS, AudioSample, AudioSampleSource, BlobSource, BufferTarget, Conversion, getFirstEncodableAudioCodec, Input, Mp4OutputFormat, Output, QUALITY_HIGH, QUALITY_LOW, QUALITY_MEDIUM, QUALITY_VERY_HIGH,
  QUALITY_VERY_LOW, Quality, WebMOutputFormat,
} from 'mediabunny';
import { autoVideoBitrate } from './codec-service';
import { decodeClips, limit, MIX_RATE, mixClipsInto, mixNeeded, type AudioMix, type DecodedClip } from './audio-clips';
import type { Marker, VideoContainer, VideoRedaction } from '@/shared/types';
import { chaptersText } from './chapters';
import { applyRedactions, activeRedactions } from './redaction';
import { activeOverlays, burnOverlays, type VideoOverlay } from './video-overlays';
import { encodeProgress, ENCODE_SHARE, type ExportStage } from './export-progress';
import type { Watermark } from '@/editor/types';
import { AppError } from '@/shared/utils/errors';
import { scaledSize } from './video-size';
import { clipCuts, joinParts, keptRanges, recordingCuts, type JoinClip, type TimeRange } from './join-service';

export { RESOLUTIONS, scaledSize } from './video-size';

export interface ExportOptions {
  container: VideoContainer;
  /** Seconds. Omit for the full length. */
  trimStart?: number;
  trimEnd?: number;
  /** 0–1 while the video is encoded (stays below 1 until the file is written). */
  onProgress?: (progress: number) => void;
  /** Encoding finished: the file is now being written. */
  onStage?: (stage: ExportStage) => void;
  signal?: AbortSignal;
  hardwareAcceleration?: 'no-preference' | 'prefer-hardware' | 'prefer-software';
  /** Drop every audio track (video is copied untouched when the format stays the same). */
  removeAudio?: boolean;
  /** Target size of the short side (480, 720, 1080, 1440, 2160). Omit to keep the original size. */
  resolution?: number | null;
  /** Encoding quality; omit to copy the video when possible. */
  quality?: VideoQuality | null;
  /** Output frame rate; omit to keep the original. */
  frameRate?: number | null;
  /** Frame-accurate cuts (re-encodes) instead of cutting at the nearest key frame. */
  precise?: boolean;
  /** Privacy regions (blur / pixelate / solid mask) burned into the video. */
  redactions?: VideoRedaction[];
  /** Drawings burned into the frames (Advanced Video Editor), and a watermark on every frame. */
  overlays?: VideoOverlay[];
  watermark?: Watermark | null;
  /** Chapters, written into the file's description / comment metadata. */
  chapters?: Marker[];
  /** Added audio (uploaded files, voice-overs) mixed with the recording's sound, and that sound's volume. */
  audioMix?: AudioMix | null;
  /** Parts cut out of the middle (seconds on the recording's timeline); the rest is joined up. */
  cuts?: Array<TimeRange & { clipId?: string }>;
  /** Other videos joined before or after the recording. */
  joins?: JoinClip[];
}

export type VideoQuality = 'very-high' | 'high' | 'medium' | 'low' | 'very-low';

const QUALITY: Record<VideoQuality, Quality> = {
  'very-high': QUALITY_VERY_HIGH,
  high: QUALITY_HIGH,
  medium: QUALITY_MEDIUM,
  low: QUALITY_LOW,
  'very-low': QUALITY_VERY_LOW,
};

export interface ExportResult {
  blob: Blob;
  mimeType: string;
  /** True when the video stream was re-encoded (format change); false when packets were copied. */
  reencoded: boolean;
}

/**
 * Converts and/or trims a recording entirely in the browser using WebCodecs (via mediabunny).
 * No data leaves the device. The source blob is never modified.
 *
 * WebM → WebM trims copy compressed packets (fast, lossless, cut at the nearest key frame);
 * WebM → MP4 re-encodes video to H.264 when the source codec is not allowed in MP4.
 */
export async function exportVideo(source: Blob, options: ExportOptions): Promise<ExportResult> {
  const input = new Input({ source: new BlobSource(source), formats: ALL_FORMATS });
  const format = options.container === 'mp4' ? new Mp4OutputFormat({ fastStart: 'in-memory' }) : new WebMOutputFormat();
  const target = new BufferTarget();
  const output = new Output({ format, target });

  const trim = options.trimStart !== undefined || options.trimEnd !== undefined
    ? { start: options.trimStart, end: options.trimEnd }
    : undefined;

  // The real length: a recording's stored duration can be shorter, which filled the bar far too early.
  const fullSec = await input.computeDuration().catch(() => 0);
  // Cut & join is a second pass over the finished video: the first pass is half of the bar then.
  const assembling = Boolean(options.cuts?.length || options.joins?.length);
  const userProgress = options.onProgress;
  const userStage = options.onStage;
  options = {
    ...options,
    onProgress: userProgress ? (p) => userProgress(assembling ? p * 0.5 : p) : undefined,
    onStage: userStage ? (st) => { if (!assembling) userStage(st); } : undefined,
  };
  const totalSec = Math.max(0, Math.min(options.trimEnd ?? fullSec, fullSec) - (options.trimStart ?? 0));
  let encodedSec = 0;
  let stage: ExportStage = 'encoding';
  const reportEncoded = (doneSec: number) => {
    encodedSec = Math.max(encodedSec, doneSec);
    options.onProgress?.(encodeProgress(encodedSec, totalSec));
    if (stage === 'encoding' && totalSec > 0 && encodedSec / totalSec >= 0.995) {
      stage = 'finishing';
      options.onStage?.(stage);
    }
  };
  /** Frames are being re-encoded, so progress is counted frame by frame. */
  let countsFrames = false;

  // Added audio: mixed into the recording's own sound, or (no sound to keep) written as a track of its own.
  const offset0 = options.trimStart ?? 0;
  const mix = !options.removeAudio && mixNeeded(options.audioMix, offset0, options.trimEnd ?? Infinity) ? options.audioMix! : null;
  let decoded: DecodedClip[] = [];
  if (mix) {
    try {
      decoded = await decodeClips(mix.clips, MIX_RATE, offset0, options.trimEnd ?? Infinity);
    } catch (err) {
      throw new AppError('conversion-failed', `An added audio clip can’t be read: ${String(err)}`);
    }
  }
  const sourceAudio = mix ? await input.getPrimaryAudioTrack().catch(() => null) : null;
  const mixIntoSource = Boolean(mix && sourceAudio && mix.sourceVolume > 0);
  /** The recording's sound is dropped and the added audio becomes the only audio track. */
  const ownAudio = Boolean(mix && !mixIntoSource && decoded.length);
  const dropSource = options.removeAudio || Boolean(mix && !mixIntoSource);
  const chapterTags = (base: import('mediabunny').MetadataTags) => {
    const text = chaptersText(options.chapters!, options.trimStart ?? 0, options.trimEnd ?? Infinity);
    return text ? { ...base, description: text, comment: text } : base;
  };

  let conversion: Conversion;
  let audioSource: AudioSampleSource | null = null;
  try {
    conversion = await Conversion.init({
      input,
      output,
      ...(ownAudio ? { composable: true } : {}),
      ...(trim ? { trim } : {}),
      video: async (track) => {
        const size = scaledSize(track.displayWidth, track.displayHeight, options.resolution);
        const redactions = options.redactions ?? [];
        const overlays = options.overlays ?? [];
        const watermark = options.watermark ?? null;
        const drawing = overlays.length > 0 || Boolean(watermark);
        const transcode = size.scaled || Boolean(options.frameRate || options.precise || redactions.length || drawing)
          || !format.getSupportedVideoCodecs().includes(track.codec as never);
        // "Original" quality: when the video has to be re-encoded anyway, encode it at Pixora's own
        // high recording bitrate for the output size instead of the encoder's (lower) default.
        const keep = !options.quality && transcode
          ? new Quality({ bitrate: autoVideoBitrate(size.width, size.height, options.frameRate || 30) })
          : null;
        // Sample timestamps start at 0 after trimming; regions are timed on the original video.
        const offset = options.trimStart ?? 0;
        const reencode = transcode || Boolean(options.quality);
        countsFrames = reencode;
        return {
          hardwareAcceleration: options.hardwareAcceleration ?? 'no-preference',
          ...(size.scaled ? { width: size.width, height: size.height, fit: 'fill' as const } : {}),
          ...(options.quality ? { quality: QUALITY[options.quality] } : keep ? { quality: keep } : {}),
          ...(options.frameRate ? { frameRate: options.frameRate } : {}),
          ...(size.scaled || options.quality || options.frameRate || options.precise || redactions.length || drawing ? { forceTranscode: true } : {}),
          ...(reencode
            ? {
                process: async (sample: import('mediabunny').VideoSample) => {
                  reportEncoded(sample.timestamp + sample.duration);
                  const t = sample.timestamp + offset;
                  const active = activeRedactions(redactions, t);
                  const shown = activeOverlays(overlays, t);
                  if (!active.length && !shown.length && !watermark) return sample;
                  // Privacy regions first (always the frame itself), then the drawings on top.
                  const canvas = applyRedactions(sample, active);
                  if (shown.length || watermark) await burnOverlays(canvas, overlays, t, track.displayWidth, track.displayHeight, watermark);
                  return canvas;
                },
              }
            : {}),
        };
      },
      ...(options.chapters?.length && !ownAudio ? { tags: chapterTags } : {}),
      ...(dropSource ? { audio: { discard: true } } : {}),
      ...(mixIntoSource
        ? {
            audio: {
              numberOfChannels: 2,
              forceTranscode: true,
              process: (sample: AudioSample) => mixSample(sample, mix!.sourceVolume, offset0, decoded),
            },
          }
        : {}),
      showWarnings: false,
    });
    if (ownAudio) {
      // A composable conversion leaves the file's tags, its start and its end to us.
      const { creationTime: _, ...tags } = await input.getMetadataTags().catch(() => ({} as import('mediabunny').MetadataTags));
      output.setMetadataTags(options.chapters?.length ? chapterTags(tags) : tags);
      const codec = await getFirstEncodableAudioCodec(format.getSupportedAudioCodecs(), { numberOfChannels: 2, sampleRate: MIX_RATE });
      if (!codec) throw new Error('This browser can’t encode audio for this format');
      audioSource = new AudioSampleSource({ codec, bitrate: QUALITY_HIGH });
      output.addAudioTrack(audioSource);
      await output.start();
    }
  } catch (err) {
    throw new AppError('conversion-failed', String(err));
  }
  if (!conversion.isValid) {
    const reasons = conversion.discardedTracks.map((t) => t.reason).join(', ');
    throw new AppError('unsupported-format', `Conversion invalid: ${reasons}`);
  }
  const videoDiscarded = conversion.discardedTracks.some((t) => t.track.type === 'video');
  if (videoDiscarded) throw new AppError('unsupported-format', 'Video track cannot be encoded for this container');

  const transformed = Boolean(options.resolution || options.quality || options.frameRate || options.precise || options.redactions?.length || options.overlays?.length || options.watermark);
  const reencoded = conversion.utilizedTracks.some((t) => t.type === 'video') && (transformed || !(await sameVideoCodecFamily(input, options.container)));
  // Copied (not re-encoded) video has no frames to count: follow the packets instead.
  if (options.onProgress && !countsFrames) conversion.onProgress = (p) => options.onProgress?.(p * ENCODE_SHARE);
  const abort = () => {
    void conversion.cancel();
    if (audioSource) void output.cancel();
  };
  options.signal?.addEventListener('abort', abort, { once: true });
  try {
    if (audioSource) {
      const src = audioSource;
      await Promise.all([conversion.execute(), feedAudio(src, totalSec, offset0, decoded, options.signal)]);
      await output.finalize();
    } else {
      await conversion.execute();
    }
  } catch (err) {
    if (audioSource && output.state !== 'canceled' && output.state !== 'finalized') void output.cancel();
    if (options.signal?.aborted) throw new AppError('cancelled');
    throw new AppError('conversion-failed', String(err));
  } finally {
    options.signal?.removeEventListener('abort', abort);
  }
  const buffer = target.buffer;
  if (!buffer) throw new AppError('conversion-failed', 'Empty output');
  const mimeType = options.container === 'mp4' ? 'video/mp4' : 'video/webm';
  let blob = new Blob([buffer], { type: mimeType });
  if (assembling) {
    const trimStart = options.trimStart ?? 0;
    const main = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS });
    const mainSec = await main.computeDuration();
    const track = await main.getPrimaryVideoTrack();
    const width = track?.displayWidth || 1280;
    const height = track?.displayHeight || 720;
    const all = options.cuts ?? [];
    const cuts = recordingCuts(all).map((c) => ({ start: c.start - trimStart, end: c.end - trimStart }));
    // Cuts in a joined video are in that video's own time.
    const ranges = (j: JoinClip) => keptRanges(clipCuts(all, j.id), 0, j.durationSec);
    const joins = options.joins ?? [];
    try {
      blob = await joinParts([
        ...joins.filter((j) => j.position === 'before').map((j) => ({ blob: j.file, ranges: ranges(j) })),
        { blob, ranges: keptRanges(cuts, 0, mainSec) },
        ...joins.filter((j) => j.position === 'after').map((j) => ({ blob: j.file, ranges: ranges(j) })),
      ], {
        container: options.container,
        width,
        height,
        ...(options.quality ? {} : { bitrate: autoVideoBitrate(width, height, options.frameRate || 30) }),
        signal: options.signal,
        onProgress: (p) => {
          userProgress?.(0.5 + p * 0.5 * ENCODE_SHARE);
          if (p >= 0.995) userStage?.('finishing');
        },
      });
    } catch (err) {
      if (options.signal?.aborted) throw new AppError('cancelled');
      throw new AppError('conversion-failed', `Cut & join: ${String(err)}`);
    }
    return { blob, mimeType, reencoded: true };
  }
  return { blob, mimeType, reencoded };
}

/** The recording's sound at `sourceVolume` with the added clips mixed in (`offset`: the trim start). */
function mixSample(sample: AudioSample, sourceVolume: number, offset: number, clips: DecodedClip[]): AudioSample {
  const n = sample.numberOfFrames;
  const chs = sample.numberOfChannels;
  const data = new Float32Array(n * chs);
  const planes: Float32Array[] = [];
  for (let c = 0; c < chs; c++) {
    const plane = data.subarray(c * n, (c + 1) * n);
    sample.copyTo(plane, { planeIndex: c, format: 'f32-planar' });
    if (sourceVolume !== 1) for (let i = 0; i < n; i++) plane[i] = plane[i]! * sourceVolume;
    planes.push(plane);
  }
  mixClipsInto(planes, sample.sampleRate, sample.timestamp + offset, clips);
  limit(planes);
  return new AudioSample({ data, format: 'f32-planar', numberOfChannels: chs, sampleRate: sample.sampleRate, timestamp: sample.timestamp });
}

/** Writes the added clips as the file's only sound: one second at a time, silence between clips. */
async function feedAudio(source: AudioSampleSource, totalSec: number, offset: number, clips: DecodedClip[], signal?: AbortSignal): Promise<void> {
  const total = Math.round(totalSec * MIX_RATE);
  for (let at = 0; at < total; at += MIX_RATE) {
    if (signal?.aborted) return;
    const n = Math.min(MIX_RATE, total - at);
    const data = new Float32Array(n * 2);
    const planes = [data.subarray(0, n), data.subarray(n)];
    mixClipsInto(planes, MIX_RATE, at / MIX_RATE + offset, clips);
    limit(planes);
    const sample = new AudioSample({ data, format: 'f32-planar', numberOfChannels: 2, sampleRate: MIX_RATE, timestamp: at / MIX_RATE });
    try {
      await source.add(sample);
    } finally {
      sample.close();
    }
  }
  source.close();
}

async function sameVideoCodecFamily(input: Input, container: VideoContainer): Promise<boolean> {
  const track = await input.getPrimaryVideoTrack();
  const codec = track?.codec ?? null;
  if (!codec) return false;
  if (container === 'webm') return ['vp8', 'vp9', 'av1'].includes(codec);
  return ['avc', 'hevc', 'vp9', 'av1'].includes(codec);
}

/** Reads basic info (duration, size, codecs) without decoding. */
export async function probeVideo(source: Blob): Promise<{ durationSec: number; videoCodec: string | null; audioCodec: string | null; width: number; height: number }> {
  const input = new Input({ source: new BlobSource(source), formats: ALL_FORMATS });
  const [durationSec, video, audio] = await Promise.all([
    input.computeDuration(),
    input.getPrimaryVideoTrack(),
    input.getPrimaryAudioTrack(),
  ]);
  return {
    durationSec,
    videoCodec: video?.codec ?? null,
    audioCodec: audio?.codec ?? null,
    width: video?.displayWidth ?? 0,
    height: video?.displayHeight ?? 0,
  };
}
