/**
 * Several boards and the chips between them, as a page has them: the store,
 * its engines, the parts mounted with React and the bus fabric are the
 * product's own. What stands in is the display: a frame here is one call of
 * every callback that was waiting, so each board runs a frame's worth of its
 * own time in one go and one board after the other, as on the screen.
 *
 * The file runs in the node environment with a jsdom window put in by hand (as
 * board-buses-repro-chips-other does), and what needs one is imported after.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import { Fragment, act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, vi } from 'vitest';
import { populateGlobal } from 'vitest/runtime';
import '../../simulation/parts';
import { resetInterconnect } from '../../simulation/Interconnect';
import { ChipInstance } from '../../simulation/customChips/ChipRuntime';
import { resetChipNetIndexForTest } from '../../simulation/customChips/chipNets';
import { getBoardPinManager, getBoardSimulator, useSimulatorStore } from '../../store/useSimulatorStore';
import { clearAllPinManagerState, resetStore } from './multiBoardSetup';

populateGlobal(
  globalThis,
  new JSDOM('<!DOCTYPE html><html><body></body></html>', { pretendToBeVisual: true, url: 'http://localhost:3000' })
    .window,
  { bindFunctions: true },
);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const waiting = new Map<number, FrameRequestCallback>();
let handle = 0;
let displayMs = 1000;
Object.assign(globalThis, {
  requestAnimationFrame: (cb: FrameRequestCallback): number => {
    waiting.set(++handle, cb);
    return handle;
  },
  cancelAnimationFrame: (h: number): void => void waiting.delete(h),
});

const fixture = (path: string): Buffer =>
  readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)));

/** spi-console.ino: `h P`, `l P`, `r P`, `q P0..P7`, `s DATA CLK HH`, `t HH`. */
export const CONSOLE = {
  uno: fixture('board-buses/fixtures/chips-spi-console/uno/spi-console.ino.hex').toString('utf8'),
  pico: fixture('board-buses/fixtures/chips-spi-console/pico/spi-console.ino.bin').toString('base64'),
};

export interface ChipSpec {
  id: string;
  /** Its code, a file of this directory's fixtures or the module itself, or a catalog part that runs a chip. */
  wasm?: string | Uint8Array;
  part?: string;
  pins?: string[];
  pulls?: Record<string, 'up' | 'down'>;
  attrs?: Record<string, number>;
}

/** An end of a wire: `A.7` is pin 7 of the first board, `inv.IN` the pin of a chip. */
type End = `${string}.${string}`;

export interface Circuit {
  /** Their kinds: the first is A, the next B. */
  boards: string[];
  chips: ChipSpec[];
  /** Parts of the catalog that run no chip. */
  parts?: Array<{ id: string; part: string }>;
  wires: Array<[End, End]>;
  /** The program of each board: the console of its kind when left out. */
  programs?: Array<string | null>;
  /** The order they are started in, by letter. */
  start?: string;
}

/** A level at an instant of the board's own time, in microseconds. */
export type Edge = [us: number, level: boolean];

interface Engine {
  getCurrentCycles(): number;
  getClockHz(): number;
  setSpeed(speed: number): void;
  setPinState(pin: number, level: boolean): void;
  serialWrite(text: string): void;
  onSerialData: ((text: string) => void) | null;
}

export interface BenchBoard {
  readonly id: string;
  readonly sim: Engine;
  us(): number;
  /** What the page has a pin at, and each change of it from here on. */
  level(pin: number): boolean;
  edges(pin: number): Edge[];
  /** One line to the console sketch, and its answer, once the other boards have had what it did. */
  cmd(line: string): Promise<string>;
}

export interface Bench {
  board(letter: string): BenchBoard;
  frames(n: number, ms?: number): Promise<void>;
  start(letters: string): void;
}

/** A frame of a display at 60 Hz, and the short ones a command is run in, which take less of the test's time. */
const FRAME_MS = 1000 / 60;
const CMD_FRAME_MS = 5;
/** What an edge from one board to another takes at most, and some: each has its own clock, and they run in turn. */
const LINE_MS = 50;

/** The boards of the canvas, for the turns of the page. */
let live: BenchBoard[] = [];

/**
 * A board that needs more of the page's time than a frame may take of it goes
 * on in the page's next turns, which it has here until its frame is run.
 */
async function frames(n: number, ms = FRAME_MS): Promise<void> {
  for (let i = 0; i < n; i++) {
    displayMs += ms;
    const { boards } = useSimulatorStore.getState();
    const due = live
      .filter(({ id }) => boards.find((b) => b.id === id)?.running)
      .map((b) => ({ b, at: b.us() + 1000 * ms - 100 }));
    for (const [h, cb] of [...waiting]) if (waiting.delete(h)) cb(displayMs);
    await Promise.resolve();
    for (let turns = 0; turns < 40 && due.some(({ b, at }) => b.us() < at); turns++) {
      await new Promise((r) => setTimeout(r, 0));
    }
  }
}

let root: Root | null = null;

function clear(): void {
  clearAllPinManagerState(useSimulatorStore, getBoardPinManager);
  resetInterconnect();
  resetStore(useSimulatorStore);
  resetChipNetIndexForTest();
}

