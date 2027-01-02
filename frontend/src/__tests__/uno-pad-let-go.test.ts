/**
 * A pin of an Uno that was an output once, on its circuit
 * (velxio/velxio-prod#818).
 *
 * With its DDR bit at 0 the pin is an input like any other: the netlist has no
 * source there, the line goes where its resistors take it, and the program
 * reads what the circuit does to it. A line with a pull-up resistor that a
 * sketch pulled low and let go of, as a software I2C or a 1-Wire does, stayed
 * LOW for everybody on it. The Pico's is rp2040-pad-let-go.test.ts.
 */
import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { avrProgram } from './helpers/avrProgram';

vi.hoisted(() => {
  Object.assign(globalThis, { window: globalThis });
});
import { solvedLedBranch } from '../simulation/parts/ledBranch';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import { CircuitSimulationService } from '../simulation/spice/CircuitSimulationService';
import { useElectricalStore } from '../store/useElectricalStore';
import { getBoardSimulator } from '../store/useSimulatorStore';
import { boardBench, type BoardBench, type End, type Part } from './helpers/boardBench';

const [PINB, DDRB, PORTB] = [0x23, 0x24, 0x25];
const DDRD = 0x2a;
const [TCCR0A, TCCR0B, OCR0A] = [0x44, 0x45, 0x47];
const D8 = 1 << 0;
const D6 = 1 << 6;

const volts = (pin: string): number => {
  const { nodeVoltages, pinNetMap } = useElectricalStore.getState();
  return nodeVoltages[pinNetMap.get(`board:${pin}`)!];
};
/** What the page's debug helper tells of the circuit. */
const circuit = () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const page = globalThis as unknown as {
    __spiceDebug(): { rebuildCount: number; edgePath: { padSources: string[] } };
  };
  return page.__spiceDebug();
};
/** The pads that the loaded netlist has a source for. */
const sources = (): string[] => circuit().edgePath.padSources;

/** An Uno that waits. The test writes its registers, as a program would. */
async function uno(parts: Part[], wires: Array<[End, End]>) {
  const bench = await boardBench('arduino-uno', avrProgram('wait:\n  rjmp wait\n'), parts, wires);
  const { cpu } = bench.sim as unknown as {
    cpu: { writeData(addr: number, value: number): void; readData(addr: number): number };
  };
  return {
    bench,
    write: (addr: number, value: number) => cpu.writeData(addr, value),
    reads: (addr: number, bit: number) => (cpu.readData(addr) & bit ? 1 : 0),
  };
}

const resistor = (id: string, value: string): Part => ({
  id,
  metadataId: 'resistor',
  properties: { value },
});
/** A part from `pin` of the board to another of its pins. */
const between = (
  part: Part,
  ends: [string, string],
  pin: string,
  to: string,
): Array<[End, End]> => [
  [
    [part.id, ends[0]],
    ['board', pin],
  ],
  [
    [part.id, ends[1]],
    ['board', to],
  ],
];

/**
 * spi-console.ino: `l P` is pinMode(P, OUTPUT) and LOW, and `r P` is
 * pinMode(P, INPUT) and the answer of digitalRead(P), after an '='.
 */
const CONSOLE = readFileSync(
  new URL('./board-buses/fixtures/chips-spi-console/uno/spi-console.ino.hex', import.meta.url),
  'utf8',
);
async function ask(bench: BoardBench, line: string, board = 'board'): Promise<string> {
  const from = bench.textOf(board).length;
  (getBoardSimulator(board) as unknown as { serialWrite(text: string): void }).serialWrite(
    `${line}\n`,
  );
  const answer = () => /=([^\r\n]*)\r?\n/.exec(bench.textOf(board).slice(from));
  await bench.until(() => answer() !== null);
  // What it did has its solve, as between two commands that somebody types.
  await bench.run(300);
  return answer()![1].trim();
}

it('a line with a pull-up, pulled low and let go of: the pin beside it reads HIGH', async () => {
  const pullUp = resistor('r', '4700');
  const bench = await boardBench(
    'arduino-uno',
    CONSOLE,
    [pullUp],
    [
      ...between(pullUp, ['2', '1'], '8', '5V'),
      [
        ['board', '8'],
        ['board', '4'],
      ],
    ],
  );
  await bench.until(() => bench.text.includes('READY'));
  const read = [await ask(bench, 'r 4')];
  await ask(bench, 'l 8');
  read.push(await ask(bench, 'r 4'));
  await ask(bench, 'r 8');
  read.push(await ask(bench, 'r 4'));
  expect(read).toEqual(['1', '0', '1']);
  expect(volts('8')).toBeGreaterThan(4.5);
  // By its resistor, and by no source of the pin that had it: a source there
  // at the level the pin was read at looked the same, to this board alone.
  expect(sources()).toEqual([]);
}, 120_000);

it('two boards on a pulled-up line: each pulls low and lets go, the other reads it', async () => {
  const pullUp = resistor('r', '4700');
  const bench = await boardBench(
    'arduino-uno',
    CONSOLE,
    [pullUp],
    [
      ...between(pullUp, ['2', '1'], '8', '5V'),
      [
        ['board', '8'],
        ['other', '8'],
      ],
      [
        ['board', 'GND.1'],
        ['other', 'GND.1'],
      ],
    ],
    undefined,
    [{ id: 'other', kind: 'arduino-uno', program: CONSOLE }],
  );
  await bench.until(() => bench.text.includes('READY') && bench.textOf('other').includes('READY'));
  const here = (line: string) => ask(bench, line);
  const there = (line: string) => ask(bench, line, 'other');
  expect([await here('r 8'), await there('r 8')]).toEqual(['1', '1']);
  await here('l 8');
  expect(await there('r 8')).toBe('0');
  // The one that pulled lets go: the line is the resistor's again, for both.
  expect([await here('r 8'), await there('r 8')]).toEqual(['1', '1']);
  // And the other pulls it: the one that let go reads that, and not what it read last.
  await there('l 8');
  expect(await here('r 8')).toBe('0');
  expect([await there('r 8'), await here('r 8')]).toEqual(['1', '1']);
  expect(sources()).toEqual([]);
}, 180_000);

