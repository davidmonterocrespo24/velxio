/**
 * The scope's time ruler shows the digits its time base needs
 * (velxio/velxio-prod#273): with a board running about 44 s at 1 ms per
 * division, every label read "43.9s".
 */
import { describe, it, expect } from 'vitest';
import { rulerLabel } from '../components/simulator/oscilloscopeDraw';

const ruler = (startMs: number, divMs: number) =>
  Array.from({ length: 10 }, (_, d) => rulerLabel(startMs + d * divMs, divMs));

describe('scope ruler digits (#273)', () => {
  it('tells 1 ms divisions apart after 44 s', () => {
    const labels = ruler(43_900, 1);
    expect(new Set(labels).size).toBe(10);
    expect(labels.slice(0, 3)).toEqual(['43.900s', '43.901s', '43.902s']);
  });

  it('tells 10 us divisions apart within the first second', () => {
    const labels = ruler(500, 0.01);
    expect(new Set(labels).size).toBe(10);
    expect(labels[1]).toBe('500.01ms');
  });

  it('keeps coarse bases as they were', () => {
    expect(ruler(10_000, 5000).slice(0, 2)).toEqual(['10.0s', '15.0s']);
    expect(ruler(9_000, 500).slice(0, 2)).toEqual(['9.0s', '9.5s']);
    expect(rulerLabel(12.5, 1)).toBe('12.5ms');
    expect(rulerLabel(0.5, 0.1)).toBe('0.50ms');
  });
});
