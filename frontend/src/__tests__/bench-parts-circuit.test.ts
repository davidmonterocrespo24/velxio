/**
 * A buzzer, a 7-segment display and a DIP switch are circuit on a canvas
 * with no board.
 *
 * With a board they follow its pins from their own part logic and are not in
 * the netlist. With none, nothing drove them: a buzzer across a battery was
 * silent, a display behind a row of switches was dark, a DIP switch closed
 * nothing (38, 7 and 5 saved board-less circuits, 2026-12-11). There the
 * netlist holds them (BENCH_MAPPERS): these solve the decks with ngspice and
 * read the currents the parts read.
 */
import { describe, it, expect } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { isBenchMapped, isSpiceMapped } from '../simulation/spice/componentToSpice';
import {
  BUZZER_RATED_A,
  BUZZER_RATED_V,
  BUZZER_SOUND_A,
  SEGMENT_LIT_A,
  sevenSegmentColonSource,
  sevenSegmentSenseKey,
} from '../simulation/benchParts';
import { branchKey } from '../simulation/spice/branchKey';
import { registerChipLikePads } from '../simulation/customChips/chipLikePads';
import { runNetlist } from './helpers/testSolver';
import type { BuildNetlistInput } from '../simulation/spice/types';
import { exampleIsBoardless, exampleToBuildNetlistInput } from '../utils/exampleToBuildNetlistInput';
import type { ExampleProject } from '../data/examples';

type End = [string, string];
type Part = BuildNetlistInput['components'][number];

const UNO: BuildNetlistInput['boards'] = [{ id: 'uno', vcc: 5, pins: {}, groundPinNames: ['GND'], vccPinNames: ['5V'] }];

function deck(parts: Part[], links: Array<[End, End]>, boards: BuildNetlistInput['boards'] = []): BuildNetlistInput {
  return {
    components: parts,
    wires: links.map(([a, b], i) => ({
      id: `w${i}`,
      start: { componentId: a[0], pinName: a[1] },
      end: { componentId: b[0], pinName: b[1] },
    })),
    boards,
    analysis: { kind: 'op' },
  };
}

const supply = (voltage: number): Part => ({
  id: 'psu',
  metadataId: 'power-supply',
  properties: { mode: 'dc', voltage, currentLimit: 1 },
});

async function amps(input: BuildNetlistInput, key: string): Promise<number> {
  const { netlist } = buildNetlist(input);
  const cooked = await runNetlist(netlist);
  return Math.abs(cooked.dcValue(`i(${key})`));
}

describe('buzzer with no board', () => {
  const across = (voltage: number, reversed = false) =>
    deck(
      [supply(voltage), { id: 'bz', metadataId: 'buzzer', properties: {} }],
      [
        [['psu', 'SIG'], ['bz', reversed ? '1' : '2']],
        [['bz', reversed ? '2' : '1'], ['psu', 'GND']],
      ],
    );

  it('draws its rated current at 5 V, which sounds it', { timeout: 60_000 }, async () => {
    const input = across(5);
    // The rated figure itself, written out in full: rounded to a tenth of an
    // ohm it left the current 6 uA short, and everything on a round figure
    // just under it.
    const ohms = BUZZER_RATED_V / BUZZER_RATED_A;
    const card = buildNetlist(input).netlist.split('\n').find((l) => l.startsWith('R_bz_bz '));
    expect(Number(card?.trim().split(/\s+/)[3])).toBe(ohms);
    // Solved, the bench supply's own 10 mOhm output is in series with it.
    const i = await amps(input, 'v_bz_sense');
    expect(Math.abs(i - BUZZER_RATED_V / (ohms + 0.01))).toBeLessThan(1e-7);
    expect(i).toBeGreaterThan(BUZZER_SOUND_A);
  });

  it('sounds at 3.3 V and at half its rated voltage, and not on one 1.5 V cell', { timeout: 60_000 }, async () => {
    expect(await amps(across(3.3), 'v_bz_sense')).toBeGreaterThan(BUZZER_SOUND_A);
    // Half the rated voltage (two in series on 5 V) is also what a drive
    // switched on half the time from 5 V averages to: clear of the threshold.
    expect(await amps(across(2.5), 'v_bz_sense')).toBeGreaterThan(BUZZER_SOUND_A * 1.2);
    expect(await amps(across(1.5), 'v_bz_sense')).toBeLessThan(BUZZER_SOUND_A * 0.9);
  });

  it('sounds the other way round too: it has no polarity', { timeout: 60_000 }, async () => {
    expect(await amps(across(5, true), 'v_bz_sense')).toBeGreaterThan(BUZZER_SOUND_A);
  });

  it('loads what feeds it: behind 1 kilohm it does not sound', { timeout: 60_000 }, async () => {
    const input = deck(
      [supply(5), { id: 'r', metadataId: 'resistor', properties: { value: '1000' } }, { id: 'bz', metadataId: 'buzzer', properties: {} }],
      [
        [['psu', 'SIG'], ['r', '1']],
        [['r', '2'], ['bz', '2']],
        [['bz', '1'], ['psu', 'GND']],
      ],
    );
    const i = await amps(input, 'v_bz_sense');
    expect(i).toBeGreaterThan(1e-3);
    expect(i).toBeLessThan(BUZZER_SOUND_A);
  });
});

