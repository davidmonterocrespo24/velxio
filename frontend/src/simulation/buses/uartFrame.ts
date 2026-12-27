/**
 * The UART frame at bit level, with no clock of its own: what a byte looks
 * like on the wire, and how a receiver reads one back from edges timed in
 * any unit (guest cycles for the software decoder, microseconds for the
 * baud-mismatch resampler). One decoder for both, so the corruption a wrong
 * baud produces here is the same corruption the bit-banged path produces,
 * and both are the receiver's real behaviour: sample the start bit at its
 * middle, every following bit one bit time later, and give up on a start bit
 * that is gone by the time it is sampled.
 */

export type UartParity = 'N' | 'E' | 'O';

export interface UartFrameSpec {
  dataBits: number;
  parity: UartParity;
  stopBits: number;
}

/** The rate a receiver takes a line at, and its frame. */
export interface UartLine {
  baud: number;
  spec: UartFrameSpec;
}

export const DEFAULT_UART_FRAME: UartFrameSpec = { dataBits: 8, parity: 'N', stopBits: 1 };

/** '8N1', '7E1', '8N2' (Arduino's SERIAL_xxx names without the prefix). Anything else is 8N1. */
export function parseUartFrame(frame: string | undefined): UartFrameSpec {
  if (!frame) return DEFAULT_UART_FRAME;
  const m = /^([5-9])([NEO])([12])$/i.exec(frame.trim());
  if (!m) return DEFAULT_UART_FRAME;
  return { dataBits: Number(m[1]), parity: m[2].toUpperCase() as UartParity, stopBits: Number(m[3]) };
}

export function frameName(spec: UartFrameSpec): string {
  return `${spec.dataBits}${spec.parity}${spec.stopBits}`;
}

export function sameFrame(a: UartFrameSpec, b: UartFrameSpec): boolean {
  return a.dataBits === b.dataBits && a.parity === b.parity && a.stopBits === b.stopBits;
}

/** Bit slots a frame occupies: start, data, parity if any, stop. */
export function frameBitCount(spec: UartFrameSpec): number {
  return 1 + spec.dataBits + (spec.parity === 'N' ? 0 : 1) + spec.stopBits;
}

/**
 * Real receivers tolerate a few percent of rate error (the AVR's 9615 for a
 * requested 9600, a crystal's drift). Above that the sampling point walks out
 * of the bit by the end of the frame, which is the mismatch this reports.
 */
export function baudsMatch(a: number, b: number): boolean {
  return Math.abs(a - b) <= 0.03 * Math.max(a, b);
}

/** True for a usable rate: finite and positive. */
export function validBaud(baud: number | undefined): baud is number {
  return typeof baud === 'number' && Number.isFinite(baud) && baud > 0;
}

function parityBit(byte: number, spec: UartFrameSpec): boolean {
  let ones = 0;
  for (let i = 0; i < spec.dataBits; i++) ones += (byte >> i) & 1;
  return spec.parity === 'E' ? ones % 2 === 1 : ones % 2 === 0;
}

/** The level of every bit slot of a frame, start bit first, LSB first. */
export function frameBits(byte: number, spec: UartFrameSpec): boolean[] {
  const bits: boolean[] = [false];
  for (let i = 0; i < spec.dataBits; i++) bits.push(((byte >> i) & 1) === 1);
  if (spec.parity !== 'N') bits.push(parityBit(byte, spec));
  for (let i = 0; i < spec.stopBits; i++) bits.push(true);
  return bits;
}

export interface FrameTransition {
  /** Bit slot the level takes effect at (0 = the start bit's falling edge). */
  slot: number;
  level: boolean;
}

/** The frame as the edges a wire shows, from the idle (high) line: only changes of level. */
export function frameTransitions(byte: number, spec: UartFrameSpec): FrameTransition[] {
  const out: FrameTransition[] = [];
  let level = true;
  frameBits(byte, spec).forEach((bit, slot) => {
    if (bit === level) return;
    level = bit;
    out.push({ slot, level });
  });
  return out;
}

