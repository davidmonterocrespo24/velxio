// @vitest-environment jsdom
/**
 * A pin that an analog output of its chip drives, on the oscilloscope: its row
 * has the volts the chip puts out, each at its time. A solve has a few of them
 * in a window of the canvas; a DAC fed by a timer makes thousands.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { drawWaveform } from '../components/simulator/oscilloscopeDraw';
import type { ScopeSink } from '../simulation/busScope';
import { resolveProbe } from '../simulation/probeResolve';
import { useOscilloscopeStore, type OscSample } from '../store/useOscilloscopeStore';
import {
  getBoardPinManager,
  getEsp32Bridge,
  scopeSeedFor,
  useSimulatorStore,
} from '../store/useSimulatorStore';
import type { BoardKind } from '../types/board';
import type { Wire } from '../types/wire';

/** The texts and the path of what is drawn. */
function recorder() {
  const path: Array<[number, number]> = [];
  const texts: string[] = [];
  let stroke = '';
  const ctx = new Proxy({} as Record<string, unknown>, {
    get: (_o, k: string) => {
      if (k === 'moveTo' || k === 'lineTo')
        return (x: number, y: number) => stroke === '#ff0' && path.push([x, y]);
      if (k === 'fillText') return (text: string) => texts.push(text);
      if (k === 'measureText') return () => ({ width: 10 });
      return () => undefined;
    },
    set: (_o, k: string, v: unknown) => {
      if (k === 'strokeStyle') stroke = String(v);
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
  return { ctx, path, texts };
}

describe('the row of a pin in volts', () => {
  const HIGH_Y = 15;
  const LOW_Y = 85;
  /** A window of 10 ms, 100 px to the 2 ms, of a 3.3 V board. */
  const draw = (samples: OscSample[], highV?: number) => {
    const { ctx, path, texts } = recorder();
    drawWaveform(
      ctx,
      { width: 500, height: 100 },
      samples,
      '#ff0',
      10,
      10,
      undefined,
      undefined,
      highV,
    );
    return { path: path.map(([x, y]) => [Math.round(x), +y.toFixed(3)]), texts };
  };
  const y = (volts: number) => +(LOW_Y - ((LOW_Y - HIGH_Y) * volts) / 3.3).toFixed(3);
  const samples = [
    { timeMs: -1, state: false, volts: 0.33 },
    { timeMs: 2, state: false, volts: 1.65 },
    { timeMs: 4, state: true, volts: 3.3 },
    { timeMs: 6, state: false },
  ];

  it('stands at each voltage until the next, and is a level again once the output lets go', () => {
    const { path, texts } = draw(samples, 3.3);
    const levels = path.filter(([, py], i) => i === 0 || py !== path[i - 1]![1]);
    expect(levels).toEqual([
      [0, y(0.33)],
      [100, y(1.65)],
      [200, HIGH_Y],
      [300, LOW_Y],
    ]);
    // The two lines have the name that fits the end of the row they stand at.
    expect(texts).toEqual(['H', 'L']);
    expect(draw(samples.slice(0, 3), 3.3).texts).toEqual(['3.3 V', '0 V']);
  });

  it('does not leave the row, whatever the voltage', () => {
    const { path } = draw(
      [
        { timeMs: 0, state: true, volts: 5 },
        { timeMs: 5, state: false, volts: -1 },
      ],
      3.3,
    );
    expect(new Set(path.map(([, py]) => py))).toEqual(new Set([HIGH_Y, LOW_Y]));
  });

  it('of a pin with levels alone is as it always was', () => {
    const { path, texts } = draw(
      [
        { timeMs: 0, state: false },
        { timeMs: 5, state: true },
      ],
      3.3,
    );
    expect(new Set(path.map(([, py]) => py))).toEqual(new Set([HIGH_Y, LOW_Y]));
    expect(texts).toEqual(['H', 'L']);
  });
});

describe('on a board', () => {
  const boards = new Set<string>();
  const add = (kind: string, id: string) => {
    boards.add(id);
    useSimulatorStore.getState().addBoard(kind as BoardKind, 0, 0, id);
    return getBoardPinManager(id)!;
  };
  const clearScope = () => {
    const s = useOscilloscopeStore.getState();
    for (const c of [...s.channels]) s.removeChannel(c.id);
  };
  beforeEach(() => {
    clearScope();
    useOscilloscopeStore.setState({ running: true, triggerMode: 'auto' });
  });
  afterEach(() => {
    clearScope();
    for (const id of boards) useSimulatorStore.getState().removeBoard(id);
    boards.clear();
    useSimulatorStore.setState({ components: [], wires: [] } as never);
  });

  it('a channel put on the pin starts at the volts it has, and takes every sample of the bridge', () => {
    const pm = add('esp32', 'e');
    useSimulatorStore.setState((s) => ({
      boards: s.boards.map((b) => (b.id === 'e' ? { ...b, running: true } : b)),
    }));
    pm.setPinVolts(25, { volts: 1.2, buffered: true });
    const seed = scopeSeedFor('e', 25)!;
    expect(seed).toMatchObject({ state: false, volts: 1.2 });
    expect(scopeSeedFor('e', 26)).not.toHaveProperty('volts');
    useOscilloscopeStore.getState().addChannel('e', 25, 'D25', 3.3, seed);

    const sink = getEsp32Bridge('e')!.onPinChangeWithTime as ScopeSink;
    const at = seed.timeMs;
    sink.runs!([
      {
        pin: 25,
        samples: [
          { timeMs: at + 1, state: false, volts: 1.3 },
          { timeMs: at + 2, state: false, volts: 1.4 },
          { timeMs: at + 3, state: true, volts: 1.8 },
          { timeMs: at + 4, state: false },
        ],
      },
    ]);
    const row = useOscilloscopeStore.getState().samples['osc-ch-e-25']!;
    expect(row.map((s) => s.volts)).toEqual([1.2, 1.3, 1.4, 1.8, undefined]);
  });

  const wire = (id: string, a: [string, string], b: [string, string]): Wire => ({
    id,
    start: { componentId: a[0], pinName: a[1], x: 0, y: 0 },
    end: { componentId: b[0], pinName: b[1], x: 0, y: 0 },
    waypoints: [],
    color: '#0af',
  });
  /** PA4 - R1 - PA0, and PA4 at once to an amplifier. */
  function probed(on: boolean) {
    const pm = add('stm32-olimex-h405', 'o');
    pm.setPinDirection(4, 0);
    pm.setPinDirection(0, 0);
    if (on) pm.setPinVolts(4, { volts: 1, buffered: true });
    const direct = wire('direct', ['o', 'PA4'], ['r', '1']);
    const beside = wire('beside', ['r', '1'], ['amp', 'IN+']);
    const past = wire('past', ['r', '2'], ['o', 'PA0']);
    useSimulatorStore.setState({
      components: [
        { id: 'r', metadataId: 'resistor', x: 0, y: 0, properties: { value: '1000' } },
        { id: 'amp', metadataId: 'opamp-lm358', x: 0, y: 0, properties: {} },
      ],
      wires: [direct, beside, past],
    } as never);
    const pinNetMap = new Map([
      ['o:PA4', 'n0'],
      ['r:1', 'n0'],
      ['amp:IN+', 'n0'],
      ['r:2', 'n1'],
      ['o:PA0', 'n1'],
    ]);
    const kinds = [direct, beside, past].map((w) => {
      const target = resolveProbe(w, { state: useSimulatorStore.getState(), pinNetMap })!;
      return target.kind === 'digital' ? `pin ${target.pin}` : target.netName;
    });
    return kinds;
  }

  it("a probe anywhere on its wire is the pin's own row; past a resistor it is the circuit's voltage", () => {
    expect(probed(true)).toEqual(['pin 4', 'pin 4', 'n1']);
  });

  it("and with the output off the pads are the ADC's: the circuit has them", () => {
    expect(probed(false)).toEqual(['n0', 'n0', 'n1']);
  });
});
