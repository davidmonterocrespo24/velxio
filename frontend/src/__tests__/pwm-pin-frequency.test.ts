// @vitest-environment jsdom
/**
 * The frequency of an AVR's PWM pin is its own timer's, and a buzzer plays it
 * (velxio/velxio-prod#367). The simulator told the duty alone, so a buzzer on
 * analogWrite() played what Timer2's registers gave as the pitch of a tone():
 * 20 kHz on an Uno that calls no tone(), which nobody hears, where a real one
 * hums at 490 Hz on D9 and at 977 Hz on D6 (ATmega328P datasheet
 * DS40002061B, 15.7.3 and 15.7.4: the clock over N * 256 and over N * 510).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AVRSimulator } from '../simulation/AVRSimulator';
import { PinManager } from '../simulation/PinManager';
import { RP2040Simulator } from '../simulation/RP2040Simulator';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/ComplexParts';
import { useSimulatorStore } from '../store/useSimulatorStore';

/** avr-pwm-fast-phase.ino: analogWrite(6, 64), (5, 1), (9, 64) and (10, 1). */
const ANALOG_WRITE = readFileSync(join(__dirname, 'fixtures/avr-pwm-fast-phase/avr-pwm-fast-phase.ino.hex'), 'utf-8');
const EMPTY = ':00000001FF\n';
/** The DDR registers: B, C and D, A to L of the ATmega2560, and the ATtiny85's one. */
const DDRS = {
  uno: [0x24, 0x27, 0x2a],
  mega: [0x21, 0x24, 0x27, 0x2a, 0x2d, 0x30, 0x33, 0x101, 0x104, 0x107, 0x10a],
  tiny85: [0x37],
};

function rig(hex = EMPTY, variant: 'uno' | 'mega' | 'tiny85' = 'uno') {
  const pm = new PinManager();
  const sim = new AVRSimulator(pm, variant);
  sim.loadHex(hex);
  const inside = sim as unknown as {
    cpu: { data: Uint8Array; cycles: number; writeData(addr: number, value: number): void };
    pollPwmRegisters(): void;
  };
  const { data } = inside.cpu;
  // The tests that write a timer's registers write no pinMode(): every pin is an
  // output, as analogWrite() and tone() make theirs before they start its timer.
  if (hex === EMPTY) for (const ddr of DDRS[variant]) data[ddr] = 0xff;
  return {
    pm,
    sim,
    data,
    /** Registers as a sketch leaves them, [address, value], and a look at them. */
    set(...writes: Array<[number, number]>) {
      for (const [addr, value] of writes) data[addr] = value;
      inside.pollPwmRegisters();
    },
    /** The same through the bus, where the timers hear of them. */
    write(...writes: Array<[number, number]>) {
      for (const [addr, value] of writes) inside.cpu.writeData(addr, value);
      inside.pollPwmRegisters();
    },
    run(ms: number) {
      const end = inside.cpu.cycles + ms * 16_000;
      while (inside.cpu.cycles < end) sim.step();
      inside.pollPwmRegisters();
    },
  };
}

const [TCCR0A, TCCR0B, OCR0A] = [0x44, 0x45, 0x47];
const [TCCR1A, TCCR1B, ICR1L, ICR1H, OCR1AL, OCR1AH] = [0x80, 0x81, 0x86, 0x87, 0x88, 0x89];
const [TCCR2A, TCCR2B, OCR2A, OCR2B] = [0xb0, 0xb1, 0xb3, 0xb4];
/** The ATtiny85's Timer1: COM1A1:0 and PWM1A in TCCR1, COM1B1:0 and PWM1B in GTCCR. */
const [TCCR1, GTCCR, OCR1A, OCR1B, OCR1C] = [0x50, 0x4c, 0x4e, 0x4b, 0x4d];

