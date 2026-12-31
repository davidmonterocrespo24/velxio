/**
 * Selecting a board leaves the parts of the canvas as they are.
 *
 * A part is attached to the simulator of the board its pins reach. The canvas
 * used to attach every part again whenever the selected board changed,
 * whichever board the part was on, and a part that is attached again starts
 * over: a custom chip lost its registers, so a counter went back to 0 at a
 * click on another board while the circuit ran (seen in Chrome on 2026-12-27,
 * three times of three).
 *
 * What makes a part attach again is its own simulator: the one of its board
 * built anew, whether that board is selected or not. A part that reaches no
 * board is handed the selected board's simulator for want of one of its own,
 * so it alone follows the selection. A chip on a canvas with several boards
 * is on the board its host picks, which need not be the first its wires reach,
 * and it never follows the selection.
 *
 * A board that leaves the canvas takes its wires with it, and the chip that
 * ran on it has to start on another. The other chips are left as they are,
 * then and when another board comes under the id of the one that left.
 *
 * Selecting a board is a click on it, and also a click on a file of its
 * program in the editor: both end in setActiveBoardId, which is what the
 * tests call.
 *
 * The boards that run here run a real sketch (spi-console.ino) on avr8js and
 * rp2040js.
 */
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  registerProBoards,
  type ProBoardDef,
  type ProBoardSimulator,
} from '../lib/proBoardRegistry';
import { chipHome, chipHostBoard } from '../simulation/customChips/chipHome';
import type { PinResolver } from '../simulation/PinResolver';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import {
  getBoardPinManager,
  getBoardSimulator,
  getEsp32Bridge,
  useSimulatorStore,
} from '../store/useSimulatorStore';
import { boardsBench, CONSOLE, type Bench } from './helpers/boardsBench';

// Two emulated boards and a dozen commands to their sketches: alone a test
// takes a few seconds, and next to the other workers of a full run much more.
vi.setConfig({ testTimeout: 120_000 });

/** pulse-counter.c: OVF toggles every `threshold` rising edges of PULSE. */
const COUNTER = {
  wasm: 'board-buses/fixtures/chips-other-chips/pulse-counter.wasm',
  pins: ['PULSE', 'OVF', 'RST', 'GND', 'VCC'],
};
const UNO = 'arduino-uno';
const PICO = 'raspberry-pi-pico';
const ESP32 = 'esp32';

const build = boardsBench();

/** A click on a board of the canvas. */
async function select(bench: Bench, letter: string): Promise<void> {
  await act(async () => useSimulatorStore.getState().setActiveBoardId(bench.board(letter).id));
  await bench.frames(2);
}

/** The board is taken off the canvas, as its Delete key does. */
async function remove(bench: Bench, letter: string): Promise<void> {
  await act(async () => useSimulatorStore.getState().removeBoard(bench.board(letter).id));
  await bench.frames(2);
}

describe('a chip that counts', () => {
  it.each([
    ['the board that is selected', 'A', (pin: number) => `A.${pin}`],
    ['a board that is not', 'B', (pin: number) => `B.GP${pin}`],
  ] as Array<[string, string, (pin: number) => `${string}.${string}`]>)(
    'goes on from its count when a board is selected: on %s',
    async (_name, letter, pad) => {
      const [data, clock, full] = [6, 7, 8];
      const bench = await build({
        boards: [UNO, PICO],
        // Twelve edges to a toggle: one shiftOut is eight of them.
        chips: [{ id: 'count', ...COUNTER, attrs: { threshold: 12 } }],
        wires: [
          [pad(clock), 'count.PULSE'],
          ['count.OVF', pad(full)],
        ],
      });
      const own = bench.board(letter);
      await own.cmd(`l ${clock}`);
      await own.cmd(`s ${data} ${clock} 00`);
      expect(await own.cmd(`r ${full}`)).toBe('0');

      // Every board is clicked once, the chip's own too, and the first is selected again.
      for (const clicked of ['B', 'A']) await select(bench, clicked);

      // Eight more: the twelfth edge since the chip started is among them.
      await own.cmd(`s ${data} ${clock} 00`);
      expect(await own.cmd(`r ${full}`)).toBe('1');
    },
  );

  it('goes on from its count when a board it has no pin on leaves the canvas', async () => {
    const [data, clock, full] = [6, 7, 8];
    const bench = await build({
      boards: [UNO, PICO],
      chips: [{ id: 'count', ...COUNTER, attrs: { threshold: 12 } }],
      wires: [
        [`A.${clock}`, 'count.PULSE'],
        ['count.OVF', `A.${full}`],
      ],
    });
    const uno = bench.board('A');
    await uno.cmd(`l ${clock}`);
    await uno.cmd(`s ${data} ${clock} 00`);
    expect(await uno.cmd(`r ${full}`)).toBe('0');

    await remove(bench, 'B');

    await uno.cmd(`s ${data} ${clock} 00`);
    expect(await uno.cmd(`r ${full}`)).toBe('1');
  });
});

