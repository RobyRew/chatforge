import { describe, expect, it } from 'vitest';
import { downsample, formatDuration } from '../media';

describe('voice note helpers', () => {
  it('downsamples loudness to bars of 0–31 using the peak of each bucket', () => {
    expect(downsample([0, 1, 0.5, 0.5], 2)).toEqual([31, 16]);
    expect(downsample([], 10)).toEqual([]);
    expect(downsample([0.2], 3)).toEqual([6, 6, 6]);
    expect(downsample(Array.from({ length: 100 }, (_, i) => i / 100), 4)).toHaveLength(4);
  });

  it('formats durations like a player', () => {
    expect(formatDuration(7)).toBe('0:07');
    expect(formatDuration(65.4)).toBe('1:05');
    expect(formatDuration(3723)).toBe('1:02:03');
    expect(formatDuration(-3)).toBe('0:00');
  });
});
