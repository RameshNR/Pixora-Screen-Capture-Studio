/**
 * Cut & join in the video editor: parts cut out of the middle of a recording, and other videos
 * (from a file or a web address) joined before or after it. Exported by re-encoding every kept part
 * one after another into a single video, on the device.
 */
import type { VideoContainer } from '@/shared/types';
import { autoVideoBitrate } from './codec-service';

/** A part of the recording that is left out of the export (seconds on the recording's timeline). */
export interface CutRange {
  id: string;
  start: number;
  end: number;
  /** A joined video this cut is in (times are then that video's own); none = the recording. */
  clipId?: string;
}

/**
 * Fits a new or changed cut into the free gap around `anchor` (where it started) in its own clip:
 * it never overlaps another cut, and something of the clip is always kept. Null when it can't fit.
 */
export function fitCut<T extends { id: string; start: number; end: number; clipId?: string }>(cuts: T[], next: T, length: number, anchor: { start: number; end: number } = next): T | null {
  const others = cuts.filter((c) => c.id !== next.id && (c.clipId ?? '') === (next.clipId ?? ''));
  const eps = 1e-6;
  if (others.some((o) => anchor.start > o.start + eps && anchor.start < o.end - eps)) return null;
  const lo = Math.max(0, ...others.filter((o) => o.end <= anchor.start + eps).map((o) => o.end));
  const hi = Math.min(length, ...others.filter((o) => o.start >= anchor.start - eps && o.end > anchor.start + eps).map((o) => o.start));
  const start = Math.max(lo, next.start);
  const end = Math.min(hi, next.end);
  if (end - start < 0.1 - eps) return null;
  if (cutSeconds([...others, { start, end }], 0, length) > length - 0.1 + eps) return null;
  return { ...next, start, end };
}

/** Joins cuts that overlap in the same clip (older saves could hold such cuts). */
export function mergeOverlaps<T extends { id: string; start: number; end: number; clipId?: string }>(cuts: T[]): T[] {
  const out: T[] = [];
  for (const c of [...cuts].sort((a, b) => (a.clipId ?? '').localeCompare(b.clipId ?? '') || a.start - b.start)) {
    const last = out[out.length - 1];
    if (last && (last.clipId ?? '') === (c.clipId ?? '') && c.start < last.end) out[out.length - 1] = { ...last, end: Math.max(last.end, c.end) };
    else out.push(c);
  }
  return out;
}

/** Cuts in the recording itself / in one joined video. */
export const recordingCuts = <T extends { clipId?: string }>(cuts: T[]): T[] => cuts.filter((c) => !c.clipId);
export const clipCuts = <T extends { clipId?: string }>(cuts: T[], clipId: string): T[] => cuts.filter((c) => c.clipId === clipId);

/** Length of the exported video: the recording (trimmed, minus its cuts) plus every joined video minus its cuts. */
export function sequenceLength(cuts: CutRange[], start: number, end: number, joins: Array<Pick<JoinClip, 'id' | 'durationSec'>>): number {
  const main = end - start - cutSeconds(recordingCuts(cuts), start, end);
  return main + joins.reduce((sum, j) => sum + j.durationSec - cutSeconds(clipCuts(cuts, j.id), 0, j.durationSec), 0);
}

/** Another video joined to the recording. */
export interface JoinClip {
  id: string;
  name: string;
  file: Blob;
  durationSec: number;
  width: number;
  height: number;
  position: 'before' | 'after';
}

export interface TimeRange {
  start: number;
  end: number;
}

export const JOIN_ACCEPT = 'video/*,.mp4,.webm,.mov,.m4v,.mkv';

