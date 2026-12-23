/**
 * Each board's regulator makes its own supply: 3.3 V on an STM32's 3V3 and
 * 5 V on an Uno's 5V, and two boards on a canvas share the wires between them
 * and nothing else. The netlist put every board's logic supply on one net at
 * the first board's voltage, so beside an Uno placed first a Blue Pill's 3V3
 * was 5 V, and an Uno placed second had 3.3 V on its 5V pin.
 */
import { describe, it, expect } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { boardPadVolts, railLevelOfPad } from '../simulation/customChips/chipRailPads';
import { getBoardLogicFamily } from '../simulation/LogicFamilies';
import { BOARD_PIN_GROUPS, auxRailNetVolts, boardPinGroupFor, railVolts } from '../simulation/spice/boardPinGroups';
import { collectPinStates } from '../simulation/spice/collectPinStates';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import type { PinSourceState } from '../simulation/spice/types';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import { solvedGpioOverVoltages } from '../simulation/verify/gpioOverVoltage';
import { getBoardPinManager, useSimulatorStore } from '../store/useSimulatorStore';
import type { BoardKind } from '../types/board';
import { solveInput } from './helpers/solveInput';

type Part = { id: string; metadataId: string; properties: Record<string, unknown> };
type Board = [id: string, kind: string, pins?: Record<string, PinSourceState>];
const UNO: Board = ['uno', 'arduino-uno'];
const PILL: Board = ['pill', 'stm32-bluepill'];
const PULL_UP: PinSourceState = { type: 'input', pull: 1 };
const resistor = (id: string, ohms: number): Part => ({ id, metadataId: 'resistor', properties: { value: String(ohms) } });
const relay5V: Part = { id: 'k', metadataId: 'relay', properties: { coil_voltage: 5 } };
/** Each list of boards as it is, and with the last one placed first. */
const bothOrders = (...boards: Board[]): Array<[string, Board[]]> => [
  [`${boards[0]![0]} first`, boards],
  [`${boards.at(-1)![0]} first`, [...boards].reverse()],
];

function inputOf(boards: Board[], parts: Part[], wires: string[]) {
  return {
    ...buildInputFromStore({
      components: parts,
      wires: wires.map((w, i) => {
        const [start, end] = w.split(' ').map((s) => ({ componentId: s.split(':')[0]!, pinName: s.split(':')[1]! }));
        return { id: `w${i}`, start, end };
      }) as never,
      boards: boards.map(([id, boardKind, pinStates = {}]) => ({ id, boardKind: boardKind as never, pinStates })),
    }),
    analysis: { kind: 'op' as const },
  };
}

async function volts(...args: Parameters<typeof inputOf>) {
  const input = inputOf(...args);
  const { pinNetMap } = buildNetlist(input);
  const { nodeVoltages } = await solveInput(input);
  return (pin: string) => nodeVoltages[pinNetMap.get(pin)!]!;
}

const warningsOf = async (code: string, ...args: Parameters<typeof inputOf>) => {
  const { errors, warnings } = await verifyCircuit(inputOf(...args));
  expect(errors).toEqual([]);
  return warnings.filter((w) => w.code === code).map((w) => w.message);
};
const overVoltage = (...args: Parameters<typeof inputOf>) => warningsOf('over-voltage', ...args);
/** What the running simulation says of the same circuit. */
const overVoltageRunning = async (...args: Parameters<typeof inputOf>) => {
  const input = inputOf(...args);
  const { nodeVoltages, pinNetMap } = await solveInput(input);
  return solvedGpioOverVoltages(input.boards as never, nodeVoltages, pinNetMap).map((f) => f.message);
};

const BOTH_ORDERS: Array<[string, Board[]]> = [
  ['the Uno first', [UNO, PILL]],
  ['the Blue Pill first', [PILL, UNO]],
];

