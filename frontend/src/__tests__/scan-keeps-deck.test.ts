/**
 * A program that takes pins and lets go of them in a row, as the scan of a key
 * matrix does, leaves the netlist alone, and its board's ADC waits for none
 * (velxio/velxio-prod#818).
 *
 * A pad that is let go of leaves the netlist, and one that is driven enters
 * it. Each of the two asked for a rebuild, so such a program had the circuit
 * built and solved again some thirty times a second for as long as it ran,
 * for a deck that was the one before: the time of the solver, and the window
 * of the pads started anew each time, so an LED blinked fast beside it showed
 * on or off and never its share of the time.
 */
import { expect, it, vi } from 'vitest';
import { avrProgram } from './helpers/avrProgram';

vi.hoisted(() => {
  Object.assign(globalThis, { window: globalThis });
});
import { solvedLedBranch } from '../simulation/parts/ledBranch';
import { requestElectricalResolve } from '../simulation/spice/electricalResolveHook';
import { useElectricalStore } from '../store/useElectricalStore';
import { boardBench, type BoardBench, type End, type Part } from './helpers/boardBench';

/** What the page's debug helper tells of the circuit:
 *  the decks built, and the ticks that built none. */
interface Counts {
  rebuildCount: number;
  edgePath: { keptDeckCount: number };
}
const counts = (): Counts => (globalThis as unknown as { __spiceDebug(): Counts }).__spiceDebug();
const rebuilds = () => counts().rebuildCount;
const kept = () => counts().edgePath.keptDeckCount;

/**
 * The scan of read-back-uno.test.ts, with some 10 ms between two scans, as the
 * debounce time of the Keypad library: D2 and D3 are driven LOW in turn, each
 * for the read of D8 and D9, and are inputs otherwise. It sends the keys when
 * they change: bit 2 * row + column is 0 for a closed one.
 */
const SCAN = avrProgram(`
  ldi r16, 0x08
  sts 0xC1, r16      ; the transmitter on
  ldi r16, 0x03
  out 0x05, r16      ; PORTB: the pull-ups of D8 and D9
  ldi r17, 0xff      ; what was sent last
scan:
  sbi 0x0a, 2        ; D2 drives LOW
  nop
  in r18, 0x03       ; PINB
  cbi 0x0a, 2
  sbi 0x0a, 3
  nop
  in r19, 0x03
  cbi 0x0a, 3
  andi r18, 3
  andi r19, 3
  lsl r19
  lsl r19
  or r18, r19
  ldi r26, 2
outer:
  ldi r25, 0
rest:
  dec r24
  brne rest
  dec r25
  brne rest
  dec r26
  brne outer
  cp r18, r17
  breq scan
  mov r17, r18
  ori r18, 0x40
  sts 0xC6, r18
  rjmp scan
`);

const keys: Part[] = [0, 1, 2, 3].map((k) => ({ id: `key${k}`, metadataId: 'pushbutton' }));
const matrix: Array<[End, End]> = keys.flatMap(
  ({ id }, k): Array<[End, End]> => [
    [
      ['board', k < 2 ? '2' : '3'],
      [id, '1.l'],
    ],
    [
      [id, '2.l'],
      ['board', k % 2 ? '9' : '8'],
    ],
  ],
);

const led: Part[] = [
  { id: 'led', metadataId: 'led', properties: { color: 'red' } },
  { id: 'rl', metadataId: 'resistor', properties: { value: '220' } },
];
const ledOn13: Array<[End, End]> = [
  [
    ['board', '13'],
    ['rl', '1'],
  ],
  [
    ['rl', '2'],
    ['led', 'A'],
  ],
  [
    ['led', 'C'],
    ['board', 'GND.1'],
  ],
];

it('a key matrix scanned 100 times a second: one deck is built and the keys are read', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const bench = await boardBench('arduino-uno', SCAN, [...keys, ...led], [...matrix, ...ledOn13]);
  await bench.until(() => bench.text === 'O'); // no key closed
  await bench.run(200);
  const before = rebuilds();
  await bench.run(1500);
  // Some 150 scans, 600 pads taken and let go of.
  expect(rebuilds() - before).toBeLessThanOrEqual(2);
  bench.set('key2', { pressed: true });
  await bench.until(() => bench.text.endsWith('K')); // row 1, column 0
  bench.set('key2', { pressed: false });
  await bench.until(() => bench.text.endsWith('O'));
}, 120_000);

