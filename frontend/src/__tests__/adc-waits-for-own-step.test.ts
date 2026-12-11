/**
 * analogRead waits for the step its own board's edge started
 * (velxio/velxio-prod#299).
 *
 * capacitor-charge (the book's chapter 24) drives pin 8 HIGH and reads C1 on
 * A0; on velxio.dev it printed 0 V for its first lines while the curve
 * already had C1 at 1.1 V. The step the edge starts is solved by the
 * circuit service while the guest runs on, and until it is published the
 * ADC hook read the circuit as it was before the edge: as many lines read 0
 * as the emulation got through before the solver answered.
 *
 * Here the first 300 ms of guest time run in frames back to back, with no
 * turn for the solver between them (an emulation that outruns the solve),
 * and the rest with a turn after each frame. Every line must be the curve
 * at the time analogRead ran, the first ones included: the hook holds the
 * guest at the conversion until the step is published.
 *
 * Runs the real store, AVR (capacitor-charge-curve, the gallery sketch
 * compiled by the backend), circuit service, scheduler, ADC bridge and
 * ngspice (the Node adapter).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

vi.stubGlobal('window', {
  setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
  clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});
let frames: Array<(t: number) => void> = [];
vi.stubGlobal('requestAnimationFrame', (cb: (t: number) => void) => {
  frames.push(cb);
  return frames.length;
});
vi.stubGlobal('cancelAnimationFrame', () => {});

import { useSimulatorStore, getBoardSimulator } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';
import { startSimulation } from '../simulation/spice/start';
import {
  __resetMixedModeScheduler,
  __setSchedulerSolverFactoryForTests,
} from '../simulation/spice/MixedModeScheduler';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import type { AVRSimulator } from '../simulation/AVRSimulator';

const HEX = readFileSync(
  fileURLToPath(new URL('./fixtures/avr-capacitor-charge-curve/capacitor-charge-curve.ino.hex', import.meta.url)),
  'utf-8',
);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const f of cleanups.splice(0)) f();
  __resetMixedModeScheduler();
});

describe('analogRead waits for the step its own edge started (velxio/velxio-prod#299)', () => {
  it('the lines read before the solver answers are the curve, not the circuit before the edge', { timeout: 120_000 }, async () => {
    __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
    const st = useSimulatorStore.getState();
    const id = 'uno-rc299';
    st.addBoard('arduino-uno', 0, 0, id);
    useSimulatorStore.setState((s) => ({
      components: [
        ...s.components.filter((c) => c.id !== 'r1' && c.id !== 'c1'),
        { id: 'r1', metadataId: 'resistor', x: 0, y: 0, properties: { value: '10000' } },
        { id: 'c1', metadataId: 'capacitor', x: 0, y: 0, properties: { value: '100u' } },
      ],
    }) as never);
    const wire = (wid: string, a: [string, string], b: [string, string]) =>
      useSimulatorStore.getState().addWire({
        id: wid,
        start: { componentId: a[0], pinName: a[1], x: 0, y: 0 },
        end: { componentId: b[0], pinName: b[1], x: 0, y: 0 },
        waypoints: [],
        color: '#0af',
      } as never);
    wire('w1', [id, '8'], ['r1', '1']);
    wire('w2', ['r1', '2'], ['c1', '1']);
    wire('w3', ['r1', '2'], [id, 'A0']);
    wire('w4', ['c1', '2'], [id, 'GND.1']);

    const stopSim = startSimulation();
    cleanups.push(() => {
      stopSim();
      const s = useSimulatorStore.getState();
      s.stopBoard?.(id);
      s.removeBoard(id);
      useSimulatorStore.setState((x) => ({ components: x.components.filter((c) => c.id !== 'r1' && c.id !== 'c1') }) as never);
      useElectricalStore.getState().reset();
    });
    await sleep(50); // the first deck: pin 8 not driven yet, the capacitor at 0 V

    frames = [];
    useSimulatorStore.getState().compileBoardProgram(id, HEX);
    useSimulatorStore.getState().startBoard(id);
    const sim = getBoardSimulator(id) as unknown as AVRSimulator;
    let line = '';
    const lines: Array<{ text: string; guestS: number }> = [];
    sim.onSerialData = (ch: string) => {
      if (ch === '\n') {
        lines.push({ text: line.trim(), guestS: sim.getCurrentCycles() / sim.getClockHz() });
        line = '';
      } else line += ch;
    };
    const guestS = () => sim.getCurrentCycles() / sim.getClockHz();

    let ts = 1000;
    const frame = () => {
      const pending = frames.splice(0);
      for (const cb of pending) cb(ts);
      ts += 50;
    };
    // An emulation that outruns the solver: six 50 ms frames, no turn for it.
    for (let f = 0; f < 6; f++) frame();
    // Then a turn after each frame, until 1.2 s of guest time.
    const wallEnd = Date.now() + 60_000;
    while (guestS() < 1.2 && Date.now() < wallEnd) {
      frame();
      await sleep(1);
    }
    expect(guestS(), 'the guest ran on after the step was published').toBeGreaterThanOrEqual(1.2);

    const readings = lines
      .map((l) => ({ v: Number(/V_cap = ([\d.]+)/.exec(l.text)?.[1]), guestS: l.guestS }))
      .filter((r) => Number.isFinite(r.v));
    expect(readings.length).toBeGreaterThan(8);
    // Each line is the curve at the time analogRead ran (the line ends 15
    // characters, 15.6 ms at 9600 baud, after the read), from the first.
    const tau = 10e3 * 100e-6;
    for (const r of readings) {
      const t = Math.max(0, r.guestS - 0.0156);
      const expected = 5 * (1 - Math.exp(-t / tau));
      expect(Math.abs(r.v - expected), `V(${t.toFixed(3)} s) = ${r.v}, expected ${expected.toFixed(3)}`).toBeLessThan(0.05);
    }
  });
});