describe.each(BOTH_ORDERS)('an Uno and a Blue Pill, %s', (_name, boards) => {
  const LOADS = [resistor('r1', 1000), resistor('r2', 1000), resistor('r3', 1000)];

  it('5 V on the one, 3.3 V on the other', async () => {
    const at = await volts(boards, LOADS, [
      'uno:GND.1 pill:GND',
      'uno:5V r1:1',
      'r1:2 uno:GND.1',
      'pill:3V3 r2:1',
      'r2:2 r3:1',
      'r3:2 pill:GND',
    ]);
    expect(at('uno:5V')).toBeCloseTo(5, 6);
    expect(at('pill:3V3')).toBeCloseTo(3.3, 6);
    expect(at('r2:2')).toBeCloseTo(1.65, 6);
  });

  it("each board's internal pull-ups go to its own supply, with no supply pad wired", async () => {
    const pins: Record<string, Record<string, PinSourceState>> = { uno: { '2': PULL_UP }, pill: { PB0: PULL_UP } };
    const at = await volts(
      boards.map(([id, kind]): Board => [id, kind, pins[id]]),
      [resistor('r1', 1e9), resistor('r2', 1e9)],
      ['uno:GND.1 pill:GND', 'uno:2 r1:1', 'r1:2 uno:GND.1', 'pill:PB0 r2:1', 'r2:2 pill:GND'],
    );
    expect(at('uno:2')).toBeCloseTo(5, 2);
    expect(at('pill:PB0')).toBeCloseTo(3.3, 2);
  });

  it('supplies of one voltage wired together are one net, with nothing to report', async () => {
    const wires = ['uno:GND.1 pill:GND', 'uno:5V pill:5V', 'uno:3.3V pill:3V3', 'pill:5V r1:1', 'pill:3V3 r2:1', 'r1:2 pill:GND', 'r2:2 pill:GND'];
    const at = await volts(boards, LOADS, wires);
    expect(at('uno:5V')).toBeCloseTo(5, 6);
    expect(at('uno:3.3V')).toBeCloseTo(3.3, 6);
    expect(await overVoltage(boards, LOADS, wires)).toEqual([]);
  });

  it("the Uno's 5V on the Blue Pill's 3V3 is 5 V on the chip, and the check says so", async () => {
    const wires = ['uno:GND.1 pill:GND', 'uno:5V r1:1', 'r1:1 pill:3V3', 'r1:2 pill:GND'];
    expect((await volts(boards, LOADS, wires))('pill:3V3')).toBeCloseTo(5, 6);
    expect(await overVoltage(boards, LOADS, wires)).toEqual([
      "STM32 Blue Pill pill has uno's 5V pin (5.0 V) wired to its 3V3 pin, above its 4.0 V maximum. " +
        'Real hardware would likely be damaged. Wire together only supply pins of the same voltage.',
    ]);
  });

  it("a 5 V relay has the voltage its coil needs on the Uno's 5V, and not on its 3.3V", async () => {
    const on = (pad: string) =>
      warningsOf('voltage-mismatch', boards, [relay5V], ['uno:GND.1 pill:GND', `uno:${pad} k:COIL+`, 'k:COIL- uno:GND.1']);
    expect(await on('5V')).toEqual([]);
    expect(await on('3.3V')).toEqual([expect.stringContaining('fed from a 3.3 V supply')]);
  });
});

/**
 * An ATtiny85 is a bare chip: its VCC takes the supply in and makes none. The
 * netlist runs it at 5 V where nothing feeds it, and that 5 V was a supply
 * like an Uno's: on a 3.3 V board's 3V3 pin it won, and lifted the whole net.
 */
