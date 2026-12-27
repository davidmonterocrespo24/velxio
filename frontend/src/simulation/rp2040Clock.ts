import type { RP2040 } from 'rp2040js';

/**
 * clk_sys of an RP2040: how long one of its cycles takes, and which one it is now.
 *
 * The core, the PIO, the PWM and the SysTick run on clk_sys, and the guest sets
 * it: the SDK's boot goes over the crystal to a PLL (200 MHz in arduino-pico,
 * 125 MHz in MicroPython), and set_sys_clock_khz() or machine.freq() move it
 * while a program runs. rp2040js works the rate out of the PLL and the clock
 * registers and tells when it changes; its clock counts nanoseconds whatever
 * the rate is. Cycles are counted on from the last change, so neither the time
 * nor the count of cycles jumps there.
 */
export class Rp2040Clock {
  /** How long a cycle takes, in nanoseconds. */
  cycleNanos: number;
  readonly mcu: RP2040;
  /** Where the rate last changed, in cycles and in nanoseconds. */
  private fromCycle = 0;
  private fromNanos: number;

  constructor(mcu: RP2040) {
    this.mcu = mcu;
    this.cycleNanos = 1e9 / mcu.clkSys;
    this.fromNanos = mcu.clock.nanos;
    mcu.addClockListener((hz) => {
      this.fromCycle = this.cycle;
      this.fromNanos = mcu.clock.nanos;
      this.cycleNanos = 1e9 / hz;
    });
  }

  /** The cycle that runs now, counted since the chip was made. */
  get cycle(): number {
    const { nanos } = this.mcu.clock;
    const nearest = this.fromCycle + Math.round((nanos - this.fromNanos) / this.cycleNanos);
    // At 133 MHz a cycle is no whole number of nanoseconds. It has begun when an
    // alarm set for it has gone off, however the sums are rounded.
    return this.startOf(nearest) > nanos ? nearest - 1 : nearest;
  }

  /** How long it is until `cycle` begins, in nanoseconds. */
  nanosUntil(cycle: number): number {
    return Math.max(0, this.startOf(cycle) - this.mcu.clock.nanos);
  }

  private startOf(cycle: number): number {
    return this.fromNanos + (cycle - this.fromCycle) * this.cycleNanos;
  }
}
