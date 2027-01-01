// @vitest-environment node
/**
 * What a bus does not serve is said in the board's console, by part and pin.
 *
 * A hardware UART, SPI or I2C hands bytes to the devices and boards on its
 * lines and moves no pin for them. A part on one of those lines that is no
 * device of the bus (a buffer chip, a level shifter, a logic gate) therefore
 * sees no signal, and whatever is wired behind it gets nothing. So does an SPI
 * device that a second board clocks, and a board that cannot be a slave. Each
 * of these was a circuit that looked right and a console that said nothing.
 *
 * Every case has its control beside it: the same circuit wired straight, or the
 * same part on the same pins with a program that never uses the bus, says
 * nothing at all. Nothing is read off the wiring alone.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  boardsBench,
  CONSOLE,
  type Bench,
  type BenchBoard,
  type Circuit,
} from '../helpers/boardsBench';
import { unoFixture } from '../helpers/unoPairs';
import { busRegistry } from '../../simulation/buses';
import { BoardBusFabric } from '../../simulation/buses/fabric';
import type { BusDiagnostic } from '../../simulation/buses/types';
import { leftOut, type Around, type BusUse, type SpiOnBus } from '../../simulation/buses/leftOut';
import { PlainPads, type PlainPad } from '../../simulation/buses/plainPads';
import { closeEdges } from '../../simulation/Interconnect';
import {
  appendHardwareSerial,
  getBoardBridge,
  useSimulatorStore,
} from '../../store/useSimulatorStore';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

vi.setConfig({ testTimeout: 240_000 });

const UNO = 'arduino-uno';
const PI = 'raspberry-pi-3';
type Wires = Circuit['wires'];
/** What a device whose data-in leg is not on MOSI is told that the bus does, on an Uno. */
const HANDED =
  'The bus gives it the bytes that SPI clocks into it as if that leg were on MOSI of SPI (pin 11)';
const fixture = (path: string) =>
  readFileSync(fileURLToPath(new URL(`fixtures/${path}`, import.meta.url)));
/** `b U BAUD`, `t U HH ..` sends on UART U, `r U N` answers what it received. */
const UART_CONSOLE = fixture('conf-uart-console/uno/conf-uart-console.ino.hex').toString('utf8');
/** IN to OUT, in C: the plainest chip there is. */
const buffer = (id: string) => ({
  id,
  wasm: 'board-buses/fixtures/chips-other-chips/buffer.wasm',
  pins: ['IN', 'OUT'],
});

const make = boardsBench();
const said: BusDiagnostic[] = [];
busRegistry.onDiagnostic((d) => said.push(d));
async function build(circuit: Circuit): Promise<Bench> {
  said.length = 0;
  return make(circuit);
}
const codes = () => said.map((d) => d.code);
/** The notices about parts on a line, as `bus board: text`. */
const plain = (b: Bench) =>
  said
    .filter((d) => d.code === 'bus-plain-part')
    .map((d) => `${d.bus} ${['A', 'B'].find((l) => b.board(l)?.id === d.boardId)}: ${d.message}`);

/**
 * A board on the server has no engine to start in a test. It runs here as far
 * as the store says, which is what the buses ask, and the bench does not wait
 * for a clock it does not have.
 */
function runsOnServer(bench: Bench, letter: string, running = true): void {
  const board = bench.board(letter);
  (board as { us: () => number }).us = () => Infinity;
  useSimulatorStore.setState((s) => ({
    boards: s.boards.map((b) => (b.id === board.id ? { ...b, running } : b)),
  }));
}

/** The console of conf-uart-console, which answers in the board's RAM: its UART is what is under test. */
function uartConsole(bench: Bench, letter: string): (line: string) => Promise<string> {
  const board = bench.board(letter);
  const ram = (): Uint8Array => (board.sim as unknown as { cpu: { data: Uint8Array } }).cpu.data;
  const MARK = [0x56, 0x58, 0x41, 0x4e];
  const find = (): number => {
    const m = ram();
    for (let i = 0; i < m.length - 8; i++)
      if (MARK.every((x, k) => m[i + k] === x) && m[i + 5] === 1) return i;
    return -1;
  };
  let at = -1;
  return async (line) => {
    for (let n = 0; n < 200 && (at = find()) < 0; n++) await bench.frames(1);
    if (at < 0) throw new Error('the console sketch never started');
    const before = ram()[at + 4];
    board.sim.serialWrite(`\x1b${line}\n`);
    for (let n = 0; n < 60 && ram()[at + 4] === before; n++) await bench.frames(1);
    if (ram()[at + 4] === before) return '(no answer)';
    return String.fromCharCode(...ram().slice(at + 7, at + 7 + ram()[at + 6]));
  };
}

describe('a part that is no serial device on a line of a hardware UART', () => {
  /** One Uno whose TX goes to its own RX, by a wire or through a part. */
  const loop = async (chips: Circuit['chips'], parts: Circuit['parts'], wires: Wires) => {
    const bench = await build({ boards: [UNO], chips, parts, wires, programs: [UART_CONSOLE] });
    const A = uartConsole(bench, 'A');
    await A('b 0 9600');
    await A('t 0 55 a5');
    await bench.frames(5);
    return { bench, got: await A('r 0 2') };
  };

  /** What a part on TX is told, and what it is promised when all of it is on this board. */
  const ON_TX = (part: string, pad: string) =>
    `${part} is on TX (pin 1, its ${pad}) of USART0 and is no serial device. USART0 hands its ` +
    `bytes to the serial parts and the boards on its wire, and does not move the pin, so ${part} ` +
    `sees nothing of what is sent, and neither does what is wired behind it.`;
  const MOVED = ' A pin that the program moves itself, bit by bit, is a signal that a part sees.';

  it('a wire: the bytes arrive and nothing is said', async () => {
    const { got } = await loop([], [], [['A.1', 'A.0']]);
    expect(got).toBe('55 a5');
    expect(codes()).toEqual([]);
  });

  it('a buffer chip on TX: one notice, on the board that sends, with the chip and the pins', async () => {
    const { bench, got } = await loop(
      [buffer('buf')],
      [],
      [
        ['A.1', 'buf.IN'],
        ['buf.OUT', 'A.0'],
      ],
    );
    expect(got).toBe('');
    expect(codes()).toEqual(['bus-plain-part']);
    expect(plain(bench)[0]).toBe(`uart A: ${ON_TX('buf', 'IN')}${MOVED}`);
    // It is in the monitor of the board, where its owner reads what the program prints.
    const { serialOutput } = useSimulatorStore
      .getState()
      .boards.find((b) => b.id === bench.board('A').id)!;
    expect(serialOutput).toContain(`\r\n[Velxio] ${ON_TX('buf', 'IN')}${MOVED}\r\n`);
  });

  it('a buffer chip between the TX of a board and the RX of another: the one that sends is told, and the other gets nothing', async () => {
    const bench = await build({
      boards: [UNO, UNO],
      chips: [buffer('buf')],
      wires: [
        ['A.1', 'buf.IN'],
        ['buf.OUT', 'B.0'],
      ],
      programs: [UART_CONSOLE, UART_CONSOLE],
    });
    const [A, B] = [uartConsole(bench, 'A'), uartConsole(bench, 'B')];
    await A('b 0 9600');
    await B('b 0 9600');
    await A('t 0 55 a5');
    await bench.frames(5);
    expect(await B('r 0 2')).toBe('');
    // A part with a pad on each board sees the pins of one of them: nothing is promised of a
    // pin that the program of this one would move.
    expect(plain(bench)).toEqual([`uart A: ${ON_TX('buf', 'IN')}`]);
    expect(codes()).toEqual(['bus-plain-part']);
  });

  it('a chip that is a device of another board, with one pad on TX here: it keeps its pins there, and is promised nothing of a pin that is moved', async () => {
    const bench = await build({
      boards: [UNO, UNO],
      chips: [
        {
          id: 'echo',
          wasm: 'board-buses/fixtures/chips-other-chips/spi-echo.wasm',
          // INT is a pad of the part that its program does nothing with.
          pins: ['CS', 'SCK', 'MOSI', 'MISO', 'INT'],
        },
      ],
      wires: [
        ['B.13', 'echo.SCK'],
        ['B.11', 'echo.MOSI'],
        ['B.12', 'echo.MISO'],
        ['B.9', 'echo.CS'],
        ['A.1', 'echo.INT'],
      ],
      programs: [UART_CONSOLE, null],
    });
    const A = uartConsole(bench, 'A');
    await A('b 0 9600');
    await A('t 0 55');
    await bench.frames(5);
    // Every pad of it that no bus has is on this board, and still it hears the pins of the other.
    expect(plain(bench)).toEqual([`uart A: ${ON_TX('echo', 'INT')}`]);
    expect(codes()).toEqual(['bus-plain-part']);
  });

  for (const first of ['A', 'B'] as const) {
    it(`a gate between two boards, its wire to ${first} drawn first: it is told what it misses, and is promised nothing of a pin that is moved`, async () => {
      const toA: Wires[number] = ['A.1', 'inv.A'];
      const toB: Wires[number] = ['inv.Y', 'B.8'];
      const bench = await build({
        boards: [UNO, UNO],
        chips: [],
        parts: [{ id: 'inv', part: 'logic-gate-not' }],
        wires: first === 'A' ? [toA, toB] : [toB, toA],
        programs: [UART_CONSOLE, null],
      });
      const A = uartConsole(bench, 'A');
      await A('b 0 9600');
      await A('t 0 55');
      await bench.frames(5);
      expect(plain(bench)).toEqual([`uart A: ${ON_TX('inv', 'A')}`]);
    });
  }

  it('a logic gate of the catalogue on TX is known as well', async () => {
    const { bench } = await loop(
      [],
      [{ id: 'inv', part: 'logic-gate-not' }],
      [
        ['A.1', 'inv.A'],
        ['inv.Y', 'A.0'],
      ],
    );
    expect(codes()).toEqual(['bus-plain-part']);
    // All of it is on this board: a pin that the program moves is one it hears.
    expect(plain(bench)[0]).toBe(`uart A: ${ON_TX('inv', 'A')}${MOVED}`);
  });

  it('the same chip on the same pins says nothing while the program sends nothing', async () => {
    const bench = await build({
      boards: [UNO],
      chips: [buffer('buf')],
      wires: [
        ['A.1', 'buf.IN'],
        ['buf.OUT', 'A.0'],
      ],
      programs: [UART_CONSOLE],
    });
    const A = uartConsole(bench, 'A');
    await A('b 0 9600');
    await bench.frames(5);
    expect(codes()).toEqual([]);
  });

  it('a chip that gets on the line while the board runs is told at the next byte', async () => {
    const { bench } = await loop([buffer('buf')], [], [['A.1', 'A.0']]);
    expect(codes()).toEqual([]);
    const wire = (id: string, from: [string, string], to: [string, string]) => ({
      id,
      start: { componentId: from[0], pinName: from[1], x: 0, y: 0 },
      end: { componentId: to[0], pinName: to[1], x: 0, y: 0 },
      waypoints: [],
      color: '#0a0',
    });
    const { id } = bench.board('A');
    // The name its author gave the chip goes before its id on the canvas.
    useSimulatorStore.setState((s) => ({
      components: s.components.map((c) =>
        c.id === 'buf' ? { ...c, properties: { ...c.properties, chipName: 'Level shifter' } } : c,
      ),
    }));
    useSimulatorStore
      .getState()
      .setWires([
        wire('in', [id, '1'], ['buf', 'IN']),
        wire('out', ['buf', 'OUT'], [id, '0']),
      ] as never);
    await bench.frames(3);
    await uartConsole(bench, 'A')('t 0 77');
    await bench.frames(3);
    expect(codes()).toEqual(['bus-plain-part']);
    expect(plain(bench)[0]).toMatch(
      /^uart A: Level shifter \(buf\) is on TX \(pin 1, its IN\) of USART0/,
    );
  });

  it('a line that the board prints is no change of the circuit: nothing is looked for again', async () => {
    const { bench } = await loop(
      [buffer('buf')],
      [],
      [
        ['A.1', 'buf.IN'],
        ['buf.OUT', 'A.0'],
      ],
    );
    expect(codes()).toEqual(['bus-plain-part']);
    const { id } = bench.board('A');
    const A = uartConsole(bench, 'A');
    const look = vi.spyOn(BoardBusFabric.prototype, 'lookAgain');
    const walk = vi.spyOn(PlainPads.prototype as never, 'walk');
    const boards = useSimulatorStore.getState().boards;
    for (let line = 0; line < 8; line++) {
      // The way every byte of a board gets to its monitor: the store has a new list of boards for it.
      appendHardwareSerial(id, `line ${line}\n`);
      await bench.frames(2);
      await A('t 0 55');
    }
    expect(useSimulatorStore.getState().boards).not.toBe(boards);
    expect(useSimulatorStore.getState().boards[0].serialOutput).toContain('line 7');
    expect(look).not.toHaveBeenCalled();
    expect(walk).not.toHaveBeenCalled();
    // A wire that is drawn again is one.
    useSimulatorStore.getState().setWires([...useSimulatorStore.getState().wires]);
    await bench.frames(2);
    expect(look).toHaveBeenCalled();
    await A('t 0 55');
    expect(walk).toHaveBeenCalledTimes(1);
  });

  it('a property of a part that moves while the board sends is no change of the circuit: nothing is looked for again', async () => {
    const { bench } = await loop(
      [buffer('buf')],
      [],
      [
        ['A.1', 'buf.IN'],
        ['buf.OUT', 'A.0'],
      ],
    );
    const A = uartConsole(bench, 'A');
    const looks = vi.spyOn(BoardBusFabric.prototype, 'lookAgain');
    const walks = vi.spyOn(PlainPads.prototype as unknown as { walk(): unknown }, 'walk');
    const { updateComponentState, updateComponent } = useSimulatorStore.getState();
    for (let n = 0; n < 20; n++) {
      // A level that a part shows, and a value that a slider gives it.
      updateComponentState('buf', n % 2 === 0);
      updateComponent('buf', { properties: { chipName: 'Level shifter', value: n } });
      await A('t 0 55');
    }
    expect(looks).not.toHaveBeenCalled();
    expect(walks).not.toHaveBeenCalled();
    expect(codes()).toEqual(['bus-plain-part']);
    // A part that is moved is one: a board is on a socket by where the two are.
    updateComponent('buf', { x: 40 });
    await A('t 0 55');
    expect(looks).toHaveBeenCalled();
    looks.mockRestore();
    walks.mockRestore();
  });

  it('once a run, and again on the next one', async () => {
    const { bench } = await loop(
      [buffer('buf')],
      [],
      [
        ['A.1', 'buf.IN'],
        ['buf.OUT', 'A.0'],
      ],
    );
    await uartConsole(bench, 'A')('t 0 11 22 33');
    await bench.frames(3);
    expect(codes()).toEqual(['bus-plain-part']);
    const { id } = bench.board('A');
    useSimulatorStore.getState().stopBoard(id);
    await bench.frames(2);
    useSimulatorStore.getState().startBoard(id);
    await bench.frames(10);
    const A = uartConsole(bench, 'A');
    await A('b 0 9600');
    await A('t 0 44');
    await bench.frames(3);
    expect(codes()).toEqual(['bus-plain-part', 'bus-plain-part']);
  });
});

