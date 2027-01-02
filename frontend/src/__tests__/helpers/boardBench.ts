/**
 * A board of the app with its circuit, run in Node: the real store, engine,
 * parts, buses and connectors, the canvas's solver through the Node build of
 * ngspice, and the read-back's (simulation/readBack) through the worker file
 * that the browser runs.
 */
import { onTestFinished, vi } from 'vitest';
import { busRegistry } from '../../simulation/buses/registry';
import { createStoreNetResolver } from '../../simulation/buses/storeResolver';
import { PartSimulationRegistry } from '../../simulation/parts/PartSimulationRegistry';
import '../../simulation/parts/BasicParts';
import '../../simulation/parts/ChipParts';
import { clearPartPinOwnership, withPartPinOwnership } from '../../simulation/partPinOwnership';
import { traceDetailed } from '../../simulation/PinTrace';
import { NgSpiceNodeAdapter } from '../../simulation/spice/adapters/NgSpiceNodeAdapter';
import {
  __resetMixedModeScheduler,
  __setSchedulerSolverFactoryForTests,
} from '../../simulation/spice/MixedModeScheduler';
import { guestMsOf } from '../../simulation/spice/guestClock';
import { startSimulation } from '../../simulation/spice/start';
import {
  getBoardSimulator,
  getEsp32Bridge,
  getStm32Bridge,
  useSimulatorStore,
} from '../../store/useSimulatorStore';
import { useElectricalStore } from '../../store/useElectricalStore';
import type { BoardKind } from '../../types/board';
import { installSolverWorker } from './solverWorker';

/** One end of a wire. The board's is 'board'. */
export type End = [componentId: string, pinName: string];
export interface Part {
  id: string;
  metadataId: string;
  properties?: Record<string, unknown>;
}

/** A board beside the bench's own. Its id is the one the wires name. */
export interface OtherBoard {
  id: string;
  kind: BoardKind;
  program: string | Uint8Array;
}

export interface BoardBench {
  /** What the program sent over its serial port. */
  readonly text: string;
  /** The same of a board beside it. */
  textOf(board: string): string;
  /** The simulator of the board, as the store has it now. */
  readonly sim: ReturnType<typeof getBoardSimulator>;
  /** Milliseconds of its own time that the board has run. */
  guestMs(): number;
  /** Its program stands still, waiting for the levels of its pins. Undefined: the engine is out of sight, in a worker. */
  readonly held: boolean | undefined;
  /** One frame of the page, without a turn for anybody else. */
  frame(): void;
  /** Run the board for some of its own time, in frames that take no less than the time they stand for. */
  run(ms: number): Promise<void>;
  /** Run it until `find` gives something. */
  until<T>(find: () => T | null | undefined | false, ms?: number): Promise<T>;
  set(part: string, properties: Record<string, unknown>): void;
  /** The element of a part, with what the part has set on it to draw itself. */
  element(part: string): HTMLElement;
  /** Milliseconds that the board stood still for answers between its frames, in all. */
  heldMs: number;
}

const FRAME_MS = 16;
const ID = 'board';

const frames = new Map<number, (at: number) => void>();
let lastFrame = 0;
vi.stubGlobal('requestAnimationFrame', (cb: (at: number) => void) => {
  frames.set(++lastFrame, cb);
  return lastFrame;
});
vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));

const cleanups: Array<() => void> = [];

/** The page as it was before the bench. */
function clearBench(): void {
  for (const undo of cleanups.splice(0).reverse()) undo();
  __resetMixedModeScheduler();
  clearPartPinOwnership();
  frames.clear();
}

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Whether the simulator of an engine of ours says that its program stands still. */
const simHeld = () => {
  const sim = getBoardSimulator(ID) as unknown as
    | { guestHeld?: boolean; readBack?: { holding: boolean } | null }
    | undefined;
  return sim?.guestHeld ?? sim?.readBack?.holding;
};

/**
 * Put a board and its circuit on the canvas, load the program (HEX, or a
 * binary image) and press Run, until the end of the test. `held`:
 * BoardBench.held, for an engine behind a bridge. The time of the bench is
 * that of its own board, not of the others.
 */
