import { RP2040, GPIOPinState, ConsoleLogger, LogLevel, USBCDC } from 'rp2040js';
import type { RPI2C } from 'rp2040js';
import { PinManager } from './PinManager';
import { ExternalPinScopeFeed } from './externalPinScope';
import { I2CBusManager, wireRpI2cToBus, nullI2CMaster } from './I2CBusManager';
import type { I2CDevice } from './I2CBusManager';
import { I2cScopeSynth, SpiScopeSynth, UartScopeSynth, type ScopeSink } from './busScope';
import { bootromB1 } from './rp2040-bootrom';
import { loadUF2, loadUserFiles, getFirmware } from './MicroPythonLoader';
import { type PioPeripheral, createPioPeripheral } from './PioPeripheral';
import { seedPull } from './pullSeeds';
import { USE_OF_STATE, type PadUse } from './readBack/PadReadBack';
import {
  PageReadBack,
  type ReadBackBoard,
  type ReadBackDesk,
  type ReadBackSeat,
} from './readBack/seat';
import { requestElectricalResolve } from './spice/electricalResolveHook';
import { carryOver, onRestart, type RestartCause } from './rp2040Restart';
import { wireTransmitInterrupt } from './rp2040Uart';
import {
  USB_CDC_LINK,
  rpUartLink,
  watchRpUartLine,
  type RpUartLike,
} from './rpUartLine';
import type { SerialLink } from '../store/serialWire';
import type { LineCapable, LineHostPort, LineSupport } from './line/LineHost';
import { LineSensorHub } from './line/LineSensorHub';
import type {
  BusCapableSimulator,
  EngineBinding,
  GuestClock,
  SpiControllerConfig,
  SpiControllerPort,
  SpiMode,
  SpiRouting,
  I2cRouting,
  UartConfig,
  UartControllerPort,
  UartRouting,
} from './buses/types';
import { boardPinsFromPinManager, inputDoors } from './buses/boardPins';

/**
 * RP2040Simulator — Emulates Raspberry Pi Pico (RP2040) using rp2040js
 *
 * Features:
 * - ARM Cortex-M0+ dual-core Cortex-M0+ CPU at 125 MHz (single-core emulated)
 * - 30 GPIO pins (GPIO0-GPIO29)  xc fv       nn
 * - 2× UART, 2× SPI, 2× I2C
 * - ADC on GPIO26-GPIO29 (A0-A3) + internal temp sensor (ch4)
 * - PWM on any GPIO
 * - LED_BUILTIN on GPIO25
 * - Full bootrom B1 for proper boot sequence
 *
 * Arduino-pico pin mapping (Earle Philhower's core):
 *   D0  = GPIO0   … D29 = GPIO29
 *   A0  = GPIO26  … A3  = GPIO29
 *   LED_BUILTIN = GPIO25
 *   Default Serial  → UART0 (GPIO0=TX, GPIO1=RX)
 *   Default I2C     → I2C0  (GPIO4=SDA, GPIO5=SCL)
 *   Default SPI     → SPI0  (GPIO16=MISO, GPIO19=MOSI, GPIO18=SCK, GPIO17=CS)
 */

/**
 * GPIOs wired to an on-module PIO peripheral rather than to the canvas.
 *
 * On the Pico W the CYW43439 hangs off GP23 (WL_ON), GP24 (WL_HOST_WAKE / gSPI
 * data), GP25 (WL_CS) and GP29 (WL_CLK). They are internal to the module, so no
 * SPICE net exists for them and the spice-driven input path must not touch
 * them — see the guard in setupGpioListeners().
 */
const PIO_PERIPHERAL_PINS = new Set([23, 24, 25, 29]);

// The rate this wrapper runs the core at: every CPU cycle is 8 ns of guest
// time, whatever clk_sys the guest programs. It is NOT the guest's clk_sys:
// arduino-pico sets its PLL to 200 MHz (pico-sdk 2.1.1), and rp2040js 1.4
// follows that in `RP2040.clkSys`, which the SysTick, the PWM slices, the DMA
// timers and (through clk_peri) the UART and SPI rates are counted from. A
// rate the guest derives from clk_sys is read from `clkSys`; the cycle
// counter, the PIO step and the frame budget stay on this constant, so the
// cost of one guest second does not move with the guest's PLL.
const F_CPU = 125_000_000; // 125 MHz
const CYCLE_NANOS = 1e9 / F_CPU; // nanoseconds per cycle (~8 ns)
const FPS = 60;
const CYCLES_PER_MS = F_CPU / 1000; // 125 000 cycles per simulated millisecond

/** A timer that a part asked of the guest's clock (guestClock). */
interface PartTimer {
  atCycle: number;
  cb: () => void;
  /** It runs on the clock of the chip that runs now. */
  alarm: RpAlarm | null;
}

/** Minimal structural view of the rp2040js clock we drive. */
interface SimClock {
  /** The first alarm armed, or null: `nanosToNextAlarm` is 0 both for none and for one due now. */
  readonly nextAlarm?: object | null;
  readonly nanosToNextAlarm: number;
  tick(nanos: number): void;
}

// Real-time scheduler.  The RP2040 core is ~8x heavier to emulate than the
// AVR (125 MHz vs 16 MHz), so a host that cannot execute 125 M instructions
// per second of wall-clock would otherwise run the simulation in slow motion:
// a `delay(1000)` blink renders every 4-5 s.  Two mechanisms keep sim-time
// locked to wall-time:
//   1. The frame budget is derived from the MEASURED wall-clock delta (like
//      AVRSimulator), not a fixed 1/60 s, so the sim never silently falls
//      behind the assumed 60 fps.
//   2. A `delay()` busy-wait spins reading the timer without putting the core
//      to sleep (no WFI), so the WFI fast-path never triggers and the emulator
//      grinds every idle cycle.  IdleSpinDetector recognises such a
//      side-effect-free spin and we advance the clock over it instead of
//      executing it — exactly what the WFI path already does for sleep().
const MAX_DELTA_MS = 50; // clamp the wall-clock delta (paused/backgrounded tab)
// What the board may take of the page's time in one go. A program that never waits
// needs ten times its own time here, so a frame of 50 ms of it was more than half
// a second in which the page drew nothing and heard no click. What is left goes on
// as soon as the page has had its turn: such a program runs a tenth slower for it.
const TURN_WALL_MS = 12;
// When an idle spin is elided with no timer alarm to anchor the jump, the
// firmware is let re-check its deadline after a slice of the wait: what a wait
// can overshoot by is one slice. The slice follows how long the guest has spun
// already (IDLE_SLICE_PART of it), from one tick of its microsecond timer up to
// 1 ms: a long delay() still costs a few hundred slices, and a short one ends
// when it should. At a fixed 1 ms, the 5 us wait that ends every sleep_us and
// delayMicroseconds of the pico-sdk took 1004 us.
const IDLE_SLICE_MAX_CYCLES = CYCLES_PER_MS; // 1 ms
const IDLE_SLICE_MIN_CYCLES = CYCLES_PER_MS / 1000; // 1 us, one count of the guest's TIMER
/** How many turns in a row a register must move on to be a loop's own count. */
const COUNT_TURNS = 4;
const IDLE_SLICE_PART = 64; // a wait overshoots by 1.6 % at most

/**
 * Detects a side-effect-free busy-wait spin (e.g. arduino-pico `delay()`,
 * which polls the timer in a tight loop instead of sleeping).  Fed the PC
 * about to execute on every instruction; reads the GPIO snapshot lazily, only
 * when a backward branch closes a loop iteration, so the hot path stays cheap.
 *
 * Reports a spin only once the SAME loop has iterated `threshold` times with
 * NO GPIO change (input or output) — so a bit-bang loop (toggles a pin every
 * iteration) and an input-poll that just saw its pin move are never elided,
 * and neither is a loop that calls out (long forward jump resets the count).
 * A false positive is bounded-harmless: we only ever advance time up to the
 * wall-clock budget, never past the next timer alarm or scheduled pin change.
 */
export class IdleSpinDetector {
  private prevPc = -1;
  private loopTarget = -1;
  private iters = 0;
  private gpioAtLastIter = -1;

  constructor(
    private readonly threshold = 32,
    private readonly maxStride = 256,
    /**
     * How wide the loop body may be, in bytes of PC range, and still count as
     * an idle spin.
     *
     * A `delay()` that polls the timer is a handful of instructions. An
     * INTERPRETER's dispatch loop also closes the same backward branch over and
     * over with no GPIO change — MicroPython's does — but it is hundreds of
     * bytes wide and it is doing real work. Eliding that does not skip the
     * work, it only races the clock ahead of it: on BadgeOS the guest executed
     * 107 k instructions per second of guest time instead of 1.4 M, so the
     * badge took ten times longer to reach its menu.
     *
     * 128 bytes is comfortably more than any busy-wait and comfortably less
     * than a bytecode dispatch.
     */
    private readonly maxLoopSpan = 128,
    /**
     * How many instructions one iteration may take and still be a busy-wait.
     *
     * The PC-span test above is necessary and not sufficient: an interpreter's
     * dispatch can be tight in ADDRESS and long in WORK, and a loop that is
     * really executing bytecode must never have its clock jumped over. A
     * `delay()` iteration is a handful of instructions — read the timer,
     * compare, branch. Twenty-four leaves room for the compare-and-branch
     * variants without admitting a VM.
     */
    private readonly maxIterInstructions = 24,
  ) {}

  /** Widest PC seen since this loop started, so a big loop body can be told
   *  from a tight spin. */
  private loopLow = 0;
  private loopHigh = 0;
  /** Instructions seen since the last time this loop closed. */
  private sinceIter = 0;
  /**
   * Which spin this is: it moves whenever the count starts over (another loop,
   * a pin that changed, work in the body), and not when a slice of the same
   * spin was elided. The scheduler times a wait by it.
   */
  spin = 0;

  /**
   * A loop that keeps a count of its own (busy_wait_at_least_cycles, a
   * countdown in a boot, `while (pin) n++`) is no wait for the clock: moving
   * the clock over it does not make it shorter, only longer, by a skip for
   * every turn it still has to run. It shows in a register that moves on EVERY
   * turn. One that holds the timer does not: the timer counts microseconds and
   * a turn of at most `maxIterInstructions` takes a fraction of one.
   */
  private readonly lastRegs = new Uint32Array(13);
  /** The registers that moved on each of the turns compared so far, as bits. */
  private movedEachTurn = 0;
  /** The spin already found to keep no count of its own. */
  private countless = -1;

  /** This turn's registers against the last one's; true once the loop is known to keep a count. */
  private keepsCount(regs: ArrayLike<number>): boolean {
    if (this.countless === this.spin) return false;
    const turnsLeft = this.threshold - this.iters;
    if (turnsLeft > COUNT_TURNS) return false;
    let moved = 0;
    for (let r = 0; r < 13; r++) {
      if (regs[r] !== this.lastRegs[r]) moved |= 1 << r;
      this.lastRegs[r] = regs[r];
    }
    this.movedEachTurn = turnsLeft === COUNT_TURNS ? ~0 : this.movedEachTurn & moved;
    if (turnsLeft > 0) return false;
    if (this.movedEachTurn !== 0) return true;
    this.countless = this.spin;
    return false;
  }

  /**
   * @param pc   program counter about to execute
   * @param gpio thunk returning the current GPIO snapshot (called only on a
   *             backward branch, so the 30-pin scan stays off the hot path)
   * @returns true when a stable, side-effect-free spin is detected
   */
  observe(pc: number, gpio: () => number, regs?: ArrayLike<number>): boolean {
    const prev = this.prevPc;
    this.prevPc = pc;
    if (prev === -1) return false;
    this.sinceIter++;

    // The common case by far — a step forward inside the same code — is
    // handled here and returns, so the loop-close bookkeeping below runs only
    // on a backward branch. This function is called once per emulated
    // instruction; on a 165 M-instruction boot every field access in it is
    // 165 M field accesses.
    if (pc >= prev) {
      if (pc > prev + this.maxStride) {
        // Long forward jump (call / loop exit) — left the tight spin.
        this.reset();
      } else if (pc > this.loopHigh) {
        this.loopHigh = pc;
      }
      return false;
    }

    // A backward branch is the loop's top, so it is also its lowest PC.
    if (pc < this.loopLow) this.loopLow = pc;

    {
      // Backward branch — one loop iteration just closed.
      const g = gpio();
      const iterLength = this.sinceIter;
      this.sinceIter = 0;
      if (iterLength > this.maxIterInstructions) {
        // Too much work in one turn of the loop to be a wait.
        this.spin++;
        this.loopTarget = pc;
        this.gpioAtLastIter = g;
        this.iters = 1;
        this.loopLow = pc;
        this.loopHigh = prev;
        return false;
      }
      if (this.loopTarget !== pc) {
        // First time we land on this loop top (or the loop moved): start over.
        this.spin++;
        this.loopTarget = pc;
        this.gpioAtLastIter = g;
        this.iters = 1;
        this.loopLow = pc;
        this.loopHigh = prev;
        return false;
      }
      if (this.loopHigh - this.loopLow > this.maxLoopSpan) {
        // Too wide to be a busy-wait. An interpreter's dispatch loop looks
        // exactly like a spin from the outside, and eliding it races the clock
        // ahead of work that is really happening.
        this.spin++;
        this.iters = 1;
        this.loopLow = pc;
        this.loopHigh = prev;
        this.gpioAtLastIter = g;
        return false;
      }
      if (g !== this.gpioAtLastIter) {
        // A pin changed during the iteration — real work (bit-bang) or an
        // input arrived.  Not idle; restart the count from this iteration.
        this.spin++;
        this.gpioAtLastIter = g;
        this.iters = 1;
        return false;
      }
      this.iters++;
      if (regs && this.keepsCount(regs)) {
        this.iters = 1; // look again: the count may end in a wait
        return false;
      }
      return this.iters >= this.threshold;
    }

    return false;
  }

