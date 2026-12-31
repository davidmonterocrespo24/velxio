/**
 * The map of a glass that a driver turns (turnedMap): where each cursor of a
 * memory write lies in the image, and what the map costs a part that asks for
 * it with every block.
 */
import { describe, expect, it } from 'vitest';
import { turnedMap, type PixelMap } from '../simulation/displays/pixelWindow';

describe('turnedMap', () => {
  it('puts every cursor where a driver that turns its picture puts it', () => {
    const w = 5;
    const h = 3;
    /** The column and the row of the image under the cursor, for each turn. */
    const place: Array<(x: number, y: number) => [number, number]> = [
      (x, y) => [x, y],
      (x, y) => [y, h - 1 - x],
      (x, y) => [w - 1 - x, h - 1 - y],
      (x, y) => [w - 1 - y, x],
    ];
    for (const turn of [0, 1, 2, 3] as const) {
      const map = turnedMap(w, h, turn);
      const across = turn % 2 === 0 ? w : h;
      const down = turn % 2 === 0 ? h : w;
      expect([map.minX, map.maxX, map.minY, map.maxY]).toEqual([0, across - 1, 0, down - 1]);
      const seen = new Set<number>();
      for (let y = 0; y < down; y++) {
        for (let x = 0; x < across; x++) {
          const [column, row] = place[turn](x, y);
          const at = map.origin + x * map.stepX + y * map.stepY;
          expect(at).toBe(row * w + column);
          seen.add(at);
        }
      }
      // Every pixel of the glass, and each of them once.
      expect(seen.size).toBe(w * h);
    }
  });

  // A part may ask for its map with every block of pixels. Spread from what two
  // turns share, the map took Node 20 about six microseconds, some fifty times
  // the same object written out: a block of 64 bytes came to cost an ILI9488
  // twice what its bytes cost one at a time.
  it('costs a block about what its seven numbers cost', () => {
    const maps = 20_000;
    /** Kept, so that every map is really made. */
    const kept: PixelMap[] = new Array(256);
    const bestOf = (make: (i: number) => PixelMap): number => {
      let best = Infinity;
      for (let round = 0; round < 9; round++) {
        const t0 = performance.now();
        for (let i = 0; i < maps; i++) kept[i & 255] = make(i);
        best = Math.min(best, performance.now() - t0);
      }
      return best;
    };
    const written = bestOf((i) => ({
      minX: 0,
      maxX: 319,
      minY: 0,
      maxY: 479,
      origin: i & 3,
      stepX: 1,
      stepY: 320,
    }));
    const asked = bestOf((i) => turnedMap(320, 480, (i & 3) as 0 | 1 | 2 | 3));
    expect(kept.every((map) => map.maxY > 0)).toBe(true);
    expect(asked / written).toBeLessThan(10);
  });
});
