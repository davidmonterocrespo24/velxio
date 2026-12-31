/**
 * Removing the selected board leaves the store on the board that is selected
 * next, and a board that is removed lets go of what it held.
 *
 * The store's flat fields (`simulator`, `pinManager`, `boardType`,
 * `compiledHex`, the serial monitor's) mirror the selected board: a click on a
 * board sets them all. The board that takes the place of a removed one is
 * selected without a click, and used to get `running` alone. The others went
 * on telling of the board that was gone, so a part that reaches no board,
 * which is handed the selected board's simulator, stayed on the simulator of
 * a board that was no longer on the canvas.
 *
 * A board that is removed also lets go of what is on its PIO. The store asked
 * for the board's simulator after it had forgotten it, so the radio of a
 * Pico W kept its bridge for as long as the page lived.
 *
 * The canvas that is left with no board at all is in four other files, since
 * the bench here keeps its first: emptied-canvas-is-of-no-board.test.ts (what
 * the store holds then), canvas-mounts-on-no-board.test.ts (the canvas that
 * mounts on it), canvas-without-board-keeps-time.test.ts (a chip on it) and
 * parts-with-no-simulator-hold-the-canvas-pins.test.ts (the pin manager its
 * parts hold).
 */
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  registerProBoards,
  type ProBoardDef,
  type ProBoardSimulator,
} from '../lib/proBoardRegistry';
import { installPioPeripheralFactory, type PioPeripheral } from '../simulation/PioPeripheral';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import {
  getBoardPinManager,
  getBoardSimulator,
  useSimulatorStore,
} from '../store/useSimulatorStore';
import { boardsBench, type Bench } from './helpers/boardsBench';

vi.setConfig({ testTimeout: 120_000 });

const UNO = 'arduino-uno';
const PICO = 'raspberry-pi-pico';
const PICO_W = 'pi-pico-w';

const build = boardsBench();
const store = () => useSimulatorStore.getState();

afterEach(() => installPioPeripheralFactory(null));

/** A click on a board of the canvas. */
async function select(bench: Bench, letter: string): Promise<void> {
  await act(async () => store().setActiveBoardId(bench.board(letter).id));
  await bench.frames(2);
}

/** The board is taken off the canvas: the store's own removal, where every
 *  way of taking one off ends (a loader's, the Delete key's, the assistant's). */
async function remove(bench: Bench, boardId: string): Promise<void> {
  await act(async () => store().removeBoard(boardId));
  await bench.frames(2);
}

/** What a board has that a flat field can be told by. */
function held(boardId: string) {
  const board = store().boards.find((b) => b.id === boardId)!;
  return {
    simulator: getBoardSimulator(boardId) as unknown,
    pinManager: getBoardPinManager(boardId) as unknown,
    kind: board.boardKind as string,
    program: board.compiledProgram,
  };
}
type Held = ReturnType<typeof held>;

/** The flat fields, each by the name of the board it is of. */
function flatOf(boards: Record<string, Held>) {
  const s = store();
  const of = (pick: (b: Held) => unknown, value: unknown): string =>
    Object.keys(boards).find((name) => pick(boards[name]) === value) ?? 'of no board';
  return {
    simulator: of((b) => b.simulator, s.simulator),
    pinManager: of((b) => b.pinManager, s.pinManager),
    boardType: of((b) => b.kind, s.boardType),
    compiledHex: of((b) => b.program, s.compiledHex),
    running: s.running,
    serialMonitorOpen: s.serialMonitorOpen,
  };
}

describe('the selected board is removed', () => {
  it('and the flat fields are those of the board that is selected next', async () => {
    // The Uno runs and the Pico does not: a board that runs has its monitor open.
    const bench = await build({ boards: [UNO, PICO], chips: [], wires: [], start: 'A' });
    const [uno, pico] = [bench.board('A').id, bench.board('B').id];
    const boards = { uno: held(uno), pico: held(pico) };
    expect(boards.uno.program).not.toBeNull();
    expect(boards.pico.program).not.toBeNull();
    await select(bench, 'B');
    expect(flatOf(boards)).toEqual({
      simulator: 'pico',
      pinManager: 'pico',
      boardType: 'pico',
      compiledHex: 'pico',
      running: false,
      serialMonitorOpen: false,
    });

    await remove(bench, pico);

    expect(store().activeBoardId).toBe(uno);
    expect(flatOf(boards)).toEqual({
      simulator: 'uno',
      pinManager: 'uno',
      boardType: 'uno',
      compiledHex: 'uno',
      running: true,
      serialMonitorOpen: true,
    });
  });

  it('and a part that reaches no board goes to the board that is selected next', async () => {
    /** The board whose pins the part was handed, at each attach. */
    const handed: string[] = [];
    const ids: Record<string, string> = {};
    PartSimulationRegistry.register('attach-probe', {
      attachEvents: (_element, simulator) => {
        const pins = (simulator as { pinManager?: unknown }).pinManager;
        handed.push(
          Object.keys(ids).find((name) => getBoardPinManager(ids[name]) === pins) ?? 'of no board',
        );
        return () => {};
      },
    });
    const bench = await build({
      boards: [UNO, PICO],
      chips: [],
      parts: [{ id: 'loose', part: 'attach-probe' }],
      wires: [],
      start: '',
    });
    Object.assign(ids, { uno: bench.board('A').id, pico: bench.board('B').id });
    await select(bench, 'B');
    expect(handed.at(-1)).toBe('pico');
    const before = handed.length;

    await remove(bench, ids.pico);

    expect(handed.slice(before)).toEqual(['uno']);
  });
});

