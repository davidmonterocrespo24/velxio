/**
 * The slices of the RP2040's PWM (datasheet, 4.5), in the place of those of
 * rp2040js 1.4.4. There, a slice in phase-correct mode moves no pin, the edges
 * of a B input are never counted, the DMA's request stays up after the first
 * wrap, and a divider written to a slice that is off starts it
 * (velxio/velxio-prod#692).
 *
 * The block of the package stays where it is: the pads, the interrupt registers
 * and the atomic aliases go by it. Its own slices are never enabled.
 */
import type { RP2040 } from 'rp2040js';

const SLICES = 8;
const SLICE_BYTES = 0x14;

// The registers of a slice
const CSR = 0x00;
const DIV = 0x04;
const CTR = 0x08;
const CC = 0x0c;
const TOP = 0x10;
/** The EN bits of all the slices, to start several in one cycle. */
const EN = 0xa0;

const CSR_EN = 1 << 0;
const CSR_PH_CORRECT = 1 << 1;
const CSR_A_INV = 1 << 2;
const CSR_B_INV = 1 << 3;
const CSR_DIVMODE_SHIFT = 4;
const CSR_PH_RET = 1 << 6;
const CSR_PH_ADV = 1 << 7;
/** PH_RET and PH_ADV clear themselves. */
const CSR_STORED = 0x3f;

// CSR.DIVMODE: what the divider counts
const FREE_RUNNING = 0;
const B_HIGH = 1;
const B_RISING = 2;
const B_FALLING = 3;

const DIV_ONE = 1 << 4;
/** GPIO_CTRL.FUNCSEL of a pad that is the PWM's. */
const FUNCTION_PWM = 4;
const DREQ_PWM_WRAP0 = 24;

/** What rounding can take off a whole count. A fraction of the divider is 1/4095 at least. */
const SLACK = 1e-4;

/**
 * A slice: a counter behind a clock divider, and the two comparators that make
 * its outputs. Between two events (an output changes, the period ends) nothing
 * is worked out: an alarm stands at the next one.
 */
class PwmSlice {
  private csr = 0;
  private div = DIV_ONE;
  private cc = 0;
  private top = 0xffff;

  // CC and TOP as the counter goes by them: taken over as it starts, and as it wraps
  private compareA = 0;
  private compareB = 0;
  private wrap = 0xffff;

  /** Counts since the period began. A phase-correct one goes up to TOP, and back. */
  private step = 0;
  private period = 0x10000;
  /** The step of the next event. */
  private next = 0x10000;
  /** What the divider has been given towards the next count, at `since`. */
  private fed = 0;
  private since = 0;

  // The comparators' outputs. They move with the counter only, so they stay as it stops.
  private highA = false;
  private highB = false;
  /** The level of the B pin, where it is an input. */
  private inputB = false;

  private readonly chip: RP2040;
  private readonly index: number;
  private hz: number;
  /** The pads of output A. That of B is the next one. */
  private readonly pads: number[];
  private readonly alarm: ReturnType<RP2040['clock']['createAlarm']>;

  constructor(chip: RP2040, index: number) {
    this.chip = chip;
    this.index = index;
    this.hz = chip.clkSys;
    // GPIO 0 to 15 are the eight slices, and 16 to 29 the first seven again
    this.pads = [2 * index, 2 * index + 16].filter((pad) => pad < 30);
    this.alarm = chip.clock.createAlarm(() => {
      this.catchUp();
      this.schedule();
    });
    this.reset();
  }

  get enabled(): boolean {
    return (this.csr & CSR_EN) !== 0;
  }

  set enabled(value: boolean) {
    this.writeCsr(value ? this.csr | CSR_EN : this.csr & ~CSR_EN);
  }

  private get phaseCorrect(): boolean {
    return (this.csr & CSR_PH_CORRECT) !== 0;
  }

  private get divMode(): number {
    return (this.csr >> CSR_DIVMODE_SHIFT) & 3;
  }

  private get divider(): number {
    return (this.div >> 4 || 256) + (this.div & 0xf) / 16;
  }

  /** The divider gets the cycles of clk_sys, and not the edges of the B pin. */
  private get clocked(): boolean {
    const { divMode } = this;
    return this.enabled && (divMode === FREE_RUNNING || (divMode === B_HIGH && this.inputB));
  }

  /** At TOP, and at 0, a phase-correct counter stays for two counts. */
  private get counter(): number {
    const { step, wrap } = this;
    return this.phaseCorrect && step > wrap ? 2 * wrap + 1 - step : step;
  }

  read(register: number): number {
    switch (register) {
      case CSR:
        return this.csr;
      case DIV:
        return this.div;
      case CTR:
        this.catchUp();
        return this.counter;
      case CC:
        return this.cc;
      default:
        return this.top;
    }
  }

  write(register: number, value: number): void {
    if (register === CSR) {
      this.writeCsr(value);
      return;
    }
    this.catchUp();
    switch (register) {
      case DIV:
        this.div = value & 0xfff;
        this.schedule();
        break;
      case CTR:
        this.step = Math.min(value & 0xffff, this.phaseCorrect ? this.wrap : 0xffff);
        this.fed = 0;
        this.settle();
        this.schedule();
        break;
      case CC:
        this.cc = value >>> 0;
        break;
      case TOP:
        this.top = value & 0xffff;
        break;
    }
  }

  private writeCsr(value: number): void {
    this.catchUp();
    const { counter, enabled } = this;
    const turns = (value ^ this.csr) & CSR_PH_CORRECT;
    this.csr = value & CSR_STORED;
    if (turns) this.step = counter;
    if (this.enabled && !enabled) this.takeOver();
    this.direct();
    this.inputB = this.readB();
    this.settle();
    if (value & CSR_PH_ADV) this.feed(this.divider);
    if (value & CSR_PH_RET) this.fed -= this.divider;
    this.schedule();
  }