/** Cuts sorted, clamped to [0, duration] and merged where they overlap or touch. */
export function normalizeCuts(cuts: TimeRange[], duration: number): TimeRange[] {
  const sorted = cuts
    .map((c) => ({ start: Math.max(0, Math.min(c.start, c.end)), end: Math.min(duration, Math.max(c.start, c.end)) }))
    .filter((c) => c.end - c.start > 1e-3)
    .sort((a, b) => a.start - b.start);
  const out: TimeRange[] = [];
  for (const c of sorted) {
    const last = out[out.length - 1];
    if (last && c.start <= last.end + 1e-3) last.end = Math.max(last.end, c.end);
    else out.push({ ...c });
  }
  return out;
}

/** The parts of [start, end] that are kept once the cuts are taken out. */
export function keptRanges(cuts: TimeRange[], start: number, end: number): TimeRange[] {
  const out: TimeRange[] = [];
  let at = start;
  for (const c of normalizeCuts(cuts, end)) {
    if (c.end <= at) continue;
    if (c.start >= end) break;
    if (c.start > at) out.push({ start: at, end: c.start });
    at = Math.max(at, c.end);
  }
  if (end - at > 1e-3) out.push({ start: at, end });
  return out;
}

/** Total seconds cut out of [start, end]. */
export function cutSeconds(cuts: TimeRange[], start: number, end: number): number {
  return end - start - keptRanges(cuts, start, end).reduce((s, r) => s + r.end - r.start, 0);
}

/** Editor preview: where playback should jump to when it enters a cut at `t` (null when not in one). */
export function skipCut(cuts: TimeRange[], t: number, duration: number): number | null {
  const c = normalizeCuts(cuts, duration).find((r) => t >= r.start - 0.02 && t < r.end - 0.02);
  return c ? c.end : null;
}

/** Reads a video's length and size (also checks that it can be opened). */
export async function probeJoinVideo(file: Blob): Promise<{ durationSec: number; width: number; height: number }> {
  const { ALL_FORMATS, BlobSource, Input } = await import('mediabunny');
  const input = new Input({ source: new BlobSource(file), formats: ALL_FORMATS });
  const track = await input.getPrimaryVideoTrack();
  if (!track) throw new Error('No video in this file');
  const durationSec = await input.computeDuration();
  return { durationSec, width: track.displayWidth, height: track.displayHeight };
}

/** Downloads a video from a web address (the page must have access to that site). */
export async function fetchVideo(url: string, signal?: AbortSignal): Promise<{ file: Blob; name: string }> {
  const res = await fetch(url, { signal, credentials: 'omit' });
  if (!res.ok) throw new Error(`The server answered ${res.status}`);
  const file = await res.blob();
  const type = file.type || res.headers.get('content-type') || '';
  if (type && !/^video\/|application\/octet-stream|binary/.test(type)) throw new Error('That address is not a video file');
  const name = decodeURIComponent(new URL(res.url || url).pathname.split('/').pop() || 'video') || 'video';
  return { file, name };
}

export interface JoinPart {
  blob: Blob;
  /** The parts of this video to use, in order (seconds); omit for all of it. */
  ranges?: TimeRange[];
}

export interface JoinOptions {
  container: VideoContainer;
  /** Output size (every part is fitted in, black bars where the shape differs). */
  width: number;
  height: number;
  bitrate?: number;
  signal?: AbortSignal;
  /** 0–1. */
  onProgress?: (p: number) => void;
}

const SAMPLE_RATE = 48_000;

