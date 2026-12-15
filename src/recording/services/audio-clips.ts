import { createId } from '@/shared/utils/misc';

/**
 * Extra sound on a video: an audio file from this computer, or a voice-over recorded on the video page
 * while the video plays. Clips are timed on the original video (like drawings) and mixed into the
 * recording's own sound when exporting.
 */
export interface AudioClip {
  id: string;
  name: string;
  kind: 'file' | 'voice';
  /** The sound itself (kept with the recording in IndexedDB). */
  blob: Blob;
  /** Where the clip starts on the video, in seconds. */
  start: number;
  /** Seconds skipped at the start of the file. */
  offset: number;
  /** Seconds of the file that play (from `offset`). */
  length: number;
  /** Full length of the file, in seconds. */
  fileDuration: number;
  /** 0–2 (1 = as recorded). */
  volume: number;
  muted?: boolean;
  /** Fade in / out at the clip's edges, in seconds. */
  fadeIn?: number;
  fadeOut?: number;
}

/** Sound settings of a video: the clips and how loud the recording's own sound is (0–1). */
export interface AudioMix {
  clips: AudioClip[];
  sourceVolume: number;
}

export const AUDIO_ACCEPT = 'audio/*,.mp3,.wav,.m4a,.aac,.ogg,.oga,.opus,.flac,.weba,.webm';
/** Sample rate of the mix (what decoded clips and the exported audio use). */
export const MIX_RATE = 48000;
/** Short ramps at every clip edge so cuts don't click. */
const EDGE_RAMP = 0.008;

export const clipEnd = (c: Pick<AudioClip, 'start' | 'length'>): number => c.start + c.length;

/** The clips that sound in [from, to) on the video. */
export function audibleClips(clips: readonly AudioClip[], from = 0, to = Infinity): AudioClip[] {
  return clips.filter((c) => !c.muted && c.volume > 0 && c.length > 0 && c.start < to && clipEnd(c) > from);
}

/** Whether exporting needs to mix sound (clips that play in the range, or a changed recording volume). */
export function mixNeeded(mix: AudioMix | null | undefined, from = 0, to = Infinity): boolean {
  if (!mix) return false;
  return audibleClips(mix.clips, from, to).length > 0 || mix.sourceVolume !== 1;
}

export function newAudioClip(init: { name: string; kind: AudioClip['kind']; blob: Blob; start: number; fileDuration: number; videoDuration: number }): AudioClip {
  const start = Math.max(0, Math.min(init.start, Math.max(0, init.videoDuration - 0.1)));
  const length = Math.max(0.05, Math.min(init.fileDuration, init.videoDuration > 0 ? init.videoDuration - start : init.fileDuration));
  return { id: createId('au_'), name: init.name, kind: init.kind, blob: init.blob, start, offset: 0, length, fileDuration: init.fileDuration, volume: 1 };
}

/** Keeps a clip inside the file and the video after its times were changed. */
export function fitClip(c: AudioClip, videoDuration: number): AudioClip {
  const offset = Math.max(0, Math.min(c.offset, Math.max(0, c.fileDuration - 0.05)));
  const start = Math.max(0, videoDuration > 0 ? Math.min(c.start, videoDuration - 0.05) : c.start);
  const room = Math.min(c.fileDuration - offset, videoDuration > 0 ? videoDuration - start : Infinity);
  const length = Math.max(0.05, Math.min(c.length, room));
  return offset === c.offset && start === c.start && length === c.length ? c : { ...c, offset, start, length };
}

/** A clip decoded at the mix rate: one Float32Array per channel. */
export interface DecodedClip {
  start: number;
  offset: number;
  length: number;
  volume: number;
  fadeIn: number;
  fadeOut: number;
  channels: Float32Array[];
  sampleRate: number;
}

/** Gain of a clip `at` seconds into its played part (fades and the click-free edges). */
export function clipGain(c: Pick<DecodedClip, 'length' | 'volume' | 'fadeIn' | 'fadeOut'>, at: number): number {
  if (at < 0 || at >= c.length) return 0;
  const inRamp = Math.max(EDGE_RAMP, c.fadeIn);
  const outRamp = Math.max(EDGE_RAMP, c.fadeOut);
  let g = c.volume;
  if (at < inRamp) g *= at / inRamp;
  const left = c.length - at;
  if (left < outRamp) g *= left / outRamp;
  return g;
}

/**
 * Adds the clips into `out` (one Float32Array per channel, all the same length) that starts at `t0`
 * seconds on the video and runs at `sampleRate`. A mono clip plays on every channel.
 */
export function mixClipsInto(out: Float32Array[], sampleRate: number, t0: number, clips: readonly DecodedClip[]): void {
  const frames = out[0]?.length ?? 0;
  if (!frames) return;
  const t1 = t0 + frames / sampleRate;
  for (const c of clips) {
    if (c.start >= t1 || c.start + c.length <= t0 || !c.channels.length) continue;
    const first = Math.max(0, Math.floor((c.start - t0) * sampleRate));
    const last = Math.min(frames, Math.ceil((c.start + c.length - t0) * sampleRate));
    const ratio = c.sampleRate / sampleRate;
    for (let ch = 0; ch < out.length; ch++) {
      const dst = out[ch]!;
      const src = c.channels[Math.min(ch, c.channels.length - 1)]!;
      for (let i = first; i < last; i++) {
        const at = t0 + i / sampleRate - c.start;
        const g = clipGain(c, at);
        if (!g) continue;
        const k = Math.round((at + c.offset) * sampleRate * ratio);
        if (k >= 0 && k < src.length) dst[i] = dst[i]! + src[k]! * g;
      }
    }
  }
}

/** Keeps every sample in [-1, 1] after mixing (a soft knee above 0.9 instead of hard clipping). */
export function limit(out: Float32Array[]): void {
  for (const ch of out) {
    for (let i = 0; i < ch.length; i++) {
      const v = ch[i]!;
      const a = Math.abs(v);
      if (a > 0.9) ch[i] = Math.sign(v) * (0.9 + 0.1 * Math.tanh((a - 0.9) / 0.1));
    }
  }
}

/** Reads how long an audio file plays, in seconds (null when it can't be decoded). */
export async function audioDuration(blob: Blob): Promise<number | null> {
  try {
    const ctx = new OfflineAudioContext(1, 1, MIX_RATE);
    const buf = await ctx.decodeAudioData(await blob.arrayBuffer());
    return buf.duration;
  } catch {
    return null;
  }
}

/** Decodes the clips that play in [from, to) at `sampleRate` (browser only). */
export async function decodeClips(clips: readonly AudioClip[], sampleRate = MIX_RATE, from = 0, to = Infinity): Promise<DecodedClip[]> {
  const out: DecodedClip[] = [];
  for (const c of audibleClips(clips, from, to)) {
    const ctx = new OfflineAudioContext(2, 1, sampleRate);
    const buf = await ctx.decodeAudioData(await c.blob.arrayBuffer());
    const channels: Float32Array[] = [];
    for (let i = 0; i < buf.numberOfChannels; i++) channels.push(buf.getChannelData(i));
    out.push({ start: c.start, offset: c.offset, length: Math.min(c.length, Math.max(0, buf.duration - c.offset)), volume: c.volume, fadeIn: c.fadeIn ?? 0, fadeOut: c.fadeOut ?? 0, channels, sampleRate: buf.sampleRate });
  }
  return out;
}
