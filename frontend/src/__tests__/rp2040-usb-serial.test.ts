/**
 * The Pico's USB console on the plain firmware path.
 *
 * arduino-pico's `Serial` is the USB CDC port. Velxio's own build of a sketch
 * maps it to UART0 (`#define Serial Serial1`), so the editor never noticed,
 * but a firmware built for the hardware and loaded as it is (a CI run, an
 * imported .bin, a MicroPython image sent as firmware) printed nothing:
 * loadBinary attached no USB host, only loadMicroPython did.
 *
 * The fixture is such a build (fixtures/pico-idle-hw: READY, then a tick every
 * 500 ms, all on `Serial`). On the wrapper before this change it yields 0
 * bytes in any guest time.
 *
 * READY itself is not expected: the sketch prints it, and `tick 0`, in the
 * 15 ms of guest time between the core enabling its USB controller and the
 * host having opened the port, and arduino-pico drops what is written to a
 * port nobody opened. The board on a desk does the same to a sketch without
 * `while (!Serial)`; the first line that can arrive is `tick 1`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RP2040Simulator } from '../simulation/RP2040Simulator';
import { PinManager } from '../simulation/PinManager';
import type { SerialLink } from '../store/serialWire';

const fixture = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}/${name}.ino.bin`, import.meta.url))).toString(
    'base64',
  );

interface Heard {
  ch: string;
  uart: number | undefined;
  source: string | undefined;
}

function boot(name: string): { sim: RP2040Simulator; heard: Heard[]; links: SerialLink[] } {
  const sim = new RP2040Simulator(new PinManager());
  const heard: Heard[] = [];
  const links: SerialLink[] = [];
  sim.onSerialData = (ch: string, uart?: number, source?: string) => heard.push({ ch, uart, source });
  sim.onBaudRateChange = (_baud, link) => links.push(link);
  sim.loadBinary(fixture(name));
  return { sim, heard, links };
}

/** Run 16 ms frames until `done` or `guestMs` of guest time have passed. */
function run(sim: RP2040Simulator, guestMs: number, done: () => boolean = () => false): void {
  const end = sim.getCurrentNanos() + guestMs * 1e6;
  while (sim.getCurrentNanos() < end && !done()) sim.runFrameForTime(16);
}

const text = (heard: Heard[], pick: (h: Heard) => boolean = () => true): string =>
  heard
    .filter(pick)
    .map((h) => h.ch)
    .join('');

describe('RP2040 USB console on the plain firmware path', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prints what a hardware build writes to Serial', () => {
    const { sim, heard } = boot('pico-idle-hw');
    run(sim, 5000, () => text(heard).includes('tick 1\r\n'));
    expect(text(heard)).toBe('tick 1\r\n');
    // The port was open well inside the first guest second.
    expect(sim.getCurrentNanos() / 1e9).toBeLessThan(1);
    // The ticks follow at the sketch's own pace: two a guest second.
    run(sim, 2100);
    expect(text(heard).startsWith('tick 1\r\ntick 2\r\ntick 3\r\ntick 4\r\ntick 5\r\n')).toBe(true);
    expect(text(heard).length).toBeLessThan(8 * 7);
    // Console bytes with no UART index, marked as the USB port's; no UART spoke.
    expect(heard.every((h) => h.uart === undefined && h.source === 'usb')).toBe(true);
  });

  it('tells the monitor the console is a USB port when no UART line is programmed', () => {
    const { sim, heard, links } = boot('pico-idle-hw');
    run(sim, 5000, () => heard.length > 0);
    expect(links.map((l) => l.source)).toEqual(['usb-cdc']);
    run(sim, 1200);
    expect(links.length).toBe(1);
  });

  it('sends typed input to UART0 and to the USB port once the firmware opened it', () => {
    const { sim, heard } = boot('pico-idle-hw');
    const cdc = () => (sim as unknown as { usbCDC: { sendSerialByte(b: number): void } }).usbCDC;
    const usbIn: number[] = [];
    const real = cdc().sendSerialByte.bind(cdc());
    cdc().sendSerialByte = (b: number) => {
      usbIn.push(b);
      real(b);
    };
    const inbox = () => (sim as unknown as { uartInbox: number[][] }).uartInbox[0];
    // Before the firmware enumerates there is no port to type into.
    sim.serialWrite('a');
    expect(usbIn).toEqual([]);
    run(sim, 5000, () => text(heard).includes('tick 1'));
    // Nothing was typed for the firmware: the host sends no byte of its own.
    expect(usbIn).toEqual([]);
    const queued = inbox().length;
    sim.serialWrite('hi');
    expect(usbIn).toEqual([0x68, 0x69]);
    expect(inbox().length).toBe(queued + 2);
  });

  it('keeps its console after reset()', () => {
    const { sim, heard } = boot('pico-idle-hw');
    run(sim, 5000, () => text(heard).includes('tick 2'));
    sim.reset();
    heard.length = 0;
    run(sim, 5000, () => text(heard).includes('tick 1\r\n'));
    // The sketch started over, on a new SoC with a host of its own.
    expect(text(heard)).toBe('tick 1\r\n');
  });

  it("leaves a simulator build's output as it was: on UART0, once", () => {
    // Velxio's own build: `Serial` is UART0. The USB host is attached all the
    // same (the core brings its USB stack up), and must add nothing.
    const { sim, heard, links } = boot('rp2040-i2c-spi-scope');
    run(sim, 3000, () => (text(heard).match(/id=0x/g) ?? []).length >= 3);
    const lines = text(heard).split('\r\n').filter(Boolean);
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines.every((l) => /^id=0x[0-9A-F]+$/.test(l))).toBe(true);
    expect(heard.every((h) => h.uart === 0 && h.source === undefined)).toBe(true);
    expect(links.every((l) => l.source === 'uart')).toBe(true);
  });
});
