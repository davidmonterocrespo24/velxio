/**
 * A board pad wired straight to GND reads LOW, and 0 V through its ADC.
 *
 * Ground is the reference of the deck, so a solve carries no voltage for it,
 * and both connectors passed over a net that has none. A pad wired to the
 * supply was told its HIGH and one wired to GND was told nothing: an
 * INPUT_PULLUP jumpered to ground read 1, and an ADC pad moved from the supply
 * to ground kept the voltage of the supply. (With a resistor or a button in
 * between the net is not ground itself, and those always read right.)
 *
 * On the circuit service and ngspice, which is where the missing entry is.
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
import { connectAnalogInputsToMcu } from '../simulation/spice/connectAnalogInputsToMcu';
import { connectDigitalInputsToMcu } from '../simulation/spice/connectDigitalInputsToMcu';
import { createElectricalStorePort } from '../simulation/spice/start';
import { useElectricalStore } from '../store/useElectricalStore';
import { getBoardSimulator, useSimulatorStore } from '../store/useSimulatorStore';

type Canvas = ReturnType<SimulatorStorePort['getState']>;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const undo of cleanups.splice(0).reverse()) undo();
  useElectricalStore.getState().reset();
});

/** A board with both connectors on it, on a canvas whose wires join two of its pads. */
function bench(kind: string) {
  const id = useSimulatorStore.getState().addBoard(kind as BoardKind, 0, 0);
  const level = new Map<number, boolean>();
  const volts = new Map<number, number>();
  Object.assign(getBoardSimulator(id)!, {
    setPinState: (pin: number, high: boolean) => void level.set(pin, high),
    setAdcVoltage: (pin: number, v: number) => (volts.set(pin, v), true),
  });
  const canvas = {
    components: [],
    wires: [] as Canvas['wires'],
    boards: [{ id, boardKind: kind, running: true }],
  };
  __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
  const service = new CircuitSimulationService(
    { getState: () => canvas as never, subscribe: () => () => {} },
    createElectricalStorePort(),
    getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
    { collectBoardPinStates: () => ({}) },
  );
  cleanups.push(
    () => useSimulatorStore.getState().removeBoard(id),
    () => {
      service.stop();
      __resetMixedModeScheduler();
    },
    connectDigitalInputsToMcu(),
    connectAnalogInputsToMcu(),
  );
  const join = async (...pads: Array<[string, string]>) => {
    canvas.wires = pads.map(([a, b], i) => ({
      id: `w${i}`,
      start: { componentId: id, pinName: a },
      end: { componentId: id, pinName: b },
    }));
    await service.tick();
  };
  return { id, level, volts, join };
}

describe.each([
  ['stm32-bluepill', '3V3', { low: 'PB0', high: 'PB1', adc: 'PA0' }, { low: 16, high: 17, adc: 0 }, 3.3],
  ['arduino-uno', '5V', { low: '2', high: '3', adc: 'A0' }, { low: 2, high: 3, adc: 14 }, 5],
  ['raspberry-pi-pico', '3V3', { low: 'GP2', high: 'GP3', adc: 'GP26' }, { low: 2, high: 3, adc: 26 }, 3.3],
  ['esp32', '3V3', { low: '4', high: '5', adc: '34' }, { low: 4, high: 5, adc: 34 }, 3.3],
])('%s', (kind, supply, pads, pins, rail) => {
  it('a pad on GND is told LOW, as one on the supply is told HIGH', { timeout: 60_000 }, async () => {
    const { id, level, join } = bench(kind);
    await join([pads.low, 'GND'], [pads.high, supply]);
    const { nodeVoltages, pinNetMap } = useElectricalStore.getState();
    expect(nodeVoltages[pinNetMap.get(`${id}:${pads.low}`)!], 'ground has no voltage in a solve').toBeUndefined();
    expect([level.get(pins.low), level.get(pins.high)]).toEqual([false, true]);
  });

  it('an ADC pad moved from the supply to GND is at 0 V', { timeout: 60_000 }, async () => {
    const { volts, join } = bench(kind);
    await join([pads.adc, supply]);
    expect(volts.get(pins.adc)).toBeCloseTo(rail, 3);
    await join([pads.adc, 'GND']);
    expect(volts.get(pins.adc)).toBe(0);
  });
});
