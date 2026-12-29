/**
 * readBack/planGroups: which pins a program can read each other through, and
 * that a group's own deck, taken to a state, has the volts of the whole canvas
 * in that state.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { clearChipDrives, setChipPinDrive } from '../simulation/customChips/chipPinDrives';
import {
  alterationsFor,
  chipsState,
  levelsOf,
  planGroups,
  type ReadableGroup,
} from '../simulation/readBack/planGroups';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { buildInputFromStore, type StoreSnapshot } from '../simulation/spice/storeAdapter';
import type { PinSourceState } from '../simulation/spice/types';
import '../simulation/parts/ChipParts';
import '../simulation/parts/MotorDriverParts';
import type { BoardKind } from '../types/board';
import { setSupplyCuts } from '../simulation/supplyCuts';
import { runNetlist } from './helpers/testSolver';

type Part = StoreSnapshot['components'][number];
type End = [id: string, pin: string];
interface Canvas {
  kinds?: Record<string, BoardKind>;
  components: Part[];
  ends: Array<[End, End]>;
}

const part = (id: string, metadataId: string, properties: Record<string, unknown> = {}): Part =>
  ({ id, metadataId, properties }) as Part;
const resistor = (id: string, value: string) => part(id, 'resistor', { value });

const storeOf = ({ kinds = { bd: 'arduino-uno' }, components, ends }: Canvas) => ({
  components,
  wires: ends.map(([a, b], i) => ({
    id: `w${i}`,
    start: { componentId: a[0], pinName: a[1] },
    end: { componentId: b[0], pinName: b[1] },
  })) as unknown as StoreSnapshot['wires'],
  boards: Object.entries(kinds).map(([id, boardKind]) => ({ id, boardKind })),
});
const plan = (canvas: Canvas) => planGroups(storeOf(canvas));
const idsOf = (canvas: Canvas) => plan(canvas).groups.map((g) => g.id);

/** The volts of a group's pins in one of its states, from the group's own deck. */
async function aside(group: ReadableGroup, state: string): Promise<number[]> {
  let deck = group.deck;
  for (const change of alterationsFor(group, state)) {
    const [name, value] =
      'source' in change ? [change.source, change.volts] : [change.resistor, change.ohms];
    const card = new RegExp(`^(${name} \\S+ \\S+)( DC)? \\S+$`, 'im');
    expect(deck).toMatch(card);
    deck = deck.replace(card, `$1$2 ${value}`);
  }
  const solved = await runNetlist(deck);
  return group.vectors.map((v) => solved.dcValue(v));
}

/** The same from the whole canvas, built for that state. */
async function whole(
  canvas: Canvas,
  group: ReadableGroup,
  state: string,
  names: string[],
): Promise<number[]> {
  const pad: Record<string, PinSourceState> = {
    l: { type: 'digital', v: 0 },
    h: { type: 'digital', v: 5 },
    z: { type: 'input' },
    u: { type: 'input', pull: 1 },
    d: { type: 'input', pull: 2 },
  };
  const pinStates = Object.fromEntries(names.map((name, i) => [name, pad[state[i]!]!]));
  const { components, wires } = storeOf(canvas);
  const input = buildInputFromStore({
    components,
    wires,
    boards: [{ id: 'bd', boardKind: 'arduino-uno', pinStates }],
  });
  const { netlist, pinNetMap } = buildNetlist({ ...input, analysis: { kind: 'op' } });
  const solved = await runNetlist(netlist);
  expect(names).toHaveLength(group.pins.length);
  return names.map((name) => solved.dcValue(`v(${pinNetMap.get(`bd:${name}`)})`));
}

async function expectSame(canvas: Canvas, names: string[], states: string[]) {
  const { groups } = plan(canvas);
  expect(groups).toHaveLength(1);
  const [group] = groups as [ReadableGroup];
  for (const state of states) {
    const [ours, theirs] = [await aside(group, state), await whole(canvas, group, state, names)];
    ours.forEach((v, i) => expect(v, `${state} pin ${names[i]}`).toBeCloseTo(theirs[i]!, 2));
  }
  return group;
}

/** Rows 2 and 3, columns 4 and 5, a button in each corner, and an LED of its own on 13. */
function matrix(pressed: string): Canvas {
  const keys = ['24', '25', '34', '35'];
  return {
    components: [
      ...keys.map((k) => part(`k${k}`, 'pushbutton', { pressed: pressed.includes(k) })),
      part('led', 'led', { color: 'red' }),
      resistor('r', '220'),
    ],
    ends: [
      ...keys.flatMap((k): Canvas['ends'] => [
        [
          ['bd', k[0]!],
          [`k${k}`, '1.l'],
        ],
        [
          ['bd', k[1]!],
          [`k${k}`, '2.l'],
        ],
      ]),
      [
        ['bd', '13'],
        ['r', '1'],
      ],
      [
        ['r', '2'],
        ['led', 'A'],
      ],
      [
        ['led', 'C'],
        ['bd', 'GND.1'],
      ],
    ],
  };
}

