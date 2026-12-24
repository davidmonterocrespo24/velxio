/**
 * A signal that repeats, as the feed gives it to a board whose engine samples
 * it itself, at each conversion and at its own time (the ESP32 family and the
 * STM32 boards, velxio/velxio-prod#360): one table at even steps, and how long
 * it lasts.
 *
 * The solver's capture is not that table. ngspice picks its own time points,
 * eight of them in the first millisecond of a 50 Hz sine, so sent as they came
 * the sine was up to 1.6 V off. It can hold the circuit's start-up, and end
 * in the middle of a period. And the state a pin goes back to brings the flat
 * capture that it was first solved with, which stood over the step the pin had
 * just started: a capacitor that a pin discharges read 0 V at once.
 *
 * Real netlists, service and ngspice (the Node adapter). The board's ADC is a
 * stand-in that does what the engines do: a waveform is over the constant
 * level until it is taken away.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CircuitSimulationService,
  type MixedModeSchedulerPort,
  type SimulatorStorePort,
} from '../simulation/spice/CircuitSimulationService';
import {
  __resetMixedModeScheduler,
  __setSchedulerSolverFactoryForTests,
  getMixedModeScheduler,
} from '../simulation/spice/MixedModeScheduler';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import { connectAnalogInputsToMcu } from '../simulation/spice/connectAnalogInputsToMcu';
import { createElectricalStorePort } from '../simulation/spice/start';
import type { PinSourceState } from '../simulation/spice/types';
import { getBoardSimulator, useSimulatorStore } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';

type End = [part: string, pin: string];
interface Circuit {
  parts: Array<[id: string, metadataId: string, properties: Record<string, unknown>]>;
  wires: Array<[End, End]>;
}

const ID = 'esp';
const cleanups: Array<() => void> = [];
beforeEach(() => __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter()));
afterEach(() => {
  for (const f of cleanups.splice(0).reverse()) f();
  __resetMixedModeScheduler();
});

/** The circuit on an ESP32: `drive` has the program move a pin, and `adc` is what GPIO34 is at, at a time of the board's. */
async function onAnEsp32({ parts, wires }: Circuit, pins: Record<string, PinSourceState> = {}) {
  useSimulatorStore.getState().addBoard('esp32', 0, 0, ID);
  let guestS = 0;
  let volts = NaN;
  let wave: { codes: Uint16Array; periodNs: number } | null = null;
  Object.assign(getBoardSimulator(ID) as object, {
    getGuestMicros: () => guestS * 1e6,
    setAdcVoltage: (_pin: number, v: number) => {
      volts = v;
      return true;
    },
    setAdcWaveform: (_pin: number, codes: Uint16Array, periodNs: number) => {
      wave = codes.length > 0 ? { codes, periodNs } : null;
      return true;
    },
  });
  const adc = (atS: number): number => {
    if (!wave) return volts;
    const { codes, periodNs } = wave;
    const at = (((atS * 1e9) % periodNs) / periodNs) * (codes.length - 1);
    const i = Math.floor(at);
    return ((codes[i] + ((codes[i + 1] ?? codes[i]) - codes[i]) * (at - i)) / 4095) * 3.3;
  };

  const simStore: SimulatorStorePort = {
    getState: () => ({
      components: parts.map(([id, metadataId, properties]) => ({ id, metadataId, properties })),
      wires: wires.map(([a, b], i) => ({
        id: `w${i}`,
        start: { componentId: a[0], pinName: a[1] },
        end: { componentId: b[0], pinName: b[1] },
      })),
      boards: [{ id: ID, boardKind: 'esp32', running: true }],
    }),
    subscribe: () => () => {},
  };
  const service = new CircuitSimulationService(
    simStore,
    createElectricalStorePort(),
    getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
    { collectBoardPinStates: () => pins },
  );
  cleanups.push(
    () => useSimulatorStore.getState().removeBoard(ID),
    () => useElectricalStore.getState().reset(),
    connectAnalogInputsToMcu(),
    () => service.stop(),
  );
  /** Until the service has nothing under way. */
  const settled = async (): Promise<void> => {
    for (let quiet = 0, i = 0; quiet < 3 && i < 1500; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const { busy, tickQueued, windowOpen } = service.debugState() as Record<string, boolean>;
      quiet = busy || tickQueued || windowOpen ? 0 : quiet + 1;
    }
  };
  await service.tick();
  await settled();
  return {
    adc,
    drive: async (pin: string, v: number, atS: number): Promise<void> => {
      pins = { ...pins, [pin]: { type: 'digital', v } };
      guestS = atS;
      await service.handleMcuEdge(ID, pin, v > 0, 3.3, atS * 1000);
      await settled();
    },
    /** The board's clock goes on, and the feed has the time to follow a step. */
    at: async (atS: number): Promise<number> => {
      guestS = atS;
      await new Promise((r) => setTimeout(r, 30));
      return adc(atS);
    },
  };
}

