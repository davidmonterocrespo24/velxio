/**
 * Software UART: a serial line on plain GPIOs (SoftwareSerial, a bit-banged
 * TX, a MicroPython loop wiggling a pin) followed on the guest's clock
 * (DESIGN 5.3). One endpoint model then works on Serial1 and on
 * SoftwareSerial alike, as the module on a real board does.
 *
 * Two directions, two objects:
 *  - the DECODER watches a pin the MCU drives as an output and turns its
 *    edges, timestamped with the guest's cycle counter, into bytes at the
 *    listener's rate (the codec is uartFrame.ts);
 *  - the EMITTER puts a byte an endpoint transmits on a pin the MCU reads
 *    as an input, as edges scheduled at exact guest instants.
 *
 * Guest time throughout, never the wall clock: an engine under load runs a
 * fraction of real time, and a bit measured in wall time is nowhere near a
 * bit to the sketch. A chip that restarts by itself (esp_restart, a deep-sleep
 * wake) starts its cycle counter over and tells nobody, and what was scheduled
 * on it is gone: a count below one seen before is such a restart, for both.
 */

import type { BoardPins, GuestClock } from './types';
import {
  DEFAULT_UART_FRAME,
  frameBitCount,
  frameTransitions,
  UartBitDecoder,
  type UartByteSink,
  type UartFrameSpec,
  type UartLine,
} from './uartFrame';

export class SoftUartDecoder {
  /**
   * Edges before this guest instant are not the MCU's: the net's own emitter
   * holds the wire (its input edges come back as pin changes on engines that
   * echo an injected input). Installed by the fabric when the pin has both.
   */
  mutedUntil: () => number = () => 0;
  /** The pin is high again after a break, `seconds` of it (UartBitDecoder.onBreak). */
  onBreak: ((seconds: number) => void) | null = null;
  private readonly dec: UartBitDecoder;
  private cancel: (() => void) | null = null;
  private armedAt: number | null = null;
  /** Guest cycle of the last edge. */
  private lastEdge = 0;
  private readonly offs: Array<() => void> = [];
  private readonly pins: BoardPins;
  private readonly clock: GuestClock;
  readonly pin: number;
  /** How the receiver listens now: a program sets its UART up, and again. Null: it does not. */
  private readonly rate: () => UartLine | null;

  constructor(
    pins: BoardPins,
    clock: GuestClock,
    pin: number,
    rate: () => UartLine | null,
    sink: UartByteSink,
  ) {
    this.pins = pins;
    this.clock = clock;
    this.pin = pin;
    this.rate = rate;
    this.dec = new UartBitDecoder(DEFAULT_UART_FRAME, 0, sink, this.line());
    this.dec.onBreak = (low) => this.onBreak?.(low / this.clock.clockHz());
    // What another board or a part puts on the pin is its to be read, on its own pin.
    this.offs.push(
      pins.onPinChange(pin, (_pin, _level, source) => source !== 'external' && this.onChange()),
    );
    if (pins.onPadChange) this.offs.push(pins.onPadChange(pin, () => this.onChange()));
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.offs.length = 0;
    this.disarm();
  }

  /** The MCU was reset: whatever frame was open is gone. */
  restart(): void {
    this.forget(this.line());
  }

  private forget(level: boolean): void {
    this.disarm();
    this.dec.reset(level);
  }

  /**
   * The level the MCU puts on the wire: its pad drive when the engine
   * reports one (a released pad is the idle line, not a bit), its latch
   * otherwise. A never-written pin is idle.
   */
  private line(): boolean {
    const pad = this.pins.peekPad?.(this.pin);
    if (pad) return pad.drive !== 'low';
    return this.pins.peekPinState(this.pin) ?? true;
  }

  /**
   * The bit time is taken again before every edge, in cycles of the guest's
   * clock NOW. The decoder is built when the engine binds, which on the ESP32
   * engines is before the app raises the CPU clock from the ROM rate, and on a
   * board between runs is with no clock at all; the frame that opens on this
   * edge is timed by the clock the guest is really running at.
   */
  private onChange(): void {
    const t = this.clock.now();
    // The line of a chip that has started over was idle until this edge.
    if (t < this.lastEdge) this.forget(true);
    this.lastEdge = t;
    if (t < this.mutedUntil()) return;
    const rate = this.rate();
    if (!rate) return this.restart();
    this.dec.retime(this.clock.clockHz() / rate.baud, rate.spec);
    this.dec.edge(t, this.line());
    this.arm();
  }

  /** Keep one timer at the open frame's deadline, on a whole cycle (a clock event takes integers). */
  private arm(): void {
    const at = this.dec.deadline === null ? null : Math.ceil(this.dec.deadline);
    if (at === this.armedAt) return;
    this.disarm();
    if (at === null) return;
    this.armedAt = at;
    this.cancel = this.clock.at(at, () => {
      this.cancel = null;
      this.armedAt = null;
      this.dec.finalize();
    });
  }

  private disarm(): void {
    this.cancel?.();
    this.cancel = null;
    this.armedAt = null;
  }
}

export class SoftUartEmitter {
  /** The last frame: the guest cycle it was put on the wire at, and the one the wire is free again at. */
  private last = { placed: 0, end: 0 };
  private readonly pins: BoardPins;
  private readonly clock: GuestClock;
  readonly pin: number;

  constructor(pins: BoardPins, clock: GuestClock, pin: number) {
    this.pins = pins;
    this.clock = clock;
    this.pin = pin;
  }

  /** Guest cycle the wire is busy until: the next frame starts no earlier. */
  get busyUntil(): number {
    return this.clock.now() < this.last.placed ? 0 : this.last.end;
  }

  /** Put the wire at its idle level now (a receiver waits for a falling edge). */
  rest(): void {
    this.pins.driveInput?.(this.pin, true);
  }

  /** One frame of `byte` at `baud`, right after whatever is already on the wire. */
  emit(byte: number, baud: number, spec: UartFrameSpec): void {
    const bit = this.clock.clockHz() / baud;
    this.put(
      frameTransitions(byte, spec).map((tr) => [tr.level, tr.slot * bit]),
      frameBitCount(spec) * bit,
    );
  }

  /** The line low for `seconds`, and high for a tenth of it at least: the bits a break ends with, before the next frame. */
  emitBreak(seconds: number): void {
    const low = this.clock.clockHz() * seconds;
    this.put(
      [
        [false, 0],
        [true, low],
      ],
      1.1 * low,
    );
  }

  /** `edges` from the moment the wire is free, which is theirs for `length` cycles. */
  private put(edges: Array<[level: boolean, after: number]>, length: number): void {
    const { clock, pin } = this;
    const placed = clock.now();
    const t0 = Math.max(placed, this.busyUntil);
    const end = t0 + length;
    this.last = { placed, end };
    const timed = edges.map(([level, after]) => [level, Math.round(t0 + after)] as const);
    if (clock.scheduleFrame) clock.scheduleFrame(pin, timed, Math.round(end));
    else for (const [level, at] of timed) clock.scheduleEdge(pin, level, at);
  }

  /** The MCU was reset: the engine dropped its scheduled edges, so does the wire. */
  reset(): void {
    this.last = { placed: 0, end: 0 };
    this.rest();
  }
}
