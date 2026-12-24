import type { AVRTimer, CPU } from 'avr8js';
import type { AVRInterruptConfig } from 'avr8js/dist/esm/cpu/cpu';
import type { AVRTimerConfig } from 'avr8js/dist/esm/peripherals/timer';
import { PinOverrideMode } from 'avr8js/dist/esm/peripherals/gpio';

/**
 * The parts of an avr8js 0.21.1 AVRTimer that our adapters reach. Its typings
 * declare them private, so the timer is seen through this shape.
 */
export interface AvrTimerInternals {
  cpu: CPU;
  config: AVRTimerConfig;
  timerMode: number;
  /** 0xff or 0xffff, by the width of the counter. */
  readonly MAX: number;
  readonly TOP: number;
  ocrUpdateMode: number;
  countingUp: boolean;
  tcntUpdated: boolean;
  hasOCRC: boolean;
  /** The compare registers, and the buffers in front of them. */
  ocrA: number;
  ocrB: number;
  ocrC: number;
  nextOcrA: number;
  nextOcrB: number;
  nextOcrC: number;
  /** COMnx, 0 where the mode has no use for it. Channel C, only with hasOCRC. */
  compA: number;
  compB: number;
  compC: number;
  OVF: AVRInterruptConfig;
  OCFA: AVRInterruptConfig;
  OCFB: AVRInterruptConfig;
  OCFC: AVRInterruptConfig;
  timerUpdated(value: number, prevValue: number): void;
  phasePwmCount(value: number, delta: number): number;
  updateCompPin(compValue: number, pinName: CompareChannel, bottom?: boolean): void;
  updateCompA(mode: PinOverrideMode): void;
  updateCompB(mode: PinOverrideMode): void;
  updateCompC(mode: PinOverrideMode): void;
}

export type CompareChannel = 'A' | 'B' | 'C';

/** avr8js's OCRUpdateMode.Top; the enum is not exported. */
const UPDATE_AT_TOP = 1;

/**
 * An avr8js timer that counts as the chip's in the phase correct modes, 1, 2,
 * 3, 5, 10 and 11, and the phase and frequency correct ones, 8 and 9
 * (velxio/velxio-prod#550). Section numbers are those of the ATmega328P
 * datasheet, DS40002061B.
 *
 * The counter goes up until it equals TOP, then down until it equals BOTTOM.
 * One that is above TOP on its way up, because the program wrote the mode
 * before the top or a lower top since, never equals it: it "will then have to
 * count to the MAX value (0xFFFF) and wrap around" (section 16.9.3, for the
 * same counter in fast PWM). avr8js counts on past MAX inside a step, sees
 * neither the wrap nor the 0, and with a top of 0 takes the new one only when
 * a step happens to end there: 41 ms late on Timer1, a whole infrared burst on
 * Timer2, and never in mode 9 with the counter at 0.
 *
 * The compare registers are loaded from their buffers as the counter leaves
 * TOP, or BOTTOM in modes 8 and 9 (figure 16-12), and there each connected pin
 * takes the level that its new value stands for. That is the transition "even
 * though there is no Compare Match" of section 15.7.4, for a compare value
 * that comes down from TOP. A real Uno in mode 9 does it at BOTTOM: the first
 * pulse starts there (measured in wokwi/avr8js#111).
 *
 * A counter that the program puts on its top turns there, though section 16.7.3
 * has it "continue to 0xFFFF". toneAC does that to a counter above the top of a
 * new note, and it cured the silences that real boards had there.
 *
 * A TOP of 0 is outside the datasheet, which asks for 3 at least. The counter
 * stands at 0 until it has another, as in avr8js.
 */
export function chipPhasePwm(timer: AVRTimer): AVRTimer {
  (timer as unknown as AvrTimerInternals).phasePwmCount = phasePwmCount;
  return timer;
}

/** The counter turns where it equals BOTTOM or TOP. */
function turn(t: AvrTimerInternals, value: number, top: number): void {
  if (value === 0) t.countingUp = true;
  else if (value === top) t.countingUp = false;
}

/** The level of a pin as the counter leaves `value`: HIGH below its compare value, or LOW if inverting. */
function levelFrom(value: number, up: boolean, ocr: number, comp: number): PinOverrideMode {
  return (up ? ocr > value : ocr >= value) === (comp === 2)
    ? PinOverrideMode.Set
    : PinOverrideMode.Clear;
}

/** A match: the flag, and the pin by the way the counter goes. */
function match(
  t: AvrTimerInternals,
  flag: AVRInterruptConfig,
  comp: number,
  ch: CompareChannel,
): void {
  t.cpu.setInterruptFlag(flag);
  if (comp) t.updateCompPin(comp, ch);
}

/** The value of the counter `delta` ticks on, with all that happens on the way. */
function phasePwmCount(this: AvrTimerInternals, value: number, delta: number): number {
  // The program has just written TCNT, which wins over a count: the caller drops this one.
  if (this.tcntUpdated) return value;
  // Most steps are far from every value that matters (a prescaler of 1 steps
  // after every instruction).
  const { countingUp, TOP, MAX, hasOCRC, ocrA, ocrB, ocrC } = this;
  const low = countingUp ? value : value - delta;
  const high = countingUp ? value + delta : value;
  if (
    low > 0 &&
    high <= MAX &&
    (high < TOP || low > TOP) &&
    (high < ocrA || low > ocrA) &&
    (high < ocrB || low > ocrB) &&
    (!hasOCRC || high < ocrC || low > ocrC)
  ) {
    return countingUp ? high : low;
  }

  const atTop = this.ocrUpdateMode === UPDATE_AT_TOP;
  let top = TOP;
  // The program may have written the top or the counter since the last step.
  turn(this, value, top);
  for (; delta > 0; delta--) {
    if (value === (atTop ? top : 0)) {
      this.ocrA = this.nextOcrA;
      this.ocrB = this.nextOcrB;
      this.ocrC = this.nextOcrC;
      top = this.TOP; // It may be one of them.
      if (value === 0 && top === 0) return 0;
      // A pin that toggles (COMnA = 1) only follows its matches.
      const { countingUp: up, compA, compB, compC } = this;
      if (compA > 1) this.updateCompA(levelFrom(value, up, this.ocrA, compA));
      if (compB > 1) this.updateCompB(levelFrom(value, up, this.ocrB, compB));
      if (hasOCRC && compC > 1) this.updateCompC(levelFrom(value, up, this.ocrC, compC));
    }

    value = this.countingUp ? (value + 1) & MAX : value - 1;
    turn(this, value, top);
    if (value === 0) this.cpu.setInterruptFlag(this.OVF);
    if (value === this.ocrA) match(this, this.OCFA, this.compA, 'A');
    if (value === this.ocrB) match(this, this.OCFB, this.compB, 'B');
    if (hasOCRC && value === this.ocrC) match(this, this.OCFC, this.compC, 'C');
  }
  return value;
}
