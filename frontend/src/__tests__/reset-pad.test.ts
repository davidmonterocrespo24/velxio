/**
 * The reset pad of an STM32 board, wired in the circuit.
 *
 * A low level on NRST is a system reset, and the pin has its own pull-up
 * (RM0008 7.1.1 and 7.1.2; DS5319 table 39: 0.8 V and 2 V, 40 kOhm). The pad
 * is no GPIO, so nothing read it: a reset button on the breadboard, a
 * supervisor or another board's pin on NRST did nothing.
 *
 * On the circuit service and ngspice, with the connector that tells the board.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { BoardKind } from '../types/board';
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
import { boardPinGroupFor } from '../simulation/spice/boardPinGroups';
import { connectDigitalInputsToMcu } from '../simulation/spice/connectDigitalInputsToMcu';
import { connectResetPinsToMcu } from '../simulation/spice/connectResetPinsToMcu';
import { createElectricalStorePort } from '../simulation/spice/start';
import { setChipPinDrive } from '../simulation/customChips/chipPinDrives';
import { useElectricalStore } from '../store/useElectricalStore';
import { getBoardSimulator, useSimulatorStore } from '../store/useSimulatorStore';

type Canvas = ReturnType<SimulatorStorePort['getState']>;
type Part = { id: string; metadataId: string; properties: Record<string, unknown> };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const undo of cleanups.splice(0).reverse()) undo();
  useElectricalStore.getState().reset();
});

/** Boards whose circuit is solved as the app does it; the first one's reset pin is listened to. */
function bench(kind: string, ...others: string[]) {
  const place = (k: string) => {
    const id = useSimulatorStore.getState().addBoard(k as BoardKind, 0, 0);
    cleanups.push(() => useSimulatorStore.getState().removeBoard(id));
    return id;
  };
  const id = place(kind);
  const ids = [id, ...others.map(place)];
  /** Everything the board's reset pin was told, in order. */
  const told: boolean[] = [];
  Object.assign(getBoardSimulator(id)!, { setResetPin: (level: boolean) => void told.push(level) });
  const canvas = {
    components: [] as Part[],
    wires: [] as Canvas['wires'],
    boards: ids.map((b, i) => ({ id: b, boardKind: [kind, ...others][i]!, running: true })),
  };
  /** What the other boards' sketches drive, by pad. */
  const outputs: Record<string, number> = {};
  __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
  const service = new CircuitSimulationService(
    { getState: () => canvas as never, subscribe: () => () => {} },
    createElectricalStorePort(),
    getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
    {
      collectBoardPinStates: (b) =>
        b === id ? {} : Object.fromEntries(Object.entries(outputs).map(([pin, v]) => [pin, { type: 'digital' as const, v }])),
    },
  );
  cleanups.push(() => {
    service.stop();
    __resetMixedModeScheduler();
  }, connectResetPinsToMcu());
  /** `NRST` is a pad of the board, `sw:1.l` a leg of a part, `#1:8` a pad of the second board. */
  const end = (at: string) => {
    const [owner, pinName] = at.includes(':') ? at.split(':') : [id, at];
    return { componentId: owner!.startsWith('#') ? ids[Number(owner!.slice(1))]! : owner!, pinName: pinName! };
  };
  const solve = async (parts: Part[], ...wires: Array<[string, string]>) => {
    canvas.components = parts;
    canvas.wires = wires.map(([a, b], i) => ({ id: `w${i}`, start: end(a), end: end(b) }));
    await service.tick();
  };
  return {
    told,
    outputs,
    solve,
    /** The voltage the solve gives a pad of the board. */
    volts: (pad: string) => {
      const { nodeVoltages, pinNetMap } = useElectricalStore.getState();
      return nodeVoltages[pinNetMap.get(`${id}:${pad}`)!];
    },
  };
}

const button = (pressed: boolean): Part => ({ id: 'sw', metadataId: 'pushbutton', properties: { pressed } });
const resistor = (value: string): Part => ({ id: 'r', metadataId: 'resistor', properties: { value } });

const PADS: Array<[string, string]> = [
  ['stm32-bluepill', 'NRST'],
  ['stm32-bluepill-f103cb', 'NRST'],
  ['stm32-blackpill', 'NRST'],
  ['stm32-blackpill-f401', 'NRST'],
  ['stm32-f4-discovery', 'NRST'],
  ['stm32-netduino-plus2', 'NRST'],
  ['stm32-netduino2', 'NRST'],
  ['stm32-olimex-h405', 'NRST'],
  // pin 15 of its JTAG box
  ['stm32-olimex-h405', 'NRST.1'],
];

describe.each(PADS)('a button to GND on the %s, %s', (kind, pad) => {
  it('leaves the board running while it is open, and holds it in reset while it is down', { timeout: 60_000 }, async () => {
    const b = bench(kind);
    const wires: Array<[string, string]> = [[pad, 'sw:1.l'], ['sw:2.l', 'GND']];
    await b.solve([button(false)], ...wires);
    // the pull-up of the pin, against the leak of an open contact
    expect(b.volts(pad)).toBeCloseTo(boardPinGroupFor(kind).vcc, 2);
    expect(b.told).toEqual([]);
    await b.solve([button(true)], ...wires);
    expect(b.told).toEqual([false]);
    await b.solve([button(false)], ...wires);
    expect(b.told).toEqual([false, true]);
  });
});