describe('the frequency of a PWM pin on an AVR', () => {
  it('analogWrite on an Uno: 977 Hz on D5 and D6, 490 Hz on D9 and D10', () => {
    const { pm, run } = rig(ANALOG_WRITE);
    run(2);
    for (const pin of [5, 6]) expect(pm.getPwmFreq(pin)).toBeCloseTo(16e6 / 64 / 256, 6);
    for (const pin of [9, 10]) expect(pm.getPwmFreq(pin)).toBeCloseTo(16e6 / 64 / 510, 6);
    expect(pm.getPwmFreq(3)).toBe(0); // no PWM there
  });

  it("Timer2 has dividers of its own: 64 is its 4, and 1024 its 7", () => {
    const { pm, set } = rig();
    set([TCCR2A, 0xa1], [TCCR2B, 4], [OCR2A, 100], [OCR2B, 100]);
    expect(pm.getPwmFreq(11)).toBeCloseTo(490.196, 3);
    set([TCCR2B, 7]);
    expect(pm.getPwmFreq(3)).toBeCloseTo(16e6 / 1024 / 510, 6);
    set([TCCR0A, 0x83], [OCR0A, 100], [TCCR0B, 7]); // Timer0 on 7 counts the T0 pin
    expect(pm.getPwmFreq(6)).toBe(0);
  });

  it('a TOP in ICR1 sets it, and a new one is told with the duty as it was', () => {
    const { pm, set } = rig();
    const told: Array<[number, number]> = [];
    pm.onPwmChange(9, (pin, duty) => told.push([duty, Math.round(pm.getPwmFreq(pin))]));
    // TimerOne's phase and frequency correct PWM: 16 MHz / (2 * ICR1)
    set([ICR1H, 18182 >> 8], [ICR1L, 18182 & 255], [OCR1AH, 9091 >> 8], [OCR1AL, 9091 & 255], [TCCR1B, 0x11], [TCCR1A, 0x80]);
    set([ICR1H, 9090 >> 8], [ICR1L, 9090 & 255], [OCR1AH, 4545 >> 8], [OCR1AL, 4545 & 255]);
    set();
    expect(told).toEqual([
      [0.5, 440],
      [0.5, 880],
    ]);
  });

  it('a pin that toggles on the match is a 50 % wave at half the rate, in CTC too', () => {
    const { pm, set } = rig();
    set([TCCR1A, 0x40], [TCCR1B, 0x09], [OCR1AH, 15999 >> 8], [OCR1AL, 15999 & 255]); // CTC, no divider
    expect([pm.getPwmFreq(9), pm.getPwmValue(9)]).toEqual([500, 0.5]);
    set([TCCR2A, 0x43], [TCCR2B, 0x0c], [OCR2A, 124]); // fast PWM to OCR2A, over 64
    expect([pm.getPwmFreq(11), pm.getPwmValue(11)]).toEqual([1000, 0.5]);
  });

  it('a pin the match sets or clears, with no PWM, moves once: no wave', () => {
    const { pm, set } = rig();
    for (const com of [2, 3]) {
      set([TCCR0A, (com << 6) | 2], [TCCR0B, 3], [OCR0A, 100]); // CTC
      expect(pm.getPwmValue(6)).toBe(0);
    }
  });

  it("the Mega's Timers 3 to 5, and the ATtiny85's two", () => {
    const mega = rig(EMPTY, 'mega');
    mega.set([0x90, 0x81], [0x91, 3], [0x98, 100], [0x120, 0x81], [0x121, 1], [0x128, 100]);
    expect(mega.pm.getPwmFreq(5)).toBeCloseTo(490.196, 3);
    expect(mega.pm.getPwmFreq(46)).toBeCloseTo(16e6 / 510, 6);
    const tiny = rig(EMPTY, 'tiny85');
    tiny.set([0x4a, 0x83], [0x53, 3], [0x49, 100]); // Timer0, fast PWM, over 64
    expect(tiny.pm.getPwmFreq(0)).toBeCloseTo(976.5625, 6);
    tiny.set([OCR1C, 249], [OCR1B, 125], [GTCCR, 0x60], [TCCR1, 7]); // Timer1 to OCR1C, over 64
    expect(tiny.pm.getPwmFreq(4)).toBe(1000);
  });

  // ATtiny25/45/85 datasheet (2586Q), 12.2.2, 12.3.1 and table 12-4.
  it("the ATtiny85's Timer1 toggles a pin at half its rate, to OCR1C with CTC1 and to 255 without", () => {
    const { pm, set } = rig(EMPTY, 'tiny85');
    const wave = (pin: number) => [pm.getPwmFreq(pin), pm.getPwmValue(pin)];
    set([OCR1C, 124], [OCR1A, 124], [TCCR1, 0x90 | 7]); // CTC1, COM1A0, over 64: ATTinyCore's tone(1)
    expect(wave(1)).toEqual([1000, 0.5]);
    set([OCR1B, 0], [GTCCR, 0x10], [TCCR1, 0x80 | 7]); // its tone(4), which leaves OCR1B at 0
    expect(wave(4)).toEqual([1000, 0.5]);
    set([TCCR1, 0x10 | 4]); // no CTC1, over 8
    expect(wave(1)).toEqual([3906.25, 0.5]);
  });

  it("its PWM is a share of OCR1C, held low at 0 and high at OCR1C", () => {
    const { pm, set, data } = rig(EMPTY, 'tiny85');
    expect(data[OCR1C]).toBe(255); // out of reset, 12.3.6
    const duty = (ocr: number, com: number) => {
      set([OCR1A, ocr], [TCCR1, 0x40 | (com << 4) | 4]);
      return pm.getPwmValue(1);
    };
    expect(duty(51, 2)).toBe(0.2);
    set([OCR1C, 199]);
    expect([0, 50, 199].map((ocr) => duty(ocr, 2))).toEqual([0, 50 / 199, 1]);
    expect([0, 50, 199].map((ocr) => duty(ocr, 3))).toEqual([1, 1 - 50 / 199, 0]);
    expect(duty(50, 1)).toBe(50 / 199); // with its complement on PB0
  });

  it('a timer with no clock makes no wave: the pin stands where it was', () => {
    const uno = rig();
    uno.set([OCR1AL, 100], [TCCR1A, 0x81], [TCCR1B, 0]);
    expect(uno.pm.getPwmValue(9)).toBe(0);
    uno.set([TCCR1B, 3]);
    expect(uno.pm.getPwmValue(9)).toBe(100 / 255);
    uno.set([TCCR1B, 0]);
    expect(uno.pm.getPwmValue(9)).toBe(0);
    const tiny = rig(EMPTY, 'tiny85');
    tiny.set([OCR1A, 100], [TCCR1, 0x60]);
    expect(tiny.pm.getPwmValue(1)).toBe(0);
  });

  // A duty reaches the circuit as an average voltage: an LED on a Timer1 that
  // toggles its pin twice a second glowed at half light and never blinked.
  it('a wave the eye follows is told by its edges, not as a duty', () => {
    const { pm, write, run, sim } = rig();
    const edges: Array<[number, boolean]> = [];
    pm.onPinChange(9, (_pin, high) => edges.push([Math.round(sim.getCurrentCycles() / 16_000), high]));
    write([0x24, 2], [OCR1AH, 1562 >> 8], [OCR1AL, 1562 & 255], [TCCR1A, 0x40], [TCCR1B, 0x0c]); // 20 Hz: CTC, over 256
    run(110);
    expect(pm.getPwmValue(9)).toBe(0);
    expect(edges).toEqual([
      [25, true],
      [50, false],
      [75, true],
      [100, false],
    ]);
    write([OCR1AH, 0], [OCR1AL, 31]); // 976 Hz
    expect([pm.getPwmFreq(9), pm.getPwmValue(9)]).toEqual([976.5625, 0.5]);
  });
});

