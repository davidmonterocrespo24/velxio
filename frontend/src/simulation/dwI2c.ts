/**
 * What rp2040js leaves out of the RP2040's I2C block, and rp2350js of the
 * RP2350's: a DW_apb_i2c in both (RP2040 datasheet, 4.3). The engines have the
 * master, for a program that polls. This adds the interrupt mask, the two flags
 * that go by the level of a FIFO, and the block as a slave.
 */
import type { I2cSlaveUnit } from './buses/i2cSlaveHost';

const IC_CON = 0x00;
const IC_SAR = 0x08;
const IC_DATA_CMD = 0x10;
const IC_INTR_MASK = 0x30;
const IC_CLR_INTR = 0x40;
const IC_ENABLE = 0x6c;
const IC_STATUS = 0x70;
const IC_SLV_DATA_NACK_ONLY = 0x84;
const IC_ACK_GENERAL_CALL = 0x98;
const IC_ENABLE_STATUS = 0x9c;
const IC_CLR_RESTART_DET = 0xa8;

// IC_CON
const MASTER_MODE = 1 << 0;
const IC_10BITADDR_SLAVE = 1 << 3;
const IC_SLAVE_DISABLE = 1 << 6;
const STOP_DET_IFADDRESSED = 1 << 7;
const RX_FIFO_FULL_HLD_CTRL = 1 << 9;

// IC_DATA_CMD
const CMD_READ = 1 << 8;
const FIRST_DATA_BYTE = 1 << 11;

// IC_RAW_INTR_STAT
const RX_UNDER = 1 << 0;
const RX_OVER = 1 << 1;
const RX_FULL = 1 << 2;
const TX_OVER = 1 << 3;
const TX_EMPTY = 1 << 4;
const RD_REQ = 1 << 5;
const TX_ABRT = 1 << 6;
const RX_DONE = 1 << 7;
const ACTIVITY = 1 << 8;
const STOP_DET = 1 << 9;
const START_DET = 1 << 10;
const GEN_CALL = 1 << 11;
const RESTART_DET = 1 << 12;
const ALL_FLAGS = 0x1fff;
/** What IC_INTR_MASK is after a reset. */
const MASK_RESET = 0x8ff;

// IC_TX_ABRT_SOURCE
const ABRT_MASTER_DIS = 1 << 11;
const ABRT_SLVFLUSH_TXFIFO = 1 << 13;
const ABRT_SLVRD_INTX = 1 << 15;

// IC_STATUS
const ST_ACTIVITY = 1 << 0;
const ST_SLV_ACTIVITY = 1 << 6;

interface Fifo {
  readonly empty: boolean;
  readonly full: boolean;
  readonly itemCount: number;
  push(value: number): void;
  pull(): number;
  reset(): void;
}

/** RPI2C of either engine, with what its typings keep to themselves. */
export interface DwI2cEngine {
  control: number;
  enable: number;
  slaveAddress: number;
  rxThreshold: number;
  txThreshold: number;
  abortSource: number;
  intRaw: number;
  intEnable: number;
  readonly rxFIFO: Fifo;
  readonly txFIFO: Fifo;
  checkInterrupts(): void;
  readUint32(offset: number): number;
  writeUint32(offset: number, value: number): void;
}

/**
 * One controller. It outlives the SoC and is pointed at the block of every new
 * one (attach), as the controller ports are.
 */
export class DwI2c implements I2cSlaveUnit {
  private i2c: DwI2cEngine | null = null;
  private listener: (() => void) | null = null;
  private told = '';
  /** What it is in the transaction on the wires: nothing, or the slave that is written to, or read. */
  private part: 'none' | 'rx' | 'tx' = 'none';
  /** It was addressed by its own address since the START, not by the general call (STOP_DET_IFADDRESSED). */
  private addressed = false;
  /** The next byte is the first after the address. */
  private first = false;
  /** A byte has come for which the RX FIFO has no room: SCL is low until there is. */
  private waiting: number | null = null;
  /** The master waits for a byte, and has it once there is one in the TX FIFO. */
  private wanted = false;
  private nackOnly = false;
  private ackGeneralCall = true;