describe('DIP switch with no board', () => {
  const through = (values: unknown, a = '1a', b = '1b') =>
    deck(
      [
        supply(5),
        { id: 'dip', metadataId: 'dip-switch-8', properties: values === undefined ? {} : { values } },
        { id: 'r', metadataId: 'resistor', properties: { value: '220' } },
        { id: 'led', metadataId: 'led', properties: { color: 'red' } },
      ],
      [
        [['psu', 'SIG'], ['dip', a]],
        [['dip', b], ['r', '1']],
        [['r', '2'], ['led', 'A']],
        [['led', 'C'], ['psu', 'GND']],
      ],
    );

  it('is open as placed', { timeout: 60_000 }, async () => {
    expect(await amps(through(undefined), 'v_led_sense')).toBeLessThan(1e-6);
  });

  it('closes the contact its value closes, and no other', { timeout: 60_000 }, async () => {
    expect(await amps(through([1, 0, 0, 0, 0, 0, 0, 0]), 'v_led_sense')).toBeGreaterThan(5e-3);
    expect(await amps(through([0, 1, 1, 1, 1, 1, 1, 1]), 'v_led_sense')).toBeLessThan(1e-6);
    expect(await amps(through([0, 0, 0, 1, 0, 0, 0, 0], '4a', '4b'), 'v_led_sense')).toBeGreaterThan(5e-3);
  });

  it('reads the value as a save holds it, and the pins in capitals', { timeout: 60_000 }, async () => {
    expect(await amps(through('1,0,0,0,0,0,0,0'), 'v_led_sense')).toBeGreaterThan(5e-3);
    expect(await amps(through('[0,0,1,0,0,0,0,0]', '3A', '3B'), 'v_led_sense')).toBeGreaterThan(5e-3);
  });
});

