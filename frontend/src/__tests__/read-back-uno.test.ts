/**
 * What an Uno reads on one pin right after it moved another one
 * (velxio/velxio-prod#645, #646).
 *
 * The pins of these circuits feel each other through the parts between them,
 * and the programs read as fast as the chip can: one instruction after the
 * one that moved a pin, which is what the chip's synchronizer asks for. They
 * run on the app's own store, engine, connectors and solvers.
 */
import { describe, expect, it, vi } from 'vitest';
import { avrProgram } from './helpers/avrProgram';

vi.hoisted(() => {
  Object.assign(globalThis, { window: globalThis });
});
import '../simulation/parts/ProtocolParts';
import { __setStateEngineForTests } from '../simulation/readBack/stateSolver';
import { boardBench, type BoardBench, type End, type Part } from './helpers/boardBench';
import { GatedEngine, readBackHolds } from './helpers/readBackHolds';

const USART = `
  ldi r16, 0x08
  sts 0xC1, r16      ; UCSR0B: the transmitter is on
`;
const send = (register: string) => `
wait_${register}:
  lds r16, 0xC0      ; UCSR0A
  sbrs r16, 5        ; until the data register is empty
  rjmp wait_${register}
  sts 0xC6, ${register}
`;

/** Two rows (D2, D3), pulled LOW one at a time, and two columns (D8, D9) with their pull-ups. */
const scan = (rest: string) =>
  avrProgram(`
  ${USART}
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
  ${rest}
  cp r18, r17
  breq scan
  mov r17, r18
  ori r18, 0x40
  sts 0xC6, r18
  rjmp scan
`);
/** As fast as the chip can. */
const SCAN = scan('');
/** With most of a millisecond between two scans. */
const EASY_SCAN = scan(`
  ldi r25, 16
rest:
  dec r24
  brne rest
  dec r25
  brne rest
`);
/** What they send for the contacts that are closed: bit 2 * row + column is 0. */
const keys = (...closed: number[]) =>
  String.fromCharCode(0x40 | closed.reduce((bits, key) => bits & ~(1 << key), 0xf));

