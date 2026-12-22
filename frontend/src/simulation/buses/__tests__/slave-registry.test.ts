/**
 * One board the SPI slave of another, as BusRegistry links them: both ends are
 * ports of no engine, which is all it knows of any.
 */
import { describe, expect, it, vi } from 'vitest';

import { BusRegistry } from '../registry';
import { reverseBits } from '../spiBus';
import type {
  BitOrder,
  BoardPins,
  EngineBinding,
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
