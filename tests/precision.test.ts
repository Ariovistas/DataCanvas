/** C09: float32 GPU positions stay sub-pixel for timestamps and large values. */
import { describe, expect, it } from 'vitest';
import { maxPixelError, naivePixelError, toClipSpace } from '../src/viz/precision';

const hourly = Array.from({ length: 2000 }, (_, i) => ({ x: Date.UTC(2026, 0, 1) + i * 60_000, y: 1000 + Math.sin(i) }));
const domain = { x: [hourly[0].x, hourly[hourly.length - 1].x] as [number, number], y: [999, 1001] as [number, number] };

describe('GPU precision', () => {
  it('maps the domain corners to clip space', () => {
    const f = toClipSpace([{ x: domain.x[0], y: domain.y[0] }, { x: domain.x[1], y: domain.y[1] }], domain);
    expect([...f]).toEqual([-1, -1, 1, 1]);
  });
  it('keeps minute-resolution timestamps under a hundredth of a pixel on a 4K canvas', () => {
    expect(maxPixelError(hourly, domain, 3840, 2160)).toBeLessThan(0.01);
  });
  it('is far better than uploading raw timestamps as float32', () => {
    expect(naivePixelError(hourly, domain, 3840)).toBeGreaterThan(1);
  });
  it('handles a zero-width domain without dividing by zero', () => {
    const f = toClipSpace([{ x: 5, y: 5 }], { x: [5, 5], y: [5, 5] });
    expect([...f]).toEqual([-1, -1]);
  });
  it('handles large integers near 2^53', () => {
    const big = Array.from({ length: 100 }, (_, i) => ({ x: 2 ** 53 - 1000 + i * 8, y: i }));
    expect(maxPixelError(big, { x: [big[0].x, big[99].x], y: [0, 99] }, 2000, 1000)).toBeLessThan(0.01);
  });
});
