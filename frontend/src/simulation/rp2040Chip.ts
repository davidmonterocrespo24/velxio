import { RP2040 } from 'rp2040js';
import { fitPwm } from './rp2040Pwm';

/** DMA_TIMER0 to DMA_TIMER3 as a channel's TREQ_SEL. */
const TREQ_TIMER0 = 0x3b;
/** The first of the TIMER's four alarm registers. */
const ALARM0 = 0x10;
/** The instruction that waits for an event. */
const WFE = 0xbf20;

/** The four pacing timers, X << 16 | Y, and the time that a channel waits between two requests of one. */
interface PacingTimers {
  timer0: number;
  timer1: number;
  timer2: number;
  timer3: number;
  /** In microseconds, or 0 if it makes none. */
  getTimer(treq: number): number;
}

/**
 * A pacing timer of the DMA makes X / Y requests in each cycle of clk_sys
 * (datasheet, 2.5.7). rp2040js 1.4.4 takes X / Y for the time between two of
 * them, so a sound that goes to the PWM at the pace of one was sent in no time,
 * and a sketch with PWMAudio never got past it (velxio/velxio-prod#691).
 */
function paceDma(chip: RP2040): void {
  const dma = chip.dma as unknown as PacingTimers;
  dma.getTimer = (treq) => {
    const timer = [dma.timer0, dma.timer1, dma.timer2, dma.timer3][treq - TREQ_TIMER0] ?? 0;
    const x = timer >>> 16;
    const y = timer & 0xffff;
    return x && ((y / x) * 1e6) / chip.clkSys;
  };
}

/** The TIMER, with what its type keeps to itself. */
interface Timer {
  alarms: { clockAlarm: { schedule(nanos: number): void } }[];
  writeUint32(offset: number, value: number): void;
}

/**
 * An alarm goes off as the counter comes to its time (4.6.3). That of rp2040js
 * 1.4.4 is up to a microsecond early. The alarm pool of pico-sdk 2.0.0 and
 * 2.1.0 finds its timer not due yet then, and leaves the alarm as it is, which
 * has gone off: a repeating timer stopped for good.
 */
function keepAlarms(chip: RP2040): void {
  const timer = chip.peripherals[0x40054] as unknown as Timer;
  const write = timer.writeUint32.bind(timer);
  timer.writeUint32 = (offset, value) => {
    write(offset, value);
    const alarm = timer.alarms[(offset - ALARM0) / 4];
    if (!alarm) return;
    const { nanos } = chip.clock;
    const now = Math.floor(nanos / 1000);
    const due = (now + ((value - now) >>> 0)) * 1000;
    const delta = Math.max(0, due - nanos);
    // Not a rounding too early either
    alarm.clockAlarm.schedule(nanos + delta < due ? delta + due * Number.EPSILON : delta);
  };
}

type Core = RP2040['core'];

/**
 * What is pending ends a sleep, or never lets it begin: an exception above what
 * runs, whether PRIMASK holds its handler back or not. With PRIMASK set it does
 * not end a WFE, though (ARM DDI 0419, B1.5.17 to B1.5.19).
 */
function wakes(core: Core): boolean {
  if (core.pendingNMI) return true;
  if (core.PM && core.readUint16(core.PC - 2) === WFE) return false;
  const running = core.exceptionPriority(core.IPSR);
  const irqs = core.pendingInterrupts & core.enabledInterrupts;
  return (
    (core.pendingPendSV && core.pendSVPriority < running) ||
    (core.pendingSystick && core.systickPriority < running) ||
    core.interruptPriorities.some((ofPriority, priority) => priority < running && ofPriority & irqs)
  );
}

/**
 * Whether the core sleeps. rp2040js 1.4.4 lies down over an interrupt that is
 * pending already, and gets up for the next one only.
 */
export function sleeps(core: Core): boolean {
  if (core.waiting && wakes(core)) core.waiting = false;
  return core.waiting;
}

/**
 * An interrupt that comes in the sleep ends it only if it may, and with PRIMASK
 * set its handler waits. rp2040js 1.4.4 runs the handler of any of them there.
 */
function wakeRight(core: Core): void {
  const take = core.checkForInterrupts.bind(core);
  core.checkForInterrupts = () => {
    if (!core.waiting) return take();
    return wakes(core) && (core.PM || take());
  };
}

/** An RP2040 as after power on, with what rp2040js 1.4.4 has wrong put right. */
export function createRp2040(): RP2040 {
  const chip = new RP2040();
  fitPwm(chip);
  paceDma(chip);
  keepAlarms(chip);
  wakeRight(chip.core);
  return chip;
}
