/**
 * A UART at one end of a wire and a plain pin at the other, on another board
 * or on the same one: SoftwareSerial wired to a hardware UART. The boards here
 * are ports, pads and a clock of no engine.
 */
import { describe, expect, it } from 'vitest';

import { registerBoardPinFunctions } from '../pinFunctions';
import { BusRegistry } from '../registry';
import type {
  BoardPins,
  GuestClock,
  NetResolver,
  PinRef,
  ResolvedPin,
  UartConfig,
  UartControllerPort,
  UartRouting,
} from '../types';
import {
  frameBitCount,
  frameTransitions,
  parseUartFrame,
  type UartFrameErrors,
} from '../uartFrame';

const HZ = 16e6;
const RX = 0;
const TX = 1;
const RX1 = 19;
const TX1 = 18;

registerBoardPinFunctions(['soft-wires-board'], {
  routing: 'fixed',
  source: 'test',
  controllers: [
    { bus: 'uart', unit: 0, name: 'USART0', arduino: ['Serial'], defaultPins: { rx: RX, tx: TX } },
    {
      bus: 'uart',
      unit: 1,
      name: 'USART1',
      arduino: ['Serial1'],
      defaultPins: { rx: RX1, tx: TX1 },
    },
  ],
  pins: {},
});

/** Nets of `board:pin`, and of `part/pin`. */
class Wires implements NetResolver {
  nets: string[][] = [];
  resolve = (ref: PinRef): ResolvedPin => this.resolveAll(ref)[0] ?? { kind: 'floating' };
  resolveAll(ref: PinRef, everyPad = false): ResolvedPin[] {
    const at =
      ref.kind === 'board' ? `${ref.boardId}:${ref.pin}` : `${ref.componentId}/${ref.pinName}`;
    const net = this.nets.find((n) => n.includes(at)) ?? [at];
    const pads = [...new Set([at, ...net])].filter((k) => k.includes(':')).map((k) => k.split(':'));
    return pads
      .filter(([id, pin]) => everyPad || pin === pads.find((p) => p[0] === id)![1])
      .map(([boardId, pin]) => ({ kind: 'board', boardId, pin: Number(pin) }));
  }
  boardKind = () => 'soft-wires-board';
  boards = () => ['a', 'b'];
}

