/**
 * The solved circuit reaches the ADC of an STM32 board, and the scope tells a
 * voltage from a logic level on the pads that can be either.
 *
 * The feed looks a pad up by name in a table per board, and the STM32 boards
 * had none: a divider, an op-amp or a signal generator wired to PA0 solved
 * fine and analogRead() said 0. Only the parts that write their own pad (a
 * potentiometer, an NTC module) read right.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { useSimulatorStore, getBoardPinManager, getBoardSimulator } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';
import { connectAnalogInputsToMcu } from '../simulation/spice/connectAnalogInputsToMcu';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/ComplexParts'; // registers the knobs
import { Esp32Bridge } from '../simulation/Esp32Bridge';
import { stm32PinNameToLinear } from '../simulation/Stm32Bridge';
import { installStm32EngineFactory } from '../simulation/Stm32EngineFactory';
import { resolveProbe } from '../simulation/probeResolve';
import { setPadsServed } from '../simulation/readBack/servedPads';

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

  const signalOnPb1 = (id: string) =>
    useElectricalStore.setState({
      pinNetMap: new Map([[`${id}:PB1`, 'n0']]),
      nodeVoltages: { n0: 1.65 },
      sourcedNets: new Set(['n0']),
      timeWaveforms: {
        time: [0, 0.005, 0.01, 0.015, 0.02],
        nodes: new Map([['n0', [1.65, 3.3, 1.65, -0.2, 1.65]]]),
        branches: new Map(),
        period: 0.02,
      },
    } as never);
  const PB1 = 17;
  const PERIOD = [PB1, [2048, 4095, 2048, 0, 2048], 20_000_000];
  /** A waveform by its codes a quarter of it apart. */
  const inQuarters = ([pin, codes, periodNs]: [number, number[], number]) => [
    pin,
    [0, 1, 2, 3, 4].map((n) => codes[(n * (codes.length - 1)) / 4]),
    periodNs,
  ];

  it('a signal that repeats goes as one period of 12-bit codes, clamped at the rails', () => {
    const { id, waves } = place('stm32-bluepill');
    signalOnPb1(id);
    connectAnalogInputsToMcu()();
    expect(waves.map(inQuarters)).toEqual([PERIOD]);
  });

  it('a signal that repeats is on its pad again when the read-back gives the pad back, with no new solve', () => {
    const { id, waves } = place('stm32-bluepill');
    signalOnPb1(id);
    setPadsServed(id, [PB1], true);
    const stop = connectAnalogInputsToMcu();
    expect(waves).toEqual([]);
    setPadsServed(id, [PB1], false);
    stop();
    expect(waves.map(inQuarters)).toEqual([PERIOD]);
  });
});

/**
 * Before the first solve a knob writes its pad itself, as a share of the
 * supply. The converter's full scale is that same supply (RM0090 13.2, VREF+):
 * 3.0 V on the Discovery (UM1472 rev 9, 7.4), 3.3 V on the others. Only an
 * engine in the tab has an ADC to write to: QEMU's STM32 takes no voltage.
 */
describe.each([
  ['stm32-bluepill', 3.3],
  ['stm32-f4-discovery', 3],
])('a knob on an analog pad of %s, before a solve', (kind, supply) => {
  beforeEach(() => installStm32EngineFactory((id, boardKind) => new Esp32Bridge(id, boardKind)));
  afterEach(() => installStm32EngineFactory(null));

  /** The volts a part puts on PA0 with its `pin` there, as it is attached and after each change. */
  function writes(part: string, pin: string, start: object, ...changes: object[]) {
    const { id, volts } = place(kind);
    const el = Object.assign(new EventTarget(), start);
    const detach = PartSimulationRegistry.get(part)!.attachEvents!(
      el as never,
      getBoardSimulator(id) as never,
      (name) => (name === pin ? 0 : null),
      'knob',
    );
    for (const change of changes) {
      Object.assign(el, change);
      el.dispatchEvent(new Event('input'));
    }
    detach();
    expect(volts.map(([pad]) => pad)).toEqual(volts.map(() => 0));
    return volts.map(([, v]) => v / supply);
  }

  it('a potentiometer', () => {
    expect(writes('potentiometer', 'SIG', { value: '0' }, { value: '1023' }, { value: '341' })).toEqual([0, 1, 341 / 1023]);
  });

  it('a slide potentiometer', () => {
    expect(writes('slide-potentiometer', 'SIG', { min: 0, max: 100, value: 50 }, { value: 100 })).toEqual([0.5, 1]);
  });

  it('a joystick', () => {
    expect(writes('analog-joystick', 'VERT', { xValue: 0 }, { xValue: 1 }, { xValue: -1 })).toEqual([0.5, 1, 0]);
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