describe('7-segment display with no board', () => {
  const display = (properties: Record<string, unknown>, links: Array<[End, End]>) =>
    deck(
      [
        supply(5),
        { id: 'seg', metadataId: '7segment', properties },
        { id: 'r', metadataId: 'resistor', properties: { value: '220' } },
      ],
      links,
    );
  const read = async (input: BuildNetlistInput, digit: number, pin: 'A' | 'B') => {
    const { netlist } = buildNetlist(input);
    const cooked = await runNetlist(netlist);
    const key = sevenSegmentSenseKey('seg', digit, pin);
    return netlist.toLowerCase().includes(`${key} `) ? Math.abs(cooked.dcValue(`i(${key})`)) : 0;
  };

  it('a common cathode lights the segment fed through a resistor, and that one alone', { timeout: 60_000 }, async () => {
    const input = display({}, [
      [['psu', 'SIG'], ['r', '1']],
      [['r', '2'], ['seg', 'A']],
      [['seg', 'COM.1'], ['psu', 'GND']],
      [['seg', 'B'], ['psu', 'GND']],
    ]);
    expect(await read(input, 0, 'A')).toBeGreaterThan(5e-3);
    expect(await read(input, 0, 'B')).toBeLessThan(SEGMENT_LIT_A / 100);
  });

  it('its second common pin is the same common', { timeout: 60_000 }, async () => {
    const input = display({}, [
      [['psu', 'SIG'], ['r', '1']],
      [['r', '2'], ['seg', 'A']],
      [['seg', 'COM.2'], ['psu', 'GND']],
    ]);
    expect(await read(input, 0, 'A')).toBeGreaterThan(5e-3);
  });

  it('a common anode lights the segment pulled low, and is dark wired the cathode way', { timeout: 60_000 }, async () => {
    const sinking = display({ common: 'anode' }, [
      [['psu', 'SIG'], ['seg', 'COM.1']],
      [['seg', 'A'], ['r', '1']],
      [['r', '2'], ['psu', 'GND']],
    ]);
    expect(await read(sinking, 0, 'A')).toBeGreaterThan(5e-3);
    const sourcing = display({ common: 'anode' }, [
      [['psu', 'SIG'], ['r', '1']],
      [['r', '2'], ['seg', 'A']],
      [['seg', 'COM.1'], ['psu', 'GND']],
    ]);
    expect(await read(sourcing, 0, 'A')).toBeLessThan(SEGMENT_LIT_A / 100);
  });

  it('of two digits, the one whose common is wired lights', { timeout: 60_000 }, async () => {
    const input = display({ digits: 2 }, [
      [['psu', 'SIG'], ['r', '1']],
      [['r', '2'], ['seg', 'A']],
      [['seg', 'DIG2'], ['psu', 'GND']],
    ]);
    expect(await read(input, 1, 'A')).toBeGreaterThan(5e-3);
    expect(await read(input, 0, 'A')).toBe(0);
  });
});

describe('7-segment display with no board: its pins and its commons', () => {
  const R = (id: string): Part => ({ id, metadataId: 'resistor', properties: { value: '220' } });
  const current = async (input: BuildNetlistInput, key: string) => {
    const { netlist } = buildNetlist(input);
    const cooked = await runNetlist(netlist);
    return netlist.toLowerCase().includes(`${key} `) ? Math.abs(cooked.dcValue(`i(${key})`)) : 0;
  };

  it('drawn with six digits it keeps the pins of a single one, and its dies', { timeout: 60_000 }, async () => {
    // wokwi-7segment has a pin per digit for 2, 3 and 4 digits only.
    const input = deck(
      [supply(5), { id: 'seg', metadataId: '7segment', properties: { digits: '6' } }, R('r')],
      [
        [['psu', 'SIG'], ['r', '1']],
        [['r', '2'], ['seg', 'A']],
        [['seg', 'COM.1'], ['psu', 'GND']],
      ],
    );
    expect(await current(input, sevenSegmentSenseKey('seg', 0, 'A'))).toBeGreaterThan(5e-3);
  });

  it('its two common pins are joined inside: current comes in by one and leaves by the other', { timeout: 60_000 }, async () => {
    const input = deck(
      [supply(5), { id: 'seg', metadataId: '7segment', properties: {} }, R('r'), { id: 'led', metadataId: 'led', properties: { color: 'red' } }],
      [
        [['psu', 'SIG'], ['r', '1']],
        [['r', '2'], ['led', 'A']],
        [['led', 'C'], ['seg', 'COM.1']],
        [['seg', 'COM.2'], ['psu', 'GND']],
      ],
    );
    expect(await current(input, 'v_led_sense')).toBeGreaterThan(5e-3);
  });

  it('the colon of a clock display is a die between CLN and COM', { timeout: 60_000 }, async () => {
    const input = deck(
      [supply(5), { id: 'seg', metadataId: '7segment', properties: { digits: 4 } }, R('r')],
      [
        [['psu', 'SIG'], ['r', '1']],
        [['r', '2'], ['seg', 'CLN']],
        [['seg', 'COM'], ['psu', 'GND']],
      ],
    );
    expect(await current(input, branchKey(sevenSegmentColonSource('seg')))).toBeGreaterThan(5e-3);
  });

  describe('with a chip on one of its pins it is left to its pins', () => {
    const wired = (chip: Part, pad: string, toDisplay: boolean) =>
      deck(
        [supply(5), { id: 'seg', metadataId: '7segment', properties: {} }, R('r'), R('r2'), chip],
        [
          [['psu', 'SIG'], ['r', '1']],
          [['r', '2'], ['seg', 'A']],
          [['seg', 'COM.1'], ['psu', 'GND']],
          // The chip's output on segment B, or on a resistor to ground.
          [[chip.id, pad], toDisplay ? ['seg', 'B'] : ['r2', '1']],
          [['r2', '2'], ['psu', 'GND']],
        ],
      );
    const hasDies = (input: BuildNetlistInput) => /_d1_a\b/i.test(buildNetlist(input).netlist);

    it('a custom chip', () => {
      const chip: Part = { id: 'chip', metadataId: 'custom-chip', properties: {} };
      expect(hasDies(wired(chip, 'OUT', false))).toBe(true);
      expect(hasDies(wired(chip, 'OUT', true))).toBe(false);
    });

    it('a part whose pad a chip model drives, and only that pad', () => {
      registerChipLikePads('test-decoder', ['a']);
      const chip: Part = { id: 'dec', metadataId: 'test-decoder', properties: {} };
      expect(hasDies(wired(chip, 'a', true))).toBe(false);
      // An input of the same part on the display's net does not drive it.
      expect(hasDies(wired(chip, 'LT', true))).toBe(true);
      expect(hasDies(wired(chip, 'a', false))).toBe(true);
    });
  });
});

