/**
 * I2C slave-port conformance suite: a board as the slave of a master on
 * another board. The other end of i2cPortConformance.ts.
 *
 * ONE suite that every engine with an I2cPeripheralPort must pass, run against
 * the REAL engine with the same guest: the sketch of
 * __tests__/fixtures/i2c_slave_responder built for the board. It answers at
 * address 8: onReceive() keeps the sum of the bytes and counts the writes, and
 * onRequest() writes both. The suite is the master: it calls the port as
 * BusRegistry.relinkSlaves has a master's bus call it, so a board that
 * passes answers any other board, whatever engine is under each.
 *
 * Not a *.test.ts: an engine's test file calls defineI2cPeripheralConformance()
 * with its rig factory.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineBinding, I2cPeripheralPort } from '../types';

/** What an engine test supplies. Every method drives the REAL engine. */
export interface I2cPeripheralRig {
  /** The board's binding (getBusBinding()), with the guest above loaded and not started. */
  binding(): EngineBinding;
  /** The board pins of the unit its Wire is on. */
  pins: { sda: number; scl: number };
  /** The product's Run. */
  start(): Promise<void>;
  /** Let the guest go on for about `ms` of its own time. */
  run(ms: number): Promise<void>;
  /** The product's Stop. */
  stop(): Promise<void>;
  /** Everything the guest has printed. */
  text(): string;
  /** Free the engine. */
  dispose?(): void;
}

const ADDRESS = 8;

/** The addresses of a port without the general call, which some blocks acknowledge from their reset on. */
const own = (port: I2cPeripheralPort): number[] => port.addresses().filter((a) => a !== 0);

/** A write of `bytes`, up to its STOP or the byte that was not acknowledged. */
function write({ target }: I2cPeripheralPort, bytes: number[], stop = true): boolean {
  const ack = target.start(ADDRESS, false) && bytes.every((b) => target.write(b));
  if (stop) target.stop();
  return ack;
}
/** A read of `count` bytes, or null when the address was not acknowledged. */
function read({ target }: I2cPeripheralPort, count: number): number[] | null {
  const ack = target.start(ADDRESS, true);
  const bytes = ack ? Array.from({ length: count }, () => target.read()) : null;
  target.stop();
  return bytes;
}

export function defineI2cPeripheralConformance(name: string, make: () => Promise<I2cPeripheralRig>): void {
  describe(`${name}: a board as the I2C slave of another`, () => {
    let rig: I2cPeripheralRig;
    /** The board, and the port its sketch opened. */
    async function up(): Promise<I2cPeripheralPort> {
      rig = await make();
      const ports = rig.binding().i2cPeripheral ?? [];
      const told = vi.fn();
      for (const p of ports) {
        expect(p.addresses()).toEqual([]); // no program has set one
        p.onChange(told);
      }
      await rig.start();
      await rig.run(30);
      expect(rig.text()).toMatch(/SLAVE ready/);
      expect(told).toHaveBeenCalled();
      const open = ports.filter((p) => p.addresses().length > 0);
      expect(open).toHaveLength(1);
      return open[0];
    }
    afterEach(() => rig.dispose?.());

    it('has the address its program set, on the pins of its Wire', async () => {
      const port = await up();
      expect(own(port)).toEqual([ADDRESS]);
      expect(port.pins).toEqual(rig.pins);
    });

    it('acknowledges a write, and its program has the bytes after the STOP', async () => {
      const port = await up();
      expect(write(port, [1, 2, 3])).toBe(true);
      await rig.run(10);
      expect(rig.text()).toMatch(/rx k=3 sum=6\r?\n/);
      expect(write(port, [200, 100])).toBe(true);
      await rig.run(10);
      expect(rig.text()).toMatch(/rx k=2 sum=44\r?\n/);
    });

    it('gives a read what its program writes when it is asked, and only then', async () => {
      const port = await up();
      expect(read(port, 2)).toEqual([0, 0]);
      write(port, [40]);
      write(port, [50]);
      expect(read(port, 2)).toEqual([50, 2]);
      expect(read(port, 1)).toEqual([50]);
      expect(read(port, 2)).toEqual([50, 2]);
    });

    it('takes a repeated START for the end of a write', async () => {
      const port = await up();
      expect(write(port, [7, 8], false)).toBe(true);
      expect(read(port, 2)).toEqual([15, 1]);
    });

    it('acknowledges an address with no byte after it, as a scan of the bus sends', async () => {
      const port = await up();
      expect(write(port, [])).toBe(true);
      expect(write(port, [9])).toBe(true);
      const [sum] = read(port, 2)!;
      expect(sum).toBe(9);
    });

    it('is not on the bus while it is stopped, and is the same port in the next run', async () => {
      const port = await up();
      write(port, [5]);
      await rig.stop();
      expect(port.addresses()).toEqual([]);
      expect(port.target.start(ADDRESS, false)).toBe(false);
      const told = vi.fn();
      port.onChange(told);
      await rig.start();
      await rig.run(30);
      expect(told).toHaveBeenCalled();
      expect(own(port)).toEqual([ADDRESS]);
      expect(read(port, 2)).toEqual([0, 0]); // the program began again
    });
  });
}