  /** A pad of this slice has another level. */
  onInput(): void {
    const level = this.readB();
    if (this.divMode === FREE_RUNNING || level === this.inputB) return;
    this.catchUp();
    this.inputB = level;
    if (this.enabled && this.divMode === (level ? B_RISING : B_FALLING)) {
      this.feed(1);
    }
    this.schedule();
  }

  setClock(hz: number): void {
    this.catchUp();
    this.hz = hz;
    this.schedule();
  }

  reset(): void {
    this.alarm.cancel();
    this.csr = 0;
    this.div = DIV_ONE;
    this.cc = 0;
    this.top = 0xffff;
    this.step = 0;
    this.fed = 0;
    this.highA = false;
    this.highB = false;
    this.inputB = false;
    this.takeOver();
    this.direct();
    this.settle();
  }

  /** Output A is always one, and B is an input as soon as the divider goes by it. */
  private direct(): void {
    for (const pad of this.pads) {
      this.chip.pwm.gpioSetDir(pad, true);
      this.chip.pwm.gpioSetDir(pad + 1, this.divMode === FREE_RUNNING);
    }
  }

  /** The B input is that of both pads, as far as they are the PWM's. */
  private readB(): boolean {
    return this.pads.some((pad) => {
      const { functionSelect, inputValue } = this.chip.gpio[pad + 1];
      return functionSelect === FUNCTION_PWM && inputValue;
    });
  }

  private takeOver(): void {
    this.compareA = this.cc & 0xffff;
    this.compareB = this.cc >>> 16;
    this.wrap = this.top;
  }

  /** Counts what the clock has given since the last time. */
  private catchUp(): void {
    const { nanos } = this.chip.clock;
    const cycles = this.clocked ? ((nanos - this.since) * this.hz) / 1e9 : 0;
    this.since = nanos;
    if (cycles) this.feed(cycles);
  }

  /** The divider lets one of `divider` through, and the counter does what is due on its way. */
  private feed(count: number): void {
    const { divider } = this;
    this.fed += count;
    let steps = Math.floor(this.fed / divider + SLACK);
    if (steps <= 0) return;
    this.fed -= steps * divider;
    if (Math.abs(this.fed) < SLACK) this.fed = 0;
    while (steps > 0) {
      const taken = Math.min(steps, this.next - this.step);
      steps -= taken;
      this.step += taken;
      if (this.step === this.next) this.arrive();
    }
  }

  private arrive(): void {
    if (this.step < this.period) {
      this.settle(true);
      return;
    }
    this.step = 0;
    this.takeOver();
    this.settle(true);
    // The interrupt, and one request to the DMA, which the package leaves up
    this.chip.pwm.channelInterrupt(this.index);
    this.chip.dma.clearDREQ(DREQ_PWM_WRAP0 + this.index);
  }

  /** Works out the next event and, if the counter runs, the outputs at this count. */
  private settle(counting = this.enabled): void {
    const { compareA, compareB, wrap } = this;
    if (this.phaseCorrect) {
      this.period = 2 * (wrap + 1);
      this.step = Math.min(this.step, this.period - 1);
    } else {
      // A counter that is past TOP, which came down while it stood still, wraps at the next count
      this.period = Math.max(wrap, this.step) + 1;
    }
    const { counter, period, step } = this;
    const turns = this.phaseCorrect
      ? [compareA, compareB, period - compareA, period - compareB]
      : [compareA, compareB];
    this.next = turns.reduce((next, at) => (at > step && at < next ? at : next), period);
    if (counting) {
      this.highA = counter < compareA;
      this.highB = counter < compareB;
    }
    const a = this.highA !== ((this.csr & CSR_A_INV) !== 0);
    const b = this.highB !== ((this.csr & CSR_B_INV) !== 0);
    for (const pad of this.pads) {
      this.chip.pwm.gpioSet(pad, a);
      this.chip.pwm.gpioSet(pad + 1, b);
    }
  }

  private schedule(): void {
    if (this.clocked) {
      const cycles = (this.next - this.step) * this.divider - this.fed;
      this.alarm.schedule(Math.max(0, (cycles / this.hz) * 1e9));
    } else {
      this.alarm.cancel();
    }
  }
}

/** Gives the PWM of a chip that was just made the slices above. */
export function fitPwm(chip: RP2040): void {
  const { pwm } = chip;
  const slices = Array.from({ length: SLICES }, (_, index) => new PwmSlice(chip, index));
  const read = pwm.readUint32.bind(pwm);
  const write = pwm.writeUint32.bind(pwm);
  const reset = pwm.reset.bind(pwm);

  pwm.readUint32 = (offset) => {
    if (offset < EN) return slices[Math.floor(offset / SLICE_BYTES)].read(offset % SLICE_BYTES);
    if (offset > EN) return read(offset);
    return slices.reduce((bits, { enabled }, index) => bits | (Number(enabled) << index), 0);
  };
  pwm.writeUint32 = (offset, value) => {
    if (offset < EN) {
      slices[Math.floor(offset / SLICE_BYTES)].write(offset % SLICE_BYTES, value);
    } else if (offset > EN) {
      write(offset, value);
    } else {
      slices.forEach((slice, index) => (slice.enabled = (value & (1 << index)) !== 0));
    }
  };
  pwm.reset = () => {
    reset();
    slices.forEach((slice) => slice.reset());
  };
  pwm.gpioOnInput = (index) => {
    if (index & 1) slices[(index >> 1) & 7].onInput();
  };
  chip.addClockListener((hz) => slices.forEach((slice) => slice.setClock(hz)));
}