describe('the chips of a canvas with several boards', () => {
  /** The chips attached since the last call, by their ids. */
  function attaches(): () => string[] {
    const spy = vi.spyOn(PartSimulationRegistry.get('custom-chip')!, 'attachEvents');
    return () => {
      const ids = spy.mock.calls.map((call) => call[3]).sort();
      spy.mockClear();
      return ids;
    };
  }
  /** A chip with a pin on the Uno, the first wired, and two on the Pico. */
  const both: Array<[`${string}.${string}`, `${string}.${string}`]> = [
    ['A.7', 'both.PULSE'],
    ['both.OVF', 'B.GP5'],
    ['B.GP6', 'both.RST'],
  ];

  it('are attached again at no selection: one with pins on both, one wired to it alone, one wired to nothing', async () => {
    const seen = attaches();
    const bench = await build({
      boards: [UNO, PICO],
      chips: [
        { id: 'both', ...COUNTER },
        { id: 'chained', ...COUNTER },
        { id: 'loose', ...COUNTER },
      ],
      wires: [...both, ['both.OVF', 'chained.PULSE']],
    });
    expect(seen()).toEqual(['both', 'chained', 'loose']);

    for (const clicked of ['B', 'A', 'B']) await select(bench, clicked);
    expect(seen()).toEqual([]);
  });

  it('are attached again when the simulator of the board they live on is built anew, the first they are wired to or not', async () => {
    const seen = attaches();
    const bench = await build({
      boards: [UNO, PICO],
      chips: [{ id: 'both', ...COUNTER }],
      wires: both,
    });
    // Its first wire is to the Uno, and it lives on the Pico: most of its pins are there.
    const pico = bench.board('B').id;
    expect(chipHome(useSimulatorStore.getState(), 'both')).toBe(pico);
    expect(chipHostBoard('both')).toBe(pico);
    await select(bench, 'B');
    seen();

    // The selected board is made a board of its kind again: it gets a new simulator.
    await act(async () => useSimulatorStore.getState().setBoardType(PICO));
    expect(seen()).toEqual(['both']);
    await vi.waitFor(() => expect(chipHostBoard('both')).toBe(pico));
  });

  it('are attached again when a board they do not live on gets a new simulator, selected or not', async () => {
    const seen = attaches();
    const bench = await build({
      boards: [UNO, ESP32],
      chips: [{ id: 'both', ...COUNTER }],
      wires: [
        ['A.7', 'both.PULSE'],
        ['both.OVF', 'A.8'],
        ['B.GPIO4', 'both.RST'],
      ],
      // The ESP32 has no program and stays stopped: a running board is not built anew.
      programs: [CONSOLE.uno, null],
      start: 'A',
    });
    const [uno, esp] = [bench.board('A').id, bench.board('B').id];
    expect(chipHostBoard('both')).toBe(uno);
    seen();

    // Where a chip lives is read from every board of the canvas, and what it
    // has on the others is laid when it is attached.
    await act(async () => expect(useSimulatorStore.getState().rebuildEsp32Bridge(esp)).toBe(true));
    expect(seen()).toEqual(['both']);
    await vi.waitFor(() => expect(chipHostBoard('both')).toBe(uno));

    await select(bench, 'B');
    seen();
    await act(async () => expect(useSimulatorStore.getState().rebuildEsp32Bridge(esp)).toBe(true));
    expect(seen()).toEqual(['both']);
  });

  it('are attached again when the canvas changes while a board is between two simulators', async () => {
    const seen = attaches();
    const bench = await build({
      boards: [UNO, ESP32],
      chips: [{ id: 'count', ...COUNTER }],
      wires: [
        ['A.7', 'count.PULSE'],
        ['count.OVF', 'A.8'],
      ],
    });
    const esp = bench.board('B').id;
    expect(chipHostBoard('count')).toBe(bench.board('A').id);
    await select(bench, 'B');
    seen();

    // An engine that runs in the tab tells of its disconnection at once, and
    // the store notes it: the old simulator is gone and the new one not there.
    const bridge = getEsp32Bridge(esp)!;
    vi.spyOn(bridge, 'disconnect').mockImplementation(() => bridge.onDisconnected?.());
    const simulatorsSeen: unknown[] = [];
    const unwatch = useSimulatorStore.subscribe(() => simulatorsSeen.push(getBoardSimulator(esp)));
    await act(async () => useSimulatorStore.getState().setBoardType(ESP32));
    unwatch();
    expect(simulatorsSeen).toContain(undefined);

    expect(seen()).toEqual(['count']);
  });

  it('attached when the canvas had one board, stay attached when a second one comes and is selected', async () => {
    const seen = attaches();
    const bench = await build({
      boards: [UNO],
      chips: [
        { id: 'wired', ...COUNTER },
        { id: 'loose', ...COUNTER },
      ],
      wires: [['A.7', 'wired.PULSE']],
    });
    const store = () => useSimulatorStore.getState();
    const uno = bench.board('A').id;
    seen();

    let pico = '';
    await act(async () => void (pico = store().addBoard(PICO as never, 600, 100)));
    expect(seen()).toEqual([]);

    // The one with no wire to a board had the selected board's simulator, as
    // any part that reaches none: it follows the selection this once, to be on
    // the first board as a chip of a canvas with several, and never again.
    await act(async () => store().setActiveBoardId(pico));
    await bench.frames(2);
    expect(seen()).toEqual(['loose']);
    await vi.waitFor(() => expect(chipHostBoard('loose')).toBe(uno));

    await select(bench, 'A');
    await act(async () => store().setActiveBoardId(pico));
    await bench.frames(2);
    expect(seen()).toEqual([]);
  });

  it('stay attached at a click when the board that was selected has no simulator, on a board that has one', async () => {
    const seen = attaches();
    const bench = await build({
      boards: [UNO],
      chips: [
        { id: 'wired', ...COUNTER },
        { id: 'loose', ...COUNTER },
      ],
      wires: [['A.7', 'wired.PULSE']],
    });
    const store = () => useSimulatorStore.getState();
    const uno = bench.board('A').id;

    // A board of a kind this build does not know has no simulator. With it
    // selected, the chip that reaches no board is handed a stand-in for a
    // simulator, and runs on the Uno all the same.
    let other = '';
    await act(async () => {
      other = store().addBoard('a-board-this-build-does-not-know' as never, 600, 100);
      store().setActiveBoardId(other);
    });
    await bench.frames(2);
    expect(getBoardSimulator(other)).toBeUndefined();
    expect(store().simulator).toBeNull();
    await vi.waitFor(() => expect(chipHostBoard('loose')).toBe(uno));
    seen();

    for (const clicked of [uno, other, uno]) {
      await act(async () => store().setActiveBoardId(clicked));
      await bench.frames(2);
    }
    expect(seen()).toEqual([]);
  });

  it('stay attached when a board they do not run on leaves the canvas, selected or not', async () => {
    const seen = attaches();
    const bench = await build({
      boards: [UNO, PICO, UNO],
      chips: [
        { id: 'count', ...COUNTER },
        { id: 'loose', ...COUNTER },
      ],
      wires: [
        ['A.7', 'count.PULSE'],
        ['count.OVF', 'A.8'],
      ],
    });
    // Both run on the first board: one has its pins there, the other has none anywhere.
    for (const chip of ['count', 'loose']) expect(chipHostBoard(chip)).toBe(bench.board('A').id);
    seen();

    await remove(bench, 'C');
    expect(seen()).toEqual([]);

    await select(bench, 'B');
    await remove(bench, 'B');
    expect(seen()).toEqual([]);
  });

  it('stay attached when a board comes under the id of one that left', async () => {
    const seen = attaches();
    const bench = await build({
      boards: [UNO, PICO],
      chips: [{ id: 'count', ...COUNTER }],
      wires: [
        ['A.7', 'count.PULSE'],
        ['count.OVF', 'A.8'],
      ],
    });
    const store = () => useSimulatorStore.getState();
    const pico = bench.board('B').id;
    expect(chipHostBoard('count')).toBe(bench.board('A').id);
    seen();

    await remove(bench, 'B');
    // The ids of the boards are used again: the next Pico has the id of the first.
    let next = '';
    await act(async () => void (next = store().addBoard(PICO as never, 600, 100)));
    await bench.frames(2);
    expect(next).toBe(pico);
    expect(seen()).toEqual([]);
  });

  it('are attached again, once, when the board they run on leaves the canvas, a wire of theirs on it or not', async () => {
    const seen = attaches();
    const bench = await build({
      boards: [UNO, PICO],
      chips: [
        { id: 'both', ...COUNTER },
        { id: 'chained', ...COUNTER },
      ],
      wires: [...both, ['both.OVF', 'chained.PULSE']],
    });
    const pico = bench.board('B').id;
    for (const chip of ['both', 'chained']) expect(chipHostBoard(chip)).toBe(pico);
    seen();

    // The wires of 'both' to the Pico go with it. The one of 'chained' is to 'both' and stays.
    await remove(bench, 'B');
    expect(seen()).toEqual(['both', 'chained']);
    // One board is left: they are on it as any part is, and no host says where.
    for (const chip of ['both', 'chained']) expect(chipHostBoard(chip)).toBeNull();
  });
});

