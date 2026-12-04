/**
 * Two Unos wired SPI header to SPI header (13-13, 11-11, 12-12, 10-10), the
 * classic master/slave lab: one runs SPI.begin() as master, the other sets
 * SPE without MSTR and answers from ISR(SPI_STC_vect). Both firmwares are
 * compiled sketches (fixtures/spi_slave_*), not imitations.
 *
 * avr8js models the SPI master only, so before BusRegistry.relinkSpiSlaves the
 * slave never heard a byte and the master read the idle line (0xFF). Now the
 * slave is a device on the master's bus: every frame lands in its SPDR with
 * SPIF set, and the byte its ISR loaded goes back on MISO in the next frame.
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

/** Step both boards in small slices, so neither runs ahead by more than a slice. */
function run(boards: Board[], ms: number): void {
  const cycles = (b: Board) => (b.sim as unknown as { cpu: { cycles: number } }).cpu.cycles;
  const end = cycles(boards[0]) + ms * 16_000;
  while (cycles(boards[0]) < end) {
    for (const b of boards) for (let i = 0; i < 2_000; i++) b.sim.step();
  }
}

const SPI_WIRES = [13, 11, 12, 10].map((p) => [`master:${p}`, `slave:${p}`]);

afterEach(() => {
  busRegistry.unbindBoard?.('master');
  busRegistry.unbindBoard?.('slave');
  busRegistry.setResolver(null);
});

describe('SPI between two boards: an ATmega as the slave', () => {
  it('delivers every byte to the slave and brings its ISR reply back to the master', () => {
    const wires = new Wires();
    wires.nets = SPI_WIRES;
    const master = board(wires, 'master', firmware('spi_slave_master'));
    const slave = board(wires, 'slave', firmware('spi_slave_responder'));
    busRegistry.netlistChanged();

    run([master, slave], 400);

    const sent = master.out().split(/\r?\n/).filter((l) => /^sent=\d+ back=\d+$/.test(l));
    const got = slave.out().split(/\r?\n/).filter((l) => /^got=\d+ n=\d+$/.test(l));
    expect(sent.length).toBeGreaterThan(10);
    expect(got.length).toBeGreaterThan(10);

    // The slave received 1, 2, 3, ... in order.
    got.slice(0, 10).forEach((l, i) => expect(l).toBe(`got=${i + 1} n=${i + 1}`));

    // From the second frame on, MISO carries the previous byte + 100.
    for (const l of sent.slice(1, 10)) {
      const [, s, b] = /^sent=(\d+) back=(\d+)$/.exec(l)!.map(Number);
      expect(b).toBe((s - 1 + 100) & 0xff);
    }
  });

  it('leaves the slave deaf while its SS line is not wired', () => {
    const wires = new Wires();
    wires.nets = SPI_WIRES.filter(([m]) => m !== 'master:10');
    const master = board(wires, 'master', firmware('spi_slave_master'));
    const slave = board(wires, 'slave', firmware('spi_slave_responder'));
    busRegistry.netlistChanged();

    run([master, slave], 100);

    expect(slave.out()).not.toMatch(/got=/);
    expect(master.out()).toMatch(/back=255/);
  });
});
