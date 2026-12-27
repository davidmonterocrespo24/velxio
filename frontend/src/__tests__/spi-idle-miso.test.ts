/**
 * What an SPI master shifts in while no device drives MISO: the level that its
 * circuit gives the pad, frame by frame (velxio/velxio-prod#637). On the app's
 * own store, engines, connectors and solvers.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { avrProgram } from './helpers/avrProgram';

vi.hoisted(() => {
  Object.assign(globalThis, { window: globalThis });
});
import '../simulation/buses';
import { inputLevel } from '../simulation/buses/boardPins';
import type { PiBridgeShim } from '../simulation/PiBridgeShim';
import { setCircuitLevels } from '../simulation/customChips/busNets';
import { PinManager } from '../simulation/PinManager';
import type { PageReadBack } from '../simulation/readBack/seat';
import { setPadsServed } from '../simulation/readBack/servedPads';
import { RP2040Simulator } from '../simulation/RP2040Simulator';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import {
  __resetMixedModeScheduler,
  __setSchedulerSolverFactoryForTests,
} from '../simulation/spice/MixedModeScheduler';
import { startSimulation } from '../simulation/spice/start';
import { useElectricalStore } from '../store/useElectricalStore';
import {
  getBoardPinManager,
  getBoardSimulator,
  useSimulatorStore,
} from '../store/useSimulatorStore';
import { boardBench, type BoardBench, type End, type Part } from './helpers/boardBench';

type Wires = Array<[End, End]>;

/**
 * An ATmega328P as the master. It sends 0x53 over and over, and each byte that
 * is not the one before goes to the serial port. `before`: run ahead of each frame,
 * `first`: ahead of them all.
 */
const master = ({ spcr = 0x50, ddrb = 0x2d, portb = 0x04, before = '', first = '' } = {}) =>
  avrProgram(`
  ldi r16, 0x08
  sts 0xC1, r16      ; UCSR0B: the transmitter is on
  ${first}
  ldi r16, ${ddrb}
  out 0x04, r16      ; DDRB: SCK, MOSI, SS and D8 are outputs
  ldi r16, ${portb}
  out 0x05, r16      ; PORTB
  ldi r16, ${spcr}
  out 0x2c, r16      ; SPCR
  ldi r17, 0x5a      ; the byte that was told last
next:
  ${before}
  ldi r16, 0x53
  out 0x2e, r16      ; SPDR
busy:
  in r18, 0x2d       ; SPSR
  sbrs r18, 7
  rjmp busy
  in r18, 0x2e
  cp r18, r17
  breq next
  mov r17, r18
full:
  lds r16, 0xC0      ; UCSR0A
  sbrs r16, 5
  rjmp full
  sts 0xC6, r18
  rjmp next
`);
const PULL_UP = 0x14; // of MISO, and SS high
const MISO_TOO = 0x3d; // in DDRB, which a master does not heed for MISO

/** The bytes that came back, each that was not the one before. */
const told = (bench: BoardBench) => [...bench.text].map((c) => c.charCodeAt(0));
const last = (bench: BoardBench) => told(bench).at(-1);

/** 'board.12 r.1' is a wire from pin 12 of the board to pin 1 of r. */
const wires = (...all: string[]): Wires =>
  all.map((wire) => {
    const [a, b] = wire.split(' ').map((end): End => {
      const dot = end.indexOf('.');
      return [end.slice(0, dot), end.slice(dot + 1)];
    });
    return [a!, b!];
  });
/** A resistor from MISO to another pin. */
const over = (value: string, to: string, miso = '12'): [Part[], Wires] => [
  [{ id: 'r', metadataId: 'resistor', properties: { value } }],
  wires(`board.${miso} r.1`, `r.2 board.${to}`),
];