/** `tells`: its UARTs say what was wrong with a frame, and hear and send breaks. */
function board(tells = false) {
  const listeners = new Map<number, Set<Parameters<BoardPins['onPinChange']>[1]>>();
  const levels = new Map<number, boolean>();
  let now = 0;
  let timers: Array<{ at: number; cb: () => void }> = [];
  /** What a sender on the wire put on its pads, from its bytes. */
  const edges: Array<[pin: number, level: boolean, at: number]> = [];
  const pins: BoardPins = {
    onPinChange(pin, cb) {
      const set = listeners.get(pin) ?? new Set();
      listeners.set(pin, set.add(cb));
      return () => set.delete(cb);
    },
    peekPinState: (pin) => levels.get(pin),
    driveInput: () => {},
  };
  const clock: GuestClock = {
    now: () => now,
    clockHz: () => HZ,
    scheduleEdge: (pin, level, at) => void edges.push([pin, level, at]),
    at(at, cb) {
      const timer = { at, cb };
      timers.push(timer);
      return () => void (timers = timers.filter((t) => t !== timer));
    },
  };
  const move = (pin: number, level: boolean, source: 'mcu' | 'external') => {
    levels.set(pin, level);
    for (const cb of listeners.get(pin) ?? []) cb(pin, level, source);
  };
  const goTo = (at: number) => {
    for (;;) {
      const next = timers.filter((t) => t.at <= at).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      timers = timers.filter((t) => t !== next);
      now = next.at;
      next.cb();
    }
    now = at;
  };
  const uart = [0, 1].map((unit) => {
    const heard: Array<number | string> = [];
    let send: ((byte: number) => void) | null = null;
    let sendBreak: ((seconds: number) => void) | null = null;
    const port: UartControllerPort & {
      set: UartConfig;
      on: UartRouting | 'static';
      echoesOwnTx?: boolean;
      heard: Array<number | string>;
      say(byte: number): void;
      /** Holds its line low for `bits` at 9600 baud. */
      low?(bits: number): void;
    } = {
      bus: 'uart',
      unit,
      name: `USART${unit}`,
      set: { baud: 9600, frame: '8N1' },
      on: 'static',
      heard,
      setTxHandler: (h) => void (send = h),
      receive: (byte) => void heard.push(byte),
      config() {
        return this.set;
      },
      routing() {
        return this.on;
      },
      say: (byte) => send!(byte),
      ...(tells && {
        receiveDamaged: (byte: number, { framing, parity }: UartFrameErrors) =>
          void heard.push(`${byte}${framing ? ' FE' : ''}${parity ? ' PE' : ''}`),
        breakEnded: (seconds: number) =>
          void heard.push(`break of ${Math.round(seconds * 96_000) / 10}`),
        setBreakHandler: (h: ((seconds: number) => void) | null) => void (sendBreak = h),
        low: (bits: number) => sendBreak?.(bits / 9600),
      }),
    };
    return port;
  });
  return {
    binding: { pins, spi: [], uart, clock },
    uart,
    edges,
    /** The program sends the bytes on a pin itself, bit by bit; or they are there from outside. */
    bang(
      pin: number,
      bytes: number[],
      baud = 9600,
      frame = '8N1',
      source: 'mcu' | 'external' = 'mcu',
    ) {
      const spec = parseUartFrame(frame);
      const bit = HZ / baud;
      for (const byte of bytes) {
        const from = now;
        for (const { slot, level } of frameTransitions(byte, spec)) {
          goTo(Math.round(from + slot * bit));
          move(pin, level, source);
        }
        goTo(Math.round(from + frameBitCount(spec) * bit));
      }
    },
    /** The program holds a pin low for `bits` at 9600 baud, or for good. */
    hold(pin: number, bits: number) {
      move(pin, false, 'mcu');
      goTo(now + Math.round((Math.min(bits, 1000) * HZ) / 9600));
      if (bits !== Infinity) move(pin, true, 'mcu');
    },
  };
}

function bench(...nets: string[][]) {
  return benchOf(false, nets);
}

function benchOf(tells: boolean, nets: string[][]) {
  const reg = new BusRegistry();
  const wires = new Wires();
  wires.nets = nets;
  reg.setResolver(wires);
  const notes: string[] = [];
  reg.onDiagnostic((d) => notes.push(d.message));
  const [a, b] = [board(tells), board(tells)];
  reg.bindEngine('a', a.binding);
  reg.bindEngine('b', b.binding);
  reg.netlistChanged();
  return { a, b, reg, wires, notes };
}

const TEXT = [0x55, 0x00, 0xff, 0x4b];

