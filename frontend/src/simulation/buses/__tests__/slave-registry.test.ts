/**
 * One board the slave of another, as BusRegistry links them: both ends are
 * ports of no engine, which is all it knows of any.
 */
import { describe, expect, it, vi } from 'vitest';

import { BusRegistry } from '../registry';
import { reverseBits } from '../spiBus';
import type {
  BitOrder,
  BoardPins,
  EngineBinding,
  I2cTransactionHandler,
  NetResolver,
  PinRef,
  ResolvedPin,
  SpiControllerConfig,
} from '../types';

/** SCK, MOSI, MISO and SS, the same pins on every board. */
const SCK = 1;
const MOSI = 2;
const MISO = 3;
const SS = 4;
const SDA = 5;
const SCL = 6;

/** Boards of one kind, joined by nets of `board:pin`. */
class Wires implements NetResolver {
  nets: string[][] = [];
  resolve(ref: PinRef): ResolvedPin {
    return ref.kind === 'board'
      ? { kind: 'board', boardId: ref.boardId, pin: ref.pin }
      : { kind: 'floating' };
  }
  resolveAll(ref: PinRef): ResolvedPin[] {
    if (ref.kind !== 'board') return [];
    const at = `${ref.boardId}:${ref.pin}`;
    return (this.nets.find((n) => n.includes(at)) ?? [at]).map((k) => {
      const [boardId, pin] = k.split(':');
      return { kind: 'board', boardId, pin: Number(pin) };
    });
  }
  boardKind = () => 'a-board';
  boardName = (id: string) => `Board ${id}`;
  boards = () => ['m', 'a', 'b'];
}

/** The pads of a board, whose program drives the ones it is told to. */
class Pads implements BoardPins {
  private readonly level = new Map<number, boolean>();
  private readonly listeners = new Map<number, Set<(pin: number, level: boolean) => void>>();
  /** What the circuit put on them. */
  readonly inputs: Array<[number, boolean]> = [];
  onPinChange(pin: number, cb: (pin: number, level: boolean) => void): () => void {
    const set = this.listeners.get(pin) ?? new Set();
    this.listeners.set(pin, set.add(cb));
    return () => set.delete(cb);
  }
  peekPinState = (pin: number) => this.level.get(pin);
  driveInput = (pin: number, level: boolean) => void this.inputs.push([pin, level]);
  drive(pin: number, level: boolean): void {
    this.level.set(pin, level);
    for (const cb of this.listeners.get(pin) ?? []) cb(pin, level);
  }
}

function master(config: SpiControllerConfig) {
  const pads = new Pads();
  let send: ((mosi: number, bits: number) => number) | null = null;
  const binding: EngineBinding = {
    pins: pads,
    spi: [
      {
        bus: 'spi',
        unit: 0,
        name: 'SPI',
        setFrameHandler: (h) => void (send = h),
        setBlockHandler: () => {},
        setHardwareCsHandler: () => {},
        config: () => config,
        routing: () => ({ sck: SCK, mosi: MOSI, miso: MISO, cs: [] }),
      },
    ],
  };
  return {
    binding,
    /** One frame with the select low. */
    frame(value: number, bits = 8): number {
      pads.drive(SS, false);
      const back = send!(value, bits);
      pads.drive(SS, true);
      return back;
    },
    pads,
  };
}

function slave(bitOrder: BitOrder = 'msb') {
  const pads = new Pads();
  const seen: string[] = [];
  let config: SpiControllerConfig = { enabled: true, mode: 0, bitOrder };
  let changed: (() => void) | null = null;
  const linked = vi.fn();
  const binding: EngineBinding = {
    pins: pads,
    spi: [],
    spiPeripheral: [
      {
        pins: { sck: SCK, mosi: MOSI, miso: MISO, ss: SS },
        guest: { seconds: () => 0, run: () => {} },
        config: () => config,
        exchange: (mosi, bits, seconds) => {
          seen.push(`${mosi.toString(16)}/${bits} in ${seconds * 1e6}us`);
          return 0x13;
        },
        peek: () => null,
        deselect: () => {},
        onChange: (cb) => void (changed = cb),
        linked,
      },
    ],
  };
  return {
    binding,
    pads,
    seen,
    linked,
    set(next: SpiControllerConfig) {
      config = next;
      changed?.();
    },
  };
}

const all = (pins: number[], ...boards: string[]) =>
  pins.map((p) => boards.map((b) => `${b}:${p}`));

/** The boards on one bus, wired pin to pin unless told otherwise. */
function bus(boards: Record<string, { binding: EngineBinding }>, nets?: string[][]) {
  const reg = new BusRegistry();
  const wires = new Wires();
  wires.nets = nets ?? all([SCK, MOSI, MISO, SS], ...Object.keys(boards));
  reg.setResolver(wires);
  for (const [id, b] of Object.entries(boards)) reg.bindEngine(id, b.binding);
  return { reg, wires };
}

