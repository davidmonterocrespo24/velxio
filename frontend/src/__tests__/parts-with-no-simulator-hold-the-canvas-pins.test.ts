/**
 * The parts that are handed no simulator all hold the canvas's pin manager.
 *
 * A part whose board has no simulator, or that reaches no board on a canvas
 * with none to borrow, is handed a stand-in that carries the store's pin
 * manager. It is how such parts reach each other, and where the canvas
 * listens for them: a chip writes its output there and the LED beside it
 * hears of it.
 *
 * A part attaches again when it would be handed another simulator. With none
 * before and none after, nothing told it that the store's pin manager had
 * become another object: when another board with no simulator is selected,
 * and when the last board leaves a canvas. The parts that attached from then
 * on were handed the new one, and the rest went on writing where nobody
 * listened.
 *
 * A board has no simulator while its kind is not one this build knows: a
 * project of velxio.dev opened in the open-source build, or a board of the
 * overlay before the overlay has registered it.
 */
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import {
  getBoardPinManager,
  getBoardSimulator,
  useSimulatorStore,
} from '../store/useSimulatorStore';
import { boardsBench } from './helpers/boardsBench';

vi.setConfig({ testTimeout: 60_000 });

/** buffer.c: OUT follows IN. */
const BUFFER = { wasm: 'board-buses/fixtures/chips-other-chips/buffer.wasm', pins: ['IN', 'OUT'] };
/** A kind that nobody registers. */
const UNKNOWN_KIND = 'a-board-this-build-does-not-know' as never;

const build = boardsBench();
const store = () => useSimulatorStore.getState();

// The one test of this file: it removes the bench's first board, and the
// bench has no way to give the store that board back.
it('each of them attaches again when the canvas has another pin manager', async () => {
  const attach = vi.spyOn(PartSimulationRegistry.get('custom-chip')!, 'attachEvents');
  const bench = await build({
    boards: ['arduino-uno'],
    chips: [
      { id: 'one', ...BUFFER },
      { id: 'other', ...BUFFER },
    ],
    wires: [],
    programs: [null],
    start: '',
  });
  /** The pin manager a chip was handed the last time it was attached. */
  const heldBy = (chip: string): unknown =>
    (attach.mock.calls.filter((call) => call[3] === chip).at(-1)?.[1] as { pinManager?: unknown })
      .pinManager;
  const bothHold = (pins: unknown, when: string): void => {
    for (const chip of ['one', 'other']) {
      expect(heldBy(chip) === pins, `${chip} holds the canvas's pin manager ${when}`).toBe(true);
    }
  };

  // Two boards with no simulator, the first of them selected, and no other.
  let first = '';
  let second = '';
  await act(async () => {
    first = store().addBoard(UNKNOWN_KIND, 700, 100);
    second = store().addBoard(UNKNOWN_KIND, 1300, 100);
    store().setActiveBoardId(first);
    store().removeBoard(bench.board('A').id);
  });
  expect(store().boards.map((b) => b.id)).toEqual([first, second]);
  expect([getBoardSimulator(first), getBoardSimulator(second)]).toEqual([undefined, undefined]);
  expect(store().simulator).toBeNull();
  const [firstPins, secondPins] = [getBoardPinManager(first), getBoardPinManager(second)];
  expect(firstPins === undefined || secondPins === undefined || firstPins === secondPins).toBe(
    false,
  );
  expect(store().pinManager === firstPins, "the store's pin manager is the selected board's").toBe(
    true,
  );
  bothHold(firstPins, 'with the first board selected');

  // A click on the other board: no simulator before, none after.
  await act(async () => store().setActiveBoardId(second));
  expect(store().simulator).toBeNull();
  expect(store().pinManager === secondPins).toBe(true);
  bothHold(secondPins, 'once the second board is selected');

  // The selected board leaves: the first is the selected one again, alone.
  await act(async () => store().removeBoard(second));
  expect(store().pinManager === firstPins).toBe(true);
  bothHold(firstPins, 'once the second board has left');

  // And the last one leaves: the canvas has the pin manager of no board.
  await act(async () => store().removeBoard(first));
  expect(store().boards).toEqual([]);
  expect(store().simulator).toBeNull();
  expect(store().pinManager === firstPins).toBe(false);
  bothHold(store().pinManager, 'with no board left');
});