describe('a signal that a part makes on the RX of a hardware UART', () => {
  /** Sends "PING" with SoftwareSerial on pin 11 at 9600, and has its hardware UART at 9600 too. */
  const SOFT_TX = readFileSync(
    fileURLToPath(new URL('../fixtures/softserial/tx.hex', import.meta.url)),
    'utf8',
  );
  const run = async (chips: Circuit['chips'], wires: Wires) => {
    const bench = await build({ boards: [UNO], chips, wires, programs: [SOFT_TX] });
    const pad = bench.board('A').edges(0);
    await bench.frames(20);
    return { bench, edges: pad.length };
  };

  it('a wire from the pin to RX: nothing is said', async () => {
    await run([], [['A.11', 'A.0']]);
    expect(codes()).toEqual([]);
  });

  it('a chip that only listens on a wire from the pin to RX: the bus has the sender, and nothing is said', async () => {
    const { edges } = await run(
      [buffer('buf')],
      [
        ['A.11', 'A.0'],
        ['A.0', 'buf.IN'],
      ],
    );
    expect(edges).toBeGreaterThan(10);
    expect(codes()).toEqual([]);
  });

  it('a buffer chip: the frame moves the RX pad, and one notice says that it is not read', async () => {
    const { bench, edges } = await run(
      [buffer('buf')],
      [
        ['A.11', 'buf.IN'],
        ['buf.OUT', 'A.0'],
      ],
    );
    expect(edges).toBeGreaterThan(10);
    expect(codes()).toEqual(['bus-plain-part']);
    expect(plain(bench)[0]).toBe(
      'uart A: buf is on RX (pin 0, its OUT) of USART0 and is no serial device, and something ' +
        'moves that pin. USART0 takes its bytes from the serial parts and the boards on its ' +
        'wire, and does not read a signal on the pin, so it receives none of it. A program ' +
        'that reads the pin itself, bit by bit, does see that signal.',
    );
  });

  it('a chip that only listens on the RX pad, which a gate moves: the gate is named, and the chip is not', async () => {
    // Pin 11 sends through the inverter to RX, and the buffer's input hangs on RX as well.
    const bench = await build({
      boards: [UNO],
      chips: [buffer('tap')],
      parts: [{ id: 'inv', part: 'logic-gate-not' }],
      wires: [
        ['A.11', 'inv.A'],
        ['inv.Y', 'A.0'],
        ['A.0', 'tap.IN'],
      ],
      programs: [SOFT_TX],
    });
    await bench.frames(20);
    expect(plain(bench)).toEqual([
      expect.stringMatching(/^uart A: inv is on RX \(pin 0, its Y\) of USART0/),
    ]);
  });

  it('the input of a gate on the RX pad, which a chip moves: the chip is named, and the gate is not', async () => {
    const bench = await build({
      boards: [UNO],
      chips: [buffer('buf')],
      parts: [{ id: 'inv', part: 'logic-gate-not' }],
      wires: [
        ['A.11', 'buf.IN'],
        ['buf.OUT', 'A.0'],
        ['A.0', 'inv.A'],
      ],
      programs: [SOFT_TX],
    });
    await bench.frames(20);
    expect(plain(bench)).toEqual([
      expect.stringMatching(/^uart A: buf is on RX \(pin 0, its OUT\) of USART0/),
    ]);
  });
});

describe('a part that pulls the RX pad low and lets go of it', () => {
  /** What a SoftwareSerial sends on pin 11, while its hardware UART is on at 9600. */
  const SOFT_TX = readFileSync(
    fileURLToPath(new URL('../fixtures/softserial/tx.hex', import.meta.url)),
    'utf8',
  );
  for (const idiom of [0, 1]) {
    it(`an open-drain chip (idiom ${idiom}): it holds the pad when it falls and no more when it rises, and it is named`, async () => {
      const bench = await build({
        boards: [UNO],
        chips: [
          {
            id: 'od',
            wasm: 'board-buses/fixtures/chips-other-chips/open-drain.wasm',
            pins: ['IRQ', 'TRIG'],
            pulls: { IRQ: 'up' },
            attrs: { idiom },
          },
        ],
        wires: [
          ['A.11', 'od.TRIG'],
          ['od.IRQ', 'A.0'],
        ],
        programs: [SOFT_TX],
      });
      const edges = bench.board('A').edges(0);
      await bench.frames(20);
      expect(edges.length).toBeGreaterThan(10);
      expect(plain(bench)).toEqual([
        'uart A: od is on RX (pin 0, its IRQ) of USART0 and is no serial device, and something ' +
          'moves that pin. USART0 takes its bytes from the serial parts and the boards on its ' +
          'wire, and does not read a signal on the pin, so it receives none of it. A program ' +
          'that reads the pin itself, bit by bit, does see that signal.',
      ]);
    });
  }
});

