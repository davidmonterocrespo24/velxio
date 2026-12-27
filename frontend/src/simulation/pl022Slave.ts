/**
 * The SPI block of the RP2040 and the RP2350, ARM's PL022, as the slave of a
 * master on another board (RP2040 datasheet, 4.4; ARM DDI 0194). rp2040js and
 * rp2350js have the master: a write to SSPDR clocks a frame there, whatever
 * SSPCR1 says. Here MS keeps it in the FIFO until the other board clocks one,
 * and the receive timeout, which tells a program of the last bytes of a
 * transaction, comes with it.
 */
import type { SpiSlaveUnit } from './buses/spiSlaveHost';
import type { SpiControllerConfig, SpiMode } from './buses/types';

const SSPCR0 = 0x000;
const SSPCR1 = 0x004;
const SSPDR = 0x008;

// SSPCR0
const SPO = 1 << 6;
const SPH = 1 << 7;
// SSPCR1
const SSE = 1 << 1;
const MS = 1 << 2;
const SOD = 1 << 3;
// SSPRIS
const RTRIS = 1 << 1;

const FIFO_DEPTH = 8;
/** A receive FIFO that is not read for so many bit periods raises SSPRTINTR. */
const TIMEOUT_BITS = 32;

interface Fifo {
  readonly empty: boolean;
  readonly full: boolean;
  push(value: number): void;
  pull(): number;
  peek(): number;
}

interface Alarm {
  schedule(nanos: number): void;
  cancel(): void;
}

/** RPSPI of either engine, with what its typings keep to themselves. */
export interface Pl022Engine {
  readonly rp2040: { readonly clock: { createAlarm(callback: () => void): Alarm } };
  readonly control0: number;
  readonly control1: number;
  readonly dataBits: number;
  readonly clockFrequency: number;
  intRaw: number;
  busy: boolean;
  readonly rxFIFO: Fifo;
  readonly txFIFO: Fifo;
  doTX(): void;
  completeTransmit(value: number): void;
  fifosUpdated(): void;
  checkInterrupts(): void;
  writeUint32(offset: number, value: number): void;
}

/** One controller, pointed at the block of every new SoC (attach). */
export class Pl022Slave implements SpiSlaveUnit {
  private spi: Pl022Engine | null = null;
  private timeout: Alarm | null = null;
  private listener: (() => void) | null = null;
  private told = '';
  /** What the memory of the transmit FIFO holds, in the order it was written. */
  private readonly written = new Uint16Array(FIFO_DEPTH);
  private writes = 0;
  /** With SPH = 0 the block takes one frame, and waits for SS to go high before the next. */
  private frozen = false;
  private readonly letsGo: boolean;

  /** `letsGo`: SOD takes the block off its TX pad. The RP2040 has the pad's output enable not connected. */
  constructor(letsGo: boolean) {
    this.letsGo = letsGo;
  }

  /** `listener` is told when the block may have become a slave, or another one. */
  onChange(listener: (() => void) | null): void {
    this.listener = listener;
  }

  attach(engine: unknown): void {
    const spi = (this.spi = engine as Pl022Engine);
    this.timeout?.cancel();
    this.timeout = spi.rp2040.clock.createAlarm(() => this.flag(spi, true));
    this.frozen = false;
    this.writes = 0;
    this.written.fill(0);
    const send = spi.doTX.bind(spi);
    spi.doTX = () => {
      if (!(spi.control1 & MS)) send();
    };
    const updated = spi.fifosUpdated.bind(spi);
    spi.fifosUpdated = () => {
      if (spi.intRaw & RTRIS && spi.rxFIFO.empty) this.flag(spi, false);
      updated();
    };
    const write = spi.writeUint32.bind(spi);
    spi.writeUint32 = (offset, value) => {
      if (offset === SSPDR && spi.control1 & MS && !spi.txFIFO.full)
        this.written[this.writes++ % FIFO_DEPTH] = value & (2 ** spi.dataBits - 1);
      write(offset, value);
      if (offset === SSPCR0 || offset === SSPCR1) this.changed();
    };
    spi.fifosUpdated(); // SSPTXRIS is up from the reset on
    this.changed();
  }

  /** SSPRTRIS. */
  private flag(spi: Pl022Engine, up: boolean): void {
    if (up && spi.rxFIFO.empty) return;
    spi.intRaw = up ? spi.intRaw | RTRIS : spi.intRaw & ~RTRIS;
    spi.checkInterrupts();
  }

  private get on(): boolean {
    return this.spi !== null && (this.spi.control1 & (SSE | MS)) === (SSE | MS);
  }

  private changed(): void {
    const { spi, on } = this;
    const now = on ? [spi!.control0 & 0xff, spi!.control1].join() : '';
    if (now === this.told) return;
    this.told = now;
    this.frozen = false;
    this.listener?.();
  }

  config(): SpiControllerConfig {
    const { spi, on } = this;
    if (!spi || !on) return { enabled: false };
    const mode = ((spi.control0 & SPO ? 2 : 0) | (spi.control0 & SPH ? 1 : 0)) as SpiMode;
    return { enabled: true, mode, bitOrder: 'msb', bits: spi.dataBits };
  }

  next(): number | null {
    const { spi } = this;
    if (!spi || (this.letsGo && spi.control1 & SOD)) return null;
    if (this.frozen) return 0;
    // Nothing to send: what the read pointer of the FIFO stands at, the word
    // of eight writes ago (seen on NXP's parts, which have this block too).
    return spi.txFIFO.empty ? this.written[this.writes % FIFO_DEPTH] : spi.txFIFO.peek();
  }

  begin(): void {
    const { spi } = this;
    if (!spi || this.frozen) return;
    this.timeout?.cancel();
    if (spi.intRaw & RTRIS) this.flag(spi, false);
    spi.busy = true;
    spi.txFIFO.pull();
    spi.fifosUpdated();
  }

  end(mosi: number): void {
    const { spi } = this;
    if (!spi || this.frozen) return;
    this.frozen = !(spi.control0 & SPH);
    spi.completeTransmit(mosi);
    spi.checkInterrupts(); // an overrun
    const hz = spi.clockFrequency;
    if (hz > 0) this.timeout?.schedule((TIMEOUT_BITS / hz) * 1e9);
  }

  deselect(): void {
    this.frozen = false;
    if (this.spi && this.on) this.spi.busy = false;
  }
}