  /** `listener` is told when the addresses it answers may have changed. */
  onChange(listener: (() => void) | null): void {
    this.listener = listener;
  }

  attach(engine: unknown): void {
    const i2c = (this.i2c = engine as DwI2cEngine);
    this.rest();
    this.nackOnly = false;
    this.ackGeneralCall = true;
    i2c.intEnable = MASK_RESET;
    const check = i2c.checkInterrupts.bind(i2c);
    i2c.checkInterrupts = () => {
      const flags = i2c.intRaw & ~(TX_EMPTY | RX_FULL);
      const on = i2c.enable & 1;
      const txEmpty = on && i2c.txFIFO.itemCount <= i2c.txThreshold ? TX_EMPTY : 0;
      const rxFull = i2c.rxFIFO.itemCount > i2c.rxThreshold ? RX_FULL : 0;
      i2c.intRaw = flags | txEmpty | rxFull;
      check();
    };
    const read = i2c.readUint32.bind(i2c);
    const write = i2c.writeUint32.bind(i2c);
    i2c.readUint32 = (offset) => this.reads(i2c, offset, read);
    i2c.writeUint32 = (offset, value) => {
      if (!this.writes(i2c, offset, value)) write(offset, value);
      i2c.checkInterrupts();
      if (offset !== IC_DATA_CMD) this.changed();
    };
    this.changed();
  }

  // ── The registers ─────────────────────────────────────────────────────────

  private reads(i2c: DwI2cEngine, offset: number, engine: (offset: number) => number): number {
    switch (offset) {
      case IC_DATA_CMD: {
        const entry = engine(offset);
        if (this.waiting !== null) i2c.rxFIFO.push(this.waiting); // there is room for it now
        this.waiting = null;
        i2c.checkInterrupts();
        return entry;
      }
      case IC_STATUS:
        return engine(offset) | (this.part === 'none' ? 0 : ST_SLV_ACTIVITY | ST_ACTIVITY);
      case IC_CLR_INTR:
        i2c.intRaw &= ~RESTART_DET;
        return engine(offset);
      case IC_CLR_RESTART_DET: {
        const was = i2c.intRaw & RESTART_DET ? 1 : 0;
        i2c.intRaw &= ~RESTART_DET;
        i2c.checkInterrupts();
        return was;
      }
      case IC_SLV_DATA_NACK_ONLY:
        return this.nackOnly ? 1 : 0;
      case IC_ACK_GENERAL_CALL:
        return this.ackGeneralCall ? 1 : 0;
      case IC_ENABLE_STATUS:
        return i2c.enable & 1;
    }
    return engine(offset);
  }

  /** Returns true for a write that the engine has nothing to do with. */
  private writes(i2c: DwI2cEngine, offset: number, value: number): boolean {
    const on = (i2c.enable & 1) !== 0;
    switch (offset) {
      case IC_CON:
      case IC_SAR:
        return on; // "Writes at other times have no effect"
      case IC_DATA_CMD:
        if (i2c.control & MASTER_MODE) return false;
        this.load(i2c, value);
        return true;
      case IC_INTR_MASK:
        i2c.intEnable = value & ALL_FLAGS;
        return true;
      case IC_SLV_DATA_NACK_ONLY:
        if (!on) this.nackOnly = (value & 1) !== 0;
        return true;
      case IC_ACK_GENERAL_CALL:
        this.ackGeneralCall = (value & 1) !== 0;
        return true;
      case IC_ENABLE:
        if (!(value & 1)) {
          i2c.intRaw &= ~(RX_UNDER | RX_OVER | TX_OVER | ACTIVITY | GEN_CALL);
          this.rest();
        }
        return false;
    }
    return false;
  }

