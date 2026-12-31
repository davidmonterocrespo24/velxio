/**
 * A canvas that was emptied is of no board.
 *
 * The store's flat fields (`simulator`, `compiledHex`, the serial monitor's)
 * mirror the selected board. With the last board removed there is none to
 * mirror, and they stayed those of the last one that went: the Serial Monitor
 * could be open on an empty canvas with what that board had printed, and
 * Reset was offered for its build.
 */
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import { getBoardPinManager, useSimulatorStore } from '../store/useSimulatorStore';
import { boardsBench } from './helpers/boardsBench';

vi.setConfig({ testTimeout: 120_000 });

const build = boardsBench();
const store = () => useSimulatorStore.getState();

// The one test of this file: it removes the bench's first board, and the
// bench has no way to give the store that board back.
it('the flat fields of a canvas whose boards were all removed are those of no board', async () => {
  // The Pico runs: it has a build and an open monitor, and has printed at 9600 baud.
  const bench = await build({
    boards: ['arduino-uno', 'raspberry-pi-pico'],
    chips: [],
    wires: [],
    start: 'B',
  });
  const [uno, pico] = [bench.board('A').id, bench.board('B').id];
  useSimulatorStore.setState((s) => ({
    boards: s.boards.map((b) =>
      b.id === pico ? { ...b, serialOutput: 'READY\r\n', serialBaudRate: 9600 } : b,
    ),
  }));
  // The Uno is the selected one, stopped and with its monitor closed.
  await act(async () => store().setActiveBoardId(uno));
  expect(store()).toMatchObject({ running: false, serialMonitorOpen: false, serialOutput: '' });
  expect(store().boards.find((b) => b.id === pico)).toMatchObject({
    running: true,
    serialMonitorOpen: true,
  });

  // What "New project" does: every board is stopped and taken off, in their order.
  await act(async () => {
    for (const b of store().boards) if (b.running) store().stopBoard(b.id);
    store().removeBoard(uno);
  });
  // The Pico took the Uno's place, with all that is its own.
  const picoPins = getBoardPinManager(pico);
  expect(store()).toMatchObject({
    activeBoardId: pico,
    serialOutput: 'READY\r\n',
    serialBaudRate: 9600,
    serialMonitorOpen: true,
  });
  expect(store().compiledHex).not.toBeNull();
  expect(store().pinManager === picoPins, "the store's pin manager is the Pico's").toBe(true);
  // A board behind a bridge would have its connection there as well.
  useSimulatorStore.setState({ remoteConnected: true });
  await act(async () => store().removeBoard(pico));

  const s = store();
  expect(s.boards).toEqual([]);
  expect(s.activeBoardId).toBeNull();
  expect(s.simulator === null, 'no simulator is left in the store').toBe(true);
  expect({
    running: s.running,
    compiledHex: s.compiledHex,
    serialOutput: s.serialOutput,
    serialBaudRate: s.serialBaudRate,
    serialMonitorOpen: s.serialMonitorOpen,
    remoteConnected: s.remoteConnected,
  }).toEqual({
    running: false,
    compiledHex: null,
    serialOutput: '',
    serialBaudRate: 0,
    serialMonitorOpen: false,
    remoteConnected: false,
  });
  // A part with no board is handed a stand-in that reads the pin manager:
  // there is one, and it is not the Pico's.
  expect(typeof s.pinManager.onPinChange).toBe('function');
  expect(s.pinManager === picoPins, "the store's pin manager is still the Pico's").toBe(false);

  // It is one object, whichever board went last: the parts with no board reach
  // each other through it, and the canvas listens on it for them.
  const ofNoBoard = s.pinManager;
  await act(async () => store().setActiveBoardId(store().addBoard('raspberry-pi-pico', 100, 100)));
  expect(store().pinManager === ofNoBoard, 'a board has a pin manager of its own').toBe(false);
  await act(async () => store().removeBoard(store().boards[0].id));
  expect(store().boards).toEqual([]);
  expect(store().pinManager === ofNoBoard, 'the canvas with no board has the one it had').toBe(
    true,
  );
});