it('has no source on it: the line goes where its resistors take it', async () => {
  const [up, down] = [resistor('up', '10000'), resistor('down', '10000')];
  const { bench, write } = await uno(
    [up, down],
    [...between(up, ['1', '2'], '8', '5V'), ...between(down, ['1', '2'], '8', 'GND.1')],
  );
  const halfway = () => Math.abs(volts('8') - 2.5) < 0.1;
  await bench.until(halfway);
  expect(sources()).toEqual([]);

  write(DDRB, D8); // pinMode(8, OUTPUT), its latch LOW
  await bench.until(() => volts('8') < 0.1);
  expect(sources()).toEqual(['V_board_8']);
  write(DDRB, 0); // pinMode(8, INPUT)
  await bench.until(halfway);
  expect(sources()).toEqual([]);

  write(PORTB, D8);
  write(DDRB, D8); // an output again, HIGH
  await bench.until(() => volts('8') > 4.9);
  expect(sources()).toEqual(['V_board_8']);
  write(DDRB, 0);
  write(PORTB, 0);
  await bench.until(halfway);
  expect(sources()).toEqual([]);
});

it('has the pull-up of its latch while let go of with the latch HIGH, and no longer', async () => {
  // As pinMode(INPUT) does it after a HIGH: the DDR bit, then the latch. Two
  // pins on the line, so the program's reads are served beside the solve and
  // the pull that goes off moves no level of its own.
  const [up, down] = [resistor('up', '10000'), resistor('down', '10000')];
  const { bench, write } = await uno(
    [up, down],
    [
      ...between(up, ['1', '2'], '8', '5V'),
      ...between(down, ['1', '2'], '8', 'GND.1'),
      [
        ['board', '8'],
        ['board', '4'],
      ],
    ],
  );
  const at = (v: number) => () => Math.abs(volts('8') - v) < 0.05;
  write(PORTB, D8);
  write(DDRB, D8);
  await bench.until(() => volts('8') > 4.9);
  write(DDRB, 0);
  await bench.until(at(2.75)); // the pull's 45k beside the 10k to the supply
  write(PORTB, 0);
  await bench.until(at(2.5));
});

it('reads the button on it', async () => {
  const button = { id: 'button', metadataId: 'pushbutton' };
  const { bench, write, reads } = await uno(
    [button],
    between(button, ['1.l', '2.l'], '8', 'GND.1'),
  );
  write(PORTB, D8);
  write(DDRB, D8);
  await bench.run(100);
  write(DDRB, 0); // its latch stays HIGH: the pull-up
  await bench.run(100);
  expect(reads(PINB, D8)).toBe(1);
  bench.set('button', { pressed: true });
  await bench.until(() => reads(PINB, D8) === 0);
  bench.set('button', { pressed: false });
  await bench.until(() => reads(PINB, D8) === 1);
});

it('taken for a moment and let go of onto its pull-up, reads what the circuit says', async () => {
  // An LED to ground holds the pin under an input's LOW against the pull-up,
  // and is no strap: the pull comes on with its own level, and the circuit has
  // the last word. The netlist is the one that was loaded, and is not built again.
  const led = { id: 'led', metadataId: 'led', properties: { color: 'red' } };
  const { bench, write, reads } = await uno([led], between(led, ['A', 'C'], '8', 'GND.1'));
  write(PORTB, D8); // pinMode(8, INPUT_PULLUP)
  await bench.until(() => volts('8') > 1 && reads(PINB, D8) === 0);
  await bench.run(100);
  const decks = circuit().rebuildCount;
  // As a scan does: an output LOW for some microseconds, and an input with its pull-up again.
  write(PORTB, 0);
  write(DDRB, D8);
  write(DDRB, 0);
  write(PORTB, D8);
  await bench.run(200);
  expect(reads(PINB, D8)).toBe(0);
  expect(circuit().rebuildCount - decks).toBe(0);
});

it('the timer that had it puts no wave on it any more', async () => {
  const load = resistor('r', '10000');
  const { bench, write } = await uno([load], between(load, ['1', '2'], '6', 'GND.1'));
  // analogWrite(6, 127): fast PWM on OC0A, over 64.
  write(DDRD, D6);
  write(OCR0A, 127);
  write(TCCR0A, 0x83);
  write(TCCR0B, 3);
  await bench.until(() => Math.abs(volts('6') - 2.5) < 0.1);
  write(DDRD, 0); // pinMode(6, INPUT), and the timer runs on
  await bench.until(() => volts('6') < 0.1);
  write(DDRD, D6);
  await bench.until(() => Math.abs(volts('6') - 2.5) < 0.1);
});

/** Some `ms` of the program's own time, in steps of 3 ms. r24 to r26 are its counters. */
const rest = (ms: number, label: string) => `
  ldi r26, ${Math.max(1, Math.round(ms / 3.072))}
${label}o:
  ldi r25, 64
${label}r:
  dec r24
  brne ${label}r
  dec r25
  brne ${label}r
  dec r26
  brne ${label}o
`;

/**
 * D7 feeds a divider of two 10 k that A0 reads, with 100 nF on it. The program
 * takes D7 for two instructions and lets go; a tenth of a second later it
 * drives it HIGH, converts A0 after 12 ms, sends the high byte and lets go.
 */
