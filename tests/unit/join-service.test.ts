import { describe, expect, it } from 'vitest';
import { cutSeconds, keptRanges, normalizeCuts, skipCut } from '@/recording/services/join-service';

describe('cut ranges', () => {
  it('sorts, clamps and merges overlapping cuts', () => {
    expect(normalizeCuts([{ start: 8, end: 12 }, { start: 2, end: 4 }, { start: 3, end: 5 }, { start: 9, end: 30 }], 20)).toEqual([
      { start: 2, end: 5 },
      { start: 8, end: 20 },
    ]);
  });
  it('accepts a cut marked backwards', () => {
    expect(normalizeCuts([{ start: 6, end: 4 }], 10)).toEqual([{ start: 4, end: 6 }]);
  });
  it('keeps what is around the cuts', () => {
    expect(keptRanges([{ start: 2, end: 4 }, { start: 6, end: 7 }], 0, 10)).toEqual([
      { start: 0, end: 2 },
      { start: 4, end: 6 },
      { start: 7, end: 10 },
    ]);
  });
  it('handles cuts at the very start and end', () => {
    expect(keptRanges([{ start: 0, end: 1 }, { start: 9, end: 10 }], 0, 10)).toEqual([{ start: 1, end: 9 }]);
  });
  it('works inside a trimmed range', () => {
    expect(keptRanges([{ start: 1, end: 3 }, { start: 5, end: 6 }], 2, 8)).toEqual([
      { start: 3, end: 5 },
      { start: 6, end: 8 },
    ]);
    expect(cutSeconds([{ start: 1, end: 3 }, { start: 5, end: 6 }], 2, 8)).toBeCloseTo(2);
  });
  it('tells the preview where to jump', () => {
    const cuts = [{ start: 2, end: 4 }];
    expect(skipCut(cuts, 1.5, 10)).toBeNull();
    expect(skipCut(cuts, 2.5, 10)).toBe(4);
    expect(skipCut(cuts, 4, 10)).toBeNull();
  });
});