describe('a part that is no device of the bus on a line of a hardware SPI or I2C', () => {
  /** The pins of A to the same pins of B, the ones in `through` by a buffer chip each (MISO the other way round). */
  const lines = (pins: string[], through: string[]): Wires =>
    pins.flatMap((p): Wires => {
      if (!through.includes(p)) return [[`A.${p}`, `B.${p}`]] as Wires;
      const [from, to] = p === '12' ? ['B', 'A'] : ['A', 'B'];
      return [
        [`${from}.${p}`, `b${p}.IN`],
        [`b${p}.OUT`, `${to}.${p}`],
      ] as Wires;
    });
  const pair = async (pins: string[], through: string[], programs: [string, string]) => {
    const bench = await build({
      boards: [UNO, UNO],
      chips: through.map((p) => buffer(`b${p}`)),
      wires: lines(pins, through),
      start: 'BA',
      programs: programs.map((name) => unoFixture(name)),
    });
    await bench.frames(30);
    return bench;
  };
  const SPI: [string, string] = ['spi_slave_master', 'spi_slave_responder'];
  const I2C: [string, string] = ['i2c_slave_master', 'i2c_slave_responder'];
  const SPI_PINS = ['13', '11', '12', '10'];

  it('SPI wired straight says nothing', async () => {
    await pair(SPI_PINS, [], SPI);
    expect(codes()).toEqual([]);
  });

  it('a buffer chip on SCK and one on MOSI: a notice for each, on the master', async () => {
    const bench = await pair(SPI_PINS, ['13', '11'], SPI);
    expect(codes()).toEqual(['bus-plain-part', 'bus-plain-part']);
    const [sck, mosi] = plain(bench);
    expect(sck).toBe(
      'spi A: b13 is on SCK (pin 13, its IN) of SPI and is no SPI device. SPI hands its bytes ' +
        'to the SPI devices on those lines, and does not move the pins bit by bit, so b13 sees ' +
        'nothing of a transfer there. A device or a board that takes its clock through b13 is ' +
        'not on the bus.',
    );
    // The other board has no clock, so it is no slave of this bus, and nothing is said of what
    // it would read.
    expect(mosi).toBe(
      'spi A: b11 is on MOSI (pin 11, its IN) of SPI and is no SPI device. SPI hands its bytes ' +
        'to the SPI devices on those lines, and does not move the pins bit by bit, so b11 sees ' +
        'nothing of a transfer there.',
    );
  });

  it('a buffer chip on MOSI alone: the slave board is on the bus and reads ones, as the notice says', async () => {
    const bench = await pair(SPI_PINS, ['11'], SPI);
    const slave = bench.board('B').sim;
    const printed = slave.onSerialData;
    let got = '';
    slave.onSerialData = (text) => {
      got += text;
      printed?.(text);
    };
    await bench.frames(30);
    expect(codes()).toEqual(['bus-plain-part']);
    expect(plain(bench)[0]).toBe(
      'spi A: b11 is on MOSI (pin 11, its IN) of SPI and is no SPI device. SPI hands its bytes ' +
        'to the SPI devices on those lines, and does not move the pins bit by bit, so b11 sees ' +
        'nothing of a transfer there. MOSI of Arduino Uno, a slave of this bus, is on b11 and ' +
        'not on MOSI of SPI: it reads every bit as 1.',
    );
    // The responder prints each byte it was clocked: it is clocked, and every one is FF.
    const bytes = [...got.matchAll(/got=(\d+) /g)].map((m) => m[1]);
    expect(bytes.length).toBeGreaterThan(3);
    expect([...new Set(bytes)]).toEqual(['255']);
  });

  it('a gate with an input at each end of a MOSI wire that goes straight to the slave board: that board is not said to be behind it', async () => {
    const bench = await build({
      boards: [UNO, UNO],
      chips: [],
      parts: [{ id: 'g1', part: 'logic-gate-and' }],
      // One net: the MOSI of the slave is on its master's, with a pad of the gate at each board.
      wires: [...lines(SPI_PINS, []), ['A.11', 'g1.A'], ['B.11', 'g1.B']],
      start: 'BA',
      programs: SPI.map((name) => unoFixture(name)),
    });
    await bench.frames(30);
    expect(codes()).toEqual(['bus-plain-part']);
    expect(plain(bench)).toEqual([
      'spi A: g1 is on MOSI (pin 11, its A) and MOSI (pin 11, its B) of SPI and is no SPI ' +
        'device. SPI hands its bytes to the SPI devices on those lines, and does not move the ' +
        'pins bit by bit, so g1 sees nothing of a transfer there.',
    ]);
  });

  it('a buffer chip on MISO, with the slave board behind it: its answer is not read, and the master is told', async () => {
    const bench = await pair(SPI_PINS, ['12'], SPI);
    expect(codes()).toEqual(['bus-plain-part']);
    expect(plain(bench)[0]).toBe(
      'spi A: b12 is on MISO (pin 12, its OUT) of SPI and is no SPI device. MISO of Arduino ' +
        'Uno, a slave of this bus, is on b12 and not on MISO of SPI. SPI takes what it reads ' +
        'from the SPI devices and the slave boards on its lines as bytes, and reads no pin bit ' +
        'by bit, so what Arduino Uno answers is not read.',
    );
  });

  it('a buffer chip on SS: the select is named as coming from a part, and no longer as wired to no pin', async () => {
    const bench = await pair(SPI_PINS, ['10'], SPI);
    expect(codes()).toEqual(['spi-cs-from-part']);
    expect(said[0].boardId).toBe(bench.board('B').id);
    expect(said[0].message).toMatch(
      /its SS is wired to b10 \(its OUT\), a part, and to no pin of the board that clocks it/,
    );
  });

  it('SS wired to nothing at all is still the open select it was', async () => {
    await pair(['13', '11', '12'], [], SPI);
    expect(codes()).toEqual(['spi-cs-floating']);
  });

  it('SS with only a pad that listens on it is as open: a part that holds nothing is not named', async () => {
    const bench = await build({
      boards: [UNO, UNO],
      chips: [buffer('tap')],
      wires: [...lines(['13', '11', '12'], []), ['B.10', 'tap.IN']],
      start: 'BA',
      programs: SPI.map((name) => unoFixture(name)),
    });
    await bench.frames(30);
    expect(codes()).toEqual(['spi-cs-floating']);
  });

  it('I2C wired straight says nothing', async () => {
    await pair(['A4', 'A5'], [], I2C);
    expect(codes()).toEqual([]);
  });

  it('a buffer chip on SCL: one notice on the master', async () => {
    const bench = await pair(['A4', 'A5'], ['A5'], I2C);
    expect(codes()).toEqual(['bus-plain-part']);
    expect(plain(bench)[0]).toBe(
      'i2c A: bA5 is on SCL (pin 19, its IN) of TWI and is no I2C device. TWI hands its bytes ' +
        'to the I2C devices on those lines, and does not move the pins, so bA5 sees nothing of ' +
        'the bus there, and a device wired behind it is not on the bus.',
    );
  });

  it('a buffer chip on SDA: one notice, which says that a one-way part cannot carry it on a bench either', async () => {
    const bench = await pair(['A4', 'A5'], ['A4'], I2C);
    expect(codes()).toEqual(['bus-plain-part']);
    expect(plain(bench)[0]).toMatch(
      /^i2c A: bA4 is on SDA \(pin 18, its IN\) of TWI.*On a bench SDA goes both ways/,
    );
  });

  it('the same chips on A4 and A5 say nothing to a program that never uses I2C', async () => {
    const bench = await pair(['A4', 'A5'], ['A4', 'A5'], SPI);
    expect(plain(bench).filter((t) => t.startsWith('i2c'))).toEqual([]);
  });
});

describe('an SPI device that two boards clock', () => {
  /** Answers A5 to every byte of a transaction. */
  const echo = {
    id: 'echo',
    wasm: 'board-buses/fixtures/chips-other-chips/spi-echo.wasm',
    pins: ['CS', 'SCK', 'MOSI', 'MISO'],
  };
  const shared = (first: 'A' | 'B'): Wires => {
    const of = (l: string): Wires => [
      [`${l}.13`, 'echo.SCK'],
      [`${l}.11`, 'echo.MOSI'],
      [`${l}.12`, 'echo.MISO'],
      [`${l}.9`, 'echo.CS'],
    ];
    return first === 'A' ? [...of('A'), ...of('B')] : [...of('B'), ...of('A')];
  };

  for (const first of ['A', 'B'] as const) {
    it(`the wires of ${first} drawn first: the other board is told that the device is not on its bus`, async () => {
      const bench = await build({ boards: [UNO, UNO], chips: [echo], wires: shared(first) });
      const other = first === 'A' ? 'B' : 'A';
      for (const l of [first, other]) {
        await bench.board(l).cmd('h 9');
        await bench.board(l).cmd('l 9');
        await bench.board(l).cmd('t A5');
        await bench.board(l).cmd('h 9');
      }
      expect(codes()).toEqual(['spi-device-shared']);
      expect(said[0].boardId).toBe(bench.board(other).id);
      expect(said[0].message).toMatch(
        /^echo:spi0 is on the SPI bus of Arduino Uno.*, and its clock line reaches SCK of SPI \(pin 13\) on this board as well\./,
      );
    });
  }

  for (const first of ['7', '13']) {
    it(`the other board with a second pin on the clock line, its pin ${first} drawn first: it is told all the same`, async () => {
      const pads = first === '7' ? ['7', '13'] : ['13', '7'];
      const bench = await build({
        boards: [UNO, UNO],
        chips: [echo],
        wires: [
          ...shared('A').slice(0, 4),
          ...pads.map((p): Wires[number] => [`B.${p}`, 'echo.SCK']),
          ['B.11', 'echo.MOSI'],
          ['B.12', 'echo.MISO'],
          ['B.9', 'echo.CS'],
        ],
      });
      const B = bench.board('B');
      await B.cmd('h 9');
      await B.cmd('l 9');
      await B.cmd('t A5');
      expect(codes()).toEqual(['spi-device-shared']);
      expect(said[0].boardId).toBe(B.id);
    });
  }

  it('a board that is the slave of two masters is no device that one of them has', async () => {
    const bench = await build({
      boards: [UNO, UNO, UNO],
      chips: [],
      wires: ['13', '11', '12', '10'].flatMap(
        (p): Wires => [
          [`A.${p}`, `B.${p}`],
          [`C.${p}`, `B.${p}`],
        ],
      ),
      programs: [CONSOLE.uno, unoFixture('spi_slave_responder'), CONSOLE.uno],
    });
    for (const l of ['A', 'C']) {
      await bench.board(l).cmd('l 10');
      await bench.board(l).cmd('t A5');
      await bench.board(l).cmd('h 10');
    }
    expect(codes()).toEqual([]);
  });

  it('a device with its MOSI through a buffer chip is on the bus: the chip is told what it misses, the device what it gets', async () => {
    const bench = await build({
      boards: [UNO],
      chips: [echo, buffer('b11')],
      wires: [
        ['A.13', 'echo.SCK'],
        ['A.11', 'b11.IN'],
        ['b11.OUT', 'echo.MOSI'],
        ['A.12', 'echo.MISO'],
        ['A.9', 'echo.CS'],
      ],
    });
    await bench.board('A').cmd('l 9');
    // It answers: its clock reaches the board, and that is what puts it on the bus.
    expect(await bench.board('A').cmd('t 3C')).toBe('A5');
    expect(codes().sort()).toEqual(['bus-plain-part', 'spi-wiring']);
    // All of the buffer is on this board, and no board is behind it.
    expect(plain(bench)[0]).toBe(
      'spi A: b11 is on MOSI (pin 11, its IN) of SPI and is no SPI device. SPI hands its bytes ' +
        'to the SPI devices on those lines, and does not move the pins bit by bit, so b11 sees ' +
        'nothing of a transfer there. Pins that the program moves one by one (shiftOut) are a ' +
        'signal that a part sees.',
    );
    // The leg has a wire, to the buffer: nothing tells to wire it elsewhere.
    expect(said.find((d) => d.code === 'spi-wiring')!.message).toBe(
      `echo:spi0: its MOSI is not wired directly to a GPIO of this board. ${HANDED}, where a ` +
        'real chip takes what comes through the leg (in a chain of chips, what the one before it ' +
        'shifts out).',
    );
  });

  it('a device with no wire on its MOSI is told where to wire it, at the first transfer and not before', async () => {
    const bench = await build({
      boards: [UNO],
      chips: [echo],
      wires: [
        ['A.13', 'echo.SCK'],
        ['A.12', 'echo.MISO'],
        ['A.9', 'echo.CS'],
      ],
    });
    const A = bench.board('A');
    // Moved pin by pin, its lines are read from the pins: nothing is handed to it, nothing said.
    await A.cmd('l 9');
    await A.cmd('s 11 13 3C');
    await A.cmd('h 9');
    expect(codes()).toEqual([]);
    await A.cmd('l 9');
    expect(await A.cmd('t 3C')).toBe('A5');
    expect(said.map((d) => [d.code, d.message])).toEqual([
      [
        'spi-wiring',
        `echo:spi0: its MOSI is not wired. ${HANDED}, and a real chip gets none of them ` +
          'through a leg that is wired to nothing. Wire it to MOSI of SPI (pin 11).',
      ],
    ]);
  });

  it('a device that is not selected at the first transfer is clocked no byte, as its notice has it', async () => {
    const bench = await build({
      boards: [UNO],
      chips: [echo],
      wires: [
        ['A.13', 'echo.SCK'],
        ['A.12', 'echo.MISO'],
        ['A.9', 'echo.CS'],
      ],
    });
    const A = bench.board('A');
    await A.cmd('h 9');
    // Nothing is clocked into it, and nothing comes from it: the line idles.
    expect(await A.cmd('t 3C')).toBe('FF');
    expect(said.map((d) => d.message)).toEqual([
      `echo:spi0: its MOSI is not wired. ${HANDED}, and a real chip gets none of them ` +
        'through a leg that is wired to nothing. Wire it to MOSI of SPI (pin 11).',
    ]);
  });

  describe('a device whose data line reaches the MOSI of its board and a pin of another board', () => {
    /** The chip on the bus of A, with A.11 and a pin of B on the net of its MOSI, drawn in this order. */
    const shared = (wires: Wires, second: string = UNO) =>
      build({
        boards: [UNO, second],
        chips: [echo],
        wires: [['A.13', 'echo.SCK'], ['A.12', 'echo.MISO'], ['A.9', 'echo.CS'], ...wires],
      });
    const answers = async (bench: Bench) => {
      await bench.board('A').cmd('l 9');
      const first = await bench.board('A').cmd('t 3C');
      return `${first} ${await bench.board('A').cmd('t 3C')}`;
    };

    it('in a row, board to board to chip: it is on the bus as with one board, and nothing is said', async () => {
      const bench = await shared([
        ['A.11', 'B.11'],
        ['B.11', 'echo.MOSI'],
      ]);
      expect(await answers(bench)).toBe('A5 A5');
      expect(codes()).toEqual([]);
    });

    it('as a star, the wire to the other board drawn first: nothing is said either', async () => {
      const bench = await shared([
        ['B.11', 'echo.MOSI'],
        ['A.11', 'echo.MOSI'],
      ]);
      expect(await answers(bench)).toBe('A5 A5');
      expect(codes()).toEqual([]);
    });

    it('past a second pad of the other board, its wire to the chip drawn first: nothing is said', async () => {
      const bench = await shared([
        ['B.2', 'echo.MOSI'],
        ['B.11', 'echo.MOSI'],
        ['A.11', 'B.11'],
      ]);
      expect(await answers(bench)).toBe('A5 A5');
      expect(codes()).toEqual([]);
    });

    it('with a board on the server on that line: nothing is said', async () => {
      const bench = await shared(
        [
          ['A.11', 'B.19'],
          ['B.19', 'echo.MOSI'],
        ],
        PI,
      );
      runsOnServer(bench, 'B');
      expect(await answers(bench)).toBe('A5 A5');
      expect(codes()).toEqual([]);
    });
  });

  describe('a device with its data-in leg on a supply pin of the board', () => {
    it('on ground: it is told what the bus hands it and what a real chip reads there', async () => {
      const bench = await build({
        boards: [UNO],
        chips: [echo],
        wires: [
          ['A.13', 'echo.SCK'],
          ['A.GND', 'echo.MOSI'],
          ['A.12', 'echo.MISO'],
          ['A.9', 'echo.CS'],
        ],
      });
      const A = bench.board('A');
      await A.cmd('l 9');
      // It is on the bus: its clock reaches the board.
      expect(await A.cmd('t 3C')).toBe('A5');
      expect(said.map((d) => [d.code, d.message])).toEqual([
        [
          'spi-wiring',
          `echo:spi0: its MOSI is wired to ground. ${HANDED}, where a real chip reads every ` +
            'bit as 0.',
        ],
      ]);
    });

    it('a shift register with its data leg on 5 V: it is told that a real one shifts in the level of that pin', async () => {
      const bench = await build({
        boards: [UNO],
        chips: [],
        parts: [{ id: 'u1', part: '74hc595' }],
        wires: [
          ['A.5V', 'u1.DS'],
          ['A.13', 'u1.SHCP'],
          ['A.8', 'u1.STCP'],
          ['u1.Q0', 'A.2'],
          ['u1.Q1', 'A.3'],
        ],
      });
      const A = bench.board('A');
      await A.cmd('l 8');
      await A.cmd('t 01');
      await A.cmd('h 8');
      // What it was handed, where a bench gives two ones.
      expect(`${await A.cmd('r 2')} ${await A.cmd('r 3')}`).toBe('1 0');
      const told = said.filter((d) => d.code === 'spi-wiring');
      expect(told.map((d) => d.message)).toEqual([
        expect.stringMatching(
          /^.*: its MOSI is wired to a supply pin\. The bus gives it the bytes that SPI clocks into it as if that leg were on MOSI of SPI \(pin 11\), where a real chip reads the level of that pin at every bit, whatever is sent\.$/,
        ),
      ]);
    });
  });

  it('one board and its device say nothing', async () => {
    const bench = await build({
      boards: [UNO],
      chips: [echo],
      wires: [
        ['A.13', 'echo.SCK'],
        ['A.11', 'echo.MOSI'],
        ['A.12', 'echo.MISO'],
        ['A.9', 'echo.CS'],
      ],
    });
    await bench.board('A').cmd('l 9');
    await bench.board('A').cmd('t A5');
    expect(codes()).toEqual([]);
  });
});

