/**
 * Hardware I2C and SPI drawn on the oscilloscope (velxio/velxio-prod#160).
 *
 * avr8js and rp2040js simulate their TWI / I2C and SPI controllers a byte at a
 * time: a transfer is a register event, and no pin moves. Wire and SPI then
 * showed a flat line on SDA, SCL, SCK, MOSI and MISO while a bit-banged bus,
 * which toggles GPIOs, showed every bit. These synthesizers turn each step
 * the controller takes into the edges the pads would show, for the scope
 * ONLY: they go to the board's scope feed (`onPinChangeWithTime`), never to
 * the PinManager or the bus fabric, where a software-I2C decoder on the same
 * pads would read every byte a second time. A UART's TX is drawn the same way
 * (UartScopeSynth; the AVR, whose USARTs take the time of their frames, draws
 * its own in AVRSimulator.emitUartTxFrame).
 *
 * Timing. A step starts at the board clock or where the previous one ended,
 * whichever is later: the synthesizer keeps its own bus-busy cursor. On the
 * ATmega the controller already spends a step's bus time before it completes
 * (velxio/velxio-prod#159), so the cursor never runs ahead. On the RP2040
 * every step completes at once and the guest can queue transfers faster than
 * the wire carries them: the cursor runs ahead of the clock, and once it is
 * more than MAX_LEAD_MS ahead, the transfers that start then are left out of
 * the picture whole (an I2C transaction from START to STOP, an SPI frame)
 * until the clock catches up. What is drawn is a complete, correctly timed
 * transfer, unless a pad cuts it short (below).
 *
 * An engine that tells of a step once it is over on the wire (stm32js) says
 * so (`toldAtEnd`), and the step is drawn ending at the clock: drawn from it,
 * the last byte of a transfer was still going out after its chip select rose.
 * What a UART is given to send at once (a FIFO, or a model with no limit)
 * goes out one frame after the other, as any other step.
 *
 * Order. The scope stores each line's samples in the order it gets them, and
 * the pads' own edges (the GPIO path, the levels the circuit puts on a pad)
 * reach it at the board clock as they happen. So a drawn edge is handed over
 * only once the clock has reached it (release(), when the engine's frame
 * ends), never ahead of it but at a stop; and before a pad's own edge reaches
 * the scope, the engine tells the synthesizer that drew on that pad
 * (padEdge()), which hands over what it drew up to that moment and takes
 * back what it drew after. That happens on the RP2040 when arduino-pico
 * bit-bangs an address probe (a zero-length write, which its controller
 * cannot send) on the I2C pads while the transfer before is still being
 * drawn: that transfer is drawn cut short where the probe starts, and the
 * probe follows in order (velxio/velxio-prod#160).
 *
 * Cost. Nothing is built or read for a pin the scope does not watch, so a
 * sketch that streams Wire or SPI pays a lookup per step (the feed's `wants`,
 * a set it keeps per channel list). When the scope watches the bus, each
 * edge is one sample object, appended as it will be stored, and they are
 * handed over a run per pin in one store update: when the engine's frame
 * ends, so once a frame for a bus that is not saturated, and in between each
 * time FLUSH_EDGES more were drawn.
 *
 * I2C (NXP UM10204, sections 3.1.4 to 3.1.6): both lines idle HIGH; START is
 * SDA falling while SCL is HIGH, STOP is SDA rising while SCL is HIGH; data
 * changes only while SCL is LOW, MSB first; the ninth clock carries the ACK,
 * SDA LOW, or the NACK, SDA left HIGH. SPI: SCK idles at CPOL; with CPHA 0
 * the data is on the line half a period before the leading edge, with CPHA 1
 * it changes on the leading edge and is read on the trailing one.
 */

import type { I2cScopeTap } from './I2CBusManager';
import type { SpiControllerConfig } from './buses/types';

/** One sample of a line, as the scope stores a digital one (OscSample). */
export interface ScopeSample {
  timeMs: number;
  state: boolean;
  /** The volts of a pin an analog output of the chip drives (OscSample.volts). */
  volts?: number;
}

