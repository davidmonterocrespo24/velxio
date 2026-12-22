/**
 * The ATmega's SPI unit as a slave against the shared slave-port suite: avr8js
 * behind AVRSimulator, with the Uno build of fixtures/spi_slave_responder, and
 * what the datasheet adds (ATmega328P, 19.3 to 19.5).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { AVRSimulator } from '../../simulation/AVRSimulator';
import { defineSpiPeripheralConformance } from '../../simulation/buses/conformance/spiPeripheralConformance';
import type { SpiPeripheralPort } from '../../simulation/buses/types';
import { PinManager } from '../../simulation/PinManager';

const firmware = (name: string): string =>
  readFileSync(
    fileURLToPath(new URL(`../fixtures/${name}/${name}.ino.hex`, import.meta.url)),
    'utf-8',
  );

/** One instruction, `rjmp .-2`: a program that stands still. */
const STANDS_STILL = ':02000000FFCF30\n:00000001FF\n';

interface Uno {
  sim: AVRSimulator;
  port: SpiPeripheralPort;
  text: () => string;
  run: (ms: number) => void;
}

function uno(hex: string): Uno {
  const sim = new AVRSimulator(new PinManager(), 'uno');
  sim.loadHex(hex);
  let text = '';
  sim.onSerialData = (ch: string) => {
    text += ch;
  };
  return {
    sim,
    port: sim.getBusBinding().spiPeripheral![0],
    text: () => text,
    run: (ms) => {
      const end = sim.getCurrentCycles() + ms * 16_000;
      while (sim.getCurrentCycles() < end) sim.step();
    },
  };
}

defineSpiPeripheralConformance('ATmega328P', async () => {
  const board = uno(firmware('spi_slave_responder'));
  return {
    binding: () => board.sim.getBusBinding(),
    pins: { sck: 13, mosi: 11, miso: 12, ss: 10 },
    // The store's Run starts the frame loop, which run() stands in for, and
    // its Stop is a reset: the next Run boots from setup().
    start: async () => {},
    run: async (ms) => board.run(ms),
    stop: async () => board.sim.reset(),
    drive: (pin, level) => board.sim.setPinState(pin, level),
    text: board.text,
  };
});

describe('ATmega328P as an SPI slave: its registers', () => {
  const DDRB = 0x24;
  const SPCR = 0x4c;
  const SPSR = 0x4d;
  const SPDR = 0x4e;
  const SPIF = 0x80;
  const WCOL = 0x40;
  /** The CPU's data space, as the program reads and writes it. */
  const space = (sim: AVRSimulator) =>
    (
      sim as unknown as {
        cpu: { readData(a: number): number; writeData(a: number, v: number): void };
      }
    ).cpu;
  const FRAME = 8e-6;

  /** An Uno whose registers are the test's: its program stands still, and no interrupt takes SPIF away. */
  function polling(): Uno & { cpu: ReturnType<typeof space> } {
    const board = uno(STANDS_STILL);
    const cpu = space(board.sim);
    cpu.writeData(DDRB, 1 << 4); // MISO
    cpu.writeData(SPCR, 0x40); // SPE
    return { ...board, cpu };
  }

  it('leaves MISO alone until its program makes it an output (table 19-1)', () => {
    const { port, cpu } = polling();
    cpu.writeData(SPDR, 0x5a);
    cpu.writeData(DDRB, 0);
    expect(port.peek()).toBeNull();
    expect(port.exchange(1, 8, 0)).toBeNull();
    cpu.writeData(DDRB, 1 << 4);
    expect(port.exchange(2, 8, 0)).toBe(1);
  });

  it('sends the byte it got when nothing was written since: there is one shift register', () => {
    const { port, cpu } = polling();
    cpu.writeData(SPDR, 0x5a);
    expect([0x11, 0x22, 0x33].map((b) => port.exchange(b, 8, 0))).toEqual([0x5a, 0x11, 0x22]);
  });

  it('clears SPIF by a read of SPSR and then of SPDR, and by neither alone', () => {
    const { port, cpu } = polling();
    port.exchange(0x42, 8, 0);
    expect(cpu.readData(SPDR)).toBe(0x42);
    expect(cpu.readData(SPSR) & SPIF).toBe(SPIF);
    expect(cpu.readData(SPSR) & SPIF).toBe(SPIF);
    expect(cpu.readData(SPDR)).toBe(0x42);
    expect(cpu.readData(SPSR) & SPIF).toBe(0);
    expect(cpu.readData(SPDR)).toBe(0x42);
  });

  it('loses a write of SPDR while a frame goes by, and says so in WCOL (19.3.1)', () => {
    const { port, cpu } = polling();
    cpu.writeData(SPDR, 0x5a);
    port.exchange(0b1010, 4, 0);
    cpu.writeData(SPDR, 0x77);
    expect(cpu.readData(SPSR) & WCOL).toBe(WCOL);
    expect(port.exchange(0b0101, 4, 0)).toBe(0xa); // the rest of 0x5a
    expect(cpu.readData(SPSR)).toBe(SPIF | WCOL);
    expect(cpu.readData(SPDR)).toBe(0b10100101);
    expect(cpu.readData(SPSR)).toBe(0);
    cpu.writeData(SPDR, 0x77);
    expect(port.exchange(0, 8, 0)).toBe(0x77);
  });

  it('clocks frames of its own as soon as it is a master, also in the middle of one of the other board', () => {
    const { port, cpu } = polling();
    port.exchange(0b1010, 4, 0);
    cpu.writeData(SPCR, 0x50); // SPE, MSTR
    expect(port.config().enabled).toBe(false);
    expect(port.exchange(1, 8, 0)).toBeNull();
    cpu.writeData(SPDR, 0x77);
    expect(cpu.readData(SPSR) & WCOL).toBe(0);
  });

  it('gives and takes the lowest bit first with DORD, in the mode of CPOL and CPHA', () => {
    const { port, cpu } = polling();
    cpu.writeData(SPCR, 0x40 | 0x20 | 0x08);
    expect(port.config()).toEqual({ enabled: true, mode: 2, bitOrder: 'lsb' });
    cpu.writeData(SPDR, 0x01);
    expect(port.exchange(0x80, 8, FRAME)).toBe(0x80); // the wire has the first bit on top
    expect(cpu.readData(SPDR)).toBe(0x01);
  });
});