export interface UartFrameErrors {
  /** The stop bit sampled low: the sender's rate or frame is not this one. */
  framing: boolean;
  /** The parity bit did not match the data. */
  parity: boolean;
}

export type UartByteSink = (byte: number, errors: UartFrameErrors) => void;

interface Edge {
  t: number;
  level: boolean;
}

/**
 * A receiver fed with edges: (time, level) pairs in any time unit, with the
 * bit time in that unit. A frame opens on a falling edge from the idle line
 * and is sampled at the middle of every bit slot once the clock reaches the
 * middle of its stop bit (`deadline`): the caller arranges to call
 * finalize() then, or feeds the next edge, which finalizes a frame it comes
 * after. After a frame, the next falling edge opens the next one: if the line
 * is still low at the stop bit (a framing error), the receiver waits for it
 * to rise and fall again, as silicon does.
 */
export class UartBitDecoder {
  /** Time at which the open frame must be finalized, or null with none open. */
  deadline: number | null = null;
  /**
   * The line is high again after it was low for longer than a frame of this
   * receiver: a break, and how long it was. Its byte, zeros with a framing
   * error, went to the sink when the frame was sampled. A receiver that measures
   * a break (LIN) counts beside its frames, wherever in one the line fell.
   */
  onBreak: ((low: number) => void) | null = null;
  private fell: number | null = null;
  private open = false;
  private t0 = 0;
  private edges: Edge[] = [];
  private lastLevel: boolean;
  /** The frame that is open, and its bit time: both fixed when it opened. */
  private spec: UartFrameSpec;
  private bitTime: number;
  /** What the next one opens with (retime() moves them). */
  private nextSpec: UartFrameSpec;
  private nextBitTime: number;
  private readonly sink: UartByteSink;

  constructor(spec: UartFrameSpec, bitTime: number, sink: UartByteSink, initialLevel = true) {
    this.spec = this.nextSpec = spec;
    this.bitTime = this.nextBitTime = bitTime;
    this.sink = sink;
    this.lastLevel = initialLevel;
  }

  /**
   * The bit time, and the frame, for those that open from now on. A guest
   * clock is not a constant: the ESP32 engines boot at the ROM rate and the app
   * raises it, and a board between runs has no clock at all, so a receiver
   * built then would keep a bit time that is wrong by the ratio. The frame in
   * progress keeps the one it opened with.
   */
  retime(bitTime: number, spec: UartFrameSpec = this.nextSpec): void {
    this.nextBitTime = bitTime;
    this.nextSpec = spec;
  }

  /** The line changed (or was seen) at `t`. A level equal to the last one is nothing. */
  edge(t: number, level: boolean): void {
    if (this.open && this.deadline !== null && t >= this.deadline) this.finalize();
    if (level === this.lastLevel) return;
    this.lastLevel = level;
    const { fell } = this;
    this.fell = level ? null : t;
    if (fell !== null && t - fell > this.sampledBits(this.spec) * this.bitTime) this.onBreak?.(t - fell);
    if (!this.open) {
      if (!level) this.start(t);
      return;
    }
    this.edges.push({ t, level });
  }

  /** Forget any open frame. `level` is the line now. */
  reset(level = true): void {
    this.open = false;
    this.deadline = null;
    this.edges = [];
    this.lastLevel = level;
    this.fell = null;
  }

  /** Bit times from a frame's start to the middle of its (first) stop bit, the last sample it needs. */
  private sampledBits(spec: UartFrameSpec): number {
    return 1 + spec.dataBits + (spec.parity === 'N' ? 0 : 1) + 0.5;
  }

  private start(t: number): void {
    this.open = true;
    this.spec = this.nextSpec;
    this.bitTime = this.nextBitTime;
    this.t0 = t;
    this.edges = [];
    this.deadline = t + this.sampledBits(this.spec) * this.bitTime;
  }

