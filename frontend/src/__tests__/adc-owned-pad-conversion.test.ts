/**
 * A conversion on a pad that is its part's to set reads the part, not the
 * solved net.
 *
 * Two kinds of pad are. A part that models its own analog output owns its
 * pad (simulation/partPinOwnership): nothing in the netlist describes what
 * it puts there, so the pad's net solves at whatever the components around
 * it say. A part that only writes the channel (a joystick, for each axis)
 * does not claim the pad, and where it is alone on the net nothing drives
 * that net (sourcedNets): it solves at the 0 V of its pull-down. Both write
 * with setAdcVoltage. The scalar injection and the one-shot feed of
 * connectAnalogInputsToMcu leave either pad to its part. The conversion
 * hooks did not: on AVR and on the RP2040 every conversion asks the
 * electrical store for a capture first, and from the first one on it
 * converted the solved volts of the pad's net. The waveform push to the
 * ESP32 family left the owned pad alone and went over the other.
 *
 * A step is captured when a pad edge moves a capacitor or an inductor. A
 * deck solved as a transient stores the window it ran, which repeats: one
 * with a source that moves by itself, and one with a capacitor or an
 * inductor as soon as a pin drives. The part read right on a canvas with
 * none of these, and beside a pin the sketch drives into an RC the sketch
 * read the pad's net as solved, not the part.
 *
 * At the hooks, the parts write their pads while the store holds each kind
 * of capture in turn: a step under way, a step past its end (the operating
 * point), a periodic capture. An owned pad, and one on a net nothing
 * drives, has to convert what its part wrote in all three: single-ended and
 * on either input of a differential pair on AVR, and on the RP2040. The
 * controls keep the rule to those: with the same writes, a pad nobody owns
 * on a net of the circuit converts the circuit, and so does a pad whose
 * owner let go. A conversion the hooks put off until the solve of an edge is
 * published (edgeSolveHold) follows the same rule when it runs. These run
 * the real stores and ADC bridge on the engines' own ADC peripherals
 * (avr8js, rp2040js), converted through their registers. No mux table of
 * this build selects a differential pair (AVRSimulator: they read 0 V), so
 * that conversion is asked for with the input avr8js passes for one. The
 * ESP32 engines convert by themselves: what counts there is what the bridge
 * sends each pad.
 *
 * Then the same on the circuit service and ngspice, to show such a capture
 * is what the app publishes: pin 8 of an Uno charges a capacitor while a
 * part owns A0, and a joystick stands on A0 beside a capacitor across the
 * supply.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { ADCMuxInputType } from 'avr8js/dist/esm/peripherals/adc';
import { useSimulatorStore, getBoardSimulator } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';
import { connectAnalogInputsToMcu } from '../simulation/spice/connectAnalogInputsToMcu';
import { setAdcVoltage } from '../simulation/parts/partUtils';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
// Registers the joystick.
import '../simulation/parts/ComplexParts';
import {
  claimPartPin,
  releasePartPins,
  clearPartPinOwnership,
  isPartOwnedPin,
  withPartPinOwnership,
} from '../simulation/partPinOwnership';
import {
  CircuitSimulationService,
  type MixedModeSchedulerPort,
  type SimulatorStorePort,
} from '../simulation/spice/CircuitSimulationService';
import {
  getMixedModeScheduler,
  __resetMixedModeScheduler,
  __setSchedulerSolverFactoryForTests,
} from '../simulation/spice/MixedModeScheduler';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import { beginEdgeSolve, __resetEdgeSolves } from '../simulation/spice/edgeSolveHold';
import { createElectricalStorePort } from '../simulation/spice/start';
import type { AVRSimulator } from '../simulation/AVRSimulator';
import type { RP2040Simulator } from '../simulation/RP2040Simulator';
import type { PinSourceState, TimeWaveforms } from '../simulation/spice/types';

/**
 * The inputs of a conversion, in volts: what the part on each one writes,
 * and what the circuit holds on its net, where the part has no say. `step`
 * is a one-shot capture over STEP_S, `settled` the operating point it ends
 * at, `wave` one period of a repeating capture over WAVE_S.
 */
