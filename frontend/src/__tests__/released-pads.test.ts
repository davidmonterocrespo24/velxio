/**
 * A pad whose wire is gone is let go of (velxio/velxio-prod#361).
 *
 * An input nothing drives sits at its own pull, or floats (RM0008 9.1.7 and
 * RM0090 8.3.9 for the STM32; the pads of an ATmega and of an RP2040 are no
 * different), and an ADC pad nothing feeds has no voltage. The connectors only
 * ever pushed: they visit the pads the solve has a net for, so the last level
 * and the last voltage of a pad whose wire was deleted stayed for good, and the
 * bridges that keep them for the next run brought them back at every Run.
 *
 * What must not be let go of matters as much: a pad a part drives, one the
 * sketch drives, one whose solve said nothing, one the canvas still wires.
 *
 * The solves here are published as the service publishes them: the supplies
 * are always in one, ground is the deck's reference and has no voltage of its
 * own, and a net nothing drives is solved and not among the sourced ones.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BoardKind } from '../types/board';
import type { AVRSimulator } from '../simulation/AVRSimulator';
import { busRegistry } from '../simulation/buses/registry';
import type { RP2040Simulator } from '../simulation/RP2040Simulator';
import { PinManager } from '../simulation/PinManager';
import { claimPartPin, clearPartPinOwnership, releasePartPins } from '../simulation/partPinOwnership';
import { connectAnalogInputsToMcu } from '../simulation/spice/connectAnalogInputsToMcu';
import { connectDigitalInputsToMcu } from '../simulation/spice/connectDigitalInputsToMcu';
import { solveFeedsAdcPad } from '../simulation/spice/solveFedAdcPads';
import type { TimeWaveforms } from '../simulation/spice/types';
import { useElectricalStore } from '../store/useElectricalStore';
import {
  Esp32BridgeShim,
  getBoardPinManager,
  getBoardSimulator,
  getEsp32Bridge,
  getStm32Bridge,
  useSimulatorStore,
} from '../store/useSimulatorStore';

const store = () => useSimulatorStore.getState();

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const undo of cleanups.splice(0).reverse()) undo();
  useSimulatorStore.setState({ wires: [], components: [] });
  useElectricalStore.getState().reset();
  clearPartPinOwnership();
  vi.restoreAllMocks();
});

/** `component:pin` of both ends of each wire on the canvas, and nothing else on it. */
function draw(...wires: Array<[string, string]>): void {
  const end = (at: string) => {
    const colon = at.indexOf(':');
    return { componentId: at.slice(0, colon), pinName: at.slice(colon + 1), x: 0, y: 0 };
  };
  useSimulatorStore.setState({
    wires: wires.map(([a, b], i) => ({ id: `w${i}`, start: end(a), end: end(b), waypoints: [], color: '#0f0' })),
  } as never);
}

/** The parts on the canvas, by id. */
function put(parts: Record<string, string>): void {
  useSimulatorStore.setState({
    components: Object.entries(parts).map(([id, metadataId]) => ({ id, metadataId, x: 0, y: 0, properties: {} })),
  } as never);
}

/** A net of this name is one nothing drives. */
const LOOSE = 'loose';

function solve(
  nets: Record<string, string>,
  volts: Record<string, number> = {},
  more: { nodeVoltages?: Record<string, number>; timeWaveforms?: TimeWaveforms } = {},
): void {
  useElectricalStore.getState().setSolveResult({
    ...useElectricalStore.getState(),
    pinNetMap: new Map(Object.entries(nets)),
    nodeVoltages: { vcc_rail: 3.3, [LOOSE]: 0, ...volts },
    sourcedNets: new Set(['0', 'vcc_rail', ...Object.keys(volts)]),
    voltageSources: [],
    timeWaveforms: undefined,
    stepWaveforms: undefined,
    ...more,
  });
}