describe('a part on MISO of a board whose SPI it is not on', () => {
  /** Answers A5 to every byte of a transaction. */
  const echo = {
    id: 'echo',
    wasm: 'board-buses/fixtures/chips-other-chips/spi-echo.wasm',
    pins: ['CS', 'SCK', 'MOSI', 'MISO'],
  };
  const ECHO_WIRES: Wires = [
    ['A.13', 'echo.SCK'],
    ['A.11', 'echo.MOSI'],
    ['A.12', 'echo.MISO'],
    ['A.9', 'echo.CS'],
  ];

  it('a gate that puts a level on pin 12, which the program reads while its SPI only writes: it is read, and nothing is said', async () => {
    const bench = await build({
      boards: [UNO],
      chips: [],
      parts: [{ id: 'inv', part: 'logic-gate-not' }],
      wires: [
        ['A.7', 'inv.A'],
        ['inv.Y', 'A.12'],
      ],
    });
    const A = bench.board('A');
    await A.cmd('h 7');
    await A.cmd('t A5');
    expect(await A.cmd('r 12')).toBe('0');
    await A.cmd('l 7');
    await A.cmd('t 3C');
    expect(await A.cmd('r 12')).toBe('1');
    expect(codes()).toEqual([]);
  });

  it('a pad that only listens there, with no device on the bus, misses nothing and is told nothing', async () => {
    const bench = await build({
      boards: [UNO],
      chips: [buffer('tap')],
      wires: [['A.12', 'tap.IN']],
    });
    await bench.board('A').cmd('t A5');
    expect(codes()).toEqual([]);
  });

  it('a pad that only listens there, next to a device of the bus: it sees nothing of what the device answers', async () => {
    const bench = await build({
      boards: [UNO],
      chips: [echo, buffer('tap')],
      wires: [...ECHO_WIRES, ['A.12', 'tap.IN']],
    });
    const A = bench.board('A');
    await A.cmd('l 9');
    await A.cmd('t A5');
    await A.cmd('h 9');
    expect(plain(bench)).toEqual([
      'spi A: tap is on MISO (pin 12, its IN) of SPI and is no SPI device. SPI takes what it ' +
        'reads from the SPI devices on its lines as bytes, and no pin is moved for it, so tap ' +
        'sees nothing of what they answer.',
    ]);
    expect(codes()).toEqual(['bus-plain-part']);
  });
});

describe('two shift registers in a chain: the second takes its data from the first', () => {
  /** u1 has its data on pin `data`; u2 on Q7S of u1. Both are clocked by `clock` and latched by pin 8. */
  const chain = (data: string, clock: string): Circuit => ({
    boards: [UNO],
    chips: [
      { id: 'u1', part: '74hc595' },
      { id: 'u2', part: '74hc595' },
    ],
    wires: [
      [`A.${data}`, 'u1.DS'],
      [`A.${clock}`, 'u1.SHCP'],
      ['A.8', 'u1.STCP'],
      ['u1.Q7S', 'u2.DS'],
      [`A.${clock}`, 'u2.SHCP'],
      ['A.8', 'u2.STCP'],
      ['u1.Q0', 'A.2'],
      ['u2.Q0', 'A.3'],
      ['u1.Q1', 'A.5'],
      ['u2.Q1', 'A.6'],
    ],
  });
  /** Q0 and Q1 of u1, then of u2, as the board reads them. */
  const outputs = async (A: BenchBoard) =>
    [await A.cmd('r 2'), await A.cmd('r 5'), await A.cmd('r 3'), await A.cmd('r 6')].join(' ');

  it('moved pin by pin it works, and nothing is said of the leg that is on no pin of the board', async () => {
    const bench = await build(chain('4', '7'));
    const A = bench.board('A');
    await A.cmd('l 8');
    await A.cmd('s 4 7 01');
    await A.cmd('s 4 7 02');
    await A.cmd('h 8');
    // The first byte went on to u2, the second is in u1.
    expect(await outputs(A)).toBe('0 1 1 0');
    expect(said.filter((d) => /MOSI/.test(d.message))).toEqual([]);
    // Nor when the hardware SPI is used, on its own pins: the chain is not on that bus.
    await A.cmd('t A5');
    expect(said.filter((d) => /MOSI/.test(d.message))).toEqual([]);
    expect(await outputs(A)).toBe('0 1 1 0');
  });

  it('on the hardware SPI both are handed every byte, which is what the second one is told, and not to wire its leg away', async () => {
    const bench = await build(chain('11', '13'));
    const A = bench.board('A');
    await A.cmd('l 8');
    // Nothing of it from the wiring alone.
    expect(said.filter((d) => /MOSI/.test(d.message))).toEqual([]);
    await A.cmd('t 01');
    await A.cmd('t 02');
    await A.cmd('h 8');
    // Not what a bench gives: each has the last byte.
    expect(await outputs(A)).toBe('0 1 0 1');
    const told = said.filter((d) => /MOSI/.test(d.message));
    expect(told.map((d) => [d.code, d.message])).toEqual([
      [
        'spi-wiring',
        expect.stringMatching(
          /^.*: its MOSI is not wired directly to a GPIO of this board\. The bus gives it the bytes that SPI clocks into it as if that leg were on MOSI of SPI \(pin 11\), where a real chip takes what comes through the leg \(in a chain of chips, what the one before it shifts out\)\.$/,
        ),
      ],
    ]);
    expect(told[0].owners[0]).toMatch(/^u2/);
  });

  it('with a pull-down on the link between them, the second is not told that its leg is on ground', async () => {
    const drawn = chain('11', '13');
    const bench = await build({
      ...drawn,
      parts: [{ id: 'r', part: 'resistor' }],
      wires: [...drawn.wires, ['u2.DS', 'r.1'], ['r.2', 'A.GND']],
    });
    const A = bench.board('A');
    await A.cmd('l 8');
    await A.cmd('t 01');
    await A.cmd('h 8');
    const told = said.filter((d) => /MOSI/.test(d.message)).map((d) => d.message);
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('its MOSI is not wired directly to a GPIO of this board.');
    expect(told[0]).not.toContain('ground');
  });
});