const INPUTS = [
  // The input of a single-ended conversion, and the positive one of a pair.
  { part: 3.2, step: [2.6, 2.2, 2.0], settled: 1.8, wave: [2.7, 3.1, 2.7] },
  // The negative input of a pair.
  { part: 1.1, step: [0.8, 0.6, 0.5], settled: 0.3, wave: [0.4, 0.6, 0.4] },
];
/** What the circuit holds on a net nothing drives: the 0 V of its pull-down. */
const PULLED_DOWN = { step: [0, 0, 0], settled: 0, wave: [0, 0, 0] };
const STEP_S = [0, 1, 2];
const WAVE_S = [0, 0.5, 1];
/** The board's own clock at the edge a step began at, in ms. */
const EDGE_MS = 1000;
/** The wall clock when a repeating capture lands, in ms. */
const LANDED_MS = 60_000;

const CAPTURES = ['a step under way', 'a step past its end', 'a periodic capture'] as const;
type Capture = (typeof CAPTURES)[number];

/** The circuit's volts on input `i` when the conversion runs (`solveLands` sets the clocks). */
function circuitVolts(capture: Capture, i: number): number {
  const { step, settled, wave } = INPUTS[i];
  if (capture === 'a step under way') return (step[0] + step[1]) / 2; // half a second in
  if (capture === 'a step past its end') return settled; // the operating point, not the last sample
  return (wave[0] + wave[1]) / 2; // a quarter of a period in
}

/** A board with its ADC built and its own clock in the spec's hands. */
interface Board {
  id: string;
  /** A part's write on the pad it knows as `pin`: did it reach the ADC? */
  write(pin: number, volts: number): boolean;
  /** Put the board's own clock at `ms`. */
  setGuestMs(ms: number): void;
  /** Is the guest held where it is (holdGuest)? */
  held(): boolean;
  /**
   * Run one conversion; its result in volts. `asked` runs once the ADC has
   * been asked for it, before the guest runs on to its end.
   */
  convert(asked?: () => void): number;
}

/** One kind of conversion: the pads it reads and what it makes of them. */
interface Path {
  name: string;
  /** In INPUTS order: the pad's name on the board, the pin number a part knows it by, its name in a case. */
  pads: Array<{ name: string; pin: number; label: string }>;
  /** What a conversion of these input volts gives. */
  reads(volts: number[]): number;
  boot(): Board;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const f of cleanups.splice(0).reverse()) f();
  useElectricalStore.getState().reset();
  clearPartPinOwnership();
  // A case that failed with the solve of an edge under way: the next one's
  // conversions must not wait for it.
  __resetEdgeSolves();
  vi.restoreAllMocks();
});

// AVR: an Uno or a Mega, its ADC the one avr8js builds.

/** The empty program: loadHex is what builds the ADC peripheral. */
const EMPTY_HEX = ':00000001FF\n';
const ADMUX = 0x7c;
const ADCSRA = 0x7a;
const ADCL = 0x78;
const ADCH = 0x79;
const ADEN = 0x80;
const ADSC = 0x40;
/** REFS = 01: AVCC, the 5 V that analogRead converts against by default. */
const REF_AVCC = 0x40;

function bootAvr(kind: 'arduino-uno' | 'arduino-mega') {
  const id = `${kind}-owned-pad`;
  useSimulatorStore.getState().addBoard(kind, 0, 0, id);
  cleanups.push(() => useSimulatorStore.getState().removeBoard(id));
  const sim = getBoardSimulator(id) as unknown as AVRSimulator;
  sim.loadHex(EMPTY_HEX);
  let guestMs = 0;
  (sim as unknown as { getGuestMicros: () => number }).getGuestMicros = () => guestMs * 1000;
  const cpu = (sim as unknown as { cpu: { data: Uint8Array; writeData(addr: number, value: number): void } }).cpu;
  return {
    id,
    sim,
    cpu,
    write: (pin: number, volts: number) => setAdcVoltage(sim, pin, volts),
    setGuestMs: (ms: number) => {
      guestMs = ms;
    },
    held: () => sim.guestHeld,
  };
}

const AVR_SINGLE_ENDED: Path = {
  name: 'AVR, single-ended: analogRead(A0) on an Uno',
  pads: [{ name: 'A0', pin: 14, label: 'A0' }],
  reads: ([volts]) => volts,
  boot() {
    const { sim, cpu, ...board } = bootAvr('arduino-uno');
    return {
      ...board,
      convert(asked) {
        cpu.writeData(ADMUX, REF_AVCC | 0); // MUX 0000: ADC0, the Uno's A0
        cpu.writeData(ADCSRA, ADEN | ADSC | 0x07);
        asked?.();
        for (let i = 0; i < 4000 && cpu.data[ADCSRA] & ADSC; i++) sim.step();
        expect(cpu.data[ADCSRA] & ADSC, 'the conversion finished').toBe(0);
        return ((cpu.data[ADCL] | (cpu.data[ADCH] << 8)) * 5) / 1024;
      },
    };
  },
};

