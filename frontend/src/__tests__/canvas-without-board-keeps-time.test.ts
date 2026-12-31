/**
 * A chip on a canvas with no board keeps the page's time.
 *
 * A canvas is left with no board by removing the ones it had: that is how an
 * example with no board is loaded, and a saved project with none. The store
 * went on holding the simulator of the last board removed, and a part that
 * reaches no board is handed the store's. A chip took its time from the clock
 * of that simulator, which runs no more: its timers never came due, so a CPU
 * that steps on a timer stood still. The gallery's computers with no board
 * compiled and did nothing (velxio/velxio-prod#432).
 *
 * Nor was removing them all of it. The example is loaded before the canvas is
 * on the page, and a canvas that mounts asks the store for a simulator: with
 * no board it got one for the first Uno, which was not there, and the chip
 * was handed that one, which nobody runs either.
 *
 * With no board the store has no simulator and makes none, a part is handed
 * none, and the frames of the page are a chip's only clock.
 */
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { useElectricalStore } from '../store/useElectricalStore';
import { getBoardSimulator, useSimulatorStore } from '../store/useSimulatorStore';
import { boardsBench } from './helpers/boardsBench';

vi.setConfig({ testTimeout: 60_000 });

/** clock-probe.c: a timer of 1 ms, which says "tick" the first time it fires. */
const CLOCK_PROBE = {
  wasm: 'board-buses/fixtures/chips-other-chips/clock-probe.wasm',
  pins: ['IN', 'OUT'],
};

const build = boardsBench();

// The one test of this file: it removes the bench's first board, and the
// bench has no way to give the store that board back.
it('a timer of a chip comes due on a canvas whose boards were removed', async () => {
  const attach = vi.spyOn(PartSimulationRegistry.get('custom-chip')!, 'attachEvents');
  const bench = await build({
    boards: ['arduino-uno'],
    chips: [{ id: 'clk', ...CLOCK_PROBE }],
    wires: [],
    programs: [null],
    start: '',
  });
  const store = () => useSimulatorStore.getState();
  const uno = bench.board('A').id;
  const removed = getBoardSimulator(uno);
  expect(removed === undefined, 'the Uno has a simulator').toBe(false);
  expect(store().simulator === removed, "the store's simulator is the Uno's").toBe(true);
  const said = () =>
    vi
      .mocked(console.log)
      .mock.calls.map((call) => call.map(String).join(' '))
      .filter((line) => line.includes('[chip:clk]'));

  // What loading an example with no board does to the canvas it finds, and
  // what the canvas does when it mounts after that.
  await act(async () => store().removeBoard(uno));
  expect(store().boards.length).toBe(0);
  await act(async () => store().initSimulator());
  expect(
    getBoardSimulator(uno) === undefined,
    'no simulator is made for a board that is not there',
  ).toBe(true);

  // Run, on a canvas with no board: the chips start over and the circuit is let go.
  attach.mockClear();
  vi.mocked(console.log).mockClear();
  await act(async () => {
    store().restartParts();
    useElectricalStore.getState().setPaused(false);
  });
  expect(attach.mock.calls.length, 'the chip started over').toBeGreaterThan(0);

  // Thirty frames of the page at the most, some 600 ms: the timer is of 1 ms.
  for (let i = 0; i < 30 && !said().some((line) => line.endsWith('tick')); i++) {
    await new Promise((r) => setTimeout(r, 20));
    await bench.frames(1);
  }
  expect(said()).toContainEqual(expect.stringMatching(/tick$/));

  // Why: the simulator of the board that was removed has no say any more,
  // and no other one took its place.
  const handed = attach.mock.calls.at(-1)?.[1];
  expect(handed === removed, 'the chip was handed the simulator of the removed board').toBe(false);
  expect(store().simulator === null, 'no simulator is left in the store').toBe(true);
});