/**
 * D13 toggles every pass, some 300 us: a 50 % wave near 1.6 kHz. D2 is an
 * output LOW for a moment of each pass and an input again, on a pull-up of
 * its own.
 */
const BLINK_AND_LET_GO = avrProgram(`
  sbi 0x04, 5        ; D13 is an output
loop:
  sbi 0x03, 5        ; PINB: toggles D13
  sbi 0x0a, 2        ; D2 drives LOW
  nop
  cbi 0x0a, 2
  ldi r25, 6
rest:
  dec r24
  brne rest
  dec r25
  brne rest
  rjmp loop
`);
const pullUpOn2: Part = { id: 'r2', metadataId: 'resistor', properties: { value: '10000' } };

it('an LED blinked fast beside a pin taken and let go of shows its share of the time', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const bench = await boardBench(
    'arduino-uno',
    BLINK_AND_LET_GO,
    [...led, pullUpOn2],
    [
      ...ledOn13,
      [
        ['board', '2'],
        ['r2', '1'],
      ],
      [
        ['r2', '2'],
        ['board', '5V'],
      ],
    ],
  );
  await bench.run(500);
  const before = rebuilds();
  /** What the LED shows at each frame, 0 to 1: at 13 mA through its 220 ohm it is at 0.65. */
  const shown: number[] = [];
  for (let frame = 0; frame < 90; frame++) {
    await bench.run(16);
    const reading = solvedLedBranch('v_led_sense');
    if (reading.kind === 'lit') shown.push(reading.brightness);
  }
  expect(shown.length).toBeGreaterThan(60);
  expect(rebuilds() - before).toBeLessThanOrEqual(2);
  // Each rebuild published the one state the pads were in at that moment: dark, or fully lit.
  const allOrNothing = shown.filter((light) => light < 0.03 || light > 0.6).length;
  expect(allOrNothing / shown.length).toBeLessThan(0.25);
  const mean = shown.reduce((a, b) => a + b, 0) / shown.length;
  expect(mean).toBeGreaterThan(0.2);
  expect(mean).toBeLessThan(0.45);
}, 120_000);

it('a pads request builds no deck while the pads are its own, and any other does', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const bench = await boardBench(
    'arduino-uno',
    avrProgram('wait:\n  rjmp wait\n'),
    [pullUpOn2],
    [
      [
        ['board', '2'],
        ['r2', '1'],
      ],
      [
        ['r2', '2'],
        ['board', '5V'],
      ],
    ],
  );
  await bench.run(200);
  const before = { rebuildCount: rebuilds(), kept: kept() };
  for (let turn = 0; turn < 5; turn++) {
    requestElectricalResolve('pads');
    await bench.run(50); // more than the time between two solves of the page
  }
  expect(rebuilds() - before.rebuildCount).toBe(0);
  expect(kept() - before.kept).toBeGreaterThanOrEqual(3);
  // One that says nothing is a rebuild, whoever else asks with it, before it or after.
  requestElectricalResolve('pads');
  requestElectricalResolve();
  requestElectricalResolve('pads');
  await bench.run(150);
  expect(rebuilds() - before.rebuildCount).toBe(1);
  requestElectricalResolve();
  requestElectricalResolve('pads');
  await bench.run(150);
  expect(rebuilds() - before.rebuildCount).toBe(2);
}, 120_000);

/**
 * Run the board for `ms` of its own time: how much of it each frame of the
 * page had. `look` is called at each frame.
 */
async function msAFrame(bench: BoardBench, ms: number, look?: () => void): Promise<number> {
  const frame = bench.frame;
  let frames = 0;
  bench.frame = () => {
    frames++;
    look?.();
    frame();
  };
  const from = bench.guestMs();
  await bench.run(ms);
  bench.frame = frame;
  return (bench.guestMs() - from) / frames;
}

