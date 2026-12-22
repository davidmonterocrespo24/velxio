/**
 * Software SPI: a bit-banged master on plain GPIOs (shiftOut / shiftIn, a
 * SoftSPI library, a sketch toggling pins by hand) decoded from the board's
 * pin edges into the same frames a hardware controller delivers (DESIGN 5.3).
 *
 * So one device model works whether the sketch uses SPI.transfer() or wiggles
 * the pins itself, exactly like the chip on a real board. A hardware
 * controller never produces pin edges on the pads it drives (a contract rule
 * every engine adapter is tested for), so the two paths cannot both deliver
 * the same frame.
 *
 * MISO: a real chip shifts its answer out while the master is still clocking
 * the byte in, so the decoder asks the bus what the selected chip will send
 * NEXT (SpiDevice.peekMiso) and puts each bit on the MISO pin ahead of the
 * sampling edge, the way CPHA says it must be there. The line is the chip's
 * only while it answers: once it is deselected, or has nothing to say, the pad
 * is again what the rest of the board makes of it.
 */

import type { SpiBus, SpiMember } from './spiBus';
import type { BoardPins, SpiMode } from './types';

export class SoftSpiDecoder {
  private count = 0;
  private shiftIn = 0;
  private sckLevel: boolean;
  /** The pad a chip's bit is on now. */
  private driven: number | undefined;
  private readonly unsub: () => void;
  private readonly pins: BoardPins;
  private readonly bus: SpiBus;

  constructor(pins: BoardPins, bus: SpiBus) {
    this.pins = pins;
    this.bus = bus;
    this.sckLevel = pins.peekPinState(bus.sckPin) ?? false;
    this.unsub = pins.onPinChange(bus.sckPin, (_p, level) => this.onSck(level));
  }

  dispose(): void {
    this.letGo();
    this.unsub();
  }

  /** The bus calls this when its selection changes: a new transaction starts. */
  restart(): void {
    this.count = 0;
    this.shiftIn = 0;
    const m = this.active();
    // CPHA = 0: the first bit must already be on MISO when the first sampling
    // edge arrives, so it goes out on the select edge itself.
    if (m && (this.mode(m) & 1) === 0) this.driveBit(m);
    else this.letGo();
  }

  private active(): SpiMember | undefined {
    const sel = this.bus.selected();
    return sel.length ? sel[0] : undefined;
  }

  private mode(m: SpiMember): SpiMode {
    return m.desc.modes?.[0] ?? 0;
  }

  private msbFirst(m: SpiMember): boolean {
    return (m.desc.bitOrder ?? 'msb') === 'msb';
  }

  private driveBit(m: SpiMember): void {
    // Asked at drive time, never cached: a chip can arm itself after its chip
    // select falls (its own pin watch runs on a different channel than the
    // fabric's), and the bit it puts on the wire is the one it has THEN.
    const out = this.bus.peekMiso();
    const miso = out === null ? undefined : m.misoPin;
    if (this.driven !== miso) this.letGo();
    if (out === null || miso === undefined) return;
    const idx = this.msbFirst(m) ? 7 - this.count : this.count;
    this.driven = miso;
    this.pins.driveInput?.(miso, ((out >> idx) & 1) === 1);
  }

  private letGo(): void {
    const miso = this.driven;
    this.driven = undefined;
    if (miso !== undefined) this.pins.releaseInput?.(miso);
  }

  private onSck(level: boolean): void {
    if (level === this.sckLevel) return;
    this.sckLevel = level;
    const m = this.active();
    if (!m) return;
    const mode = this.mode(m);
    const cpol = (mode & 2) !== 0;
    const cpha = (mode & 1) !== 0;
    // Leading edge = away from the idle level.
    const leading = level !== cpol;
    const sampleEdge = leading !== cpha;
    if (sampleEdge) {
      // With CPHA = 0 the first bit went out at the select, or at the last edge
      // of the frame before: a chip that has loaded its byte since sends that.
      if (this.count === 0 && !cpha) this.driveBit(m);
      const mosiPin = m.mosiPin;
      const bit = mosiPin !== undefined && this.pins.peekPinState(mosiPin) === true ? 1 : 0;
      if (this.msbFirst(m)) this.shiftIn = ((this.shiftIn << 1) | bit) & 0xff;
      else this.shiftIn |= bit << this.count;
      this.count++;
      if (this.count === 8) {
        const byte = this.shiftIn & 0xff;
        this.count = 0;
        this.shiftIn = 0;
        this.bus.frame(byte, 8);
      }
    } else {
      // Shift edge: the chip moves the next bit onto MISO.
      this.driveBit(m);
    }
  }
}
