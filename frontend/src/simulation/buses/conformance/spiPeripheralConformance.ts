/**
 * SPI slave-port conformance suite: a board as the slave of a master on
 * another board. The other end of spiPortConformance.ts.
 *
 * ONE suite that every engine with an SpiPeripheralPort must pass, run against
 * the REAL engine with the same guest: the sketch of
 * __tests__/fixtures/spi_slave_responder built for the board. Its interrupt
 * takes each byte and loads that byte + 100, which the next frame brings back,
 * and loop() prints the last one and how many there have been. The suite is
 * the master: it calls the port as slaveLink.ts does for a master's bus, so a
 * board that passes is a slave to any other board, whatever engine is under
 * each.
 *
 * Not a *.test.ts: an engine's test file calls defineSpiPeripheralConformance()
 * with its rig factory.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineBinding, SpiMode, SpiPeripheralPort } from '../types';

/** What an engine test supplies. Every method drives the REAL engine. */
export interface SpiPeripheralRig {
  /** The board's binding (getBusBinding()), with the guest above loaded and not started. */
  binding(): EngineBinding;
  /** The board pins of the unit its SPI is on, and of the SS its program chose. */
  pins: SpiPeripheralPort['pins'];
  /** The mode its program set it up in, unless that is 0. */
  mode?: SpiMode;
  /** The unit takes one frame each time it is selected, and no more (a PL022 with CPHA = 0). */
  oneFramePerSelect?: boolean;
  /** The product's Run. */
  start(): Promise<void>;
  /** Let the guest go on for about `ms` of its own time. */
  run(ms: number): Promise<void>;
  /** The product's Stop. */
  stop(): Promise<void>;
  /** A level on a pad from outside, as a wire brings it. */
  drive(pin: number, level: boolean): void;
  /** Everything the guest has printed. */
  text(): string;
  /** Free the engine. */
  dispose?(): void;
}

const US = 1e-6;

export function defineSpiPeripheralConformance(
  name: string,
  make: () => Promise<SpiPeripheralRig>,
): void {
  describe(`${name}: a board as the SPI slave of another`, () => {
    let rig: SpiPeripheralRig;
    /** The board, and the port its sketch opened as a slave, selected. */
    async function up(): Promise<SpiPeripheralPort> {
      rig = await make();
      const ports = rig.binding().spiPeripheral ?? [];
      const told = vi.fn();
      for (const p of ports) {
        expect(p.config().enabled).toBe(false); // no program has set one up
        p.onChange(told);
      }
      await rig.start();
      await rig.run(30);
      expect(rig.text()).toMatch(/SLAVE ready/);
      expect(told).toHaveBeenCalled();
      const open = ports.filter((p) => p.config().enabled);
      expect(open).toHaveLength(1);
      rig.drive(rig.pins.ss, false);
      return open[0];
    }
    /** SS goes high and low again, for a unit that needs it before its next frame. */
    const reselect = (port: SpiPeripheralPort): void => {
      if (!rig.oneFramePerSelect) return;
      rig.drive(rig.pins.ss, true);
      port.deselect();
      rig.drive(rig.pins.ss, false);
    };
    /** A byte of the master's at 1 MHz, and the pause it leaves the slave to take it. */
    const send = (port: SpiPeripheralPort, byte: number): number | null => {
      reselect(port);
      const miso = port.exchange(byte, 8, 8 * US);
      port.guest.run(50 * US);
      return miso;
    };
    const lastPrinted = async (): Promise<string | undefined> => {
      await rig.run(10);
      return rig
        .text()
        .match(/got=\d+ n=\d+/g)
        ?.at(-1);
    };
    afterEach(() => rig.dispose?.());

    it('is a slave as its program set it up, on the pins of its SPI', async () => {
      const port = await up();
      expect(port.config()).toMatchObject({ enabled: true, mode: rig.mode ?? 0, bitOrder: 'msb' });
      expect(port.pins).toEqual(rig.pins);
    });

    it('has every byte of the master, and gives back what its program loaded for it', async () => {
      const port = await up();
      send(port, 1);
      expect([2, 3, 40, 200].map((b) => send(port, b))).toEqual([101, 102, 103, 140]);
      expect(await lastPrinted()).toBe('got=200 n=5');
    });

    it('goes on for as long as the frame takes, and has the bits at its end', async () => {
      const port = await up();
      const at = port.guest.seconds();
      port.exchange(9, 8, 400 * US);
      const took = port.guest.seconds() - at;
      expect(took).toBeGreaterThan(395 * US);
      expect(took).toBeLessThan(410 * US);
      expect(rig.text()).not.toMatch(/got=/);
      expect(await lastPrinted()).toBe('got=9 n=1');
    });

    it('shows a master that clocks bit by bit the byte to come, and keeps it', async () => {
      const port = await up();
      send(port, 5);
      reselect(port);
      expect([port.peek(), port.peek()]).toEqual([105, 105]);
      expect(port.exchange(6, 8, 0)).toBe(105);
      port.guest.run(50 * US);
      reselect(port);
      expect(port.peek()).toBe(106);
    });

    it('drops a frame that the select cuts short', async () => {
      const port = await up();
      send(port, 1);
      port.exchange(0b101, 3, 3 * US);
      rig.drive(rig.pins.ss, true);
      port.deselect();
      port.guest.run(20 * US);
      rig.drive(rig.pins.ss, false);
      send(port, 77);
      expect(await lastPrinted()).toBe('got=77 n=2');
    });

    it('takes a longer frame of the master as so many of its own', async () => {
      const port = await up();
      port.exchange(0x1122, 16, 800 * US);
      port.guest.run(50 * US);
      const [got, n] = rig.oneFramePerSelect ? [0x11, 1] : [0x22, 2];
      expect(await lastPrinted()).toBe(`got=${got} n=${n}`);
      expect(send(port, 0)).toBe(got + 100);
    });

    it('is on no bus while it is stopped, and is the same port in the next run', async () => {
      const port = await up();
      send(port, 1);
      const told = vi.fn();
      port.onChange(told);
      await rig.stop();
      expect(told).toHaveBeenCalled();
      expect(port.config().enabled).toBe(false);
      expect(port.exchange(1, 8, 8 * US)).toBeNull();
      expect(port.peek()).toBeNull();
      told.mockClear();
      await rig.start();
      await rig.run(30);
      expect(told).toHaveBeenCalled();
      expect(port.config().enabled).toBe(true);
      rig.drive(rig.pins.ss, false);
      send(port, 8);
      expect(send(port, 9)).toBe(108);
      expect(await lastPrinted()).toBe('got=9 n=2'); // the program began again
    });
  });
}
