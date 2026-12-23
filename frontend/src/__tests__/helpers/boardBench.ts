/**
 * A board of the app with its circuit, run in Node: the real store, engine,
 * parts, buses and connectors, the canvas's solver through the Node build of
 * ngspice, and the read-back's (simulation/readBack) through the worker file
 * that the browser runs.
 */
import { vi } from 'vitest';
import { busRegistry } from '../../simulation/buses/registry';
import { createStoreNetResolver } from '../../simulation/buses/storeResolver';
import { PartSimulationRegistry } from '../../simulation/parts/PartSimulationRegistry';
import '../../simulation/parts/BasicParts';
import '../../simulation/parts/ChipParts';
import { withPartPinOwnership } from '../../simulation/partPinOwnership';
import { traceDetailed } from '../../simulation/PinTrace';
import { NgSpiceNodeAdapter } from '../../simulation/spice/adapters/NgSpiceNodeAdapter';
import {
  __resetMixedModeScheduler,
  __setSchedulerSolverFactoryForTests,
} from '../../simulation/spice/MixedModeScheduler';
import { startSimulation } from '../../simulation/spice/start';
import { getBoardSimulator, useSimulatorStore } from '../../store/useSimulatorStore';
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

export interface BoardBench {
  /** What the program sent over its serial port. */
  readonly text: string;
  /** The simulator of the board, as the store has it now. */
  readonly sim: ReturnType<typeof getBoardSimulator>;
  /** Milliseconds of its own time that the board has run. */
  guestMs(): number;
  /** One frame of the page, without a turn for anybody else. */
  frame(): void;
  /** Run the board for some of its own time, in frames that take no less than the time they stand for. */
  run(ms: number): Promise<void>;
  /** Run it until `find` gives something. */
  until<T>(find: () => T | null | undefined | false, ms?: number): Promise<T>;
  set(part: string, properties: Record<string, unknown>): void;
  /** Milliseconds that the board stood still for answers between its frames, in all. */
  heldMs: number;
}

const FRAME_MS = 16;
const ID = 'board';

let frames: Array<(at: number) => void> = [];
vi.stubGlobal('requestAnimationFrame', (cb: (at: number) => void) => frames.push(cb));
vi.stubGlobal('cancelAnimationFrame', () => {});

const cleanups: Array<() => void> = [];

/** For afterEach: the page as it was before the bench. */
export function clearBench(): void {
  for (const undo of cleanups.splice(0).reverse()) undo();
  __resetMixedModeScheduler();
  frames = [];
}

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Put a board and its circuit on the canvas, load the program (HEX, or a binary image) and press Run. */
export async function boardBench(
  kind: BoardKind,
  program: string | Uint8Array,
  parts: Part[],
  wires: Array<[End, End]>,
): Promise<BoardBench> {
  const worker = installSolverWorker();
  cleanups.push(worker.restore);
  __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
  const store = useSimulatorStore;
  store.getState().addBoard(kind, 0, 0, ID);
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
    store.getState().stopBoard(ID);
    store.getState().removeBoard(ID);
    store.setState({ components: [], wires: [] } as never);
    useElectricalStore.getState().reset();
  });
  await vi.waitUntil(() => useElectricalStore.getState().pinNetMap.size > 0, { timeout: 30_000 });

  store
    .getState()
    .compileBoardProgram(
      ID,
      typeof program === 'string' ? program : Buffer.from(program).toString('base64'),
    );
  // The parts, as DynamicComponent attaches them.
  for (const { id, metadataId } of parts) {
    const off = PartSimulationRegistry.get(metadataId)?.attachEvents?.(
      Object.assign(new EventTarget(), { id }) as unknown as HTMLElement,
      withPartPinOwnership(getBoardSimulator(ID) ?? null, ID, id, metadataId) as never,
      (pin) => traceDetailed(store.getState(), id, pin, 0).arduinoPin,
      id,
    );
    if (off) cleanups.push(off);
  }

  let text = '';
  const listen = () => {
    const sim = getBoardSimulator(ID) as unknown as { onSerialData: (ch: string) => void };
    sim.onSerialData = (ch) => {
      text += ch;
    };
  };
  store.getState().startBoard(ID);
  listen();
  type Guest = { getCurrentCycles(): number; getClockHz(): number; guestHeld?: boolean };
  const guest = () => getBoardSimulator(ID) as unknown as Guest;
  let wall = 1000;
  const bench: BoardBench = {
    get text() {
      return text;
    },
    get sim() {
      return getBoardSimulator(ID);
    },
    heldMs: 0,
    guestMs: () => (guest().getCurrentCycles() / guest().getClockHz()) * 1000,
    frame() {
      for (const cb of frames.splice(0)) cb(wall);
      wall += FRAME_MS;
    },
    async run(ms) {
      const end = bench.guestMs() + ms;
      while (bench.guestMs() < end) {
        const from = performance.now();
        bench.frame();
        await turn();
        if (guest().guestHeld) {
          const since = performance.now();
          while (guest().guestHeld) await turn();
          bench.heldMs += performance.now() - since;
        }
        const left = FRAME_MS - (performance.now() - from);
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, left)));
      }
    },
    async until(find, ms = 2000) {
      const end = bench.guestMs() + ms;
      for (;;) {
        const found = find();
        if (found !== null && found !== undefined && found !== false) return found;
        if (bench.guestMs() > end)
          throw new Error(`not in ${ms} ms: ${JSON.stringify(text.slice(-600))}`);
        await bench.run(FRAME_MS);
      }
    },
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