const POWER_AND_READ = avrProgram(`
  ldi r16, 0x08
  sts 0xC1, r16      ; the transmitter on
  ldi r16, 0x60
  sts 0x7C, r16      ; ADMUX: A0 against AVcc, its high byte
loop:
  sbi 0x0a, 7        ; D7 an output for a moment
  sbi 0x0b, 7
  cbi 0x0a, 7
  cbi 0x0b, 7
${rest(100, 'a')}
  sbi 0x0a, 7        ; and for the reading
  sbi 0x0b, 7
${rest(12, 'b')}
  ldi r16, 0xC7
  sts 0x7A, r16      ; ADCSRA: convert
busy:
  lds r16, 0x7A
  sbrc r16, 6
  rjmp busy
  lds r17, 0x79      ; ADCH
  sts 0xC6, r17
  cbi 0x0a, 7
  cbi 0x0b, 7
${rest(100, 'c')}
  rjmp loop
`);

it('taken for a moment and then for good: a conversion reads what it drives', async () => {
  // The first take asks for a netlist with the pin as a source and finds it let
  // go of again. The second is the one that counts, and the ADC waits for its
  // netlist as it does for any edge: the reading was 0, eleven times of fourteen.
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const divider = [resistor('top', '10000'), resistor('low', '10000')];
  const cap: Part = { id: 'c', metadataId: 'capacitor', properties: { value: '100n' } };
  const bench = await boardBench(
    'arduino-uno',
    POWER_AND_READ,
    [...divider, cap],
    [
      ...between(divider[0], ['1', '2'], '7', 'A0'),
      ...between(divider[1], ['1', '2'], 'A0', 'GND.1'),
      ...between(cap, ['1', '2'], 'A0', 'GND.1'),
    ],
  );
  await bench.run(500);
  const from = bench.text.length;
  await bench.run(2000);
  const readings = [...bench.text.slice(from)].map((c) => c.charCodeAt(0));
  expect(readings.length).toBeGreaterThan(5);
  // Half of 5 V is 128 of 255.
  expect(readings.filter((high) => Math.abs(high - 128) > 8)).toEqual([]);
}, 120_000);

/** A conversion of A0, its high byte in r17. */
const convert = (label: string) => `
  ldi r16, 0xC7
  sts 0x7A, r16      ; ADCSRA: convert
${label}:
  lds r16, 0x7A
  sbrc r16, 6
  rjmp ${label}
  lds r17, 0x79      ; ADCH
`;

/**
 * The same pin and divider with 4.7 uF on A0: it charges to 2.5 V over 5 k,
 * in 23.5 ms. The program takes D7 for two instructions, lets go and converts
 * A0 at once, as a scan beside a sensor does. 8 ms later it drives D7 HIGH,
 * converts after 4 ms, sends the high byte and lets the capacitor go down.
 */
const SCAN_THEN_POWER_AND_READ = avrProgram(`
  ldi r16, 0x08
  sts 0xC1, r16      ; the transmitter on
  ldi r16, 0x60
  sts 0x7C, r16      ; ADMUX: A0 against AVcc, its high byte
loop:
  sbi 0x0a, 7        ; D7 an output for a moment
  sbi 0x0b, 7
  cbi 0x0a, 7
  cbi 0x0b, 7
  ldi r16, 0xC7
  sts 0x7A, r16      ; ADCSRA: convert, with the pin let go of
first:
  lds r16, 0x7A
  sbrc r16, 6
  rjmp first
${rest(8, 'a')}
  sbi 0x0a, 7        ; and for the reading
  sbi 0x0b, 7
${rest(4, 'b')}
  ldi r16, 0xC7
  sts 0x7A, r16
second:
  lds r16, 0x7A
  sbrc r16, 6
  rjmp second
  lds r17, 0x79      ; ADCH
  sts 0xC6, r17
  cbi 0x0a, 7
  cbi 0x0b, 7
${rest(300, 'c')}
  rjmp loop
`);

it('scanned, converted, then taken for good: the charge is read from that take', async () => {
  // The conversion after the scan finds the pin let go of and the loaded
  // netlist right: it waits for nothing, and nothing began there. The take that
  // follows, in the same frame or not, asks for its own netlist, the ADC waits
  // for it, and the capacitor charges from that take: 0.41 V after 4.2 ms, 21
  // of 255. From the scan, 8 ms before, it read 51; with nobody asked, 0.
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const divider = [resistor('top', '10000'), resistor('low', '10000')];
  const cap: Part = { id: 'c', metadataId: 'capacitor', properties: { value: '4.7u' } };
  const bench = await boardBench(
    'arduino-uno',
    SCAN_THEN_POWER_AND_READ,
    [...divider, cap],
    [
      ...between(divider[0], ['1', '2'], '7', 'A0'),
      ...between(divider[1], ['1', '2'], 'A0', 'GND.1'),
      ...between(cap, ['1', '2'], 'A0', 'GND.1'),
    ],
  );
  await bench.run(500);
  const from = bench.text.length;
  await bench.run(4000);
  const readings = [...bench.text.slice(from)].map((c) => c.charCodeAt(0));
  expect(readings.length).toBeGreaterThan(8);
  expect(readings.filter((high) => Math.abs(high - 21) > 6)).toEqual([]);
}, 120_000);

/**
 * The same circuit, and no conversion between the scan and the take: `scanned`
 * is taken for two instructions and let go of, and 8 ms later D7 is driven
 * HIGH for good, converted after 3 ms and let go of.
 */