  /** Call right after eliding a slice so the firmware re-checks its deadline
   *  (executes the loop body again, `turns` times) before the next jump. */
  noteElided(turns = this.threshold): void {
    this.iters = Math.max(0, this.threshold - turns);
  }

  reset(): void {
    this.spin++;
    this.prevPc = -1;
    this.loopTarget = -1;
    this.iters = 0;
    this.gpioAtLastIter = -1;
    this.loopLow = 0;
    this.loopHigh = 0;
    this.sinceIter = 0;
  }
}

/**
 * Backward-compatible alias for the unified `I2CDevice` shape used by
 * both AVR and RP2040 buses now that I2CBusManager is the canonical
 * abstraction.  Existing call sites that import `RP2040I2CDevice` keep
 * working without changes.
 */
export type RP2040I2CDevice = I2CDevice;

// ── SPI controller ports (project board-buses-2026-09, F2) ───────────────────

type RpSpi = RP2040['spi'][number];
type RpAlarm = ReturnType<RP2040['clock']['createAlarm']>;

/** GPIO function select F1: the pad belongs to SPI0 or SPI1 (datasheet 2.19.2). */
const FUNCSEL_SPI = 1;
/**
 * GPIO function select F3: the pad belongs to I2C0 or I2C1. Even GPIOs carry
 * SDA and odd ones SCL, and the controller alternates every two pads: I2C0 on
 * GPIO 0-1, 4-5, 8-9..., I2C1 on 2-3, 6-7... (bit 1 of the GPIO number; the
 * same table as boardPinTables/rp2040.ts).
 */
const FUNCSEL_I2C = 3;
/**
 * GPIO function select F2: the pad belongs to UART0 or UART1. Four pads per
 * controller in turn (TX, RX, CTS, RTS), UART0 on GPIO 0-3, 12-19, 28-29 and
 * UART1 on 4-11, 20-27 (the same table as boardPinTables/rp2040.ts).
 */
const FUNCSEL_UART = 2;
/** GPIO function selects of a pad that is the program's own: F5 (SIO), and none, after a reset. */
const FUNCSEL_SIO = 5;
const FUNCSEL_NULL = 0x1f;
/** GPIOx_STATUS: the level on the pad. */
const INFROMPAD = 1 << 17;

/** A pad of an RP2040 or an RP2350, as far as the read-back looks at it. */
interface RpPad {
  readonly functionSelect: number;
  readonly value: number;
  readonly status: number;
}

/** What the chip does with a pad; null while a peripheral or a PIO has it. */
export function rpPadUse(pad: RpPad | undefined): PadUse | null {
  const fn = pad?.functionSelect;
  return pad && (fn === FUNCSEL_SIO || fn === FUNCSEL_NULL) ? USE_OF_STATE[pad.value]! : null;
}

/** The level on the pad, whatever the core drives. */
export const rpPadLevel = (pad: RpPad): boolean => (pad.status & INFROMPAD) !== 0;

/** Put a level on the pad. rp2040js takes every call for an edge, the chip only one that moves the pad. */
function setPadLevel(pad: RP2040['gpio'][number], level: boolean): void {
  if (level !== rpPadLevel(pad)) pad.setInputValue(level);
}

const PADS_BANK0_GPIO0 = 0x4001c004;
const PADS_QSPI_SCLK = 0x40020004;
/** The chip select of the flash in the package's list of its pads, which has the order of IO_QSPI. */
const QSPI_SS = 1;
/** INTR's two bits for the edges of a pad. */
const PAD_EDGES = 0xc;

/**
 * The pads as a reset leaves them (RP2040 datasheet 2.19.6.3 and 2.19.6.4):
 * the input buffer on, 4 mA, and a pull-down, or a pull-up on the chip select
 * of the flash. rp2040js starts them with the buffer off, and a program that
 * does not turn it on, as the SDK's gpio_set_function() does, read 0 on every
 * pin (velxio/velxio-prod#371). On the chip select, which the BOOTSEL button
 * pulls low, that was a button held down for ever.
 */
function resetPads(mcu: RP2040): void {
  for (const pad of mcu.gpio) mcu.writeUint32(PADS_BANK0_GPIO0 + 4 * pad.index, 0x56);
  [0x56, 0x52, 0x52, 0x52, 0x52, 0x5a].forEach((value, i) => {
    mcu.writeUint32(PADS_QSPI_SCLK + 4 * i, value);
  });
  mcu.qspi[QSPI_SS].setInputValue(true);
  // The package takes a buffer that comes on for an edge.
  for (const pad of [...mcu.gpio, ...mcu.qspi]) pad.updateIRQValue(PAD_EDGES);
}

/** What an F2 pad carries, by GPIO number mod 4. */
const UART_PAD_SIGNAL = ['tx', 'rx', 'cts', 'rts'] as const;
/** PL011 data register: a read pulls one byte out of the RX FIFO. */
const UARTDR = 0x0;
/** UARTFR bit 6: the RX FIFO is full (a byte pushed now would be dropped). */
const UARTFR_RXFF = 1 << 6;
/** rp2040js keys its peripheral map by address >> 14 << 2: IO_BANK0 at 0x40014000. */
const IO_BANK0_KEY = 0x40014;
/** GPIOn_CTRL is the word at 8n + 4 of IO_BANK0, up to GPIO29. */
const GPIO_CTRL_LAST = 0x0ec;
/** PL022 (SSP) registers the port reads (RP2040 datasheet 4.4.4). */
const SSPCR0 = 0x000;
const SSPCR0_SPO = 1 << 6;
const SSPCR0_SPH = 1 << 7;
const SSPCR1 = 0x004;
const SSPCR1_SSE = 1 << 1;
const SSPCR1_MS = 1 << 2;
/**
 * What an F1 pad carries, by GPIO number mod 4: SPIx RX, CSn, SCK, TX. The
 * controller is SPI0 on GPIO 0-7 and 16-23 and SPI1 on 8-15 and 24-29, i.e.
 * bit 3 of the GPIO number (the same table as boardPinTables/rp2040.ts).
 */
const SPI_PAD_SIGNAL = ['miso', 'cs', 'sck', 'mosi'] as const;

/**
 * Bits per frame: DSS + 1, 4 to 16. DSS values below 3 are reserved (the
 * datasheet calls them undefined operation) and only show up on a controller
 * nobody configured, where a frame is taken as the byte every core sends.
 */
function frameBits(spi: RpSpi): number {
  const bits = spi.dataBits;
  return bits >= 4 ? bits : 8;
}

/** DW_apb_i2c IC_RAW_INTR_STAT and its TX_EMPTY bit. */
const IC_RAW_INTR_STAT = 0x34;
const IC_INTR_TX_EMPTY = 1 << 4;
/** Controllers whose TX_EMPTY already reads as a level (patched, or a fixed engine). */
const levelledTxEmpty = new WeakSet<object>();

/**
 * Make IC_RAW_INTR_STAT.TX_EMPTY read as the level the datasheet describes:
 * high whenever the TX FIFO is at or below IC_TX_TL. rp2040js (1.3.2) only
 * sets it as an event after it processes a command, and an address NACK
 * flushes the FIFO without processing the queued byte, so the bit never rose:
 * pico-sdk's i2c_write_blocking polls it before looking at TX_ABRT, and every
 * Wire write to an absent address sat out the whole Wire timeout and reported
 * 5 (timeout) instead of 2 (address NACK). The engine completes every command
 * synchronously, so a FIFO at the threshold is also a shift register at rest.
 * Only the raw status read by polling code is widened; the interrupt line is
 * the engine's own. The same fix RP2350Simulator applies to rp2350js <= 1.1.0,
 * and feature-detected the same way: an idle controller must read it high.
 */
function levelTxEmpty(i2c: RPI2C): void {
  if (levelledTxEmpty.has(i2c)) return;
  levelledTxEmpty.add(i2c);
  if (i2c.readUint32(IC_RAW_INTR_STAT) & IC_INTR_TX_EMPTY) return;
  const peek = i2c as unknown as { txFIFO: { itemCount: number }; txThreshold: number };
  const read = i2c.readUint32.bind(i2c);
  i2c.readUint32 = (offset: number): number => {
    const v = read(offset);
    if (offset === IC_RAW_INTR_STAT && peek.txFIFO.itemCount <= peek.txThreshold) return v | IC_INTR_TX_EMPTY;
    return v;
  };
}

/**
 * One PL022 as the bus fabric sees it. Created once per simulator and never
 * replaced: when the simulator builds a new SoC (firmware load, reset,
 * MicroPython) it points that SoC's controller at this same port, so a
 * device bound to it never notices the rebuild.
 */
type RpUart = RP2040['uart'][number];

/**
 * One PL011 UART as the bus fabric sees it (project board-buses-2026-09, F6).
 * Created once per simulator and never replaced, like the SPI port: when the
 * simulator builds a new SoC (firmware load, reset, the MicroPython reset) it
 * points that SoC's controller at this same port, so a device bound to it
 * never notices the rebuild. TX bytes come from the engine's onByte through
 * the simulator (which also feeds the console for UART0 and the scope); RX
 * bytes go to the simulator's inbox, which paces them into the 32-deep FIFO
 * as the guest reads.
 */
class RpUartPort implements UartControllerPort {
  readonly bus = 'uart' as const;
  readonly unit: 0 | 1;
  readonly name: string;
  /** Installed by the fabric: every byte the guest shifts out. */
  handler: ((byte: number) => void) | null = null;
  routingChanged: (() => void) | null = null;
  private readonly engine: () => RpUart | null;
  private readonly route: () => UartRouting;
  private readonly inbox: (byte: number) => void;

  constructor(unit: 0 | 1, engine: () => RpUart | null, route: () => UartRouting, inbox: (byte: number) => void) {
    this.unit = unit;
    this.name = `UART${unit}`;
    this.engine = engine;
    this.route = route;
    this.inbox = inbox;
  }

  setTxHandler(handler: ((byte: number) => void) | null): void {
    this.handler = handler;
  }

  setRoutingChangeHandler(handler: (() => void) | null): void {
    this.routingChanged = handler;
  }

  receive(byte: number): void {
    this.inbox(byte & 0xff);
  }

  config(): UartConfig {
    const uart = this.engine();
    // No rate until the guest enabled the port and programmed a divisor: the
    // reset divisor of 0 is not a rate, and a controller the sketch never
    // opened must not be checked against a module's.
    if (!uart || !uart.enabled) return {};
    const link = rpUartLink(uart as unknown as RpUartLike);
    if (!link) return {};
    const parity = link.parity === 'none' ? 'N' : link.parity === 'even' ? 'E' : 'O';
    return { baud: link.baud, frame: `${link.dataBits}${parity}${link.stopBits}` };
  }

  routing(): UartRouting {
    return this.route();
  }
}

class RpSpiPort implements SpiControllerPort {
  readonly bus = 'spi' as const;
  readonly unit: 0 | 1;
  readonly name: string;
  /** Installed by the fabric: the MISO the selected device drives for one frame. */
  frame: ((mosi: number, bits: number) => number) | null = null;
  hwCs: ((index: number, active: boolean) => void) | null = null;
  routingChanged: (() => void) | null = null;
  private readonly engine: () => RpSpi | null;
  private readonly route: () => SpiRouting;

  constructor(unit: 0 | 1, engine: () => RpSpi | null, route: () => SpiRouting) {
    this.unit = unit;
    this.name = `SPI${unit}`;
    this.engine = engine;
    this.route = route;
  }

  setFrameHandler(handler: ((mosi: number, bits: number) => number) | null): void {
    this.frame = handler;
  }

  setHardwareCsHandler(handler: ((index: number, active: boolean) => void) | null): void {
    this.hwCs = handler;
  }

  setRoutingChangeHandler(handler: (() => void) | null): void {
    this.routingChanged = handler;
  }

  config(): SpiControllerConfig {
    const spi = this.engine();
    if (!spi) return { enabled: false };
    const cr0 = spi.readUint32(SSPCR0);
    const cr1 = spi.readUint32(SSPCR1);
    const hz = spi.clockFrequency;
    return {
      // A PL022 in slave mode (MS) shifts on someone else's clock: it is not a
      // controller of this bus.
      enabled: (cr1 & SSPCR1_SSE) !== 0 && (cr1 & SSPCR1_MS) === 0,
      // From SPO/SPH, not rp2040js's spiMode getter, which answers 2 for
      // CPOL = 1, CPHA = 1 and 3 for CPOL = 1, CPHA = 0 (the standard is the
      // other way round).
      mode: (((cr0 & SSPCR0_SPO) !== 0 ? 2 : 0) | ((cr0 & SSPCR0_SPH) !== 0 ? 1 : 0)) as SpiMode,
      // The PL022's Motorola format only shifts MSB first. The cores do
      // LSBFIRST by reversing the bits in software, so the wire is honest.
      bitOrder: 'msb',
      bits: frameBits(spi),
      hz: hz > 0 ? hz : undefined,
    };
  }

  routing(): SpiRouting {
    return this.route();
  }
}

