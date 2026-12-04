/**
 * Two Unos wired A4-A4 (SDA) and A5-A5 (SCL): one runs Wire as master, the
 * other Wire.begin(8) as a slave with onReceive and onRequest. Both firmwares
 * are compiled sketches (fixtures/i2c_slave_*).
 *
 * avr8js models the TWI master only, so the slave's address was never ACKed:
 * endTransmission() returned 2 and requestFrom() got nothing. Now the slave is
 * a target on the master's bus at the address its sketch wrote to TWAR, and
 * every event of a transaction runs its ISR(TWI_vect), so Wire's callbacks see
 * exactly the bytes the master sent and the master reads what onRequest wrote.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import { busRegistry } from '../simulation/buses';
import type { NetResolver, PinRef, ResolvedPin } from '../simulation/buses/types';

const firmware = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}/${name}.ino.hex`, import.meta.url)), 'utf-8');

/** Board pins joined by wires: each net is a set of `board:pin`. */
class Wires implements NetResolver {
  readonly kinds = new Map<string, string>();
  nets: string[][] = [];
  private netOf(boardId: string, pin: number): string[] {
    const k = `${boardId}:${pin}`;
    return this.nets.find((n) => n.includes(k)) ?? [k];
  }
  resolve(ref: PinRef): ResolvedPin {
    if (ref.kind === 'board') return { kind: 'board', boardId: ref.boardId, pin: ref.pin };
    return { kind: 'floating' };
  }
  resolveAll(ref: PinRef): ResolvedPin[] {
    if (ref.kind !== 'board') return [];
    return this.netOf(ref.boardId, ref.pin).map((k) => {
      const [boardId, pin] = k.split(':');
      return { kind: 'board' as const, boardId, pin: Number(pin) };
    });
  }
  boardKind(boardId: string): string | undefined {
    return this.kinds.get(boardId);
  }
  boards(): string[] {
    return Array.from(this.kinds.keys());
  }
}

interface Board {
  sim: AVRSimulator;
  out: () => string;
}

function board(wires: Wires, id: string, hex: string): Board {
  const sim = new AVRSimulator(new PinManager(), 'uno');
  sim.loadHex(hex);
  let out = '';
  sim.onSerialData = (ch: string) => {
    out += ch;
  };
  wires.kinds.set(id, 'arduino-uno');
  busRegistry.setResolver(wires);
  busRegistry.bindBoard(id, sim);
  return { sim, out: () => out };
}

function run(boards: Board[], ms: number): void {
  const cycles = (b: Board) => (b.sim as unknown as { cpu: { cycles: number } }).cpu.cycles;
  const end = cycles(boards[0]) + ms * 16_000;
  while (cycles(boards[0]) < end) {
    for (const b of boards) for (let i = 0; i < 2_000; i++) b.sim.step();
  }
}

// A4 / A5 are board pins 18 / 19 on the Uno.
const I2C_WIRES = [18, 19].map((p) => [`master:${p}`, `slave:${p}`]);
const LINE = /^n=(\d+) err=(\d+) got=(\d+) a=(-?\d+) b=(-?\d+)$/;

afterEach(() => {
  busRegistry.unbindBoard('master');
  busRegistry.unbindBoard('slave');
  busRegistry.setResolver(null);
});

describe('I2C between two boards: an ATmega as the slave', () => {
  it('ACKs its address, hands onReceive the bytes and returns what onRequest wrote', () => {
    const wires = new Wires();
    wires.nets = I2C_WIRES;
    const master = board(wires, 'master', firmware('i2c_slave_master'));
    const slave = board(wires, 'slave', firmware('i2c_slave_responder'));
    busRegistry.netlistChanged();

    run([master, slave], 300);

    const lines = master.out().split(/\r?\n/).filter((l) => LINE.test(l));
    expect(lines.length).toBeGreaterThan(5);
    for (const l of lines.slice(0, 5)) {
      const [, n, err, got, a, b] = LINE.exec(l)!.map(Number);
      expect(err).toBe(0); // address and data ACKed
      expect(got).toBe(2);
      expect(a).toBe((n + n + 1 + n + 2) & 0xff); // the sum onReceive kept
      expect(b).toBe(n); // one write per loop so far
    }
    const rx = slave.out().split(/\r?\n/).filter((l) => /^rx k=3 sum=\d+$/.test(l));
    expect(rx.length).toBeGreaterThan(5);
  });

  it('stays silent with SCL unwired', () => {
    const wires = new Wires();
    wires.nets = I2C_WIRES.filter(([m]) => m !== 'master:19');
    const master = board(wires, 'master', firmware('i2c_slave_master'));
    const slave = board(wires, 'slave', firmware('i2c_slave_responder'));
    busRegistry.netlistChanged();

    run([master, slave], 60);

    expect(master.out()).toMatch(/err=2 got=0/);
    expect(slave.out()).not.toMatch(/rx k=/);
  });
});
