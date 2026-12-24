/**
 * What a pad's own pull does to the level the circuit has on it.
 *
 * A guest that turns a pull on reads its level at once on a bare pad, so the
 * level is put on the pad with the pinMode and the solve answers after it. On
 * the ESP32 boards that level stood where the circuit is the stronger one. A
 * mode strap wired to GND read HIGH in the setup() that asked for the pull-up,
 * until the solve; and once the solves had the pad LOW already (a sketch that
 * sets the pin up seconds into its run), the next one had nothing new to say
 * and a closed switch read open for good. So the pads the circuit holds firmly
 * are at its level as the pull comes on, and an open contact puts none on them:
 * the 0 V such a net solves at are not a button pressed.
 *
 * On the circuit service and ngspice, with the store's own handler of the
 * pull the engine reports.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { BoardKind } from '../types/board';
import type { AVRSimulator } from '../simulation/AVRSimulator';
import type { RP2040Simulator } from '../simulation/RP2040Simulator';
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
import { boardPinLevel } from '../simulation/customChips/busNets';
import { collectPinStates } from '../simulation/spice/collectPinStates';
import { connectDigitalInputsToMcu } from '../simulation/spice/connectDigitalInputsToMcu';
import { createElectricalStorePort } from '../simulation/spice/start';
import { useElectricalStore } from '../store/useElectricalStore';
import { getBoardPinManager, getBoardSimulator, getEsp32Bridge, useSimulatorStore } from '../store/useSimulatorStore';

type Canvas = ReturnType<SimulatorStorePort['getState']>;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const undo of cleanups.splice(0).reverse()) undo();
  useSimulatorStore.setState({ wires: [], components: [] });
  useElectricalStore.getState().reset();
});

/** The pin of '4', of GP4 and of PA4. */
const PAD = 4;
const PULL = { up: 1, down: 2 } as const;

/** A board with a pad on `rail`, by a wire or through a contact of `ohms`, that the circuit has been solved for. */
async function bench(kind: string, padName: string, rail: 'GND' | '3V3' | '5V', ohms?: number) {
  const id = useSimulatorStore.getState().addBoard(kind as BoardKind, 0, 0);
  const told: Array<boolean | 'let go'> = [];
  const sim = getBoardSimulator(id) as unknown as RP2040Simulator;
  if (kind === 'raspberry-pi-pico') sim.loadBinary('');
  const set = sim.setPinState.bind(sim);
  const release = sim.releasePinState.bind(sim);
  Object.assign(sim, {
    setPinState: (pin: number, high: boolean) => {
      if (pin === PAD) told.push(high);
      set(pin, high);
    },
    releasePinState: (pin: number) => {
      if (pin === PAD) told.push('let go');
      release(pin);
    },
  });
  const pad = { componentId: id, pinName: padName };
  const supply = { componentId: id, pinName: rail };
  const canvas = {
    components: ohms === undefined ? [] : [{ id: 'sw', metadataId: 'resistor', properties: { value: String(ohms) } }],
    wires: (ohms === undefined
      ? [{ id: 'w', start: pad, end: supply }]
      : [
          { id: 'a', start: pad, end: { componentId: 'sw', pinName: '1' } },
          { id: 'b', start: supply, end: { componentId: 'sw', pinName: '2' } },
        ]) as Canvas['wires'],
    boards: [{ id, boardKind: kind, running: true }],
  };
  __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
  const service = new CircuitSimulationService(
    { getState: () => canvas as never, subscribe: () => () => {} },
    createElectricalStorePort(),
    getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
    { collectBoardPinStates: (b, k, wires) => collectPinStates(b, k as never, wires as never) },
  );
  cleanups.push(
    () => useSimulatorStore.getState().removeBoard(id),
    () => {
      service.stop();
      __resetMixedModeScheduler();
    },
    connectDigitalInputsToMcu(),
  );
  const draw = () => useSimulatorStore.setState({ components: canvas.components, wires: canvas.wires } as never);
  draw();
  await service.tick();
  return {
    /** The last level the pad was told, and all it was told. */
    reads: () => told.filter((what) => what !== 'let go').at(-1),
    told,
    sim,
    pins: getBoardPinManager(id)!,
    solve: () => service.tick(),
    contact: (to: number) => {
      canvas.components = canvas.components.map((c) => ({ ...c, properties: { value: String(to) } }));
      draw();
    },
    pull: (way: keyof typeof PULL) => {
      const pull = PULL[way];
      const bridge = getEsp32Bridge(id);
      if (bridge) bridge.onPinPull!(PAD, pull);
      else getBoardPinManager(id)!.setPinPull(PAD, pull);
    },
  };
}