/** The samples drawn for one pin, in time order. */
export interface ScopeRun {
  pin: number;
  samples: ScopeSample[];
}

/**
 * The board's scope feed (useSimulatorStore's getOscilloscopeCallback): one
 * edge at a time, `wants` to ask whether a pin is on the scope at all, and
 * `runs` to hand many samples over in one store update, a run per pin. A
 * callback with `wants` and no `runs` gets every edge it wants one by one, in
 * time order. A callback without `wants` gets none: it is a part that listens
 * to the same slot for edges of its own (the RP2040 servo, ComplexParts.ts),
 * and drawing every Wire and SPI transfer for it cost a sketch that streams
 * I2C about 30 % more CPU with the scope closed.
 */
export type ScopeSink = ((pin: number, state: boolean, timeMs: number) => void) & {
  wants?: (pin: number) => boolean;
  runs?: (runs: readonly ScopeRun[]) => void;
};

/**
 * How far ahead of the board clock the bus-busy cursor may run before the
 * transfers that start are left out of the picture. 50 ms holds a whole
 * Adafruit_SSD1306 display() at 400 kHz (1 KiB, about 25 ms on the wire),
 * which an RP2040 queues in about a millisecond of its own time.
 */
export const MAX_LEAD_MS = 50;

/**
 * Samples a synthesizer draws, within a frame, before it hands the scope
 * those the clock has reached. The ones still ahead of the clock wait on (at
 * most MAX_LEAD_MS of drawing and the transfer that crosses it).
 */
export const FLUSH_EDGES = 4096;

/**
 * A line's level as the synthesizer last drew it, and the samples drawn on
 * it. `level` null: not known, because nothing was drawn on it since a reset
 * or since a step nobody looked at, or the pad moved by itself since. The next
 * step then draws every level it sets, so the trace never keeps a level the
 * scope did not get from here (the HIGH a pull-up seeded, the LOW SPI.begin()
 * left on MOSI).
 */
class Line {
  level: boolean | null = null;
  /**
   * The samples drawn that the scope has not been handed yet, oldest first,
   * in arrays of at most CHUNK_SAMPLES: a drawing that waits for the clock
   * stays in small arrays, and goes over without a copy.
   */
  chunks: ScopeSample[][] = [];
  /** The samples at the front of the first chunk the scope already has. */
  head = 0;
  /** The pin `chunks` were drawn for. */
  pendingPin = -1;
  /** The level of the last sample the scope was handed on this line. */
  handedLevel: boolean | null = null;
  /** When the pad last moved by itself: a step told at its end draws nothing before it. */
  movedMs = -Infinity;
  /** The pad the line is routed to now. */
  readonly pin: () => number | undefined;
  constructor(pin: () => number | undefined) {
    this.pin = pin;
  }
}

/**
 * Samples a line keeps in one array while they wait, and the most one run
 * hands the scope. A whole SSD1306 frame drawn ahead of the clock is tens of
 * thousands of samples: in one growing array, copied when it was handed
 * over, the drawing and the store took 1.9 times the CPU they took when
 * every 4096 samples went over at once; in arrays of this size, 1.4 times.
 */
export const CHUNK_SAMPLES = 2048;

/** The lines of one synthesizer, and the scope their samples go to. */
class Drawing {
  private sink: ScopeSink | null = null;
  /** Samples drawn that the scope has not been handed yet, on every line. */
  private count = 0;
  /** Samples drawn since settle() last handed some over. */
  private drawnSinceSettle = 0;
  private readonly lines: Line[];

  constructor(lines: Line[]) {
    this.lines = lines;
  }

