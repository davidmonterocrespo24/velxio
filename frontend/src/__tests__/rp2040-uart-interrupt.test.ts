/**
 * The transmit interrupt of a Pico's UARTs (velxio/velxio-prod#586).
 *
 * It comes when a byte leaves the transmit FIFO, and once the program has
 * cleared it, it stays away until the next one does (RP2040 datasheet
 * 4.2.6.3). The receive interrupt is there while a byte is.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PinManager } from '../simulation/PinManager';
import { RP2040Simulator } from '../simulation/RP2040Simulator';

const TXINTR = 1 << 5;
const RXINTR = 1 << 4;

/** UART `unit` of a Pico after a reset, switched on, with its divisors at 115200 baud. */
function uart(unit: 0 | 1) {
  const sim = new RP2040Simulator(new PinManager());
  sim.loadBinary(btoa('\x00\xbf\xfd\xe7')); // nop; b .-2
  const mcu = sim.getMCU()!;
  const base = 0x40034000 + 0x4000 * unit;
  const register = (offset: number) => ({
    read: () => mcu.readUint32(base + offset),
    write: (value: number) => mcu.writeUint32(base + offset, value),
  });
  register(0x24).write(67);
  register(0x28).write(52);
  register(0x2c).write(0x70);
  register(0x30).write(0x301);
  return {
    sim,
    DR: register(0),
    IMSC: register(0x38),
    RIS: register(0x3c),
    MIS: register(0x40),
    ICR: register(0x44),
    pending: () => ((mcu.core.pendingInterrupts >>> (20 + unit)) & 1) === 1,
  };
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe.each([0, 1] as const)('UART%i of the Pico', (unit) => {
  it('has no transmit interrupt before a byte has left', () => {
    const { IMSC, RIS, MIS, pending } = uart(unit);
    IMSC.write(TXINTR | RXINTR);
    expect([RIS.read(), MIS.read(), pending()]).toEqual([0, 0, false]);
  });

  it('has one for each byte that leaves, until the program clears it', () => {
    const { DR, IMSC, RIS, MIS, ICR, pending } = uart(unit);
    DR.write(65);
    expect([RIS.read(), MIS.read(), pending()]).toEqual([TXINTR, 0, false]);
    IMSC.write(TXINTR);
    expect([MIS.read(), pending()]).toEqual([TXINTR, true]);
    ICR.write(TXINTR);
    expect([RIS.read(), MIS.read(), pending()]).toEqual([0, 0, false]);
    IMSC.write(TXINTR | RXINTR);
    expect([RIS.read(), pending()]).toEqual([0, false]);
    DR.write(66);
    expect([RIS.read(), pending()]).toEqual([TXINTR, true]);
  });

  it('has the receive interrupt while a byte waits, and with it no other', () => {
    const { sim, DR, IMSC, RIS, pending } = uart(unit);
    IMSC.write(TXINTR | RXINTR);
    sim.getBusBinding().uart![unit].receive(67);
    sim.getBusBinding().uart![unit].receive(68);
    expect(RIS.read()).toBe(0);
    sim.runFrameForTime(1);
    expect([RIS.read(), pending()]).toEqual([RXINTR, true]);
    expect([DR.read(), RIS.read(), pending()]).toEqual([67, RXINTR, true]);
    expect([DR.read(), RIS.read(), pending()]).toEqual([68, 0, false]);
  });
});