describe('what a bench part conducts counts for the supply hint', () => {
  // A pin named VCC on a net no supply reaches is put on a 5 V rail of its
  // own (NetlistBuilder's hint). A DIP position between the supply and a
  // package's VCC is in the reach: closed, the package runs from that
  // supply, not from the hint; open, it is cut off from it, as behind an
  // open slide switch, and no hidden rail powers it either.
  const fed = (values: number[]) =>
    deck(
      [
        supply(3.3),
        { id: 'dip', metadataId: 'dip-switch-8', properties: { values } },
        { id: 'ic', metadataId: 'ic-74hc04', properties: {} },
      ],
      [
        [['psu', 'SIG'], ['dip', '1a']],
        [['dip', '1b'], ['ic', 'VCC']],
        [['ic', 'GND'], ['psu', 'GND']],
      ],
    );

  it('a package behind a DIP position runs from the supply, and is cut off with it open', () => {
    const closed = buildNetlist(fed([1, 0, 0, 0, 0, 0, 0, 0])).netlist;
    const open = buildNetlist(fed([0, 0, 0, 0, 0, 0, 0, 0])).netlist;
    expect(closed).not.toMatch(/vcc_rail/);
    expect(closed).toMatch(/^R_dip_sw1 \S+ \S+ 0\.01$/m);
    expect(open).not.toMatch(/vcc_rail/);
    expect(open).toMatch(/^R_dip_sw1 \S+ \S+ 1000000000$/m);
    // The same as an open slide switch in its place.
    const slide = buildNetlist(
      deck(
        [supply(3.3), { id: 'sw', metadataId: 'slide-switch', properties: { value: 0 } }, { id: 'ic', metadataId: 'ic-74hc04', properties: {} }],
        [
          [['psu', 'SIG'], ['sw', '3']],
          [['sw', '2'], ['ic', 'VCC']],
          [['ic', 'GND'], ['psu', 'GND']],
        ],
      ),
    ).netlist;
    expect(slide).not.toMatch(/vcc_rail/);
  });

  it('solved, the package cut off puts out nothing: its VCC net floats down', { timeout: 60_000 }, async () => {
    // An inverter whose input is on ground, its output on a 10 k load. The
    // open position is no DC path to the walk for floating nets (a contact
    // that may be open), so the VCC net gets the 100 MOhm pull-down every
    // floating net gets, against the 1 GOhm of the open contact.
    const inverter = (values: number[]) => {
      const input = fed(values);
      input.components.push({ id: 'load', metadataId: 'resistor', properties: { value: '10k' } });
      input.wires.push(
        { id: 'wa', start: { componentId: 'ic', pinName: '1A' }, end: { componentId: 'psu', pinName: 'GND' } },
        { id: 'wy', start: { componentId: 'ic', pinName: '1Y' }, end: { componentId: 'load', pinName: '1' } },
        { id: 'wl', start: { componentId: 'load', pinName: '2' }, end: { componentId: 'psu', pinName: 'GND' } },
      );
      return input;
    };
    const out = async (values: number[]) => {
      const built = buildNetlist(inverter(values));
      const y = built.pinNetMap.get('ic:1Y');
      expect(y).toBeTruthy();
      return (await runNetlist(built.netlist)).dcValue(`v(${y})`);
    };
    expect(await out([1, 0, 0, 0, 0, 0, 0, 0]), 'closed: HIGH from the 3.3 V supply').toBeGreaterThan(3);
    expect(await out([0, 0, 0, 0, 0, 0, 0, 0]), 'open: cut off').toBeLessThan(0.5);
  });
});