  /** Draw `level` on `line` at `at`, for `sink`, if the scope watches the pin. */
  put(sink: ScopeSink, line: Line, pin: number, watched: boolean, at: number, level: boolean): void {
    if (!watched) {
      line.level = null;
      return;
    }
    if (line.level === level) return;
    line.level = level;
    if (at < line.movedMs) at = line.movedMs;
    if (this.sink !== sink || (line.chunks.length > 0 && line.pendingPin !== pin)) this.flush();
    this.sink = sink;
    line.pendingPin = pin;
    let last = line.chunks[line.chunks.length - 1];
    if (!last || last.length >= CHUNK_SAMPLES) {
      last = [];
      line.chunks.push(last);
    }
    last.push({ timeMs: at, state: level });
    this.count++;
    this.drawnSinceSettle++;
  }

  /** Samples drawn that the scope has not been handed yet. */
  get waiting(): boolean {
    return this.count > 0;
  }

  /** Put `line` back to `level` at `at` where the drawing left it at the other level. */
  restore(line: Line, at: number, level: boolean): void {
    if (this.sink && line.pendingPin >= 0 && line.level === !level) {
      this.put(this.sink, line, line.pendingPin, true, at, level);
    }
  }

  /**
   * Hand over what the clock (`nowMs`) has reached each time a batch's worth
   * more was drawn: counted from the last time, not from what waits, which a
   * drawing ahead of the clock keeps above a batch for a whole frame (one
   * store update per byte cost a Pico streaming SSD1306 frames 1.35 times
   * the CPU with the scope on SDA and SCL).
   */
  settle(nowMs: number): void {
    if (this.drawnSinceSettle < FLUSH_EDGES) return;
    this.drawnSinceSettle = 0;
    this.flush(nowMs);
  }

  /**
   * Hand the scope the samples drawn up to `uptoMs`, all of them by default,
   * in one update: a run per chunk, each pin's in time order. The rest wait
   * for a later call.
   */
  flush(uptoMs = Infinity): void {
    const sink = this.sink;
    if (!sink || this.count === 0) return;
    let runs: ScopeRun[] | null = null;
    for (const line of this.lines) {
      const chunks = line.chunks;
      while (chunks.length > 0) {
        const c = chunks[0]!;
        const from = line.head;
        let to = c[c.length - 1]!.timeMs <= uptoMs ? c.length : from;
        while (to < c.length && c[to]!.timeMs <= uptoMs) to++;
        if (to === from) break;
        (runs ??= []).push({ pin: line.pendingPin, samples: from === 0 && to === c.length ? c : c.slice(from, to) });
        line.handedLevel = c[to - 1]!.state;
        this.count -= to - from;
        if (to < c.length) {
          line.head = to;
          break;
        }
        chunks.shift();
        line.head = 0;
      }
    }
    if (!runs) return;
    if (sink.runs) {
      sink.runs(runs);
      return;
    }
    // One edge at a time, in time order across the lines. The sort is
    // stable: samples at one instant come line by line in the order the
    // lines were made (SCK before MOSI, which is the order a CPHA 1 frame
    // draws them in; I2C draws no two lines at one instant).
    const edges = runs.flatMap((r) => r.samples.map((x) => ({ pin: r.pin, ...x })));
    edges.sort((a, b) => a.timeMs - b.timeMs);
    for (const e of edges) sink(e.pin, e.state, e.timeMs);
  }

  /**
   * Take back every sample drawn after `t`. The scope was never handed one
   * (flush hands nothing later than the clock but at a stop), so nothing it
   * shows is taken back. Returns whether there was any.
   */
  dropAfter(t: number): boolean {
    let dropped = false;
    for (const line of this.lines) {
      const chunks = line.chunks;
      let cut = false;
      while (chunks.length > 0) {
        const c = chunks[chunks.length - 1]!;
        const lo = chunks.length === 1 ? line.head : 0;
        let k = c.length;
        while (k > lo && c[k - 1]!.timeMs > t) k--;
        if (k === c.length) break;
        this.count -= c.length - k;
        cut = true;
        if (k > lo) {
          c.length = k;
          break;
        }
        chunks.pop();
        if (chunks.length === 0) line.head = 0;
      }
      if (!cut) continue;
      dropped = true;
      // What the trace shows from `t` on: the last sample it keeps.
      const last = chunks[chunks.length - 1];
      line.level = last ? last[last.length - 1]!.state : line.handedLevel;
    }
    return dropped;
  }
}