const CONVERT_A0 = `
  ldi r16, 0xC7
  sts 0x7A, r16      ; ADCSRA: convert
busy:
  lds r16, 0x7A
  sbrc r16, 6
  rjmp busy
`;
/** A millisecond or so of the program's own time. */
const REST_1_MS = `
  ldi r25, 21
rest:
  dec r24
  brne rest
  dec r25
  brne rest
`;
const resistor = (id: string): Part => ({
  id,
  metadataId: 'resistor',
  properties: { value: '10000' },
});
/** A0 between two 10 k, from the supply to ground. */
const divider: Part[] = [resistor('top'), resistor('low')];
const dividerOnA0: Array<[End, End]> = [
  [
    ['board', '5V'],
    ['top', '1'],
  ],
  [
    ['top', '2'],
    ['board', 'A0'],
  ],
  [
    ['board', 'A0'],
    ['low', '1'],
  ],
  [
    ['low', '2'],
    ['board', 'GND.1'],
  ],
];
const toGround = (pin: string, part: string): Array<[End, End]> => [
  [
    ['board', pin],
    [part, '1'],
  ],
  [
    [part, '2'],
    ['board', 'GND.2'],
  ],
];

/**
 * D2, on a pull-up resistor, is an output for three instructions of each pass,
 * LOW and then HIGH, and an input again. A0 is converted right after.
 */
const TAKE_AND_CONVERT = avrProgram(`
  ldi r16, 0x60
  sts 0x7C, r16      ; ADMUX: A0 against AVcc
pass:
  sbi 0x0a, 2        ; D2 drives LOW
  nop
  sbi 0x0b, 2        ; and HIGH
  cbi 0x0a, 2        ; an input again
  cbi 0x0b, 2
${CONVERT_A0}
${REST_1_MS}
  rjmp pass
`);

it('a pin taken and let go of before each conversion: the board runs all of its time', async () => {
  // The edge of a pad that the deck has no source for asks for a rebuild, and
  // the board's ADC waits for the answer to an edge. Held at each conversion
  // for a rebuild that was not to come, the board lost the rest of the frame
  // each time: a fourteenth of its time was left.
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const bench = await boardBench(
    'arduino-uno',
    TAKE_AND_CONVERT,
    [...divider, pullUpOn2],
    [
      ...dividerOnA0,
      [
        ['board', '2'],
        ['r2', '1'],
      ],
      [
        ['r2', '2'],
        ['board', '5V'],
      ],
    ],
  );
  await bench.run(300);
  const before = rebuilds();
  expect(await msAFrame(bench, 800)).toBeGreaterThan(15);
  expect(rebuilds() - before).toBeLessThanOrEqual(2);
}, 120_000);

/** A4 is an output that toggles every millisecond or so, and A0 is converted each time. */
const TOGGLE_A4_AND_CONVERT = avrProgram(`
  ldi r16, 0x60
  sts 0x7C, r16      ; ADMUX: A0 against AVcc
  sbi 0x07, 4        ; DDRC: A4 an output
pass:
  sbi 0x06, 4        ; PINC: toggles A4
${CONVERT_A0}
${REST_1_MS}
  rjmp pass
`);

it.each([
  ['on two of its pads', ['A4', 'A4.2']],
  ['on the second of its pads alone', ['A4.2']],
])(
  'a line wired %s is followed, and no deck is built as it moves',
  async (_how, pads) => {
    // The Uno has A4 twice: the pad beside AREF is 'A4.2', and the list of a
    // deck's sources left out a name with a dot. The service had no pad for it:
    // its edges built the netlist again, four times a second at the most and a
    // quarter of a second late, and the board's ADC waited for each of them.
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const loads = pads.map((_pad, i) => resistor(`r${i}`));
    const bench = await boardBench(
      'arduino-uno',
      TOGGLE_A4_AND_CONVERT,
      [...divider, ...loads],
      [...dividerOnA0, ...pads.flatMap((pad, i) => toGround(pad, `r${i}`))],
    );
    await bench.run(300);
    const before = rebuilds();
    /** The levels that the circuit had the line at, frame by frame. */
    const levels = new Set<string>();
    /** Whether the solve gave the current of each pad's source, which the run checks. */
    const currents = new Set<boolean>();
    const look = () => {
      const { nodeVoltages, pinNetMap, branchCurrents } = useElectricalStore.getState();
      levels.add(nodeVoltages[pinNetMap.get(`board:${pads[0]}`)!] > 2.5 ? 'high' : 'low');
      for (const pad of pads) {
        currents.add(typeof branchCurrents[`v_board_${pad.toLowerCase()}`] === 'number');
      }
    };
    expect(await msAFrame(bench, 800, look)).toBeGreaterThan(15);
    expect(rebuilds() - before).toBe(0);
    expect([...levels].sort()).toEqual(['high', 'low']);
    expect([...currents]).toEqual([true]);
  },
  120_000,
);
