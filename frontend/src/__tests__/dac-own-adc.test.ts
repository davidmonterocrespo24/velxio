/**
 * An ADC pad that reads an analog output of its own chip.
 *
 * The sketch that checks a DAC wires PA4 to PA0, writes and converts in the
 * next line. A solve of the canvas has the voltage of some frames before, so on
 * a net that the output holds by itself the pad follows the output in the
 * engine (followAnalogOutput), and everywhere else it takes the solve's.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { useElectricalStore } from '../store/useElectricalStore';
import {
  getBoardPinManager,
  getBoardSimulator,
  getEsp32Bridge,
  getStm32Bridge,
  useSimulatorStore,
} from '../store/useSimulatorStore';
import { Esp32Bridge } from '../simulation/Esp32Bridge';
import { claimPartPin, releasePartPins } from '../simulation/partPinOwnership';
import { setPadsServed } from '../simulation/readBack/servedPads';
import { connectAnalogInputsToMcu } from '../simulation/spice/connectAnalogInputsToMcu';
import { ownOutputs, type AnalogOutputs } from '../simulation/spice/ownOutputs';
import { installStm32EngineFactory } from '../simulation/Stm32EngineFactory';

const ID = 'b';
const [PA0, PA1, PA4, PA5] = [0, 1, 4, 5];
/** What the board's engine is told of its ADC, in order. */
let told: string[] = [];
let can = true;

/** An engine in the tab with a DAC, as an overlay's bridge offers it. */
function withDac(bridge: Esp32Bridge, outputs: number[]): Esp32Bridge {
  return Object.assign(bridge, {
    analogOutputs: outputs,
    followAdc: (channel: number, gpio: number) => (told.push(`${channel} follows ${gpio}`), can),
    clearAdc: (channel: number) => void told.push(`${channel} cleared`),
    setAdc: (channel: number, mV: number) => void told.push(`${channel} at ${mV.toFixed(0)}`),
    setAdcWaveform: (channel: number, codes: Uint16Array) =>
      void told.push(`${channel} wave ${codes.length > 0}`),
  });
}

beforeEach(() => {
  told = [];
  can = true;
  installStm32EngineFactory((id, kind) =>
    Object.assign(withDac(new Esp32Bridge(id, kind), [PA4, PA5]), {
      adcChannelForGpio: (gpio: number) => gpio,
    }),
  );
  useSimulatorStore.getState().addBoard('stm32-olimex-h405' as never, 0, 0, ID);
});
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  useSimulatorStore.setState({ components: [], wires: [] } as never);
  useSimulatorStore.getState().removeBoard(ID);
  installStm32EngineFactory(null);
  useElectricalStore.getState().reset();
});

/** Publish a solve: the net and the volts of each pad, and what the outputs give, mA. */
function solve(
  pads: Record<string, string>,
  volts: Record<string, number> = {},
  mA: Record<string, number> = {},
  more: object = {},
) {
  useElectricalStore.setState({
    pinNetMap: new Map(
      Object.entries(pads).map(([pad, net]) => [pad.includes(':') ? pad : `${ID}:${pad}`, net]),
    ),
    nodeVoltages: volts,
    sourcedNets: new Set(Object.keys(volts)),
    branchCurrents: Object.fromEntries(
      Object.entries(mA).map(([pin, a]) => [`v_b_${pin.toLowerCase()}`, -a / 1000]),
    ),
    ...more,
  } as never);
}
const connect = () => stops.push(connectAnalogInputsToMcu());
const news = () => told.splice(0);
const pins = () => getBoardPinManager(ID)!;
const part = (id: string, metadataId: string) => ({ id, metadataId, x: 0, y: 0, properties: {} });