describe.each(bothOrders(['esp', 'esp32'], ['tiny', 'attiny85', { PB1: PULL_UP }]))('an ATtiny85 on the 3V3 of an ESP32, %s', (_name, boards) => {
  const PARTS = [resistor('r1', 1000), resistor('r2', 1000), resistor('r3', 1e9)];
  const WIRES = ['esp:GND tiny:GND', 'esp:3V3 tiny:VCC', 'esp:3V3 r1:1', 'r1:2 r2:1', 'r2:2 esp:GND', 'r1:2 esp:34'];

  it('runs from it: 3.3 V on the net, and nothing to report', async () => {
    const at = await volts(boards, PARTS, WIRES);
    expect(at('esp:3V3')).toBeCloseTo(3.3, 6);
    expect(at('tiny:VCC')).toBeCloseTo(3.3, 6);
    expect(at('esp:34')).toBeCloseTo(1.65, 6);
    expect(await overVoltage(boards, PARTS, WIRES)).toEqual([]);
  });

  it('a GPIO strapped to that net is on 3.3 V too', async () => {
    expect(await overVoltage(boards, PARTS, [...WIRES, 'esp:3V3 esp:4'])).toEqual([]);
  });

  it('its internal pull-ups go to the supply it runs from', async () => {
    const at = await volts(boards, PARTS, [...WIRES, 'tiny:PB1 r3:1', 'r3:2 esp:GND']);
    expect(at('tiny:PB1')).toBeCloseTo(3.3, 2);
  });

  it('through an ammeter or a switch it is fed from there as well', async () => {
    const through = async (part: Part, from: string, to: string, pad = '3V3') =>
      (await volts(boards, [part, resistor('r1', 1000)], [
        'esp:GND tiny:GND', `esp:${pad} ${from}`, `${to} tiny:VCC`, 'tiny:VCC r1:1', 'r1:2 tiny:GND',
      ]))('tiny:VCC');
    const meter: Part = { id: 'm', metadataId: 'instr-ammeter', properties: {} };
    expect(await through(meter, 'm:A+', 'm:A-')).toBeCloseTo(3.3, 3);
    expect(await through(meter, 'm:A+', 'm:A-', '5V')).toBeCloseTo(5, 3);
    const slide = (value: number): Part => ({ id: 's', metadataId: 'slide-switch', properties: { value } });
    expect(await through(slide(0), 's:1', 's:2')).toBeCloseTo(3.3, 3);
    expect(await through(slide(1), 's:1', 's:2')).toBeCloseTo(0, 3);
  });

  it('a 5 V relay on that net is short of its voltage', async () => {
    expect(await warningsOf('voltage-mismatch', boards, [...PARTS, relay5V], [...WIRES, 'esp:3V3 k:COIL+', 'k:COIL- esp:GND'])).toHaveLength(1);
  });

  it('a chip pad strapped to that net reads high before the first solve', () => {
    const state = {
      boards: boards.map(([id, boardKind]) => ({ id, boardKind })),
      components: [{ id: 'chip', metadataId: 'custom-chip', properties: {} }],
      wires: ['chip:A esp:3V3', 'chip:A tiny:VCC'].map((w, i) => {
        const [start, end] = w.split(' ').map((e) => ({ componentId: e.split(':')[0]!, pinName: e.split(':')[1]! }));
        return { id: `w${i}`, start, end };
      }),
    } as never;
    expect(railLevelOfPad(state, 'chip', 'A')).toBe(true);
  });
});

it("an ATtiny85 with nothing but parts on its VCC, or on an Uno's 5V, is at 5 V", async () => {
  const load = ['tiny:VCC r1:1', 'r1:2 tiny:GND'];
  expect((await volts([['tiny', 'attiny85']], [resistor('r1', 1000)], load))('tiny:VCC')).toBeCloseTo(5, 6);
  const boards: Board[] = [['esp', 'esp32'], ['tiny', 'attiny85'], UNO];
  const wires = [...load, 'uno:5V tiny:VCC', 'uno:GND.1 tiny:GND'];
  expect((await volts(boards, [resistor('r1', 1000)], wires))('tiny:VCC')).toBeCloseTo(5, 6);
  expect(await overVoltage(boards, [resistor('r1', 1000)], wires)).toEqual([]);
});

/**
 * A Raspberry Pi runs from 5 V and its GPIO header is 3.3 V: the pins, the
 * pulls and the 3V3 pads. Its group had the 5 V as the board's logic supply,
 * so a pin driven HIGH and a pull-up put 5 V on an ESP32's input.
 */
const PI_WIRES = ['pi:GND esp:GND', 'pi:GPIO17 esp:4', 'pi:GPIO2 esp:21'];
const piAndEsp = (pi: Record<string, PinSourceState>, esp: Record<string, PinSourceState> = {}) =>
  bothOrders(['esp', 'esp32', esp], ['pi', 'raspberry-pi-4', pi]);

describe.each([0, 1])('a Raspberry Pi wired to an ESP32 (order %i)', (order) => {
  it('its pull-ups and the ESP32 ones hold a line at 3.3 V', async () => {
    const boards = piAndEsp({ GPIO17: PULL_UP, GPIO2: PULL_UP }, { '21': PULL_UP })[order]![1];
    const at = await volts(boards, [resistor('r1', 1e9)], [...PI_WIRES, 'pi:GPIO17 r1:1', 'r1:2 pi:GND']);
    expect(at('esp:4')).toBeCloseTo(3.3, 2);
    expect(at('esp:21')).toBeCloseTo(3.3, 2);
    expect(await overVoltageRunning(boards, [], PI_WIRES)).toEqual([]);
  });

  it('a pin it drives HIGH puts 3.3 V on the other board, on the canvas that runs', async () => {
    useSimulatorStore.getState().addBoard('raspberry-pi-4' as BoardKind, 0, 0, 'pi');
    getBoardPinManager('pi')!.triggerPinChange(17, true, 'mcu');
    const pins = collectPinStates('pi', 'raspberry-pi-4' as BoardKind, [
      { start: { componentId: 'pi', pinName: 'GPIO17' }, end: { componentId: 'esp', pinName: '4' } },
    ]);
    useSimulatorStore.getState().removeBoard('pi');
    const boards = piAndEsp(pins)[order]![1];
    expect((await volts(boards, [], PI_WIRES))('esp:4')).toBeCloseTo(3.3, 6);
    expect(await overVoltageRunning(boards, [], PI_WIRES)).toEqual([]);
  });

  it('its 5V and 3V3 pads carry what they say', async () => {
    const boards = piAndEsp({})[order]![1];
    const at = await volts(boards, [resistor('r1', 1000), resistor('r2', 1000)], [
      ...PI_WIRES, 'pi:5V r1:1', 'r1:2 pi:GND', 'pi:3V3 r2:1', 'r2:2 pi:GND',
    ]);
    expect(at('pi:5V')).toBeCloseTo(5, 6);
    expect(at('pi:3V3')).toBeCloseTo(3.3, 6);
  });
});