const AVR_DIFFERENTIAL: Path = {
  // The ATmega2560's MUX 010000 (datasheet Table 26-4).
  name: 'AVR, differential: ADC0 minus ADC1 at a gain of 1 on a Mega',
  pads: [
    { name: 'A0', pin: 54, label: 'A0, the positive input' },
    { name: 'A1', pin: 55, label: 'A1, the negative input' },
  ],
  reads: ([positive, negative]) => positive - negative,
  boot() {
    const { sim, cpu, ...board } = bootAvr('arduino-mega');
    const adc = sim.getADC()!;
    return {
      ...board,
      convert(asked) {
        cpu.writeData(ADMUX, REF_AVCC);
        // What avr8js passes its ADC for a mux entry that is a pair.
        const done = vi.spyOn(adc, 'completeADCRead');
        adc.onADCRead({ type: ADCMuxInputType.Differential, positiveChannel: 0, negativeChannel: 1, gain: 1 });
        asked?.();
        for (let i = 0; i < 4000 && done.mock.calls.length === 0; i++) sim.step();
        expect(done.mock.calls.length, 'the conversion finished').toBe(1);
        const counts = done.mock.calls[0][0];
        done.mockRestore();
        return (counts * 5) / 1024;
      },
    };
  },
};

// RP2040: a Pico, its ADC the one rp2040js builds.

const CS = 0x00;
const RESULT = 0x04;
const CS_EN = 1 << 0;
const CS_START_ONE = 1 << 2;
const CS_READY = 1 << 8;
const CS_AINSEL_SHIFT = 12;

const RP2040: Path = {
  name: 'RP2040: adc_read() of GP26 on a Pico',
  pads: [{ name: 'GP26', pin: 26, label: 'GP26' }],
  reads: ([volts]) => volts,
  boot() {
    const id = 'pico-owned-pad';
    useSimulatorStore.getState().addBoard('raspberry-pi-pico', 0, 0, id);
    cleanups.push(() => useSimulatorStore.getState().removeBoard(id));
    const sim = getBoardSimulator(id) as unknown as RP2040Simulator;
    // loadBinary is what builds the chip and its ADC; no program runs here.
    sim.loadBinary('');
    let guestMs = 0;
    (sim as unknown as { getGuestMicros: () => number }).getGuestMicros = () => guestMs * 1000;
    const mcu = sim.getMCU()!;
    const clock = mcu.clock as unknown as { tick(nanos: number): void };
    return {
      id,
      write: (pin, volts) => setAdcVoltage(sim, pin, volts),
      setGuestMs: (ms) => {
        guestMs = ms;
      },
      held: () => sim.guestHeld,
      convert(asked) {
        mcu.adc.writeUint32(CS, CS_EN | CS_START_ONE | (0 << CS_AINSEL_SHIFT)); // AINSEL 0: GP26
        asked?.();
        clock.tick(mcu.adc.sampleTime * 1000);
        expect(mcu.adc.readUint32(CS) & CS_READY, 'the conversion finished').toBe(CS_READY);
        return (mcu.adc.readUint32(RESULT) * 3.3) / 4095;
      },
    };
  },
};

// The cases at the hooks.

/** The component that owns input `i`'s pad. */
const owner = (i: number) => `sensor-${i}`;

/** The board of a case, with the ADC bridge connected to it. */
function start(path: Path): Board {
  const board = path.boot();
  cleanups.push(connectAnalogInputsToMcu());
  return board;
}

/** Every part writes its pad: the same writes in every case, owned pad or not. */
function partsWrite(path: Path, board: Board): void {
  path.pads.forEach((pad, i) => {
    expect(board.write(pad.pin, INPUTS[i].part), `the write on ${pad.name} reached the ADC`).toBe(true);
  });
}

/**
 * A solve lands in the store, with `capture` when there is one, and the
 * clocks move to where the conversion is read. Nothing drives the nets of the
 * inputs in `undriven`: the part alone is on each.
 */
