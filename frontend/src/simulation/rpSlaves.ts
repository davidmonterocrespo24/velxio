/**
 * The I2C and SPI units of an RP2040 or an RP2350 as the slaves of a master on
 * another board (buses/types.ts): the same blocks in both chips, behind
 * rp2040js and rp2350js. A simulator makes one set of ports and points it at
 * the blocks of every SoC it builds.
 */
import { I2cSlaveHost } from './buses/i2cSlaveHost';
import type { LentGuest } from './buses/lentGuest';
import { SpiSlaveHost } from './buses/spiSlaveHost';
import type {
  I2cPeripheralPort,
  I2cRouting,
  PeripheralPort,
  SpiControllerConfig,
  SpiPeripheralPort,
  SpiRouting,
} from './buses/types';
import { DwI2c } from './dwI2c';
import { Pl022Slave } from './pl022Slave';

abstract class RpSlavePort implements PeripheralPort {
  readonly guest: LentGuest;
  private listener: (() => void) | null = null;

  constructor(guest: LentGuest) {
    this.guest = guest;
  }

  onChange(listener: (() => void) | null): void {
    this.listener = listener;
  }

  /** Its lines are on other pads, or its program set it up another way. */
  readonly changed = (): void => this.listener?.();
}

export class RpI2cSlavePort extends RpSlavePort implements I2cPeripheralPort {
  readonly target: I2cSlaveHost;
  private readonly unit = new DwI2c();
  private readonly routing: () => I2cRouting;

  constructor(guest: LentGuest, routing: () => I2cRouting) {
    super(guest);
    this.routing = routing;
    this.target = new I2cSlaveHost(this.unit, guest);
    this.unit.onChange(this.changed);
  }

  /** The RPI2C of the SoC that runs from here on. */
  attach(engine: object): void {
    this.target.reset();
    this.unit.attach(engine);
  }

  get pins(): I2cPeripheralPort['pins'] {
    const { sda = -1, scl = -1 } = this.routing();
    return { sda, scl };
  }

  addresses(): readonly number[] {
    return this.unit.addresses();
  }
}

export class RpSpiSlavePort extends RpSlavePort implements SpiPeripheralPort {
  private readonly unit: Pl022Slave;
  private readonly host: SpiSlaveHost;
  private readonly routing: () => SpiRouting;

  /** `letsGo`: Pl022Slave. */
  constructor(guest: LentGuest, routing: () => SpiRouting, letsGo: boolean) {
    super(guest);
    this.routing = routing;
    this.unit = new Pl022Slave(letsGo);
    this.host = new SpiSlaveHost(this.unit, guest);
    this.unit.onChange(this.changed);
  }

  /** The RPSPI of the SoC that runs from here on. */
  attach(engine: object): void {
    this.host.deselect();
    this.unit.attach(engine);
  }

  /** RX is the data input and TX the output in either role, and CSn with no pad reads low: selected. */
  get pins(): SpiPeripheralPort['pins'] {
    const { sck = -1, mosi: tx = -1, miso: rx = -1, cs } = this.routing();
    return { sck, mosi: rx, miso: tx, ss: cs?.[0] ?? -1 };
  }

  config(): SpiControllerConfig {
    return this.host.config();
  }
  exchange(mosi: number, bits: number, seconds: number): number | null {
    return this.host.exchange(mosi, bits, seconds);
  }
  peek(): number | null {
    return this.host.peek();
  }
  deselect(): void {
    this.host.deselect();
  }
}
