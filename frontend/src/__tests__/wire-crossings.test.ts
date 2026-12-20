/**
 * Where a wire passes under another (utils/wireCrossings.ts) it leaves a gap,
 * so a crossing is never taken for a joint. Two wires that do meet, on a pin or
 * where one ends on the other, are left whole. The gap is in the wire's own
 * dashes, so the place of each one is checked on the path as it is drawn.
 */
import { describe, expect, it } from 'vitest';
import type { Wire } from '../types/wire';
import { wireGaps } from '../utils/wireCrossings';
import { generateOrthogonalPath } from '../utils/wireUtils';

type P = [number, number];
const wire = (id: string, points: P[], more: Partial<Wire> = {}) => {
  const at = ([x, y]: P) => ({ componentId: id, pinName: '1', x, y });
  return {
    id,
    color: '#000000',
    start: at(points[0]),
    end: at(points[points.length - 1]),
    waypoints: points.slice(1, -1).map(([x, y]) => ({ x, y })),
    ...more,
  } as unknown as Wire;
};
const across = wire('across', [
  [0, 50],
  [100, 50],
]);
const down = wire('down', [
  [40, 0],
  [40, 100],
]);

/** Points every 0.05 px along the path the renderer draws, each with its distance from the start. */
function walk(w: Wire): Array<{ x: number; y: number; d: number }> {
  const n = generateOrthogonalPath(w.start, w.waypoints, w.end).match(
    /[MLQ]|-?[\d.]+(?:e-?\d+)?/g,
  )!;
  const out: Array<{ x: number; y: number; d: number }> = [];
  let d = 0;
  const to = (x: number, y: number) => {
    const last = out[out.length - 1];
    if (last) d += Math.hypot(x - last.x, y - last.y);
    out.push({ x, y, d });
  };
  for (let i = 0; i < n.length; ) {
    const cmd = n[i++];
    const { x: x0, y: y0 } = out[out.length - 1] ?? { x: 0, y: 0 };
    if (cmd === 'M') to(+n[i++], +n[i++]);
    else if (cmd === 'L') {
      const [x, y] = [+n[i++], +n[i++]];
      const steps = Math.max(1, Math.ceil(Math.hypot(x - x0, y - y0) / 0.05));
      for (let s = 1; s <= steps; s++) to(x0 + ((x - x0) * s) / steps, y0 + ((y - y0) * s) / steps);
    } else {
      const [cx, cy, x, y] = [+n[i++], +n[i++], +n[i++], +n[i++]];
      for (let s = 1; s <= 300; s++) {
        const t = s / 300;
        to(
          (1 - t) ** 2 * x0 + 2 * t * (1 - t) * cx + t * t * x,
          (1 - t) ** 2 * y0 + 2 * t * (1 - t) * cy + t * t * y,
        );
      }
    }
  }
  return out;
}
/** The middle of every gap, on the drawn path. */
function gapsOn(w: Wire, dashes: string) {
  const path = walk(w);
  const parts = dashes.split(' ').map(Number);
  expect(parts.length % 2).toBe(0);
  const out: Array<{ x: number; y: number; length: number }> = [];
  let at = 0;
  parts.forEach((v, i) => {
    if (i % 2 && v > 0) {
      const p = path.find((q) => q.d >= at + v / 2)!;
      out.push({ x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10, length: v });
    }
    at += v;
  });
  expect(at, 'the dashes reach the end of the wire').toBeGreaterThanOrEqual(
    path[path.length - 1].d,
  );
  return out;
}

