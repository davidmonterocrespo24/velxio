/**
 * The HX711 as a board hosts it: a guest that clocks SCK and reads DOUT on its
 * own clock, through the hub and the edges it schedules.
 */
import { describe, expect, it } from 'vitest';
import { LineSensorHub } from '../LineSensorHub';
import type { LineHostPort } from '../LineHost';
import { INITIAL_PAD, type PadDrive, type PadEvent, type PadState } from '../padEvent';
import { HX711_PERIOD_US, HX711_SETTLE_US, hx711Word } from '../models/hx711';
import '../index';

const HZ = 72_000_000;
const DT = 23;
const SCK = 22;

/** A guest with one cell on two pins, and a clock that moves when it waits. */
function bench(load: number, type = '5kg') {
  let now = 0;
  let edges: Array<{ pin: number; level: boolean; at: number }> = [];
  const pads = new Map<number, boolean>();
  const listeners = new Map<number, (e: PadEvent) => void>();
  const drive = new Map<number, PadState>();
  const port: LineHostPort = {
    now: () => now,
    clockHz: () => HZ,
    onPad: (pin, cb) => {
      listeners.set(pin, cb);
      return () => listeners.delete(pin);
    },
    scheduleEdge: (pin, level, at) => {
      edges.push({ pin, level, at });
    },
    restPad: (pin, level) => {
      pads.set(pin, level);
    },
  } as LineHostPort;
  const hub = new LineSensorHub(port);
  hub.attach({ sensor_type: 'hx711', pin: DT, sck_pin: SCK, load, type });
  const us = (n: number) => {
    const to = now + Math.round((n * HZ) / 1e6);
    for (const e of edges.filter((x) => x.at <= to).sort((a, b) => a.at - b.at))
      pads.set(e.pin, e.level);
    edges = edges.filter((x) => x.at > to);
    now = to;
  };
  const write = (pin: number, to: PadDrive) => {
    const prev = drive.get(pin) ?? INITIAL_PAD;
    const next: PadState = { drive: to, pull: 0, level: to === 'high', cycle: now };
    drive.set(pin, next);
    listeners.get(pin)?.({ pin, ...next, prev });
  };
  const ready = () => pads.get(DT) === false;
  const pulse = () => {
    write(SCK, 'high');
    us(1);
    const bit = pads.get(DT) ? 1 : 0;
    write(SCK, 'low');
    us(1);
    return bit;
  };
  /** HX711::read() of the Arduino libraries: wait, 24 bits, then the pulses that choose the next input. */
  const read = (select = 1) => {
    let waited = 0;
    while (!ready()) {
      us(100);
      waited += 100;
      if (waited > 1_000_000) throw new Error('DOUT never fell');
    }
    let v = 0;
    for (let i = 0; i < 24; i++) v = (v << 1) | pulse();
    for (let i = 0; i < select; i++) pulse();
    return { value: v & 0x80_0000 ? v - 0x100_0000 : v, waited };
  };
  return { hub, us, write, read, ready, pulse, at: () => (now / HZ) * 1e6 };
}

describe('HX711', () => {
  it('the first word comes four conversions after power-on, the rest one apart', () => {
    const b = bench(2);
    b.us(5_000);
    b.write(SCK, 'low'); // begin()
    expect(b.ready()).toBe(false);
    const first = b.read();
    expect(first.value).toBe(840_000);
    expect(b.at()).toBeGreaterThan(HX711_SETTLE_US);
    expect(b.at()).toBeLessThan(HX711_SETTLE_US + 300);
    expect(b.ready()).toBe(false);
    const second = b.read();
    expect(second.value).toBe(840_000);
    expect(second.waited).toBeGreaterThan(HX711_PERIOD_US - 400);
    expect(second.waited).toBeLessThanOrEqual(HX711_PERIOD_US);
  });

  it('a word nobody reads waits, and the conversions keep their beat', () => {
    const b = bench(1);
    b.write(SCK, 'low');
    b.us(1_234_000);
    expect(b.ready()).toBe(true);
    expect(b.read().waited).toBe(0);
    b.read();
    // ready at 1300 ms, not 100 ms after the read
    expect(b.at()).toBeGreaterThan(1_300_000);
    expect(b.at()).toBeLessThan(1_300_300);
  });

  it('the pulses after the word choose the input of the next one', () => {
    const b = bench(1);
    b.write(SCK, 'low');
    expect(b.read(3).value).toBe(420_000);
    expect(b.read(2).value).toBe(210_000); // channel A at 64
    expect(b.read(1).value).toBe(0); // channel B, with no cell on it
    expect(b.read(1).value).toBe(420_000);
  });

  it('a load that moves is in the next word, negative and out of range too', () => {
    const b = bench(0);
    b.write(SCK, 'low');
    expect(b.read().value).toBe(0);
    b.hub.update(DT, { load: -0.5 });
    expect(b.read().value).toBe(-210_000);
    b.hub.update(DT, { load: 50 });
    expect(b.read().value).toBe(0x7f_ffff);
    expect(hx711Word(50, '50kg')).toBe(2_100_000);
  });

  it('SCK held high powers it down, and it starts over', () => {
    const b = bench(1);
    b.write(SCK, 'low');
    b.read(3);
    b.write(SCK, 'high'); // power_down(), with a word promised 100 ms from now
    b.us(30_000);
    b.write(SCK, 'low'); // power_up()
    b.us(200_000);
    expect(b.ready()).toBe(false);
    const { value, waited } = b.read();
    expect(value).toBe(420_000); // back on channel A at 128
    expect(waited).toBeGreaterThan(HX711_SETTLE_US - 201_000);
  });

  it('starts over with the board', () => {
    const b = bench(1);
    b.write(SCK, 'low');
    b.read();
    for (let i = 0; i < 10; i++) b.pulse();
    b.hub.reset();
    b.write(SCK, 'low');
    b.us(500_000);
    expect(b.read().value).toBe(420_000);
  });

  it('two cells share a clock', () => {
    const b = bench(1);
    b.hub.attach({ sensor_type: 'hx711', pin: 30, sck_pin: SCK, load: 2, type: '5kg' });
    expect(b.hub.size).toBe(2);
    expect(b.hub.ownsPin(DT) && b.hub.ownsPin(30)).toBe(true);
    expect(b.hub.ownsPin(SCK)).toBe(false);
  });
});
