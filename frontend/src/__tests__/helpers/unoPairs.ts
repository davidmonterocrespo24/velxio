/**
 * Two Unos on the canvas of the real store, wired to each other and run frame
 * by frame by the product's own loops: each board runs a frame's worth of its
 * own time in one go, as on the screen.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, vi } from 'vitest';

import type { AVRSimulator } from '../../simulation/AVRSimulator';
import { busRegistry } from '../../simulation/buses';
import type { BusDiagnostic } from '../../simulation/buses/types';
import { resetInterconnect } from '../../simulation/Interconnect';
import {
  getBoardPinManager,
  getBoardSimulator,
  useSimulatorStore,
} from '../../store/useSimulatorStore';
import { clearAllPinManagerState, resetStore, setWires } from './multiBoardSetup';

export interface RunningUno {
  id: string;
  sim: AVRSimulator;
  /** What it printed. */
  out: () => string;
}

/** What the SS of the slave goes to instead of a pin in `lines`, and through what. */
export interface SelectWire {
  part?: 'resistor';
  to: 'master' | 'slave';
  pin: string;
}

/** A wire between the two: the pin on both, or the master's and the slave's. */
export type Line = string | [string, string];

/** Which of the two is plugged in first. */
export type StartOrder = 'slave first' | 'master first';

/** The image of a sketch in fixtures/<name>/. */
export const unoFixture = (name: string): string =>
  readFileSync(
    fileURLToPath(new URL(`../fixtures/${name}/${name}.ino.hex`, import.meta.url)),
    'utf-8',
  );

/** Call it once at the top of a test file, with where its sketches are. */
export function unoPairs(image: (sketch: string) => string = unoFixture) {
  const frames: FrameRequestCallback[] = [];
  const notes: BusDiagnostic[] = [];
  let off = () => {};
  let now = 1000;

  beforeEach(() => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});
    clearAllPinManagerState(useSimulatorStore, getBoardPinManager);
    resetInterconnect();
    resetStore(useSimulatorStore);
    frames.length = 0;
    notes.length = 0;
    off = busRegistry.onDiagnostic((d) => notes.push(d));
  });
  afterEach(() => {
    const { boards, stopBoard } = useSimulatorStore.getState();
    for (const b of boards) stopBoard(b.id);
    off();
    vi.unstubAllGlobals();
  });

  /** The product's Run, with this sketch. */
  function start(id: string, sketch: string): RunningUno {
    const { compileBoardProgram, startBoard } = useSimulatorStore.getState();
    compileBoardProgram(id, image(sketch));
    startBoard(id);
    const sim = getBoardSimulator(id) as unknown as AVRSimulator;
    let out = '';
    sim.onSerialData = (ch: string) => {
      out += ch;
    };
    return { id, sim, out: () => out };
  }

  return {
    /** What the bus said of the wiring. */
    notes,
    /** The two boards running, joined by these wires and their grounds. */
    async pair(
      master: string,
      slave: string,
      lines: Line[],
      ss?: SelectWire,
      order: StartOrder = 'slave first',
    ): Promise<{ master: RunningUno; slave: RunningUno }> {
      const a = 'arduino-uno';
      const b = useSimulatorStore.getState().addBoard('arduino-uno', 400, 100);
      const wires = [...lines, 'GND'].map((line) => {
        const [fromPin, toPin] = typeof line === 'string' ? [line, line] : line;
        return { fromBoard: a, fromPin, toBoard: b, toPin };
      });
      if (ss) {
        const far = { toBoard: ss.to === 'master' ? a : b, toPin: ss.pin };
        if (ss.part) {
          const part = {
            id: 'r1',
            metadataId: ss.part,
            x: 0,
            y: 0,
            properties: { value: '1000' },
          };
          useSimulatorStore.setState({ components: [part] });
          wires.push({ fromBoard: b, fromPin: '10', toBoard: 'r1', toPin: '1' });
          wires.push({ fromBoard: 'r1', fromPin: '2', ...far });
        } else wires.push({ fromBoard: b, fromPin: '10', ...far });
      }
      setWires(useSimulatorStore, wires);
      await Promise.resolve();
      if (order === 'master first') return { master: start(a, master), slave: start(b, slave) };
      const started = start(b, slave);
      return { master: start(a, master), slave: started };
    },
    /** So many animation frames of a 62.5 Hz display, each board's loop in turn. */
    async show(n: number, dt = 16): Promise<void> {
      for (let i = 0; i < n; i++) {
        now += dt;
        for (const cb of frames.splice(0)) cb(now);
        await Promise.resolve();
      }
    },
  };
}