const scanThenPower = (scanned: number) =>
  avrProgram(`
  ldi r16, 0x08
  sts 0xC1, r16      ; the transmitter on
  ldi r16, 0x60
  sts 0x7C, r16      ; ADMUX: A0 against AVcc, its high byte
loop:
  sbi 0x0a, ${scanned}
  sbi 0x0b, ${scanned}
  cbi 0x0a, ${scanned}
  cbi 0x0b, ${scanned}
${rest(8, 'a')}
  sbi 0x0a, 7
  sbi 0x0b, 7
${rest(3, 'b')}
${convert('c')}
  sts 0xC6, r17
  cbi 0x0a, 7
  cbi 0x0b, 7
${rest(304, 'd')}
  rjmp loop
`);

it.each([
  ['the pin itself', 7],
  ['another pin', 2],
])(
  'taken for good after a scan of %s, with nobody looking between: charged from that take',
  async (_which, scanned) => {
    // The netlist that the take asks for solves a state that began at the take.
    // It began at the first edge that had asked, the scan's, 8 ms before: the
    // capacitor read 52 of 255 where it has 15, whichever pin was scanned.
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const divider = [resistor('top', '10000'), resistor('low', '10000')];
    const held = resistor('k', '10000');
    const cap: Part = { id: 'c', metadataId: 'capacitor', properties: { value: '4.7u' } };
    const bench = await boardBench(
      'arduino-uno',
      scanThenPower(scanned),
      [...divider, held, cap],
      [
        ...between(divider[0], ['1', '2'], '7', 'A0'),
        ...between(divider[1], ['1', '2'], 'A0', 'GND.1'),
        ...between(cap, ['1', '2'], 'A0', 'GND.1'),
        ...between(held, ['1', '2'], '2', '5V'),
      ],
    );
    await bench.run(500);
    const from = bench.text.length;
    await bench.run(2500);
    const readings = [...bench.text.slice(from)].map((c) => c.charCodeAt(0));
    expect(readings.length).toBeGreaterThan(5);
    expect(readings.filter((high) => Math.abs(high - 15) > 5)).toEqual([]);
  },
  120_000,
);

/** D2 an output LOW for 10 ms of every 50, by its DDR bit alone: its latch stays LOW. */
const SINK_A_FIFTH = avrProgram(`
loop:
  sbi 0x0a, 2
${rest(10, 'a')}
  cbi 0x0a, 2
${rest(40, 'b')}
  rjmp loop
`);

it('sinks an LED for a fifth of the time: the LED is lit for its share of the frames', async () => {
  // With the source left in the netlist the LED was lit for good. A netlist
  // that waited to see whether the pin stays driven never had it: dark for good.
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const led: Part = { id: 'led', metadataId: 'led', properties: { color: 'red' } };
  const series = resistor('rl', '220');
  const bench = await boardBench(
    'arduino-uno',
    SINK_A_FIFTH,
    [led, series],
    [
      [
        ['board', '5V'],
        ['rl', '1'],
      ],
      [
        ['rl', '2'],
        ['led', 'A'],
      ],
      [
        ['led', 'C'],
        ['board', '2'],
      ],
    ],
  );
  await bench.run(500);
  let lit = 0;
  const FRAMES = 150;
  for (let frame = 0; frame < FRAMES; frame++) {
    await bench.run(16);
    const reading = solvedLedBranch('v_led_sense');
    if (reading.kind === 'lit' && reading.brightness > 0.05) lit++;
  }
  expect(lit / FRAMES).toBeGreaterThan(0.1);
  expect(lit / FRAMES).toBeLessThan(0.4);
}, 120_000);

/**
 * D7 charges the capacitor on A0 until a conversion reads it full, says so
 * (0xFF) and goes on for 49 ms. Then it is made an input as pinMode(INPUT) does
 * it: the direction, then the latch. `then` is what the program does with the
 * pin from there. It sends what a conversion reads after that, and waits for
 * the capacitor to be empty.
 */
const chargeAndLetGo = (then: string) =>
  avrProgram(`
  ldi r16, 0x08
  sts 0xC1, r16      ; UCSR0B: the transmitter
  ldi r16, 0x60
  sts 0x7C, r16      ; ADMUX: AVcc, left adjusted, A0
loop:
  sbi 0x0a, 7
  sbi 0x0b, 7
full:
${convert('f')}
  cpi r17, 240
  brlo full
  ldi r16, 0xFF
  sts 0xC6, r16
${rest(49, 'z')}
  cbi 0x0a, 7
  cbi 0x0b, 7
${then}
${convert('g')}
  sts 0xC6, r17
  cbi 0x0a, 7
empty:
${convert('h')}
  cpi r17, 8
  brsh empty
  rjmp loop
`);

/** The Uno with D7 on A0 through 220 ohms, and 1 uF and 10 k from A0 to ground. */
const onACapacitor = (program: string) => {
  const series = resistor('rs', '220');
  const bleed = resistor('rb', '10000');
  const cap: Part = { id: 'c', metadataId: 'capacitor', properties: { value: '1u' } };
  return boardBench(
    'arduino-uno',
    program,
    [series, bleed, cap],
    [
      ...between(series, ['1', '2'], '7', 'A0'),
      ...between(bleed, ['1', '2'], 'A0', 'GND.1'),
      ...between(cap, ['1', '2'], 'A0', 'GND.1'),
    ],
  );
};