/** Whether the scope watches `pin` (a callback without `wants` watches none). */
const watches = (sink: ScopeSink, pin: number | undefined): boolean =>
  pin !== undefined && sink.wants !== undefined && sink.wants(pin);

/** The pad `pin` moved by itself at `t`: whichever of `lines` is routed to it knows. */
const moved = (pin: number, t: number, ...lines: Line[]): void => {
  for (const line of lines) if (line.pin() === pin) line.movedMs = t;
};

/** The MCU was reset at `t`: nothing is known of the levels of `lines`, and nothing more is drawn before it. */
const forget = (t: number, ...lines: Line[]): void => {
  for (const line of lines) {
    line.level = null;
    line.movedMs = t;
  }
};

// ── I2C ─────────────────────────────────────────────────────────────────────

/** SCL's LOW and HIGH time, in ms. */
export interface I2cScopeTiming {
  lowMs: number;
  highMs: number;
}

export interface I2cScopeOptions {
  /** The board's scope feed now (the simulator's onPinChangeWithTime). */
  sink: () => ScopeSink | null;
  /** The pads SDA and SCL are routed to now (undefined: not routed). */
  sda: () => number | undefined;
  scl: () => number | undefined;
  /** The board clock, in the base its scope samples use (ms). */
  nowMs: () => number;
  /** SCL's timing now, or null when the controller has none to give. */
  timing: () => I2cScopeTiming | null;
  /** Each step is over when it is told, not beginning. */
  toldAtEnd?: boolean;
}

type I2cDraw = (
  t: number,
  lowMs: number,
  highMs: number,
  sda: (at: number, level: boolean) => void,
  scl: (at: number, level: boolean) => void,
) => void;

/**
 * The SDA and SCL edges of a hardware I2C controller, built from the steps
 * its I2CBusManager hears (I2cScopeTap). One per controller, kept across
 * resets like the manager.
 */
export class I2cScopeSynth implements I2cScopeTap {
  private readonly opts: I2cScopeOptions;
  private readonly sdaLine: Line;
  private readonly sclLine: Line;
  private readonly drawing: Drawing;
  /** Where the bus is free again, in ms on the board clock. */
  private cursorMs = 0;
  /** A START was heard and its STOP not yet. */
  private open = false;
  /** This transaction is left out of the picture (see MAX_LEAD_MS). */
  private skipping = false;
  /** Transactions left out so far, for whoever asks. */
  skippedTransactions = 0;

  constructor(opts: I2cScopeOptions) {
    this.opts = opts;
    this.sdaLine = new Line(opts.sda);
    this.sclLine = new Line(opts.scl);
    this.drawing = new Drawing([this.sdaLine, this.sclLine]);
  }

  /**
   * Hand the scope the edges the board clock has reached (the engine's frame
   * ended). Returns whether some it has not reached wait on.
   */
  release(): boolean {
    this.drawing.flush(this.opts.nowMs());
    return this.drawing.waiting;
  }

  /** Hand the scope every edge drawn so far, reached or not (the run stopped). */
  flush(): void {
    this.drawing.flush();
  }

  /**
   * The pad `pin` moved by itself at `t` (the sketch drove it through the
   * GPIO path, or the circuit put a level on it), and the scope gets that edge
   * next. If this synthesizer draws on that pad, the drawing gives way, so the
   * scope keeps both lines in time order: what was drawn up to `t` is handed
   * over, what was drawn after `t` is taken back (the clock had not reached
   * it, so the scope never had it), and both lines go back to the idle HIGH
   * their pull-ups hold a pad at that nothing drives: a pad that goes LOW from
   * there makes an edge, wherever the drawing had left its line. arduino-pico
   * bit-bangs its address probes on these pads while the drawing of the
   * transfer before is still ahead of the clock; that transfer is then drawn
   * cut short where the probe starts.
   */
  padEdge(pin: number, t: number): void {
    moved(pin, t, this.sdaLine, this.sclLine);
    const onSda = pin === this.sdaLine.pendingPin;
    if (!onSda && pin !== this.sclLine.pendingPin) return;
    const d = this.drawing;
    if (d.dropAfter(t)) {
      if (this.cursorMs > t) this.cursorMs = t;
      // Nor is the rest of a transaction cut short drawn.
      if (this.open) this.skipping = true;
      d.restore(this.sdaLine, t, true);
      d.restore(this.sclLine, t, true);
    }
    d.flush(t);
    (onSda ? this.sdaLine : this.sclLine).level = null;
  }