describe('a part on pin 12 of two boards, with no slave board behind it', () => {
  it('the two outputs of a flip-flop: nothing comes from the other board, and nothing is said', async () => {
    const bench = await build({
      boards: [UNO, UNO],
      chips: [],
      parts: [{ id: 'ff', part: 'flip-flop-d' }],
      wires: [
        ['A.7', 'ff.CLK'],
        ['A.8', 'ff.D'],
        ['ff.Q', 'A.12'],
        ['ff.Qbar', 'B.12'],
      ],
    });
    await bench.board('A').cmd('t A5');
    expect(codes()).toEqual([]);
  });

  it('a buffer from a pin that the other board moves itself: that board is no slave, and nothing is said', async () => {
    const bench = await build({
      boards: [UNO, UNO],
      chips: [buffer('buf')],
      wires: [
        ['B.12', 'buf.IN'],
        ['buf.OUT', 'A.12'],
      ],
    });
    await bench.board('B').cmd('h 12');
    await bench.board('A').cmd('t A5');
    expect(codes()).toEqual([]);
  });

  it('the input of a gate on pin 12, next to a display that never answers: it misses nothing, and the gate works', async () => {
    const bench = await build({
      boards: [UNO],
      chips: [],
      parts: [{ id: 'inv', part: 'logic-gate-not' }],
      wires: [
        ['A.7', 'inv.A'],
        ['A.7', 'A.12'],
        ['inv.Y', 'A.8'],
      ],
    });
    const A = bench.board('A');
    const pin = (n: number) => ({ kind: 'board' as const, boardId: A.id, pin: n });
    let bytes = 0;
    const display = busRegistry.attachSpi(
      { owner: 'tft', label: 'ILI9341', pins: { sck: pin(13), mosi: pin(11), cs: pin(9) } },
      { writeOnly: true, transfer: () => (bytes++, null) },
    );
    try {
      await A.cmd('l 9');
      await A.cmd('h 7');
      await A.cmd('t A5');
      expect(await A.cmd('r 8')).toBe('0');
      await A.cmd('l 7');
      expect(await A.cmd('r 8')).toBe('1');
      expect(bytes).toBe(1);
      expect(codes()).toEqual([]);
    } finally {
      display.dispose();
    }
  });
});

describe('a board with no clock to time a wire by, next to one that runs in the tab', () => {
  /** An Uno, and a Pi on these wires that runs, or does not. */
  const withPi = async (wires: Wires, program: string, piRuns: boolean) => {
    const bench = await build({
      boards: [UNO, PI],
      chips: [],
      wires,
      programs: [program, null],
      start: 'A',
    });
    if (piRuns) runsOnServer(bench, 'B');
    return bench;
  };
  // Pins 11 and 13 of the header are GPIO17 and GPIO27.
  const GPIO: Wires = [
    ['A.7', 'B.11'],
    ['A.8', 'B.13'],
  ];

  it('levels over a wire between the two say nothing; a byte moved pin by pin is told once that its timing is lost', async () => {
    const bench = await withPi(GPIO, CONSOLE.uno, true);
    const A = bench.board('A');
    for (const cmd of ['h 7', 'l 7', 'h 7', 'l 7', 'h 8', 'l 8']) {
      await A.cmd(cmd);
      await bench.frames(4);
    }
    expect(codes()).toEqual([]);
    await A.cmd('s 7 8 A5');
    expect(said.map((d) => [d.code, d.boardId])).toEqual([
      ['line-no-clock', A.id],
      ['line-no-clock', bench.board('B').id],
    ]);
    expect(said[0].message).toMatch(
      /^The emulator of Raspberry Pi 3.* gives no clock to time a wire by\. A level, and the bytes of a serial port, go between it and Arduino Uno.*\. Edges less than 20 ms apart/,
    );
    await A.cmd('s 7 8 3C');
    expect(codes()).toHaveLength(2);
    // The next run counts its edges again, and is told once too.
    useSimulatorStore.getState().stopBoard(A.id);
    await bench.frames(2);
    useSimulatorStore.getState().startBoard(A.id);
    await bench.frames(10);
    await A.cmd('s 7 8 A5');
    await A.cmd('s 7 8 3C');
    expect(said.filter((d) => d.boardId === A.id).map((d) => d.code)).toEqual([
      'line-no-clock',
      'line-no-clock',
    ]);
  });

  it('the edges of the board on the server are not judged: they come at the time of the host, bunched after any pause of the page', async () => {
    const bench = await withPi([['A.7', 'B.11']], CONSOLE.uno, true);
    await bench.frames(4);
    const bridge = getBoardBridge(bench.board('B').id) as unknown as {
      onPinChange?: (pin: number, state: boolean) => void;
    };
    // Pin 11 of the header is GPIO17, which is how its bridge names it. A blink of the Pi, as
    // it arrives when the page was busy for a while: every edge at once.
    for (let n = 0; n < 7; n++) bridge.onPinChange?.(17, n % 2 === 0);
    expect(codes()).toEqual([]);
    // The level arrives as it always did.
    expect(await bench.board('A').cmd('r 7')).toBe('1');
  });

  it('a board that does not run reads nothing of the wire: nothing is said until it does', async () => {
    const bench = await withPi(GPIO, CONSOLE.uno, false);
    const A = bench.board('A');
    await A.cmd('s 7 8 A5');
    expect(codes()).toEqual([]);
    runsOnServer(bench, 'B');
    await bench.frames(4);
    await A.cmd('s 7 8 3C');
    expect(codes()).toEqual(['line-no-clock', 'line-no-clock']);
  });

  it('edges are a signal from the third in a row that follows another by less than 20 ms', () => {
    let run = 1;
    const signal = closeEdges(() => run);
    /** The edges at these times, in the seconds of the board that sends, and which of them told. */
    const told = (times: number[]) => times.map((t) => signal(t));
    // A level now and then is none, however many.
    expect(told([0, 0.02, 0.5, 1, 1.02, 3])).toEqual([false, false, false, false, false, false]);
    // What a board does to a pin as it starts is none either: two close edges.
    expect(told([5, 5.001, 5.002])).toEqual([false, false, false]);
    // The third is, and it is told once.
    expect(told([5.003, 5.004, 5.005])).toEqual([true, false, false]);
    // The next run counts again, and it does when the edges never paused between the two.
    run = 2;
    expect(told([5.006, 5.007, 5.008, 5.009])).toEqual([false, false, true, false]);
    run = 5;
    expect(told([9, 9.001, 9.002, 9.003, 9.004])).toEqual([false, false, false, true, false]);
    // A clock that went back, as at a reset, is no gap.
    run = 3;
    expect(told([2, 2.001, 2.002])).toEqual([false, false, false]);
    expect(told([2.003])).toEqual([true]);
    // Two close edges now and then never add up to a signal: it takes three in a row.
    run = 4;
    const pairs = [20, 20.001, 20.002, 20.5, 20.501, 20.502, 21, 21.001, 21.002];
    expect(told(pairs)).toEqual(pairs.map(() => false));
    expect(told([21.003])).toEqual([true]);
  });

  it('two boards that run in the tab say nothing of their wire', async () => {
    const bench = await build({ boards: [UNO, UNO], chips: [], wires: [['A.7', 'B.7']] });
    for (const cmd of ['h 7', 'l 7', 'h 7']) await bench.board('A').cmd(cmd);
    expect(await bench.board('B').cmd('r 7')).toBe('1');
    expect(codes()).toEqual([]);
    await bench.board('A').cmd('s 7 8 A5');
    expect(codes()).toEqual([]);
    // Nor when edges go the untimed way for a moment, as they may while an engine starts.
    busRegistry.lineWithoutClock(bench.board('A').id, bench.board('B').id, 0.02);
    expect(codes()).toEqual([]);
  });

  // Pins 23, 19 and 21 of the header are SCLK, MOSI and MISO.
  const SPI_LINES: Wires = [
    ['A.13', 'B.23'],
    ['A.11', 'B.19'],
    ['A.12', 'B.21'],
  ];
  // Pins 3 and 5 of the header are SDA1 and SCL1.
  const I2C_LINES: Wires = [
    ['A.A4', 'B.3'],
    ['A.A5', 'B.5'],
  ];

  it('an SPI master wired to its SPI clock pin, with no device on the lines: it cannot be the slave, and both are told', async () => {
    const bench = await withPi(SPI_LINES, CONSOLE.uno, true);
    await bench.board('A').cmd('t A5');
    expect(said.map((d) => [d.code, d.bus, d.boardId])).toEqual([
      ['bus-slave-unmodelled', 'spi', bench.board('A').id],
      ['bus-slave-unmodelled', 'spi', bench.board('B').id],
    ]);
    expect(said[0].message).toMatch(
      /^SCK of SPI is wired to the SPI clock pin of Raspberry Pi 3[^.,]*\. Raspberry Pi 3.* cannot be an SPI slave: its emulator models the SPI master only, so what is clocked to it is not received\.$/,
    );
    expect(said[1].message).toMatch(
      /^Arduino Uno.* clocks this board over SPI, on the pins of SPI0, and this board cannot be an SPI slave/,
    );
  });

  it('an I2C master wired to its I2C pins, which nothing answers: it cannot be the slave, and both are told the address', async () => {
    const bench = await withPi(I2C_LINES, unoFixture('i2c_slave_master'), true);
    await bench.frames(30);
    expect(said.map((d) => [d.code, d.bus, d.boardId])).toEqual([
      ['bus-slave-unmodelled', 'i2c', bench.board('A').id],
      ['bus-slave-unmodelled', 'i2c', bench.board('B').id],
    ]);
    expect(said[0].message).toMatch(
      /^Nothing answered address 0x[0-9A-F]{2} on TWI\. Raspberry Pi 3.* is wired to these lines and cannot answer as an I2C slave: its emulator models the I2C master only, so a program there that waits for an address is not heard\.$/,
    );
    expect(said[1].message).toMatch(
      /^Arduino Uno.* addressed 0x[0-9A-F]{2} on the pins of I2C1 and nothing answered\. This board cannot answer as an I2C slave/,
    );
  });

  it('with its MOSI through a buffer chip: it is no slave, and nothing is said of what it would read', async () => {
    const bench = await build({
      boards: [UNO, PI],
      chips: [buffer('ls')],
      wires: [
        ['A.11', 'ls.IN'],
        ['ls.OUT', 'B.19'],
        ['A.13', 'B.23'],
        ['A.12', 'B.21'],
      ],
      programs: [CONSOLE.uno, null],
      start: 'A',
    });
    runsOnServer(bench, 'B');
    await bench.frames(4);
    await bench.board('A').cmd('t A5');
    expect(codes()).toEqual(['bus-plain-part', 'bus-slave-unmodelled', 'bus-slave-unmodelled']);
    // One thing is said of that board, and it is that it cannot be the slave.
    expect(plain(bench)).toEqual([
      'spi A: ls is on MOSI (pin 11, its IN) of SPI and is no SPI device. SPI hands its bytes ' +
        'to the SPI devices on those lines, and does not move the pins bit by bit, so ls sees ' +
        'nothing of a transfer there.',
    ]);
  });

  it('two masters and a sensor on one I2C bus, one of them scanning: the bus works, and nothing is said', async () => {
    const bench = await build({
      boards: [UNO, PI],
      chips: [],
      wires: I2C_LINES,
      programs: [fixture('chips-other-i2c-scan/i2c-scan.ino.hex').toString('utf8'), null],
      start: 'A',
    });
    const A = bench.board('A');
    const pin = (n: number) => ({ kind: 'board' as const, boardId: A.id, pin: n });
    const sensor = busRegistry.attachI2c(
      { owner: 'sensor', label: 'SHT31', addresses: [0x44], pins: { sda: pin(18), scl: pin(19) } },
      { start: () => true, write: () => true, read: () => 0x5a, stop: () => {} },
    );
    try {
      let printed = '';
      const shown = A.sim.onSerialData;
      A.sim.onSerialData = (text) => {
        printed += text;
        shown?.(text);
      };
      runsOnServer(bench, 'B');
      await bench.frames(40);
      // It found the sensor and nothing else: every other address went unanswered.
      expect(printed).toContain('scan: 44\n');
      expect(codes()).toEqual([]);
    } finally {
      sensor.dispose();
    }
  });

  it('a board that does not run is judged by no emulator: the master is told nothing of it', async () => {
    const spi = await withPi(SPI_LINES, CONSOLE.uno, false);
    await spi.board('A').cmd('t A5');
    expect(codes()).toEqual([]);
    // It starts: the next frame is the first that is clocked to a board that cannot take it.
    runsOnServer(spi, 'B');
    await spi.frames(4);
    await spi.board('A').cmd('t 3C');
    expect(codes()).toEqual(['bus-slave-unmodelled', 'bus-slave-unmodelled']);
  });

  it('an I2C master wired to the I2C pins of a board that does not run is told nothing', async () => {
    const bench = await withPi(I2C_LINES, unoFixture('i2c_slave_master'), false);
    await bench.frames(30);
    expect(codes()).toEqual([]);
  });

  it('an I2C master wired to an Uno that is not running is told nothing: that board can be a slave', async () => {
    const bench = await build({
      boards: [UNO, UNO],
      chips: [],
      wires: [
        ['A.A4', 'B.A4'],
        ['A.A5', 'B.A5'],
      ],
      programs: [unoFixture('i2c_slave_master'), unoFixture('i2c_slave_responder')],
      start: 'A',
    });
    await bench.frames(30);
    expect(codes()).toEqual([]);
  });
});

