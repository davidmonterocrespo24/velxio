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
import { chipHostBoard } from '../simulation/customChips/chipHome';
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
  /** How often each chip was attached since the last look. */
  let looked = 0;
  const attachedSince = (): Record<string, number> => {
    const ids = attach.mock.calls.slice(looked).map((call) => call[3]);
    looked = attach.mock.calls.length;
    return {
      one: ids.filter((id) => id === 'one').length,
      other: ids.filter((id) => id === 'other').length,
    };
  };
  const ONCE_EACH = { one: 1, other: 1 };

  // A board with no simulator is selected beside the Uno: the chips, which
  // reach no board, are handed a stand-in and run on the Uno all the same.
  const uno = bench.board('A').id;
  let first = '';
  await act(async () => {
    first = store().addBoard(UNKNOWN_KIND, 700, 100);
    store().setActiveBoardId(first);
  });
  await vi.waitFor(() => expect(['one', 'other'].map(chipHostBoard)).toEqual([uno, uno]));
  // The Uno leaves, and they are on the stand-in for good. Then a second
  // board with no simulator comes: two of them, the first selected, no other.
  await act(async () => store().removeBoard(uno));
  let second = '';
  await act(async () => void (second = store().addBoard(UNKNOWN_KIND, 1300, 100)));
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
  attachedSince();

  // A click on the other board: no simulator before, none after.
  await act(async () => store().setActiveBoardId(second));
  expect(store().simulator).toBeNull();
  expect(store().pinManager === secondPins).toBe(true);
  bothHold(secondPins, 'once the second board is selected');
  expect(attachedSince(), 'attached once each at the click').toEqual(ONCE_EACH);

  // The selected board leaves: the first is the selected one again, alone.
  await act(async () => store().removeBoard(second));
  expect(store().pinManager === firstPins).toBe(true);
  bothHold(firstPins, 'once the second board has left');
  expect(attachedSince(), 'once each when the selected board left').toEqual(ONCE_EACH);

  // And the last one leaves: the canvas has the pin manager of no board.
  await act(async () => store().removeBoard(first));
  expect(store().boards).toEqual([]);
  expect(store().simulator).toBeNull();
  expect(store().pinManager === firstPins).toBe(false);
  bothHold(store().pinManager, 'with no board left');
  expect(attachedSince(), 'once each when the last board left').toEqual(ONCE_EACH);

  // A change of the store that leaves its pin manager alone attaches nothing.
  await act(async () => store().toggleSerialMonitor());
  expect(attachedSince(), 'and not at all at another change of the store').toEqual({
    one: 0,
    other: 0,
  });
});