  /**
   * The MCU was reset at `t` on the board's clock, which is 0 where that starts
   * over too: the bus is idle, and what was drawn ahead of the clock is taken
   * back.
   */
  reset(t = 0): void {
    this.drawing.dropAfter(t);
    this.drawing.flush();
    this.cursorMs = t;
    this.open = false;
    this.skipping = false;
    forget(t, this.sdaLine, this.sclLine);
  }

  start(): void {
    const repeated = this.open;
    this.open = true;
    if (!repeated) {
      // A transaction that would start too far ahead of the clock is left
      // out whole, so what is drawn is never a fragment.
      this.skipping = this.cursorMs - this.opts.nowMs() > MAX_LEAD_MS;
      if (this.skipping) this.skippedTransactions++;
    }
    // START (or repeated START), one SCL period: SDA released, SCL HIGH, SDA
    // falls while SCL is HIGH, then SCL falls (UM10204 3.1.4, Figure 5).
    this.step(1, (t, L, H, sda, scl) => {
      sda(t + L / 4, true);
      scl(t + L / 2, true);
      sda(t + L, false);
      scl(t + L + H, false);
    });
  }

  address(address: number, read: boolean, ack: boolean): void {
    this.byte(((address & 0x7f) << 1) | (read ? 1 : 0), !ack);
  }

  write(value: number, ack: boolean): void {
    this.byte(value, !ack);
  }

  read(value: number, ack: boolean): void {
    // The target drives the eight bits, the controller the ninth.
    this.byte(value, !ack);
  }

  stop(): void {
    // STOP, one SCL period: SDA LOW while SCL is LOW, SCL HIGH, then SDA
    // rises while SCL is HIGH (UM10204 3.1.4). The bus is idle after it.
    this.step(1, (t, L, H, sda, scl) => {
      scl(t, false);
      sda(t + L / 2, false);
      scl(t + L, true);
      sda(t + L + H / 2, true);
    });
    this.open = false;
    this.skipping = false;
  }

  /** Eight bits MSB first and the ninth (SDA HIGH for a NACK), nine SCL periods. */
  private byte(value: number, nack: boolean): void {
    this.step(9, (t, L, H, sda, scl) => {
      const T = L + H;
      for (let i = 0; i < 9; i++) {
        const ti = t + i * T;
        scl(ti, false);
        // Data changes in the middle of SCL's LOW time (UM10204 3.1.3).
        sda(ti + L / 2, i < 8 ? ((value >> (7 - i)) & 1) !== 0 : nack);
        scl(ti + L, true);
      }
      const end = t + 9 * T;
      scl(end, false);
      // Whoever drove the ninth bit lets SDA go after SCL falls.
      sda(end + L / 8, true);
    });
  }