describe.each([
  ['esp32', '4', '3V3'],
  ['arduino-uno', '4', '5V'],
] as const)('a pad of an %s wired straight', (kind, name, supply) => {
  it('to GND is LOW from the pinMode that turns its pull-up on', { timeout: 60_000 }, async () => {
    const pad = await bench(kind, name, 'GND');
    expect(pad.reads()).toBe(false);
    pad.pull('up');
    expect(pad.told).not.toContain(true);
    await pad.solve();
    expect(pad.told).not.toContain(true);
  });

  it('to nothing yet has the level of its pull', { timeout: 60_000 }, async () => {
    const pad = await bench(kind, name, supply, 1e9);
    pad.told.length = 0;
    pad.pull('up');
    expect(pad.reads()).toBe(true);
    await pad.solve();
    expect(pad.reads()).toBe(true);
  });
});

describe.each([
  ['esp32', '3V3'],
  ['arduino-uno', '5V'],
] as const)('a pad of an %s behind a contact', (kind, supply) => {
  it.each([0.01, 100, 10_000])(
    'closed to GND through %d ohm is LOW from the pinMode that turns its pull-up on',
    { timeout: 60_000 },
    async (ohms) => {
      const pad = await bench(kind, '4', 'GND', ohms);
      expect(pad.reads()).toBe(false);
      pad.pull('up');
      await pad.solve();
      expect(pad.told).not.toContain(true);
    },
  );

  it('that is open has the level of its pull, and no solve from before the pull presses it', { timeout: 60_000 }, async () => {
    const pad = await bench(kind, '4', 'GND', 1e9);
    pad.pull('up');
    expect(pad.reads()).toBe(true);
    pad.told.length = 0;
    // the answer to something else the sketch did just before
    const { nodeVoltages } = useElectricalStore.getState();
    useElectricalStore.setState({ nodeVoltages: { ...nodeVoltages } });
    await pad.solve();
    expect(pad.told).not.toContain(false);
    pad.contact(0.01);
    await pad.solve();
    expect(pad.reads()).toBe(false);
    pad.contact(1e9);
    await pad.solve();
    expect(pad.reads()).toBe(true);
  });

  it('through a resistor its pull beats has the level of its pull', { timeout: 60_000 }, async () => {
    const pad = await bench(kind, '4', 'GND', 1e6);
    pad.pull('up');
    expect(pad.reads()).toBe(true);
    await pad.solve();
    expect(pad.reads()).toBe(true);
  });

  it('reads LOW when it opens with no pull on', { timeout: 60_000 }, async () => {
    const pad = await bench(kind, '4', supply, 0.01);
    expect(pad.reads()).toBe(true);
    pad.contact(1e9);
    await pad.solve();
    expect(pad.reads()).toBe(false);
  });

  it('is not held at what the sketch itself last drove on it', { timeout: 60_000 }, async () => {
    const pad = await bench(kind, '4', 'GND', 1e9);
    pad.pins.triggerPinChange(PAD, false, 'mcu');
    await pad.solve();
    pad.pins.setPinDirection(PAD, 0);
    pad.pull('up');
    expect(pad.reads()).toBe(true);
  });
});