function solveLands(
  path: Pick<Path, 'pads'>,
  board: Pick<Board, 'id' | 'setGuestMs'>,
  capture: Capture | null,
  undriven: readonly number[] = [],
): void {
  const nets = path.pads.map((_, i) => `n_in${i}`);
  const circuit = (i: number) => (undriven.includes(i) ? PULLED_DOWN : INPUTS[i]);
  const nodes = (samples: (i: number) => number[]) => new Map(nets.map((net, i) => [net, samples(i)]));
  const periodic = capture === 'a periodic capture';
  // A repeating capture is replayed on the wall clock, from when the first
  // one landed: the spec holds that clock for it.
  const wall = periodic ? vi.spyOn(performance, 'now').mockReturnValue(LANDED_MS) : null;
  const step: TimeWaveforms = {
    time: STEP_S,
    nodes: nodes((i) => circuit(i).step),
    branches: new Map(),
    // It began at an edge of this board: it is read on the board's own clock.
    oneShot: { wallMs: performance.now(), guestMs: { [board.id]: EDGE_MS } },
  };
  const wave: TimeWaveforms = {
    time: WAVE_S,
    nodes: nodes((i) => circuit(i).wave),
    branches: new Map(),
    period: 1,
  };

  useElectricalStore.getState().setSolveResult({
    ...useElectricalStore.getState(),
    pinNetMap: new Map(path.pads.map((pad, i) => [`${board.id}:${pad.name}`, nets[i]])),
    // The rails always, and each net with a component on it: there the wires
    // its part needs are drawn, and it solves at what the components say.
    sourcedNets: new Set(['0', 'vcc_rail', ...nets.filter((_, i) => !undriven.includes(i))]),
    // The scalars: the operating point, which is where a step ends, or the
    // last sample of a repeating capture.
    nodeVoltages: Object.fromEntries(nets.map((net, i) => [net, periodic ? circuit(i).wave[2] : circuit(i).settled])),
    analysisMode: periodic ? 'tran' : 'op',
    timeWaveforms: periodic ? wave : undefined,
    stepWaveforms: capture !== null && !periodic ? step : undefined,
  });

  if (capture === 'a step under way') board.setGuestMs(EDGE_MS + 500);
  if (capture === 'a step past its end') board.setGuestMs(EDGE_MS + 5000);
  wall?.mockReturnValue(LANDED_MS + 250);
}

/** The same between two writes of the parts: one that plays its output keeps writing it. */
function land(path: Path, board: Board, capture: Capture | null): void {
  partsWrite(path, board);
  solveLands(path, board, capture);
  partsWrite(path, board);
}

/** Two steps of the coarser ADC (10 bits over 5 V); the cases are 0.3 V apart or more. */
const TOLERANCE_V = 0.01;
function expectConverted(read: number, want: number): void {
  expect(Math.abs(read - want), `converted ${read.toFixed(3)} V, expected ${want.toFixed(3)} V`).toBeLessThan(
    TOLERANCE_V,
  );
}