it('made an input after it charged a capacitor, leaves the charge to the circuit', async () => {
  // pinMode(INPUT) clears the latch of a pin that was HIGH, and the pin manager
  // tells that level too. The netlist has the source of the pin until it is
  // built again, and that source followed the latch to 0 V: the capacitor was
  // empty, through the 220 ohms that had charged it, before the program read
  // it 3 ms later. A real one has lost a quarter of its charge by then, through
  // the 10 k beside it; the netlist still has the pin at the supply, and reads
  // it full. (The netlist built without the pin has the capacitor empty at
  // once, which is another matter: nobody gets a turn to build it here.)
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const bench = await onACapacitor(chargeAndLetGo(rest(3, 'a')));
  const readings: number[] = [];
  for (let cycle = 0; cycle < 4; cycle++) {
    const from = bench.text.length;
    await bench.until(() => bench.text.length > from, 8000);
    expect(bench.text.charCodeAt(from)).toBe(0xff);
    // The pin is let go of within these frames, and read.
    for (let frame = 0; frame < 6 && bench.text.length < from + 2; frame++) bench.frame();
    expect(bench.text.length).toBe(from + 2);
    readings.push(bench.text.charCodeAt(from + 1));
  }
  expect(readings.filter((high) => high < 240)).toEqual([]);
}, 120_000);

/** D7 an input for 100 ms, then an output with its latch LOW; A0 is read 3 ms and 60 ms later. */
const TAKE_LOW_AND_READ = avrProgram(`
  ldi r16, 0x08
  sts 0xC1, r16      ; UCSR0B: the transmitter
  ldi r16, 0x60
  sts 0x7C, r16      ; ADMUX: AVcc, left adjusted, A0
loop:
  cbi 0x0a, 7
${rest(100, 'a')}
  sbi 0x0a, 7        ; pinMode(OUTPUT): no level moves, the pin read LOW
${rest(3, 'b')}
${convert('g')}
  sts 0xC6, r17
${rest(60, 'c')}
${convert('h')}
  sts 0xC6, r17
  rjmp loop
`);

it('driven LOW with no level moving, long after it was let go of: the circuit counts from that take', async () => {
  // A0 is on 5 V over 10 k and on D7 over 10 k, with 1 uF to ground: at 5 V
  // while D7 is an input, and on its way to 2.5 V, with 5 ms, from the moment
  // D7 drives LOW. The netlist of that came with the throttled request of the
  // pin manager, nobody waited for it and it began when it was built: the
  // conversion 3 ms after the take read 255 or 128, as the throttle fell.
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const up = resistor('up', '10000');
  const series = resistor('rs', '10000');
  const cap: Part = { id: 'c', metadataId: 'capacitor', properties: { value: '1u' } };
  const bench = await boardBench(
    'arduino-uno',
    TAKE_LOW_AND_READ,
    [up, series, cap],
    [
      ...between(up, ['1', '2'], '5V', 'A0'),
      ...between(series, ['1', '2'], '7', 'A0'),
      ...between(cap, ['1', '2'], 'A0', 'GND.1'),
    ],
  );
  await bench.until(() => bench.text.length >= 10, 30000);
  const readings = [...bench.text.slice(0, 10)].map((c) => c.charCodeAt(0));
  // 2.5 V + 2.5 V * exp(-3.1 / 5), of 255.
  for (const soon of readings.filter((_, k) => k % 2 === 0))
    expect(Math.abs(soon - 196)).toBeLessThan(6);
  for (const settled of readings.filter((_, k) => k % 2 === 1))
    expect(Math.abs(settled - 128)).toBeLessThan(3);
}, 120_000);

it('made an input and then driven LOW: the capacitor that it had charged is empty', async () => {
  // The source that the netlist still has of the pin stays where the board left
  // it while the pin is an input, at the supply. pinMode(OUTPUT) with the latch
  // LOW moves no level, so no edge told the circuit: the line stayed at 5 V until
  // the next netlist, and a conversion 6 ms after read the capacitor full, 249,
  // where 220 ohms have emptied it.
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const bench = await onACapacitor(chargeAndLetGo(`  sbi 0x0a, 7\n${rest(6, 'a')}`));
  await bench.until(() => bench.text.length >= 12, 9000);
  const readings = [...bench.text].map((c) => c.charCodeAt(0)).filter((high) => high !== 0xff);
  expect(readings.length).toBeGreaterThan(4);
  expect(readings.filter((high) => high > 4)).toEqual([]);
}, 120_000);

/**
 * D7 feeds a divider with a capacitor (10 k to A0, 10 k and 4.7 uF from A0 to
 * ground: 2.5 V, with 23.5 ms), and D2 has a resistor to ground. `takes` are
 * the two of a loop, 9 ms apart; A0 is read 3 ms after the second, and the loop
 * rests 300 ms with D7 LOW or let go of, as `rests` says. `first` is what the
 * program does once, before its loop.
 */
const twoPins = (takes: [string, string], rests: string, first = '') =>
  avrProgram(`
  ldi r16, 0x08
  sts 0xC1, r16      ; UCSR0B: the transmitter
  ldi r16, 0x60
  sts 0x7C, r16      ; ADMUX: AVcc, left adjusted, A0
${first}
loop:
${takes[0]}
${rest(9, 'a')}
${takes[1]}
${rest(3, 'b')}
${convert('g')}
  sts 0xC6, r17
${rests}
${rest(304, 'c')}
  rjmp loop
`);
const POWER_D7 = '  sbi 0x0a, 7\n  sbi 0x0b, 7';
const TAKE_D2 = (high: boolean) => `  sbi 0x0a, 2${high ? '\n  sbi 0x0b, 2' : ''}`;
const LET_GO_OF_BOTH = '  cbi 0x0a, 7\n  cbi 0x0b, 7\n  cbi 0x0a, 2\n  cbi 0x0b, 2';
/** 2.5 V * (1 - exp(-t / 23.5 ms)), of 255: after the 12.4 ms of both rests, and after the 3.2 ms of the last. */
const [CHARGED_FROM_FIRST, CHARGED_FROM_SECOND] = [52, 16];