describe('the parts of a canvas with several boards', () => {
  /** A test marks the simulator a board is about to lose: no part is to be handed it again. */
  const REPLACED = Symbol('replaced');
  const markReplaced = (boardId: string): void => {
    (getBoardSimulator(boardId) as unknown as Record<symbol, unknown>)[REPLACED] = true;
  };
  /** Each attach of a part, by the board whose pins it was handed, and each detach. */
  function probes(boards: Record<string, string>) {
    const attached = new Map<string, string[]>();
    const detached = new Map<string, number>();
    PartSimulationRegistry.register('attach-probe', {
      attachEvents: (_element, simulator, _pinOf, id) => {
        const pins = (simulator as { pinManager?: unknown }).pinManager;
        const board = Object.keys(boards).find((name) => getBoardPinManager(boards[name]) === pins);
        const before = (simulator as Record<symbol, unknown>)[REPLACED] === true;
        const name = (board ?? 'none') + (before ? ', the simulator before' : '');
        attached.set(id, [...(attached.get(id) ?? []), name]);
        return () => void detached.set(id, (detached.get(id) ?? 0) + 1);
      },
    });
    return {
      /** What happened to part `id` since the last call. */
      since(id: string): { attached: string[]; detached: number } {
        const seen = { attached: attached.get(id) ?? [], detached: detached.get(id) ?? 0 };
        attached.delete(id);
        detached.delete(id);
        return seen;
      },
    };
  }
  const nothing = { attached: [], detached: 0 };

  it('stay attached when a board is selected, save the one that reaches no board', async () => {
    const boards: Record<string, string> = {};
    const seen = probes(boards);
    const bench = await build({
      boards: [UNO, PICO],
      chips: [],
      parts: [
        { id: 'on-uno', part: 'attach-probe' },
        { id: 'on-pico', part: 'attach-probe' },
        { id: 'loose', part: 'attach-probe' },
      ],
      wires: [
        ['on-uno.SIG', 'A.7'],
        ['on-pico.SIG', 'B.GP5'],
      ],
    });
    Object.assign(boards, { uno: bench.board('A').id, pico: bench.board('B').id });
    for (const id of ['on-uno', 'on-pico', 'loose']) seen.since(id);

    await select(bench, 'B');
    expect(seen.since('on-uno')).toEqual(nothing);
    expect(seen.since('on-pico')).toEqual(nothing);
    expect(seen.since('loose')).toEqual({ attached: ['pico'], detached: 1 });

    await select(bench, 'A');
    expect(seen.since('on-uno')).toEqual(nothing);
    expect(seen.since('on-pico')).toEqual(nothing);
    expect(seen.since('loose')).toEqual({ attached: ['uno'], detached: 1 });
  });

  it('read their pins at the levels of their own board, whichever is selected', async () => {
    const resolvers = new Map<string, PinResolver>();
    PartSimulationRegistry.register('level-probe', {
      attachEvents: (_element, _simulator, _pinOf, id, resolverOf) => {
        const resolver = resolverOf?.('SIG') ?? null;
        if (resolver === null) return () => {};
        resolvers.set(id, resolver);
        const off = resolver.onChange(() => {});
        return () => {
          off();
          resolvers.delete(id);
        };
      },
    });
    const bench = await build({
      boards: [UNO, PICO],
      chips: [],
      parts: [
        { id: 'on-uno', part: 'level-probe' },
        { id: 'on-pico', part: 'level-probe' },
      ],
      wires: [
        ['on-uno.SIG', 'A.7'],
        ['on-pico.SIG', 'B.GP5'],
      ],
    });
    await bench.board('A').cmd('h 7');
    await bench.board('B').cmd('h 5');
    const volts = () => ({
      uno: resolvers.get('on-uno')?.getCurrentVoltage(),
      pico: resolvers.get('on-pico')?.getCurrentVoltage(),
    });

    // The Uno is selected: a high pin of the Pico is at 3.3 V all the same.
    expect(volts()).toEqual({ uno: 5, pico: 3.3 });

    // And with the Pico selected when the parts are attached: a pin of the Uno is at 5 V.
    await select(bench, 'B');
    const first = resolvers.get('on-uno');
    await act(async () => useSimulatorStore.getState().restartParts());
    expect(resolvers.get('on-uno')).not.toBe(first);
    expect(volts()).toEqual({ uno: 5, pico: 3.3 });
  });

  it('attach again to the simulator of their board when it is built anew, selected or not', async () => {
    const boards: Record<string, string> = {};
    const seen = probes(boards);
    const bench = await build({
      boards: [UNO, ESP32],
      chips: [],
      parts: [
        { id: 'on-uno', part: 'attach-probe' },
        { id: 'on-esp', part: 'attach-probe' },
      ],
      wires: [
        ['on-uno.SIG', 'A.7'],
        ['on-esp.SIG', 'B.GPIO4'],
      ],
      // The ESP32 has no program and stays stopped: a running board is not built anew.
      programs: [CONSOLE.uno, null],
      start: 'A',
    });
    Object.assign(boards, { uno: bench.board('A').id, esp: bench.board('B').id });
    for (const id of ['on-uno', 'on-esp']) seen.since(id);
    const rebuild = () =>
      act(async () => {
        markReplaced(boards.esp);
        expect(useSimulatorStore.getState().rebuildEsp32Bridge(boards.esp)).toBe(true);
      });

    // The Uno is selected.
    await rebuild();
    expect(seen.since('on-esp')).toEqual({ attached: ['esp'], detached: 1 });
    expect(seen.since('on-uno')).toEqual(nothing);

    await select(bench, 'B');
    await rebuild();
    expect(seen.since('on-esp')).toEqual({ attached: ['esp'], detached: 1 });
    expect(seen.since('on-uno')).toEqual(nothing);
  });

  it('of a board that had no simulator attach to it when its kind is registered', async () => {
    // A board of a kind the overlay has not registered yet is on the canvas
    // with no simulator, and its pins are not known: a saved project can be
    // opened before its kinds come. Its parts reach no board until then.
    class LateSimulator implements ProBoardSimulator {
      readonly isProBoardSimulator = true as const;
      onSerialData = null;
      onPinChangeWithTime = null;
      readonly pinManager: unknown;
      constructor(pinManager: unknown) {
        this.pinManager = pinManager;
      }
      stop(): void {}
    }
    const lateKind: ProBoardDef = {
      kind: 'late-kind',
      label: 'Late board',
      fqbn: 'rp2040:rp2040:test',
      description: 'registered after its board was on the canvas',
      tag: 'velxio-test-late-kind',
      size: { w: 10, h: 10 },
      createSimulator: (pm) => new LateSimulator(pm),
    };
    const boards: Record<string, string> = {};
    const seen = probes(boards);
    const bench = await build({
      boards: [UNO],
      chips: [],
      parts: [{ id: 'on-late', part: 'attach-probe' }],
      wires: [],
    });
    const store = () => useSimulatorStore.getState();
    const late = store().addBoard(lateKind.kind as never, 600, 100);
    Object.assign(boards, { uno: bench.board('A').id, late });
    await act(async () => {
      store().setWires([
        {
          id: 'to-late',
          start: { componentId: 'on-late', pinName: 'SIG', x: 0, y: 0 },
          end: { componentId: late, pinName: 'GP5', x: 0, y: 0 },
          waypoints: [],
          color: '#0a0',
        },
      ] as never);
      store().setActiveBoardId(late);
    });
    await bench.frames(2);
    expect(getBoardSimulator(late)).toBeUndefined();
    seen.since('on-late');

    await act(async () => registerProBoards([lateKind]));
    expect(getBoardSimulator(late)).toBeInstanceOf(LateSimulator);
    expect(seen.since('on-late')).toEqual({ attached: ['late'], detached: 1 });
  });
});