describe('what is said of the circuit around a board (leftOut)', () => {
  type Signal = 'sda' | 'scl' | 'sck' | 'mosi' | 'miso';
  const signal = (bus: 'i2c' | 'spi', s: Signal, controller: string) => ({
    bus,
    signal: s,
    controller,
    assumed: false,
  });
  /** Board M, whose lines go to the pins of board S, which runs. */
  const around = (
    over: Partial<Around> & { slaves?: number; lines?: Record<number, ReturnType<typeof signal>> },
  ): Around => ({
    boardName: (id) => (id === 'M' ? 'Uno' : 'Other'),
    plainPads: () => [],
    reach: () => [],
    devices: () => new Set(),
    i2cTargetWired: () => false,
    beyond: (_id, pin) => [{ boardId: 'S', pin: pin + 100 }],
    engine: (id) =>
      id === 'S'
        ? {
            signalOf: (pin) => over.lines?.[pin] ?? null,
            i2cSlaves: over.slaves ?? 0,
            spiSlaves: over.slaves ?? 0,
          }
        : null,
    spiDevices: () => [],
    spiDevicesElsewhere: () => [],
    ...over,
  });
  /** Pad `pad` of part `u`, called U1, which drives it, listens on it, or cannot say. */
  const padOf = (pad: string, drives?: boolean, home?: string): PlainPad => ({
    componentId: 'u',
    label: 'U1',
    pad,
    ...(home !== undefined && { home }),
    drives: () => drives,
  });
  /** A chip on the SPI bus of M. */
  const chip = (over: Partial<SpiOnBus> = {}): SpiOnBus => ({
    owner: 'd:spi0',
    name: 'D1',
    dataIn: 'board',
    answers: true,
    ...over,
  });
  /** Board S as the slave of that bus, with its own MOSI and MISO on its pins 111 and 112. */
  const slave = (over: Partial<SpiOnBus> = {}): SpiOnBus => ({
    owner: 'spi-slave:S:0@M',
    name: 'Other (SPI slave)',
    slave: { boardId: 'S', mosi: 111, miso: 112 },
    dataIn: 'board',
    answers: true,
    ...over,
  });
  /** That pad is on these pins of board M. */
  const on = (pins: number[], pad: PlainPad): Pick<Around, 'plainPads'> => ({
    plainPads: (_id, pin) => (pins.includes(pin) ? [pad] : []),
  });
  const I2C_PINS = { 118: signal('i2c', 'sda', 'I2C0'), 119: signal('i2c', 'scl', 'I2C0') };
  const first: BusUse = { bus: 'i2c', controller: 'TWI', assumed: false, sda: 18, scl: 19 };
  const nack: BusUse = { ...first, unanswered: 0x2a };
  const frame: BusUse = {
    bus: 'spi',
    controller: 'SPI',
    assumed: false,
    sck: 13,
    mosi: 11,
    miso: 12,
  };
  const sent: BusUse = { bus: 'uart', controller: 'USART0', assumed: false, tx: 1 };
  /** Part `u` held the pad when it fell. */
  const heard: BusUse = {
    bus: 'uart',
    controller: 'USART0',
    assumed: false,
    rx: 0,
    movers: ['u'],
  };
  const texts = (use: BusUse, a: Around) => leftOut('M', use, a).map((d) => d.message);

  it('an address that nothing answers, on a bus wired to the I2C pins of a board with no slave: both boards are told, with the address', () => {
    const out = leftOut('M', nack, around({ lines: I2C_PINS }));
    expect(out.map((d) => [d.code, d.boardId])).toEqual([
      ['bus-slave-unmodelled', 'M'],
      ['bus-slave-unmodelled', 'S'],
    ]);
    expect(out[0].message).toBe(
      'Nothing answered address 0x2A on TWI. Other is wired to these lines and cannot answer ' +
        'as an I2C slave: its emulator models the I2C master only, so a program there that ' +
        'waits for an address is not heard.',
    );
    expect(out[1].message).toBe(
      'Uno addressed 0x2A on the pins of I2C0 and nothing answered. This board cannot answer ' +
        'as an I2C slave: its emulator models the I2C master only.',
    );
    expect(texts({ ...nack, unanswered: 0x08 }, around({ lines: I2C_PINS }))[0]).toMatch(
      /^Nothing answered address 0x08 on TWI\./,
    );
  });

  it('nothing is said of a board that can be a slave, of one with only one of the two lines, of pins that are no I2C pins, or of one that does not run', () => {
    expect(leftOut('M', nack, around({ lines: I2C_PINS, slaves: 1 }))).toEqual([]);
    expect(leftOut('M', nack, around({ lines: { 118: I2C_PINS[118] } }))).toEqual([]);
    expect(
      leftOut(
        'M',
        nack,
        around({ lines: { 118: I2C_PINS[118], 119: signal('i2c', 'scl', 'I2C1') } }),
      ),
    ).toEqual([]);
    expect(
      leftOut(
        'M',
        nack,
        around({ lines: { 118: signal('i2c', 'scl', 'I2C0'), 119: I2C_PINS[119] } }),
      ),
    ).toEqual([]);
    expect(leftOut('M', nack, around({}))).toEqual([]);
    expect(leftOut('M', nack, around({ lines: I2C_PINS, engine: () => null }))).toEqual([]);
  });

  it('an address that is answered says nothing of the other board', () => {
    expect(leftOut('M', first, around({ lines: I2C_PINS }))).toEqual([]);
  });

  it('an address that nothing answers on a bus with a target wired to it says nothing: a scan leaves some unanswered on a bus that works', () => {
    const asked: string[] = [];
    const withSensor = around({
      lines: I2C_PINS,
      i2cTargetWired: (id) => (asked.push(id), true),
    });
    expect(leftOut('M', nack, withSensor)).toEqual([]);
    expect(asked).toEqual(['M']);
    // A part that is a device of the bus and nothing else says nothing of that: it is asked of
    // the targets that are wired, on the bus or not.
    const devices = around({ lines: I2C_PINS, devices: () => new Set(['sensor']) });
    expect(leftOut('M', nack, devices)).toHaveLength(2);
  });

  it('a frame clocked to the SPI clock pin of a board with no slave, with no device on the lines: both boards are told', () => {
    const out = leftOut('M', frame, around({ lines: { 113: signal('spi', 'sck', 'SPI2') } }));
    expect(out.map((d) => [d.code, d.boardId])).toEqual([
      ['bus-slave-unmodelled', 'M'],
      ['bus-slave-unmodelled', 'S'],
    ]);
    // Nothing of what else is on the lines: a device that the server hosts is not seen from here.
    expect(out.map((d) => d.message)).toEqual([
      'SCK of SPI is wired to the SPI clock pin of Other. Other cannot be an SPI slave: its ' +
        'emulator models the SPI master only, so what is clocked to it is not received.',
      'Uno clocks this board over SPI, on the pins of SPI2, and this board cannot be an SPI ' +
        'slave: its emulator models the SPI master only.',
    ]);
  });

  it('a clock wired to a pin of the other board that is no SPI clock pin says nothing, and neither does a board that does not run', () => {
    expect(leftOut('M', frame, around({ lines: { 113: signal('spi', 'mosi', 'SPI2') } }))).toEqual(
      [],
    );
    expect(leftOut('M', frame, around({ lines: { 113: signal('i2c', 'scl', 'I2C0') } }))).toEqual(
      [],
    );
    expect(
      leftOut('M', frame, around({ lines: { 113: signal('spi', 'sck', 'SPI2') }, slaves: 1 })),
    ).toEqual([]);
    expect(
      leftOut(
        'M',
        frame,
        around({ lines: { 113: signal('spi', 'sck', 'SPI2') }, engine: () => null }),
      ),
    ).toEqual([]);
  });

  it('two boards that share a device are two masters: the device is named, and neither is called a failed slave', () => {
    const lines = { 113: signal('spi', 'sck', 'SPI2') };
    expect(leftOut('M', frame, around({ lines, spiDevices: () => [chip()] }))).toEqual([]);
    const out = leftOut(
      'M',
      frame,
      around({
        lines,
        spiDevicesElsewhere: () => [{ owner: 'sd', name: 'SD card', boardId: 'S' }],
      }),
    );
    expect(out.map((d) => d.code)).toEqual(['spi-device-shared']);
    expect(out[0].message).toMatch(/^SD card is on the SPI bus of Other/);
  });

  it('a controller with no pins yet says nothing', () => {
    const none = { sck: undefined, mosi: undefined, miso: undefined };
    const everywhere = around({ plainPads: () => [padOf('IN')], lines: I2C_PINS });
    expect(leftOut('M', { ...frame, ...none }, everywhere)).toEqual([]);
    expect(leftOut('M', { ...sent, tx: undefined }, everywhere)).toEqual([]);
    expect(leftOut('M', { ...nack, sda: undefined }, everywhere)).toEqual([]);
    expect(leftOut('M', { ...first, sda: undefined, scl: undefined }, everywhere)).toEqual([]);
  });

  describe('a part on a line', () => {
    it('is named with every line it is on, once', () => {
      const out = leftOut('M', frame, around(on([13, 11], padOf('IN'))));
      expect(out.map((d) => [d.code, d.owners])).toEqual([
        ['bus-plain-part', ['u', 'SPI', 'SCK', 'MOSI']],
      ]);
      expect(out[0].message).toMatch(
        /^U1 is on SCK \(pin 13, its IN\) and MOSI \(pin 11, its IN\) of SPI and is no SPI device\./,
      );
    });

    it('is told what is behind it by the line it is on: the clock takes a device off the bus, the data does not', () => {
      const [clock] = texts(frame, around(on([13, 11], padOf('IN'))));
      expect(clock).toContain(
        'A device or a board that takes its clock through U1 is not on the bus.',
      );
      expect(clock).not.toContain('reads every bit as 1');
      // On the data alone nothing is behind it that the bus knows of.
      const [data] = texts(frame, around(on([11], padOf('IN'))));
      expect(data).not.toContain('reads every bit as 1');
      expect(data).not.toContain('is not on the bus');
    });

    describe('on MOSI alone, with its other pad on a pin of the other board', () => {
      /** Pad IN of the part is on MOSI of M; its pad OUT is on pin 111 of S. */
      const through = (devices: SpiOnBus[], pin = 111, boardId = 'S') =>
        texts(
          frame,
          around({
            ...on([11], padOf('IN', false)),
            reach: () => [
              { pad: 'IN', boardId: 'M', pin: 11 },
              { pad: 'OUT', boardId, pin },
            ],
            spiDevices: () => devices,
          }),
        ).filter((text) => text.startsWith('U1 '));
      const ONES =
        ' MOSI of Other, a slave of this bus, is on U1 and not on MOSI of SPI: it reads every ' +
        'bit as 1.';

      it('which is the MOSI of a slave of this bus that MOSI does not reach: that board reads ones, and it is said', () => {
        const [text] = through([slave({ dataIn: 'elsewhere' })]);
        expect(text).toBe(
          'U1 is on MOSI (pin 11, its IN) of SPI and is no SPI device. SPI hands its bytes to ' +
            'the SPI devices on those lines, and does not move the pins bit by bit, so U1 sees ' +
            `nothing of a transfer there.${ONES}`,
        );
      });

      it('nothing is said of a board that is no slave of this bus, of one that MOSI reaches, or of a pin that is not its MOSI', () => {
        // A board that cannot be a slave, or that has not turned its slave on, is no device here.
        expect(through([])[0]).not.toContain('reads every bit as 1');
        expect(through([chip()])[0]).not.toContain('reads every bit as 1');
        expect(through([slave()])[0]).not.toContain('reads every bit as 1');
        expect(through([slave({ dataIn: 'elsewhere' })], 112)[0]).not.toContain('every bit as 1');
        const other = { boardId: 'T', mosi: 111, miso: 112 };
        expect(through([slave({ dataIn: 'elsewhere', slave: other })])[0]).not.toContain(
          'reads every bit as 1',
        );
        // Nor when the part has nothing of that board but the pad that is on MOSI here.
        const sameNet = texts(
          frame,
          around({
            ...on([11], padOf('IN', false)),
            reach: () => [
              { pad: 'IN', boardId: 'M', pin: 11 },
              { pad: 'IN', boardId: 'S', pin: 111 },
            ],
            spiDevices: () => [slave({ dataIn: 'elsewhere' })],
          }),
        );
        expect(sameNet[0]).not.toContain('reads every bit as 1');
      });
    });

    describe('is promised what a pin that the program moves would do only when it hears this board', () => {
      const MOVED_TX =
        ' A pin that the program moves itself, bit by bit, is a signal that a part sees.';
      const MOVED_SPI =
        ' Pins that the program moves one by one (shiftOut) are a signal that a part sees.';
      /** What is said of the part, on TX and on MOSI, with its pads where `reach` says. */
      const said = (pad: PlainPad, reach: Around['reach'] = () => []) => [
        texts(sent, around({ ...on([1], pad), reach }))[0],
        texts(frame, around({ ...on([11], pad), reach }))[0],
      ];

      it('with every pad of it on this board, and its pins kept here when it says where: it is', () => {
        const here = () => [
          { pad: 'IN', boardId: 'M', pin: 1 },
          { pad: 'OUT', boardId: 'M', pin: 8 },
        ];
        for (const pad of [padOf('IN'), padOf('IN', false, 'M')]) {
          const [tx, spi] = said(pad, here);
          expect(tx.endsWith(`neither does what is wired behind it.${MOVED_TX}`)).toBe(true);
          expect(spi.endsWith(`nothing of a transfer there.${MOVED_SPI}`)).toBe(true);
        }
      });

      it('with a pad on another board it is not: a part sees the pins of one board, and which is not said', () => {
        const [tx, spi] = said(padOf('IN'), () => [
          { pad: 'IN', boardId: 'M', pin: 1 },
          { pad: 'OUT', boardId: 'S', pin: 8 },
        ]);
        expect(tx.endsWith('neither does what is wired behind it.')).toBe(true);
        expect(spi.endsWith('nothing of a transfer there.')).toBe(true);
      });

      it('nor when it keeps its pins on another board, with every pad of it on this one', () => {
        const [tx, spi] = said(padOf('IN', false, 'S'));
        expect(tx.endsWith('neither does what is wired behind it.')).toBe(true);
        expect(spi.endsWith('nothing of a transfer there.')).toBe(true);
      });
    });

    it('that is a device of a bus of this kind on the board is not told that it is none', () => {
      const a = around({ ...on([13, 11, 12, 18, 19, 1, 0], padOf('X', true)) });
      const device = { ...a, devices: () => new Set(['u']) };
      for (const use of [frame, first, sent, heard]) {
        expect(leftOut('M', use, a)).toHaveLength(1);
        expect(leftOut('M', use, device)).toEqual([]);
      }
      // It is asked of the bus that is used, and only once a part is found.
      const asked: string[] = [];
      const ask = (with_: Partial<Around>) =>
        leftOut('M', frame, {
          ...around(with_),
          devices: (_id, bus) => (asked.push(bus), new Set()),
        });
      ask({});
      expect(asked).toEqual([]);
      ask(on([13, 11], padOf('X')));
      expect(asked).toEqual(['spi']);
    });

    it('on the pins of a controller whose engine does not say where it is: what is said holds if it is there', () => {
      const guess = ' The emulator of this board does not tell where the program put ';
      const a = around({ ...on([13, 18, 1, 0], padOf('X', true)) });
      for (const use of [frame, first, sent, heard]) {
        const [sure] = texts(use, a);
        const [unsure] = texts({ ...use, assumed: true }, a);
        expect(sure).not.toContain(guess);
        expect(unsure).toBe(
          `${sure}${guess}${use.controller}: this is so if ${use.controller} is on its default pins.`,
        );
      }
      // And of a board that cannot be the slave, to the one that is guessed at.
      const spi = { lines: { 113: signal('spi', 'sck', 'SPI2') } };
      const [master, slave] = texts({ ...frame, assumed: true }, around(spi));
      expect(master).toContain(guess);
      expect(slave).not.toContain(guess);
      const [asker, asked] = texts({ ...nack, assumed: true }, around({ lines: I2C_PINS }));
      expect(asker).toContain(guess);
      expect(asked).not.toContain(guess);
    });

    it('on RX is named when it held the pad as it fell, whatever it does with it by now', () => {
      // Which way the pad goes now is not asked: one that pulled the line low has let go of it.
      for (const now of [true, false, undefined]) {
        const pad = padOf('OUT', now);
        expect(texts(heard, around(on([0], pad)))).toHaveLength(1);
        expect(texts({ ...heard, movers: [] }, around(on([0], pad)))).toEqual([]);
        expect(texts({ ...heard, movers: ['v'] }, around(on([0], pad)))).toEqual([]);
      }
    });
  });

  describe('a device whose data-in leg is on no GPIO of the board', () => {
    const one = (device: SpiOnBus, use: BusUse = frame) =>
      leftOut('M', use, around({ spiDevices: () => [device] }));

    it('with no wire on the leg: what the bus hands it, what a real chip gets, and where to wire it', () => {
      const out = one(chip({ dataIn: 'open' }));
      expect(out.map((d) => [d.code, d.bus, d.boardId, d.owners])).toEqual([
        ['spi-wiring', 'spi', 'M', ['d:spi0', 'mosi']],
      ]);
      expect(out[0].message).toBe(
        `D1: its MOSI is not wired. ${HANDED}, and a real chip gets none of them through a ` +
          'leg that is wired to nothing. Wire it to MOSI of SPI (pin 11).',
      );
    });

    it('with the leg on something else: what the bus hands it, and nothing of wiring it away', () => {
      const [text] = one(chip({ dataIn: 'elsewhere' })).map((d) => d.message);
      expect(text).toBe(
        `D1: its MOSI is not wired directly to a GPIO of this board. ${HANDED}, where a real ` +
          'chip takes what comes through the leg (in a chain of chips, what the one before it ' +
          'shifts out).',
      );
    });

    it('with the leg on ground or on a supply pin: what the bus hands it, and what a real chip reads there', () => {
      const text = (dataIn: SpiOnBus['dataIn']) => one(chip({ dataIn })).map((d) => d.message);
      expect(text('gnd')).toEqual([
        `D1: its MOSI is wired to ground. ${HANDED}, where a real chip reads every bit as 0.`,
      ]);
      expect(text('vcc')).toEqual([
        `D1: its MOSI is wired to a supply pin. ${HANDED}, where a real chip reads the level ` +
          'of that pin at every bit, whatever is sent.',
      ]);
    });

    it('a controller that has no MOSI pin is named without one, and pins that are a guess are said to be', () => {
      const [bare] = one(chip({ dataIn: 'open' }), { ...frame, mosi: undefined });
      expect(bare.message).toContain('as if that leg were on MOSI of SPI, and');
      expect(bare.message.endsWith('Wire it to MOSI of SPI.')).toBe(true);
      for (const dataIn of ['open', 'elsewhere', 'gnd', 'vcc'] as const) {
        const [guess] = one(chip({ dataIn }), { ...frame, assumed: true });
        expect(guess.message.endsWith('this is so if SPI is on its default pins.')).toBe(true);
      }
    });

    it('nothing is said of a leg on the board, of a device with no such leg, or of a slave board, which is told what it reads', () => {
      expect(one(chip())).toEqual([]);
      expect(one(chip({ dataIn: 'none' }))).toEqual([]);
      expect(one(slave({ dataIn: 'elsewhere' }))).toEqual([]);
    });

    it('each device of the bus is told of its own leg', () => {
      const both = [
        chip({ dataIn: 'open' }),
        chip({ owner: 'e:spi0', name: 'E1', dataIn: 'elsewhere' }),
      ];
      const out = leftOut('M', frame, around({ spiDevices: () => both }));
      expect(out.map((d) => [d.owners[0], d.message.split(':')[0]])).toEqual([
        ['d:spi0', 'D1'],
        ['e:spi0', 'E1'],
      ]);
    });

    it('the bus is asked for by the clock pin of the controller, and not at all without one', () => {
      const asked: string[] = [];
      const a = around({ spiDevices: (id, sck) => (asked.push(`${id} ${sck}`), []) });
      leftOut('M', frame, a);
      leftOut('M', { ...frame, sck: undefined }, a);
      expect(asked).toEqual(['M 13']);
    });
  });

  describe('a part on MISO alone', () => {
    /**
     * Pad OUT of the part is on MISO of M; its pad IN is on pin 112 of S, which is a slave of
     * the bus whose MISO does not come to M straight.
     */
    const behind = (over: Parameters<typeof around>[0] = {}, pad = padOf('OUT', true)) =>
      around({
        ...on([12], pad),
        reach: () => [
          { pad: 'OUT', boardId: 'M', pin: 12 },
          { pad: 'IN', boardId: 'S', pin: 112 },
        ],
        spiDevices: () => [slave({ answers: false })],
        // That pin is a MISO pin of its board, which runs: by itself that makes it no slave.
        lines: { 112: signal('spi', 'miso', 'SPI2') },
        ...over,
      });

    it('that holds a level there is read as on a bench: nothing is said', () => {
      expect(texts(frame, around(on([12], padOf('Y', true))))).toEqual([]);
      // Nor of a part that cannot say which way its pad goes.
      expect(texts(frame, around(on([12], padOf('Y'))))).toEqual([]);
      // Nor next to a device that answers: what the part puts there is its own.
      const next = { spiDevices: () => [chip()] };
      expect(texts(frame, around({ ...on([12], padOf('Y', true)), ...next }))).toEqual([]);
      expect(texts(frame, around({ ...on([12], padOf('Y')), ...next }))).toEqual([]);
    });

    it('that listens there misses what the devices of the bus answer, when one of them answers', () => {
      const tap = on([12], padOf('IN', false));
      expect(texts(frame, around(tap))).toEqual([]);
      // A display never answers, and a device with its data-out leg elsewhere is not read.
      const quiet = [chip({ answers: false }), slave({ answers: false })];
      expect(texts(frame, around({ ...tap, spiDevices: () => quiet }))).toEqual([]);
      expect(texts(frame, around({ ...tap, spiDevices: () => [...quiet, chip()] }))).toEqual([
        'U1 is on MISO (pin 12, its IN) of SPI and is no SPI device. SPI takes what it reads ' +
          'from the SPI devices on its lines as bytes, and no pin is moved for it, so U1 sees ' +
          'nothing of what they answer.',
      ]);
    });

    it('with its other pad on the MISO of a slave of this bus, which has no wire to MISO here: what that board answers is not read', () => {
      const TEXT = (pad: string) =>
        `U1 is on MISO (pin 12, its ${pad}) of SPI and is no SPI device. MISO of Other, a slave ` +
        'of this bus, is on U1 and not on MISO of SPI. SPI takes what it reads from the SPI ' +
        'devices and the slave boards on its lines as bytes, and reads no pin bit by bit, so ' +
        'what Other answers is not read.';
      expect(texts(frame, behind())).toEqual([TEXT('OUT')]);
      // Whichever way the part has its pad: where the pads are is what is said.
      expect(texts(frame, behind({}, padOf('OUT', false)))).toEqual([TEXT('OUT')]);
      expect(texts(frame, behind({}, padOf('OUT')))).toEqual([TEXT('OUT')]);
    });

    it('nothing is said of a board that is no slave of this bus, of one whose MISO comes straight, or of a pin that is not its MISO', () => {
      // Two outputs of a flip-flop on pin 12 of two boards; a buffer from a pin that a program moves.
      expect(texts(frame, behind({ spiDevices: () => [] }))).toEqual([]);
      expect(texts(frame, behind({ spiDevices: () => [chip({ answers: false })] }))).toEqual([]);
      expect(texts(frame, behind({ spiDevices: () => [slave()] }))).toEqual([]);
      const elsewhere = { boardId: 'S', mosi: 111, miso: 113 };
      expect(
        texts(frame, behind({ spiDevices: () => [slave({ answers: false, slave: elsewhere })] })),
      ).toEqual([]);
      const other = { boardId: 'T', mosi: 111, miso: 112 };
      expect(
        texts(frame, behind({ spiDevices: () => [slave({ answers: false, slave: other })] })),
      ).toEqual([]);
      // Nor when the part has nothing of that board but the pad that is on MISO here.
      const sameNet = [
        { pad: 'OUT', boardId: 'M', pin: 12 },
        { pad: 'OUT', boardId: 'S', pin: 112 },
      ];
      expect(texts(frame, behind({ reach: () => sameNet }))).toEqual([]);
      // Nor of a pin of this board itself.
      const own = [{ pad: 'IN', boardId: 'M', pin: 112 }];
      const mine = { boardId: 'M', mosi: 111, miso: 112 };
      expect(
        texts(
          frame,
          behind({
            reach: () => own,
            spiDevices: () => [slave({ answers: false, slave: mine })],
          }),
        ),
      ).toEqual([]);
    });
  });
});