describe('a board as the SPI slave of another', () => {
  it.each([
    ['msb', 'msb'],
    ['msb', 'lsb'],
    ['lsb', 'msb'],
    ['lsb', 'lsb'],
  ] as const)(
    'has the bits as they go on the wire: master %s first, slave %s first',
    (mine, its) => {
      const m = master({ enabled: true, mode: 0, bitOrder: mine, bits: 8, hz: 2_000_000 });
      const s = slave(its);
      bus({ m, a: s });
      const order = (v: number) => (mine === 'lsb' ? reverseBits(v, 8) : v);
      expect(m.frame(order(0x07))).toBe(order(0x13));
      expect(s.seen).toEqual(['7/8 in 4us']);
    },
  );

  it('is on the bus while its program has it as a slave, and is told so once', () => {
    const m = master({ enabled: true, mode: 0, bits: 8 });
    const s = slave();
    const { reg } = bus({ m, a: s });
    expect(s.linked).toHaveBeenCalledTimes(1);
    reg.netlistChanged(); // a wire somewhere else
    expect(s.linked).toHaveBeenCalledTimes(1);
    s.set({ enabled: false });
    expect(m.frame(1)).toBe(0xff);
    expect(s.seen).toEqual([]);
    s.set({ enabled: true, mode: 3 });
    expect(m.frame(1)).toBe(0x13);
    expect(s.linked).toHaveBeenCalledTimes(2);
  });

  it('has its SS from the bus, and from nothing else while it is there', () => {
    const m = master({ enabled: true, mode: 0, bits: 8 });
    m.pads.drive(SS, true);
    const s = slave();
    const { reg } = bus({ m, a: s });
    expect(reg.padDriver('a', SS)).toBe('m');
    expect([reg.padDriver('a', SCK), reg.padDriver('m', SS)]).toEqual([null, null]);
    m.frame(1);
    expect(s.pads.inputs).toEqual([
      [SS, true], // it was high before there was a slave
      [SS, false],
      [SS, true],
    ]);
    s.set({ enabled: false });
    expect(reg.padDriver('a', SS)).toBeNull();
  });

  it('leaves SS as its master holds it when it goes off the bus in a transaction', () => {
    const m = master({ enabled: true, mode: 0, bits: 8 });
    const s = slave();
    const { reg, wires } = bus({ m, a: s });
    m.pads.drive(SS, false);
    s.pads.inputs.length = 0;
    s.set({ enabled: false });
    s.set({ enabled: true, mode: 0 });
    expect(new Set(s.pads.inputs.map(([, level]) => level))).toEqual(new Set([false]));
    wires.nets = all([SCK, MOSI, MISO], 'm', 'a');
    reg.netlistChanged();
    expect(s.pads.inputs.at(-1)).toEqual([SS, true]); // no wire: nobody holds it
  });

  it('answers beside another slave, each on a select of its own', () => {
    const m = master({ enabled: true, mode: 0, bits: 8 });
    const a = slave();
    const b = slave();
    const { reg } = bus({ m, a, b }, [
      ...all([SCK, MOSI, MISO], 'm', 'a', 'b'),
      [`m:${SS}`, `a:${SS}`],
      ['m:9', `b:${SS}`],
    ]);
    m.pads.drive(9, true);
    expect(m.frame(5)).toBe(0x13);
    expect([a.seen.length, b.seen.length]).toEqual([1, 0]);
    expect([reg.padDriver('a', SS), reg.padDriver('b', SS)]).toEqual(['m', 'm']);
    expect([reg.aheadOf('m', 'b'), reg.aheadOf('a', 'b')]).toEqual([0, null]);
  });
});

/** A board that is a master on the I2C bus, and a slave with an address when it has one. */
function i2cBoard(address?: number) {
  const heard: string[] = [];
  let bus: I2cTransactionHandler | null = null;
  let slice: (() => void) | null = null;
  const time = { cycle: 0, ran: 0, held: false };
  let left: (() => number | null) | null = null;
  const says = (what: string) => {
    heard.push(what);
    return true;
  };
  const binding: EngineBinding = {
    pins: new Pads(),
    spi: [],
    i2c: [
      {
        bus: 'i2c',
        unit: 0,
        name: 'TWI',
        setTransactionHandler: (h) => void (bus = h),
        routing: () => ({ sda: SDA, scl: SCL }),
      },
    ],
    i2cPeripheral: [
      {
        pins: { sda: SDA, scl: SCL },
        guest: {
          seconds: () => time.ran,
          run: (seconds) => {
            time.ran += seconds;
            time.cycle += seconds * 1e6;
            slice?.();
          },
          keepTo: (cb) => void (left = cb),
        },
        addresses: () => (address === undefined ? [] : [address]),
        onChange: () => {},
        target: {
          busy: () => void says('busy'),
          holds: () => time.held,
          start: (a, read) => says(`${read ? 'read' : 'write'} ${a}`),
          write: (byte) => says(`${byte}`),
          read: () => 0x5a,
          stop: () => void says('stop'),
          boardReset: () => void says('reset'),
        },
      },
    ],
    clock: {
      now: () => time.cycle,
      clockHz: () => 1_000_000,
      scheduleEdge: () => {},
      at: () => () => {},
      onSlice: (cb) => void (slice = cb),
    },
  };
  return {
    binding,
    heard,
    time,
    get bus() {
      return bus!;
    },
    /** The board goes on by itself for 20 us. */
    goOn() {
      time.cycle += 20;
      time.ran += 20e-6;
      slice?.();
    },
    led: () => slice !== null,
    /** How long its next frame may be, in us; null: by the wall clock. */
    frame: () => {
      const seconds = left?.() ?? null;
      return seconds === null ? null : Math.round(seconds * 1e6);
    },
  };
}