describe('wireGaps', () => {
  it('opens the wire drawn first, the one below', () => {
    expect([...wireGaps([across, down])]).toEqual([['across', '35.5 9 56.5 0']]);
    expect([...wireGaps([down, across])]).toEqual([['down', '45.5 9 46.5 0']]);
  });

  it('puts each gap under the wire that crosses, past rounded bends and in both directions', () => {
    const stairs: P[] = [
      [10, 0],
      [10, 60],
      [90, 60],
      [90, 12],
      [160, 12],
      [160, 200],
    ];
    const top = [
      wire('a', [
        [0, 30],
        [200, 30],
      ]),
      wire('b', [
        [50, 0],
        [50, 200],
      ]),
      wire('c', [
        [0, 120],
        [200, 120],
      ]),
    ];
    for (const points of [stairs, [...stairs].reverse()]) {
      const w = wire('w', points);
      const found = gapsOn(w, wireGaps([w, ...top]).get('w')!).map(
        ({ x, y }) => `${Math.round(x)},${Math.round(y)}`,
      );
      expect(found.sort()).toEqual(['10,30', '160,120', '160,30', '50,60', '90,30']);
    }
  });

  it('keeps a wire in sight under a bundle, with no gap that another would join', () => {
    const bundle = [30, 38, 46, 54].map((x) =>
      wire(`b${x}`, [
        [x, 0],
        [x, 100],
      ]),
    );
    expect(wireGaps([across, ...bundle]).size).toBe(0);
    const long = wire('long', [
      [0, 50],
      [200, 50],
    ]);
    const alone = wire('alone', [
      [150, 0],
      [150, 100],
    ]);
    expect(gapsOn(long, wireGaps([long, ...bundle, alone]).get('long')!)).toEqual([
      { x: 150, y: 50, length: 9 },
    ]);
  });

  it('never cuts into a bend or an end of the wire below', () => {
    const corner = wire('corner', [
      [0, 50],
      [100, 50],
      [100, 150],
    ]);
    for (const x of [4, 92, 97])
      expect(
        wireGaps([
          corner,
          wire('t', [
            [x, 0],
            [x, 100],
          ]),
        ]).size,
        `at ${x}`,
      ).toBe(0);
    expect(
      wireGaps([
        corner,
        wire('t', [
          [80, 0],
          [80, 100],
        ]),
      ]).size,
    ).toBe(1);
  });

  it('finds a crossing where a wire has a stored point in the middle of a straight run', () => {
    expect(
      wireGaps([
        across,
        wire('p', [
          [40, 0],
          [40, 50],
          [40, 100],
        ]),
      ]).get('across'),
    ).toBe('35.5 9 56.5 0');
  });

  it.each([
    [
      'share a pin',
      wire('b', [
        [0, 50],
        [0, 120],
      ]),
    ],
    [
      'meet in a tee',
      wire('b', [
        [40, 50],
        [40, 120],
      ]),
    ],
    [
      'only run side by side',
      wire('b', [
        [0, 58],
        [100, 58],
      ]),
    ],
    [
      'never touch',
      wire('b', [
        [200, 0],
        [200, 100],
      ]),
    ],
    [
      'lie on one another',
      wire('b', [
        [20, 50],
        [80, 50],
      ]),
    ],
    [
      'have no place yet',
      wire('b', [
        [NaN, NaN],
        [40, 100],
      ]),
    ],
  ])('leaves whole two wires that %s', (_name, other) => {
    expect(wireGaps([across, other]).size).toBe(0);
  });

  it('leaves whole a wire drawn with a slanted piece, whose length it cannot place a gap on', () => {
    const slanted = wire('slanted', [
      [10, 21],
      [70, 20],
      [80, 20],
      [240, 170],
      [56, 60],
    ]);
    const over = wire('over', [
      [0, 100],
      [400, 100],
    ]);
    expect(generateOrthogonalPath(slanted.start, slanted.waypoints, slanted.end)).toMatch(
      /L 23\d\.\d+ 20\.0/,
    );
    expect(wireGaps([slanted, over]).size).toBe(0);
    expect(
      wireGaps([
        wire('low', [
          [200, 120],
          [300, 120],
        ]),
        slanted,
      ]).get('low'),
    ).toBe('35.5 9 56.5 0');
  });

  it('leaves out a wire nobody sees and one being dragged', () => {
    expect(
      wireGaps([
        across,
        wire(
          'down',
          [
            [40, 0],
            [40, 100],
          ],
          { bb: true } as Partial<Wire>,
        ),
      ]).size,
    ).toBe(0);
    expect(wireGaps([across, down], 'down').size).toBe(0);
  });
});
