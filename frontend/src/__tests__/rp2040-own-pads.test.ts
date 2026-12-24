/**
 * What a Pico reads of the pads that its own program drives
 * (velxio/velxio-prod#634).
 *
 * The input register reads the pad (RP2040 datasheet 2.19), so with the
 * driver on it has the driver's level, whichever block drives, unless
 * something stronger has the line. With the driver off it has what is
 * outside, or the pull. rp2040js keeps the two apart: its register has what
 * setInputValue() was called with last.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachOnboardLeds, type OnboardLedSources } from '../simulation/onboardLeds';
import { PinManager } from '../simulation/PinManager';
import { installPioPeripheralFactory, type PioPeripheral } from '../simulation/PioPeripheral';
import { RP2040Simulator } from '../simulation/RP2040Simulator';

const IN = 0xd0000004;
const OUT_SET = 0xd0000014;
const OUT_CLR = 0xd0000018;
const OE_SET = 0xd0000024;
const OE_CLR = 0xd0000028;
const STATUS = (pin: number) => 0x40014000 + 8 * pin;
const FUNCSEL = (pin: number) => STATUS(pin) + 4;
const SIO = 5;
const PWM = 4;
const PIO0 = 6;
/** INTR and INTE of the first eight pads, for core 0: four bits for each. */
const INTR = 0x400140f0;
const INTE = 0x40014100;
const LEVEL_LOW = 1;
const EDGE_LOW = 4;
const EDGE_HIGH = 8;
const PAD = (pin: number) => 0x4001c004 + 4 * pin;
/** The input buffer on, and the two pulls. */
const INPUT = 0x40;
const UP = 1 << 3;
const DOWN = 1 << 2;

/** A Pico that waits: nop, b .-2. */
function pico(kind = 'raspberry-pi-pico') {
  const sim = new RP2040Simulator(new PinManager());
  sim.attachPioPeripheral(kind, 'pico');
  sim.loadBinary(btoa('\x00\xbf\xfd\xe7'));
  const mcu = sim.getMCU()!;
  const write = (address: number, value: number) => mcu.writeUint32(address, value);
  const read = (address: number) => mcu.readUint32(address);
  /** What INTR has for a pad, its edges acknowledged with that. */
  const events = (pin: number) => {
    const bits = (read(INTR) >>> (4 * pin)) & 15;
    write(INTR, (EDGE_LOW | EDGE_HIGH) << (4 * pin));
    return bits;
  };
  return {
    sim,
    mcu,
    write,
    read,
    events,
    level: (pin: number) => (read(IN) >>> pin) & 1,
    put: (pin: number, level: boolean) => write(level ? OUT_SET : OUT_CLR, 1 << pin),
    /** The pad is the SIO's, and an output at `level`. */
    drive(pin: number, level: boolean) {
      write(level ? OUT_SET : OUT_CLR, 1 << pin);
      write(OE_SET, 1 << pin);
      write(FUNCSEL(pin), SIO);
    },
    letGo: (pin: number) => write(OE_CLR, 1 << pin),
    /** Channel A of slice 2, on GP4: HIGH for so many cycles of so many. */
    wave(cycles: number, high: number) {
      const slice = 0x40050028;
      write(slice + 0x10, cycles - 1);
      write(slice + 0xc, high);
      write(FUNCSEL(4), PWM);
      write(slice, 1);
    },
  };
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  installPioPeripheralFactory(null);
  vi.restoreAllMocks();
});