  /** Sample the recorded frame; hands the byte to the sink (a false start hands nothing). */
  finalize(): void {
    if (!this.open) return;
    this.open = false;
    this.deadline = null;
    const edges = this.edges;
    this.edges = [];
    let i = 0;
    let level = false;
    const sampleAt = (t: number): boolean => {
      while (i < edges.length && edges[i].t <= t) level = edges[i++].level;
      return level;
    };
    const bit = this.bitTime;
    // A start bit that is gone by its middle was a glitch, not a frame.
    if (sampleAt(this.t0 + 0.5 * bit)) return;
    let byte = 0;
    for (let k = 0; k < this.spec.dataBits; k++) {
      if (sampleAt(this.t0 + (1.5 + k) * bit)) byte |= 1 << k;
    }
    let slot = 1 + this.spec.dataBits;
    let parity = false;
    if (this.spec.parity !== 'N') {
      parity = sampleAt(this.t0 + (slot + 0.5) * bit) !== parityBit(byte, this.spec);
      slot++;
    }
    const framing = !sampleAt(this.t0 + (slot + 0.5) * bit);
    this.sink(byte, { framing, parity });
  }
}

/** Who hears a line: its bytes, each with what was wrong with its frame, and the breaks. */
export interface UartReceiver {
  receive(byte: number, errors: UartFrameErrors): void;
  /** The line was low for `seconds`, longer than a frame of this receiver, and is high again (UartBitDecoder.onBreak). */
  breakEnded?(seconds: number): void;
}

/** What a receiver on `line` makes of these edges, [microseconds, level], of a line that idles high and is left so. */
function hear(edges: Iterable<readonly [t: number, level: boolean]>, line: UartLine, to: UartReceiver): void {
  const dec = new UartBitDecoder(line.spec, 1e6 / line.baud, (b, errors) => to.receive(b, errors));
  dec.onBreak = (low) => to.breakEnded?.(low / 1e6);
  for (const [t, level] of edges) dec.edge(t, level);
  // The line idles high after the last, for as long as the receiver needs.
  if (dec.deadline !== null) dec.finalize();
}

/**
 * What a receiver on `line` reads from one frame sent on `sender`: the same
 * byte when the rates agree, and otherwise the garbage silicon reads (fewer,
 * more or different bytes, with their errors).
 */
export function hearUartFrame(byte: number, sender: UartLine, line: UartLine, to: UartReceiver): void {
  const b = byte & 0xff;
  if (baudsMatch(sender.baud, line.baud) && sameFrame(sender.spec, line.spec)) {
    to.receive(b, { framing: false, parity: false });
    return;
  }
  const bit = 1e6 / sender.baud;
  const edges = frameTransitions(b, sender.spec).map((tr) => [tr.slot * bit, tr.level] as const);
  hear([...edges, [frameBitCount(sender.spec) * bit, true]], line, to);
}

/** What a receiver on `line` reads from a line that is low for `seconds`: a break, or the byte a shorter one makes. */
export function hearUartBreak(seconds: number, line: UartLine, to: UartReceiver): void {
  hear([[0, false], [seconds * 1e6, true]], line, to);
}

/**
 * The bytes a driver has of hearUartFrame(). One with a parity error is
 * dropped, as Arduino's HardwareSerial drops it; one with only a framing error
 * is delivered, as the AVR delivers it.
 */
export function resampleUartFrame(
  byte: number,
  txSpec: UartFrameSpec,
  txBaud: number,
  rxSpec: UartFrameSpec,
  rxBaud: number,
): number[] {
  const out: number[] = [];
  hearUartFrame(byte, { baud: txBaud, spec: txSpec }, { baud: rxBaud, spec: rxSpec }, driverOf((b) => out.push(b)));
  return out;
}

/** The receiver of a part, or of any driver that has nowhere to put a frame's errors (see resampleUartFrame). */
export function driverOf(take: (byte: number) => void): UartReceiver {
  return { receive: (byte, errors) => errors.parity || take(byte) };
}