afterEach(() => {
  setSupplyCuts(null);
  clearChipDrives('sr');
  clearChipDrives('chip');
});

describe('planGroups: which pins', () => {
  it('joins the pins of a matrix whatever is pressed, and leaves the rest', () => {
    for (const pressed of ['', '25', '24 35']) expect(idsOf(matrix(pressed))).toEqual(['2,3,4,5']);
  });

  it('joins two pins that a supply pad holds apart once a program has switched it off', () => {
    const pulledUp: Canvas = {
      components: [resistor('a', '1k'), resistor('b', '1k')],
      ends: [
        [
          ['bd', '2'],
          ['a', '1'],
        ],
        [
          ['bd', '3'],
          ['b', '1'],
        ],
        [
          ['a', '2'],
          ['bd', '5V'],
        ],
        [
          ['b', '2'],
          ['bd', '5V'],
        ],
      ],
    };
    expect(idsOf(pulledUp)).toEqual([]);
    setSupplyCuts({ deadPads: (id) => (id === 'bd' ? ['5V'] : []), isDark: () => false });
    expect(idsOf(pulledUp)).toEqual(['2,3']);
  });

  it('has nothing where no pin reaches another', () => {
    const { components, ends } = matrix('');
    expect(plan({ components: components.slice(4), ends: ends.slice(8) })).toEqual({
      groups: [],
      onRails: [],
      parts: new Set(),
    });
    // Two buttons to ground share it, and it passes nothing on.
    const buttons: Canvas = {
      components: [part('a', 'pushbutton'), part('b', 'pushbutton')],
      ends: [
        [
          ['bd', '2'],
          ['a', '1.l'],
        ],
        [
          ['bd', '3'],
          ['b', '1.l'],
        ],
        [
          ['a', '2.l'],
          ['bd', 'GND.1'],
        ],
        [
          ['b', '2.l'],
          ['bd', 'GND.1'],
        ],
      ],
    };
    expect(idsOf(buttons)).toEqual([]);
  });

  it('counts an output of a chip, one that drives nothing now too', () => {
    // A 74HC595 on the rows of a matrix, and one input of the board.
    const scan: Canvas = {
      components: [
        part('sr', '74hc595'),
        part('k0', 'pushbutton'),
        part('k1', 'pushbutton'),
        resistor('up', '10k'),
      ],
      ends: [
        [
          ['bd', '11'],
          ['sr', 'DS'],
        ],
        [
          ['bd', '5V'],
          ['sr', 'VCC'],
        ],
        [
          ['bd', 'GND.1'],
          ['sr', 'GND'],
        ],
        [
          ['sr', 'Q0'],
          ['k0', '1.l'],
        ],
        [
          ['sr', 'Q1'],
          ['k1', '1.l'],
        ],
        [
          ['k0', '2.l'],
          ['bd', '7'],
        ],
        [
          ['k1', '2.l'],
          ['bd', '7'],
        ],
        [
          ['bd', '7'],
          ['up', '1'],
        ],
        [
          ['up', '2'],
          ['bd', '5V'],
        ],
      ],
    };
    const { groups } = plan(scan);
    expect(groups.map((g) => g.id)).toEqual(['7|sr Q0|sr Q1']);
    expect(chipsState(groups[0]!)).toBe('');
    setChipPinDrive('sr', 'Q1', 0, 5);
    expect(chipsState(groups[0]!)).toMatch(/^\|z\|0\/\d+$/);
    expect(plan(scan).groups).toEqual(groups);
  });

  it('has a driver that its part draws in the circuit as a part of it, and no chip', () => {
    const driver: Canvas = {
      components: [part('u1', 'motor-driver-l293d'), resistor('r', '1k')],
      ends: [
        [
          ['bd', '7'],
          ['u1', 'IN1'],
        ],
        [
          ['bd', '9'],
          ['u1', 'EN1'],
        ],
        [
          ['bd', '5V'],
          ['u1', 'VCC2'],
        ],
        [
          ['u1', 'OUT1'],
          ['r', '1'],
        ],
        [
          ['r', '2'],
          ['bd', '4'],
        ],
        [
          ['u1', 'OUT2'],
          ['bd', '5V'],
        ],
      ],
    };
    expect(plan(driver)).toMatchObject({ groups: [{ id: '4,7,9', chips: [] }], onRails: [] });
    // Nobody looks at what it drives, and its two inputs do not move each other.
    const ends = driver.ends.filter(([, [id]]) => id !== 'bd');
    expect(plan({ ...driver, ends }).groups).toEqual([]);
  });

  it('leaves what stores, what remembers and what is of two boards to the whole circuit', () => {
    const jumper = (
      components: Part[],
      ends: Canvas['ends'] = [],
      kinds?: Canvas['kinds'],
    ): Canvas => ({
      kinds,
      components: [resistor('r', '1k'), ...components],
      ends: [
        [
          ['bd', '2'],
          ['r', '1'],
        ],
        [
          ['r', '2'],
          ['bd', '3'],
        ],
        ...ends,
      ],
    });
    expect(idsOf(jumper([]))).toEqual(['2,3']);
    expect(
      idsOf(
        jumper(
          [part('c', 'capacitor', { value: '100n' })],
          [
            [
              ['bd', '3'],
              ['c', '1'],
            ],
            [
              ['c', '2'],
              ['bd', 'GND.1'],
            ],
          ],
        ),
      ),
    ).toEqual([]);
    expect(
      idsOf(
        jumper(
          [part('k', 'relay')],
          [
            [
              ['bd', '3'],
              ['k', 'COIL+'],
            ],
            [
              ['k', 'COIL-'],
              ['bd', 'GND.1'],
            ],
          ],
        ),
      ),
    ).toEqual([]);
    expect(
      idsOf(
        jumper(
          [resistor('s', '1k')],
          [
            [
              ['bd', '3'],
              ['s', '1'],
            ],
            [
              ['s', '2'],
              ['b2', '4'],
            ],
          ],
          { bd: 'arduino-uno', b2: 'arduino-uno' },
        ),
      ),
    ).toEqual([]);
  });

  it('names the parts that a new plan may come of: those between the pins, and what feeds them', () => {
    // Pin 2 to pin 3, and what that is worth against a generator.
    const fed = (waveform: string): Canvas => ({
      components: [
        resistor('r', '1k'),
        resistor('up', '10k'),
        part('gen', 'signal-generator', { waveform, offset: 5 }),
        resistor('far', '1k'),
      ],
      ends: [
        [
          ['bd', '2'],
          ['r', '1'],
        ],
        [
          ['r', '2'],
          ['bd', '3'],
        ],
        [
          ['bd', '3'],
          ['up', '1'],
        ],
        [
          ['up', '2'],
          ['gen', 'SIG'],
        ],
        [
          ['gen', 'GND'],
          ['bd', 'GND.1'],
        ],
        [
          ['bd', '7'],
          ['far', '1'],
        ],
        [
          ['far', '2'],
          ['bd', 'GND.2'],
        ],
      ],
    });
    for (const [waveform, ids] of [
      ['dc', ['2,3']],
      ['sine', []],
    ] as const) {
      const { groups, parts } = plan(fed(waveform));
      expect(groups.map((g) => g.id)).toEqual(ids);
      expect([...parts].filter((id) => id !== 'bd').sort()).toEqual(['gen', 'r', 'up']);
    }
  });

  it('leaves a pin with a chip right on it to the digital net', () => {
    const canvas: Canvas = {
      components: [part('chip', 'custom-chip'), resistor('r', '1k')],
      ends: [
        [
          ['bd', '2'],
          ['chip', 'OUT'],
        ],
        [
          ['bd', '2'],
          ['r', '1'],
        ],
        [
          ['r', '2'],
          ['bd', '3'],
        ],
      ],
    };
    expect(idsOf(canvas)).toEqual([]);
  });

  it('has no groups while a chip feeds what hangs from a supply without it', () => {
    const { components, ends } = matrix('');
    const fed: Canvas = {
      components: [...components, part('chip', 'custom-chip'), part('pot', 'potentiometer')],
      ends: [
        ...ends,
        [
          ['chip', 'PWR'],
          ['pot', 'VCC'],
        ],
        [
          ['pot', 'GND'],
          ['bd', 'GND.1'],
        ],
        [
          ['pot', 'SIG'],
          ['bd', 'A0'],
        ],
      ],
    };
    expect(plan(fed)).toMatchObject({
      groups: [{ id: '2,3,4,5' }],
      onRails: [{ chipId: 'chip', pin: 'PWR' }],
    });
    setChipPinDrive('chip', 'PWR', 5);
    expect(plan(fed)).toMatchObject({ groups: [], onRails: [{ chipId: 'chip', pin: 'PWR' }] });
  });

  it('does not guess at the pull-ups of a chip whose supply it does not know', () => {
    // An ATtiny85 on the 3V3 of an ESP32, by a wire and through an ammeter.
    const tiny = (supply: Canvas['ends'], parts: Part[] = []): Canvas => ({
      kinds: { bd: 'esp32', tiny: 'attiny85' },
      components: [resistor('r', '1k'), ...parts],
      ends: [
        [
          ['tiny', 'PB0'],
          ['r', '1'],
        ],
        [
          ['r', '2'],
          ['tiny', 'PB1'],
        ],
        [
          ['bd', 'GND'],
          ['tiny', 'GND'],
        ],
        ...supply,
      ],
    });
    const wired = plan(
      tiny([
        [
          ['bd', '3V3'],
          ['tiny', 'VCC'],
        ],
      ]),
    ).groups;
    expect(wired).toMatchObject([{ boardId: 'tiny', id: '0,1' }]);
    expect(wired[0]!.uses.u[0]).toBeCloseTo(3.3);
    const metered = tiny(
      [
        [
          ['bd', '3V3'],
          ['m', 'A+'],
        ],
        [
          ['m', 'A-'],
          ['tiny', 'VCC'],
        ],
      ],
      [part('m', 'instr-ammeter')],
    );
    expect(idsOf(metered)).toEqual([]);
  });
});

