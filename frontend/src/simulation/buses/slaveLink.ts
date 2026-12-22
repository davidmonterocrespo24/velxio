/**
 * slaveLink: a board on the bus of a master on another board. BusRegistry puts
 * a link there for the slave's port (SpiPeripheralPort, I2cPeripheralPort),
 * next to the sensors and the chips, and the bus calls it like any of them.
 *
 * The link is what knows of time. Every board runs a frame's worth of its own
 * time in one go, so a whole transaction of the master's goes by while the
 * slave stands still, and a slave has to go on to be one: its interrupt takes a
 * byte before the next one comes, and loads the answer to it. So each event of
 * the master's first runs the slave on to the master's present.
 */

import { reverseBits } from './spiBus';
import type {
  GuestClock,
  I2cPeripheralPort,
  I2cTarget,
  PeripheralGuest,
  SpiDevice,
  SpiPeripheralPort,
} from './types';

/**
 * In seconds: the most an event runs the slave for (it stood still for longer,
 * and does not make up for it), and the furthest ahead of its master its own
 * frames take it while the two keep the same pace.
 */
const APART = 0.05;

/** The time of a slave, held to that of its master from one event to the next. */
export class SlaveTime {
  /** The master's clock at the last event, or -1 before the first. */
  private cycles = -1;
  /** How far past that clock the last frames end: a master may hand several over at once. */
  private lead = 0;
  /** The slave's time at the end of the last event. */
  private slaveAt = 0;
  private readonly master: GuestClock;
  private readonly slave: PeripheralGuest;

  constructor(master: GuestClock, slave: PeripheralGuest) {
    this.master = master;
    this.slave = slave;
  }

  /**
   * An event of the master's comes now: the slave has the time since the last
   * one, less what its own frames ran of it.
   */
  catchUp(): void {
    const gap = this.gap();
    if (gap !== null) {
      const due = gap - (this.slave.seconds() - this.slaveAt);
      if (due > 0) this.slave.run(Math.min(due, APART));
    }
    this.lead = gap !== null && gap < 0 ? -gap : 0;
    this.cycles = this.master.now();
    this.slaveAt = this.slave.seconds();
  }

  /** The event took so long on the wire, and the slave has gone on for it. */
  passed(seconds: number): void {
    this.lead += seconds;
    this.slaveAt = this.slave.seconds();
  }

  /** How far ahead of its master's present the slave is, or null when nothing holds the two together any more. */
  ahead(): number | null {
    const gap = this.gap();
    if (gap === null) return null;
    const ahead = this.slave.seconds() - this.slaveAt - gap;
    return ahead <= APART ? Math.max(0, ahead) : null;
  }

  /** The master's clock begins again. */
  reset(): void {
    this.cycles = -1;
    this.lead = 0;
  }

  /** The master's time since the last event: null before the first, with no clock to read, or once one of the two has begun again. */
  private gap(): number | null {
    const { master, cycles } = this;
    const now = master.now();
    const hz = master.clockHz();
    if (cycles < 0 || now < cycles || !(hz > 0) || this.slave.seconds() < this.slaveAt) return null;
    return (now - cycles) / hz - this.lead;
  }
}

/** What a master's bus is to an SPI slave on it. */
export interface SpiSlaveLines {
  /** The SCK rate at each frame, 0 for a master that clocks bit by bit (the time of a frame has gone by when it is whole). */
  hz(): number;
  /** A wire brings the slave MOSI. */
  mosi: boolean;
  /** The slave has the first bit on the wire as its lowest. A link lasts while that does not change. */
  lsbFirst?: boolean;
  /** Puts a level on its SS pad, when the bus drives it. */
  ss?: (level: boolean) => void;
}

/** A board as a device on another's SPI bus. */
export class SpiSlaveLink implements SpiDevice {
  private readonly port: SpiPeripheralPort;
  private readonly time: SlaveTime;
  private readonly lines: SpiSlaveLines;

  constructor(port: SpiPeripheralPort, time: SlaveTime, lines: SpiSlaveLines) {
    this.port = port;
    this.time = time;
    this.lines = lines;
  }

  select(): void {
    this.time.catchUp();
    this.lines.ss?.(false);
  }

  deselect(): void {
    this.time.catchUp();
    this.lines.ss?.(true);
    this.port.deselect();
  }

  transfer(mosi: number, bits: number): number | null {
    this.time.catchUp();
    const hz = this.lines.hz();
    const seconds = hz > 0 ? bits / hz : 0;
    const miso = this.port.exchange(
      this.lines.mosi ? this.wire(mosi, bits) : 2 ** bits - 1,
      bits,
      seconds,
    );
    this.time.passed(seconds);
    return miso === null ? null : this.wire(miso, bits);
  }

  peekMiso(): number | null {
    this.time.catchUp();
    const miso = this.port.peek();
    return miso === null ? null : this.wire(miso, 8);
  }

  boardReset(): void {
    this.time.reset();
    this.port.deselect();
  }

  /** The bus has a value as the slave's registers do, the port as the wire does. */
  private wire(value: number, bits: number): number {
    return this.lines.lsbFirst ? reverseBits(value, bits) : value;
  }
}

/** A board as a target on another's I2C bus. The master waits for its answers. */
export class I2cSlaveLink implements I2cTarget {
  readonly mayNak = true;
  private readonly port: I2cPeripheralPort;
  private readonly time: SlaveTime;

  constructor(port: I2cPeripheralPort, time: SlaveTime) {
    this.port = port;
    this.time = time;
  }

  start(address: number, read: boolean): boolean {
    this.time.catchUp();
    return this.port.target.start(address, read);
  }
  write(byte: number): boolean {
    this.time.catchUp();
    return this.port.target.write(byte);
  }
  read(): number {
    this.time.catchUp();
    return this.port.target.read();
  }
  stop(): void {
    this.time.catchUp();
    this.port.target.stop();
  }
  boardReset(): void {
    this.time.reset();
    this.port.target.boardReset?.();
  }
}