async function takeDown(): Promise<void> {
  const { boards, stopBoard, removeBoard } = useSimulatorStore.getState();
  for (const b of boards) if (b.running) stopBoard(b.id);
  if (root) act(() => root!.unmount());
  root = null;
  for (const b of useSimulatorStore.getState().boards.slice(1)) removeBoard(b.id);
  live = [];
  waiting.clear();
  clear();
  await new Promise((r) => setTimeout(r, 0));
}

/** Call it once at the top of a test file. */
export function boardsBench(): (circuit: Circuit) => Promise<Bench> {
  afterEach(async () => {
    await takeDown();
    vi.restoreAllMocks();
  });

  return async function build(circuit) {
    for (const say of ['log', 'info', 'debug'] as const) vi.spyOn(console, say).mockImplementation(() => {});
    clear();
    const store = () => useSimulatorStore.getState();
    // A canvas starts with an Uno: the first one is that.
    if (circuit.boards[0] !== 'arduino-uno') throw new Error('the first board of the bench is an Uno');
    const ids = [store().boards[0].id];
    for (const [i, kind] of circuit.boards.slice(1).entries()) {
      ids.push(store().addBoard(kind as never, 600 * (i + 1), 100));
    }
    const idOf = (letter: string): string => ids[letter.charCodeAt(0) - 65];

    const onCanvas: ChipSpec[] = [...circuit.chips, ...(circuit.parts ?? [])];
    const components = onCanvas.map((chip, i) => ({
      id: chip.id,
      metadataId: chip.part ?? 'custom-chip',
      x: 100 * i,
      y: 300,
      properties: chip.wasm
        ? {
            wasmBase64: (typeof chip.wasm === 'string' ? fixture(chip.wasm) : Buffer.from(chip.wasm)).toString('base64'),
            chipJson: JSON.stringify({ name: chip.id, pins: chip.pins, pulls: chip.pulls }),
            attrs: chip.attrs ?? {},
          }
        : {},
    }));
    useSimulatorStore.setState({ components: components as never });
    const end = (e: End) => {
      const [who, pin] = e.split('.');
      return { componentId: /^[A-D]$/.test(who) ? idOf(who) : who, pinName: pin, x: 0, y: 0 };
    };
    store().setWires(
      circuit.wires.map(([a, b], i) => ({ id: `w${i}`, start: end(a), end: end(b), waypoints: [], color: '#0a0' })),
    );
    circuit.boards.forEach((kind, i) => {
      const program = circuit.programs?.[i] ?? (kind.includes('pico') ? CONSOLE.pico : CONSOLE.uno);
      if (circuit.programs?.[i] !== null) store().compileBoardProgram(ids[i], program);
    });

    const started = vi.spyOn(ChipInstance.prototype, 'start');
    const { DynamicComponent } = await import('../../components/DynamicComponent');
    const { createRoot } = await import('react-dom/client');
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await act(async () => {
      root!.render(
        createElement(
          Fragment,
          null,
          components.map((c) =>
            createElement(DynamicComponent, {
              key: c.id,
              id: c.id,
              metadata: { id: c.metadataId, tagName: 'div', name: c.id, properties: [], defaultValues: {} } as never,
              properties: c.properties,
            }),
          ),
        ),
      );
    });
    // A chip is compiled the first time it is on the page, which takes a while.
    await vi.waitFor(() => {
      const ofChips = new Set(started.mock.contexts.map((c) => (c as unknown as { componentId?: string }).componentId));
      for (const c of circuit.chips) if (!ofChips.has(c.id)) throw new Error(`${c.id} has not started`);
    }, 5000);

    const boards = new Map(
      ids.map((id, i): [string, BenchBoard] => {
        const sim = getBoardSimulator(id) as unknown as Engine;
        const pins = getBoardPinManager(id)!;
        let out = '';
        sim.onSerialData = (text) => {
          out += text;
        };
        const us = () => (sim.getCurrentCycles() / sim.getClockHz()) * 1e6;
        const until = async (done: () => boolean, what: string): Promise<void> => {
          for (let n = 0; n < 1000; n++) {
            if (done()) return;
            await frames(1, CMD_FRAME_MS);
          }
          throw new Error(`${what}; it printed ${JSON.stringify(out)}`);
        };
        return [
          String.fromCharCode(65 + i),
          {
            id,
            sim,
            us,
            level: (pin) => pins.getPinState(pin),
            edges(pin) {
              const seen: Edge[] = [];
              pins.onPinChange(pin, (_pin, level) => seen.push([us(), level]));
              return seen;
            },
            async cmd(line) {
              await until(() => out.includes('READY'), 'the sketch never started');
              const from = out.length;
              sim.serialWrite(`${line}\n`);
              const answer = () => /=([^\r\n]*)\r?\n/.exec(out.slice(from));
              await until(() => answer() !== null, `no answer to "${line}"`);
              await frames(LINE_MS / CMD_FRAME_MS, CMD_FRAME_MS);
              return answer()![1].trim();
            },
          },
        ];
      }),
    );
    live = [...boards.values()];
    const start = (letters: string): void => {
      for (const letter of letters) store().startBoard(idOf(letter));
    };
    start(circuit.start ?? [...boards.keys()].join(''));
    return { board: (letter) => boards.get(letter)!, frames, start };
  };
}