const generator = (properties: Record<string, unknown>): Circuit['parts'][number] => [
  'sg',
  'signal-generator',
  properties,
];
const straight: Circuit['wires'] = [
  [
    ['sg', 'SIG'],
    [ID, '34'],
  ],
  [
    ['sg', 'GND'],
    [ID, 'GND.1'],
  ],
];

/** The farthest that `adc` is from a signal over 0.2 s, read each 137 us. */
function farthest(adc: (atS: number) => number, signal: (atS: number) => number): number {
  let off = 0;
  for (let t = 0; t < 0.2; t += 137e-6) off = Math.max(off, Math.abs(adc(t) - signal(t)));
  return off;
}

describe('a generator on an analog pin', { timeout: 60_000 }, () => {
  // 900 Hz: the solver runs 5 ms of it, which is four periods and a half.
  it.each([50, 900])('a sine of %i Hz is that sine at each moment', async (frequency) => {
    const { adc } = await onAnEsp32({
      parts: [generator({ waveform: 'sine', frequency, amplitude: 1, offset: 1.5 })],
      wires: straight,
    });
    // It can begin at any place of its period: a sine turned upside down is this one half a period later.
    const from = adc(1 / frequency / 4) > 1.5 ? 1 : -1;
    const off = farthest(adc, (t) => 1.5 + from * Math.sin(2 * Math.PI * frequency * t));
    // Between two of the solver's points, 20 to a period, a line is up to 1.2 % under the sine.
    expect(off).toBeLessThan(0.015);
  });

  it('a square wave is at one of its two levels, half of the time at each', async () => {
    const { adc } = await onAnEsp32({
      parts: [generator({ waveform: 'square', frequency: 50, amplitude: 1, offset: 1.5 })],
      wires: straight,
    });
    const read = Array.from({ length: 2000 }, (_, i) => adc(i * 103.7e-6));
    const near = (v: number) => read.filter((x) => Math.abs(x - v) < 0.01).length / read.length;
    expect(near(2.5)).toBeCloseTo(0.5, 1);
    expect(near(2.5) + near(0.5)).toBeGreaterThan(0.99);
  });

  it('behind a filter it is the settled signal, without the start-up of the circuit', async () => {
    const [frequency, tau] = [50, 0.01];
    const { adc } = await onAnEsp32({
      parts: [
        generator({ waveform: 'sine', frequency, amplitude: 1.5, offset: 1.6 }),
        ['r', 'resistor', { value: '10k' }],
        ['c', 'capacitor', { value: '1u' }],
      ],
      wires: [
        [
          ['sg', 'SIG'],
          ['r', '1'],
        ],
        [
          ['r', '2'],
          [ID, '34'],
        ],
        [
          ['c', '1'],
          [ID, '34'],
        ],
        [
          ['c', '2'],
          [ID, 'GND.1'],
        ],
        [
          ['sg', 'GND'],
          [ID, 'GND.1'],
        ],
      ],
    });
    const w = 2 * Math.PI * frequency;
    const gain = 1.5 / Math.hypot(1, w * tau);
    expect(farthest(adc, (t) => 1.6 + gain * Math.sin(w * t - Math.atan(w * tau)))).toBeLessThan(
      0.015,
    );
  });
});

it('a capacitor that a pin charges and discharges is on its curve, time after time', async () => {
  // 10 kOhm and 10 uF, from GPIO25.
  const tau = 0.1;
  const { drive, at } = await onAnEsp32(
    {
      parts: [
        ['r', 'resistor', { value: '10k' }],
        ['c', 'capacitor', { value: '10u' }],
      ],
      wires: [
        [
          [ID, '25'],
          ['r', '1'],
        ],
        [
          ['r', '2'],
          ['c', '1'],
        ],
        [
          ['c', '1'],
          [ID, '34'],
        ],
        [
          ['c', '2'],
          [ID, 'GND.1'],
        ],
      ],
    },
    { '25': { type: 'digital', v: 0 } },
  );
  let from = 0;
  for (const [turn, to] of [3.3, 0, 3.3, 0].entries()) {
    const edge = 1 + 2 * turn;
    await drive('25', to, edge);
    for (const dt of [0.03, 0.1, 0.25, 1.5]) {
      const want = to + (from - to) * Math.exp(-dt / tau);
      expect(Math.abs((await at(edge + dt)) - want), `${dt} s after edge ${turn}`).toBeLessThan(
        0.03,
      );
    }
    from = to;
  }
}, 60_000);
