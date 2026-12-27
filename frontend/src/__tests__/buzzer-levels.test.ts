// @vitest-environment jsdom
/**
 * A buzzer beside a board, on a pin that drives it with plain levels: tone()
 * on a pin with no hardware PWM, an alarm's digitalWrite(), a loop that
 * toggles the pin by hand.
 *
 * The note started at the first HIGH and nothing ended it: noTone() and
 * digitalWrite(LOW) left it playing, and a tone() at another pitch was not
 * heard meanwhile (review of 2026-12-12). On an Uno a pin held HIGH without
 * tone() played the idle Timer2, 20 kHz, which nobody hears.
 *
 * The real part on a real PinManager; only the audio context is a recorder.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PinManager } from '../simulation/PinManager';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/ComplexParts';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';

let started: number[] = [];
let stopped = 0;
/** Simulated time, ms. The wall clock (fake timers) moves with it unless a test says otherwise. */
let sim = 0;

class RecorderContext {
  state = 'running';
  destination = {};
  resume = vi.fn();
  close = vi.fn();
  get currentTime() {
    return sim / 1000;
  }
  createOscillator() {
    const osc = {
      type: '',
      frequency: { value: 0 },
      connect: vi.fn(),
      disconnect: vi.fn(),
      onended: null,
      start: () => started.push(Math.round(osc.frequency.value)),
      stop: () => stopped++,
    };
    return osc;
  }
  createGain() {
    return { gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() }, connect: vi.fn(), disconnect: vi.fn() };
  }
}

const running = () => useSimulatorStore.getState().boards.some((b) => b.running);
const run = (on: boolean) =>
  useSimulatorStore.setState({ boards: [{ id: 'uno', boardKind: 'arduino-uno', running: on }] } as never);

const OCR2A = 0xb3;
const TCCR2A = 0xb0;
const TCCR2B = 0xb1;
const el = { playing: false, hasSignal: false };
let detach: (() => void) | undefined;

/** An Uno with the buzzer's red lead on D8 and the black one on `other`, as the part attaches.
 *  `clock: false` is a board whose clock the tab cannot read (a backend QEMU);
 *  'run', one whose engine starts with Run and answers -1 before (an ESP32, an STM32). */