/** A board on the real store that writes down what the connectors tell its simulator. */
function place(kind = 'stm32-bluepill') {
  const id = store().addBoard(kind as BoardKind, 0, 0);
  cleanups.push(() => store().removeBoard(id));
  const said: string[] = [];
  const sim = getBoardSimulator(id) as unknown as Record<string, unknown>;
  Object.assign(sim, {
    setPinState: (pin: number, level: boolean) => void said.push(`${pin} ${level ? 'high' : 'low'}`),
    releasePinState: (pin: number) => void said.push(`${pin} let go`),
    setAdcVoltage: (pin: number, volts: number) => (said.push(`${pin} at ${volts} V`), true),
    clearAdcVoltage: (pin: number) => void said.push(`${pin} at no voltage`),
    setAdcWaveform: (pin: number, samples: Uint16Array) => (said.push(`${pin} wave of ${samples.length}`), true),
  });
  return {
    id,
    sim,
    pad: (name: string) => `${id}:${name}`,
    /** What it was told since the last look. */
    told: () => said.splice(0),
  };
}

const PB0 = 16;
const PB1 = 17;

describe('a digital input', () => {
  function wired() {
    const pill = place();
    cleanups.push(connectDigitalInputsToMcu());
    put({ r1: 'resistor', r2: 'resistor' });
    draw([pill.pad('PB0'), 'r1:1'], [pill.pad('PB1'), 'r2:1']);
    solve({ [pill.pad('PB0')]: 'n1', 'r1:1': 'n1', [pill.pad('PB1')]: 'n2', 'r2:1': 'n2' }, { n1: 0, n2: 3.3 });
    expect(pill.told()).toEqual([`${PB0} low`, `${PB1} high`]);
    return pill;
  }

  it('is let go of once when its wire is deleted, and only it', () => {
    const pill = wired();
    draw([pill.pad('PB1'), 'r2:1']);
    for (let solves = 0; solves < 3; solves++) {
      solve({ [pill.pad('PB1')]: 'n2', 'r2:1': 'n2' }, { n2: 3.3 });
    }
    expect(pill.told()).toEqual([`${PB0} let go`]);
  });

  it('is let go of when that was the last wire, and the solve is the supplies alone', () => {
    const pill = wired();
    draw();
    solve({});
    solve({});
    expect(pill.told()).toEqual([`${PB0} let go`, `${PB1} let go`]);
  });

  it('is told its level again when the wire comes back with the same one', () => {
    const pill = wired();
    draw();
    solve({});
    pill.told();
    draw([pill.pad('PB0'), 'r1:1']);
    solve({ [pill.pad('PB0')]: 'n1', 'r1:1': 'n1' }, { n1: 0 });
    expect(pill.told()).toEqual([`${PB0} low`]);
  });

  it('is let go of when what drove its net is gone and only passive ends are left on it', () => {
    const pill = wired();
    put({ key: 'pushbutton', bb: 'breadboard', j: 'junction', r2: 'resistor' });
    const net = { [pill.pad('PB0')]: LOOSE, 'key:1.l': LOOSE, 'bb:1t.a': LOOSE, 'j:J': LOOSE };
    draw([pill.pad('PB0'), 'bb:1t.a'], ['bb:1t.b', 'j:J'], ['j:J', 'key:1.l'], [pill.pad('PB1'), 'r2:1']);
    solve({ ...net, [pill.pad('PB1')]: 'n2', 'r2:1': 'n2' }, { n2: 3.3 });
    solve({ ...net, [pill.pad('PB1')]: 'n2', 'r2:1': 'n2' }, { n2: 3.3 });
    expect(pill.told()).toEqual([`${PB0} let go`]);
  });

  it.each([
    ['a part that has no model of its own is on the net', 'key:SIG', { key: 'dht22' }],
    ['a part the canvas does not know is on the net', 'gone:1', {}],
  ])('stays while %s, and goes with its wire', (_why, other, parts) => {
    const pill = wired();
    put(parts);
    draw([pill.pad('PB0'), other]);
    solve({ [pill.pad('PB0')]: LOOSE, [other]: LOOSE });
    expect(pill.told()).toEqual([`${PB1} let go`]);
    draw();
    solve({});
    expect(pill.told()).toEqual([`${PB0} let go`]);
  });

  // An open-drain line between two boards: nothing in the deck drives it while both let go.
  it("stays while another board's pad, or another of its own, is on the net", () => {
    const uno = place('arduino-uno');
    const pill = wired();
    for (const other of [uno.pad('2'), pill.pad('PC14')]) {
      draw([pill.pad('PB0'), other], [pill.pad('PB1'), 'r2:1']);
      solve({ [pill.pad('PB0')]: LOOSE, [other]: LOOSE, [pill.pad('PB1')]: 'n2', 'r2:1': 'n2' }, { n2: 3.3 });
      expect(pill.told()).toEqual([]);
    }
  });

  it.each([
    ['no voltage at all', {}],
    ['voltages that are no numbers', { vcc_rail: NaN, n2: NaN }],
  ])('stays after a solve with %s', (_what, nodeVoltages) => {
    const pill = wired();
    draw();
    solve({}, {}, { nodeVoltages });
    expect(pill.told()).toEqual([]);
    solve({});
    expect(pill.told()).toEqual([`${PB0} let go`, `${PB1} let go`]);
  });

  it('stays while the canvas wires it: the solve is older than the wire', () => {
    const pill = wired();
    draw([pill.pad('PB0'), 'r2:1']);
    solve({ 'r2:1': 'n2' }, { n2: 3.3 });
    expect(pill.told()).toEqual([`${PB1} let go`]);
    solve({ [pill.pad('PB0')]: 'n2', 'r2:1': 'n2' }, { n2: 3.3 });
    expect(pill.told()).toEqual([`${PB0} high`]);
  });

  it('is not let go of when a part owns it, then or later', () => {
    const pill = wired();
    claimPartPin(pill.id, PB0, 'dht');
    pill.sim.ownsPin = (pin: number) => pin === PB1;
    draw();
    solve({});
    releasePartPins('dht');
    pill.sim.ownsPin = () => false;
    solve({});
    expect(pill.told()).toEqual([]);
  });

  it('is left to the sketch while it drives the pad, and let go of when it reads it again', () => {
    const pill = wired();
    const pins = getBoardPinManager(pill.id)!;
    pins.triggerPinChange(PB0, true, 'mcu');
    draw();
    solve({});
    expect(pill.told()).toEqual([`${PB1} let go`]);
    pins.setPinDirection(PB0, 0);
    solve({});
    expect(pill.told()).toEqual([`${PB0} let go`]);
  });

  it('is let go of after a Run or any other change of the boards', () => {
    const pill = wired();
    useSimulatorStore.setState({ boards: [...store().boards] });
    pill.told();
    draw();
    solve({});
    expect(pill.told()).toEqual([`${PB0} let go`, `${PB1} let go`]);
  });

  it('reads LOW on a wire to ground, which has no voltage of its own in a solve', () => {
    const pill = place();
    cleanups.push(connectDigitalInputsToMcu());
    solve({ [pill.pad('PB0')]: '0', [pill.pad('GND')]: '0' });
    expect(pill.told()).toEqual([`${PB0} low`]);
  });

  it('is left to the bus that drives it, and told again of the circuit after', () => {
    const pill = wired();
    const bus = vi.spyOn(busRegistry, 'padDriver').mockImplementation((_board, pin) => (pin === PB0 ? 'uno' : null));
    const nets = { [pill.pad('PB0')]: 'n1', 'r1:1': 'n1', [pill.pad('PB1')]: 'n2', 'r2:1': 'n2' };
    solve(nets, { n1: 3.3, n2: 0 });
    expect(pill.told()).toEqual([`${PB1} low`]);
    solve(nets, { n1: 0, n2: 0 });
    expect(pill.told()).toEqual([]);
    bus.mockReturnValue(null);
    solve(nets, { n1: 0, n2: 0 });
    expect(pill.told()).toEqual([`${PB0} low`]);
  });

  it('is nothing to a simulator that has no way to let go', () => {
    const pill = wired();
    pill.sim.releasePinState = undefined;
    draw();
    expect(() => solve({})).not.toThrow();
    expect(pill.told()).toEqual([]);
  });
});