describe('a wire from an output to an ADC pad', () => {
  it('follows it before the output is on, and before there is any solve of it', () => {
    solve({ PA4: 'n0', PA0: 'n0' });
    connect();
    expect(news()).toEqual(['0 follows 4', '4 follows 4']);
    pins().setPinVolts(PA4, { volts: 1.2, buffered: true });
    solve({ PA4: 'n0', PA0: 'n0' }, { n0: 0 });
    expect(news()).toEqual(['0 follows 4', '4 follows 4']);
  });

  it('is told of it again with each solve: something else may have had the pad since', () => {
    solve({ PA4: 'n0', PA0: 'n0' }, { n0: 1 });
    connect();
    news();
    solve({ PA4: 'n0', PA0: 'n0' }, { n0: 1.1 });
    expect(news()).toEqual(['0 follows 4', '4 follows 4']);
  });

  it('through a breadboard too, which is wire', () => {
    useSimulatorStore.setState({ components: [part('bb', 'breadboard')] } as never);
    solve({ PA4: 'n0', 'bb:1t.a': 'n0', 'bb:1t.b': 'n0', PA0: 'n0' }, { n0: 1 });
    connect();
    expect(news()).toEqual(['0 follows 4', '4 follows 4']);
  });

  it('is let go of when it is taken off the pad', () => {
    solve({ PA4: 'n0', PA0: 'n0', PA1: 'n1' }, { n0: 1, n1: 2 });
    connect();
    expect(news()).toEqual(['0 follows 4', '1 at 2000', '4 follows 4']);
    solve({ PA4: 'n0', PA1: 'n1' }, { n0: 1, n1: 2 });
    expect(news()).toEqual(['1 at 2000', '4 follows 4', '0 cleared']);
  });

  it('gives the volts of the solve to an engine that cannot follow', () => {
    can = false;
    solve({ PA4: 'n0', PA0: 'n0' }, { n0: 1.5 });
    connect();
    expect(news()).toEqual(['0 follows 4', '0 at 1500', '4 follows 4', '4 at 1500']);
  });

  it('does not follow into a pad that a part writes, nor one that the read-back has', () => {
    claimPartPin(ID, PA0, 'probe');
    setPadsServed(ID, [PA4], true);
    solve({ PA4: 'n0', PA0: 'n0' }, { n0: 1 });
    connect();
    expect(news()).toEqual([]);
    releasePartPins('probe');
    setPadsServed(ID, [PA4], false);
    expect(news()).toEqual(['0 follows 4', '4 follows 4']);
  });

  it('has no waveform of a solve put over it, not even the end of one', () => {
    const waves = {
      time: [0, 0.01, 0.02],
      nodes: new Map([['n1', [0, 1, 0]]]),
      branches: new Map(),
      period: 0.02,
    };
    solve({ PA0: 'n1', 'g:SIG': 'n1' }, { n1: 0.5 }, {}, { timeWaveforms: waves });
    connect();
    expect(news()).toEqual(['0 at 500', '0 wave true']);
    solve(
      { PA0: 'n0', PA4: 'n0' },
      { n0: 0.5 },
      {},
      { timeWaveforms: { ...waves, nodes: new Map([['n0', [0, 1, 0]]]) } },
    );
    expect(news()).toEqual(['0 follows 4', '4 follows 4']);
  });
});

describe('an output with more on its wire', () => {
  const wires = { PA4: 'n0', 'r1:1': 'n0', PA0: 'n0' };

  it('is followed while the last solve has it give nothing: a meter, the pin of a chip', () => {
    pins().setPinVolts(PA4, { volts: 1.65, buffered: true });
    solve(wires, { n0: 1.65 }, { PA4: 1.65e-4 });
    connect();
    expect(news()).toEqual(['0 follows 4', '4 follows 4']);
  });

  it("is the solve's once it is loaded, or was not in that solve", () => {
    pins().setPinVolts(PA4, { volts: 3.27, buffered: true });
    solve(wires, { n0: 1.9 }, { PA4: 4.4 });
    connect();
    expect(news()).toEqual(['0 at 1900', '4 at 1900']);
    solve(wires, { n0: 0 });
    expect(news()).toEqual(['0 at 0', '4 at 0']);
  });
});

it('a classic ESP32 follows GPIO25 on the channels of its own pads', () => {
  const id = 'esp';
  useSimulatorStore.getState().addBoard('esp32' as never, 0, 0, id);
  stops.push(() => useSimulatorStore.getState().removeBoard(id));
  const shim = getBoardSimulator(id) as unknown as AnalogOutputs;
  expect(shim.analogOutputs).toEqual([]);
  withDac(getEsp32Bridge(id)!, [25, 26]);
  expect(shim.analogOutputs).toEqual([25, 26]);
  solve({ [`${id}:25`]: 'n0', [`${id}:34`]: 'n0' });
  connect();
  expect(news()).toEqual(['6 follows 25', '18 follows 25']);
});