function mount(other: 'gnd' | '5v' = 'gnd', clock: boolean | 'run' = true, element: object = el) {
  const pm = new PinManager();
  let wave = false;
  const data = new Uint8Array(0x100);
  data[TCCR2B] = 0x04; // Arduino's init(): Timer2 runs, at a 64 prescaler
  useElectricalStore.setState({ pinNetMap: new Map([['bz:1', other === 'gnd' ? '0' : 'vcc_rail'], ['bz:2', 'n0']]) } as never);
  detach = PartSimulationRegistry.get('buzzer')!.attachEvents!(
    element as never,
    (clock === true
      ? {
          pinManager: pm,
          cpu: { data },
          getCurrentCycles: () => sim * 16000,
          getClockHz: () => 16_000_000,
          timerDrives: () => wave,
        }
      : clock === 'run'
        ? { pinManager: pm, getGuestMicros: () => (running() ? sim * 1000 : -1) }
        : { pinManager: pm }) as never,
    ((name: string) => (name === '1' ? -1 : name === '2' ? 8 : null)) as never,
    'bz',
  ) as () => void;
  return {
    pwm(duty: number, hz?: number) {
      if (hz) pm.setPwmFreq(8, hz);
      pm.updatePwm(8, duty);
    },
    set: (level: boolean) => pm.triggerPinChange(8, level, 'mcu'),
    /** analogWrite(8, ...) on an AVR: its edges come before the duty, which is polled. */
    analogWrite(duty: number, level: boolean) {
      wave = duty > 0;
      pm.triggerPinChange(8, level, 'mcu');
      if (wave) pm.setPwmFreq(8, 490);
      pm.updatePwm(8, duty);
    },
    /** tone(8, hz): Timer2 in CTC, the pin toggled twice a period. */
    tone(hz: number, ms: number) {
      data[TCCR2A] = 0x02;
      data[OCR2A] = Math.round(16e6 / (2 * 64 * hz)) - 1;
      const exact = 16e6 / (2 * 64 * (data[OCR2A]! + 1));
      const half = 500 / exact;
      const end = sim + ms;
      while (sim + 2 * half <= end) {
        pm.triggerPinChange(8, true, 'mcu');
        pass(half);
        pm.triggerPinChange(8, false, 'mcu');
        pass(half);
      }
      return Math.round(exact);
    },
  };
}
const pass = (ms: number) => {
  sim += ms;
  vi.advanceTimersByTime(ms);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('AudioContext', RecorderContext);
  started = [];
  stopped = 0;
  sim = 1000;
  el.playing = false;
  el.hasSignal = false;
  run(true);
});
afterEach(() => {
  detach?.();
  useElectricalStore.getState().reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('a buzzer on a pin driven with plain levels', () => {
  it('tone() plays its pitch as one note, and noTone() ends it', () => {
    const uno = mount();
    const hz = uno.tone(880, 400);
    expect(started).toEqual([hz]);
    expect(el.playing).toBe(true);
    pass(60);
    expect(el.playing).toBe(false);
    expect(stopped).toBe(1);
  });

  it('a second tone() at another pitch is heard, with no pause between the two', () => {
    const uno = mount();
    const low = uno.tone(440, 300);
    const high = uno.tone(660, 300);
    expect(started).toHaveLength(2);
    expect(started[0]).toBe(low);
    expect(Math.abs(started[1]! - high)).toBeLessThan(5);
  });

  it('the lowest pitches are one note, not a train of them', () => {
    const uno = mount();
    // 62 Hz: under it tone() takes another prescaler, which this harness has not.
    uno.tone(62, 400);
    expect(started).toHaveLength(1);
    expect(el.playing).toBe(true);
  });

  it("an alarm's digitalWrite(HIGH) is heard, and digitalWrite(LOW) ends it", () => {
    const uno = mount();
    uno.set(true);
    pass(500);
    expect(started).toEqual([440]);
    expect(el.playing).toBe(true);
    uno.set(false);
    pass(60);
    expect(el.playing).toBe(false);
    uno.set(true);
    pass(50);
    expect(started).toEqual([440, 440]);
  });

  it('with the other lead on 5 V the pin sinks: LOW sounds it and HIGH does not', () => {
    const uno = mount('5v');
    uno.set(true);
    pass(100);
    expect(started).toEqual([]);
    uno.set(false);
    pass(50);
    expect(el.playing).toBe(true);
    uno.set(true);
    pass(60);
    expect(el.playing).toBe(false);
  });

  it('a simulation slower than real time does not cut its notes', () => {
    const uno = mount();
    uno.tone(100, 40);
    // 5 ms of the board's time took 200 ms of the wall's: still the same half period.
    sim += 5;
    vi.advanceTimersByTime(200);
    expect(el.playing).toBe(true);
    sim += 40;
    vi.advanceTimersByTime(40);
    expect(el.playing).toBe(false);
  });

  it('a pin the PWM takes over within the rest keeps its note', () => {
    const uno = mount();
    uno.set(true);
    pass(5);
    uno.set(false);
    pass(10);
    uno.pwm(0.5);
    pass(200);
    expect(el.playing).toBe(true);
  });
});

describe('a buzzer whose pin edges are not timed one by one', () => {
  it('on a board whose clock starts with Run, tone() plays its pitch too', () => {
    run(false);
    const stm32 = mount('gnd', 'run'); // on the canvas before anything runs
    run(true);
    const hz = stm32.tone(880, 400);
    // no timer to read: the note starts once two periods agree, on that pitch
    expect(started).toHaveLength(1);
    expect(Math.abs(started[0]! - hz)).toBeLessThan(3);
    pass(60);
    expect(el.playing).toBe(false);
  });

  it('a PWM plays at the frequency the engine gives with its duty', () => {
    const esp32 = mount('gnd', 'run');
    esp32.pwm(0.5, 1000);
    esp32.pwm(0.5, 1000); // told twice, one note
    esp32.pwm(0.5, 2000);
    expect(started).toEqual([1000, 2000]);
    esp32.pwm(0);
    expect(el.playing).toBe(false);
  });

  it('levels are heard again once the PWM let the pin go, and in the next run', () => {
    const stm32 = mount('gnd', 'run');
    stm32.pwm(0.5, 1000);
    stm32.pwm(0);
    const hz = stm32.tone(880, 200);
    expect(Math.abs(started.at(-1)! - hz)).toBeLessThan(3);
    stm32.pwm(0.5, 1000);
    run(false); // stopped in the middle of the note
    run(true);
    started = [];
    stm32.set(true);
    pass(50);
    expect(started).toEqual([440]);
  });

  it("an AVR's levels are heard too once its timer let the pin go", () => {
    const uno = mount();
    uno.analogWrite(0.5, true);
    uno.analogWrite(0, false);
    const hz = uno.tone(880, 200);
    expect(started).toEqual([490, hz]);
    pass(60);
    expect(el.playing).toBe(false);
  });

  it('digitalWrite(HIGH) after analogWrite() sounds, in whichever half of the wave it came', () => {
    for (const half of [true, false]) {
      started = [];
      const uno = mount();
      uno.analogWrite(0.5, half);
      uno.analogWrite(0, true); // no edge, if it was HIGH
      pass(50);
      expect(started).toEqual([490, 440]);
      expect(el.playing).toBe(true);
      uno.set(false);
      pass(60);
      expect(el.playing).toBe(false);
      detach?.();
    }
  });

  it("the edges of an AVR's PWM start no note of their own", () => {
    const uno = mount();
    uno.tone(880, 20); // another pin's from here on: Timer2 stays in CTC
    pass(100);
    started = [];
    uno.analogWrite(0.5, true);
    expect(started).toEqual([490]);
  });

  it('a melody with rests has its own notes and no other', () => {
    const pico = mount('gnd', 'run');
    const melody = [523, 587, 659, 784, 1047, 523].map((hz) => {
      const exact = pico.tone(hz, 120);
      pass(60);
      return exact;
    });
    expect(started).toHaveLength(melody.length);
    started.forEach((hz, i) => expect(Math.abs(hz / melody[i]! - 1)).toBeLessThan(0.01));
  });

  it('a click shorter than any period is heard, for a moment', () => {
    const pico = mount('gnd', 'run');
    pico.set(true);
    pass(5);
    pico.set(false);
    pass(45);
    expect(started).toEqual([440]);
    pass(60);
    expect(el.playing).toBe(false);
  });

  it('nothing sounds after a Stop that comes before the note', () => {
    const pico = mount('gnd', 'run');
    pico.set(true);
    pass(5);
    run(false);
    pass(200);
    expect(started).toEqual([]);
  });

  it('on a board with no clock to read, edges in bursts play one steady note, which ends after the pin rests', () => {
    const stm = mount('gnd', false);
    // 880 Hz for a second, delivered as bursts 60 ms apart on the wall clock.
    for (let burst = 0; burst < 16; burst++) {
      for (let i = 0; i < 50; i++) {
        stm.set(true);
        stm.set(false);
      }
      pass(60);
    }
    expect(started).toEqual([440]);
    expect(el.playing).toBe(true);
    pass(500);
    expect(el.playing).toBe(false);
  });
});

// The part told the element `playing`, a property the buzzer's drawing does not
// have: with a board on the canvas the buzzer sounded and showed nothing. What
// it draws its music note from is `hasSignal` (@wokwi/elements buzzer-element).
describe('the music note on the drawing of a buzzer beside a board', () => {
  it('is there while a tone() sounds, and gone after it', () => {
    const uno = mount();
    expect(el.hasSignal).toBe(false);
    uno.tone(880, 400);
    expect(el.hasSignal).toBe(true);
    pass(60);
    expect(el.hasSignal).toBe(false);
  });

  it('stays through a change of pitch', () => {
    const uno = mount();
    uno.tone(440, 300);
    uno.tone(660, 300);
    expect(started).toHaveLength(2);
    expect(el.hasSignal).toBe(true);
  });

  it("follows an alarm's plain levels", () => {
    const uno = mount();
    uno.set(true);
    pass(50);
    expect(el.hasSignal).toBe(true);
    pass(500);
    expect(el.hasSignal).toBe(true);
    uno.set(false);
    pass(60);
    expect(el.hasSignal).toBe(false);
  });

  it("follows the timer's PWM an STM32 or an ESP32 plays its tone() with", () => {
    const stm32 = mount('gnd', 'run');
    stm32.pwm(0.5, 1000);
    expect(el.hasSignal).toBe(true);
    stm32.pwm(0);
    expect(el.hasSignal).toBe(false);
    stm32.pwm(0.5, 2000);
    expect(el.hasSignal).toBe(true);
  });

  it('goes with Stop, and with the part', () => {
    const uno = mount();
    uno.set(true);
    pass(50);
    expect(el.hasSignal).toBe(true);
    run(false);
    expect(el.hasSignal).toBe(false);
    run(true);
    uno.set(false);
    uno.set(true);
    pass(50);
    expect(el.hasSignal).toBe(true);
    detach!();
    detach = undefined;
    expect(el.hasSignal).toBe(false);
  });

  it('is not drawn before anything sounds, whatever the project saved', () => {
    el.hasSignal = true;
    const uno = mount();
    expect(started).toEqual([]);
    expect(el.hasSignal).toBe(false);
    uno.set(true);
    pass(50);
    expect(el.hasSignal).toBe(true);
  });

  it('is what the real element shows', async () => {
    await import('@wokwi/elements');
    const real = document.createElement('wokwi-buzzer') as HTMLElement & { updateComplete: Promise<unknown> };
    document.body.append(real);
    const note = async () => {
      await real.updateComplete;
      return (real.shadowRoot!.querySelector('.music-note') as SVGElement).style.visibility !== 'hidden';
    };
    const uno = mount('gnd', true, real);
    expect(await note()).toBe(false);
    uno.set(true);
    pass(50);
    expect(await note()).toBe(true);
    uno.set(false);
    pass(60);
    expect(await note()).toBe(false);
    real.remove();
  });

  it('is not invented on an element that draws its sound another way', () => {
    const other = { playing: false };
    const uno = mount('gnd', true, other);
    uno.set(true);
    pass(50);
    expect(other).toEqual({ playing: true });
  });
});