/** A signal that repeats on `net`. */
const repeating = (net: string, volts: number[]): TimeWaveforms => ({
  time: volts.map((_, i) => i * 0.005),
  nodes: new Map([[net, volts]]),
  branches: new Map(),
});

describe('an ADC input', () => {
  function wired() {
    const pill = place();
    cleanups.push(connectAnalogInputsToMcu());
    put({ pot: 'potentiometer' });
    draw([pill.pad('PA0'), 'pot:SIG']);
    solve({ [pill.pad('PA0')]: 'n1', 'pot:SIG': 'n1' }, { n1: 1.65 });
    expect(pill.told()).toEqual(['0 at 1.65 V']);
    return pill;
  }

  it('has no voltage once its wire is moved to another pad', () => {
    const pill = wired();
    draw([pill.pad('PA1'), 'pot:SIG']);
    solve({ [pill.pad('PA1')]: 'n1', 'pot:SIG': 'n1' }, { n1: 1.65 });
    expect(pill.told()).toEqual(['1 at 1.65 V', '0 at no voltage']);
    expect(solveFeedsAdcPad(pill.sim, 0)).toBe(false);
    solve({ [pill.pad('PA1')]: 'n1', 'pot:SIG': 'n1' }, { n1: 1.65 });
    expect(pill.told()).toEqual(['1 at 1.65 V']);
  });

  it('loses a signal that repeats with it', () => {
    const pill = wired();
    const nets = { [pill.pad('PA0')]: 'n1', 'pot:SIG': 'n1' };
    solve(nets, { n1: 1 }, { timeWaveforms: repeating('n1', [1, 2, 1]) });
    expect(pill.told()).toEqual(['0 at 1 V', '0 wave of 3']);
    draw();
    solve({ 'pot:SIG': 'n1' }, { n1: 1 }, { timeWaveforms: repeating('n1', [1, 2, 1]) });
    expect(pill.told().sort()).toEqual(['0 at no voltage', '0 wave of 0']);
  });

  it('keeps what a part without a model wrote, and goes with the wire', () => {
    const pill = wired();
    put({ stick: 'analog-joystick' });
    draw([pill.pad('PA0'), 'stick:VERT']);
    solve({ [pill.pad('PA0')]: LOOSE, 'stick:VERT': LOOSE });
    expect(pill.told()).toEqual([]);
    draw();
    solve({});
    expect(pill.told()).toEqual(['0 at no voltage']);
  });

  it.each([
    ['a part owns it', (id: string) => claimPartPin(id, 0, 'pulse'), {}],
    ['the solve has no voltages', () => {}, { nodeVoltages: {} }],
  ])('keeps its voltage when %s', (_why, before, more) => {
    const pill = wired();
    before(pill.id);
    draw();
    solve({}, {}, more);
    expect(pill.told()).toEqual([]);
  });

  it('is at 0 V on a wire to ground', () => {
    const pill = wired();
    solve({ [pill.pad('PA0')]: '0', [pill.pad('GND')]: '0' });
    expect(pill.told()).toEqual(['0 at 0 V']);
  });
});

