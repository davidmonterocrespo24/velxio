/**
 * The clocks an RP2040 guest programs, and what they do NOT change.
 *
 * rp2040js 1.4 derives clk_sys from PLL_SYS and the CLOCKS block and clk_peri
 * from CLK_PERI_CTRL. RP2040Simulator used to follow both by hand (a clk_sys
 * tracker for the I2C scope, a clk_peri watcher for the UART rate) on top of
 * an engine fixed at 125 MHz. There is one source now, `RP2040.clkSys` and
 * `RP2040.clkPeri`, and this file holds the wrapper to it:
 *
 *   - the registers pico-sdk writes in clocks_init / set_sys_clock_khz move
 *     the engine's clocks, with nothing layered over them;
 *   - the monitor's line is the rate the guest programmed for its clk_peri,
 *     and it is republished when clk_peri moves under a programmed divisor;
 *   - the count that parts, buses and other boards read goes on at 125 MHz,
 *     8 ns each, at any clk_sys (what the core and the PIO do with theirs is
 *     in rp2040-pio-clock.test.ts).
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { RP2040Simulator } from '../simulation/RP2040Simulator';
import { PinManager } from '../simulation/PinManager';
import type { SerialLink } from '../store/serialWire';

const CLOCKS = 0x40008000;
const PLL_SYS = 0x40028000;
const PLL_USB = 0x4002c000;
const UART0 = 0x40034000;
const CLK_SYS_CTRL = 0x3c;
const CLK_PERI_CTRL = 0x48;

type Mcu = NonNullable<ReturnType<RP2040Simulator['getMCU']>>;

/** A firmware that only spins: `b .` at the flash base, where loadBinary starts the core. */
function spinning(): { sim: RP2040Simulator; mcu: Mcu; links: SerialLink[] } {
  const sim = new RP2040Simulator(new PinManager());
  const links: SerialLink[] = [];
  sim.onBaudRateChange = (_baud, link) => links.push(link);
  sim.loadBinary(btoa(String.fromCharCode(0xfe, 0xe7, 0xfe, 0xe7)));
  return { sim, mcu: sim.getMCU()!, links };
}

/** pico-sdk pll_init: REFDIV, FBDIV, then the post dividers. */
function pll(mcu: Mcu, base: number, fbdiv: number, post1: number, post2: number): void {
  mcu.writeUint32(base + 0x0, 1);
  mcu.writeUint32(base + 0x8, fbdiv);
  mcu.writeUint32(base + 0xc, (post1 << 16) | (post2 << 12));
}

/** What arduino-pico's boot leaves: clk_sys on pll_sys, clk_peri on the 48 MHz pll_usb. */
function guestClocks(mcu: Mcu, sysFbdiv: number, post1: number, post2: number): void {
  pll(mcu, PLL_SYS, sysFbdiv, post1, post2);
  pll(mcu, PLL_USB, 100, 5, 5);
  mcu.writeUint32(CLOCKS + CLK_SYS_CTRL, (0 << 5) | 1); // AUXSRC = pll_sys, SRC = aux
  mcu.writeUint32(CLOCKS + CLK_PERI_CTRL, (2 << 5) | (1 << 11)); // AUXSRC = pll_usb, ENABLE
}

/** pico-sdk uart_set_baudrate + uart_set_format(8N1) + enable, for a given clk_peri. */
function uartInit(mcu: Mcu, baud: number, clkPeri: number): void {
  const div = Math.floor((8 * clkPeri) / baud);
  mcu.writeUint32(UART0 + 0x24, div >>> 7);
  mcu.writeUint32(UART0 + 0x28, ((div & 0x7f) + 1) >>> 1);
  mcu.writeUint32(UART0 + 0x2c, 0x70);
  mcu.writeUint32(UART0 + 0x30, 0x301);
}

describe('the clocks an RP2040 guest programs', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('starts on the engine default until the guest sets its PLL up', () => {
    const { mcu } = spinning();
    expect(mcu.clkSys).toBe(125_000_000);
    expect(mcu.clkPeri).toBe(125_000_000);
  });

  it.each([
    ['200 MHz, the pico-sdk 2.1.1 default arduino-pico boots at', 100, 3, 2, 200_000_000],
    ['133 MHz, the usual overclock-free alternative', 133, 6, 2, 133_000_000],
    ['125 MHz, the older default', 125, 6, 2, 125_000_000],
  ])('follows the guest to %s', (_name, fbdiv, post1, post2, hz) => {
    const { mcu } = spinning();
    guestClocks(mcu, fbdiv, post1, post2);
    expect(mcu.clkSys).toBe(hz);
    expect(mcu.clkPeri).toBe(48_000_000);
  });

  it('publishes the line the guest programmed for its 48 MHz clk_peri', () => {
    const { mcu, links } = spinning();
    guestClocks(mcu, 100, 3, 2);
    uartInit(mcu, 115200, 48_000_000);
    const last = links[links.length - 1];
    expect(last).toMatchObject({ source: 'uart', dataBits: 8, parity: 'none', stopBits: 1 });
    expect(Math.abs(last.baud - 115200) / 115200).toBeLessThan(0.005);
    // The guest re-applying the same settings says nothing new.
    const n = links.length;
    uartInit(mcu, 115200, 48_000_000);
    expect(links.slice(n).filter((l) => l.dataBits === 8)).toEqual([]);
  });

  it('republishes the line, once, when clk_peri moves under a programmed divisor', () => {
    const { mcu, links } = spinning();
    guestClocks(mcu, 100, 3, 2);
    uartInit(mcu, 115200, 48_000_000);
    const n = links.length;
    mcu.writeUint32(CLOCKS + CLK_PERI_CTRL, (4 << 5) | (1 << 11)); // AUXSRC = xosc, 12 MHz
    expect(mcu.clkPeri).toBe(12_000_000);
    expect(links.length).toBe(n + 1);
    expect(Math.abs(links[n].baud - 115200 / 4) / (115200 / 4)).toBeLessThan(0.005);
  });

  it.each([
    ['200 MHz', 100, 3, 2],
    ['133 MHz', 133, 6, 2],
    ['125 MHz', 125, 6, 2],
  ])('counts a guest second in the same number of cycles at %s', (_name, fbdiv, post1, post2) => {
    const { sim, mcu } = spinning();
    guestClocks(mcu, fbdiv, post1, post2);
    expect(sim.getClockHz()).toBe(125_000_000);
    const before = sim.getCurrentNanos();
    const { cyclesAdvanced } = sim.runFrameForTime(10);
    // 10 ms of guest time is 1 250 000 cycles of 8 ns, whatever clk_sys is.
    expect(cyclesAdvanced).toBeGreaterThanOrEqual(1_250_000);
    expect(cyclesAdvanced).toBeLessThan(1_250_000 + 8);
    expect((sim.getCurrentNanos() - before) / 1e6).toBeCloseTo(10, 3);
  });

  it('counts the SysTick at the clk_sys the guest programmed', () => {
    const { mcu } = spinning();
    guestClocks(mcu, 100, 3, 2);
    const systick = (mcu as unknown as { ppb: { systickTimer: { frequency: number } } }).ppb.systickTimer;
    expect(systick.frequency).toBe(200_000_000);
  });
});