describe('planGroups: the volts', () => {
  it(
    'has the volts of the whole canvas in each state of a matrix',
    { timeout: 60_000 },
    async () => {
      const states = ['lzuu', 'zluu', 'hlzz', 'zzzh', 'zzdd', 'uuuu', 'lhuu'];
      for (const pressed of ['', '25', '24 25 34'])
        await expectSame(matrix(pressed), ['2', '3', '4', '5'], states);
    },
  );

  it(
    'has them through diodes, and on a net that hangs on nothing in some states',
    { timeout: 60_000 },
    async () => {
      // Two LEDs back to back between two pins, and one more towards a third.
      const leds: Canvas = {
        components: [
          part('a', 'led', { color: 'red' }),
          part('b', 'led', { color: 'green' }),
          part('c', 'led', { color: 'blue' }),
          resistor('r', '330'),
        ],
        ends: [
          [
            ['bd', '2'],
            ['r', '1'],
          ],
          [
            ['r', '2'],
            ['a', 'A'],
          ],
          [
            ['a', 'C'],
            ['bd', '3'],
          ],
          [
            ['r', '2'],
            ['b', 'C'],
          ],
          [
            ['b', 'A'],
            ['bd', '3'],
          ],
          [
            ['bd', '3'],
            ['c', 'A'],
          ],
          [
            ['c', 'C'],
            ['bd', '4'],
          ],
        ],
      };
      const group = await expectSame(
        leds,
        ['2', '3', '4'],
        ['hlz', 'lhz', 'zhz', 'zzh', 'zzz', 'uzz', 'zhl', 'hzu'],
      );
      expect(group.autoPulls).toHaveLength(1);
    },
  );

  it('has them with a chip that drives a row', { timeout: 60_000 }, async () => {
    const canvas: Canvas = {
      components: [part('chip', 'custom-chip'), resistor('r', '1k'), resistor('s', '2.2k')],
      ends: [
        [
          ['chip', 'OUT'],
          ['r', '1'],
        ],
        [
          ['r', '2'],
          ['bd', 'A0'],
        ],
        [
          ['bd', 'A0'],
          ['s', '1'],
        ],
        [
          ['s', '2'],
          ['bd', 'A1'],
        ],
      ],
    };
    const [group] = plan(canvas).groups as [ReadableGroup];
    expect(group.pins).toEqual([14, 15]);
    for (const volts of [undefined, 0, 3.3]) {
      if (volts === undefined) clearChipDrives('chip');
      else setChipPinDrive('chip', 'OUT', volts);
      await expectSame(
        canvas,
        ['A0', 'A1'],
        ['zz', 'zl', 'uz', 'zh', 'zd'].map((pads) => pads + chipsState(group)),
      );
    }
  });

  it('makes levels of volts by the inputs of the board', () => {
    const [group] = plan(matrix('')).groups as [ReadableGroup];
    const { rise, fall } = group.threshold;
    const volts = [0, 5, (rise + fall) / 2, rise];
    expect(levelsOf(group, volts)).toEqual({ volts, levels: [false, true, null, true] });
    expect(levelsOf(group, [0, 5, NaN, 0])).toBeNull();
    expect(levelsOf(group, [0, 5, undefined, 0])).toBeNull();
  });
});
