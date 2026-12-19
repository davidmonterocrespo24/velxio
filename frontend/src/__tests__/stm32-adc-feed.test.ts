/**
 * The solved circuit reaches the ADC of an STM32 board, and the scope tells a
 * voltage from a logic level on the pads that can be either.
 *
 * The feed looks a pad up by name in a table per board, and the STM32 boards
 * had none: a divider, an op-amp or a signal generator wired to PA0 solved
 * fine and analogRead() said 0. Only the parts that write their own pad (a
 * potentiometer, an NTC module) read right.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { useSimulatorStore, getBoardPinManager, getBoardSimulator } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';
import { connectAnalogInputsToMcu } from '../simulation/spice/connectAnalogInputsToMcu';
import { stm32PinNameToLinear } from '../simulation/Stm32Bridge';
import { resolveProbe } from '../simulation/probeResolve';

const boards: string[] = [];
afterEach(() => {
  for (const id of boards.splice(0)) useSimulatorStore.getState().removeBoard?.(id);
  useElectricalStore.getState().reset();
});

function place(kind: string) {
  const id = useSimulatorStore.getState().addBoard(kind as never, 0, 0);
  boards.push(id);
  const sim = getBoardSimulator(id) as unknown as Record<string, unknown>;
  const volts: Array<[number, number]> = [];
  const waves: Array<[number, number[], number]> = [];
  sim.setAdcVoltage = (pin: number, v: number) => (volts.push([pin, v]), true);
  sim.setAdcWaveform = (pin: number, samples: Uint16Array, periodNs: number) => (
    waves.push([pin, [...samples], periodNs]), true
  );
  return { id, volts, waves };
}

const ADC_PADS = [
  ...Array.from({ length: 8 }, (_, n) => `PA${n}`),
  'PB0', 'PB1',
  ...Array.from({ length: 6 }, (_, n) => `PC${n}`),
];

describe('the solved circuit reaches an STM32 ADC', () => {
  for (const kind of ['stm32-bluepill', 'stm32-blackpill', 'stm32-f4-discovery', 'stm32-netduino2']) {
    it(`${kind}: the volts on each analog pad, and on no other`, () => {
      const { id, volts } = place(kind);
      const pads = [...ADC_PADS, 'PB5', 'PA8'];
      useElectricalStore.setState({
        pinNetMap: new Map(pads.map((pad, i) => [`${id}:${pad}`, `n${i}`])),
        nodeVoltages: Object.fromEntries(pads.map((_, i) => [`n${i}`, 0.1 * (i + 1)])),
        sourcedNets: new Set(pads.map((_, i) => `n${i}`)),
      } as never);
      connectAnalogInputsToMcu()();
      expect(new Map(volts)).toEqual(
        new Map(ADC_PADS.map((pad, i) => [stm32PinNameToLinear(pad), 0.1 * (i + 1)])),
      );
    });
  }

  it('a signal that repeats goes as one period of 12-bit codes, clamped at the rails', () => {
    const { id, waves } = place('stm32-bluepill');
    useElectricalStore.setState({
      pinNetMap: new Map([[`${id}:PB1`, 'n0']]),
      nodeVoltages: { n0: 1.65 },
      sourcedNets: new Set(['n0']),
      timeWaveforms: {
        time: [0, 0.005, 0.01, 0.015, 0.02],
        nodes: new Map([['n0', [1.65, 3.3, 1.65, -0.2, 1.65]]]),
        branches: new Map(),
      },
    } as never);
    connectAnalogInputsToMcu()();
    expect(waves).toEqual([[17, [2048, 4095, 2048, 0, 2048], 20_000_000]]);
  });
});

describe('the scope on an STM32 pad that can be either', () => {
  const probe = (id: string) =>
    resolveProbe(
      {
        id: 'w1', color: '#0f0', waypoints: [],
        start: { componentId: id, pinName: 'PA5', x: 0, y: 0 },
        end: { componentId: 'r1', pinName: '2', x: 10, y: 0 },
      },
      {
        state: { wires: [], components: [], boards: useSimulatorStore.getState().boards },
        pinNetMap: new Map([[`${id}:PA5`, 'n3']]),
      } as never,
    );

  it('is a logic level while the board drives it (SCK of SPI1) or has not run', () => {
    const { id } = place('stm32-bluepill');
    expect(probe(id)).toMatchObject({ kind: 'digital', boardId: id, pin: 5 });
    getBoardPinManager(id)!.setPinDirection(5, 1);
    expect(probe(id)).toMatchObject({ kind: 'digital', boardId: id, pin: 5 });
  });

  it('is a voltage once the board has it as an input', () => {
    const { id } = place('stm32-bluepill');
    getBoardPinManager(id)!.setPinDirection(5, 0);
    expect(probe(id)).toMatchObject({ kind: 'analog', netName: 'n3' });
  });
});