describe('with a board on the canvas the buzzer and the display are not in the netlist', () => {
  it('neither has a card, and neither counts as mapped; the DIP switch has its contacts', () => {
    const { netlist } = buildNetlist(
      deck(
        [
          { id: 'bz', metadataId: 'buzzer', properties: {} },
          { id: 'dip', metadataId: 'dip-switch-8', properties: { values: [1, 1, 1, 1, 1, 1, 1, 1] } },
          { id: 'seg', metadataId: '7segment', properties: {} },
        ],
        [
          [['uno', '8'], ['bz', '2']],
          [['bz', '1'], ['uno', 'GND']],
          [['uno', '5V'], ['dip', '1a']],
          [['dip', '1b'], ['uno', '2']],
          [['uno', '3'], ['seg', 'A']],
          [['seg', 'COM.1'], ['uno', 'GND']],
        ],
        UNO,
      ),
    );
    expect(netlist).not.toMatch(/_bz|_d1_a/i);
    expect(netlist).toMatch(/R_dip_sw1 \S+ \S+ 0\.01/);
    for (const id of ['buzzer', '7segment']) {
      expect(isSpiceMapped(id)).toBe(false);
      expect(isBenchMapped(id)).toBe(true);
    }
    expect(isSpiceMapped('dip-switch-8')).toBe(true);
    expect(isBenchMapped('dip-switch-8')).toBe(false);
  });

  it('the same parts with no board are', () => {
    const { netlist } = buildNetlist(
      deck(
        [supply(5), { id: 'bz', metadataId: 'buzzer', properties: {} }],
        [
          [['psu', 'SIG'], ['bz', '2']],
          [['bz', '1'], ['psu', 'GND']],
        ],
      ),
    );
    expect(netlist).toMatch(/V_bz_sense/);
  });

  // The examples' helper builds a netlist with the boards left out of the
  // input. An example that HAS a board is not a bench for that: its buzzer
  // hangs on a pin, and the netlist production builds for it has no card for
  // the buzzer (the gallery's netlist snapshots are built this way).
  it('an example with a board, built with its board left out, is not a bench', () => {
    const example = {
      boardType: 'esp32',
      components: [{ type: 'wokwi-buzzer', id: 'bz', x: 0, y: 0, properties: {} }],
      wires: [
        { id: 'w1', start: { componentId: 'esp32', pinName: '25' }, end: { componentId: 'bz', pinName: '2' }, color: 'red' },
        { id: 'w2', start: { componentId: 'bz', pinName: '1' }, end: { componentId: 'esp32', pinName: 'GND' }, color: 'black' },
      ],
    } as unknown as ExampleProject;
    expect(exampleIsBoardless(example)).toBe(false);
    const input = exampleToBuildNetlistInput(example);
    expect(input.boards).toEqual([]);
    expect(input.boardless).toBe(false);
    expect(buildNetlist(input).netlist).not.toMatch(/_bz/);
  });

  it('an analog or digital example is one: it opens with no board', () => {
    const example = {
      boardFilter: 'analog',
      components: [
        { type: 'power-supply', id: 'psu', x: 0, y: 0, properties: { voltage: 5, currentLimit: 1, mode: 'dc' } },
        { type: 'wokwi-buzzer', id: 'bz', x: 0, y: 0, properties: {} },
      ],
      wires: [
        { id: 'w1', start: { componentId: 'psu', pinName: 'SIG' }, end: { componentId: 'bz', pinName: '2' }, color: 'red' },
        { id: 'w2', start: { componentId: 'bz', pinName: '1' }, end: { componentId: 'psu', pinName: 'GND' }, color: 'black' },
      ],
    } as unknown as ExampleProject;
    expect(exampleIsBoardless(example)).toBe(true);
    expect(buildNetlist(exampleToBuildNetlistInput(example)).netlist).toMatch(/V_bz_sense/);
    // With its boards listed it is whatever the list says.
    expect(exampleIsBoardless({ ...example, boards: [{ boardKind: 'arduino-uno' }] } as unknown as ExampleProject)).toBe(false);
  });

  it('a caller that says the canvas has a board is believed over an empty list', () => {
    const input = deck(
      [supply(5), { id: 'bz', metadataId: 'buzzer', properties: {} }],
      [
        [['psu', 'SIG'], ['bz', '2']],
        [['bz', '1'], ['psu', 'GND']],
      ],
    );
    expect(buildNetlist({ ...input, boardless: false }).netlist).not.toMatch(/_bz/);
    expect(buildNetlist({ ...input, boardless: true }).netlist).toMatch(/V_bz_sense/);
  });
});