describe('boards on one I2C bus', () => {
  const three = () => {
    const boards = { m: i2cBoard(), a: i2cBoard(8), b: i2cBoard(9) };
    const { reg, wires } = bus(boards, all([SDA, SCL], 'm', 'a', 'b'));
    return { ...boards, reg, wires };
  };

  it('hear each byte once, however many there are', () => {
    const { m, a, b, reg } = three();
    const notes: string[] = [];
    reg.onDiagnostic((d) => notes.push(d.message));
    reg.netlistChanged();
    expect(m.bus.start(8, false)).toBe(true);
    m.bus.write(42);
    m.bus.stop();
    expect(a.heard).toEqual(['busy', 'write 8', '42', 'stop']);
    expect(b.heard).toEqual(['busy', 'stop']); // to keep off the bus meanwhile
    expect(notes).toEqual([]);
    // Any of them may be the master. None is its own slave.
    expect([b.bus.start(8, true), b.bus.start(9, true), a.bus.start(8, true)]).toEqual([
      true,
      false,
      false,
    ]);
  });

  it('hold SCL for the master of any of them, whoever is addressed', () => {
    const { m, b } = three();
    expect(m.bus.holds!(90e-6)).toBe(false);
    b.time.held = true;
    expect(m.bus.holds!(90e-6)).toBe(true);
  });

  it('are off a bus that is cut in a transaction, and not kept waiting for its STOP', () => {
    const { m, a, reg, wires } = three();
    m.bus.start(8, false);
    wires.nets = [];
    reg.netlistChanged();
    expect(a.heard.slice(0, 3)).toEqual(['busy', 'write 8', 'reset']);
    expect(m.led()).toBe(false);
  });

  it('go on with their master as it runs, and it knows when a level of theirs lands', () => {
    const { m, a, b, reg } = three();
    for (let i = 0; i < 4; i++) m.goOn(); // the first says where they stand
    expect([a.time.ran, b.time.ran].map((s) => Math.round(s * 1e6))).toEqual([60, 60]);
    expect(reg.aheadOf('m', 'a')).toBe(0);
    expect(reg.aheadOf('a', 'm')).toBeCloseTo(50e-6, 9);
    expect(reg.aheadOf('a', 'x')).toBeNull();
  });

  it('keep to the board that is the master of them alone, and go by the wall clock once they are off its bus', () => {
    const { m, a, b, reg, wires } = three();
    for (let i = 0; i < 2; i++) m.goOn();
    m.time.cycle += 7; // the slice that is under way
    // a and b, with an address each, may be the master of each other
    expect([m.frame(), a.frame(), b.frame()]).toEqual([null, 7, 7]);
    wires.nets = [];
    reg.netlistChanged();
    expect([a.frame(), b.frame()]).toEqual([null, null]);
  });

  it('wait for none of their masters in a ring of slaves', () => {
    const boards = { m: i2cBoard(8), a: i2cBoard(9) };
    bus(boards, all([SDA, SCL], 'm', 'a'));
    const { m, a } = boards;
    for (let i = 0; i < 3; i++) m.goOn();
    m.time.cycle += 7;
    expect([m.frame(), a.frame()]).toEqual([null, null]);
  });

  it("go on with the slaves of a slave, and a slave that is its master's master only with itself", () => {
    const boards = { m: i2cBoard(8), a: i2cBoard(9), b: i2cBoard(8) };
    bus(boards, [...all([SDA, SCL], 'm', 'a'), ['a:15', `b:${SDA}`], ['a:16', `b:${SCL}`]]);
    const { m, a, b } = boards;
    const ran = () => [m, a, b].map((x) => Math.round(x.time.ran * 1e6));
    for (let i = 0; i < 4; i++) m.goOn();
    expect(ran()).toEqual([80, 60, 60]);
    a.goOn(); // m was at 20 when a was at 0, whoever leads
    expect(ran()).toEqual([100, 80, 80]);
    a.goOn();
    expect(ran()).toEqual([120, 100, 100]);
  });
});