describe('a buzzer on analogWrite()', () => {
  const played: number[] = [];
  class Recorder {
    state = 'running';
    destination = {};
    currentTime = 0;
    resume = vi.fn();
    close = vi.fn();
    createOscillator() {
      const frequency = { value: 0 };
      const start = () => played.push(Math.round(frequency.value));
      return { type: '', frequency, connect: vi.fn(), disconnect: vi.fn(), stop: vi.fn(), start };
    }
    createGain = () => ({
      gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() },
      connect: vi.fn(),
      disconnect: vi.fn(),
    });
  }
  /** The part, its black lead on GND and its red one on `pin`. */
  const attach = (sim: unknown, pin: number) =>
    PartSimulationRegistry.get('buzzer')!.attachEvents!(
      {} as never,
      sim as never,
      ((name: string) => (name === '1' ? -1 : name === '2' ? pin : null)) as never,
      'bz',
    ) as () => void;

  beforeEach(() => {
    played.length = 0;
    vi.stubGlobal('AudioContext', Recorder);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    useSimulatorStore.setState({ boards: [{ id: 'b', boardKind: 'arduino-uno', running: true }] } as never);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    useSimulatorStore.setState({ boards: [] } as never);
  });

  it("plays the frequency of its pin on an Uno, and no other first", () => {
    for (const pin of [9, 6]) {
      const { sim, run } = rig(ANALOG_WRITE);
      const detach = attach(sim, pin);
      run(2);
      detach();
    }
    expect(played).toEqual([490, 977]);
  });

  // ATTinyCore's tone() connects the pin some 45 us before it starts the
  // timer's clock, and a poll falls in between: 20 kHz, and then 880.
  it("plays an ATtiny85's tone() at its pitch, and no other first", () => {
    const { sim, set } = rig(EMPTY, 'tiny85');
    const detach = attach(sim, 1);
    set([TCCR1, 0x90]);
    set([OCR1A, 141], [OCR1C, 141]);
    set([TCCR1, 0x90 | 8]); // over 128
    set([TCCR1, 0]);
    detach();
    expect(played).toEqual([Math.round(16e6 / 128 / 142 / 2)]);
  });

  // The engine moves the pin at every edge of the slice, and the buzzer reads
  // its pitch there: RP2040 datasheet 4.5.2, a period is TOP + 1 counts of
  // clk_sys over DIV.
  it('and on an RP2040, whose PWM is edges', () => {
    const sim = new RP2040Simulator(new PinManager());
    sim.loadBinary(btoa(String.fromCharCode(0xfe, 0xe7, 0xfe, 0xe7))); // b .
    const mcu = sim.getMCU()!;
    const detach = attach(sim, 15);
    const slice = 0x40050000 + 7 * 0x14;
    mcu.writeUint32(0x40014000 + 15 * 8 + 4, 4); // GPIO15 is PWM 7 B
    mcu.writeUint32(slice + 0x04, 125 << 4); // 1 MHz
    mcu.writeUint32(slice + 0x10, 999);
    mcu.writeUint32(slice + 0x0c, 500 << 16);
    mcu.writeUint32(slice, 1);
    sim.stepCycles(125_000 * 20);
    detach();
    sim.stop();
    expect(played).toEqual([1000]);
  });
});