describe('the reset pad of a board', () => {
  it('wired to GND, and nothing else on the canvas, holds it; the wire gone lets it go', { timeout: 60_000 }, async () => {
    const b = bench('stm32-bluepill');
    await b.solve([], ['NRST', 'GND']);
    expect(b.told).toEqual([false]);
    await b.solve([]);
    expect(b.told).toEqual([false, true]);
  });

  it('wired to the supply is where its pull-up has it', { timeout: 60_000 }, async () => {
    const b = bench('stm32-bluepill');
    await b.solve([], ['NRST', '3V3']);
    expect(b.told).toEqual([]);
  });

  it('is one line on both pads of an Olimex', { timeout: 60_000 }, async () => {
    const b = bench('stm32-olimex-h405');
    await b.solve([button(true), resistor('1000')], ['NRST', 'sw:1.l'], ['sw:2.l', 'GND'], ['NRST.1', 'r:1'], ['r:2', '3V3']);
    expect(b.volts('NRST.1')).toBeLessThan(0.1);
    expect(b.told).toEqual([false]);
  });

  // DS5319 table 39: low up to 0.8 V, high from 2 V, and nothing said between.
  it('switches at 0.8 V and 2 V, and keeps what it had between them', { timeout: 60_000 }, async () => {
    const b = bench('stm32-bluepill');
    const to = (value: string) => b.solve([resistor(value)], ['NRST', 'r:1'], ['r:2', 'GND']);
    await to('30k'); // 1.41 V over the 40 kOhm of the pin
    expect(b.volts('NRST')).toBeCloseTo((3.3 * 30) / 70, 2);
    expect(b.told).toEqual([]);
    await to('10k'); // 0.66 V
    expect(b.told).toEqual([false]);
    await to('30k');
    expect(b.told).toEqual([false]);
    await to('100k'); // 2.36 V
    expect(b.told).toEqual([false, true]);
  });

  it("follows another board's pin", { timeout: 60_000 }, async () => {
    const b = bench('stm32-bluepill', 'arduino-uno');
    const wires: Array<[string, string]> = [['NRST', '#1:8'], ['GND', '#1:GND.1']];
    b.outputs['8'] = 0;
    await b.solve([], ...wires);
    expect(b.told).toEqual([false]);
    b.outputs['8'] = 5;
    await b.solve([], ...wires);
    expect(b.told).toEqual([false, true]);
    b.outputs['8'] = 0;
    await b.solve([], ...wires);
    // an input again: the line is the pull-up's
    delete b.outputs['8'];
    await b.solve([], ...wires);
    expect(b.told).toEqual([false, true, false, true]);
  });

  it('is HIGH, by its pull-up, to the pad of another board that reads it', { timeout: 60_000 }, async () => {
    const b = bench('stm32-bluepill', 'arduino-uno');
    const uno = getBoardSimulator(useSimulatorStore.getState().boards.at(-1)!.id)!;
    const reads: Array<[number, boolean]> = [];
    Object.assign(uno, { setPinState: (pin: number, level: boolean) => void reads.push([pin, level]) });
    cleanups.push(connectDigitalInputsToMcu());
    await b.solve([], ['NRST', '#1:8'], ['GND', '#1:GND.1']);
    expect(b.volts('NRST')).toBeCloseTo(3.3, 2);
    expect(reads).toEqual([[8, true]]);
  });

  it('follows a custom chip that supervises it', { timeout: 60_000 }, async () => {
    const b = bench('stm32-bluepill');
    const chip: Part = { id: 'sup', metadataId: 'custom-chip', properties: { chipJson: '{"pins":["OUT"]}' } };
    cleanups.push(() => void setChipPinDrive('sup', 'OUT', null));
    setChipPinDrive('sup', 'OUT', 0, 3.3);
    await b.solve([chip], ['NRST', 'sup:OUT']);
    expect(b.told).toEqual([false]);
    setChipPinDrive('sup', 'OUT', null);
    await b.solve([chip], ['NRST', 'sup:OUT']);
    expect(b.told).toEqual([false, true]);
  });

  it('is told nothing by a solve that brought no voltages', { timeout: 60_000 }, async () => {
    const b = bench('stm32-bluepill');
    await b.solve([button(true)], ['NRST', 'sw:1.l'], ['sw:2.l', 'GND']);
    expect(b.told).toEqual([false]);
    const { pinNetMap } = useElectricalStore.getState();
    const net = pinNetMap.get([...pinNetMap.keys()].find((k) => k.endsWith(':NRST'))!)!;
    useElectricalStore.setState({ nodeVoltages: {} });
    useElectricalStore.setState({ nodeVoltages: { [net]: NaN } });
    expect(b.told).toEqual([false]);
  });

  it('is not one on a board that names none', { timeout: 60_000 }, async () => {
    const b = bench('arduino-uno');
    await b.solve([], ['RESET', 'GND.1']);
    expect(b.told).toEqual([]);
  });
});
