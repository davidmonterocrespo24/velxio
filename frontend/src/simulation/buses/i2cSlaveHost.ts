/**
 * An I2C unit of a chip as the slave of a master on another board, in two
 * parts. I2cSlaveUnit is the engine's: what the block does at each thing that
 * happens on the wires, by its manual. I2cSlaveHost is the same for every
 * engine: it is the target the master's bus calls (I2cPeripheralPort), and it
 * gives the slave the time that each of those things takes.
 *
 * A master's event has to come back with its answer, so the call runs the
 * slave's program: for as long as the bits take on the wire, and then on while
 * the unit holds SCL low, as it does until the program has loaded the byte it is
 * asked for. The guest is ahead by that much, which SlaveTime (slaveLink.ts)
 * takes off what it runs next.
 */
import type { LentGuest } from './lentGuest';
import type { I2cTarget } from './types';

export interface I2cSlaveUnit {
  /** The 7-bit addresses it answers now, 0 for the general call. */
  addresses(): readonly number[];
  /** It holds SCL low until its program has done something: the master's next bit waits. */
  readonly stretching: boolean;
  /** A START, or a repeated one, whoever is addressed after it. */
  begin(): void;
  /** The address byte, one of `addresses()`. Returns the ACK. */
  address(address: number, read: boolean): boolean;
  /** A data byte has come. Returns the ACK. */
  write(byte: number): boolean;
  /** The byte the master clocks out, with SCL not held. */
  read(): number;
  /** The master's answer to that byte: a NACK for the last one it wants. */
  answered(ack: boolean): void;
  stop(): void;
}

/** The bits of an event on the wire: a START and the address with its ACK, a byte with its ACK, a STOP. */
const START_BITS = 10;
const BYTE_BITS = 9;
const STOP_BITS = 1;
/** Seconds of an SCL period. The bus does not say the master's rate. */
const BIT = 1 / 100_000;
/** What a program that holds SCL low is given between two looks at it, in seconds. */
const LOOK = 1e-6;
/**
 * How long SCL is held low before the master gives up, in seconds of the
 * slave's (t_TIMEOUT of SMBus). The rest of the transaction then reads 0xFF and
 * is not acknowledged. On the wires a program that never answers holds the bus
 * for ever.
 */
const PATIENCE = 25e-3;

export class I2cSlaveHost implements I2cTarget {
  readonly mayNak = true;
  private readonly unit: I2cSlaveUnit;
  private readonly guest: LentGuest;
  /** A transaction is on the wires, this unit's or not. */
  private open = false;
  /** The unit has had the START of the address that comes next. */
  private begun = false;
  /** It was addressed, and answers. */
  private on = false;
  /** The master has read a byte, and its ACK bit is not known yet: it is what comes next that tells. */
  private unanswered = false;
  /** The slave's time when the last event was over, or SCL was seen low last. */
  private last = -Infinity;
  /** holds() let the next event through. */
  private let = false;

  constructor(unit: I2cSlaveUnit, guest: LentGuest) {
    this.unit = unit;
    this.guest = guest;
  }

  busy(): void {
    if (!this.begun) this.unit.begin();
    this.open = this.begun = true;
  }

  holds(seconds: number): boolean {
    const now = this.guest.seconds();
    // The bits take their time from where the program lets go of SCL.
    if (this.unit.stretching) this.last = now;
    this.let = !this.guest.executing() || now >= this.last + seconds;
    return !this.let;
  }

  start(address: number, read: boolean): boolean {
    const mayGo = this.let || !this.guest.executing();
    this.let = false;
    this.answer(false);
    this.ready(); // a repeated START is SDA falling with SCL high
    this.on = false;
    this.busy();
    this.begun = false;
    if (!mayGo) return false; // to a master that does not wait
    // The program may be at the last STOP still: it has the time of the address byte for that.
    this.pass(START_BITS);
    if (this.unit.stretching) return false; // SCL never went high
    this.on = this.unit.addresses().includes(address) && this.unit.address(address, read);
    return this.on;
  }

  write(byte: number): boolean {
    if (!this.ready()) return false;
    this.pass(BYTE_BITS);
    return this.unit.write(byte);
  }

  read(): number {
    this.answer(true);
    if (!this.ready()) return 0xff;
    const byte = this.unit.read();
    this.pass(BYTE_BITS);
    this.unanswered = true;
    return byte;
  }

  stop(): void {
    this.answer(false);
    if (this.ready()) this.pass(STOP_BITS);
    this.open = this.begun = this.on = false;
    this.unit.stop();
  }

  /** The master was reset, or the wires are gone: the unit would wait for the STOP for ever. */
  boardReset(): void {
    if (this.open) this.stop();
  }

  /** The slave's own chip was made anew: nothing is under way. */
  reset(): void {
    this.open = this.begun = this.on = this.unanswered = this.let = false;
    this.last = -Infinity;
  }

  private answer(ack: boolean): void {
    if (this.unanswered) this.unit.answered(ack);
    this.unanswered = false;
  }

  /** SCL is let go, in the time the master gives it. */
  private ready(): boolean {
    const { unit, guest } = this;
    const end = guest.seconds() + PATIENCE;
    while (this.on && unit.stretching) {
      const now = guest.seconds();
      if (now < end) guest.run(LOOK, true);
      if (guest.seconds() === now) this.on = false; // it cannot be run, or had its time
    }
    return this.on;
  }

  /** The bits' time goes by for the slave. One that is running has had it (holds). */
  private pass(bits: number): void {
    this.guest.run(bits * BIT);
    this.last = this.guest.seconds();
  }
}