  /**
   * One step of `periods` SCL periods, from the bus-busy cursor: `draw` puts
   * its edges (SDA and SCL, at times from `t`), and the ones that move a
   * watched line are queued for the scope.
   */
  private step(periods: number, draw: I2cDraw): void {
    if (this.skipping) return;
    const sink = this.opts.sink();
    if (!sink) return;
    const sdaPin = this.sdaLine.pin();
    const sclPin = this.sclLine.pin();
    if (sdaPin === undefined || sclPin === undefined) return;
    const wantSda = watches(sink, sdaPin);
    const wantScl = watches(sink, sclPin);
    // Nobody looks: nothing is built (that is all a step costs then), and
    // the levels are not known any more to whoever looks next. The cursor
    // waits too: a step that starts when someone looks again starts at the
    // clock.
    if (!wantSda && !wantScl) {
      this.sdaLine.level = null;
      this.sclLine.level = null;
      return;
    }
    const timing = this.opts.timing();
    if (!timing || !(timing.lowMs > 0) || !(timing.highMs > 0)) return;
    const now = this.opts.nowMs();
    const length = periods * (timing.lowMs + timing.highMs);
    const t0 = Math.max(this.opts.toldAtEnd ? now - length : now, this.cursorMs);
    this.cursorMs = t0 + length;
    const d = this.drawing;
    draw(
      t0,
      timing.lowMs,
      timing.highMs,
      (at, level) => d.put(sink, this.sdaLine, sdaPin, wantSda, at, level),
      (at, level) => d.put(sink, this.sclLine, sclPin, wantScl, at, level),
    );
    d.settle(now);
  }
}

// ── SPI ─────────────────────────────────────────────────────────────────────

export interface SpiScopeOptions {
  sink: () => ScopeSink | null;
  /** The pads SCK, MOSI and MISO are routed to now. */
  sck: () => number | undefined;
  mosi: () => number | undefined;
  miso: () => number | undefined;
  nowMs: () => number;
  /** The controller's mode, bit order and clock now (SpiControllerPort.config). */
  config: () => SpiControllerConfig;
  /** Each frame is over when it is told, not beginning. */
  toldAtEnd?: boolean;
}

/** The SCK, MOSI and MISO edges of a hardware SPI controller, one frame at a time. */
export class SpiScopeSynth {
  private readonly opts: SpiScopeOptions;
  private readonly sckLine: Line;
  private readonly mosiLine: Line;
  private readonly misoLine: Line;
  private readonly drawing: Drawing;
  private cursorMs = 0;
  /** Frames left out so far (see MAX_LEAD_MS), for whoever asks. */
  skippedFrames = 0;

  constructor(opts: SpiScopeOptions) {
    this.opts = opts;
    this.sckLine = new Line(opts.sck);
    this.mosiLine = new Line(opts.mosi);
    this.misoLine = new Line(opts.miso);
    this.drawing = new Drawing([this.sckLine, this.mosiLine, this.misoLine]);
  }

  /**
   * Hand the scope the edges the board clock has reached (the engine's frame
   * ended). Returns whether some it has not reached wait on.
   */
  release(): boolean {
    this.drawing.flush(this.opts.nowMs());
    return this.drawing.waiting;
  }

  /** Hand the scope every edge drawn so far, reached or not (the run stopped). */
  flush(): void {
    this.drawing.flush();
  }

  /**
   * The pad `pin` moved by itself at `t`: as I2cScopeSynth.padEdge, the
   * drawing on it hands over what it drew up to `t` and takes back the rest.
   * The other lines keep the level the drawing left them at: nothing says
   * where an SPI pad rests that no frame drives.
   */
  padEdge(pin: number, t: number): void {
    moved(pin, t, this.sckLine, this.mosiLine, this.misoLine);
    const line =
      pin === this.sckLine.pendingPin
        ? this.sckLine
        : pin === this.mosiLine.pendingPin
          ? this.mosiLine
          : pin === this.misoLine.pendingPin
            ? this.misoLine
            : null;
    if (!line) return;
    const d = this.drawing;
    if (d.dropAfter(t) && this.cursorMs > t) this.cursorMs = t;
    d.flush(t);
    line.level = null;
  }

  /** The MCU was reset at `t`: as I2cScopeSynth.reset. */
  reset(t = 0): void {
    this.drawing.dropAfter(t);
    this.drawing.flush();
    this.cursorMs = t;
    forget(t, this.sckLine, this.mosiLine, this.misoLine);
  }