for (const path of [AVR_SINGLE_ENDED, AVR_DIFFERENTIAL, RP2040]) {
  describe(path.name, () => {
    it('with no capture in the store, owned pads convert what their parts wrote', () => {
      const board = start(path);
      path.pads.forEach((pad, i) => claimPartPin(board.id, pad.pin, owner(i)));
      land(path, board, null);
      expectConverted(board.convert(), path.reads(path.pads.map((_, i) => INPUTS[i].part)));
    });

    for (const capture of CAPTURES) {
      describe(`while the store holds ${capture}`, () => {
        for (const [owned, pad] of path.pads.entries()) {
          it(`${pad.label}, owned by a part, converts what the part wrote`, () => {
            const board = start(path);
            claimPartPin(board.id, pad.pin, owner(owned));
            land(path, board, capture);
            const volts = path.pads.map((_, i) => (i === owned ? INPUTS[i].part : circuitVolts(capture, i)));
            expectConverted(board.convert(), path.reads(volts));
          });
        }

        for (const [alone, pad] of path.pads.entries()) {
          it(`${pad.label}, owned by nobody on a net nothing drives, converts what its part wrote`, () => {
            const board = start(path);
            const reads = (circuit: (i: number) => number) =>
              path.reads(path.pads.map((_, i) => (i === alone ? INPUTS[i].part : circuit(i))));
            // One write and no more: a joystick nobody moves.
            partsWrite(path, board);
            solveLands(path, board, capture, [alone]);
            expectConverted(board.convert(), reads((i) => circuitVolts(capture, i)));
            // The conversion left the channel to the part as well: its volts
            // are still there when the store holds no capture any more.
            solveLands(path, board, null, [alone]);
            expectConverted(board.convert(), reads((i) => INPUTS[i].settled));
          });
        }

        it('pads nobody owns convert the circuit', () => {
          const board = start(path);
          // The same pins of another board are a part's: that is no claim here.
          path.pads.forEach((pad, i) => claimPartPin('another-board', pad.pin, owner(i)));
          land(path, board, capture);
          expectConverted(board.convert(), path.reads(path.pads.map((_, i) => circuitVolts(capture, i))));
        });

        it('pads whose owners let go convert the circuit again', () => {
          const board = start(path);
          path.pads.forEach((pad, i) => claimPartPin(board.id, pad.pin, owner(i)));
          land(path, board, capture);
          // One conversion while they are owned: the owner is asked at every
          // conversion, not remembered from the first.
          board.convert();
          path.pads.forEach((_, i) => releasePartPins(owner(i)));
          expectConverted(board.convert(), path.reads(path.pads.map((_, i) => circuitVolts(capture, i))));
        });
      });
    }

    describe('asked for while the solve of an edge of the board is under way', () => {
      /** The conversion holds the guest and runs when the solve is published: its result. */
      const convertAcrossTheSolve = (board: Board): number => {
        const published = beginEdgeSolve(board.id);
        return board.convert(() => {
          expect(board.held(), 'the guest is held at the conversion').toBe(true);
          published();
          expect(board.held(), 'and runs on once the solve is published').toBe(false);
        });
      };

      it('owned pads convert what their parts wrote', () => {
        const board = start(path);
        path.pads.forEach((pad, i) => claimPartPin(board.id, pad.pin, owner(i)));
        land(path, board, 'a step under way');
        expectConverted(convertAcrossTheSolve(board), path.reads(path.pads.map((_, i) => INPUTS[i].part)));
      });

      it('pads nobody owns convert the circuit', () => {
        const board = start(path);
        land(path, board, 'a step under way');
        const circuit = path.pads.map((_, i) => circuitVolts('a step under way', i));
        expectConverted(convertAcrossTheSolve(board), path.reads(circuit));
      });
    });
  });
}

// The ESP32 family: its engines convert by themselves, from what the bridge sends each pad.

describe('ESP32: what the bridge sends the pads during a capture', () => {
  // In INPUTS order: the pad of the part, and one the circuit keeps.
  const PADS = {
    pads: [
      { name: '34', pin: 34, label: 'GPIO34' },
      { name: '32', pin: 32, label: 'GPIO32' },
    ],
  };

  /** An ESP32 with the bridge connected, its engine a record of what each pad was sent. */
  function startEsp32() {
    const id = 'esp32-owned-pad';
    useSimulatorStore.getState().addBoard('esp32', 0, 0, id);
    cleanups.push(() => useSimulatorStore.getState().removeBoard(id));
    let guestMs = 0;
    const volts = new Map<number, number>();
    const waveforms = new Map<number, number[]>();
    const sim = Object.assign(getBoardSimulator(id) as object, {
      getGuestMicros: () => guestMs * 1000,
      setAdcVoltage: (pin: number, v: number) => {
        volts.set(pin, v);
        return true;
      },
      // No samples clear the waveform: the pad is at its volts again.
      setAdcWaveform: (pin: number, samples: Uint16Array) => {
        if (samples.length > 0) waveforms.set(pin, Array.from(samples));
        else waveforms.delete(pin);
        return true;
      },
    });
    cleanups.push(connectAnalogInputsToMcu());
    return {
      id,
      setGuestMs: (ms: number) => {
        guestMs = ms;
      },
      partWrites: () => setAdcVoltage(sim as never, 34, INPUTS[0].part),
      volts,
      waveforms,
    };
  }

  for (const owned of [true, false]) {
    const whose = owned ? 'a pad a part owns' : 'a pad on a net nothing drives';
    const undriven = owned ? [] : [0];

    it(`a step: ${whose} keeps the volts of its part, the circuit's is fed the curve`, () => {
      const board = startEsp32();
      if (owned) claimPartPin(board.id, 34, owner(0));
      board.partWrites();
      solveLands(PADS, board, 'a step under way', undriven);
      expect(board.volts.get(34)).toBe(INPUTS[0].part);
      expect(board.volts.get(32), 'the curve as the step lands').toBe(INPUTS[1].step[0]);
      expect([...board.waveforms.keys()]).toEqual([]);
    });

    it(`a periodic capture: ${whose} keeps the volts of its part, the circuit's is sent the waveform`, () => {
      const board = startEsp32();
      if (owned) claimPartPin(board.id, 34, owner(0));
      board.partWrites();
      solveLands(PADS, board, 'a periodic capture', undriven);
      expect(board.volts.get(34)).toBe(INPUTS[0].part);
      expect([...board.waveforms.keys()]).toEqual([32]);
    });
  }

  it('a waveform is cleared when nothing drives the net any more', () => {
    const board = startEsp32();
    solveLands(PADS, board, 'a periodic capture');
    expect([...board.waveforms.keys()].sort()).toEqual([32, 34]);
    solveLands(PADS, board, 'a periodic capture', [0]);
    expect([...board.waveforms.keys()]).toEqual([32]);
  });
});