// ── What each simulator does when it is told ───────────────────────────────

const PIND = 0x29;
const DDRD = 0x2a;
const PORTD = 0x2b;

interface AvrInside {
  cpu: { data: Uint8Array; writeData(addr: number, value: number): void; readData(addr: number): number };
}

function bootUno() {
  const id = store().addBoard('arduino-uno', 0, 0);
  cleanups.push(() => store().removeBoard(id));
  const sim = getBoardSimulator(id) as unknown as AVRSimulator;
  sim.loadHex(':00000001FF\n');
  const { cpu } = sim as unknown as AvrInside;
  const analogRead = (channel: number): number => {
    cpu.writeData(0x7c, 0x40 | channel);
    cpu.writeData(0x7a, 0x80 | 0x40 | 0x07);
    for (let i = 0; i < 4000 && cpu.data[0x7a] & 0x40; i++) sim.step();
    return cpu.data[0x78] | (cpu.data[0x79] << 8);
  };
  return { id, cpu, analogRead, reads: (pin: number) => (cpu.readData(PIND) >> pin) & 1 };
}

const SIO_GPIO_IN = 0xd0000004;
const PADS_BANK0 = 0x4001c000;
const IE = 0x40;
const PUE = 0x08;
const PDE = 0x04;

function bootPico() {
  const id = store().addBoard('raspberry-pi-pico', 0, 0);
  cleanups.push(() => store().removeBoard(id));
  const sim = getBoardSimulator(id) as unknown as RP2040Simulator;
  sim.loadBinary('');
  const mcu = sim.getMCU()!;
  return {
    id,
    mcu,
    pull: (pin: number, bits: number) => mcu.writeUint32(PADS_BANK0 + 4 + 4 * pin, IE | bits),
    reads: (pin: number) => (mcu.readUint32(SIO_GPIO_IN) >>> pin) & 1,
  };
}