export class RP2040Simulator implements LineCapable, BusCapableSimulator, ReadBackBoard {
  /** Wire and SPI transfers are drawn on the scope (busScope.ts). */
  readonly scopeDrawsHardwareBuses = true;
  // Drive digital INPUT pins from the solved circuit (connectDigitalInputsToMcu)
  // instead of the legacy part-seed, so digitalRead() reflects the REAL wiring:
  // a pin tied to a rail reads that rail, a button-to-GND on an INPUT_PULLUP pin
  // reads idle-HIGH / pressed-LOW. The internal pull is surfaced from the pad
  // config in the GPIO listener below (see setupGpioListeners). Mirrors AVR /
  // ESP32. Event-driven parts with no SPICE model (rotary encoder, keypad) are
  // protected by the `sourcedNets` gate inside the connector.
  readonly spiceDrivenInputs = true;
  private rp2040: RP2040 | null = null;
  private running = false;
  private animationFrame: number | null = null;
  public pinManager: PinManager;
  private speed = 1.0;
  private gpioUnsubscribers: Array<() => void> = [];
  /**
   * The other half of a digital scope channel: levels the CIRCUIT puts on a
   * pin. `GPIOPin.setInputValue` notifies nobody, and an input pin's listener
   * state is a PULL, not a level — so until this existed a probed button pin
   * drew nothing at all. Same clock as the driven edges below.
   */
  private externalScope = new ExternalPinScopeFeed(() => this.clockMs());
  private flashCopy: Uint8Array | null = null;
  private totalCycles = 0;
  /** Where the cycle counter's zero is on the engine's own clock (ns). */
  private cycleZeroNanos = 0;
  /** The spin the last elided slice was of (IdleSpinDetector.spin), and the cycle it was first seen at. */
  private waitSpin = -1;
  private waitFrom = 0;
  private scheduledPinChanges: Array<{ cycle: number; pin: number; state: boolean }> = [];
  /** Line-owning sensor models hosted on this CPU (simulation/line). Built lazily: it closes over the port. */
  private lines: LineSensorHub | null = null;
  private pioStepAccum = 0;
  private usbCDC: USBCDC | null = null;
  /** The guest configured its CDC device: there is a port to type into. */
  private usbConsoleOpen = false;
  private micropythonMode = false;
  // Real-time scheduler state (see IdleSpinDetector + runFrameForTime).
  private lastTimestamp = 0;
  /** The cycles that TURN_WALL_MS left of the last frame, and what goes on with them. */
  private owed = 0;
  private rest: ReturnType<typeof setTimeout> | undefined;
  private readonly idleDetector = new IdleSpinDetector();
  /** The moves of the pads that are the program's own to move (SIO). */
  private padMoves = 0;
  /** The pads that the chip drives, as bits: what is in `gpioValues` for them is its own doing. */
  private driven = 0;
  /** The program asked for a restart of its chip (restartChip). The hold ends the run after that instruction. */
  private restartDue: { cause: RestartCause; release: () => void } | null = null;
  /** The level that something outside the chip gave each pad last. */
  private readonly outside = new Map<number, boolean>();
  private readonly partTimers = new Set<PartTimer>();

  // ── Generic PIO/gSPI bus peripheral (e.g. the pro WiFi co-processor). Null
  //    in OSS (no factory installed); attached for boards a factory supports.
  private pioPeripheral: PioPeripheral | null = null;
  /** Board id the PIO peripheral was created for, so a rebooting guest can be
   *  handed a freshly powered chip (see powerCyclePioPeripheral). */
  private pioBoardId: string | null = null;
  private pioHookedFifos: Array<{ restore: () => void }> = [];
  // The board kind this simulator runs (set by attachPioPeripheral). A
  // 'pi-pico-w' boots the RPI_PICO_W firmware (with the `network` module)
  // regardless of whether a WiFi peripheral attached, so a Pico W sketch never
  // crashes with "ImportError: no module named 'network'" — even if the pro
  // factory hadn't installed yet when the board was added.
  private boardKind = '';

  /**
   * Serial output callback: each byte of the console. On a compiled firmware
   * that is UART0 (tagged with its unit) and the USB CDC port (no unit, and
   * `source` 'usb': a byte that never was on a UART's wire); in MicroPython
   * mode it is the USB CDC alone (no unit, no source). UART1's bytes still arrive here too, tagged
   * with their unit, until the last consumer that hears the console for them
   * (the custom-chip bridge of simulatorBridges.ts) is on the bus fabric; the
   * parts themselves hear UART1 from its port.
   */
  public onSerialData: ((char: string, uart?: number, source?: 'usb') => void) | null = null;

  /** The line the console is clocking: UART0's PL011 settings on a compiled sketch
   *  (rate AND frame format), or the USB-CDC "no wire" link in MicroPython mode.
   *  Same contract as AVRSimulator.onBaudRateChange, so the store wires it blind. */
  public onBaudRateChange: ((baudRate: number, link: SerialLink) => void) | null = null;

  // ── SPI: one controller port per PL022 (project board-buses-2026-09) ─────
  //
  // SPI0 and SPI1 each have a port that lives as long as this simulator. Every
  // path that builds a new SoC (wireChip) calls wireSpi(), which points the
  // new SoC's onTransmit at clockSpiFrame and nothing else: one frame in, one
  // completeTransmit out.

  private readonly spiPorts: [RpSpiPort, RpSpiPort];
  /** Where each controller's signals are right now, from the pads' funcsel. */
  private spiRouting: [SpiRouting, SpiRouting] = [{}, {}];
  private spiRoutingKey: [string, string] = ['', ''];
  /** The controller is driving its CSn active (low) right now. */
  private spiCsActive: [boolean, boolean] = [false, false];
  /** Releases CSn when the TX FIFO has run dry (SPH = 1), per unit. */
  private spiCsAlarms: [RpAlarm | null, RpAlarm | null] = [null, null];
  private busResetHandler: ((runsOn: boolean) => void) | null = null;
  private readonly busBinding: EngineBinding;
  /**
   * Pads a bus target is holding low right now (an I2C ACK or a 0 bit on SDA,
   * a software-SPI MISO). Open-drain: while a target pulls a line low, the pad's
   * own pull-up cannot raise it, so the guest reconfiguring the pin (the
   * master letting SDA go for the ACK slot) must not seed the pull's level
   * over it. See the pull branch of setupGpioListeners.
   */
  private readonly busHeldLow = new Set<number>();
  /** Where each I2C controller's SDA and SCL are right now, from the pads' funcsel. */
  private i2cRouting: [I2cRouting, I2cRouting] = [{}, {}];
  private i2cRoutingKey: [string, string] = ['', ''];

  // ── UART: one controller port per PL011 (project board-buses-2026-09, F6) ─
  //
  // UART0 and UART1 each have a port that lives as long as this simulator;
  // wireUart() points every new SoC's onByte at it. What a controller
  // transmits reaches the fabric's handler, and UART0 alone also reaches the
  // console (it is the console of an Arduino sketch: a build for the
  // simulator gets `#define Serial Serial1`). UART1 used to be copied into the
  // same console callback, which made a part hear every UART and answer on
  // UART0 only (finding rp2040-uart-lumped-and-uart0-only-rx).
  private readonly uartPorts: [RpUartPort, RpUartPort];
  /** Where each UART's TX and RX are right now, from the pads' funcsel. */
  private uartRouting: [UartRouting, UartRouting] = [{}, {}];
  private uartRoutingKey: [string, string] = ['', ''];
  /**
   * Bytes on their way into each UART's receiver, paced at the line's rate.
   * The PL011 model has no timing: feedByte() lands a byte in the FIFO the
   * instant it is called, and a burst handed over in one call looked to the
   * guest like an infinitely fast sender. arduino-pico drains the FIFO from
   * its RX interrupt into a 32-byte ring the sketch empties from loop(), so
   * everything past the 32nd byte of such a burst was lost, whether it was a
   * part's answer or a line pasted into the monitor. Here each byte lands one
   * character time after the previous one, on the guest clock, from the rate
   * and frame the guest programmed: what a wire does. A byte for a UART the
   * guest has not opened waits for it.
   */
  private readonly uartInbox: [number[], number[]] = [[], []];
  /** The alarm that lands the next byte of each UART, while one is on the wire. */
  private readonly uartWire: [RpAlarm | null, RpAlarm | null] = [null, null];

  /** The bus fabric's view of this board: pins, both SPI and both I2C controllers, MCU resets. */
  getBusBinding(): EngineBinding {
    return this.busBinding;
  }

  /**
   * Clock one frame of `unit` and hand the engine exactly one answer for it.
   *
   * On this SoC completeTransmit PUSHES into the RX FIFO and re-enters the
   * transmit path, so it is not a register a second writer can overwrite the
   * way the AVR's SPDR is: zero answers hang the core (rp2040js keeps `busy`
   * until one arrives) and two shift the whole received stream. So every
   * listener only returns or captures its MISO, and this is the one place
   * that completes the frame, with the fabric's answer: the byte the selected
   * device drives, or the line's idle level with nothing selected.
   */
  private clockSpiFrame(mcu: RP2040, spi: RpSpi, port: RpSpiPort, unit: 0 | 1, mosi: number): void {
    const bits = frameBits(spi);
    const mask = (1 << bits) - 1;
    const hwCs = port.hwCs !== null && this.spiRouting[unit].cs !== undefined;
    if (hwCs) {
      this.spiCsAlarms[unit]?.cancel();
      if (!this.spiCsActive[unit]) this.setSpiHwCs(unit, true);
    }

    const miso = port.frame !== null ? port.frame(mosi, bits) & mask : mask;
    this.spiScopes[unit].frame(mosi & mask, miso, bits);

    if (hwCs) this.endSpiHwCsFrame(mcu, unit, bits);
    spi.completeTransmit(miso);
  }

  /**
   * CSn after a frame (PL022 TRM, Motorola SPI format): with SPH = 0 it is
   * pulsed high between every two words; with SPH = 1 it stays low while the
   * TX FIFO keeps feeding frames and goes high once the FIFO has run dry,
   * i.e. when no new frame starts within one frame time of the last one. The
   * engine clocks a frame in zero time, so that frame time is measured on the
   * guest clock with an alarm the next frame cancels.
   */
  private endSpiHwCsFrame(mcu: RP2040, unit: 0 | 1, bits: number): void {
    const spi = mcu.spi[unit];
    if ((spi.readUint32(SSPCR0) & SSPCR0_SPH) === 0) {
      this.setSpiHwCs(unit, false);
      return;
    }
    const hz = spi.clockFrequency;
    if (hz <= 0) {
      this.setSpiHwCs(unit, false);
      return;
    }
    let alarm = this.spiCsAlarms[unit];
    if (!alarm) {
      alarm = mcu.clock.createAlarm(() => {
        if (this.rp2040 === mcu) this.setSpiHwCs(unit, false);
      });
      this.spiCsAlarms[unit] = alarm;
    }
    alarm.schedule(Math.ceil((bits * 1e9) / hz));
  }

  private setSpiHwCs(unit: 0 | 1, active: boolean): void {
    if (this.spiCsActive[unit] === active) return;
    this.spiCsActive[unit] = active;
    this.spiPorts[unit].hwCs?.(0, active);
  }

  /** Where `unit` is routed now: every pad whose funcsel is F1 in its bank. */
  private refreshSpiRouting(unit: 0 | 1): void {
    const mcu = this.rp2040;
    const r: SpiRouting = {};
    if (mcu) {
      for (let g = 0; g < mcu.gpio.length; g++) {
        if (((g >> 3) & 1) !== unit || mcu.gpio[g].functionSelect !== FUNCSEL_SPI) continue;
        const signal = SPI_PAD_SIGNAL[g & 3];
        // An output on two pads drives both; the fabric feeds one bus per
        // controller, so the lowest pad stands for the signal. The PL022 has
        // one chip select: CS index 0.
        if (signal === 'cs') r.cs = r.cs ?? [g];
        else if (r[signal] === undefined) r[signal] = g;
      }
    }
    const key = `${r.sck}|${r.mosi}|${r.miso}|${r.cs?.[0]}`;
    if (key === this.spiRoutingKey[unit]) return;
    // A CSn that leaves its pad mid-transaction is released first, while the
    // fabric can still find the pin it was on.
    this.spiCsAlarms[unit]?.cancel();
    this.setSpiHwCs(unit, false);
    this.spiRouting[unit] = r;
    this.spiRoutingKey[unit] = key;
    this.spiPorts[unit].routingChanged?.();
  }

  /**
   * Where I2C `unit` is routed now: every pad whose funcsel is F3 on that
   * controller. Wire and Wire1 are told apart by this and nothing else, so a
   * board whose Wire is I2C1 (the XIAO RP2040) puts its bus on the right pads
   * without the fabric knowing the variant.
   */
  private refreshI2cRouting(unit: 0 | 1): void {
    const mcu = this.rp2040;
    const r: I2cRouting = {};
    if (mcu) {
      for (let g = 0; g < mcu.gpio.length; g++) {
        if (((g >> 1) & 1) !== unit || mcu.gpio[g].functionSelect !== FUNCSEL_I2C) continue;
        // Two pads on one signal are one wire to the controller; the lowest
        // stands for it, as for SPI.
        if ((g & 1) === 0) r.sda = r.sda ?? g;
        else r.scl = r.scl ?? g;
      }
    }
    const key = `${r.sda}|${r.scl}`;
    if (key === this.i2cRoutingKey[unit]) return;
    this.i2cRouting[unit] = r;
    this.i2cRoutingKey[unit] = key;
    this.i2cBuses[unit].routingChanged();
  }