// The same on the circuit service.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until the service has nothing under way: no solve running or asked for, no window open. */
async function idle(service: CircuitSimulationService): Promise<void> {
  let quiet = 0;
  for (let i = 0; quiet < 3 && i < 1500; i++) {
    await sleep(20);
    const d = service.debugState() as { busy: boolean; tickQueued: boolean; windowOpen: boolean };
    quiet = d.busy || d.tickQueued || d.windowOpen ? 0 : quiet + 1;
  }
  expect(quiet, 'the service went idle').toBe(3);
}

type Canvas = ReturnType<SimulatorStorePort['getState']>;
const wire = (wid: string, a: [string, string], b: [string, string]): Canvas['wires'][number] => ({
  id: wid,
  start: { componentId: a[0], pinName: a[1] },
  end: { componentId: b[0], pinName: b[1] },
});

/** The real circuit service and ngspice on a canvas of the Uno `id` and these parts and wires. */
function serve(
  id: string,
  components: Canvas['components'],
  wires: Canvas['wires'],
  pins: () => Record<string, PinSourceState>,
): CircuitSimulationService {
  __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
  const service = new CircuitSimulationService(
    {
      getState: () => ({ components, wires, boards: [{ id, boardKind: 'arduino-uno', running: true }] }),
      subscribe: () => () => {},
    },
    createElectricalStorePort(),
    getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
    { collectBoardPinStates: pins },
  );
  cleanups.push(() => {
    service.stop();
    __resetMixedModeScheduler();
  });
  return service;
}

/**
 * An Uno whose pin 8 charges 100 uF through 10 kOhm (tau 1 s). A0 is where a
 * part with no circuit model puts its output, across the 10 kOhm to GND that
 * output needs: all the netlist knows of that net is the resistor, so it
 * solves at 0 V.
 */
async function unoBesideAnRc() {
  const board = start(AVR_SINGLE_ENDED);
  const { id } = board;
  const components = [
    { id: 'r1', metadataId: 'resistor', properties: { value: '10000' } },
    { id: 'c1', metadataId: 'capacitor', properties: { value: '100u' } },
    { id: 'r2', metadataId: 'resistor', properties: { value: '10000' } },
  ];
  const wires = [
    wire('w1', [id, '8'], ['r1', '1']),
    wire('w2', ['r1', '2'], ['c1', '1']),
    wire('w3', ['c1', '2'], [id, 'GND.1']),
    wire('w4', [id, 'A0'], ['r2', '1']),
    wire('w5', ['r2', '2'], [id, 'GND.2']),
  ];
  let pins: Record<string, PinSourceState> = {};
  const service = serve(id, components, wires, () => pins);
  await service.tick(); // pin 8 not driven yet: the capacitor at 0 V

  /** digitalWrite(8, HIGH) at `atS` seconds of the board's clock: the capacitor starts charging. */
  const driveHigh = async (atS: number) => {
    pins = { '8': { type: 'digital', v: 5 } };
    board.setGuestMs(atS * 1000);
    await service.handleMcuEdge(id, '8', true, 5, atS * 1000);
    await idle(service);
    // What the hooks read from now on: a step that holds A0's net, which the
    // resistor backs.
    const published = useElectricalStore.getState();
    const net = published.pinNetMap.get(`${id}:A0`)!;
    expect(published.stepWaveforms?.oneShot, 'the edge started a step').toBeDefined();
    expect(published.stepWaveforms!.nodes.has(net), "the step holds A0's net").toBe(true);
    expect(published.sourcedNets.has(net), "A0's net is backed by a component").toBe(true);
    return published.stepWaveforms!.time.at(-1)!;
  };
  /** The part writes A0, then analogRead(A0) at `atS` seconds of the board's clock. */
  const partWritesThenRead = (volts: number, atS: number): number => {
    expect(board.write(14, volts), 'the write on A0 reached the ADC').toBe(true);
    board.setGuestMs(atS * 1000);
    return board.convert();
  };
  return { board, driveHigh, partWritesThenRead };
}