it('what the bridge of an engine says of an output is on the pin, on either family', () => {
  const id = 'esp';
  useSimulatorStore.getState().addBoard('esp32' as never, 0, 0, id);
  stops.push(() => useSimulatorStore.getState().removeBoard(id));
  for (const [board, bridge, gpio] of [
    [id, getEsp32Bridge(id), 25],
    [ID, getStm32Bridge(ID), PA4],
  ] as const) {
    const { onPinDac } = bridge as unknown as Pick<Esp32Bridge, 'onPinDac'>;
    onPinDac!({ gpio, volts: 1.2, buffered: false });
    expect(getBoardPinManager(board)!.getPinVolts(gpio)).toEqual({ volts: 1.2, buffered: false });
    onPinDac!({ gpio, volts: null, buffered: false });
    expect(getBoardPinManager(board)!.getPinVolts(gpio)).toBeNull();
  }
});

describe('the nets that an output holds', () => {
  const sim = (): AnalogOutputs => ({ pinManager: pins(), analogOutputs: [PA4, PA5] });
  const held = (pads: string[], mA: Record<string, number> = {}, own = sim()) => {
    const pinNetMap = new Map(pads.map((pad) => [pad.includes(':') ? pad : `${ID}:${pad}`, 'n0']));
    const branchCurrents = Object.fromEntries(
      Object.entries(mA).map(([pin, a]) => [`v_b_${pin.toLowerCase()}`, -a / 1000]),
    );
    return ownOutputs(
      { id: ID, boardKind: 'stm32-olimex-h405' },
      own,
      { pinNetMap, branchCurrents },
      [],
    ).get('n0');
  };

  it('do not depend on the order of the pads', () => {
    pins().setPinVolts(PA4, { volts: 1, buffered: true });
    for (const pads of [
      ['PA4', 'r:1', 'PA0'],
      ['r:1', 'PA0', 'PA4'],
    ]) {
      expect(held(pads, { PA4: 1e-5 }), pads.join()).toBe(PA4);
      expect(held(pads, { PA4: 1 }), pads.join()).toBeUndefined();
      expect(held(pads), pads.join()).toBeUndefined();
    }
  });

  it('are not those of a rail, of another board or of a digital output', () => {
    pins().setPinVolts(PA4, { volts: 1, buffered: true });
    expect(held(['PA4', 'PA1'])).toBe(PA4);
    expect(held(['PA4', '3V3'])).toBeUndefined();
    expect(held(['PA4', 'other:A0'])).toBeUndefined();
    pins().setPinDirection(PA1, 1);
    expect(held(['PA4', 'PA1'])).toBeUndefined();
    // The output's own pin as a digital output.
    pins().setPinDirection(PA4, 1);
    expect(held(['PA4', 'PA0'])).toBeUndefined();
    pins().setPinDirection(PA4, 0);
    expect(held(['PA4', 'PA0'])).toBe(PA4);
  });

  it('a pad that a board on the page drives, which says so on the pad itself', () => {
    pins().reportPad(PA1, 'high', 0, 0);
    expect(held(['PA4', 'PA1'])).toBeUndefined();
    pins().reportPad(PA1, 'z', 0, 0);
    expect(held(['PA4', 'PA1'])).toBe(PA4);
  });

  it('of a line on two pads the current of both counts: one of them gives it all', () => {
    pins().setPinVolts(PA5, { volts: 1, buffered: true });
    expect(held(['PA5', 'PA5.1', 'r:1'], { PA5: 0, 'PA5.1': 1 })).toBeUndefined();
    expect(held(['PA5', 'PA5.1', 'r:1'], { PA5: 0, 'PA5.1': 1e-5 })).toBe(PA5);
  });

  it('two outputs on one wire: the one that is on, and neither while both are', () => {
    pins().setPinVolts(PA5, { volts: 1, buffered: true });
    expect(held(['PA4', 'PA5', 'PA0'])).toBe(PA5);
    expect(held(['PA5', 'PA4', 'PA0'])).toBe(PA5);
    pins().setPinVolts(PA4, { volts: 2, buffered: true });
    expect(held(['PA4', 'PA5', 'PA0'])).toBeUndefined();
  });

  it('a chip with no DAC has none', () => {
    expect(held(['PA4', 'PA0'], {}, { pinManager: pins() })).toBeUndefined();
    expect(held(['PA4', 'PA0'], {}, { pinManager: pins(), analogOutputs: [] })).toBeUndefined();
  });
});