/**
 * The solver of this bench answers before the board runs again, and the
 * page's takes some tens of milliseconds, in which the program goes on. This
 * adds `ms` to each of its solves from `start()` on, until `restore()`, and
 * counts the edges and the takes that reach the circuit during the turn of a
 * rebuild, each by its pin and its level (`whileLoading`): a test of what
 * happens then has to see the one it is about.
 */
type Told = 'handleMcuEdge' | 'handlePadTaken';
function slowSolver(ms: number) {
  const solver = NgSpiceNodeAdapter.prototype;
  const solve = solver.solve;
  let slow = false;
  const seen = new Map<string, number>();
  const slowed = vi.spyOn(solver, 'solve').mockImplementation(async function (
    this: NgSpiceNodeAdapter,
    ...args
  ) {
    if (slow) await new Promise((resolve) => setTimeout(resolve, ms));
    return solve.apply(this, args);
  });
  const service = CircuitSimulationService.prototype;
  const counted = (['handleMcuEdge', 'handlePadTaken'] as const).map((name) => {
    const real = service[name] as (...args: unknown[]) => Promise<void>;
    return vi.spyOn(service, name).mockImplementation(function (
      this: CircuitSimulationService,
      ...args: unknown[]
    ) {
      if (slow && this.debugState().rebuilding) {
        const key = `${name} ${String(args[1])} ${args[2] ? 'HIGH' : 'LOW'}`;
        seen.set(key, (seen.get(key) ?? 0) + 1);
      }
      return real.apply(this, args);
    } as never);
  });
  return {
    start: () => void (slow = true),
    restore: () => {
      slowed.mockRestore();
      for (const spy of counted) spy.mockRestore();
    },
    /** How many times `pin` was told to the circuit at that level, by an edge or by a take, in such a turn. */
    whileLoading: (told: Told, pin: string, high: boolean) =>
      seen.get(`${told} ${pin} ${high ? 'HIGH' : 'LOW'}`) ?? 0,
  };
}

/**
 * The readings of `program` on that circuit, after the loop that starts it.
 * `other`: the pin with the resistor to ground. `slowMs`: what each solve
 * takes longer from there on; in at least half of the loops read then, each
 * pin of `lands` has to go HIGH during the turn of a rebuild.
 */
async function readingsOfTwoPins(
  program: string,
  count: number,
  {
    other = '2',
    slowMs = 0,
    lands = ['7'],
  }: { other?: string; slowMs?: number; lands?: string[] } = {},
): Promise<number[]> {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const cap: Part = { id: 'c', metadataId: 'capacitor', properties: { value: '4.7u' } };
  const [top, low, k] = [
    resistor('top', '10000'),
    resistor('low', '10000'),
    resistor('k', '10000'),
  ];
  const slow = slowMs > 0 ? slowSolver(slowMs) : null;
  try {
    const bench = await boardBench(
      'arduino-uno',
      program,
      [top, low, k, cap],
      [
        ...between(top, ['1', '2'], '7', 'A0'),
        ...between(low, ['1', '2'], 'A0', 'GND.1'),
        ...between(cap, ['1', '2'], 'A0', 'GND.1'),
        ...between(k, ['1', '2'], other, 'GND.1'),
      ],
    );
    await bench.until(() => bench.text.length >= 1, 30000);
    slow?.start();
    await bench.until(() => bench.text.length >= count + 1, 60000);
    for (const pin of slow ? lands : []) {
      expect(slow!.whileLoading('handleMcuEdge', pin, true)).toBeGreaterThanOrEqual(count / 2);
    }
    return [...bench.text.slice(1, count + 1)].map((c) => c.charCodeAt(0));
  } finally {
    slow?.restore();
  }
}

it.each([
  ['LOW', false],
  ['HIGH', true],
])(
  'the pin that charges a capacitor and, 9 ms later, another one driven %s: the charge counts from the first',
  async (_level, high) => {
    // Both are taken before the circuit has its turn, and its netlist has the
    // two. The last take dated it: the charge began at D2, which reaches
    // nothing that stores, and A0 read the 3 ms after it, 16.
    const readings = await readingsOfTwoPins(twoPins([POWER_D7, TAKE_D2(high)], LET_GO_OF_BOTH), 6);
    for (const reading of readings) expect(Math.abs(reading - CHARGED_FROM_FIRST)).toBeLessThan(5);
  },
  120_000,
);

it.each([
  ['LOW', false],
  ['HIGH', true],
])(
  'a pin driven %s and, 9 ms later, the one that charges a capacitor: the charge counts from the second',
  async (_level, high) => {
    // The other order, which the first take of the two would date 9 ms early.
    const readings = await readingsOfTwoPins(twoPins([TAKE_D2(high), POWER_D7], LET_GO_OF_BOTH), 6);
    for (const reading of readings) expect(Math.abs(reading - CHARGED_FROM_SECOND)).toBeLessThan(5);
  },
  120_000,
);

it('a pin that stays an output charges a capacitor, and another is taken 9 ms later: the charge counts from its edge', async () => {
  // D7 never leaves the netlist here: its edge is answered as an edge. The take
  // of D2, which has no source yet, came before that answer in the same frame
  // and dated it, so the charge began at D2 again.
  const readings = await readingsOfTwoPins(
    twoPins(['  sbi 0x0b, 7', TAKE_D2(false)], '  cbi 0x0b, 7\n  cbi 0x0a, 2', '  sbi 0x0a, 7'),
    6,
  );
  for (const reading of readings) expect(Math.abs(reading - CHARGED_FROM_FIRST)).toBeLessThan(5);
}, 120_000);