it('a bench supply on the 5V pad of a Raspberry Pi powers it, as on any 3.3 V board', async () => {
  const psu: Part = { id: 'psu', metadataId: 'power-supply', properties: { voltage: 5.1, currentLimit: 3 } };
  const { errors, warnings } = await verifyCircuit(
    inputOf([['pi', 'raspberry-pi-4']], [psu], ['psu:+ pi:5V', 'psu:- pi:GND']),
  );
  expect([...errors, ...warnings].map((w) => w.message)).toEqual([]);
});

/**
 * The STM32F4 Discovery's 3.3 V regulator feeds the chip through a diode: "the
 * 5V and 3V pins deliver a 5 V or 3 V power supply" (UM1472 rev 9, 7.4).
 */
describe.each(bothOrders(PILL, ['disco', 'stm32-f4-discovery', { PD1: PULL_UP }]))('an STM32F4 Discovery beside a Blue Pill, %s', (_name, boards) => {
  const LOADS = [resistor('r1', 1000), resistor('r2', 1000), resistor('r3', 1e9)];

  it('has 3.0 V on its 3V pads and its pull-ups, and the Blue Pill its own 3.3 V', async () => {
    const at = await volts(boards, LOADS, [
      'disco:GND pill:GND', 'disco:3V3 r1:1', 'r1:2 disco:GND', 'pill:3V3 r2:1', 'r2:2 pill:GND', 'disco:PD1 r3:1', 'r3:2 disco:GND',
    ]);
    expect(at('disco:3V3')).toBeCloseTo(3, 6);
    expect(at('disco:PD1')).toBeCloseTo(3, 2);
    expect(at('pill:3V3')).toBeCloseTo(3.3, 6);
  });

  it("takes the Blue Pill's 3.3 V on that pad, with nothing to report", async () => {
    const wires = ['disco:GND pill:GND', 'disco:3V3 pill:3V3', 'pill:3V3 r1:1', 'r1:2 pill:GND'];
    expect((await volts(boards, LOADS, wires))('disco:3V3')).toBeCloseTo(3.3, 6);
    expect(await overVoltage(boards, LOADS, wires)).toEqual([]);
  });
});

it('a pin an STM32F4 Discovery drives HIGH is at 3.0 V', async () => {
  useSimulatorStore.getState().addBoard('stm32-f4-discovery' as BoardKind, 0, 0, 'disco');
  getBoardPinManager('disco')!.triggerPinChange(48, true, 'mcu'); // PD0
  const pins = collectPinStates('disco', 'stm32-f4-discovery' as BoardKind, [
    { start: { componentId: 'disco', pinName: 'PD0' }, end: { componentId: 'r1', pinName: '1' } },
  ]);
  useSimulatorStore.getState().removeBoard('disco');
  const at = await volts([['disco', 'stm32-f4-discovery', pins]], [resistor('r1', 1e6)], ['disco:PD0 r1:1', 'r1:2 disco:GND']);
  expect(at('disco:PD0')).toBeCloseTo(3, 3);
});

it.each(Object.keys(BOARD_PIN_GROUPS).filter((kind) => kind !== 'default'))('%s drives its pins at the voltage of its logic supply', (kind) => {
  // The Discovery's 3.0 V is at the low end of the 3.3 V family's supply, 3.0 V to 3.6 V.
  expect(boardPinGroupFor(kind).vcc).toBe(kind === 'stm32-f4-discovery' ? 3 : getBoardLogicFamily(kind).vcc);
});