export async function boardBench(
  kind: BoardKind,
  program: string | Uint8Array,
  parts: Part[],
  wires: Array<[End, End]>,
  held: () => boolean | undefined = simHeld,
  others: OtherBoard[] = [],
): Promise<BoardBench> {
  onTestFinished(clearBench);
  const worker = installSolverWorker();
  cleanups.push(worker.restore);
  __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
  const store = useSimulatorStore;
  const boards: OtherBoard[] = [{ id: ID, kind, program }, ...others];
  for (const { id, kind } of boards) store.getState().addBoard(kind, 0, 0, id);
  const place = ([componentId, pinName]: End) => ({ componentId, pinName, x: 0, y: 0 });
  store.setState({
    components: parts.map((p) => ({ x: 0, y: 0, properties: {}, ...p })),
    wires: wires.map(([a, b], i) => ({
      id: `w${i}`,
      start: place(a),
      end: place(b),
      waypoints: [],
      color: '#0af',
    })),
  } as never);
  busRegistry.setResolver(createStoreNetResolver(() => store.getState()));
  busRegistry.netlistChanged();
  const stop = startSimulation();
  cleanups.push(() => {
    stop();
    for (const { id } of boards) {
      store.getState().stopBoard(id);
      store.getState().removeBoard(id);
    }
    // A part that burned out here is whole in the bench after it, which may
    // give one of its own the same name.
    store.setState({ components: [], wires: [], burntComponents: new Set() } as never);
    useElectricalStore.getState().reset();
  });
  await vi.waitUntil(() => useElectricalStore.getState().pinNetMap.size > 0, { timeout: 30_000 });

  for (const { id, program } of boards)
    store
      .getState()
      .compileBoardProgram(
        id,
        typeof program === 'string' ? program : Buffer.from(program).toString('base64'),
      );
  // The parts, as DynamicComponent attaches them.
  const elements = new Map<string, HTMLElement>();
  for (const { id, metadataId } of parts) {
    const element = Object.assign(new EventTarget(), { id }) as unknown as HTMLElement;
    elements.set(id, element);
    const off = PartSimulationRegistry.get(metadataId)?.attachEvents?.(
      element,
      withPartPinOwnership(getBoardSimulator(ID) ?? null, ID, id, metadataId) as never,
      (pin) => traceDetailed(store.getState(), id, pin, 0).arduinoPin,
      id,
    );
    if (off) cleanups.push(off);
  }

  const texts = new Map<string, string>();
  const textOf = (id: string) => texts.get(id) ?? '';
  for (const { id } of boards) {
    const port = (getStm32Bridge(id) ?? getEsp32Bridge(id) ?? getBoardSimulator(id)) as unknown as {
      onSerialData: (ch: string, uart?: number) => void;
      isConsoleUart?: (uart: number) => boolean;
    };
    port.onSerialData = (ch, uart) => {
      if (uart === undefined || (port.isConsoleUart?.(uart) ?? uart === 0))
        texts.set(id, textOf(id) + ch);
    };
    store.getState().startBoard(id);
  }
  let wall = 1000;
  // Its test is over, and what still waits here waits for ever. A wait that
  // the time limit of its test had cut went on behind the tests after it, and
  // ran their frames beside them: one slow test took the rest of its file
  // with it, each to its own limit.
  let over = false;
  cleanups.push(() => {
    over = true;
  });
  const gone = () => new Promise<never>(() => {});
  const bench: BoardBench = {
    get text() {
      return textOf(ID);
    },
    textOf,
    get sim() {
      return getBoardSimulator(ID);
    },
    get held() {
      return held();
    },
    heldMs: 0,
    guestMs: () => guestMsOf(getBoardSimulator(ID)) ?? 0,
    frame() {
      const due = [...frames];
      for (const [id, cb] of due) if (frames.delete(id)) cb(wall);
      wall += FRAME_MS;
    },
    async run(ms) {
      const end = bench.guestMs() + ms;
      while (bench.guestMs() < end) {
        if (over) await gone();
        const from = performance.now();
        bench.frame();
        await turn();
        if (held()) {
          const since = performance.now();
          while (held() && !over) await turn();
          bench.heldMs += performance.now() - since;
        }
        const left = FRAME_MS - (performance.now() - from);
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, left)));
      }
    },
    async until(find, ms = 2000) {
      const end = bench.guestMs() + ms;
      for (;;) {
        if (over) await gone();
        const found = find();
        if (found !== null && found !== undefined && found !== false) return found;
        if (bench.guestMs() > end)
          throw new Error(
            `not in ${ms} ms: ${boards.map(({ id }) => JSON.stringify(textOf(id).slice(-600))).join(', ')}`,
          );
        await bench.run(FRAME_MS);
      }
    },
    element: (part) => elements.get(part)!,
    set(part, properties) {
      store.setState((s) => ({
        components: s.components.map((c) =>
          c.id === part ? { ...c, properties: { ...c.properties, ...properties } } : c,
        ),
      }));
    },
  };
  return bench;
}