describe('on the simulators', () => {
  it('an Uno input goes back to its pull-up, one without it floats where it was', () => {
    const uno = bootUno();
    cleanups.push(connectDigitalInputsToMcu());
    uno.cpu.writeData(DDRD, 1 << 5);
    uno.cpu.writeData(PORTD, 1 << 2);
    const nets = { [`${uno.id}:2`]: '0', [`${uno.id}:3`]: 'vcc_rail', [`${uno.id}:4`]: '0', [`${uno.id}:5`]: '0' };
    solve(nets, {}, { nodeVoltages: { vcc_rail: 5 } });
    expect([2, 3, 4, 5].map(uno.reads)).toEqual([0, 1, 0, 0]);
    solve({});
    expect([2, 3, 4, 5].map(uno.reads)).toEqual([1, 1, 0, 0]);
    expect(getBoardPinManager(uno.id)!.getPinState(2)).toBe(true);
  });

  it('an Uno ADC pad reads 0 once nothing feeds it', () => {
    const uno = bootUno();
    cleanups.push(connectAnalogInputsToMcu());
    solve({ [`${uno.id}:A0`]: 'n1' }, { n1: 2.5 });
    expect(uno.analogRead(0)).toBe(512);
    solve({ [`${uno.id}:A1`]: 'n1' }, { n1: 2.5 });
    expect([uno.analogRead(0), uno.analogRead(1)]).toEqual([0, 512]);
  });

  it('a Pico input goes back to its pull, and its ADC pad to what a new chip has', () => {
    const pico = bootPico();
    cleanups.push(connectDigitalInputsToMcu(), connectAnalogInputsToMcu());
    pico.pull(2, PUE);
    pico.pull(3, PDE);
    const fresh = [...pico.mcu.adc.channelValues];
    solve({ [`${pico.id}:GP2`]: '0', [`${pico.id}:GP3`]: 'vcc_rail', [`${pico.id}:GP26`]: 'n1' }, { n1: 0.33 });
    expect([2, 3].map(pico.reads)).toEqual([0, 1]);
    expect(pico.mcu.adc.channelValues[0]).toBe(410);
    solve({});
    expect([2, 3].map(pico.reads)).toEqual([1, 0]);
    expect(pico.mcu.adc.channelValues).toEqual(fresh);
  });

  it('a conversion follows the wire while the store holds a signal that repeats', () => {
    const uno = bootUno();
    cleanups.push(connectAnalogInputsToMcu());
    const wave = { timeWaveforms: repeating('n1', [2.5, 2.5, 2.5]) };
    solve({ [`${uno.id}:A0`]: 'n1' }, { n1: 2.5 }, wave);
    expect(uno.analogRead(0)).toBe(512);
    solve({ [`${uno.id}:A1`]: 'n1' }, { n1: 2.5 }, wave);
    expect([uno.analogRead(0), uno.analogRead(1)]).toEqual([0, 512]);
  });
});