/** D7 HIGH for 60 ms, an input for 12 ms, an output with its latch LOW; A0 is read 3 ms later. */
const LET_GO_AND_TAKE_LOW = avrProgram(`
  ldi r16, 0x08
  sts 0xC1, r16      ; UCSR0B: the transmitter
  ldi r16, 0x60
  sts 0x7C, r16      ; ADMUX: AVcc, left adjusted, A0
loop:
  sbi 0x0b, 7
  sbi 0x0a, 7
${rest(60, 'q')}
  cbi 0x0a, 7
  cbi 0x0b, 7
${rest(12, 'a')}
  sbi 0x0a, 7        ; while the netlist without the pin is being loaded
${rest(3, 'b')}
${convert('g')}
  sts 0xC6, r17
${rest(200, 'c')}
  rjmp loop
`);

it('taken again while the netlist without it is loaded: the circuit counts from that take', async () => {
  // The solver of this bench answers before the board runs again. The page's
  // takes some tens of milliseconds, and a pin that is let go of and taken
  // 12 ms later is taken while the netlist without it loads. It still had its
  // old source then: the take went to that one, the netlist that loaded had
  // no pin, and the one with it came with nobody waiting. A0, on 5 V over 10 k
  // and on D7 over 10 k with 1 uF, read 255 or 128 where it is 197, 3 ms on
  // its way from 5 V to 2.5 V.
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const slow = slowSolver(10);
  const up = resistor('up', '10000');
  const series = resistor('rs', '10000');
  const cap: Part = { id: 'c', metadataId: 'capacitor', properties: { value: '1u' } };
  const bench = await boardBench(
    'arduino-uno',
    LET_GO_AND_TAKE_LOW,
    [up, series, cap],
    [
      ...between(up, ['1', '2'], '5V', 'A0'),
      ...between(series, ['1', '2'], '7', 'A0'),
      ...between(cap, ['1', '2'], 'A0', 'GND.1'),
    ],
  );
  await bench.run(400);
  slow.start();
  const from = bench.text.length;
  let whileLoading = 0;
  try {
    await bench.until(() => bench.text.length >= from + 8, 60000);
    whileLoading = slow.whileLoading('handlePadTaken', '7', false);
  } finally {
    slow.restore();
  }
  // The take of half of those loops, at least, came while a netlist loaded.
  expect(whileLoading).toBeGreaterThanOrEqual(4);
  const readings = [...bench.text.slice(from, from + 8)].map((c) => c.charCodeAt(0));
  for (const reading of readings) expect(Math.abs(reading - 196)).toBeLessThan(6);
}, 180_000);

/** What a loop of the circuit above starts with: the transmitter, and A0 left adjusted. */
const SERIAL_AND_A0 = `
  ldi r16, 0x08
  sts 0xC1, r16      ; UCSR0B: the transmitter
  ldi r16, 0x60
  sts 0x7C, r16      ; ADMUX: AVcc, left adjusted, A0`;

it('made an output and driven HIGH 18 ms later, while its netlist loads: the charge counts from the HIGH', async () => {
  // pinMode(OUTPUT), a short delay, digitalWrite(HIGH), and a reading. The
  // netlist with the pin takes the page some tens of milliseconds, and the
  // HIGH comes while it loads: that level went back on the new netlist's
  // timeline for the window that closes later, the wait of the ADC ended
  // before, and A0 read 0, the circuit with the pin LOW.
  const program = avrProgram(`${SERIAL_AND_A0}
loop:
  sbi 0x0a, 7        ; pinMode(OUTPUT), LOW
${rest(18, 'q')}
  sbi 0x0b, 7        ; HIGH, while the netlist with the pin loads
${rest(3, 'b')}
${convert('g')}
  sts 0xC6, r17
  cbi 0x0a, 7
  cbi 0x0b, 7
${rest(304, 'c')}
  rjmp loop
`);
  const readings = await readingsOfTwoPins(program, 6, { slowMs: 25 });
  for (const reading of readings) expect(Math.abs(reading - CHARGED_FROM_SECOND)).toBeLessThan(5);
}, 180_000);

it.each([
  [15, 10],
  [21, 25],
])(
  'driven HIGH while its netlist loads, 9 ms after another pin moved: the charge counts from its own edge (%d ms in, a solve %d ms longer)',
  async (lead, slowMs) => {
    // D2 has its source all along, and its edge waits for its answer behind
    // the netlist that D7 asked for. When that answer came, the levels had
    // D7's HIGH too, put back on the new timeline, and it was dated by D2's
    // edge: the charge had 9 ms more, 52. In the second row both edges come
    // in one frame of the board and the window of D2's edge closes before
    // the netlist is done: nothing was pending then, the wait of the ADC
    // ended with the pin LOW in the circuit, and A0 read 0.
    const program = avrProgram(`${SERIAL_AND_A0}
  sbi 0x0a, 2
loop:
  sbi 0x0a, 7        ; pinMode(OUTPUT), LOW
${rest(lead, 'q')}
  sbi 0x0b, 2        ; the other pin, while the netlist with D7 loads
${rest(9, 'a')}
  sbi 0x0b, 7        ; HIGH: the charge begins here
${rest(3, 'b')}
${convert('g')}
  sts 0xC6, r17
  cbi 0x0a, 7
  cbi 0x0b, 7
  cbi 0x0b, 2
${rest(304, 'c')}
  rjmp loop
`);
    const readings = await readingsOfTwoPins(program, 6, { slowMs });
    for (const reading of readings) expect(Math.abs(reading - CHARGED_FROM_SECOND)).toBeLessThan(5);
  },
  180_000,
);

/** The same charge after the 21.5 ms of a rest of 18 ms and one of 3. */
const CHARGED_FROM_18_MS_BEFORE = 76;