describe('MISO of an Uno with nobody on its bus', () => {
  it.each<[string, Parameters<typeof master>[0], Part[], Wires, number]>([
    // The bench waits for a circuit, so there is one elsewhere.
    ['in the air', {}, ...over('10000', 'GND.1', '7'), 0xff],
    ['on GND', {}, [], wires('board.12 board.GND.1'), 0x00],
    ['on 5 V', {}, [], wires('board.12 board.5V'), 0xff],
    ['on GND over 10 k', {}, ...over('10000', 'GND.1'), 0x00],
    ['on 5 V over 10 k', {}, ...over('10000', '5V'), 0xff],
    ['on GND over 100 k, with its pull-up', { portb: PULL_UP }, ...over('100000', 'GND.1'), 0xff],
    ['on GND over 100 k, without', {}, ...over('100000', 'GND.1'), 0x00],
    ['on GND, LSB first', { spcr: 0x70 }, [], wires('board.12 board.GND.1'), 0x00],
    [
      'on GND, for DDRB an output that is HIGH',
      { ddrb: MISO_TOO, portb: PULL_UP },
      [],
      wires('board.12 board.GND.1'),
      0x00,
    ],
    ['on MOSI', {}, [], wires('board.12 board.11'), 0x53],
  ])(
    '%s',
    async (_where, program, parts, circuit, reads) => {
      const bench = await boardBench('arduino-uno', master(program), parts, circuit);
      await bench.run(200);
      expect(told(bench)).toEqual([reads]); // from the first frame on

      useSimulatorStore.getState().resetBoard('board');
      useSimulatorStore.getState().startBoard('board');
      await bench.run(200);
      expect(told(bench).slice(1)).toEqual([reads]);
    },
    60_000,
  );

  // pinMode(MISO, OUTPUT) and a digitalWrite(). SPI.begin() leaves both as they are.
  const output = (portb: number) => `
  ldi r16, ${MISO_TOO}
  out 0x04, r16      ; DDRB
  ldi r16, ${portb}
  out 0x05, r16      ; PORTB`;
  const aWhile = `
  ldi r19, 8         ; 100 ms
wait:
  dec r16
  brne wait
  dec r17
  brne wait
  dec r19
  brne wait`;
  const OUT_HIGH = { ddrb: MISO_TOO, portb: PULL_UP };
  const OUT_LOW = { ddrb: MISO_TOO, portb: 0x04 };
  it.each<[string, Parameters<typeof master>[0], Part[], Wires, number]>([
    [
      'HIGH for a while, on GND over 10 k',
      { ...OUT_HIGH, first: output(PULL_UP) + aWhile },
      ...over('10000', 'GND.1'),
      0x00,
    ],
    [
      'HIGH for a moment, on GND over 10 k',
      { ...OUT_HIGH, first: output(PULL_UP) },
      ...over('10000', 'GND.1'),
      0x00,
    ],
    [
      'LOW for a while, on 5 V over 10 k',
      { ...OUT_LOW, first: output(0x04) + aWhile },
      ...over('10000', '5V'),
      0xff,
    ],
    [
      'LOW for a moment, on 5 V over 10 k',
      { ...OUT_LOW, first: output(0x04) },
      ...over('10000', '5V'),
      0xff,
    ],
    [
      'LOW for a while, in the air',
      { ...OUT_LOW, first: output(0x04) + aWhile },
      ...over('10000', 'GND.1', '7'),
      0xff,
    ],
  ])(
    'has nothing of what the program drove there before: %s',
    async (_what, program, parts, circuit, reads) => {
      const bench = await boardBench('arduino-uno', master(program), parts, circuit);
      await bench.run(300);
      expect(told(bench)).toEqual([reads]);
    },
    60_000,
  );

  it('follows the circuit after it was an output between two uses of the bus', async () => {
    const first = `
  ldi r16, 0x50
  out 0x2c, r16      ; SPI.begin()
  ldi r16, 0x10
  out 0x2c, r16      ; SPI.end()
${output(PULL_UP)}${aWhile}`;
    const parts = [{ id: 'sw', metadataId: 'slide-switch', properties: { value: 0 } }];
    const circuit = wires('board.GND.1 sw.1', 'board.12 sw.2', 'sw.3 board.5V');
    const bench = await boardBench('arduino-uno', master({ ...OUT_HIGH, first }), parts, circuit);
    await bench.run(300);
    expect(told(bench)).toEqual([0x00]);
    bench.set('sw', { value: 1 });
    await bench.until(() => last(bench) === 0xff);
    bench.set('sw', { value: 0 });
    await bench.until(() => last(bench) === 0x00);
  }, 60_000);

  it('follows a switch and a button', async () => {
    const parts = [
      { id: 'sw', metadataId: 'slide-switch', properties: { value: 0 } },
      { id: 'b', metadataId: 'pushbutton', properties: { pressed: false } },
    ];
    const circuit = wires('board.12 sw.2', 'sw.1 b.1.l', 'b.2.l board.GND.1', 'sw.3 board.5V');
    const bench = await boardBench('arduino-uno', master(), parts, circuit);
    await bench.run(200);
    expect(last(bench)).toBe(0xff); // behind the open button
    bench.set('b', { pressed: true });
    await bench.until(() => last(bench) === 0x00);
    bench.set('sw', { value: 1 });
    await bench.until(() => last(bench) === 0xff);
    bench.set('sw', { value: 0 });
    await bench.until(() => last(bench) === 0x00);
    bench.set('b', { pressed: false });
    await bench.until(() => last(bench) === 0xff);
  }, 60_000);

  it.each([
    ['an input', 0x2d],
    ['an output for DDRB', MISO_TOO],
  ])(
    'follows a pin of its own board at the very next frame, %s',
    async (_what, ddrb) => {
      // D8 is turned over ahead of each frame. A byte that is not its level is told.
      const before = `
  sbi 0x03, 0
  ldi r17, 0x00
  sbic 0x05, 0
  ldi r17, 0xff`;
      const program = master({ before, ddrb });
      const bench = await boardBench('arduino-uno', program, ...over('1000', '8'));
      let frames = 0;
      getBoardPinManager('board')!.onPinChange(8, () => frames++);
      await bench.run(400);
      expect(frames).toBeGreaterThan(1000);
      expect(told(bench)).toEqual([]);
    },
    60_000,
  );

  it('follows a pin of another board, which moves between two solves', async () => {
    const program = avrProgram(`
  sbi 0x0a, 7        ; D7 is an output
turn:
  sbi 0x09, 7        ; and is turned over every 12 ms
wait:
  dec r16
  brne wait
  dec r17
  brne wait
  rjmp turn
`);
    const other = { id: 'other', kind: 'arduino-uno' as const, program };
    const circuit = wires('board.12 other.7');
    const bench = await boardBench('arduino-uno', master(), [], circuit, undefined, [other]);
    await bench.run(400);
    expect(new Set(told(bench))).toEqual(new Set([0x00, 0xff]));
    expect(told(bench).length).toBeGreaterThan(25);
  }, 60_000);

  it.each([
    ['is let go of by a slave whose SS is high', 0x04, 0xff],
    ['has the answer of one whose SS is low', 0x00, 0xa7],
  ])(
    '%s',
    async (_what, portb, reads) => {
      const program = avrProgram(`
  sbi 0x04, 4        ; pinMode(MISO, OUTPUT)
  ldi r16, 0x40
  out 0x2c, r16      ; SPCR: a slave
next:
  ldi r16, 0xa7
  out 0x2e, r16
wait:
  in r18, 0x2d
  sbrs r18, 7
  rjmp wait
  in r18, 0x2e
  rjmp next
`);
      // Time for the slave to load its next byte.
      const before = `
  dec r16
  brne next`;
      const circuit = wires(...[10, 11, 12, 13].map((p) => `board.${p} slave.${p}`));
      const uno = master({ portb, before });
      const slave = { id: 'slave', kind: 'arduino-uno' as const, program };
      const bench = await boardBench('arduino-uno', uno, [], circuit, undefined, [slave]);
      await bench.run(300);
      expect(last(bench)).toBe(reads);
    },
    60_000,
  );
});

