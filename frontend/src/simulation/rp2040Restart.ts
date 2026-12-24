/**
 * An RP2040 that is restarted by its own program (velxio/velxio-prod#680).
 *
 * Two things do that. The watchdog, when it has run out or when CTRL.TRIGGER
 * is written: rp2040.reboot(), machine.reset(), the SDK's watchdog_reboot().
 * And SYSRESETREQ in the core's AIRCR: NVIC_SystemReset(). rp2040js carries
 * out neither. It calls onWatchdogTrigger() for the first, and starts the
 * countdown that has just ended at 0 again, so its clock never got past that
 * moment and the page hung. The second it drops, and the program ran on.
 *
 * What a restart leaves as it was (RP2040 datasheet 2.12 to 2.14 and 4.7): the
 * memories, and the registers of the watchdog and of the power-on state
 * machine, which only the RUN pin and the supply reset. Everything else is as
 * after power on. For SYSRESETREQ that is a shortcut: it resets the core
 * alone, and the start-up code of the program resets the rest a moment later,
 * through RESETS, which the package does not act on.
 */
import type { RP2040 } from 'rp2040js';

/** PSM.WDSEL: what the watchdog resets when it fires, and with it all that comes after in the power-on sequence. */
const PSM_WDSEL = 0x40010008;
/** Whichever of these bits is set, core 0 is reset. Bit 16 is core 1 alone. */
const RESETS_CORE0 = 0xffff;

const WATCHDOG_CTRL = 0x40058000;
const CTRL_ENABLE = 1 << 30;
const CTRL_TIME = 0xffffff;
const WATCHDOG_LOAD = 0x40058004;
/** SCRATCH0 to SCRATCH7. */
const WATCHDOG_SCRATCH = Array.from({ length: 8 }, (_, i) => 0x4005800c + 4 * i);

const PPB_AIRCR = 0xd0c;
/** AIRCR takes a write only with this key in its upper half. */
const AIRCR_VECTKEY = 0x05fa;
const AIRCR_SYSRESETREQ = 1 << 2;

/** What scratch 4 holds, and scratch 5 xored with 7, when the boot ROM is to start at a vector (2.8.1.1). */
const BOOT_MAGIC = 0xb007c0d3;
const BOOT_CHECK = 0x4ff83f2d;

/** What the package's type of the watchdog keeps to itself. */
interface Watchdog {
  onWatchdogTrigger: () => void;
  /** The REASON register, which no write reaches. */
  reason: number;
}

const watchdogOf = (mcu: RP2040): Watchdog => mcu.peripherals[0x40058] as unknown as Watchdog;

export type RestartCause = 'watchdog' | 'core';

/**
 * Hear of every restart that the program of `mcu` asks for. `restart` is
 * called from inside the instruction that asks, or from inside a tick of the
 * chip's clock: the chip has to be stopped there, and replaced afterwards.
 */
export function onRestart(mcu: RP2040, restart: (cause: RestartCause) => void): void {
  watchdogOf(mcu).onWatchdogTrigger = () => {
    // One that has fired is at rest.
    mcu.writeUint32(WATCHDOG_CTRL, mcu.readUint32(WATCHDOG_CTRL) & ~CTRL_ENABLE);
    if (mcu.readUint32(PSM_WDSEL) & RESETS_CORE0) restart('watchdog');
  };
  const write = mcu.ppb.writeUint32.bind(mcu.ppb);
  mcu.ppb.writeUint32 = (offset, value) => {
    if (offset !== PPB_AIRCR) write(offset, value);
    else if (value >>> 16 === AIRCR_VECTKEY && value & AIRCR_SYSRESETREQ) restart('core');
  };
}

/** Make `next`, a chip as after power on, the one that `last` is after a restart. */
export function carryOver(last: RP2040, next: RP2040, cause: RestartCause): void {
  next.flash.set(last.flash);
  next.sram.set(last.sram);

  for (const register of [PSM_WDSEL, ...WATCHDOG_SCRATCH]) {
    next.writeUint32(register, last.readUint32(register));
  }
  watchdogOf(next).reason = watchdogOf(last).reason;
  if (cause === 'core') {
    // Nobody stopped the watchdog: it goes on counting.
    const ctrl = last.readUint32(WATCHDOG_CTRL);
    next.writeUint32(WATCHDOG_LOAD, ctrl & CTRL_TIME);
    next.writeUint32(WATCHDOG_CTRL, ctrl);
  }

  // The boot ROM starts at a vector given to watchdog_reboot(pc, sp, ms), once.
  const [magic, check, sp, entry] = WATCHDOG_SCRATCH.slice(4).map((r) => next.readUint32(r));
  if (magic === BOOT_MAGIC && (check ^ entry) === BOOT_CHECK) {
    next.writeUint32(WATCHDOG_SCRATCH[4], 0);
    next.core.SP = sp;
    next.core.PC = (entry & ~1) >>> 0;
  }
}