const buttons: Part[] = [0, 1, 2, 3].map((k) => ({ id: `key${k}`, metadataId: 'pushbutton' }));
const matrix: Array<[End, End]> = buttons.flatMap(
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

describe('an Uno that scans a matrix of single buttons', () => {
  it('sees each of them, alone and with others', async () => {
    const bench = await boardBench('arduino-uno', SCAN, buttons, matrix);
    let seen = '';
    const now = async (...closed: number[]) => {
      seen += keys(...closed);
      await bench.until(() => bench.text.length >= seen.length);
      await bench.run(50);
      expect(bench.text).toBe(seen);
    };
    await now();
    bench.set('key1', { pressed: true });
    await now(1);
    bench.set('key2', { pressed: true });
    await now(1, 2);
    bench.set('key1', { pressed: false });
    await now(2);
    bench.set('key2', { pressed: false });
    await now();
    // Two on one row and one on the other: with no diodes the fourth reads closed too.
    bench.set('key0', { pressed: true });
    await now(0);
    bench.set('key1', { pressed: true });
    await now(0, 1);
    bench.set('key2', { pressed: true });
    await now(0, 1, 2, 3);
    // A scan as fast as the chip can runs here at a thirtieth of its speed,
    // and at a fortieth since a row that is let go of tells the circuit so
    // (velxio/velxio-prod#818): 33 to 40 s before and 38 to 48 s now on a
    // quiet machine, and 49 to 59 s next to other work.
  }, 180_000);

  it('sees a click that is over before its circuit is solved', async () => {
    const engine = new GatedEngine();
    const restore = __setStateEngineForTests(() => engine);
    const bench = await boardBench('arduino-uno', SCAN, buttons, matrix);
    restore();
    await bench.until(() => bench.text.length > 0);
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    engine.shut = true;
    bench.set('key1', { pressed: true });
    await sleep(40);
    bench.set('key1', { pressed: false });
    engine.open();
    await sleep(60);
    await bench.until(() => bench.text.length > 2);
    expect(bench.text).toBe(keys() + keys(1) + keys());
  }, 60_000);
});

describe('an Uno that scans, and somebody who clicks', () => {
  /** Clicks on key 1, and what the program is to send for them. */
  async function clicks(bench: BoardBench, count: number, down: number, up: number) {
    await bench.until(() => bench.text.length > 0);
    await bench.run(200);
    let seen = keys();
    for (let click = 0; click < count; click++) {
      bench.set('key1', { pressed: true });
      await bench.run(down);
      bench.set('key1', { pressed: false });
      await bench.run(up);
      seen += keys(1) + keys();
    }
    await bench.until(() => bench.text.length >= seen.length);
    await bench.run(100);
    expect(bench.text).toBe(seen);
  }

  it('sees each click of many in a row', async () => {
    const bench = await boardBench('arduino-uno', EASY_SCAN, buttons, matrix);
    await clicks(bench, 12, 60, 60);
  }, 60_000);

  it('sees them beside other pins that it never reads', async () => {
    // A divider with two taps: A0 and A1 feel each other, and neither drives.
    const taps: Array<[End, End]> = [
      [
        ['board', '5V'],
        ['r0', '1'],
      ],
      [
        ['r0', '2'],
        ['board', 'A0'],
      ],
      [
        ['board', 'A0'],
        ['r1', '1'],
      ],
      [
        ['r1', '2'],
        ['board', 'A1'],
      ],
      [
        ['board', 'A1'],
        ['r2', '1'],
      ],
      [
        ['r2', '2'],
        ['board', 'GND.1'],
      ],
    ];
    const resistors: Part[] = [0, 1, 2].map((n) => ({
      id: `r${n}`,
      metadataId: 'resistor',
      properties: { value: '10000' },
    }));
    const bench = await boardBench(
      'arduino-uno',
      EASY_SCAN,
      [...buttons, ...resistors],
      [...matrix, ...taps],
    );
    await clicks(bench, 3, 150, 300);
  }, 60_000);
});

/** Feeds a DHT22 from D4, asks it on D2 for a reading, and sends the five bytes of it. */
const DHT = avrProgram(`
  ${USART}
  sbi 0x0a, 4        ; D4 is an output
  sbi 0x0b, 4        ; and HIGH
  ldi r25, 100
  rcall rest
  sbi 0x0a, 2        ; D2 pulls the line LOW
  ldi r25, 25
  rcall rest
  cbi 0x0a, 2        ; and lets it go
  rcall low
  rcall high
  rcall low          ; the sensor is there
  ldi r20, 5
byte:
  ldi r21, 8
bit:
  rcall high
  ldi r24, 213       ; 40 us: a 0 is over by then
wait:
  dec r24
  brne wait
  lsl r22
  sbic 0x09, 2
  ori r22, 1
  rcall low
  dec r21
  brne bit
  ${send('r22')}
  dec r20
  brne byte
end:
  rjmp end
low:
  sbic 0x09, 2
  rjmp low
  ret
high:
  sbis 0x09, 2
  rjmp high
  ret
rest:                ; r25 times 0.8 ms
  ldi r26, 17
rest1:
  dec r24
  brne rest1
  dec r26
  brne rest1
  dec r25
  brne rest
  ret
`);

describe('a sensor that the board runs on a line that two of its pins feel', () => {
  it('answers the program', async () => {
    // The pull-up of the line goes to the pin that feeds the sensor, as in circuits that switch it off.
    const bench = await boardBench(
      'arduino-uno',
      DHT,
      [
        { id: 'dht', metadataId: 'dht22', properties: { temperature: 25, humidity: 50 } },
        { id: 'pull', metadataId: 'resistor', properties: { value: '10000' } },
      ],
      [
        [
          ['board', '4'],
          ['dht', 'VCC'],
        ],
        [
          ['board', 'GND.1'],
          ['dht', 'GND'],
        ],
        [
          ['board', '2'],
          ['dht', 'SDA'],
        ],
        [
          ['dht', 'SDA'],
          ['pull', '1'],
        ],
        [
          ['pull', '2'],
          ['board', '4'],
        ],
      ],
    );
    await bench.until(() => bench.text.length >= 5);
    // 50.0 % and 25.0 degrees, in tenths, and the sum of the four.
    expect([...bench.text].map((ch) => ch.charCodeAt(0))).toEqual([0x01, 0xf4, 0x00, 0xfa, 0xef]);
  }, 60_000);
});

/** D4 drives D8 through a resistor. For each 100 pulses: how many reads were wrong, and how many edges D8 had. */
const FOLLOW = avrProgram(`
  rjmp start
  nop
  nop
  nop
  nop
  nop
  in r25, 0x3f       ; PCINT0
  inc r22
  out 0x3f, r25
  reti
start:
  ${USART}
  ldi r16, 1
  sts 0x68, r16      ; PCICR: port B
  sts 0x6b, r16      ; PCMSK0: D8
  sbi 0x0a, 4        ; D4 is an output
  sei
again:
  ldi r20, 0
  ldi r21, 100
  ldi r22, 0
pulse:
  sbi 0x0b, 4
  nop
  sbis 0x03, 0
  inc r20
  cbi 0x0b, 4
  nop
  sbic 0x03, 0
  inc r20
  dec r21
  brne pulse
  ${send('r20')}
  ${send('r22')}
  rjmp again
`);

describe('a pin that drives another one through a resistor', () => {
  it('is read as it stands, and each edge interrupts once', async () => {
    const bench = await boardBench(
      'arduino-uno',
      FOLLOW,
      [{ id: 'r', metadataId: 'resistor', properties: { value: '1000' } }],
      [
        [
          ['board', '4'],
          ['r', '1'],
        ],
        [
          ['r', '2'],
          ['board', '8'],
        ],
      ],
    );
    await bench.until(() => bench.text.length >= 40);
    const counts = [...bench.text].map((ch) => ch.charCodeAt(0));
    expect(counts.filter((_, i) => i % 2 === 0)).toEqual(
      counts.filter((_, i) => i % 2 === 0).map(() => 0),
    );
    expect(counts.filter((_, i) => i % 2 === 1)).toEqual(
      counts.filter((_, i) => i % 2 === 1).map(() => 200),
    );
  }, 60_000);
});

describe('an Uno that stands still at a pin', () => {
  readBackHolds({
    kind: 'arduino-uno',
    program: FOLLOW,
    drives: '4',
    reads: '8',
    ground: 'GND.1',
    wrong: (text) => [...text].filter((_, i) => i % 2 === 0).map((ch) => ch.charCodeAt(0)),
  });
});

/** D2 and D3 put four voltages on A0, one after the other, and each is converted at once. */
const CONVERT = avrProgram(`
  ${USART}
  ldi r16, 0x0c
  out 0x0a, r16      ; D2 and D3 are outputs
  ldi r16, 0x60
  sts 0x7c, r16      ; ADMUX: against AVcc, 8 bits in ADCH, channel 0
  ldi r19, 0
next:
  mov r18, r19
  lsl r18
  lsl r18
  out 0x0b, r18
  ldi r16, 0xc7
  sts 0x7a, r16      ; ADCSRA: start
busy:
  lds r16, 0x7a
  sbrc r16, 6
  rjmp busy
  lds r18, 0x79      ; ADCH
  ${send('r18')}
  inc r19
  andi r19, 3
  rjmp next
`);

describe('a voltage that two pins make', () => {
  it('is converted as it stands right after they moved', async () => {
    const bench = await boardBench(
      'arduino-uno',
      CONVERT,
      [
        { id: 'r1', metadataId: 'resistor', properties: { value: '10000' } },
        { id: 'r2', metadataId: 'resistor', properties: { value: '20000' } },
        { id: 'r3', metadataId: 'resistor', properties: { value: '20000' } },
      ],
      [
        [
          ['board', '2'],
          ['r1', '1'],
        ],
        [
          ['board', '3'],
          ['r2', '1'],
        ],
        [
          ['board', 'GND.1'],
          ['r3', '1'],
        ],
        ...['r1', 'r2', 'r3'].map((r): [End, End] => [
          [r, '2'],
          ['board', 'A0'],
        ]),
      ],
    );
    await bench.until(() => bench.text.length >= 400);
    const seen = [...bench.text].map((ch) => ch.charCodeAt(0));
    // Halves and quarters of 5 V: D2 weighs 10k, D3 20k, and 20k go to ground.
    seen.forEach((value, i) =>
      expect(Math.abs(value - [0, 128, 64, 192][i % 4]!), `${i}: ${value}`).toBeLessThan(2),
    );
    // A resistor that is changed is seen by the next readings.
    bench.set('r3', { value: '6666.67' });
    await bench.run(100);
    const later = [...bench.text].map((ch) => ch.charCodeAt(0));
    const last = later.slice(Math.floor(later.length / 4) * 4 - 4);
    last.forEach((value, i) =>
      expect(Math.abs(value - [0, 85, 43, 128][i % 4]!), `${last}`).toBeLessThan(2),
    );
  }, 60_000);
});