describe('MISO of a Pico', () => {
  it.each<[string, Part[], Wires, string]>([
    ['on GND', [], wires('board.GP16 board.GND.1'), '0x00 0x00 0x00 0x00 0x00'],
    ['on 3.3 V over 10 k', ...over('10000', '3V3', 'GP16'), '0xFF 0xFF 0xFF 0xFF 0xFF'],
    ['on MOSI', [], wires('board.GP16 board.GP19'), '0x55 0xAA 0xFF 0x00 0x42'],
    // The RP2040 has the pull-down of a pad on after a reset (PADS_BANK0, PDE),
    // and SPI.begin() leaves the pulls as they are.
    ['in the air', ...over('10000', 'GND.1', 'GP2'), '0x00 0x00 0x00 0x00 0x00'],
  ])(
    '%s',
    async (_where, parts, circuit, reads) => {
      const image = readFileSync(
        new URL(
          './fixtures/examples-wiring/pico-spi-loopback/pico-spi-loopback.ino.bin',
          import.meta.url,
        ),
      );
      const bench = await boardBench('raspberry-pi-pico', image, parts, circuit);
      await bench.until(() => bench.text.includes('SPI test complete.'), 6000);
      expect([...bench.text.matchAll(/RX: (0x\w\w)/g)].map((m) => m[1]).join(' ')).toBe(reads);
    },
    60_000,
  );
});

