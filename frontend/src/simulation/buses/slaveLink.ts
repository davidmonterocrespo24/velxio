/**
 * slaveLink: a board on the bus of a master on another board. BusRegistry puts
 * a link there for the slave's port (SpiPeripheralPort, I2cPeripheralPort),
 * next to the sensors and the chips, and the bus calls it like any of them.
 *
 * The link is what knows of time. Every board runs a frame's worth of its own
 * time in one go, so a whole transaction of the master's goes by while the
 * slave stands still, and a slave has to go on to be one: its interrupt takes a
 * byte before the next one comes, and loads the answer to it. So each event of
 * the master's first runs the slave on to the master's present. A master that
 * says when it has gone on a little (GuestClock.onSlice) takes the slave along
 * between its events too, and then a level the slave puts on another wire finds
 * the master where it was made, not at the end of its frame. The slave's own
 * frames take it to its master's present and no further.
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
 * In seconds: the most an event or a frame of its own runs the slave for (it
 * stood still for longer, and does not make up for it), and the furthest ahead
 * of its master its own frames take it while the two keep the same pace.
 */
const APART = 0.05;

/**
 * How long after its moment a level of the slave's lands at a master that takes
 * it along, in seconds: more than the master goes on for between two slices, so
 * it has not run past any, and all of them are as late.
 */
const NEAR = 50e-6;

/** Less than an instruction of any board, in seconds. */
const BLINK = 1e-9;

/** A master whose clock stands for so many frames of its slave is stopped, not held for a moment. */
const STOPPED = 10;

/** The time of a slave, held to that of its master from one event to the next. */
export class SlaveTime {
  /** The same with the two the other way round, when each is a slave of the other: where they stand is one thing. */
  private twin: SlaveTime | null = null;
  /** The master's clock where the two stood together last, or null before the first event. */
  private cycles: number | null = null;
  /** How far past that clock the last frames end: a master may hand several over at once. */
  private lead = 0;
  /** The slave's time there. */
  private slaveAt = 0;
  /** How much time from there its answer to that event took it (answer). */
  private took = 0;
  /** How many times they have come to stand together, by an event of either's. */
  private meetings = 0;
  /** The master takes the slave along (follow). */
  private led = false;
  /** The master's clock at the slave's last frame, and how many frames it has stood there (left). */
  private seen = -1;
  private still = 0;
  private readonly master: GuestClock;
  private readonly slave: PeripheralGuest;

  constructor(master: GuestClock, slave: PeripheralGuest) {
    this.master = master;
    this.slave = slave;
  }

  tie(twin: SlaveTime): void {
    this.twin = twin;
    twin.twin = this;
  }

  /**
   * An event of the master's comes now: the slave has the time since the last
   * one, less what its own frames ran of it.
   */
  catchUp(): void {
    this.meet(this.goOn());
  }

  /**
   * The master has gone on a little, with no event. A slave that is ahead has
   * had that time (its interrupt may have run on after the last event), and
   * waits for the master to come to where it is.
   */
  follow(): void {
    this.led = true;
    const ahead = this.ahead();
    if (ahead !== null && ahead > -BLINK) return;
    const { meetings } = this;
    const over = this.goOn();
    if (this.meetings === meetings) this.meet(over);
  }

  /** The event took so long on the wire, and the slave has gone on for it. */
  passed(seconds: number): void {
    this.lead += seconds;
    this.slaveAt = Math.min(this.slave.seconds(), this.slaveAt + seconds);
  }

  /**
   * An event that the slave answers in its own time, with SCL held low until
   * it has: `event` runs it for that.
   */
  answer<T>(event: () => T): T {
    this.catchUp();
    const from = this.slave.seconds();
    const answer = event();
    const now = this.slave.seconds();
    this.took = Math.max(0, Math.min(now - this.slaveAt, this.took + now - from));
    return answer;
  }

  /** The last answer took the slave past its master's present: SCL is low there still. */
  holds(): boolean {
    const gap = this.gap();
    return gap !== null && this.took - gap > BLINK;
  }

  /**
   * In how long, from its master's present, a level lands there that the slave
   * makes now. Null when nothing holds the two together: the master runs its
   * frame without the slave, or their own frames took them too far apart.
   */
  lands(): number | null {
    const ahead = this.led ? this.ahead() : null;
    return ahead !== null && ahead <= APART ? Math.max(0, ahead + NEAR) : null;
  }