  /**
   * Point a freshly built SoC's controllers at the ports. Called by every path
   * that creates an RP2040, so the port bound before is the one the new SoC
   * clocks into: a device never has to re-attach, and no path installs a
   * loopback (the MicroPython reset used to).
   */
  private wireSpi(mcu: RP2040): void {
    for (const unit of [0, 1] as const) {
      const spi = mcu.spi[unit];
      const port = this.spiPorts[unit];
      spi.onTransmit = (v: number) => this.clockSpiFrame(mcu, spi, port, unit, v);
      // The old SoC's CSn goes with it.
      this.spiCsAlarms[unit]?.cancel();
      this.spiCsAlarms[unit] = null;
      this.setSpiHwCs(unit, false);
    }
    // Funcsel lives in IO_BANK0's GPIOn_CTRL. A write there can move a
    // controller to other pads (SPI.end() and begin() on new pins, machine.SPI
    // with pins); the fabric has to follow, so the port reports it.
    const io = mcu.peripherals[IO_BANK0_KEY];
    if (io) {
      const write = io.writeUint32.bind(io);
      io.writeUint32 = (offset: number, value: number): void => {
        write(offset, value);
        if (offset <= GPIO_CTRL_LAST && (offset & 4) !== 0 && this.rp2040 === mcu) {
          const gpio = offset >>> 3;
          this.refreshSpiRouting((gpio >> 3) & 1 ? 1 : 0);
          this.refreshI2cRouting((gpio >> 1) & 1 ? 1 : 0);
          this.refreshUartRouting(((gpio + 4) >> 3) & 1 ? 1 : 0);
        }
      };
    }
  }

  /**
   * The new SoC is running from reset: every pad is released, so the board's
   * pins go back to "never driven" (a chip select reads floating, not the
   * level the old run left on it), and only then are the buses told, as
   * F2-SPEC orders it. Routing starts over from the new SoC's funcsel.
   */
  private busMcuReset(runsOn: boolean): void {
    this.pinManager.hardResetPinStates(this.outside);
    this.readBack?.restart();
    const ms = this.clockMs();
    for (const scope of this.scopes) scope.reset(ms);
    this.refreshSpiRouting(0);
    this.refreshSpiRouting(1);
    this.refreshI2cRouting(0);
    this.refreshI2cRouting(1);
    this.refreshUartRouting(0);
    this.refreshUartRouting(1);
    this.busResetHandler?.(runsOn);
  }

  /**
   * Fires for every GPIO pin transition with a millisecond timestamp.
   * Used by the oscilloscope / logic analyzer.
   * timeMs is derived from the RP2040 cycle counter (cycles / F_CPU * 1000).
   */
  public onPinChangeWithTime: ((pin: number, state: boolean, timeMs: number) => void) | null = null;

  /**
   * One `I2CBusManager` per hardware I2C controller (RP2040 has two:
   * I2C0/Wire and I2C1/Wire1).  Constructed up-front in the
   * simulator's constructor with a placeholder master so that the bus
   * fabric can bind the ports BEFORE firmware loads.  The real RPI2C
   * peripheral takes over in `wireI2C()` via `attachMaster` +
   * `wireRpI2cToBus`.
   */
  private i2cBuses: [I2CBusManager, I2CBusManager];

  /**
   * Wire/Wire1, SPI/SPI1 and Serial1/Serial2 on the scope
   * (velxio/velxio-prod#160): rp2040js moves no pin for a transfer, so each
   * controller's steps are drawn on the pads funcsel routes it to, for the
   * scope only (busScope.ts). Every step completes at once on this engine, so
   * the synthesizers keep their own bus-busy cursor.
   */
  private readonly i2cScopes: [I2cScopeSynth, I2cScopeSynth];
  private readonly spiScopes: [SpiScopeSynth, SpiScopeSynth];
  private readonly uartScopes: [UartScopeSynth, UartScopeSynth];
  /** All of them, for what a frame, a stop, a reset and a pad's own edge ask of each. */
  private readonly scopes: ReadonlyArray<I2cScopeSynth | SpiScopeSynth | UartScopeSynth>;
  constructor(pinManager: PinManager) {
    this.pinManager = pinManager;
    // Each manager is also that controller's port for the bus fabric, with
    // its routing read from funcsel.
    this.i2cBuses = [
      new I2CBusManager(nullI2CMaster(), { unit: 0, name: 'I2C0', routing: () => this.i2cRouting[0] }),
      new I2CBusManager(nullI2CMaster(), { unit: 1, name: 'I2C1', routing: () => this.i2cRouting[1] }),
    ];
    this.spiPorts = [
      new RpSpiPort(0, () => this.rp2040?.spi[0] ?? null, () => this.spiRouting[0]),
      new RpSpiPort(1, () => this.rp2040?.spi[1] ?? null, () => this.spiRouting[1]),
    ];
    const sink = () => this.onPinChangeWithTime as ScopeSink | null;
    const nowMs = () => this.clockMs();
    const i2cScope = (unit: 0 | 1) =>
      new I2cScopeSynth({
        sink,
        sda: () => this.i2cRouting[unit].sda,
        scl: () => this.i2cRouting[unit].scl,
        nowMs,
        timing: () => {
          // SCL's LOW and HIGH counts of the speed mode in use, in clk_sys
          // cycles (IC_SS/FS_SCL_LCNT, _HCNT), as pico-sdk's
          // i2c_set_baudrate computes them from the clk_sys the guest set up,
          // which the engine follows from the PLL and CLOCKS registers.
          const i2c = this.rp2040?.i2c[unit];
          const hz = this.rp2040?.clkSys ?? F_CPU;
          if (!i2c || !(hz > 0)) return null;
          return { lowMs: (i2c.sclLowPeriod / hz) * 1000, highMs: (i2c.sclHighPeriod / hz) * 1000 };
        },
      });
    this.i2cScopes = [i2cScope(0), i2cScope(1)];
    this.i2cBuses[0].setScopeTap(this.i2cScopes[0]);
    this.i2cBuses[1].setScopeTap(this.i2cScopes[1]);
    const spiScope = (unit: 0 | 1) =>
      new SpiScopeSynth({
        sink,
        sck: () => this.spiRouting[unit].sck,
        mosi: () => this.spiRouting[unit].mosi,
        miso: () => this.spiRouting[unit].miso,
        nowMs,
        config: () => this.spiPorts[unit].config(),
      });
    this.spiScopes = [spiScope(0), spiScope(1)];
    const uartScope = (unit: 0 | 1) =>
      new UartScopeSynth({
        sink,
        tx: () => this.uartRouting[unit].tx,
        nowMs,
        line: () => {
          const uart = this.rp2040?.uart[unit];
          return uart ? rpUartLink(uart as unknown as RpUartLike) : null;
        },
      });
    this.uartScopes = [uartScope(0), uartScope(1)];
    this.scopes = [...this.i2cScopes, ...this.spiScopes, ...this.uartScopes];
    this.uartPorts = [
      new RpUartPort(0, () => this.rp2040?.uart[0] ?? null, () => this.uartRouting[0], (b) => this.queueUartByte(0, b)),
      new RpUartPort(1, () => this.rp2040?.uart[1] ?? null, () => this.uartRouting[1], (b) => this.queueUartByte(1, b)),
    ];
    this.busBinding = {
      pins: {
        ...boardPinsFromPinManager(this.pinManager, (pin, level) => this.busDriveInput(pin, level)),
        releaseInput: (pin) => {
          this.busHeldLow.delete(pin);
          inputDoors(this).releaseInput(pin);
        },
      },
      spi: this.spiPorts,
      i2c: this.i2cBuses,
      uart: this.uartPorts,
      clock: this.guestClock(),
      setResetHandler: (handler) => {
        this.busResetHandler = handler;
      },
    };
  }

  /**
   * The guest's clock for the software UART: the cycle counter every pin
   * callback runs on, the edge queue the line models use, and a timer on the
   * engine's own alarm list, which advanceClock never jumps past. A board that
   * is switched on again drops the timers, and the fabric restarts its
   * decoders on that reset anyway; a program that restarts its chip does not.
   */
  private guestClock(): GuestClock {
    return {
      now: () => this.getCurrentCycles(),
      clockHz: () => this.getClockHz(),
      scheduleEdge: (pin, level, atCycle) => this.schedulePinChange(pin, level, atCycle),
      at: (atCycle, cb) => {
        if (!this.rp2040) return () => {};
        const timer: PartTimer = { atCycle, cb, alarm: null };
        this.partTimers.add(timer);
        this.armPartTimer(timer);
        return () => {
          timer.alarm?.cancel();
          this.partTimers.delete(timer);
        };
      },
    };
  }

  /** Set a part's timer on the clock of the chip that runs now. */
  private armPartTimer(timer: PartTimer): void {
    const mcu = this.rp2040!;
    // A part that heard of a restart may have set it on this chip already.
    timer.alarm?.cancel();
    timer.alarm = mcu.clock.createAlarm(() => {
      if (this.rp2040 !== mcu) return;
      this.partTimers.delete(timer);
      timer.cb();
    });
    // From the engine's clock, not from the cycle counter: an alarm that
    // arms the next one runs inside a tick of that clock, and the counter
    // only moves when the instruction, or the whole skip, is over. A 1 ms
    // timer beside a sleeping guest came 0 to 2 ms after the last one.
    const nanos = this.cycleZeroNanos + timer.atCycle * CYCLE_NANOS;
    timer.alarm.schedule(Math.max(0, nanos - mcu.clock.nanos));
  }

  /**
   * Load a compiled binary into the RP2040 flash memory.
   * Accepts a base64-encoded string of the raw .bin file output by arduino-cli.
   */
  loadBinary(base64: string): void {
    console.log('[RP2040] Loading binary...');

    const binaryStr = atob(base64);
    const bytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) {
      bytes[i] = binaryStr.charCodeAt(i);
    }