// The DIP switch is a contact per lever with a board too (since 2026-12-12),
// as the slide switch is, and the board reads each lever's pin from the
// solve (connectDigitalInputsToMcu). The part used to put HIGH on a closed
// lever whatever its other side was wired to; most saved levers on a pin go
// to GND with INPUT_PULLUP, where a closed lever reads LOW.
describe('the DIP switch with a board: the wiring gives the pin its level', () => {
  const pinV = async (closed: boolean, wiring: 'to-gnd-pullup' | 'to-5v-pulldown') => {
    const lever = closed ? 1 : 0;
    const input =
      wiring === 'to-gnd-pullup'
        ? deck(
            [{ id: 'dip', metadataId: 'dip-switch-8', properties: { values: [lever, 0, 0, 0, 0, 0, 0, 0] } }],
            [
              [['uno', '2'], ['dip', '1a']],
              [['dip', '1b'], ['uno', 'GND']],
            ],
            [{ ...UNO[0]!, pins: { '2': { type: 'input', pull: 1 } } }],
          )
        : deck(
            [
              { id: 'dip', metadataId: 'dip-switch-8', properties: { values: [lever, 0, 0, 0, 0, 0, 0, 0] } },
              { id: 'rpd', metadataId: 'resistor', properties: { value: '10k' } },
            ],
            [
              [['uno', '5V'], ['dip', '1a']],
              [['dip', '1b'], ['uno', '2']],
              [['uno', '2'], ['rpd', '1']],
              [['rpd', '2'], ['uno', 'GND']],
            ],
            [{ ...UNO[0]!, pins: { '2': { type: 'input', pull: 0 } } }],
          );
    const { netlist, pinNetMap } = buildNetlist(input);
    const cooked = await runNetlist(netlist);
    return cooked.dcValue(`v(${pinNetMap.get('uno:2')!})`);
  };

  it('a lever from a pulled-up pin to GND reads LOW closed and HIGH open', { timeout: 30_000 }, async () => {
    expect(await pinV(true, 'to-gnd-pullup')).toBeLessThan(0.1);
    expect(await pinV(false, 'to-gnd-pullup')).toBeGreaterThan(4.9);
  });

  it('a lever from 5 V to a pin with a pull-down reads HIGH closed and LOW open', { timeout: 30_000 }, async () => {
    expect(await pinV(true, 'to-5v-pulldown')).toBeGreaterThan(4.9);
    expect(await pinV(false, 'to-5v-pulldown')).toBeLessThan(0.1);
  });
});