describe('through a bridge', () => {
  /** An engine in the tab, which reads its own pads. */
  function shimmed() {
    const said: unknown[][] = [];
    const say =
      (name: string) =>
      (...args: unknown[]) =>
        void said.push([name, ...args]);
    const pins = new PinManager();
    const bridge = {
      boardId: 'b',
      boardKind: 'stm32-bluepill',
      sendPinEvent: say('sendPinEvent'),
      releasePinEvent: say('releasePinEvent'),
      clearAdc: say('clearAdc'),
      ownsSensorPin: () => false,
      adcChannelForGpio: (pin: number) => (pin < 8 ? pin : -1),
    };
    const shim = new Esp32BridgeShim(bridge as never, pins);
    const scope: Array<[number, boolean]> = [];
    shim.onPinChangeWithTime = (pin, level) => scope.push([pin, level]);
    return { shim, pins, said, scope };
  }

  it('the engine is told, with the level of the pull the sketch set, and the scope sees it', () => {
    const { shim, pins, said, scope } = shimmed();
    pins.setPinPull(PB0, 1);
    pins.setPinPull(PB1, 2);
    shim.setPinState(PB0, false);
    shim.releasePinState(PB0);
    shim.releasePinState(PB1);
    shim.releasePinState(5);
    expect(said).toEqual([
      ['sendPinEvent', PB0, false],
      ['releasePinEvent', PB0, true],
      ['releasePinEvent', PB1, false],
      ['releasePinEvent', 5, undefined],
    ]);
    expect(scope).toEqual([[PB0, false], [PB0, true], [PB1, false]]);
    expect(pins.getPinState(PB0)).toBe(true);
    expect(pins.getOutputPins().size).toBe(0);
  });

  it('the voltage goes by its channel, and a pad with none is no ADC input', () => {
    const { shim, said } = shimmed();
    shim.clearAdcVoltage(3);
    shim.clearAdcVoltage(20);
    expect(said).toEqual([['clearAdc', 3]]);
  });

  it.each([
    ['esp32', 'esp32_gpio_in', getEsp32Bridge, 4, 5],
    ['stm32-bluepill', 'stm32_gpio_in', getStm32Bridge, PB0, PB1],
  ])('the backend worker of an %s, which has no pulls, gets the level of the pull', (kind, type, bridgeOf, up, floating) => {
    const id = store().addBoard(kind as BoardKind, 0, 0);
    cleanups.push(() => store().removeBoard(id));
    const sent: unknown[] = [];
    (bridgeOf(id) as unknown as { _send: (m: unknown) => void })._send = (m) => sent.push(m);
    getBoardPinManager(id)!.setPinPull(up, 1);
    const sim = getBoardSimulator(id) as unknown as { releasePinState(pin: number): void };
    sim.releasePinState(up);
    sim.releasePinState(floating);
    expect(sent).toEqual([{ type, data: { pin: up, state: 1 } }]);
  });

  it('and 0 V on the channel, whose signal stops', () => {
    const id = store().addBoard('esp32', 0, 0);
    cleanups.push(() => store().removeBoard(id));
    const sent: Array<{ type: string; data: Record<string, unknown> }> = [];
    (getEsp32Bridge(id) as unknown as { _send: (m: never) => void })._send = (m) => sent.push(m);
    (getBoardSimulator(id) as unknown as Esp32BridgeShim).clearAdcVoltage(34);
    expect(sent).toEqual([
      { type: 'esp32_adc_waveform', data: { channel: 6, samples_u12_b64: '', period_ns: 0 } },
      { type: 'esp32_adc_set', data: { channel: 6, millivolts: 0 } },
    ]);
  });
});