  /** The program of a slave writes what it sends. */
  private load(i2c: DwI2cEngine, value: number): void {
    if (i2c.intRaw & TX_ABRT) return; // the FIFO is held in reset until IC_CLR_TX_ABRT is read
    if (!this.on) this.abort(i2c, ABRT_MASTER_DIS);
    else if (value & CMD_READ) this.abort(i2c, ABRT_SLVRD_INTX);
    else if (i2c.txFIFO.full) i2c.intRaw |= TX_OVER;
    else i2c.txFIFO.push(value & 0xff);
  }

  private abort(i2c: DwI2cEngine, reason: number): void {
    i2c.abortSource |= reason;
    i2c.txFIFO.reset();
    i2c.rxFIFO.reset();
    i2c.intRaw |= TX_ABRT;
    i2c.checkInterrupts();
  }

  // ── As a slave ────────────────────────────────────────────────────────────

  private get on(): boolean {
    const { i2c } = this;
    return i2c !== null && (i2c.enable & 1) !== 0 && (i2c.control & IC_SLAVE_DISABLE) === 0;
  }

  addresses(): readonly number[] {
    const { i2c, on, ackGeneralCall } = this;
    if (!i2c || !on || i2c.control & IC_10BITADDR_SLAVE) return [];
    const own = i2c.slaveAddress & 0x7f;
    return ackGeneralCall ? [own, 0] : [own];
  }

  private changed(): void {
    const now = this.addresses().join();
    if (now === this.told) return;
    this.told = now;
    this.listener?.();
  }

  get stretching(): boolean {
    return this.waiting !== null || (this.wanted && (this.i2c?.txFIFO.empty ?? false));
  }

  private raise(flags: number): void {
    const { i2c } = this;
    if (!i2c) return;
    i2c.intRaw |= flags;
    i2c.checkInterrupts();
  }

  private rest(): void {
    this.part = 'none';
    this.addressed = this.first = this.wanted = false;
    this.waiting = null;
  }

  begin(): void {
    if (!this.on) return;
    const again = this.part !== 'none';
    this.rest();
    this.raise(START_DET | ACTIVITY | (again ? RESTART_DET : 0));
  }

  address(address: number, read: boolean): boolean {
    const { i2c } = this;
    if (!i2c || !this.on) return false;
    if (address === 0) {
      if (read) return false; // a START byte: nobody answers it
      this.raise(GEN_CALL);
    } else this.addressed = true;
    this.part = read ? 'tx' : 'rx';
    this.first = true;
    if (!read) return true;
    if (!i2c.txFIFO.empty) this.abort(i2c, ABRT_SLVFLUSH_TXFIFO);
    this.wanted = true;
    this.raise(RD_REQ);
    return true;
  }

  write(byte: number): boolean {
    const { i2c } = this;
    if (!i2c || this.part !== 'rx' || this.nackOnly) return false;
    const entry = byte | (this.first ? FIRST_DATA_BYTE : 0);
    this.first = false;
    if (!i2c.rxFIFO.full) i2c.rxFIFO.push(entry);
    else if (i2c.control & RX_FIFO_FULL_HLD_CTRL) this.waiting = entry;
    else i2c.intRaw |= RX_OVER;
    i2c.checkInterrupts();
    return true;
  }

  read(): number {
    const { i2c } = this;
    if (!i2c || this.part !== 'tx' || i2c.txFIFO.empty) return 0xff;
    this.wanted = false;
    const byte = i2c.txFIFO.pull();
    i2c.checkInterrupts();
    return byte;
  }

  answered(ack: boolean): void {
    const { i2c } = this;
    if (!i2c || this.part !== 'tx') return;
    this.wanted = ack;
    if (!ack) {
      this.raise(RX_DONE);
      if (!i2c.txFIFO.empty) this.abort(i2c, ABRT_SLVFLUSH_TXFIFO);
    } else if (i2c.txFIFO.empty) this.raise(RD_REQ);
  }

  stop(): void {
    const { i2c, addressed } = this;
    this.rest();
    if (i2c && this.on && (addressed || !(i2c.control & STOP_DET_IFADDRESSED)))
      this.raise(STOP_DET);
  }
}