    console.log(`[RP2040] Binary size: ${bytes.length} bytes`);
    this.flashCopy = bytes;
    this.micropythonMode = false;
    const mcu = this.newChip();
    mcu.flash.set(bytes);
    this.powerOn(mcu);
    console.log('[RP2040] CPU initialized with bootrom, UART, I2C, SPI, GPIO');
  }

  /** Same interface as AVRSimulator for store compatibility */
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  loadHex(_hexContent: string): void {
    console.warn('[RP2040] loadHex() called on RP2040Simulator — use loadBinary() instead');
  }

  /**
   * Load MicroPython firmware + user .py files into RP2040 flash.
   * Uses USBCDC for serial (REPL) instead of UART.
   */
  async loadMicroPython(
    files: Array<{ name: string; content: string }>,
    onProgress?: (loaded: number, total: number) => void,
  ): Promise<void> {
    // A pi-pico-w boots the RPI_PICO_W firmware variant (network + driver +
    // bigger LittleFS) whether or not a WiFi peripheral attached — so a Pico W
    // sketch never crashes on `import network`. The pro overlay registers that
    // variant; in OSS it isn't registered and firmwareConfig() falls back to
    // 'pico' (a self-hosted Pico W has no WiFi anyway). The pioPeripheral check
    // stays as a belt-and-suspenders for any future factory-backed board.
    const variant = this.boardKind === 'pi-pico-w' || this.pioPeripheral ? 'pico-w' : 'pico';
    console.log(`[RP2040] Loading MicroPython firmware (${variant})...`);

    // 1. Get MicroPython UF2 firmware (cached in IndexedDB)
    const firmware = await getFirmware(variant, onProgress);

    // 2. Create fresh RP2040 instance
    const mcu = this.newChip();

    // 3. Load UF2 firmware into flash
    loadUF2(firmware, mcu.flash);
    console.log(`[RP2040] MicroPython UF2 loaded (${firmware.length} bytes)`);

    // 4. Create LittleFS with user files and load into flash (variant-specific
    //    flash offset — the Pico W FS lives higher than the plain Pico's).
    await loadUserFiles(files, mcu.flash, variant);
    console.log(`[RP2040] LittleFS loaded with ${files.length} file(s)`);

    // Keep a flash copy for reset
    this.flashCopy = new Uint8Array(mcu.flash);
    this.micropythonMode = true;
    this.powerOn(mcu);
    console.log('[RP2040] MicroPython ready');
  }

  /** Returns true if currently in MicroPython mode */
  isMicroPythonMode(): boolean {
    return this.micropythonMode;
  }

  /**
   * Plug the current SoC's USB port into a host that opens its CDC serial
   * port, and make that port part of the console. Every path that builds a
   * SoC calls this: a new SoC has no host until it is called again.
   *
   * arduino-pico's `Serial` and the MicroPython REPL are this port. Velxio's
   * own build of a sketch maps `Serial` to UART0, so a compiled sketch never
   * needed it, and a firmware built for the hardware printed nothing here.
   * The host enumerates the device when the guest enables its controller,
   * as a computer does; a firmware that never does costs nothing (no event
   * is scheduled, the host only answers), and one that does but prints on a
   * UART adds no byte to the console. An idle firmware with its port open
   * costs nothing either since rp2040js 1.4.3; before it the host answered
   * every OUT transfer with an empty packet, and the interrupts that made
   * tripled the cost of an idle guest second (measured on 1.3.2).
   *
   * What arrives goes to onSerialData with no UART index; from a compiled
   * firmware it carries `source` 'usb', so that nothing takes it for a byte
   * on UART0's wire. The MicroPython REPL gets the newline that makes it
   * print its prompt; a compiled firmware gets no byte nobody typed.
   */
  attachUsbConsole(): void {
    const mcu = this.rp2040;
    if (!mcu) return;
    const cdc = new USBCDC(mcu.usbCtrl);
    this.usbCDC = cdc;
    this.usbConsoleOpen = false;
    let announced = false;
    cdc.onDeviceConnected = () => {
      if (this.rp2040 !== mcu) return;
      this.usbConsoleOpen = true;
      if (this.micropythonMode) {
        // Send newline to trigger the REPL prompt
        cdc.sendSerialByte('\r'.charCodeAt(0));
        cdc.sendSerialByte('\n'.charCodeAt(0));
      }
    };
    cdc.onSerialData = (buffer: Uint8Array) => {
      // A host of a SoC that has been replaced reaches nobody.
      if (this.rp2040 !== mcu) return;
      if (!announced && !this.micropythonMode) {
        announced = true;
        // A firmware that prints over USB and clocks no UART line: the
        // monitor is told its console has no wire and no baud. One that
        // programmed UART0 keeps that line (watchRpUartLine).
        if (!rpUartLink(mcu.uart[0] as unknown as RpUartLike)) {
          this.onBaudRateChange?.(0, USB_CDC_LINK);
        }
      }
      if (!this.onSerialData) return;
      // The REPL's bytes go out as they always have, untagged: a peer board
      // wired to this one has been hearing MicroPython's print() that way.
      const source = this.micropythonMode ? undefined : ('usb' as const);
      for (const byte of buffer) this.onSerialData(String.fromCharCode(byte), undefined, source);
    };
  }

  // ── Pico W (CYW43439) attachment ────────────────────────────────────────

  /**
   * Attach a PIO/gSPI bus peripheral to this RP2040 instance (e.g. the pro
   * overlay's CYW43 WiFi co-processor). Should only be called once per board.
   * Idempotent — calling twice is a no-op. Returns null when no factory is
   * installed (OSS build) or the factory declines (unsupported board / a free
   * user) — in which case the board simulates as a plain Pico.
   *
   * The peripheral observes outbound PIO TX FIFO writes (which the driver
   * bit-bangs onto the gSPI bus) and feeds back synthesised reply words; the
   * fragile FIFO plumbing + GPIO24 host-wake lifecycle stay here.
   */
  attachPioPeripheral(boardKind: string, boardId: string): PioPeripheral | null {
    // Record the kind even when no peripheral attaches (free user / OSS /
    // factory-not-installed-yet) so loadMicroPython still picks the W firmware
    // for a pi-pico-w board.
    this.boardKind = boardKind;
    this.pioBoardId = boardId;
    if (!this.pioPeripheral) this.plugPioPeripheral();
    return this.pioPeripheral;
  }

  /** Make the board's peripheral, where it has one, and put it on the PIO of the chip that runs. */
  private plugPioPeripheral(): void {
    const peripheral = createPioPeripheral(this.boardKind, this.pioBoardId!);
    this.pioPeripheral = peripheral;
    if (!peripheral) return;

    // Drive WL_HOST_WAKE (GPIO24, active-high). The driver gates poll_device on
    // this pin until it has received its first packet, so without it the first
    // IOCTL response is never read and wifi_on stalls.
    peripheral.onHostWake((active: boolean) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      try {
        (this.rp2040 as any)?.gpio?.[24]?.setInputValue(active);
      } catch {
        /* noop */
      }
    });

    this.installPioPeripheralHooks();
  }

  /**
   * Give a rebooting guest a chip that has also rebooted.
   *
   * The CYW43439 emulator is stateful: the bus handshake result, the backplane
   * window, the SDPCM sequence counters and credit, the event mask, the link
   * state. attachPioPeripheral is idempotent and the store only calls it at
   * board-add, so that state SURVIVED every later Run while the guest driver
   * started over from scratch. The second Run then had a fresh driver talking
   * to a chip mid-conversation: the handshake "passed" against stale
   * registers, IOCTL replies came back zeroed, and the first call that waited
   * on the chip blocked forever. Only the first Run after a page load worked.
   *
   * Called wherever the MCU is rebuilt, so the new chip is what gets wired to
   * the new PIO.
   */
  private powerCyclePioPeripheral(): void {
    if (!this.pioPeripheral) return;
    this.detachPioPeripheral();
    this.plugPioPeripheral();
  }

  /** Detach the PIO peripheral (called from teardown). */
  detachPioPeripheral(): void {
    for (const h of this.pioHookedFifos) h.restore();
    this.pioHookedFifos = [];
    this.pioRxQueue = [];
    try {
      this.pioPeripheral?.detach?.();
    } catch {
      /* noop */
    }
    this.pioPeripheral = null;
  }

  /** Read access for tests / debug panels. */
  getPioPeripheral(): PioPeripheral | null {
    return this.pioPeripheral;
  }

  /**
   * Hook every PIO state machine's txFIFO/rxFIFO so the attached PIO
   * peripheral sees every word the driver bit-bangs onto the bus and its
   * reply words land in the RX FIFO without a real chip on the wire.
   */
  private installPioPeripheralHooks(): void {
    if (!this.rp2040 || !this.pioPeripheral) return;
    const peripheral = this.pioPeripheral;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pios: any[] = (this.rp2040 as any).pio;
    for (const pio of pios) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const sm of pio.machines as any[]) {
        const tx = sm.txFIFO;
        const rx = sm.rxFIFO;
        if (!tx || !rx) continue;
        // Make the TX FIFO NON-DROPPING (head-pointer queue). rp2040js's 4-deep
        // FIFO silently drops words once full, which truncates the 260-word F2
        // IOCTL writes (clm_load, the connect ioctls) so the chip never sees a
        // complete frame. Real hardware paces the DMA with DREQ and never drops.
        // To keep the ~224 KB firmware download cheap we still discard the bulk
        // of each firmware/backplane write (inDiscardableWriteData): the PIO
        // drains the few kept words, raises TXSTALL, and the driver moves on.
        const q: number[] = [];
        let head = 0;
        const origFull = Object.getOwnPropertyDescriptor(tx, 'full');
        const origEmpty = Object.getOwnPropertyDescriptor(tx, 'empty');
        const origItem = Object.getOwnPropertyDescriptor(tx, 'itemCount');
        const origPush: (v: number) => void = tx.push.bind(tx);
        const origPull: () => number = tx.pull.bind(tx);
        const origPeek = tx.peek?.bind(tx);
        const origReset = tx.reset?.bind(tx);
        Object.defineProperty(tx, 'full', { get: () => false, configurable: true });
        Object.defineProperty(tx, 'empty', { get: () => head >= q.length, configurable: true });
        Object.defineProperty(tx, 'itemCount', { get: () => q.length - head, configurable: true });
        tx.peek = () => (head < q.length ? q[head] : 0);
        tx.reset = () => {
          q.length = 0;
          head = 0;
        };
        tx.push = (value: number) => {
          if (peripheral.inDiscardableWriteData()) {
            if (q.length - head < 4) q.push(value >>> 0); // keep a few so the PIO TXSTALLs
            return;
          }
          // Feed the peripheral; commands that produce a response queue it
          // for on-demand delivery (see the rxFIFO.pull hook below).
          this.feedPioWord(value);
          q.push(value >>> 0);
        };
        tx.pull = () => {
          if (head >= q.length) return 0;
          const v = q[head++];
          if (head > 8192 && head * 2 > q.length) {
            q.splice(0, head);
            head = 0;
          } // compact
          return v;
        };
        this.pioHookedFifos.push({
          restore: () => {
            if (origFull) Object.defineProperty(tx, 'full', origFull);
            else delete tx.full;
            if (origEmpty) Object.defineProperty(tx, 'empty', origEmpty);
            else delete tx.empty;
            if (origItem) Object.defineProperty(tx, 'itemCount', origItem);
            else delete tx.itemCount;
            tx.push = origPush;
            tx.pull = origPull;
            if (origPeek) tx.peek = origPeek;
            if (origReset) tx.reset = origReset;
          },
        });
        // Reset the gSPI framing at each transfer boundary. cyw43_spi_transfer
        // does pio_sm_restart before pushing the count words, so this keeps the
        // sniffer deterministic even across the firmware-stream fast-path.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        if (typeof (sm as any).restart === 'function') {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const origRestart: () => void = (sm as any).restart.bind(sm);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (sm as any).restart = () => {
            peripheral.resetFraming();
            return origRestart();
          };
          this.pioHookedFifos.push({
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            restore: () => {
              (sm as any).restart = origRestart;
            },
          });
        }
        // Serve the chip's response when the driver's DMA actually reads the
        // RX FIFO. Pushing into the FIFO eagerly raced the async DMA/PIO and
        // the data arrived late or was lost; serving on pull keeps it in lock
        // step with the driver.
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const origRxPull: () => number = (rx as any).pull.bind(rx);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (rx as any).pull = () =>
          this.pioRxQueue.length > 0 ? (this.pioRxQueue.shift() as number) : origRxPull();
        this.pioHookedFifos.push({
          restore: () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            (rx as any).pull = origRxPull;
          },
        });
      }
    }
    // Re-sync WL_HOST_WAKE: loadMicroPython swaps in a fresh RP2040 (GPIO reset
    // to low) while the chip's frame queue — and thus its host-wake level —
    // persists. onHostWake only fires on changes, so push the current level now.
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (this.rp2040 as any)?.gpio?.[24]?.setInputValue(peripheral.hostWakeLevel());
    } catch {
      /* noop */
    }
  }

  private pioRxQueue: number[] = [];
  private feedPioWord(word: number): void {
    if (!this.pioPeripheral) return;
    for (const reply of this.pioPeripheral.feedWord(word)) {
      if (reply.length > 0) this.queuePioReply(reply);
    }
  }

  private queuePioReply(reply: Uint8Array): void {
    // 32-bit big-endian repacking with the same halfword swap the PIO
    // program does on input. We push host-byte-order words; the SM's
    // shift register puts them on the wire LSB-first per the gSPI spec.
    for (let i = 0; i + 4 <= reply.length; i += 4) {
      const w =
        ((reply[i + 3] << 24) | (reply[i + 2] << 16) | (reply[i + 1] << 8) | reply[i]) >>> 0;
      this.pioRxQueue.push(w);
    }
    if (reply.length % 4 !== 0) {
      // Pad to 4 bytes with zeros — the driver discards trailing bytes
      // it didn't request.
      const tail = reply.subarray(reply.length - (reply.length % 4));
      let w = 0;
      for (let i = 0; i < tail.length; i++) w |= tail[i] << (i * 8);
      this.pioRxQueue.push(w >>> 0);
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  getADC(): any {
    return this.rp2040?.adc ?? null;
  }

  /** Get underlying RP2040 instance (for advanced usage / tests) */
  getMCU(): RP2040 | null {
    return this.rp2040;
  }

  // ── Private initialization ───────────────────────────────────────────────

  /** A chip as it is after power on, its flash empty. */
  private newChip(): RP2040 {
    const mcu = new RP2040();

    // Suppress noisy internal logs (only show errors)
    mcu.logger = new ConsoleLogger(LogLevel.Error, false);

    // RP2040 B1 bootrom, for the functions in it: the program starts at the
    // boot vector, the start of the flash. Not with loadBootrom(), which
    // fills the 16 MB of flash a second time.
    mcu.bootrom.set(bootromB1);
    mcu.core.reset();
    mcu.core.PC = 0x10000000;
    resetPads(mcu);

    // ── Set default ADC values ───────────────────────────────────────
    // Channel 0-3: GPIO26-29, channel 4: internal temp sensor
    // Default to mid-range (~1.65V on 3.3V ref, 12-bit)
    // Internal temp sensor: T = 27 - (V - 0.706) / 0.001721
    // For 27°C: V = 0.706V → ADC = 0.706/3.3 * 4095 ≈ 876
    [2048, 2048, 2048, 2048, 876].forEach((value, channel) => {
      mcu.adc.channelValues[channel] = value;
    });

    // ── Patch PIO to use synchronous stepping instead of setTimeout ──
    // rp2040js PIO uses setTimeout(() => this.run(), 0) which deadlocks
    // when the CPU busy-waits for PIO FIFO space (e.g. pio_sm_put_blocking).
    // We step PIO synchronously in the execute loop instead.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const pio of (mcu as any).pio) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      pio.run = function (this: any) {
        if (this.runTimer) {
          clearTimeout(this.runTimer);
          this.runTimer = null;
        }
        // No-op: execute loop calls pio.step() synchronously
      };
    }

    onRestart(mcu, (cause) => {
      if (this.rp2040 === mcu) this.restartDue ??= { cause, release: this.holdGuest() };
    });
    return mcu;
  }

  /** Switch the board on with `mcu`: what was on the pads and on the chip's clock went with the last run. */
  private powerOn(mcu: RP2040): void {
    this.restartDue?.release();
    this.restartDue = null;
    this.outside.clear();
    this.busHeldLow.clear();
    this.partTimers.clear();
    this.wireChip(mcu);
  }

  /**
   * The program restarted its chip (rp2040Restart.ts). Another one takes its
   * place, between two instructions, and runs on in the same run. The rest of
   * the board does not start over: its time goes on, with what is set for a
   * moment of it, and so do the parts and the levels they give the pads.
   */
  private restartChip(): void {
    const last = this.rp2040!;
    const { cause, release } = this.restartDue!;
    this.restartDue = null;
    const next = this.newChip();
    carryOver(last, next, cause);
    // The voltages at the pads are not the chip's either.
    Object.assign(next.adc, { channelValues: last.adc.channelValues });

    // Every pad is let go of, as the pin manager has it after a reset: whoever
    // follows a pad event by event has to end up with the same.
    const cycle = this.getCurrentCycles();
    for (const { index } of last.gpio) this.pinManager.reportPad(index, 'z', 0, cycle);
    this.wireChip(next, true);
    for (const { index } of last.gpio) {
      // Told to the scope whatever it was told last: a controller may have drawn on the pad since.
      this.externalScope.forget(index);
      const level = this.outside.get(index);
      if (level !== undefined) this.putPad(index, level);
      else this.externalScope.emit(this.padScope, index, false);
    }
    for (const timer of this.partTimers) this.armPartTimer(timer);
    // The run's files are the store's: the new radio opens the network with its first frame.
    if (this.micropythonMode) this.pioPeripheral?.onSimulationStart?.([]);
    // The circuit still has the pads as the program drove them.
    requestElectricalResolve();

    release();
    if (this.holds > 0) return;
    // The page has its turn first: a program may restart for ever.
    this.owed = this.restOfFrame;
    this.restOfFrame = 0;
  }

  /**
   * Put `mcu` on the board: its controllers at the ports, its console and its
   * pads. Every path that makes a chip ends here. `runsOn`: in the run of the
   * chip before.
   */
  private wireChip(mcu: RP2040, runsOn = false): void {
    this.rp2040 = mcu;
    this.anchorCycles();
    this.pioStepAccum = 0;
    this.idleDetector.reset();

    if (this.micropythonMode) {
      // The REPL is a USB device endpoint: no wire, no baud, the terminal's setting is
      // discarded here exactly as it is on the real board.
      this.onBaudRateChange?.(0, USB_CDC_LINK);
    } else {
      // ── UART0 (default Serial port for Arduino-Pico) ───────────────
      // The line it clocks goes to the monitor: Serial.begin(9600) on the Pico is
      // a real PL011 divisor, and a terminal at 115200 really decodes garbage.
      // arduino-pico parks clk_peri on the 48 MHz USB PLL at boot
      // (set_sys_clock_khz). The engine follows CLK_PERI_CTRL itself and
      // re-reports a programmed divisor's rate through onBaudRateChange, the
      // slot watchRpUartLine takes: the line is republished from there.
      watchRpUartLine(mcu.uart[0], (link) => this.onBaudRateChange?.(link.baud, link));
    }
    // ── The USB CDC port: the REPL, or `Serial` of a firmware built for the hardware ──
    this.attachUsbConsole();

    // A device the fabric bound before this SoC existed is still on the same
    // ports, so it hears this SoC from its first frame.
    this.wireUart(mcu);
    this.wireI2C(0);
    this.wireI2C(1);
    this.wireSpi(mcu);
    // The driver of the radio is MicroPython's. With the hooks on, no FIFO of the
    // PIO is ever full, which the strip of a compiled sketch would feel.
    if (this.micropythonMode) this.powerCyclePioPeripheral();

    this.setupGpioListeners();
    this.busMcuReset(runsOn);
  }

  /**
   * Point a freshly built SoC's UARTs at the ports. Called by every path that
   * creates an RP2040, so the port bound before is the one the new SoC
   * shifts into. A new SoC starts with a quiet line: whatever the previous
   * run never read is gone with it (the old SoC's alarms went with its
   * clock), and a byte that finds the receive FIFO full waits for the guest
   * to pull one out of UARTDR.
   */
  private wireUart(mcu: RP2040): void {
    for (const unit of [0, 1] as const) {
      this.uartInbox[unit].length = 0;
      this.uartWire[unit] = null;
      const uart = mcu.uart[unit];
      wireTransmitInterrupt(mcu, uart);
      uart.onByte = (value: number) => this.uartTransmitted(mcu, unit, value);
      const read = uart.readUint32.bind(uart);
      uart.readUint32 = (offset: number): number => {
        const value = read(offset);
        if (offset === UARTDR && this.rp2040 === mcu) this.pumpUart(unit);
        return value;
      };
    }
  }

  /**
   * A UART shifted a byte out. The fabric hears every controller; the
   * console hears UART0 while UART0 is the console (an Arduino sketch's
   * Serial); the scope sees the frame on the TX pad of whichever it was.
   */
  private uartTransmitted(mcu: RP2040, unit: 0 | 1, value: number): void {
    // A controller of a SoC that has been replaced reaches nobody.
    if (mcu !== this.rp2040) return;
    const byte = value & 0xff;
    this.uartPorts[unit].handler?.(byte);
    if (this.onSerialData && (unit === 1 || !this.micropythonMode)) {
      this.onSerialData(String.fromCharCode(byte), unit);
    }
    this.uartScopes[unit].frame(byte);
  }

  /**
   * Where UART `unit` is routed now: every pad whose funcsel is F2 on that
   * controller. Serial1 and Serial2 are told apart by this alone, and a
   * sketch that moves one (setTX/setRX, machine.UART with pins) moves the
   * fabric's wire with it.
   */
  private refreshUartRouting(unit: 0 | 1): void {
    const mcu = this.rp2040;
    const r: UartRouting = {};
    if (mcu) {
      for (let g = 0; g < mcu.gpio.length; g++) {
        if ((((g + 4) >> 3) & 1) !== unit || mcu.gpio[g].functionSelect !== FUNCSEL_UART) continue;
        const signal = UART_PAD_SIGNAL[g & 3];
        // The fabric follows TX and RX; two pads on one signal are one wire
        // to the controller, and the lowest stands for it, as for SPI.
        if ((signal === 'tx' || signal === 'rx') && r[signal] === undefined) r[signal] = g;
      }
    }
    const key = `${r.tx}|${r.rx}`;
    if (key === this.uartRoutingKey[unit]) return;
    this.uartRouting[unit] = r;
    this.uartRoutingKey[unit] = key;
    this.uartPorts[unit].routingChanged?.();
  }

  /** A byte for the UART's receiver: onto the wire, behind whatever is already on it. */
  private queueUartByte(unit: 0 | 1, byte: number): void {
    if (!this.rp2040) return;
    this.uartInbox[unit].push(byte);
    this.pumpUart(unit);
  }

  /**
   * Start the next byte of the inbox down the wire, unless one is on it: it
   * lands (feedByte) one character time later and starts the one after. A
   * UART the guest has not opened, or has not given a rate, has no character
   * time yet; the byte waits, and the frame loop asks again. A byte that
   * lands on a full FIFO waits too, for the read that makes room.
   */
  private pumpUart(unit: 0 | 1): void {
    const mcu = this.rp2040;
    if (!mcu || this.uartWire[unit] || this.uartInbox[unit].length === 0) return;
    const uart = mcu.uart[unit];
    const charNanos = this.uartCharNanos(uart);
    if (charNanos === null || this.uartRxFull(uart)) return;
    const alarm = mcu.clock.createAlarm(() => {
      this.uartWire[unit] = null;
      if (this.rp2040 !== mcu) return;
      const next = this.uartInbox[unit][0];
      if (next === undefined || this.uartRxFull(uart)) return;
      this.uartInbox[unit].shift();
      uart.feedByte(next);
      this.pumpUart(unit);
    });
    this.uartWire[unit] = alarm;
    alarm.schedule(charNanos);
  }

  /** One character on the wire, in guest nanoseconds, from the PL011's line settings; null until it has some. */
  private uartCharNanos(uart: RpUart): number | null {
    if (!uart.enabled) return null;
    const link = rpUartLink(uart as unknown as RpUartLike);
    if (!link) return null;
    const bits = 1 + link.dataBits + (link.parity === 'none' ? 0 : 1) + link.stopBits;
    return Math.ceil((bits * 1e9) / link.baud);
  }

  /** The PL011 model reports a full receive FIFO through UARTFR. */
  private uartRxFull(uart: RpUart): boolean {
    return (uart.flags & UARTFR_RXFF) !== 0;
  }

  private wireI2C(bus: 0 | 1): void {
    if (!this.rp2040) return;
    const i2c: RPI2C = this.rp2040.i2c[bus];
    // Swap in the real RPI2C peripheral and route its per-callback
    // events into the existing bus manager.  Any devices + bridges
    // registered before the firmware loaded are preserved.
    const busManager = this.i2cBuses[bus];
    busManager.attachMaster(i2c);
    wireRpI2cToBus(i2c, busManager);
    levelTxEmpty(i2c);
  }

  /**
   * The fabric's driveInput: a bus target pulling a pad low or letting it go.
   * Remembered while it is low, so the pad's pull does not overwrite it.
   */
  private busDriveInput(pin: number, level: boolean): void {
    if (level) this.busHeldLow.delete(pin);
    else this.busHeldLow.add(pin);
    this.setPinState(pin, level);
  }

  /** The radio has this pad. Its driver is MicroPython's: a compiled program has all the pads to itself. */
  private isRadioPad(pin: number): boolean {
    return this.micropythonMode && this.pioPeripheral !== null && PIO_PERIPHERAL_PINS.has(pin);
  }

  private setupGpioListeners(): void {
    this.gpioUnsubscribers.forEach((fn) => fn());
    this.gpioUnsubscribers = [];
    this.driven = 0;

    if (!this.rp2040) return;

    for (let gpioIdx = 0; gpioIdx < 30; gpioIdx++) {
      const pin = gpioIdx;
      const gpio = this.rp2040.gpio[gpioIdx];
      if (!gpio) continue;

      const unsub = gpio.addListener((state: GPIOPinState, before: GPIOPinState) => {
        if (gpio.functionSelect === FUNCSEL_SIO) this.padMoves++;
        // rp2040js reports the pin's MODE here, not its external value: Low/High
        // mean the MCU is driving the pad (outputEnable), while Input/
        // InputPullUp/InputPullDown/InputBusKeeper mean it's a high-Z input
        // whose pad pull config is encoded in the state. The listener only fires
        // on a mode/pull change (an external value change via setInputValue does
        // not alter `value` for an input pin), so we can split cleanly.
        if (state >= GPIOPinState.Input) {
          this.driven &= ~(1 << pin);
          // Pins that belong to an attached PIO peripheral are NOT canvas pins.
          // WL_HOST_WAKE (GPIO24) is driven by attachPioPeripheral() with
          // setInputValue() from hostWakeLevel(); seeding a pull level here
          // overwrites it the moment the CYW43 driver configures the pad as an
          // input. The host then stops polling the chip, no association event is
          // ever delivered, and the sketch sits forever at status=1 (CONNECTING)
          // while `active()` still reads True. Leave them to the peripheral.
          if (this.isRadioPad(pin)) return;
          // INPUT pin. Surface the internal pull so NetlistBuilder stamps the
          // weak resistor; the actual logic level is injected from the SPICE
          // solve by connectDigitalInputsToMcu. It is no output of the MCU, not
          // any more if it was one, or the connector would skip it.
          const pull =
            state === GPIOPinState.InputPullUp ? 1 : state === GPIOPinState.InputPullDown ? 2 : 0;
          this.pinManager.setPinPull(pin, pull);
          this.pinManager.setPinDirection(pin, 0);
          // Seed the idle level the pull alone would produce (rp2040js does not
          // auto-apply the pad pull to the readable input register), or the
          // circuit's where it holds the pad whatever the pull (seedPull). The
          // connector overrides this whenever the pin's net is actually sourced
          // (rail / button / divider); an unwired pulled input keeps this level.
          // Into the input register and to the scope, which has to see this
          // baseline too, or a channel probed on a pulled input stays empty
          // until something in the circuit moves it. Not through setPinState:
          // that door now puts a level on the wire's channel as well, and a
          // pad's pull is not a level a part put there (the RP2350 and XIAO
          // seed the register alone; the pull reaches the fabric through the
          // pad channel below). Routed through the door, the pull-down the
          // core enables when a sketch first touches a pin read as a chip
          // select on the wire for the instant before pinMode(OUTPUT).
          //
          // Except under a bus target holding the line low: a weak pull-up
          // loses to it, as on the wire. Without this the master letting SDA
          // go for the ACK slot erased the ACK it was about to read.
          if (this.busHeldLow.has(pin)) this.seedInputLevel(pin, false);
          else if (pull !== 0) this.seedInputLevel(pin, seedPull(this, pin, pull === 1));
          else if (before < GPIOPinState.Input) {
            // Not what the program wrote last, except under a bus keeper.
            const kept = state === GPIOPinState.InputBusKeeper && rpPadLevel(gpio);
            this.seedInputLevel(pin, this.outside.get(pin) ?? kept);
          }
          requestElectricalResolve();
          // The pad was RELEASED. This is the event the level channel above
          // cannot carry (no level moved, so `triggerPinChange` must stay
          // silent, or every LED on a pin that goes input would flip), and it
          // is exactly what a single-wire sensor waits for: a DHT22's start
          // signal ends with pinMode(INPUT_PULLUP). It reaches the line
          // contract through the pad channel, which reports drive, not level.
          this.pinManager.reportPad(pin, 'z', pull, this.getCurrentCycles());
          return;
        }
        this.driven |= 1 << pin;
        if (!this.isRadioPad(pin)) this.readDriven(pin, gpio);
        const isHigh = state === GPIOPinState.High;
        this.pinManager.reportPad(pin, isHigh ? 'high' : 'low', 0, this.getCurrentCycles());
        this.pinManager.triggerPinChange(pin, isHigh, 'mcu');
        this.pinManager.setPinDirection(pin, 1);
        // The core owns the pad now, so the external door's memory of this pin
        // is stale (see externalPinScope).
        this.externalScope.forget(pin);
        if (this.onPinChangeWithTime) this.padScope(pin, isHigh, this.clockMs());
      });
      this.gpioUnsubscribers.push(unsub);
    }
  }

  // ── Public API ───────────────────────────────────────────────────────────

  /** Holds on the guest (holdGuest): while any is on, no cycle runs. */
  private holds = 0;

  /**
   * Stop the guest where it is until the returned release is called: a frame
   * runs no cycle, so the guest's clock stands still, and a frame that is
   * under way ends after the instruction that asked. An ADC hook holds its
   * guest at a conversion whose input is still being solved
   * (edgeSolveHold.ts, velxio/velxio-prod#299).
   */
  holdGuest(): () => void {
    this.holds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds--;
    };
  }

  /** True while a hold is on (holdGuest). */
  get guestHeld(): boolean {
    return this.holds > 0;
  }

  // ── What the program reads through the circuit (readBack/) ─────────────────

  /** None while no pin of this board reaches another one through the circuit. */
  private readBack: PageReadBack | null = null;
  /** The cycles that a hold left of a frame. */
  private restOfFrame = 0;

  seatReadBack(desk: ReadBackDesk): ReadBackSeat {
    this.readBack = new PageReadBack(this.pinManager, desk, {
      use: (pin) => rpPadUse(this.rp2040?.gpio[pin]),
      put: (pin, level, volts) => {
        const gpio = this.rp2040?.gpio[pin];
        if (!gpio) return;
        if (volts !== null && pin >= 26) {
          this.rp2040!.adc.channelValues[pin - 26] = Math.round(
            (Math.max(0, Math.min(3.3, volts)) / 3.3) * 4095,
          );
        }
        if (level === null || level === rpPadLevel(gpio)) return;
        // Another output may be stronger than the program's own.
        if (gpio.outputEnable) gpio.setInputValue(level);
        else this.putPad(pin, level);
      },
      hold: () => this.holdGuest(),
      resume: () => {
        if (this.running && this.holds === 0 && this.restOfFrame > 0)
          this.turn(() => this.runCycles(this.restOfFrame, TURN_WALL_MS));
      },
    });
    return this.readBack;
  }

  start(): void {
    if (this.running || !this.rp2040) {
      console.warn('[RP2040] Already running or not initialized');
      return;
    }

    this.running = true;
    this.lastTimestamp = 0;
    this.owed = 0;
    this.idleDetector.reset();
    console.log('[RP2040] Starting simulation at 125 MHz...');

    const execute = (timestamp: number) => {
      if (!this.running || !this.rp2040) return;

      // Derive this frame's cycle budget from the MEASURED wall-clock delta
      // (mirrors AVRSimulator) so the sim cannot silently run in slow motion
      // by assuming a perfect 60 fps. First frame falls back to one frame; the
      // upper clamp (paused/backgrounded tab) is applied in runFrameForTime.
      const deltaMs = this.lastTimestamp === 0 ? 1000 / FPS : timestamp - this.lastTimestamp;
      this.lastTimestamp = timestamp;

      this.animationFrame = requestAnimationFrame(execute);
      this.turn(() => this.runFrameForTime(deltaMs, TURN_WALL_MS));
    };

    this.animationFrame = requestAnimationFrame(execute);
  }

  /** The guest has the page's thread, and has it again after the page's own turn while something is left to do. */
  private turn(run: () => void): void {
    clearTimeout(this.rest);
    try {
      run();
    } catch (error) {
      console.error('[RP2040] Simulation error:', error);
      this.stop();
    }
    if (!this.running || this.owed === 0) return;
    this.rest = setTimeout(() => {
      if (this.running && this.holds === 0)
        this.turn(() => this.runCycles(this.owed, TURN_WALL_MS));
    }, 0);
  }

  /**
   * Run one frame's worth of simulation for `deltaMs` of wall-clock time.
   * Returns counters for tests. Keeps simulated time locked to wall-clock:
   * idle spins (busy-wait `delay()`) and WFI sleeps advance the clock instead
   * of executing every idle cycle, so timing stays correct even when the host
   * cannot emulate 125 MHz in real time. Exposed (not private) so the
   * real-time scheduler can be driven deterministically in tests without rAF.
   * The frame ends after `wallMs` of the page's time, done or not.
   */
  runFrameForTime(
    deltaMs: number,
    wallMs = Infinity,
  ): { cyclesAdvanced: number; instructionsExecuted: number } {
    // Guard against NaN/negative deltas and clamp the upper bound so a single
    // frame never simulates more than MAX_DELTA_MS of CPU time (a paused or
    // backgrounded tab must not trigger a multi-second catch-up burst).
    let dt = deltaMs > 0 ? deltaMs : 1000 / FPS;
    if (dt > MAX_DELTA_MS) dt = MAX_DELTA_MS;
    const due = Math.min(
      CYCLES_PER_MS * dt * this.speed + this.owed,
      CYCLES_PER_MS * MAX_DELTA_MS * this.speed,
    );
    return this.runCycles(Math.max(1, Math.floor(due)), wallMs);
  }

  private runCycles(
    cyclesTarget: number,
    wallMs: number,
  ): {
    cyclesAdvanced: number;
    instructionsExecuted: number;
  } {
    this.restOfFrame = 0;
    this.owed = 0;
    if (!this.rp2040 || this.holds > 0) return { cyclesAdvanced: 0, instructionsExecuted: 0 };
    // A byte that waited for the guest to open its UART goes now.
    this.pumpUart(0);
    this.pumpUart(1);
    const { core } = this.rp2040;
    const clock = (this.rp2040 as unknown as { clock?: SimClock }).clock ?? null;
    const pioDiv = this.getPIOClockDiv();
    // The levels of the inputs, and above them a count of the program's own moves.
    // Not the levels of the outputs: a wave of the PWM or the PIO is no reason to wake.
    const gpioSnapshot = () =>
      (this.rp2040!.gpioValues & ~this.driven) + (this.padMoves % 0x100000) * 2 ** 32;

    const until = performance.now() + wallMs;
    let turns = 0;
    let cyclesDone = 0;
    let instructionsExecuted = 0;
    while (cyclesDone < cyclesTarget && this.holds === 0) {
      if ((++turns & 1023) === 0 && performance.now() > until) {
        this.owed = cyclesTarget - cyclesDone;
        break;
      }
      if (core.waiting) {
        // CPU asleep (WFI/WFE): jump to the next timer alarm or level due on a
        // pin, but never past this frame's wall-clock budget, so a long sleep
        // advances at real time across frames rather than leaping ahead. With
        // neither, the frame's time passes all the same: a guest that waits
        // for a pin alone used to stop its own clock, so the level another
        // board had placed on that clock never came and it slept for good.
        if (!clock) {
          this.stepPIO();
          break;
        }
        const jumped = this.advanceClock(cyclesTarget - cyclesDone, pioDiv, clock);
        if (jumped <= 0 && core.waiting) break;
        cyclesDone += jumped;
      } else if (this.idleDetector.observe(core.PC, gpioSnapshot, core.registers)) {
        // Detected a side-effect-free busy-wait spin (e.g. delay()): advance
        // the clock over it instead of grinding every cycle. Capped at the
        // next alarm/scheduled pin change inside advanceClock, and to a slice
        // of the wait so far, so the firmware re-checks its deadline and the
        // wait ends within a slice of it (IDLE_SLICE_PART).
        //
        // This is a skip taken while the guest EXECUTES, so it is bound by the
        // line contract's floor as well as its fence: while a self-timed reply
        // is on a wire the guest may be measuring pulses by counting its own
        // iterations, and a skip between two edges makes every pulse count the
        // same (LineTimeline). The WFI branch above is exempt: a sleeping core
        // retires nothing. `skipBudget` is 0 while the floor holds; the frame
        // then executes the instruction it would have skipped.
        if (this.idleDetector.spin !== this.waitSpin) {
          this.waitSpin = this.idleDetector.spin;
          this.waitFrom = this.totalCycles;
        }
        const slice = Math.min(
          IDLE_SLICE_MAX_CYCLES,
          Math.max(IDLE_SLICE_MIN_CYCLES, Math.floor((this.totalCycles - this.waitFrom) / IDLE_SLICE_PART)),
        );
        const budget = this.lines
          ? this.lines.skipBudget(Math.min(cyclesTarget - cyclesDone, slice), this.totalCycles)
          : Math.min(cyclesTarget - cyclesDone, slice);
        const jumped = this.advanceClock(budget, pioDiv, clock);
        if (jumped <= 0) {
          cyclesDone += this.execOne(core, clock, pioDiv);
          instructionsExecuted++;
        } else {
          cyclesDone += jumped;
          // One more turn of the loop is all a wait needs to see its deadline.
          this.idleDetector.noteElided(1);
        }
      } else {
        cyclesDone += this.execOne(core, clock, pioDiv);
        instructionsExecuted++;
      }
      if (this.readBack?.due) this.readBack.settle();
    }
    if (this.holds > 0) this.restOfFrame = cyclesTarget - cyclesDone;
    // The Wire and SPI edges the clock reached this frame go to the scope
    // in one go; the ones drawn ahead of it wait (busScope.ts).
    this.releaseScopeEdges();
    if (this.restartDue) this.restartChip();
    return { cyclesAdvanced: cyclesDone, instructionsExecuted };
  }

  /**
   * Hand the scope the bus edges drawn so far (busScope.ts), reached by the
   * clock or not: the run stopped, or a caller that steps the CPU itself is
   * about to read the scope.
   */
  flushScopeEdges(): void {
    for (const scope of this.scopes) scope.flush();
  }

  /** Hand the scope the bus edges the clock has reached: once a frame. */
  releaseScopeEdges(): void {
    for (const scope of this.scopes) scope.release();
  }

  /**
   * The scope slot for a pad's own edges (the core driving it, the level the
   * circuit or a pull puts on it). The drawing of a bus on that pad gives
   * way first, so the scope gets the pad's samples in time order: arduino-pico
   * bit-bangs its address probes on the I2C pads while the drawing of the
   * transfer before is still ahead of the clock (busScope.ts).
   */
  private readonly padScope = (pin: number, state: boolean, timeMs: number): void => {
    const sink = this.onPinChangeWithTime;
    if (!sink) return;
    for (const scope of this.scopes) scope.padEdge(pin, timeMs);
    sink(pin, state, timeMs);
  };

  /** Execute one ARM instruction in the production loop, advancing the clock
   *  and stepping PIO. Returns the cycles it took. */
  private execOne(
    core: { executeInstruction(): number },
    clock: SimClock | null,
    pioDiv: number,
  ): number {
    const cycles: number = core.executeInstruction();
    if (clock) clock.tick(cycles * CYCLE_NANOS);
    this.totalCycles += cycles;
    this.pioStepAccum += cycles;
    while (this.pioStepAccum >= pioDiv) {
      this.pioStepAccum -= pioDiv;
      this.stepPIO();
    }
    this.flushScheduledPinChanges();
    return cycles;
  }

  /**
   * Advance the simulated clock by up to `budgetCycles` WITHOUT executing
   * instructions, stepping PIO at the PIO clock rate so GPIO timestamps stay
   * accurate. Never advances past the next timer alarm or the next scheduled
   * pin change (so those still fire at their exact simulated time), and stops
   * where something along the way (a chip's timer, a PIO edge) wakes a core
   * that was asleep. Returns the number of cycles actually advanced.
   */
  private advanceClock(budgetCycles: number, pioDiv: number, clock: SimClock | null): number {
    if (budgetCycles <= 0 || !clock) return 0;
    const core = this.rp2040?.core;
    const asleep = core?.waiting === true;
    // What is due by now goes first: a level another board placed on this
    // clock, or an alarm armed for this very instant. It may be what the guest
    // waits for, and then there is nothing to skip.
    let due = this.flushScheduledPinChanges();
    if (clock.nextAlarm && clock.nanosToNextAlarm <= 0) {
      clock.tick(0);
      due = true;
    }
    if (asleep ? !core!.waiting : due) return 0;
    const alarmNanos: number = clock.nanosToNextAlarm ?? 0;
    const alarmCycles = alarmNanos > 0 ? Math.ceil(alarmNanos / CYCLE_NANOS) : Infinity;
    const nextPin =
      this.scheduledPinChanges.length > 0
        ? this.scheduledPinChanges[0].cycle - this.totalCycles
        : Infinity;
    let jumped = Math.min(budgetCycles, alarmCycles, nextPin > 0 ? nextPin : Infinity);
    if (!Number.isFinite(jumped) || jumped <= 0) return 0;
    jumped = Math.ceil(jumped);

    // Both blocks stopped: nothing to step, and the skip is one tick.
    const pioSteps = this.pioRuns() ? Math.min(Math.floor(jumped / pioDiv), 50000) : 0;
    let done = 0;
    for (let i = 0; i < pioSteps; i++) {
      clock.tick(pioDiv * CYCLE_NANOS);
      done += pioDiv;
      this.stepPIO();
      const next = this.scheduledPinChanges[0];
      if ((asleep && !core!.waiting) || (next && next.cycle <= this.totalCycles + done)) {
        jumped = done; // the PIO woke the guest, or put a level on a pin for now
        break;
      }
    }
    if (jumped > done) clock.tick((jumped - done) * CYCLE_NANOS);
    this.totalCycles += jumped;
    this.flushScheduledPinChanges();
    return jumped;
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    clearTimeout(this.rest);
    if (this.animationFrame !== null) {
      cancelAnimationFrame(this.animationFrame);
      this.animationFrame = null;
    }
    this.lastTimestamp = 0;
    this.idleDetector.reset();
    this.flushScopeEdges();
    console.log('[RP2040] Simulation stopped');
  }

  reset(): void {
    this.stop();
    this.totalCycles = 0;
    this.anchorCycles();
    this.scheduledPinChanges = [];
    this.externalScope.reset();
    this.idleDetector.reset();
    if (this.rp2040 && this.flashCopy) {
      const mcu = this.newChip();
      // In MicroPython mode, the full flash snapshot (UF2 + LittleFS)
      mcu.flash.set(this.flashCopy);
      this.powerOn(mcu);
      console.log('[RP2040] CPU reset');
    }
    // After that: it is the new chip that finds the lines of the sensors at rest.
    this.lines?.reset();
  }

  isRunning(): boolean {
    return this.running;
  }

  setSpeed(speed: number): void {
    this.speed = Math.max(0.1, Math.min(10.0, speed));
  }

  getSpeed(): number {
    return this.speed;
  }

  /** The guest clock every scope sample of this board is stamped on, in ms. */
  scopeClockMs(): number {
    return this.clockMs();
  }

  /** Guest time in ms, the base every digital scope sample on this board uses. */
  private clockMs(): number {
    return Math.max(0, this.getCurrentNanos()) / 1_000_000;
  }

  /** The rate the core is run at, in cycles per guest second (not the guest's clk_sys). */
  getClockHz(): number {
    return F_CPU;
  }

  /** Line the cycle counter up with the clock of the SoC it counts for from now on. */
  private anchorCycles(): void {
    this.cycleZeroNanos = (this.rp2040?.clock?.nanos ?? 0) - this.totalCycles * CYCLE_NANOS;
  }

  /**
   * Total CPU cycles since the last reset: the engine's clock, in cycles. The
   * counter the frame loop keeps is behind it inside a tick (an alarm's
   * callback, a PIO step of a skip), by as much as the skip is long.
   */
  getCurrentCycles(): number {
    const nanos = this.rp2040?.clock?.nanos;
    if (typeof nanos !== 'number') return this.totalCycles;
    return Math.max(this.totalCycles, Math.floor((nanos - this.cycleZeroNanos) / CYCLE_NANOS));
  }

  /**
   * Simulated time in NANOSECONDS since the last reset, or -1 before the chip
   * exists. The engine's clock starts over with every chip, this does not.
   *
   * A CPU cycle count is the wrong ruler for anything a PERIPHERAL emits. The
   * PIO runs off its own divider and steps between instructions, so several
   * PIO edges can land inside one CPU cycle and read back as simultaneous —
   * which is what made a WS2812 driven from PIO (every RP2040 NeoPixel, see
   * Adafruit_Neopixel_RP2.cpp) decode as zero-width pulses. rp2040js advances
   * this clock per instruction in execOne, before stepPIO, so it separates
   * edges the cycle counter cannot.
   */
  getCurrentNanos(): number {
    const nanos = this.rp2040?.clock?.nanos;
    return typeof nanos === 'number' ? nanos - this.cycleZeroNanos : -1;
  }

  /**
   * Schedule a GPIO pin state change at a specific future cycle count.
   * Enables cycle-accurate protocol simulation (e.g. HC-SR04 echo timing).
   */
  schedulePinChange(pin: number, state: boolean, atCycle: number): void {
    let i = this.scheduledPinChanges.length;
    while (i > 0 && this.scheduledPinChanges[i - 1].cycle > atCycle) i--;
    this.scheduledPinChanges.splice(i, 0, { cycle: atCycle, pin, state });
  }

  /** Get the PIO clock divider from the first enabled state machine. */
  private getPIOClockDiv(): number {
    if (!this.rp2040) return 64;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const pio of (this.rp2040 as any).pio) {
      if (pio.stopped) continue;
      for (const m of pio.machines) {
        if (m.enabled) {
          return Math.max(1, m.clockDivInt || 1);
        }
      }
    }
    return 64; // default
  }

  /** A PIO block has a state machine running. */
  private pioRuns(): boolean {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pio = (this.rp2040 as any)?.pio;
    return (pio?.[0] && !pio[0].stopped) || (pio?.[1] && !pio[1].stopped) || false;
  }

  /** Step PIO state machines synchronously (prevents setTimeout deadlock). */
  private stepPIO(): void {
    if (!this.rp2040) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const pio = (this.rp2040 as any).pio;
    if (pio[0] && !pio[0].stopped) pio[0].step();
    if (pio[1] && !pio[1].stopped) pio[1].step();
  }

  /** Put the levels due by now on their pins; true if there was any. */
  private flushScheduledPinChanges(): boolean {
    if (this.scheduledPinChanges.length === 0) return false;
    let any = false;
    while (
      this.scheduledPinChanges.length > 0 &&
      this.scheduledPinChanges[0].cycle <= this.totalCycles
    ) {
      const { pin, state } = this.scheduledPinChanges.shift()!;
      this.setPinState(pin, state);
      any = true;
    }
    return any;
  }

  /** The level a released pad's own pull produces: the input register and
   *  the scope, never the wire's level channel (see the pad listener). */
  private seedInputLevel(pin: number, level: boolean): void {
    const gpio = this.rp2040?.gpio[pin];
    if (!gpio || this.readBack?.serves(pin)) return;
    setPadLevel(gpio, level);
    this.externalScope.emit(this.padScope, pin, level);
  }

  /**
   * A pad that the program drives reads as it is driven (RP2040 datasheet
   * 2.19): GPIO_IN, a pin interrupt, the PIO. Unless a device of an open-drain
   * bus keeps the line low. rp2040js only knows the level it was given last
   * (velxio/velxio-prod#634).
   */
  private readDriven(pin: number, gpio: RP2040['gpio'][number]): void {
    setPadLevel(gpio, gpio.outputValue && !this.busHeldLow.has(pin));
  }

  /**
   * Drive a GPIO pin externally (e.g. from a button or slider).
   * GPIO n = Arduino D(n) for Raspberry Pi Pico.
   */
  setPinState(arduinoPin: number, state: boolean): void {
    if (this.readBack?.serves(arduinoPin)) return;
    this.outside.set(arduinoPin, state);
    this.putPad(arduinoPin, state);
  }

  private putPad(arduinoPin: number, state: boolean): void {
    if (!this.rp2040) return;
    const gpio = this.rp2040.gpio[arduinoPin];
    if (!gpio) return;
    // A pad the core drives does not take the injected value.
    if (gpio.outputEnable) {
      this.readDriven(arduinoPin, gpio);
      return;
    }
    setPadLevel(gpio, state);
    // The wire's level channel hears it too: the PinManager's level is what
    // a chip watching this pin reads (vx_pin_read, vx_pin_watch), and
    // setInputValue moves only the pad's input register. Without this line
    // a custom chip on a pin a tilt switch drives saw nothing on the Pico
    // while the sketch's digitalRead saw every edge (finding
    // chip-board-pin-read-blind-to-other-parts, closed on the AVR first).
    this.pinManager.triggerPinChange(arduinoPin, state, 'external');
    // Report it to the scope here or nowhere: setInputValue notifies no
    // listener, and for an input pin the listener's state is the pad's PULL
    // rather than its level (see externalPinScope).
    this.externalScope.emit(this.padScope, arduinoPin, state);
  }

  /**
   * Nothing outside drives the pad any more (its wire was deleted): it goes
   * back to its own pull, and with none (or both, a bus keeper) stays where it
   * was. Not under a bus target holding the line low, which outlives the
   * solve. Asked for by connectDigitalInputsToMcu.
   */
  releasePinState(pin: number): void {
    const gpio = this.rp2040?.gpio[pin];
    if (!gpio || this.busHeldLow.has(pin)) return;
    if (gpio.outputEnable) this.readDriven(pin, gpio);
    else if (gpio.pullupEnabled !== gpio.pulldownEnabled) {
      this.setPinState(pin, gpio.pullupEnabled);
    }
    this.outside.delete(pin);
  }

  /**
   * Type into the console. In MicroPython mode that is the USB CDC port
   * alone. On a compiled firmware it is UART0 RX and, once the guest has
   * opened its USB CDC port, that port too: which of the two the sketch's
   * `Serial` is depends on how it was built, and a monitor has one input
   * line. A UART byte goes down the wire at the line's rate, so a pasted
   * line is not cut at 32 bytes.
   */
  serialWrite(text: string): void {
    if (!this.rp2040) return;
    if (this.micropythonMode && this.usbCDC) {
      for (let i = 0; i < text.length; i++) {
        this.usbCDC.sendSerialByte(text.charCodeAt(i));
      }
      return;
    }
    for (let i = 0; i < text.length; i++) this.queueUartByte(0, text.charCodeAt(i) & 0xff);
    if (this.usbCDC && this.usbConsoleOpen) {
      for (let i = 0; i < text.length; i++) this.usbCDC.sendSerialByte(text.charCodeAt(i) & 0xff);
    }
  }

  /**
   * Feed bytes into a hardware UART's RX from an external part (GPS module,
   * a wired peer board via Interconnect, …). Uniform seam across simulators
   * (`sim.feedUart(uart, data)`) — Interconnect already probes for it.
   *
   * RP2040 has two PL011 UARTs: uart 0 = Serial1 (GP0/GP1 on the Earle
   * Philhower core), uart 1 = Serial2 (GP8/GP9 by default). Unlike
   * `serialWrite`, this always targets the hardware UART — never the USB
   * CDC console — so it works the same in Arduino and MicroPython modes.
   *
   * @returns true when the bytes were delivered.
   */
  feedUart(uart: number, data: string): boolean {
    if (!this.rp2040 || (uart !== 0 && uart !== 1)) return false;
    for (let i = 0; i < data.length; i++) this.queueUartByte(uart, data.charCodeAt(i) & 0xff);
    return true;
  }

  /**
   * Execute one ARM instruction synchronously and return the number
   * of CPU cycles it took.  Mirrors `AVRSimulator.step()` for tests
   * that need deterministic single-stepping outside the
   * `requestAnimationFrame` loop used in production.  No-op if the
   * firmware has not been loaded.
   *
   * Does NOT advance PIO or fire scheduled pin changes — for those
   * use the production `start()` loop or call `stepCycles(n)`.
   */
  step(): number {
    if (!this.rp2040) return 0;
    const core = this.rp2040.core;
    const clock = this.rp2040.clock;
    if (core.waiting) {
      // CPU is in WFE/WFI — advance clock to the next alarm so an
      // interrupt can wake it.  Without this, single-stepping a
      // waiting CPU spins indefinitely.
      // Whole cycles, so the counter and the engine's clock stay in step.
      const jump = Math.max(1, Math.ceil((clock?.nanosToNextAlarm ?? 0) / CYCLE_NANOS));
      if (clock) clock.tick(jump * CYCLE_NANOS);
      this.totalCycles += jump;
      if (this.restartDue) this.restartChip();
      return jump;
    }
    const cycles: number = core.executeInstruction();
    if (clock) clock.tick(cycles * CYCLE_NANOS);
    this.totalCycles += cycles;
    if (this.readBack?.due) this.readBack.settle();
    if (this.restartDue) this.restartChip();
    return cycles;
  }

  /**
   * Drive the CPU forward by approximately `targetCycles` cycles,
   * synchronously.  Useful for test harnesses that want bounded,
   * deterministic execution without depending on
   * `requestAnimationFrame`.  Returns the actual number of cycles
   * consumed (may exceed targetCycles by at most the cost of one
   * instruction).
   */
  stepCycles(targetCycles: number): number {
    let consumed = 0;
    while (consumed < targetCycles) {
      const c = this.step();
      if (c === 0) break; // firmware not loaded
      consumed += c;
    }
    return consumed;
  }

  /**
   * Set ADC channel value (0-4095 for 12-bit).
   * Channels 0-3 = GPIO26-29, channel 4 = internal temperature sensor.
   */
  setADCValue(channel: number, value: number): void {
    if (!this.rp2040) return;
    if (channel >= 0 && channel < 5) {
      this.rp2040.adc.channelValues[channel] = Math.max(0, Math.min(4095, value));
    }
  }

  /** Nothing feeds this ADC pad any more: back to the middle of the range, where a new chip starts. */
  clearAdcVoltage(pin: number): void {
    if (pin >= 26 && pin <= 29) this.setADCValue(pin - 26, 2048);
  }

  // ── Generic sensor registration (board-agnostic API) ──────────────────────
  // ── Line-owning sensors (simulation/line) ─────────────────────────────────
  // The models run here on this CPU's own cycle counter. Two mechanisms here
  // advance time without executing — the WFI alarm skip and the idle-spin
  // elision — and both go through advanceClock, which clamps on the next
  // scheduled edge (the fence); the elision also asks the hub for its budget
  // (the floor). See LineTimeline for the rule.

  lineSupport(): LineSupport {
    return { mode: 'local' };
  }

  lineHub(): LineSensorHub {
    if (!this.lines) {
      const port: LineHostPort = {
        now: () => this.getCurrentCycles(),
        clockHz: () => this.getClockHz(),
        scheduleEdge: (pin, level, atCycle) => this.schedulePinChange(pin, level, atCycle),
        onPad: (pin, cb) => this.pinManager.onPadChange(pin, cb),
        // rp2040js does not model a host-owned pad: setInputValue is the
        // input register, and a released line on its pull reads the pull's
        // level. Seeding it is the rest, for a driven and a released pad alike.
        restPad: (pin, level) => this.setPinState(pin, level),
      };
      this.lines = new LineSensorHub(port);
    }
    return this.lines;
  }

  // RP2040 handles all sensor protocols locally via schedulePinChange,
  // so these return false / no-op — the sensor runs its own frontend logic.

  /** Pads a hosted line model drives itself — the SPICE-threshold connector
   *  asks before pushing a solved level into the guest (connectDigitalInputsToMcu). */
  ownsPin(pin: number): boolean {
    return this.lines?.ownsPin(pin) ?? false;
  }

  registerSensor(_type: string, _pin: number, _props: Record<string, unknown>): boolean {
    return false;
  }
  updateSensor(_pin: number, _props: Record<string, unknown>): void {}
  unregisterSensor(_pin: number): void {}
}