describe('a board that is not selected is removed', () => {
  // This one held before: it is here so that it goes on holding.
  it('and the flat fields stay as they are, the monitor that was closed by hand too', async () => {
    const bench = await build({ boards: [UNO, PICO], chips: [], wires: [], start: 'A' });
    const [uno, pico] = [bench.board('A').id, bench.board('B').id];
    const boards = { uno: held(uno), pico: held(pico) };
    // Run opened the Uno's monitor, and its button closes it: the board's own
    // note of it goes on saying open, which is what a click on the board reads.
    await act(async () => store().toggleSerialMonitor());
    const before = flatOf(boards);
    expect(before).toMatchObject({ simulator: 'uno', boardType: 'uno', serialMonitorOpen: false });
    expect(store().boards.find((b) => b.id === uno)!.serialMonitorOpen).toBe(true);

    await remove(bench, pico);

    expect(store().activeBoardId).toBe(uno);
    expect(flatOf(boards)).toEqual(before);
  });
});

describe('a board that is removed lets go of what is on its PIO', () => {
  it('a Pico W of its radio', async () => {
    const detach = vi.fn();
    const radio: PioPeripheral = {
      feedWord: () => [],
      inDiscardableWriteData: () => false,
      resetFraming: () => {},
      hostWakeLevel: () => false,
      onHostWake: () => {},
      detach,
    };
    installPioPeripheralFactory((kind) => (kind === PICO_W ? radio : null));
    const bench = await build({ boards: [UNO, PICO_W], chips: [], wires: [], start: '' });
    const pico = bench.board('B').id;
    expect(
      (getBoardSimulator(pico) as unknown as { getPioPeripheral(): unknown }).getPioPeripheral(),
    ).toBe(radio);
    const before = detach.mock.calls.length;

    await remove(bench, pico);

    expect(detach.mock.calls.length - before).toBe(1);
  });

  /** A kind of an overlay whose simulator does `letGo` when it is told to let go of its PIO. */
  function overlayKind(kind: string, letGo: () => void): ProBoardDef {
    class OverlaySimulator implements ProBoardSimulator {
      readonly isProBoardSimulator = true as const;
      onSerialData = null;
      onPinChangeWithTime = null;
      stop(): void {}
      detachPioPeripheral(): void {
        letGo();
      }
    }
    return {
      kind,
      label: 'Overlay board',
      fqbn: 'rp2040:rp2040:test',
      description: 'a board of an overlay with something on its PIO',
      tag: `velxio-test-${kind}`,
      size: { w: 10, h: 10 },
      createSimulator: () => new OverlaySimulator(),
    };
  }
  /** A board of that kind next to the bench's Uno, and its id. */
  async function withBoardOf(def: ProBoardDef): Promise<{ bench: Bench; id: string }> {
    registerProBoards([def]);
    const bench = await build({ boards: [UNO], chips: [], wires: [], start: '' });
    const id = store().addBoard(def.kind as never, 600, 100);
    await bench.frames(1);
    expect(
      (getBoardSimulator(id) as { isProBoardSimulator?: boolean } | undefined)?.isProBoardSimulator,
    ).toBe(true);
    return { bench, id };
  }

  it('a board of an overlay of what its simulator has there', async () => {
    const letGo = vi.fn();
    const { bench, id } = await withBoardOf(overlayKind('overlay-kind-with-a-pio', letGo));

    await remove(bench, id);

    expect(letGo).toHaveBeenCalledTimes(1);
  });

  it('and it leaves the canvas all the same when that fails', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const letGo = vi.fn(() => {
      throw new Error('the peripheral will not go');
    });
    const { bench, id } = await withBoardOf(
      overlayKind('overlay-kind-that-will-not-let-go', letGo),
    );

    await remove(bench, id);

    expect(letGo).toHaveBeenCalledTimes(1);
    expect(store().boards.map((b) => b.id)).toEqual([bench.board('A').id]);
    expect(getBoardSimulator(id) === undefined, 'the board has no simulator left').toBe(true);
    // And it is said, with the board it was.
    expect(warned.mock.calls.map((call) => String(call[0]))).toContainEqual(
      expect.stringContaining(`${id}: its PIO peripheral was not detached`),
    );
  });
});