it('MISO of a Pico without a pull is LOW with a pin of its own that has never been HIGH', () => {
  const pins = new PinManager();
  const sim = new RP2040Simulator(pins);
  sim.loadBinary('');
  const low = { levels: [false, false], volts: [0, 0] };
  const readBack = sim.seatReadBack({
    groups: () => [],
    chips: () => '',
    taken: () => false,
    ask: () => {},
    served: (pads, on) => setPadsServed('pico', pads, on),
  }) as PageReadBack;
  readBack.plan([{ id: 'g', pins: [2, 16], chips: false, circuit: 1, known: [['lz', low]] }]);
  const chip = sim.getMCU()!;
  chip.writeUint32(0x4001c004 + 4 * 16, 0x40); // PADS_BANK0: an input without a pull
  chip.writeUint32(0x40014004 + 8 * 16, 1); // IO_BANK0: GP16 is SPI0's
  chip.writeUint32(0x40014004 + 8 * 2, 5); // and GP2 the program's
  chip.writeUint32(0xd0000024, 1 << 2); // SIO: an output, LOW as after a reset
  readBack.settle();
  expect(inputLevel('pico', pins, 16)).toBe(false);
  readBack.dispose();
});

it.each([
  ['HIGH', 'GND', true],
  ['LOW', '3.3 V', false],
])('MISO of a Pico that was an output, %s, has the level of %s over 10 k', (_was, _to, was) => {
  const pins = new PinManager();
  const sim = new RP2040Simulator(pins);
  sim.loadBinary('');
  sim.setPinState(16, !was); // as the connector gives it
  setCircuitLevels(pins, new Map([[16, !was]]));
  const chip = sim.getMCU()!;
  chip.writeUint32(0x40014004 + 8 * 16, 5); // IO_BANK0: GP16 is the program's
  chip.writeUint32(was ? 0xd0000014 : 0xd0000018, 1 << 16); // SIO, GPIO_OUT_SET or _CLR
  chip.writeUint32(0xd0000024, 1 << 16); // GPIO_OE_SET
  expect(pins.peekPinState(16)).toBe(was);
  chip.writeUint32(0x40014004 + 8 * 16, 1); // SPI0's
  expect(inputLevel('pico', pins, 16)).toBe(!was);
});

describe('MISO of a Raspberry Pi', () => {
  it('has the level of the circuit, which its guest is given no other way', async () => {
    const store = useSimulatorStore;
    __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
    store.getState().addBoard('raspberry-pi-4', 0, 0, 'pi');
    const button = { id: 'b', metadataId: 'pushbutton', x: 0, y: 0, properties: {} };
    store.setState({ components: [button] } as never);
    const stop = startSimulation();
    const place = ([componentId, pinName]: End) => ({ componentId, pinName, x: 0, y: 0 });
    const circuit = (...all: string[]) => {
      const drawn = wires(...all).map(([a, b], i) => ({
        id: `w${i}`,
        start: place(a),
        end: place(b),
      }));
      store.setState({ wires: drawn } as never);
    };
    const pi = getBoardSimulator('pi') as unknown as PiBridgeShim;
    const answer = () => pi.answerBusLine('SPI 0 0 X 010203');
    const reads = (miso: string) => vi.waitUntil(() => answer() === `SPI_DATA 0 0 ${miso}`, 20_000);
    try {
      await reads('ffffff');
      circuit('pi.GPIO9 pi.GND');
      await reads('000000');
      circuit('pi.GPIO9 b.1.l', 'b.2.l pi.GND'); // which nobody presses
      await reads('ffffff');

      // Its own pull, which goes off between two solves.
      pi.setPinPull(9, 2);
      const holds = () => [...(useElectricalStore.getState().netHold?.values() ?? [])];
      await vi.waitUntil(() => holds().includes('pull'), 20_000);
      expect(answer()).toBe('SPI_DATA 0 0 000000');
      pi.setPinPull(9, 0);
      expect(answer()).toBe('SPI_DATA 0 0 ffffff');

      pi.setPinPull(9, 2);
      circuit('pi.GPIO9 pi.3V3');
      await reads('ffffff');
      // The part of a button takes pressed for LOW, whatever it is wired to.
      circuit('pi.GPIO9 b.1.l', 'b.2.l pi.3V3');
      await reads('000000');
      store.setState({ components: [{ ...button, properties: { pressed: true } }] } as never);
      pi.setPinState(9, false);
      await reads('ffffff');
    } finally {
      stop();
      store.getState().removeBoard('pi');
      store.setState({ wires: [], components: [] } as never);
      __resetMixedModeScheduler();
    }
  }, 60_000);
});