describe('what a program sends on a pin bit by bit', () => {
  it('is heard by the UART of another board that the pin is wired to', () => {
    const { a, b, notes } = bench(['a:3', `b:${RX1}`]);
    a.bang(3, TEXT);
    expect([b.uart[1].heard, b.uart[0].heard]).toEqual([TEXT, []]);
    expect(notes).toEqual([]);
  });

  it('is heard by a UART of its own board', () => {
    const { a, notes } = bench(['a:3', `a:${RX}`]);
    a.bang(3, TEXT);
    expect(a.uart.map((u) => u.heard)).toEqual([TEXT, []]);
    expect(notes).toEqual([]);
  });

  it('reaches every UART on the wire once', () => {
    const { a, b, notes } = bench(['a:3', `a:${RX}`, `b:${RX}`, `b:${RX1}`]);
    a.bang(3, TEXT);
    expect([...a.uart, ...b.uart].map((u) => u.heard)).toEqual([TEXT, [], TEXT, TEXT]);
    expect(notes).toEqual([]); // two RX on one wire, and something that sends
  });

  it('is not sent again by the other pins it is on', () => {
    const { a, b } = bench(['a:3', 'b:5', `b:${RX}`]);
    a.bang(3, TEXT);
    b.bang(5, TEXT, 9600, '8N1', 'external'); // the same edges, on the pin that hears them
    expect(b.uart[0].heard).toEqual(TEXT);
  });

  it('is heard by a module, whichever pin of the wire its own lands on', () => {
    for (const net of [
      ['a:3', 'b:5', 'gps/RX'],
      ['b:5', 'a:3', 'gps/RX'],
      ['b:5', `b:${RX}`, 'a:3', 'gps/RX'],
    ]) {
      const { a, b, reg, notes } = bench(net);
      const heard: number[] = [];
      reg.attachUart(
        { owner: 'gps', pins: { rx: 'RX' }, baud: 9600 },
        { receive: (byte) => void heard.push(byte) },
      );
      a.bang(3, TEXT);
      expect([heard, b.uart[0].heard, notes]).toEqual([
        TEXT,
        net.includes(`b:${RX}`) ? TEXT : [],
        [],
      ]);
    }
  });

  it('is read at the rate the program of the UART has set, from the next frame on', () => {
    const { a, b } = bench(['a:3', `b:${RX}`]);
    const [uart] = b.uart;
    uart.set = {}; // not set up yet
    a.bang(3, [0x41]);
    expect(uart.heard).toEqual([]);
    uart.set = { baud: 19_200 };
    a.bang(3, [0x42], 19_200);
    uart.set = { baud: 4800, frame: '7E1' };
    a.bang(3, [0x43], 4800, '7E1');
    expect(uart.heard).toEqual([0x42, 0x43]);
    a.bang(3, [0x44], 9600);
    expect(uart.heard.slice(2)).not.toEqual([0x44]);
  });

  it('is not kept with a wrong parity bit, which the driver of a UART drops', () => {
    const { a, b } = bench(['a:3', `b:${RX}`]);
    b.uart[0].set = { baud: 9600, frame: '8E1' };
    a.bang(3, [0x01, 0x03], 9600, '8O1');
    a.bang(3, [0x07], 9600, '8E1');
    expect(b.uart[0].heard).toEqual([0x07]);
  });

  it('is on no wire once that is cut', () => {
    const { a, b, reg, wires } = bench(['a:3', `b:${RX}`]);
    wires.nets = [];
    reg.netlistChanged();
    a.bang(3, TEXT);
    expect(b.uart[0].heard).toEqual([]);
  });
});

describe('what a UART sends', () => {
  it('is on the pins of its own board that the wire goes to, as edges', () => {
    const { a } = bench([`a:${TX1}`, 'a:5', 'a:6']);
    a.uart[1].say(0x55);
    const bit = HZ / 9600;
    for (const pin of [5, 6]) {
      const at = a.edges.filter((e) => e[0] === pin);
      expect(at).toHaveLength(10);
      expect([at[0], at[9]]).toEqual([
        [pin, false, 0],
        [pin, true, Math.round(9 * bit)],
      ]);
    }
  });

  it('goes to a clock that takes frames as whole ones, each with the end of its line', () => {
    const { a } = bench([`a:${TX1}`, 'a:5']);
    const frames: unknown[] = [];
    a.binding.clock.scheduleFrame = (...frame) => void frames.push(frame);
    a.uart[1].say(0x0f);
    a.uart[1].say(0xff);
    const at = (bits: number) => Math.round((bits * HZ) / 9600);
    const first = [0, 1, 5, 9].map((bits, i) => [i % 2 === 1, at(bits)]);
    const second = [10, 11].map((bits, i) => [i % 2 === 1, at(bits)]);
    expect(frames).toEqual([
      [5, first, at(10)],
      [5, second, at(20)],
    ]);
    expect(a.edges).toEqual([]);
  });

  it('comes back once by a wire to an RX of its board, its own or the other', () => {
    const { a, notes } = bench([`a:${TX}`, `a:${RX}`], [`a:${TX1}`, `a:${RX1}`]);
    a.uart[0].say(0x41);
    a.uart[1].say(0x42);
    expect(a.uart.map((u) => u.heard)).toEqual([[0x41], [0x42]]);
    expect(notes).toEqual([]);
  });
});

