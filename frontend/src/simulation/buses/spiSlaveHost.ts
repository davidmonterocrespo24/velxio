/**
 * An SPI unit of a chip as the slave of a master on another board, in two
 * parts, as i2cSlaveHost.ts has it for I2C. SpiSlaveUnit is the engine's: what
 * the block does with one frame of its own, by its manual. SpiSlaveHost is the
 * same for every engine: the frames of the master's cut to the unit's, and the
 * time they take, which the slave's program has to go on in.
 */
import type { PeripheralGuest, SpiControllerConfig } from './types';

export interface SpiSlaveUnit {
  /** As its program set it up. `enabled`: as a slave; `bits`: of its frames. */
  config(): SpiControllerConfig;
  /** What the next frame has on MISO as things are now, the first bit on top. null: it leaves the line alone. */
  next(): number | null;
  /** A frame begins: it takes along what next() says. */
  begin(): void;
  /** The frame is whole, with these bits on MOSI. */
  end(mosi: number): void;
  /** SS went high, maybe in the middle of a frame, which is lost. */
  deselect(): void;
}

export class SpiSlaveHost {
  private readonly unit: SpiSlaveUnit;
  private readonly guest: PeripheralGuest;
  /** SCK periods gone by of the unit's frame, 0 between two of them. */
  private count = 0;
  /** That frame, on MISO and on MOSI. */
  private out: number | null = null;
  private in = 0;

  constructor(unit: SpiSlaveUnit, guest: PeripheralGuest) {
    this.unit = unit;
    this.guest = guest;
  }

  config(): SpiControllerConfig {
    return this.unit.config();
  }

  exchange(mosi: number, bits: number, seconds: number): number | null {
    let miso: number | null = null;
    for (let left = bits; left > 0; ) {
      const { enabled, bits: own = 8 } = this.unit.config();
      if (!enabled) return this.lost();
      if (this.count === 0) {
        this.out = this.unit.next();
        this.in = 0;
        this.unit.begin();
      }
      const n = Math.min(left, own - this.count);
      left -= n;
      if (this.out !== null)
        miso =
          (miso ?? 0) + (Math.floor(this.out / 2 ** (own - this.count - n)) % 2 ** n) * 2 ** left;
      this.guest.run((seconds * n) / bits);
      this.in = this.in * 2 ** n + (Math.floor(mosi / 2 ** left) % 2 ** n);
      this.count += n;
      if (this.count < own) continue;
      this.count = 0;
      if (this.unit.config().enabled) this.unit.end(this.in);
    }
    return miso;
  }

  /** The next 8 bits of MISO. */
  peek(): number | null {
    const { enabled, bits: own = 8 } = this.unit.config();
    if (!enabled) return null;
    const { count } = this;
    const out = count ? this.out : this.unit.next();
    return out === null ? null : Math.floor((out * 2 ** (count + 8)) / 2 ** own) % 256;
  }

  deselect(): void {
    this.count = 0;
    this.unit.deselect();
  }

  /** The program switched the unit off. */
  private lost(): null {
    this.count = 0;
    return null;
  }
}
