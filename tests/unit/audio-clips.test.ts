import { describe, expect, it } from 'vitest';
import { audibleClips, clipGain, fitClip, limit, mixClipsInto, mixNeeded, newAudioClip, type AudioClip, type DecodedClip } from '@/recording/services/audio-clips';
import { commitVideoHistory, createVideoHistory, resetSnapshot, sameSnapshot, undoVideoHistory, type VideoSnapshot } from '@/recording/services/video-history';

const RATE = 100;
const clip = (over: Partial<AudioClip> = {}): AudioClip => ({
  id: 'a', name: 'A', kind: 'file', blob: new Blob(), start: 0, offset: 0, length: 1, fileDuration: 1, volume: 1, ...over,
});
const decoded = (over: Partial<DecodedClip> = {}): DecodedClip => ({
  start: 0, offset: 0, length: 1, volume: 1, fadeIn: 0, fadeOut: 0, channels: [new Float32Array(RATE).fill(0.5)], sampleRate: RATE, ...over,
});

describe('audio clips', () => {
  it('places a new clip at the playhead and keeps it inside the video', () => {
    const c = newAudioClip({ name: 'Song', kind: 'file', blob: new Blob(), start: 8, fileDuration: 30, videoDuration: 10 });
    expect(c.start).toBe(8);
    expect(c.length).toBe(2);
    expect(fitClip({ ...c, offset: 29, length: 5 }, 10).length).toBeCloseTo(1);
  });

  it('knows which clips sound in a range', () => {
    const list = [clip({ id: '1', start: 0, length: 2 }), clip({ id: '2', start: 5, length: 2, muted: true }), clip({ id: '3', start: 8, length: 1, volume: 0 })];
    expect(audibleClips(list).map((c) => c.id)).toEqual(['1']);
    expect(audibleClips(list, 3, 10)).toEqual([]);
    expect(mixNeeded({ clips: list, sourceVolume: 1 }, 3, 10)).toBe(false);
    expect(mixNeeded({ clips: [], sourceVolume: 0.5 })).toBe(true);
    expect(mixNeeded(null)).toBe(false);
  });

  it('mixes a clip into the right samples, a mono clip on both channels', () => {
    const out = [new Float32Array(RATE * 2), new Float32Array(RATE * 2)];
    mixClipsInto(out, RATE, 0, [decoded({ start: 0.5, length: 1 })]);
    expect(out[0]![10]).toBe(0);
    expect(out[0]![100]).toBeCloseTo(0.5);
    expect(out[1]![100]).toBeCloseTo(0.5);
    expect(out[0]![160]).toBe(0);
  });

  it('follows the clip offset and the block start time', () => {
    const ramp = new Float32Array(RATE * 2).map((_, i) => i / 1000);
    const out = [new Float32Array(RATE)];
    // Block 1 s – 2 s of the video; the clip starts at 0 and skips 0.5 s of its file.
    mixClipsInto(out, RATE, 1, [decoded({ start: 0, offset: 0.5, length: 1.5, channels: [ramp] })]);
    expect(out[0]![20]).toBeCloseTo(ramp[170]!, 5);
  });

  it('fades in and out', () => {
    const c = { length: 4, volume: 1, fadeIn: 1, fadeOut: 1 };
    expect(clipGain(c, 0)).toBe(0);
    expect(clipGain(c, 0.5)).toBeCloseTo(0.5);
    expect(clipGain(c, 2)).toBe(1);
    expect(clipGain(c, 3.5)).toBeCloseTo(0.5);
    expect(clipGain(c, 4)).toBe(0);
  });

  it('limits loud mixes to [-1, 1]', () => {
    const ch = new Float32Array([0.5, 1.8, -3, 0.95]);
    limit([ch]);
    expect(ch[0]).toBe(0.5);
    for (const v of ch) expect(Math.abs(v)).toBeLessThanOrEqual(1);
    expect(ch[1]!).toBeGreaterThan(0.9);
  });
});

describe('audio in the video history', () => {
  const base: VideoSnapshot = { overlays: [], watermark: null, markers: [], regions: [], trim: null };

  it('adding a clip is an undoable step, and reset keeps the audio', () => {
    const withAudio: VideoSnapshot = { ...base, audioClips: [clip()] };
    expect(sameSnapshot(withAudio, { ...withAudio })).toBe(true);
    const h = commitVideoHistory(createVideoHistory(base), withAudio);
    expect(h.present.label).toBe('Add audio');
    expect(undoVideoHistory(h).present.snapshot).toBe(base);
    expect(resetSnapshot(withAudio).audioClips).toBe(withAudio.audioClips);
    expect(commitVideoHistory(h, { ...withAudio, sourceVolume: 0.5 }).present.label).toBe('Change recording volume');
  });
});
