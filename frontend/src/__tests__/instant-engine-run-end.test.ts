/**
 * The end of a script in the instant engine turns its board off, and only the
 * end of the run the board is on: Stop and Run in a row, while the engine still
 * prepares the first one, left the second running on a board that said it was
 * stopped.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { registerInstantEngine } from '../lib/instantEngine';
import { RaspberryPi3Bridge } from '../simulation/RaspberryPi3Bridge';
import { useSimulatorStore } from '../store/useSimulatorStore';

const runs: Array<() => void> = [];
const engine = {
  decide: () => ({ engine: 'instant' as const, reason: '' }),
  run: vi.fn(() => new Promise<void>((end) => runs.push(end))),
  stop: vi.fn(),
};
const store = () => useSimulatorStore.getState();
const settled = () => new Promise((r) => setTimeout(r, 0));

describe('the end of a run in the instant engine', () => {
  let pi = '';
  const running = () => store().boards.find((b) => b.id === pi)?.running;

  beforeEach(() => {
    runs.length = 0;
    vi.clearAllMocks();
    registerInstantEngine(engine);
    pi = store().addBoard('raspberry-pi-3', 0, 0);
  });

  it('turns the board off', async () => {
    store().startBoard(pi);
    expect(running()).toBe(true);
    runs[0]();
    await settled();
    expect(running()).toBe(false);
  });

  it('leaves it on when Stop and Run came before that end', async () => {
    store().startBoard(pi);
    store().stopBoard(pi);
    expect(engine.stop).toHaveBeenCalledWith(pi);
    store().startBoard(pi);
    runs[0]();
    await settled();
    expect(running()).toBe(true);
    runs[1]();
    await settled();
    expect(running()).toBe(false);
  });

  it('leaves it on when it was started over without a Stop', async () => {
    store().startBoard(pi);
    store().startBoard(pi);
    runs[0]();
    await settled();
    expect(running()).toBe(true);
  });
});

describe('a board that leaves the canvas while its script runs in the instant engine', () => {
  // The bridges of a removed board were disconnected, and the engine in the tab
  // was told nothing: the script ran on, over the pins of whatever board the
  // next project put under the same id.
  beforeEach(() => {
    runs.length = 0;
    vi.clearAllMocks();
    registerInstantEngine(engine);
    for (const b of [...store().boards]) store().removeBoard(b.id);
    vi.clearAllMocks();
  });

  it('has its script stopped when it is removed', () => {
    const pi = store().addBoard('raspberry-pi-4', 0, 0);
    store().startBoard(pi);
    expect(engine.run).toHaveBeenCalledWith(pi);

    store().removeBoard(pi);
    expect(engine.stop).toHaveBeenCalledWith(pi);
  });

  it('does not turn off the board that took its id and boots Linux, when the script it ran ends at last', async () => {
    // The end of a script turns off the board whose run it is. The run of a
    // board that left is nobody's: kept, its late end turned off the board that
    // came under the same id, which boots Linux and has no run in the tab.
    const boots = vi.spyOn(RaspberryPi3Bridge.prototype, 'connect').mockImplementation(() => {});
    try {
      const pi = store().addBoard('raspberry-pi-4', 0, 0);
      store().startBoard(pi);
      store().removeBoard(pi);
      expect(store().addBoard('raspberry-pi-4', 0, 0)).toBe(pi);
      store().updateBoard(pi, { enginePinned: 'linux' });
      store().startBoard(pi);
      expect(boots).toHaveBeenCalledTimes(1);

      runs[0]();
      await settled();
      expect(store().boards.find((b) => b.id === pi)?.running).toBe(true);
    } finally {
      boots.mockRestore();
    }
  });

  it('leaves the canvas all the same when the engine does not take the stop', () => {
    const pi = store().addBoard('raspberry-pi-4', 0, 0);
    store().startBoard(pi);
    engine.stop.mockImplementationOnce(() => {
      throw new Error('the worker is gone');
    });
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(() => store().removeBoard(pi)).not.toThrow();
      expect(store().boards).toEqual([]);
      expect(warned).toHaveBeenCalled();
    } finally {
      warned.mockRestore();
    }
  });

  it('has its script stopped when a project is loaded over it, though it is not the selected board', () => {
    const pi = store().addBoard('raspberry-pi-4', 0, 0);
    const uno = store().addBoard('arduino-uno', 300, 0);
    store().setActiveBoardId(uno);
    store().startBoard(pi);
    expect(store().running, 'the selected board does not run').toBe(false);

    // The load asks for a frame to place the wires in: there is none here.
    vi.stubGlobal('requestAnimationFrame', () => 0);
    const saved = store().boards.map((b) => ({ ...b, running: false }));
    store().loadProjectState({
      boards: saved,
      fileGroups: Object.fromEntries(
        saved.map((b) => [b.activeFileGroupId, [{ name: 'main.py', content: 'print(1)\n' }]]),
      ),
      components: [],
      wires: [],
      activeBoardId: uno,
    });
    vi.unstubAllGlobals();
    expect(engine.stop).toHaveBeenCalledWith(pi);
    expect(store().boards.map((b) => !!b.running)).toEqual([false, false]);
  });
});