describe('on the circuit service: a part owns A0 while pin 8 charges a capacitor', () => {
  it('analogRead(A0) follows the part before the edge, while the capacitor charges and after', { timeout: 120_000 }, async () => {
    const { board, driveHigh, partWritesThenRead } = await unoBesideAnRc();
    claimPartPin(board.id, 14, owner(0));
    expectConverted(partWritesThenRead(2.0, 0.05), 2.0);
    const endS = await driveHigh(0.1);
    expect(endS).toBeGreaterThan(1);
    expectConverted(partWritesThenRead(2.2, 0.1 + 0.5), 2.2);
    expectConverted(partWritesThenRead(2.4, 0.1 + endS + 3600), 2.4);
  });

  it('with no owner the same reads are the circuit: 0 V across the resistor', { timeout: 120_000 }, async () => {
    const { driveHigh, partWritesThenRead } = await unoBesideAnRc();
    const endS = await driveHigh(0.1);
    expectConverted(partWritesThenRead(2.2, 0.1 + 0.5), 0);
    expectConverted(partWritesThenRead(2.4, 0.1 + endS + 3600), 0);
  });
});

describe('on the circuit service: a joystick on A0, 100 uF across the supply and an LED on pin 8', () => {
  it('analogRead(A0) is the joystick at rest once pin 8 is an output', { timeout: 120_000 }, async () => {
    const board = start(AVR_SINGLE_ENDED);
    const { id } = board;
    // The part of this repository, attached as the canvas attaches it. It
    // writes half the supply on its axis, once, and does not claim the pad.
    const element = { addEventListener: () => {}, removeEventListener: () => {} } as unknown as HTMLElement;
    const detach = PartSimulationRegistry.get('analog-joystick')!.attachEvents!(
      element,
      withPartPinOwnership(getBoardSimulator(id) as unknown as AVRSimulator, id, 'joy', 'analog-joystick'),
      (pin) => (pin === 'VERT' ? 14 : null),
      'joy',
    );
    cleanups.push(detach);
    expect(isPartOwnedPin(id, 14), 'the joystick does not own the pad').toBe(false);

    const service = serve(
      id,
      [
        { id: 'joy', metadataId: 'analog-joystick', properties: {} },
        { id: 'c1', metadataId: 'capacitor', properties: { value: '100u' } },
        { id: 'r1', metadataId: 'resistor', properties: { value: '220' } },
        { id: 'd1', metadataId: 'led', properties: { color: 'red' } },
      ],
      [
        wire('w1', ['joy', 'VCC'], [id, '5V']),
        wire('w2', ['joy', 'GND'], [id, 'GND.2']),
        wire('w3', ['joy', 'VERT'], [id, 'A0']),
        wire('w4', ['c1', '1'], [id, '5V']),
        wire('w5', ['c1', '2'], [id, 'GND.1']),
        wire('w6', [id, '8'], ['r1', '1']),
        wire('w7', ['r1', '2'], ['d1', 'A']),
        wire('w8', ['d1', 'C'], [id, 'GND.1']),
      ],
      () => ({ '8': { type: 'digital', v: 0 } }), // pinMode(8, OUTPUT)
    );
    await service.tick();

    // No edge has moved the circuit and no source moves by itself: what the
    // store holds is the window the deck was rebuilt with, which repeats.
    const published = useElectricalStore.getState();
    const net = published.pinNetMap.get(`${id}:A0`)!;
    expect(published.stepWaveforms, 'no step is under way').toBeUndefined();
    expect(published.timeWaveforms?.nodes.has(net), "the capture holds A0's net").toBe(true);
    expect(published.timeWaveforms?.oneShot, 'and repeats').toBeUndefined();
    expect(published.sourcedNets.has(net), "nothing drives A0's net").toBe(false);
    expectConverted(board.convert(), 2.5);
  });
});