describe('the pads that no bus carries (PlainPads)', () => {
  /** Part `u`: its A is on pin 1 of board X and pin 0 of board Y, its B on nothing. */
  const resolver = (walks: { n: number }) =>
    ({
      resolve: () => ({ kind: 'floating' as const }),
      resolveAll: (ref: { pinName?: string }) => {
        walks.n++;
        return ref.pinName === 'A'
          ? [
              { kind: 'board' as const, boardId: 'X', pin: 1 },
              { kind: 'board' as const, boardId: 'Y', pin: 0 },
              { kind: 'rail' as const, rail: 'gnd' as const },
            ]
          : [];
      },
      boardKind: () => undefined,
      boards: () => [],
    }) as never;
  /** What is kept of each pad, without the question of which way it goes. */
  const kept = (pads: readonly PlainPad[]) =>
    pads.map(({ componentId, label, pad }) => ({ componentId, label, pad }));

  it('answers by board pin, walks nothing until asked, and nothing at all with no part', () => {
    const walks = { n: 0 };
    let changed = 0;
    const pads = new PlainPads(
      () => resolver(walks),
      () => changed++,
    );
    expect(pads.on('X', 1)).toEqual([]);
    expect(pads.reach('u')).toEqual([]);
    expect(walks.n).toBe(0);
    const part = pads.note({ componentId: 'u', label: 'U1', pads: ['A', 'B'] });
    expect(changed).toBe(1);
    expect(walks.n).toBe(0);
    expect(kept(pads.on('X', 1))).toEqual([{ componentId: 'u', label: 'U1', pad: 'A' }]);
    expect(kept(pads.on('Y', 0))).toEqual([{ componentId: 'u', label: 'U1', pad: 'A' }]);
    expect(pads.on('X', 2)).toEqual([]);
    expect(pads.reach('u')).toEqual([
      { pad: 'A', boardId: 'X', pin: 1 },
      { pad: 'A', boardId: 'Y', pin: 0 },
    ]);
    expect(pads.reach('v')).toEqual([]);
    expect(walks.n).toBe(2); // once a pad, for all that was asked
    pads.forget();
    expect(pads.on('X', 1)).toHaveLength(1);
    expect(walks.n).toBe(4);
    part.withhold(['A'], true); // a bus has the pad now
    expect(changed).toBe(2);
    expect(pads.on('X', 1)).toEqual([]);
    expect(pads.reach('u')).toEqual([]);
    part.withhold(['A'], true); // told twice: nothing moved, and nothing is looked for again
    part.withhold(['B'], false);
    expect(changed).toBe(2);
    part.withhold(['A'], false);
    expect(changed).toBe(3);
    expect(pads.on('X', 1)).toHaveLength(1);
    // A part that goes is found no more, next to one that stays. A part less leaves nothing new
    // to say: nobody is told to look again.
    pads.note({ componentId: 'v', pads: ['A'] });
    expect(pads.on('X', 1).map((pad) => pad.componentId)).toEqual(['u', 'v']);
    expect(changed).toBe(4);
    part.dispose();
    expect(changed).toBe(4);
    expect(pads.on('X', 1).map((pad) => pad.componentId)).toEqual(['v']);
    expect(pads.reach('u')).toEqual([]);
  });

  it('a part that is there again replaces what was kept of it, and what is left of the first changes nothing', () => {
    const pads = new PlainPads(
      () => resolver({ n: 0 }),
      () => {},
    );
    const first = pads.note({ componentId: 'u', pads: ['B'] });
    pads.note({ componentId: 'u', pads: ['A'] });
    expect(kept(pads.on('X', 1))).toEqual([{ componentId: 'u', label: 'u', pad: 'A' }]);
    first.withhold(['A'], true);
    first.started();
    first.dispose();
    expect(pads.on('X', 1)).toHaveLength(1);
  });

  it('each pad says which way it goes as the part has it when it is asked, or that the part cannot say', () => {
    const pads = new PlainPads(
      () => resolver({ n: 0 }),
      () => {},
    );
    pads.note({ componentId: 'plain', pads: ['A'] });
    expect(pads.on('X', 1)[0].drives()).toBeUndefined();
    const out = new Set<string>();
    pads.note({ componentId: 'plain', pads: ['A'], drives: (pad) => out.has(pad) });
    const [pad] = pads.on('X', 1);
    expect(pad.drives()).toBe(false);
    out.add('A');
    expect(pad.drives()).toBe(true);
  });

  it('each pad says which board the part keeps its pins on, for a part that was told', () => {
    const pads = new PlainPads(
      () => resolver({ n: 0 }),
      () => {},
    );
    pads.note({ componentId: 'chip', pads: ['A'], home: 'Y' });
    pads.note({ componentId: 'gate', pads: ['A'] });
    expect(pads.on('X', 1).map((pad) => [pad.componentId, pad.home])).toEqual([
      ['chip', 'Y'],
      ['gate', undefined],
    ]);
    expect('home' in pads.on('X', 1)[1]).toBe(false);
  });

  it('a part that has not started is not there yet, and what a bus takes of it while it starts never is', () => {
    let changed = 0;
    const pads = new PlainPads(
      () => resolver({ n: 0 }),
      () => changed++,
    );
    const chip = pads.note({ componentId: 'u', pads: ['A'] }, false);
    expect(pads.on('X', 1)).toEqual([]);
    changed = 0;
    chip.withhold(['A'], true);
    chip.withhold(['A'], false);
    // Nobody was told of it, so nobody has to look again.
    expect(changed).toBe(0);
    chip.started();
    expect(changed).toBe(1);
    expect(pads.on('X', 1)).toHaveLength(1);
    chip.started();
    expect(changed).toBe(1);
    const bus = pads.note({ componentId: 'v', pads: ['A'] }, false);
    bus.withhold(['A'], true);
    bus.started();
    expect(kept(pads.on('X', 1))).toEqual([{ componentId: 'u', label: 'u', pad: 'A' }]);
  });

  it('emptied, it keeps no part', () => {
    const pads = new PlainPads(
      () => resolver({ n: 0 }),
      () => {},
    );
    const part = pads.note({ componentId: 'u', pads: ['A'] });
    expect(pads.on('X', 1)).toHaveLength(1);
    pads.clear();
    expect(pads.on('X', 1)).toEqual([]);
    // What is left of the part changes nothing.
    part.withhold(['A'], false);
    part.dispose();
    expect(pads.on('X', 1)).toEqual([]);
  });
});
