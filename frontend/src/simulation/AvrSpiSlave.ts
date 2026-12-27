import type { AVRSPI, CPU, SPIConfig } from 'avr8js';
import { reverseBits } from './buses/spiBus';
import type {
  PeripheralGuest,
  SpiControllerConfig,
  SpiMode,
  SpiPeripheralPort,
} from './buses/types';

const SPIE = 0x80; // SPCR
const SPE = 0x40;
const DORD = 0x20;
const MSTR = 0x10;
const CPOL = 0x08;
const CPHA = 0x04;
const SPIF = 0x80; // SPSR
const WCOL = 0x40;

/** avr8js's unit as it is reached here: `transmissionActive`, which its typings keep to themselves, makes a write to SPDR collide. */
type Engine = Pick<AVRSPI, 'completeTransfer'> & { transmissionActive: boolean };

/**
 * The ATmega's SPI unit as the slave of a master on another board. avr8js has
 * the master only: there a write to SPDR clocks a frame, whatever MSTR says.
 * Here the frames are the other board's, and the registers do for them what
 * the datasheet has a slave do (ATmega328P, 19.3 and 19.5): SPDR loads the one
 * shift register, which a frame leaves with the byte it brought; a write while
 * a frame goes by collides (WCOL) and is lost; and SPIF is cleared by its
 * interrupt, or by reading SPSR and then SPDR.
 *
 * One per simulator, pointed at every new CPU (AvrSpiPort.attach).
 */
export class AvrSpiSlave implements SpiPeripheralPort {
  private engine: Engine | null = null;
  private cpu: CPU | null = null;
  private regs: SPIConfig | null = null;
  private listener: (() => void) | null = null;
  /** What the listener was last told of: SPCR's bits as a slave, 0 as none. */
  private told = 0;
  /** The shift register as the wire has it, the first bit on top: what goes out, and what has come in. */
  private out = 0;
  private in = 0;
  /** A frame is under way, and the SCK periods of it gone by. */
  private busy = false;
  private count = 0;

  readonly pins: SpiPeripheralPort['pins'];
  readonly guest: PeripheralGuest;
  private readonly drives: () => boolean;

  /** `drives`: the program has made MISO an output, which a slave does not do by itself (19.3, table 19-1). */
  constructor(pins: SpiPeripheralPort['pins'], guest: PeripheralGuest, drives: () => boolean) {
    this.pins = pins;
    this.guest = guest;
    this.drives = drives;
  }

  attach(avrSpi: AVRSPI, cpu: CPU, regs: SPIConfig): void {
    this.engine = avrSpi as unknown as Engine;
    this.cpu = cpu;
    this.regs = regs;
    this.out = this.in = this.count = 0;
    this.busy = false;
    const { SPCR, SPSR, SPDR } = regs;
    const irq = {
      address: regs.spiInterrupt,
      flagRegister: SPSR,
      flagMask: SPIF,
      enableRegister: SPCR,
      enableMask: SPIE,
    };
    const written = cpu.writeHooks[SPCR];
    cpu.writeHooks[SPCR] = (value, old, addr, mask) => {
      if (!written?.(value, old, addr, mask)) cpu.data[SPCR] = value;
      this.changed();
      return true;
    };
    let seen = 0; // the flags SPSR was last read with
    cpu.readHooks[SPSR] = () => {
      seen = cpu.data[SPSR] & (SPIF | WCOL);
      return cpu.data[SPSR];
    };
    cpu.readHooks[SPDR] = () => {
      if (seen & SPIF) cpu.clearInterrupt(irq);
      cpu.data[SPSR] &= ~seen;
      seen = 0;
      return cpu.data[SPDR];
    };
    this.changed();
  }

  /** The unit is on, as a slave. */
  get on(): boolean {
    return (this.spcr & (SPE | MSTR)) === SPE;
  }

  private get spcr(): number {
    return this.cpu && this.regs ? this.cpu.data[this.regs.SPCR] : 0;
  }

  /** The program wrote SPDR between two frames. */
  load(value: number): void {
    this.out = this.wire(value);
  }

  onChange(listener: (() => void) | null): void {
    this.listener = listener;
  }

  private changed(): void {
    const now = this.on ? this.spcr & (SPE | DORD | CPOL | CPHA) : 0;
    if (now === this.told) return;
    this.told = now;
    this.deselect();
    this.listener?.();
  }

  config(): SpiControllerConfig {
    const { spcr } = this;
    return {
      enabled: this.on,
      mode: ((spcr >> 2) & 3) as SpiMode, // CPOL and CPHA are bits 3 and 2
      bitOrder: spcr & DORD ? 'lsb' : 'msb',
    };
  }

  exchange(mosi: number, bits: number, seconds: number): number | null {
    if (!this.on) return null;
    const answers = this.drives();
    let miso = 0;
    for (let left = bits; left > 0; ) {
      const n = Math.min(left, 8 - this.count); // the master's frames may have another width
      miso = (miso << n) | this.next(n);
      this.busy = this.engine!.transmissionActive = true;
      this.guest.run((seconds * n) / bits);
      left -= n;
      this.take(mosi >>> left, n);
    }
    return answers ? miso >>> 0 : null;
  }

  peek(): number | null {
    return this.on && this.drives() ? this.next(8 - this.count) << this.count : null;
  }

  deselect(): void {
    if (this.busy) this.engine!.transmissionActive = false;
    this.busy = false;
    this.in = this.count = 0;
  }

  /** MISO in the next `n` SCK periods of the frame. */
  private next(n: number): number {
    return (this.out >> (8 - this.count - n)) & (2 ** n - 1);
  }

  /** They are over, with these bits on MOSI. */
  private take(mosi: number, n: number): void {
    if (!this.busy) return; // the program switched the unit off meanwhile
    this.in = (this.in << n) | (mosi & (2 ** n - 1));
    this.count += n;
    if (this.count < 8) return;
    this.out = this.in;
    this.deselect();
    this.engine!.completeTransfer(this.wire(this.out));
  }

  private wire(value: number): number {
    return this.spcr & DORD ? reverseBits(value, 8) : value & 0xff;
  }
}