  /**
   * One frame of `bits` bits: what the controller shifted out on MOSI and
   * what came back on MISO, as `bits` SCK periods at the controller's clock.
   */
  frame(mosi: number, miso: number, bits: number): void {
    const sink = this.opts.sink();
    if (!sink) return;
    const sckPin = this.sckLine.pin();
    if (sckPin === undefined) return;
    const mosiPin = this.mosiLine.pin();
    const misoPin = this.misoLine.pin();
    const wantSck = watches(sink, sckPin);
    const wantMosi = watches(sink, mosiPin);
    const wantMiso = watches(sink, misoPin);
    // Nobody looks: nothing is built, and nothing else is read.
    if (!wantSck && !wantMosi && !wantMiso) {
      this.sckLine.level = null;
      this.mosiLine.level = null;
      this.misoLine.level = null;
      return;
    }
    const cfg = this.opts.config();
    if (!cfg.enabled || !cfg.hz || !(cfg.hz > 0)) return;
    const now = this.opts.nowMs();
    if (this.cursorMs - now > MAX_LEAD_MS) {
      this.skippedFrames++;
      return;
    }
    const P = 1000 / cfg.hz;
    const n = bits > 0 ? bits : (cfg.bits ?? 8);
    const mode = cfg.mode ?? 0;
    const cpol = (mode & 2) !== 0;
    const cpha = (mode & 1) !== 0;
    // SCK settles at its idle level (CPOL) half a period before the first
    // clock when it is not there already: a new mode, or the first frame.
    const settle = this.sckLine.level !== cpol;
    const length = (settle ? P / 2 : 0) + n * P;
    let t0 = Math.max(this.opts.toldAtEnd ? now - length : now, this.cursorMs);
    this.cursorMs = t0 + length;

    const lsb = cfg.bitOrder === 'lsb';
    const d = this.drawing;
    const sck = (at: number, level: boolean) => d.put(sink, this.sckLine, sckPin, wantSck, at, level);
    const mo = (at: number, level: boolean) =>
      d.put(sink, this.mosiLine, mosiPin ?? -1, wantMosi, at, level);
    const mi = (at: number, level: boolean) =>
      d.put(sink, this.misoLine, misoPin ?? -1, wantMiso, at, level);
    if (settle) {
      sck(t0, cpol);
      t0 += P / 2;
    }
    for (let i = 0; i < n; i++) {
      const shift = lsb ? i : n - 1 - i;
      const outBit = ((mosi >> shift) & 1) !== 0;
      const inBit = ((miso >> shift) & 1) !== 0;
      const ti = t0 + i * P;
      if (!cpha) {
        // Data first, the leading edge half a period later, the trailing
        // edge at the end of the period.
        mo(ti, outBit);
        mi(ti, inBit);
        sck(ti + P / 2, !cpol);
        sck(ti + P, cpol);
      } else {
        // The leading edge puts the data on, the trailing edge reads it.
        sck(ti, !cpol);
        mo(ti, outBit);
        mi(ti, inBit);
        sck(ti + P / 2, cpol);
      }
    }
    d.settle(now);
  }
}

// ── UART ────────────────────────────────────────────────────────────────────

/**
 * How many characters the drawing of a UART may run ahead of the clock where
 * that is longer than MAX_LEAD_MS: a program hands an ESP32's FIFO 128 at
 * once, which take 133 ms on the wire at 9600 baud and 4 s at 300.
 */
export const MAX_LEAD_CHARACTERS = 128;

/** What a UART's frames are made of. */
export interface UartScopeLine {
  baud: number;
  dataBits: number;
  parity: 'none' | 'even' | 'odd';
  stopBits: number;
}

export interface UartScopeOptions {
  sink: () => ScopeSink | null;
  /** The pad TX is routed to now. */
  tx: () => number | undefined;
  nowMs: () => number;
  /** The line settings now, or null while the UART has no rate. */
  line: () => UartScopeLine | null;
  /** Each frame is over when it is told, not beginning. */
  toldAtEnd?: boolean;
}

