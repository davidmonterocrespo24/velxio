/**
 * Each board's regulator makes its own supply: 3.3 V on an STM32's 3V3 and
 * 5 V on an Uno's 5V, and two boards on a canvas share the wires between them
 * and nothing else. The netlist put every board's logic supply on one net at
 * the first board's voltage, so beside an Uno placed first a Blue Pill's 3V3
 * was 5 V, and an Uno placed second had 3.3 V on its 5V pin.
 */
import { describe, it, expect } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { boardPadVolts } from '../simulation/customChips/chipRailPads';
import { auxRailNetVolts, railVolts } from '../simulation/spice/boardPinGroups';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import type { PinSourceState } from '../simulation/spice/types';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import { solveInput } from './helpers/solveInput';

type Part = { id: string; metadataId: string; properties: Record<string, unknown> };
type Board = [id: string, kind: string, pins?: Record<string, PinSourceState>];
const UNO: Board = ['uno', 'arduino-uno'];
const PILL: Board = ['pill', 'stm32-bluepill'];
const resistor = (id: string, ohms: number): Part => ({ id, metadataId: 'resistor', properties: { value: String(ohms) } });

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

const overVoltage = async (...args: Parameters<typeof inputOf>) => {
  const { errors, warnings } = await verifyCircuit(inputOf(...args));
  expect(errors).toEqual([]);
  return warnings.filter((w) => w.code === 'over-voltage').map((w) => w.message);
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
    const pull: PinSourceState = { type: 'input', pull: 1 };
    const pins: Record<string, Record<string, PinSourceState>> = { uno: { '2': pull }, pill: { PB0: pull } };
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

  it('a 5 V relay on the 5V pin has the voltage its coil needs', async () => {
    const relay: Part = { id: 'k', metadataId: 'relay', properties: { coil_voltage: 5 } };
    const { warnings } = await verifyCircuit(
      inputOf(boards, [relay], ['uno:GND.1 pill:GND', 'uno:5V k:COIL+', 'k:COIL- uno:GND.1']),
    );
    expect(warnings.filter((w) => w.code === 'voltage-mismatch')).toEqual([]);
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
