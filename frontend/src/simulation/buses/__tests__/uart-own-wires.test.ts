/**
 * A UART whose engine has the wires of its board (UartControllerPort.hasOwnWires)
 * has a transmitter's bits on every pad of the line at their time, and its
 * receivers hear them there. The wire hands what it sends to the parts and to
 * the other boards, and not a second time to a controller of the same board.
 */
import { describe, expect, it } from 'vitest';
import { BusRegistry } from '../registry';
import { registerBoardPinFunctions } from '../pinFunctions';
import type {
  BoardPins,
  GuestClock,
  NetResolver,
  PinRef,
  ResolvedPin,
  UartConfig,
  UartControllerPort,
  UartEndpoint,
  UartRouting,
} from '../types';

const NS_PER_MS = 1e6;
const BAUD = 9600;

class Port implements UartControllerPort {
  readonly bus = 'uart' as const;
  heard: string[] = [];
  private send: ((byte: number) => void) | null = null;
  private hold: ((seconds: number) => void) | null = null;
  readonly unit: number;
  readonly name: string;
  readonly hasOwnWires: boolean;
  private readonly pads: UartRouting;
  constructor(unit: number, name: string, pads: UartRouting, hasOwnWires: boolean) {
    this.unit = unit;
    this.name = name;
    this.pads = pads;
    this.hasOwnWires = hasOwnWires;
  }
  setTxHandler(handler: ((byte: number) => void) | null): void {
    this.send = handler;
  }
  setBreakHandler(handler: ((seconds: number) => void) | null): void {
    this.hold = handler;
  }
  receive(byte: number): void {
    this.heard.push(String.fromCharCode(byte));
  }
  /** The first ten bit times of a break. */
  receiveDamaged(): void {}
  breakEnded(): void {
    this.heard.push('break');
  }
  config(): UartConfig {
    return { baud: BAUD };
  }
  routing(): UartRouting {
    return this.pads;
  }
  /** What the guest sends: a character, and a line held low. */
  sends(text: string): void {
    this.send?.(text.charCodeAt(0));
    this.hold?.(20 * (10 / BAUD));
  }
}

class Part implements UartEndpoint {
  heard = '';
  receive(byte: number): void {
    this.heard += String.fromCharCode(byte);
  }
}

/** Pads that the test's guest moves, on a clock of 1 GHz that the test turns. */
class Guest implements BoardPins, GuestClock {
  private readonly watchers: Array<{ pin: number; cb: (pin: number, level: boolean) => void }> = [];
  private due: Array<{ at: number; cb: () => void }> = [];
  private readonly levels = new Map<number, boolean>();
  private cycles = 0;
  onPinChange(pin: number, cb: (pin: number, level: boolean) => void): () => void {
    this.watchers.push({ pin, cb });
    return () => {};
  }
  peekPinState(pin: number): boolean | undefined {
    return this.levels.get(pin);
  }
  driveInput(): void {}
  now(): number {
    return this.cycles;
  }
  clockHz(): number {
    return 1e9;
  }
  scheduleEdge(): void {}
  at(cycle: number, cb: () => void): () => void {
    const entry = { at: cycle, cb };
    this.due.push(entry);
    return () => {
      this.due = this.due.filter((e) => e !== entry);
    };
  }
  run(ns: number): void {
    const end = this.cycles + ns;
    for (;;) {
      this.due.sort((a, b) => a.at - b.at);
      if (!(this.due[0]?.at <= end)) break;
      const { at, cb } = this.due.shift()!;
      this.cycles = at;
      cb();
    }
    this.cycles = end;
  }
  /** One frame, 8N1, by digitalWrite(). */
  bitBang(pin: number, text: string): void {
    const byte = text.charCodeAt(0);
    for (const bit of [0, ...Array.from({ length: 8 }, (_, i) => (byte >> i) & 1), 1]) {
      this.levels.set(pin, bit === 1);
      for (const w of this.watchers) if (w.pin === pin) w.cb(pin, bit === 1);
      this.run(1e9 / BAUD);
    }
  }
}