/** Re-encodes the parts one after another into one video, with their sound (silence where there is none). */
export async function joinParts(parts: JoinPart[], options: JoinOptions): Promise<Blob> {
  const {
    ALL_FORMATS, AudioBufferSource, BlobSource, BufferTarget, CanvasSource, Input, Mp4OutputFormat, Output, QUALITY_HIGH, VideoSampleSink,
    WebMOutputFormat, getFirstEncodableAudioCodec, getFirstEncodableVideoCodec,
  } = await import('mediabunny');
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
  const width = even(options.width);
  const height = even(options.height);

  // Every part's ranges, with the real lengths.
  const inputs = await Promise.all(parts.map(async (p) => {
    const input = new Input({ source: new BlobSource(p.blob), formats: ALL_FORMATS });
    const duration = await input.computeDuration();
    const ranges = (p.ranges ?? [{ start: 0, end: duration }])
      .map((r) => ({ start: Math.max(0, r.start), end: Math.min(duration, r.end) }))
      .filter((r) => r.end - r.start > 1e-3);
    return { part: p, input, ranges };
  }));
  const totalSec = inputs.reduce((s, i) => s + i.ranges.reduce((a, r) => a + r.end - r.start, 0), 0);
  if (!(totalSec > 0)) throw new Error('Nothing left to export');

  const format = options.container === 'mp4' ? new Mp4OutputFormat({ fastStart: 'in-memory' }) : new WebMOutputFormat();
  const videoCodec = await getFirstEncodableVideoCodec(format.getSupportedVideoCodecs(), { width, height });
  if (!videoCodec) throw new Error('This browser cannot encode video for this format');
  const audioCodec = await getFirstEncodableAudioCodec(format.getSupportedAudioCodecs(), { numberOfChannels: 2, sampleRate: SAMPLE_RATE });

  // The sound: every kept range of every part, one after another.
  let audio: AudioBuffer | null = null;
  if (audioCodec) {
    const ctx = new OfflineAudioContext(2, Math.max(1, Math.ceil(totalSec * SAMPLE_RATE)), SAMPLE_RATE);
    let at = 0;
    for (const { part, ranges } of inputs) {
      const buffer = await ctx.decodeAudioData(await part.blob.arrayBuffer()).catch(() => null);
      for (const r of ranges) {
        if (buffer && r.start < buffer.duration) {
          const src = ctx.createBufferSource();
          src.buffer = buffer;
          src.connect(ctx.destination);
          src.start(at, r.start, Math.min(r.end, buffer.duration) - r.start);
        }
        at += r.end - r.start;
      }
    }
    audio = await ctx.startRendering();
  }

  const canvas = new OffscreenCanvas(width, height);
  const draw = canvas.getContext('2d');
  if (!draw) throw new Error('No 2D canvas');
  const target = new BufferTarget();
  const output = new Output({ format, target });
  const video = new CanvasSource(canvas, { codec: videoCodec, bitrate: options.bitrate ?? autoVideoBitrate(width, height, 30) });
  output.addVideoTrack(video);
  const sound = audio && audioCodec ? new AudioBufferSource({ codec: audioCodec, bitrate: QUALITY_HIGH }) : null;
  if (sound) output.addAudioTrack(sound);
  await output.start();
  try {
    let offset = 0;
    let last = -1;
    for (const { input, ranges } of inputs) {
      const track = await input.getPrimaryVideoTrack();
      for (const r of ranges) {
        if (track) {
          const sink = new VideoSampleSink(track);
          for await (const sample of sink.samples(r.start, r.end)) {
            if (options.signal?.aborted) { sample.close(); throw new DOMException('Cancelled', 'AbortError'); }
            const from = Math.max(sample.timestamp, r.start);
            const to = Math.min(sample.timestamp + sample.duration, r.end);
            const t = offset + from - r.start;
            if (to - from <= 1e-4 || t <= last) { sample.close(); continue; }
            draw.fillStyle = '#000';
            draw.fillRect(0, 0, width, height);
            sample.drawWithFit(draw, { fit: 'contain' });
            sample.close();
            await video.add(t, to - from);
            last = t;
            options.onProgress?.(Math.min(0.99, (t + (to - from)) / totalSec));
          }
        }
        offset += r.end - r.start;
      }
    }
    if (sound && audio) await sound.add(audio);
    video.close();
    sound?.close();
    await output.finalize();
  } catch (err) {
    await output.cancel().catch(() => undefined);
    throw err;
  }
  if (!target.buffer) throw new Error('Empty output');
  options.onProgress?.(1);
  return new Blob([target.buffer], { type: options.container === 'mp4' ? 'video/mp4' : 'video/webm' });
}