  /**
   * How long the next frame of the slave's own is, in seconds: to its master's
   * present. Null while it goes by itself: before their first event, and beside
   * a master that is stopped. Where they stand to each other then is for the
   * next event to say.
   */
  left(): number | null {
    const now = this.master.now();
    this.still = now === this.seen ? this.still + 1 : 0;
    this.seen = now;
    if (this.still >= STOPPED) this.cycles = null;
    const ahead = this.ahead();
    if (ahead === null) return null;
    this.slaveAt += Math.min(0, ahead + APART);
    return Math.min(APART, Math.max(0, -ahead));
  }

  /** The master's clock begins again. */
  reset(): void {
    this.cycles = null;
    this.led = false;
  }

  /** The master's time from the last event to its present: null before the first, with no clock to read, or once one of the two has begun again. */
  private gap(): number | null {
    const { master, cycles } = this;
    const now = master.now();
    const hz = master.clockHz();
    if (cycles === null || now < cycles || !(hz > 0) || this.slave.seconds() < this.slaveAt)
      return null;
    return (now - cycles) / hz - this.lead;
  }

  /** How far the slave is past its master's present, or null as `gap`. */
  private ahead(): number | null {
    const gap = this.gap();
    return gap === null ? null : this.slave.seconds() - this.slaveAt - gap;
  }

  /**
   * Runs the slave to its master's present, if it is behind, and returns how
   * far the last instruction took it past that: the next run has this behind
   * it. One that is its master's master too goes by little steps, and no
   * further than an event of its own: they stand together where that was.
   */
  private goOn(): number {
    const { slave, meetings } = this;
    const step = this.twin ? NEAR : APART;
    let over = 0;
    for (let left = APART; left > 0; left -= step) {
      const behind = -(this.ahead() ?? 0);
      if (behind < BLINK) break;
      const from = slave.seconds();
      slave.run(Math.min(left, step, behind));
      if (this.meetings !== meetings) return 0;
      if (slave.seconds() === from) break;
      over = Math.max(0, this.ahead() ?? 0);
    }
    return over;
  }

  /**
   * The event is here, and the two stand together: a slave that is past it by
   * itself has it where it is, and what it did not run, held or busy, it does
   * not make up for.
   */
  private meet(over: number): void {
    const gap = this.gap();
    // Of the frames handed over, and of the time an answer took, the master has the rest to come yet.
    this.lead = gap !== null && gap < 0 ? -gap : 0;
    this.took = gap === null ? 0 : Math.min(APART, Math.max(0, this.took - Math.max(0, gap)));
    this.cycles = this.master.now();
    this.slaveAt = this.slave.seconds() - this.took - over;
    this.meetings++;
    this.twin?.met(this.lead + this.took + over);
  }

  /** They did in an event of the other way round, with the master, its slave there, so far ahead. */
  private met(ahead: number): void {
    const { master, slave } = this;
    this.cycles = master.now() - ahead * master.clockHz();
    this.lead = this.took = 0;
    this.slaveAt = slave.seconds();
    this.meetings++;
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

/** A board as a target on another's I2C bus. The master waits for its answers, if it can: SCL is held low (holds). */
export class I2cSlaveLink implements I2cTarget {
  readonly mayNak = true;
  private readonly port: I2cPeripheralPort;
  private readonly time: SlaveTime;

  constructor(port: I2cPeripheralPort, time: SlaveTime) {
    this.port = port;
    this.time = time;
  }

  busy(): void {
    this.time.catchUp();
    this.port.target.busy?.();
  }
  holds(seconds: number): boolean {
    if (this.time.holds()) return true;
    this.time.catchUp();
    return this.port.target.holds?.(seconds) ?? false;
  }
  start(address: number, read: boolean): boolean {
    return this.time.answer(() => this.port.target.start(address, read));
  }
  write(byte: number): boolean {
    return this.time.answer(() => this.port.target.write(byte));
  }
  read(): number {
    return this.time.answer(() => this.port.target.read());
  }
  stop(): void {
    this.time.answer(() => this.port.target.stop());
  }
  /** The master began again, or the slave is taken off its bus: a transaction that was open has no end. */
  boardReset(): void {
    this.time.reset();
    this.port.target.boardReset?.();
  }
}