registerBoardPinFunctions(['test-own-wires'], {
  routing: 'matrix',
  source: 'test',
  controllers: [],
  pins: {},
});

/**
 * Board `a` with a transmitter on pad `sender`, a receiver on 44 and a UART whose two
 * lines are both on 45, and board `b` with a receiver on 5. 43, 44 and 46 are
 * one line with b's 5. One part listens on it, by its leg at 44, another on 45.
 */
function rig(hasOwnWires: boolean, sender = 43) {
  const LINE = [
    { kind: 'board', boardId: 'a', pin: 43 },
    { kind: 'board', boardId: 'a', pin: 44 },
    { kind: 'board', boardId: 'a', pin: 46 },
    { kind: 'board', boardId: 'b', pin: 5 },
  ] satisfies ResolvedPin[];
  const circuit: NetResolver = {
    resolve: (ref: PinRef) =>
      ref.kind === 'board'
        ? { kind: 'board', boardId: ref.boardId, pin: ref.pin }
        : { kind: 'board', boardId: 'a', pin: ref.componentId === 'part' ? 44 : 45 },
    resolveAll(ref: PinRef): ResolvedPin[] {
      const at = this.resolve(ref);
      return at.kind === 'board' && LINE.some((p) => p.boardId === at.boardId && p.pin === at.pin)
        ? LINE
        : [at];
    },
    boardKind: () => 'test-own-wires',
    boards: () => ['a', 'b'],
  };
  const reg = new BusRegistry();
  reg.setResolver(circuit);
  const tx = new Port(1, 'UART1', { tx: sender }, hasOwnWires);
  const rx = new Port(2, 'UART2', { rx: 44 }, hasOwnWires);
  const oneWire = new Port(3, 'UART3', { tx: 45, rx: 45 }, hasOwnWires);
  const far = new Port(1, 'UART1', { rx: 5 }, hasOwnWires);
  const guest = new Guest();
  reg.bindEngine('a', { pins: guest, clock: guest, spi: [], uart: [tx, rx, oneWire] });
  reg.bindEngine('b', { pins: new Guest(), spi: [], uart: [far] });
  const part = new Part();
  const servo = new Part();
  reg.attachUart({ owner: 'part', baud: BAUD, pins: { rx: 'RX' } }, part);
  reg.attachUart({ owner: 'servo', baud: BAUD, pins: { rx: 'DATA' } }, servo);
  return { tx, rx, oneWire, far, part, servo, guest };
}

describe('what a controller sends on a wire of its own board', () => {
  it('is handed over to the parts and to another board, not to a receiver whose engine has heard it', () => {
    const { tx, rx, far, part } = rig(true);
    tx.sends('x');
    expect(rx.heard).toEqual([]);
    expect(far.heard).toEqual(['x', 'break']);
    expect(part.heard).toContain('x');
  });

  it('is handed over to all of them when its engine has no wires', () => {
    const { tx, rx, far, part } = rig(false);
    tx.sends('x');
    expect(rx.heard).toEqual(['x', 'break']);
    expect(far.heard).toEqual(['x', 'break']);
    expect(part.heard).toContain('x');
  });

  it.each([
    [true, []],
    [false, ['x', 'break']],
  ])('on one pad with its receiver: engine with wires %s', (own, heard) => {
    const { oneWire, servo } = rig(own);
    oneWire.sends('x');
    expect(oneWire.heard).toEqual(heard);
    expect(servo.heard).toContain('x');
  });
});

it.each([
  [true, []],
  [false, ['U']],
])(
  'a frame that the program writes bit by bit reaches the receiver once: engine with wires %s',
  (own, heard) => {
    // The transmitter is on another pad: the program moves this line by itself.
    const { rx, guest, far } = rig(own, 40);
    guest.run(NS_PER_MS);
    guest.bitBang(46, 'U');
    guest.run(NS_PER_MS);
    expect(rx.heard).toEqual(heard);
    expect(far.heard).toEqual(['U']);
  },
);