it.each([
  [15, 25],
  [21, 25],
])(
  'driven HIGH while its netlist loads, and another pin goes HIGH 18 ms later: the charge counts from its own edge (%d ms in, a solve %d ms longer)',
  async (lead, slowMs) => {
    // The two edges of the rows above in the other order: D7 begins the
    // charge while the netlist that it asked for loads, and D2, which has
    // only a resistor, goes HIGH 18 ms later, with the turn of that netlist
    // still running. The answer that the turn ends with was dated by the last
    // edge, D2's: the charge lost its first 18 ms, and A0 read 15.
    const program = avrProgram(`${SERIAL_AND_A0}
  sbi 0x0a, 2
loop:
  sbi 0x0a, 7        ; pinMode(OUTPUT), LOW
${rest(lead, 'q')}
  sbi 0x0b, 7        ; HIGH, while the netlist with D7 loads: the charge begins here
${rest(18, 'a')}
  sbi 0x0b, 2        ; the other pin
${rest(3, 'b')}
${convert('g')}
  sts 0xC6, r17
  cbi 0x0a, 7
  cbi 0x0b, 7
  cbi 0x0b, 2
${rest(304, 'c')}
  rjmp loop
`);
    const readings = await readingsOfTwoPins(program, 6, { slowMs, lands: ['7', '2'] });
    for (const reading of readings) {
      expect(Math.abs(reading - CHARGED_FROM_18_MS_BEFORE)).toBeLessThan(5);
    }
  },
  180_000,
);

it('a pin that stays an output is read 3 ms after it goes HIGH, in the middle of the rest after another was let go of', async () => {
  // The loop above at 21 ms (D7 taken, D2 and D7 HIGH while its netlist
  // loads, A0 read, D7 let go of) and, 150 ms into its rest, D4, which is an
  // output all along: HIGH into a divider of its own with a capacitor, and A1
  // read 3 ms later. No netlist loads then. The window that closed while the
  // netlist without D7 loaded was dropped, which left the circuit taking
  // every edge for one of a run: D4's got no answer, its conversion had
  // nothing to wait for, and A1 read 0.
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const program = avrProgram(`
  ldi r16, 0x08
  sts 0xC1, r16      ; UCSR0B: the transmitter
  sbi 0x0a, 2
  sbi 0x0a, 4
loop:
  ldi r16, 0x60
  sts 0x7C, r16      ; ADMUX: AVcc, left adjusted, A0
  sbi 0x0a, 7        ; pinMode(OUTPUT), LOW
${rest(21, 'q')}
  sbi 0x0b, 2
${rest(9, 'a')}
  sbi 0x0b, 7        ; HIGH: the charge of A0 begins here
${rest(3, 'b')}
${convert('g')}
  sts 0xC6, r17
  cbi 0x0a, 7
  cbi 0x0b, 7
  cbi 0x0b, 2
${rest(150, 'm')}
  ldi r16, 0x61
  sts 0x7C, r16      ; ADMUX: A1
  sbi 0x0b, 4        ; HIGH: the charge of A1 begins here
${rest(3, 'n')}
${convert('h')}
  sts 0xC6, r17
  cbi 0x0b, 4
${rest(154, 'c')}
  rjmp loop
`);
  const divider = (id: string, pin: string, adc: string): [Part[], Array<[End, End]>] => {
    const [top, low] = [resistor(`top${id}`, '10000'), resistor(`low${id}`, '10000')];
    const cap: Part = { id: `c${id}`, metadataId: 'capacitor', properties: { value: '4.7u' } };
    return [
      [top, low, cap],
      [
        ...between(top, ['1', '2'], pin, adc),
        ...between(low, ['1', '2'], adc, 'GND.1'),
        ...between(cap, ['1', '2'], adc, 'GND.1'),
      ],
    ];
  };
  const [partsA, wiresA] = divider('a', '7', 'A0');
  const [partsB, wiresB] = divider('b', '4', 'A1');
  const k = resistor('k', '10000');
  const slow = slowSolver(25);
  try {
    const bench = await boardBench(
      'arduino-uno',
      program,
      [...partsA, ...partsB, k],
      [...wiresA, ...wiresB, ...between(k, ['1', '2'], '2', 'GND.1')],
    );
    // The first loop starts the circuit: its two readings.
    await bench.until(() => bench.text.length >= 2, 30000);
    slow.start();
    await bench.until(() => bench.text.length >= 14, 60000);
    expect(slow.whileLoading('handleMcuEdge', '7', true)).toBeGreaterThanOrEqual(3);
    const readings = [...bench.text.slice(2, 14)].map((c) => c.charCodeAt(0));
    for (const reading of readings) expect(Math.abs(reading - CHARGED_FROM_SECOND)).toBeLessThan(5);
  } finally {
    slow.restore();
  }
}, 180_000);

it('the pin that charges a capacitor and, 9 ms later, a new duty on an LED beside it: the charge counts from the pin', async () => {
  // D6 fades a load with nothing that stores. Its new duty dated the netlist
  // that the take of D7 had asked for, and the charge began at the duty.
  const program = avrProgram(`${SERIAL_AND_A0}
  sbi 0x0a, 6
  ldi r16, 0x83
  sts ${TCCR0A}, r16 ; fast PWM on OC0A, which is D6
  ldi r16, 3
  sts ${TCCR0B}, r16
  ldi r20, 60
  sts ${OCR0A}, r20
loop:
${POWER_D7}
${rest(9, 'a')}
  ldi r18, 20
  add r20, r18
  sts ${OCR0A}, r20  ; another duty
${rest(3, 'b')}
${convert('g')}
  sts 0xC6, r17
  cbi 0x0a, 7
  cbi 0x0b, 7
${rest(304, 'c')}
  rjmp loop
`);
  const readings = await readingsOfTwoPins(program, 6, { other: '6' });
  for (const reading of readings) expect(Math.abs(reading - CHARGED_FROM_FIRST)).toBeLessThan(5);
}, 180_000);
