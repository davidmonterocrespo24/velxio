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

function rig(hex = EMPTY, variant: 'uno' | 'mega' | 'tiny85' = 'uno') {
  const pm = new PinManager();
  const sim = new AVRSimulator(pm, variant);
  sim.loadHex(hex);
  const inside = sim as unknown as { cpu: { data: Uint8Array; cycles: number }; pollPwmRegisters(): void };
  const { data } = inside.cpu;
  return {
    pm,
    sim,
    /** Registers as a sketch leaves them, [address, value], and a look at them. */
    set(...writes: Array<[number, number]>) {
      for (const [addr, value] of writes) data[addr] = value;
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

  it("the Mega's Timers 3 to 5, and the ATtiny85's two", () => {
    const mega = rig(EMPTY, 'mega');
    mega.set([0x90, 0x81], [0x91, 3], [0x98, 100], [0x120, 0x81], [0x121, 1], [0x128, 100]);
    expect(mega.pm.getPwmFreq(5)).toBeCloseTo(490.196, 3);
    expect(mega.pm.getPwmFreq(46)).toBeCloseTo(16e6 / 510, 6);
    const tiny = rig(EMPTY, 'tiny85');
    tiny.set([0x4a, 0x83], [0x53, 3], [0x49, 100]); // Timer0, fast PWM, over 64
    expect(tiny.pm.getPwmFreq(0)).toBeCloseTo(976.5625, 6);
    tiny.set([0x4d, 249], [0x4b, 125], [0x4c, 0x60], [0x50, 7]); // Timer1 to OCR1C, over 64
    expect(tiny.pm.getPwmFreq(4)).toBe(1000);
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