// The port latch that turns the pull on is no level of the wire.
describe('whoever watches a pad of an arduino-uno', () => {
  const DDRD = 0x2a;
  const PORTD = 0x2b;
  const PIND = 0x29;

  it.each([
    ['closed to GND', 0.01, false],
    ['open', 1e9, true],
  ] as const)('sees the level the sketch reads as its pull-up comes on behind a contact %s', { timeout: 60_000 }, async (_what, ohms, level) => {
    const pad = await bench('arduino-uno', '4', 'GND', ohms);
    const avr = pad.sim as unknown as AVRSimulator;
    avr.loadHex(':00000001FF\n');
    await pad.solve();
    const { cpu } = avr as unknown as { cpu: { writeData(a: number, v: number): void; readData(a: number): number } };
    const seen: boolean[] = [];
    pad.pins.onPinChange(PAD, (_pin, high) => seen.push(high));
    const both = () => [((cpu.readData(PIND) >> PAD) & 1) === 1, pad.pins.getPinState(PAD)];
    cpu.writeData(DDRD, 0);
    cpu.writeData(PORTD, 1 << PAD);
    expect(both()).toEqual([level, level]);
    await pad.solve();
    expect(both()).toEqual([level, level]);
    expect(seen).not.toContain(!level);
  });

  it('hears no edge as its pull-up goes off where the circuit has it', { timeout: 60_000 }, async () => {
    const pad = await bench('arduino-uno', '4', '5V', 0.01);
    const avr = pad.sim as unknown as AVRSimulator;
    avr.loadHex(':00000001FF\n');
    const { cpu } = avr as unknown as { cpu: { writeData(a: number, v: number): void } };
    cpu.writeData(PORTD, 1 << PAD);
    await pad.solve();
    const seen: boolean[] = [];
    pad.pins.onPinChange(PAD, (_pin, high) => seen.push(high));
    cpu.writeData(PORTD, 0);
    expect(pad.pins.getPinPull(PAD)).toBe(0);
    expect(seen).toEqual([]);
  });
});

describe('a pad that only its own pull has', () => {
  it.each(['up', 'down'] as const)('has no level from outside, whatever the solve says of its pull-%s', { timeout: 60_000 }, async (way) => {
    const pad = await bench('raspberry-pi-pico', 'GP4', 'GND', 1e9);
    pad.pull(way);
    await pad.solve();
    expect(boardPinLevel(pad.pins, PAD)).toBeUndefined();
  });
});

describe('a pad of an stm32, whose engine reads its own pulls', () => {
  it('is not held at the 0 V of an open contact, and let go of when one opens', { timeout: 60_000 }, async () => {
    const pad = await bench('stm32-bluepill', 'PA4', 'GND', 1e9);
    expect(pad.told).toEqual([]);
    pad.contact(0.01);
    await pad.solve();
    expect(pad.told).toEqual([false]);
    pad.contact(1e9);
    await pad.solve();
    await pad.solve();
    expect(pad.told).toEqual([false, 'let go']);
  });
});

describe('a pad of an rp2040', () => {
  const SIO_GPIO_IN = 0xd0000004;
  const PADS_BANK0 = 0x4001c000;
  const INPUT_WITH_PULL_UP = 0x40 | 0x08;

  it.each([
    ['a wire', undefined],
    ['a closed contact', 0.01],
  ])('on GND through %s stays LOW as its pull-up comes on, seconds into the run', { timeout: 60_000 }, async (_what, ohms) => {
    const pad = await bench('raspberry-pi-pico', 'GP4', 'GND', ohms);
    const mcu = pad.sim.getMCU()!;
    const guestReads = () => (mcu.readUint32(SIO_GPIO_IN) >>> PAD) & 1;
    await pad.solve();
    mcu.writeUint32(PADS_BANK0 + 4 + 4 * PAD, INPUT_WITH_PULL_UP);
    expect(pad.pins.getPinPull(PAD)).toBe(1);
    expect(guestReads()).toBe(0);
    await pad.solve();
    expect(guestReads()).toBe(0);
  });
});

describe('a pad of an esp32', () => {
  it('wired straight to 3V3 is HIGH from the pinMode that turns its pull-down on', { timeout: 60_000 }, async () => {
    const pad = await bench('esp32', '4', '3V3');
    expect(pad.reads()).toBe(true);
    pad.pull('down');
    await pad.solve();
    expect(pad.told).not.toContain(false);
  });

  it.each([
    ['GND', 'up', false],
    ['3V3', 'down', true],
  ] as const)(
    'behind a contact closed to %s is back at it with the solve after its pull-%s came on',
    { timeout: 60_000 },
    async (rail, way, level) => {
      const pad = await bench('esp32', '4', rail, 100);
      expect(pad.reads()).toBe(level);
      pad.pull(way);
      await pad.solve();
      expect(pad.reads()).toBe(level);
    },
  );
});