describe('a pad that the program drives', () => {
  it.each(['raspberry-pi-pico', 'pi-pico-w'])('reads the level it is driven at (%s)', (kind) => {
    // The radio of a Pico W has four of the pads, but only for the driver in MicroPython.
    const radio: PioPeripheral = {
      feedWord: () => [],
      inDiscardableWriteData: () => false,
      resetFraming: () => {},
      hostWakeLevel: () => false,
      onHostWake: () => {},
    };
    installPioPeripheralFactory((board) => (board === 'pi-pico-w' ? radio : null));
    const { drive, put, level } = pico(kind);
    for (let pin = 0; pin < 30; pin++) {
      drive(pin, true);
      const seen = [level(pin)];
      for (const high of [false, true]) {
        put(pin, high);
        seen.push(level(pin));
      }
      expect([pin, ...seen]).toEqual([pin, 1, 0, 1]);
    }
  });

  it('interrupts the program at its edges, and only at them', () => {
    const { drive, put, events, write, mcu } = pico();
    drive(4, false);
    events(4);
    write(INTE, EDGE_HIGH << 16);
    const pending = () => (mcu.core.pendingInterrupts >>> 13) & 1;
    expect(pending()).toBe(0);
    put(4, true);
    expect([pending(), events(4) & (EDGE_LOW | EDGE_HIGH)]).toEqual([1, EDGE_HIGH]);
    put(4, true);
    expect([pending(), events(4) & (EDGE_LOW | EDGE_HIGH)]).toEqual([0, 0]);
    put(4, false);
    expect(events(4)).toBe(EDGE_LOW | LEVEL_LOW);
  });

  it('has the wave of the PWM, which does not wake a program that waits', () => {
    const { sim, wave, level } = pico();
    wave(400, 100);
    let high = 0;
    for (let i = 0; i < 1000; i++) {
      sim.step();
      high += level(4);
    }
    expect(high / 1000).toBeCloseTo(0.25, 1);

    const { cyclesAdvanced, instructionsExecuted } = sim.runFrameForTime(10);
    expect(cyclesAdvanced).toBeGreaterThan(1_200_000);
    expect(instructionsExecuted).toBeLessThan(40_000);
  });

  it('is read by the state machine of the PIO that drives it', () => {
    const { mcu, write, read, level } = pico();
    const PIO = 0x50200000;
    write(FUNCSEL(5), PIO0);
    write(PIO + 0xdc, (1 << 26) | (5 << 15) | (5 << 5)); // SM0_PINCTRL: one SET pin, and it is what IN reads
    const exec = (op: number) => {
      write(PIO + 0xd8, op);
      mcu.pio[0].step();
    };
    const pushed = (high: number) => {
      exec(0xe000 | high); // set pins, high
      exec(0x4001); // in pins, 1
      exec(0x8000); // push
      return read(PIO + 0x20) >>> 31;
    };
    exec(0xe081); // set pindirs, 1
    expect([pushed(1), level(5), pushed(0), level(5)]).toEqual([1, 1, 0, 0]);
  });

  it('reads LOW while a device of an open-drain bus keeps the line low', () => {
    const { sim, drive, put, level, letGo } = pico();
    const bus = sim.getBusBinding().pins!;
    drive(4, true);
    bus.driveInput!(4, false);
    expect(level(4)).toBe(0);
    put(4, false);
    put(4, true);
    expect(level(4)).toBe(0);
    bus.driveInput!(4, true);
    expect(level(4)).toBe(1);
    bus.driveInput!(4, false);
    bus.releaseInput!(4);
    expect(level(4)).toBe(1);
    bus.driveInput!(4, false);
    letGo(4);
    expect(level(4)).toBe(0);
  });

  it('reads what the circuit makes of it when another output fights it', () => {
    const { sim, drive, put, level } = pico();
    drive(4, true);
    const seat = sim.seatReadBack({
      groups: () => [],
      chips: () => '',
      taken: () => false,
      ask: () => {},
      served: () => {},
    });
    const known = [
      ['hd', { levels: [false, false], volts: [0.4, 0.4] }],
      ['ld', { levels: [false, false], volts: [0, 0] }],
    ] as const;
    seat.plan([{ id: 'wire', pins: [4, 5], chips: false, circuit: 1, known }]);
    sim.step();
    expect(level(4)).toBe(0);
    seat.dispose();
    put(4, false);
    put(4, true);
    expect(level(4)).toBe(1);
  });

  it('tells nobody of a level from outside, and reads it once it is let go of', () => {
    const { sim, drive, letGo, write, level } = pico();
    write(PAD(4), INPUT);
    drive(4, true);
    const heard: boolean[] = [];
    sim.pinManager.onPinChange(4, (_, high) => heard.push(high));
    sim.setPinState(4, false);
    expect([level(4), heard]).toEqual([1, []]);
    letGo(4);
    expect(level(4)).toBe(0);
    drive(4, false);
    sim.setPinState(4, true);
    expect(level(4)).toBe(0);
    letGo(4);
    expect(level(4)).toBe(1);
  });
});

describe('a pad that the program lets go of', () => {
  const cases: Array<[string, number, number, number]> = [
    ['HIGH under its pull-up, whatever was written last', UP, 1, 1],
    ['LOW under its pull-down, whatever was written last', DOWN, 0, 0],
    ['LOW with nothing on it, whatever was written last', 0, 0, 0],
    ['what was written last under both pulls, a bus keeper', UP | DOWN, 0, 1],
  ];
  it.each(cases)('reads %s', (_, pulls, afterLow, afterHigh) => {
    const { drive, letGo, write, level } = pico();
    write(PAD(4), INPUT | pulls);
    const read = [false, true].map((high) => {
      drive(4, high);
      letGo(4);
      return level(4);
    });
    expect(read).toEqual([afterLow, afterHigh]);
  });

  it('is no output for the page: the LED on the board goes dark', () => {
    const { sim, drive, letGo } = pico();
    const pins = sim.pinManager;
    let lit: unknown;
    attachOnboardLeds('raspberry-pi-pico', pins as unknown as OnboardLedSources, (_, light) => {
      lit = light;
    });
    drive(25, true);
    expect([lit, pins.getOutputPins().has(25)]).toEqual([true, true]);
    letGo(25);
    expect([lit, pins.getOutputPins().has(25)]).toEqual([false, false]);
  });

  it('comes with no edge that is not on the pad', () => {
    const { drive, letGo, write, events } = pico();
    write(PAD(4), INPUT | DOWN);
    drive(4, false);
    events(4);
    letGo(4);
    expect(events(4)).toBe(LEVEL_LOW);
    write(PAD(4), INPUT | UP);
    expect(events(4) & (EDGE_LOW | EDGE_HIGH)).toBe(EDGE_HIGH);
    drive(4, true);
    letGo(4);
    expect(events(4) & (EDGE_LOW | EDGE_HIGH)).toBe(0);
  });
});

it('a level from outside is an edge only where it moves the pad', () => {
  const { sim, events } = pico();
  const edges = [false, true, true, false].map((level) => {
    sim.setPinState(4, level);
    return events(4) & (EDGE_LOW | EDGE_HIGH);
  });
  expect(edges).toEqual([0, EDGE_HIGH, 0, EDGE_LOW]);
});
