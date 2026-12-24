/**
 * The pads of a Pico as a reset leaves them (velxio/velxio-prod#371): with the
 * input buffer on, so a program that never writes PADS_BANK0 reads its pins,
 * and with a pull (RP2040 datasheet 2.19.6.3 and 2.19.6.4).
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PinManager } from '../simulation/PinManager';
import { RP2040Simulator } from '../simulation/RP2040Simulator';

const PADS_BANK0 = 0x4001c000;
const PADS_QSPI = 0x40020000;
const GPIO_IN = 0xd0000004;
const GPIO_HI_IN = 0xd0000008;
const IO_BANK0_INTR0 = 0x400140f0;

/** A Pico that waits: nop, b .-2. */
function pico() {
  const sim = new RP2040Simulator(new PinManager());
  sim.loadBinary(btoa('\x00\xbf\xfd\xe7'));
  const read = (address: number) => sim.getMCU()!.readUint32(address);
  const pads = (base: number, n: number) =>
    Array.from({ length: n }, (_, i) => read(base + 4 + 4 * i));
  return { sim, read, pads };
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

it('the registers have the values of the datasheet, after a reset too', () => {
  const { sim, pads } = pico();
  const bank0 = Array<number>(30).fill(0x56);
  const qspi = [0x56, 0x52, 0x52, 0x52, 0x52, 0x5a];
  expect([pads(PADS_BANK0, 30), pads(PADS_QSPI, 6)]).toEqual([bank0, qspi]);
  sim.getMCU()!.writeUint32(PADS_BANK0 + 4, 0);
  sim.reset();
  expect([pads(PADS_BANK0, 30), pads(PADS_QSPI, 6)]).toEqual([bank0, qspi]);
});

it('a program reads its pins without writing a pad register', () => {
  const { sim, read } = pico();
  expect(read(GPIO_IN)).toBe(0);
  for (let pin = 0; pin < 30; pin++) sim.setPinState(pin, true);
  expect(read(GPIO_IN)).toBe(0x3fffffff);
});

it('the inputs come on without an edge', () => {
  // LEVEL_LOW of eight pads and nothing else.
  expect(pico().read(IO_BANK0_INTR0)).toBe(0x11111111);
});

it('nobody holds the BOOTSEL button, which is on the chip select of the flash', () => {
  expect(pico().read(GPIO_HI_IN) & 0b10).toBe(0b10);
});
