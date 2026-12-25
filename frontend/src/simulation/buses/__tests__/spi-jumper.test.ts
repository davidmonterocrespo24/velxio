/**
 * A wire from MOSI to MISO on the canvas is the loopback test of the bench: the
 * board reads back what it sends (2026-12-22). The gallery's loopback examples
 * read the idle 0xFF for every byte, jumper or not.
 */
import { describe, it, expect } from 'vitest';
import { BusRegistry } from '../registry';
import { createStoreNetResolver } from '../storeResolver';
import type { TraceState } from '../../PinTrace';
import type { SpiControllerPort } from '../types';

type End = [componentId: string, pinName: string];

/** A Pico whose SPI0 is on its default pads (MISO GP16, SCK GP18, MOSI GP19). */
function rig(wires: Array<[End, End]>, components: Array<{ id: string; metadataId: string }> = []) {
  const wireOf = ([a, b]: [End, End], i: number) => ({
    id: `w${i}`,
    start: { componentId: a[0], pinName: a[1] },
    end: { componentId: b[0], pinName: b[1] },
  });
  const state = {
    boards: [{ id: 'pico', boardKind: 'raspberry-pi-pico' }],
    components: components.map((c) => ({ ...c, x: 0, y: 0, properties: {} })),
    wires: wires.map(wireOf),
  } as unknown as TraceState;
  let frame: ((mosi: number, bits: number) => number) | null = null;
  let block: ((mosi: Uint8Array, miso: Uint8Array | null) => void) | null = null;
  let idle: (() => boolean | null | undefined) | null = null;
  const levels = new Map<number, boolean>();
  const listeners = new Map<number, Set<(pin: number, level: boolean) => void>>();
  const port: SpiControllerPort = {
    bus: 'spi',
    unit: 0,
    name: 'SPI0',
    setFrameHandler: (h) => void (frame = h),
    setBlockHandler: (h) => void (block = h),
    setIdleMisoQuery: (q) => void (idle = q),
    config: () => ({ enabled: true, mode: 0, bits: 8 }),
    routing: () => ({ miso: 16, sck: 18, mosi: 19 }),
  };
  const registry = new BusRegistry();
  registry.setResolver(createStoreNetResolver(() => state));
  registry.bindEngine('pico', {
    pins: {
      onPinChange(pin, cb) {
        if (!listeners.has(pin)) listeners.set(pin, new Set());
        listeners.get(pin)!.add(cb);
        return () => listeners.get(pin)?.delete(cb);
      },
      peekPinState: (pin) => levels.get(pin),
    },
    spi: [port],
  });
  return {
    registry,
    send: (...bytes: number[]) => bytes.map((b) => frame!(b, 8)),
    sendBlock(...bytes: number[]) {
      const miso = new Uint8Array(bytes.length);
      block!(Uint8Array.from(bytes), miso);
      return Array.from(miso);
    },
    idle: () => idle!(),
    write(pin: number, level: boolean) {
      levels.set(pin, level);
      for (const cb of listeners.get(pin) ?? []) cb(pin, level);
    },
    rewire(next: Array<[End, End]>) {
      (state as { wires: unknown }).wires = next.map(wireOf);
      registry.netlistChanged();
    },
  };
}

const JUMPER: [End, End] = [
  ['pico', 'GP19'],
  ['pico', 'GP16'],
];

describe('a jumper from MOSI to MISO', () => {
  it('gives the board back what it sends, byte by byte and in a block', () => {
    const r = rig([JUMPER]);
    expect(r.send(0x55, 0xaa, 0x00)).toEqual([0x55, 0xaa, 0x00]);
    expect(r.sendBlock(1, 2, 3)).toEqual([1, 2, 3]);
    // An engine on another thread must not answer the idle level by itself.
    expect(r.idle()).toBeNull();
  });

  it('without it the line stays idle, and so it does with a wire on another pin', () => {
    for (const wires of [[], [[['pico', 'GP19'], ['pico', 'GP17']] as [End, End]]]) {
      const r = rig(wires);
      expect(r.send(0x55, 0x00)).toEqual([0xff, 0xff]);
      expect(r.sendBlock(1, 2)).toEqual([0xff, 0xff]);
      expect(r.idle()).toBeUndefined();
    }
  });

  it('may go through a breadboard', () => {
    const board = [{ id: 'bb', metadataId: 'breadboard' }];
    const over = (row: string): Array<[End, End]> => [
      [['pico', 'GP19'], ['bb', '10t.a']],
      [['bb', row], ['pico', 'GP16']],
    ];
    expect(rig(over('10t.c'), board).send(0x42)).toEqual([0x42]);
    expect(rig(over('11t.c'), board).send(0x42)).toEqual([0xff]);
  });

  it('is there from the moment it is wired, and gone when it is taken out', () => {
    const r = rig([]);
    expect(r.send(0x42)).toEqual([0xff]);
    r.rewire([JUMPER]);
    expect(r.send(0x42)).toEqual([0x42]);
    r.rewire([]);
    expect(r.send(0x42)).toEqual([0xff]);
  });

  it('a chip that is selected answers for itself', () => {
    const r = rig([JUMPER]);
    const pad = (pin: number) => ({ kind: 'board' as const, boardId: 'pico', pin });
    r.registry.attachSpi(
      { owner: 'flash', pins: { sck: pad(18), mosi: pad(19), miso: pad(16), cs: pad(17) } },
      { transfer: () => 0x9f },
    );
    r.write(17, false);
    expect(r.send(0x01)).toEqual([0x9f]);
    r.write(17, true);
    expect(r.send(0x01)).toEqual([0x01]);
  });
});