/** A pad the group leaves out is on no rail: 0 V, or the first board's rail where a part's VCC pin is wired to it. */
describe.each([
  ['arduino-mega', ['5V', '5V.1', '5V.2', 'IOREF']],
  ['arduino-nano', ['5V', '5V.2']],
  ['arduino-uno', ['5V', 'IOREF']],
])('the 5 V pads of an %s', (kind, pads) => {
  it.each(pads)('%s feeds a load, and a part beside an ESP32 placed first', async (pad) => {
    const load = [`b:${pad} r:1`, 'r:2 b:GND.1'];
    expect((await volts([['b', kind]], [resistor('r', 1000)], load))(`b:${pad}`)).toBeCloseTo(5, 6);
    const pot: Part = { id: 'pot', metadataId: 'potentiometer', properties: { value: 512 } };
    const wires = ['esp:GND b:GND.1', `b:${pad} pot:VCC`, 'pot:GND b:GND.1', 'pot:SIG b:A0'];
    expect((await volts([['esp', 'esp32'], ['b', kind]], [pot], wires))('pot:VCC')).toBeCloseTo(5, 6);
  });
});

describe('one board, or several of one voltage', () => {
  const deck = (boards: Board[]) => {
    const [[id]] = boards as [Board];
    return buildNetlist(inputOf(boards, [resistor('r', 1000)], [`${id}:3V3 r:1`, `r:2 ${id}:GND`])).netlist;
  };

  it('share the one main supply, as ever', () => {
    expect(deck([PILL])).toMatch(/^V_VCC_RAIL vcc_rail 0 DC 3\.3$/m);
    expect(deck([PILL, ['two', 'stm32-blackpill']])).not.toContain('aux_rail_3v3');
    expect(deck([PILL, ['two', 'stm32-blackpill']]).match(/^V_/gm)).toHaveLength(2); // 3.3 V and 5 V
  });

  it("a board's own 5V on its 3V3 is named", async () => {
    const wires = ['pill:5V pill:3V3', 'pill:3V3 r:1', 'r:2 pill:GND'];
    expect((await overVoltage([PILL], [resistor('r', 1000)], wires))[0]).toContain(
      'STM32 Blue Pill pill has its own 5V pin (5.0 V) wired to its 3V3 pin, above its 4.0 V maximum',
    );
    expect((await volts([UNO], [resistor('r', 1000)], ['uno:5V uno:3.3V', 'uno:3.3V r:1', 'r:2 uno:GND.1']))('uno:3.3V')).toBeCloseTo(5, 6);
  });

  it('on a board with no ratings too, against the voltage the pad carries', async () => {
    const wires = ['uno:GND.1 b:GND', 'uno:5V b:3V3', 'b:3V3 r:1', 'r:2 b:GND'];
    expect(await overVoltage([UNO, ['b', 'esp32-devkit-c-v4']], [resistor('r', 1000)], wires)).toEqual([
      "ESP32 DevKit C V4 b has uno's 5V pin (5.0 V) wired to its 3V3 pin, a 3.3 V supply. " +
        'Real hardware would likely be damaged. Wire together only supply pins of the same voltage.',
    ]);
    const same = ['uno:GND.1 b:GND', 'uno:5V b:5V', 'uno:3.3V b:3V3', 'b:5V r:1', 'r:2 b:GND'];
    expect(await overVoltage([UNO, ['b', 'esp32-devkit-c-v4']], [resistor('r', 1000)], same)).toEqual([]);
  });

  it("a Nano's 3.3V pad has its rating", async () => {
    const wires = ['n:5V n:3.3V', 'n:3.3V r:1', 'r:2 n:GND.1'];
    expect((await overVoltage([['n', 'arduino-nano']], [resistor('r', 1000)], wires))[0]).toContain('its 3.3V pin, above its 3.6 V maximum');
  });
});

it("the level a chip's pad has before the first solve is its own board's supply", () => {
  const state = { boards: [{ id: 'uno', boardKind: 'arduino-uno' }, { id: 'pill', boardKind: 'stm32-bluepill' }] } as never;
  expect(boardPadVolts(state, 'uno', '5V')).toBe(5);
  expect(boardPadVolts(state, 'pill', '3V3')).toBe(3.3);
  expect(boardPadVolts(state, 'pill', '5V')).toBe(5);
});

it("a rail's name spells its volts", () => {
  expect(auxRailNetVolts('aux_rail_3v3_stm32_bluepill_2')).toBe(3.3);
  expect(auxRailNetVolts('aux_rail_5')).toBe(5);
  expect(auxRailNetVolts('vcc_rail')).toBeUndefined();
  expect(railVolts('3v3_stm32_bluepill_2')).toBe('3.3 V');
  expect(railVolts('5')).toBe('5 V');
});
