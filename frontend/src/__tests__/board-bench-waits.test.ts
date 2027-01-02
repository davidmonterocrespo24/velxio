/**
 * The bench of one test does not outlive it.
 *
 * A wait that the time limit of its test cuts is still under way when the
 * test after it mounts a bench of its own, and it went on running frames:
 * those of the next bench by then, beside that bench's own. One test of
 * read-back-uno.test.ts over its limit took the thirteen after it along, each
 * to its own 60 s.
 */
import { expect, it, vi } from 'vitest';
import { avrProgram } from './helpers/avrProgram';

vi.hoisted(() => {
  Object.assign(globalThis, { window: globalThis });
});
import { boardBench } from './helpers/boardBench';

let frames = 0;

it('a test that leaves a wait behind, as one that its time limit cuts', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const bench = await boardBench(
    'arduino-uno',
    avrProgram('wait:\n  rjmp wait\n'),
    [{ id: 'r', metadataId: 'resistor', properties: { value: '1000' } }],
    [
      [
        ['board', '2'],
        ['r', '1'],
      ],
      [
        ['r', '2'],
        ['board', 'GND.1'],
      ],
    ],
  );
  const frame = bench.frame;
  bench.frame = () => {
    frames++;
    frame();
  };
  // Nobody awaits this one, and what it looks for never comes.
  void bench.until(() => false, 1e9);
  await bench.run(50);
  expect(frames).toBeGreaterThan(2);
});

it('runs no frame once it is over', async () => {
  const then = frames;
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(frames - then).toBeLessThanOrEqual(1);
});
