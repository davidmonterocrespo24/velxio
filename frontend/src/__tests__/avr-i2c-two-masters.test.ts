/**
 * The ATmega's TWI on a bus with another master (ATmega328P datasheet 22.8 and
 * 22.9): its START waits for the other's STOP, a TWCR written without TWSTA
 * meanwhile takes it back, a slave that holds SCL low has the step wait, and in
 * a transaction of its own it is nobody's slave.
 *
 * The registers are written by hand, in place of a program: the one that runs
 * (fixtures/i2c_slave_responder) has the unit on, as a slave at address 8, and
 * leaves it alone from there.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import type { I2cTarget } from '../simulation/buses/types';

const hex = readFileSync(
  fileURLToPath(
    new URL('./fixtures/i2c_slave_responder/i2c_slave_responder.ino.hex', import.meta.url),
  ),
  'utf-8',
);

const TWSR = 0xb9;
const TWDR = 0xbb;
const TWCR = 0xbc;
const TWINT = 0x80;
const TWSTA = 0x20;
const TWSTO = 0x10;
const TWEN = 0x04;

const START = 0x08;
const SLAW_ACK = 0x18;
const IDLE = 0xf8;

describe('the TWI on a bus with another master', () => {
  let sim: AVRSimulator;
  /** The unit as the other master has it. */
  let slave: I2cTarget;
  /** What the unit's own transactions meet. */
  const bus = {
    busy: vi.fn(),
    holds: vi.fn(() => false),
    start: vi.fn(() => true),
    write: vi.fn(() => true),
    read: vi.fn(() => 0),
    stop: vi.fn(),
  };

  const cpu = () =>
    (
      sim as unknown as {
        cpu: { cycles: number; data: Uint8Array; writeData(a: number, v: number): void };
      }
    ).cpu;
  const set = (register: number, value: number) => cpu().writeData(register, value);
  const status = () => cpu().data[TWSR] & 0xf8;
  function run(us: number): void {
    const end = cpu().cycles + us * 16;
    while (cpu().cycles < end) sim.step();
  }

  beforeEach(() => {
    vi.clearAllMocks();
    sim = new AVRSimulator(new PinManager(), 'uno');
    sim.loadHex(hex);
    const binding = sim.getBusBinding();
    binding.i2c![0].setTransactionHandler(bus);
    slave = binding.i2cPeripheral![0].target;
    run(20_000);
  });

  it('waits for the STOP, and says START then', () => {
    slave.busy!();
    set(TWCR, TWINT | TWSTA | TWEN);
    run(1000);
    expect([status(), bus.busy.mock.calls.length]).toEqual([IDLE, 0]);
    slave.stop();
    run(30);
    expect([status(), bus.busy.mock.calls.length]).toEqual([START, 1]);
  });

  it('has no START left when its program wrote TWCR without TWSTA meanwhile, and can ask again', () => {
    slave.busy!();
    set(TWCR, TWINT | TWSTA | TWEN);
    run(100);
    set(TWCR, TWINT | TWEN);
    run(100);
    slave.stop();
    run(100);
    expect([status(), bus.busy.mock.calls.length]).toEqual([IDLE, 0]);
    set(TWCR, TWINT | TWSTA | TWEN);
    run(30);
    expect(status()).toBe(START);
  });

  it("is nobody's slave in a transaction of its own, up to the STOP or until it is switched off", () => {
    set(TWCR, TWINT | TWSTA | TWEN);
    run(30);
    expect(slave.holds!(90e-6)).toBe(true);
    expect(slave.start(8, false)).toBe(false); // from a master that does not wait
    expect(status()).toBe(START);
    set(TWCR, TWINT | TWSTO | TWEN);
    run(30);
    expect([slave.holds!(90e-6), bus.stop.mock.calls.length]).toEqual([false, 1]);

    set(TWCR, TWINT | TWSTA | TWEN);
    run(30);
    expect(slave.holds!(90e-6)).toBe(true);
    set(TWCR, 0);
    expect([slave.holds!(90e-6), bus.stop.mock.calls.length]).toEqual([false, 2]);
  });

  it('waits for a slave that holds SCL low, and clocks the byte once', () => {
    set(TWCR, TWINT | TWSTA | TWEN);
    run(30);
    bus.holds.mockReturnValue(true);
    set(TWDR, 0x50 << 1);
    set(TWCR, TWINT | TWEN);
    run(1000);
    expect([status(), bus.start.mock.calls.length]).toEqual([START, 0]);
    expect(bus.holds).toHaveBeenLastCalledWith(90e-6); // 9 bits at Wire's 100 kHz
    bus.holds.mockReturnValue(false);
    run(120);
    expect(status()).toBe(SLAW_ACK);
    expect(bus.start.mock.calls).toEqual([[0x50, false]]);
  });
});