/**
 * The edges of a UART's TX, one frame at a time: the start bit LOW, the data
 * LSB first, the parity bit, the stop bits HIGH, as the line rests.
 */
export class UartScopeSynth {
  private readonly opts: UartScopeOptions;
  private readonly line: Line;
  private readonly drawing: Drawing;
  private cursorMs = 0;
  /** Frames left out so far (see MAX_LEAD_CHARACTERS), for whoever asks. */
  skippedFrames = 0;

  constructor(opts: UartScopeOptions) {
    this.opts = opts;
    this.line = new Line(opts.tx);
    this.drawing = new Drawing([this.line]);
  }

  /** As I2cScopeSynth.release. */
  release(): boolean {
    this.drawing.flush(this.opts.nowMs());
    return this.drawing.waiting;
  }

  /** Hand the scope every edge drawn so far, reached or not (the run stopped). */
  flush(): void {
    this.drawing.flush();
  }

  /** The pad `pin` moved by itself at `t`: as I2cScopeSynth.padEdge. */
  padEdge(pin: number, t: number): void {
    moved(pin, t, this.line);
    if (pin !== this.line.pendingPin) return;
    if (this.drawing.dropAfter(t) && this.cursorMs > t) this.cursorMs = t;
    this.drawing.flush(t);
    this.line.level = null;
  }

  /** The MCU was reset at `t`: as I2cScopeSynth.reset. */
  reset(t = 0): void {
    this.drawing.dropAfter(t);
    this.drawing.flush();
    this.cursorMs = t;
    forget(t, this.line);
  }

  /** A character the UART sends. */
  frame(value: number): void {
    const sink = this.opts.sink();
    const pin = this.watchedPin(sink);
    if (!sink || pin === undefined) return;
    const line = this.opts.line();
    if (!line || !(line.baud > 0)) return;
    const { dataBits, parity, stopBits } = line;
    const T = 1000 / line.baud;
    const beforeStop = 1 + dataBits + (parity === 'none' ? 0 : 1);
    const length = (beforeStop + stopBits) * T;
    const now = this.opts.nowMs();
    if (this.cursorMs - now > Math.max(MAX_LEAD_MS, MAX_LEAD_CHARACTERS * length)) {
      this.skippedFrames++;
      return;
    }
    const t0 = Math.max(this.opts.toldAtEnd ? now - length : now, this.cursorMs);
    this.cursorMs = t0 + length;
    const d = this.drawing;
    const put = (at: number, level: boolean) => d.put(sink, this.line, pin, true, at, level);
    // At rest before the first frame, for its start bit to be seen to fall.
    if (this.line.level === null) put(Math.max(t0 - T, 0), true);
    put(t0, false);
    let odd = false;
    for (let i = 0; i < dataBits; i++) {
      const bit = ((value >> i) & 1) !== 0;
      if (bit) odd = !odd;
      put(t0 + (1 + i) * T, bit);
    }
    if (parity !== 'none') put(t0 + (1 + dataBits) * T, parity === 'even' ? odd : !odd);
    put(t0 + beforeStop * T, true);
    d.settle(now);
  }

  /** The UART held its line LOW for `ms` and lets go of it now: a break. */
  low(ms: number): void {
    const sink = this.opts.sink();
    const pin = this.watchedPin(sink);
    if (!sink || pin === undefined) return;
    const now = this.opts.nowMs();
    const t0 = Math.max(now - ms, this.cursorMs);
    this.cursorMs = t0 + ms;
    const d = this.drawing;
    const put = (at: number, level: boolean) => d.put(sink, this.line, pin, true, at, level);
    if (this.line.level === null) put(Math.max(t0 - ms / 10, 0), true);
    put(t0, false);
    put(t0 + ms, true);
    d.settle(now);
  }

  /** The pad TX is on, if the scope watches it. */
  private watchedPin(sink: ScopeSink | null): number | undefined {
    const pin = this.line.pin();
    if (sink && pin !== undefined && watches(sink, pin)) return pin;
    if (sink) this.line.level = null;
    return undefined;
  }
}