describe('a damaged frame, and a break', () => {
  /** Boards whose UARTs say what was wrong with a frame. */
  const telling = (...nets: string[][]) => benchOf(true, nets);

  it('a byte with a wrong parity bit comes with its error, whoever sends it', () => {
    const { a, b, notes } = telling(['a:3', `b:${RX}`], [`a:${TX1}`, `b:${RX1}`]);
    for (const u of b.uart) u.set = { baud: 9600, frame: '8E1' };
    a.uart[1].set = { baud: 9600, frame: '8O1' };
    a.bang(3, [0x01], 9600, '8O1');
    a.bang(3, [0x07], 9600, '8E1');
    a.uart[1].say(0x03);
    expect(b.uart.map((u) => u.heard)).toEqual([['1 PE', 0x07], ['3 PE']]);
    expect(notes).toHaveLength(1); // the two UARTs disagree on the frame
  });

  it('a pin held low is a byte of zeros at once, and a break when it is let go', () => {
    const { a, b } = telling(['a:3', `b:${RX}`]);
    a.hold(3, 13);
    a.bang(3, [0x55]);
    expect(b.uart[0].heard).toEqual(['0 FE', 'break of 13', 0x55]);
    a.hold(3, Infinity);
    expect(b.uart[0].heard.slice(3)).toEqual(['0 FE']);
  });

  it('a UART that sends a break is heard at the rate of each that listens', () => {
    const { a, b, reg } = telling([`a:${TX}`, `b:${RX}`, `b:${RX1}`, 'gps/RX']);
    b.uart[1].set = { baud: 4800 };
    const module: number[] = [];
    reg.attachUart(
      { owner: 'gps', pins: { rx: 'RX' }, baud: 9600 },
      { receive: (byte) => void module.push(byte) },
    );
    a.uart[0].low!(14);
    a.uart[0].say(0x42);
    // seven bits of 4800 baud: a start bit, six zeros and two ones
    expect(b.uart.map((u) => u.heard.slice(0, 2))).toEqual([
      ['0 FE', 'break of 14'],
      [0xc0, ...b.uart[1].heard.slice(1, 2)],
    ]);
    expect(module).toEqual([0x00, 0x42]); // as its driver has them
  });

  it('it is low for as long on a plain pin of the wire, and the next byte waits for a bit of rest', () => {
    const { a, b } = telling([`a:${TX}`, 'b:5']);
    a.uart[0].low!(20);
    a.uart[0].say(0xff);
    const bit = HZ / 9600;
    expect(b.edges).toEqual([
      [5, false, 0],
      [5, true, Math.round(20 * bit)],
      [5, false, Math.round(22 * bit)],
      [5, true, Math.round(23 * bit)],
    ]);
  });

  it('comes back by a wire to an RX, and not inside a UART that hears itself anyway', () => {
    const { a } = telling([`a:${TX}`, `a:${RX}`], [`a:${TX1}`]);
    a.uart[0].low!(13);
    expect(a.uart[0].heard).toEqual(['0 FE', 'break of 13']);
    for (const echoes of [false, true]) {
      const { a, b, reg } = telling([`a:${TX1}`, `b:${RX}`]);
      a.uart[1].on = { rx: TX1, tx: TX1 }; // one wire for both ways
      a.uart[1].echoesOwnTx = echoes;
      reg.bindEngine('a', a.binding);
      a.uart[1].low!(13);
      expect(a.uart[1].heard).toEqual(echoes ? [] : ['0 FE', 'break of 13']);
      expect(b.uart[0].heard).toEqual(['0 FE', 'break of 13']);
    }
  });

  it('for a UART that cannot say, a break is a byte of zeros', () => {
    const { a, b } = bench(['a:3', `b:${RX}`]);
    a.hold(3, 13);
    expect(b.uart[0].heard).toEqual([0x00]);
  });

  it('a board that is gone sends none', () => {
    const { a, b, reg } = telling([`a:${TX}`, `b:${RX}`]);
    reg.bindEngine('a', null);
    a.uart[0].low!(13);
    expect(b.uart[0].heard).toEqual([]);
  });
});
