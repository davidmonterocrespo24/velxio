/**
 * The RP2040's I2C and SPI blocks as slaves, register by register: the
 * datasheet's rules (4.3 and 4.4) that a program built on arduino-pico or the
 * pico-sdk leans on, without a program.
 */
import { RP2040 } from 'rp2040js';
import { describe, expect, it } from 'vitest';

import { DwI2c } from '../simulation/dwI2c';
import { Pl022Slave } from '../simulation/pl022Slave';

const IRQ = { i2c0: 23, spi0: 18 };
const pending = (mcu: RP2040, irq: number) => ((mcu.core.pendingInterrupts >> irq) & 1) === 1;

describe('DW_apb_i2c as a slave', () => {
  const IC = {
    con: 0x00,
    sar: 0x08,
    data: 0x10,
    stat: 0x2c,
    mask: 0x30,
    raw: 0x34,
    rxTl: 0x38,
    clrAbrt: 0x54,
    enable: 0x6c,
    status: 0x70,
    abrtSource: 0x80,
    generalCall: 0x98,
    clrRestart: 0xa8,
  };
  const RX_FULL = 1 << 2;
  const RD_REQ = 1 << 5;
  const TX_ABRT = 1 << 6;
  const RX_DONE = 1 << 7;
  const STOP_DET = 1 << 9;
  const GEN_CALL = 1 << 11;
  const RESTART_DET = 1 << 12;
  const IFADDRESSED = 1 << 7;
  const HOLD_WHEN_FULL = 1 << 9;

  function slave(con = 0x4, address = 0x17) {
    const mcu = new RP2040();
    const regs = mcu.i2c[0];
    const unit = new DwI2c();
    unit.attach(regs);
    regs.writeUint32(IC.con, con);
    regs.writeUint32(IC.sar, address);
    regs.writeUint32(IC.mask, 0);
    regs.writeUint32(IC.enable, 1);
    const flags = () => regs.readUint32(IC.raw);
    return { mcu, regs, unit, flags };
  }

  it('answers its address and the general call while it is on, and no other', () => {
    const { regs, unit } = slave();
    expect(unit.addresses()).toEqual([0x17, 0]);
    regs.writeUint32(IC.sar, 0x20); // on: the write has no effect
    expect(unit.addresses()).toEqual([0x17, 0]);
    regs.writeUint32(IC.generalCall, 0);
    expect(unit.addresses()).toEqual([0x17]);
    regs.writeUint32(IC.enable, 0);
    expect(unit.addresses()).toEqual([]);
  });

  it('tells the first byte after the address, and asks for service by the level of the FIFO', () => {
    const { mcu, regs, unit, flags } = slave();
    regs.writeUint32(IC.mask, RX_FULL);
    unit.begin();
    expect(unit.address(0x17, false)).toBe(true);
    expect([unit.write(0xaa), unit.write(0xbb)]).toEqual([true, true]);
    expect(pending(mcu, IRQ.i2c0)).toBe(true);
    expect(regs.readUint32(IC.data)).toBe(0xaa | (1 << 11));
    expect(flags() & RX_FULL).toBe(RX_FULL); // the second is in there still
    expect(regs.readUint32(IC.data)).toBe(0xbb);
    expect(flags() & RX_FULL).toBe(0);
    expect(pending(mcu, IRQ.i2c0)).toBe(false);
  });

  it('holds SCL for a read until its program has written the byte', () => {
    const { regs, unit, flags } = slave();
    unit.begin();
    unit.address(0x17, true);
    expect(unit.stretching).toBe(true);
    expect(flags() & RD_REQ).toBe(RD_REQ);
    regs.writeUint32(IC.data, 0x5a);
    expect(unit.stretching).toBe(false);
    expect(unit.read()).toBe(0x5a);
    unit.answered(true); // the master wants another
    expect(unit.stretching).toBe(true);
    regs.writeUint32(IC.data, 0x5b);
    expect(unit.read()).toBe(0x5b);
    unit.answered(false);
    expect(unit.stretching).toBe(false);
    expect(flags() & RX_DONE).toBe(RX_DONE);
  });

  it('throws away what was in the FIFO at a read request, and takes no more until that is acknowledged', () => {
    const { regs, unit, flags } = slave();
    regs.writeUint32(IC.data, 0x11); // for a read that has not begun
    unit.begin();
    unit.address(0x17, true);
    expect(flags() & (TX_ABRT | RD_REQ)).toBe(TX_ABRT | RD_REQ);
    expect(regs.readUint32(IC.abrtSource)).toBe(1 << 13);
    regs.writeUint32(IC.data, 0x22); // lost
    expect(unit.stretching).toBe(true);
    regs.readUint32(IC.clrAbrt);
    regs.writeUint32(IC.data, 0x33);
    expect(unit.read()).toBe(0x33);
  });

  it("tells a repeated START, and a STOP that was another slave's only when it is asked to", () => {
    const { regs, unit, flags } = slave();
    unit.begin();
    unit.address(0x17, false);
    unit.begin();
    expect(flags() & RESTART_DET).toBe(RESTART_DET);
    expect(regs.readUint32(IC.clrRestart)).toBe(1);
    expect(flags() & RESTART_DET).toBe(0);
    unit.stop();
    expect(flags() & STOP_DET).toBe(STOP_DET); // of every transaction on the wires

    const quiet = slave(0x4 | IFADDRESSED);
    quiet.unit.begin();
    quiet.unit.stop();
    expect(quiet.flags() & STOP_DET).toBe(0);
    quiet.unit.begin();
    quiet.unit.address(0x17, false);
    quiet.unit.stop();
    expect(quiet.flags() & STOP_DET).toBe(STOP_DET);
  });

  it('takes a general call as a write to it', () => {
    const { regs, unit, flags } = slave();
    unit.begin();
    expect(unit.address(0, false)).toBe(true);
    unit.write(6);
    expect(flags() & GEN_CALL).toBe(GEN_CALL);
    expect(regs.readUint32(IC.data) & 0xff).toBe(6);
  });

  it('drops the byte that finds the FIFO full, or holds SCL for it', () => {
    const fill = ({ unit }: ReturnType<typeof slave>) => {
      unit.begin();
      unit.address(0x17, false);
      for (let i = 0; i < 17; i++) unit.write(i);
    };
    const drops = slave();
    fill(drops);
    expect(drops.unit.stretching).toBe(false);
    expect(drops.flags() & 2).toBe(2); // RX_OVER
    const holds = slave(0x4 | HOLD_WHEN_FULL);
    fill(holds);
    expect(holds.unit.stretching).toBe(true);
    const bytes = Array.from({ length: 17 }, () => holds.regs.readUint32(IC.data) & 0xff);
    expect(bytes).toEqual([...Array(17).keys()]);
    expect(holds.unit.stretching).toBe(false);
  });
});

describe('the PL022 as a slave', () => {
  const SSP = {
    cr0: 0x000,
    cr1: 0x004,
    dr: 0x008,
    sr: 0x00c,
    cpsr: 0x010,
    imsc: 0x014,
    ris: 0x018,
    icr: 0x020,
  };
  const SPH = 1 << 7;
  const [SSE, MS, SOD] = [1 << 1, 1 << 2, 1 << 3];
  const [RNE, BSY] = [1 << 2, 1 << 4];
  const [ROR, RT] = [1 << 0, 1 << 1];

  function slave(cr0: number, letsGo = false) {
    const mcu = new RP2040();
    const regs = mcu.spi[0];
    const unit = new Pl022Slave(letsGo);
    unit.attach(regs);
    regs.writeUint32(SSP.cpsr, 2);
    regs.writeUint32(SSP.cr0, cr0 | 7 | (61 << 8)); // 8 bits, about 1 MHz
    regs.writeUint32(SSP.cr1, MS);
    regs.writeUint32(SSP.cr1, MS | SSE);
    /** One frame of the master's. */
    const frame = (mosi: number) => {
      const miso = unit.next();
      unit.begin();
      unit.end(mosi);
      return miso;
    };
    const received = () => {
      const all: number[] = [];
      while (regs.readUint32(SSP.sr) & RNE) all.push(regs.readUint32(SSP.dr));
      return all;
    };
    return { mcu, regs, unit, frame, received };
  }

  it('keeps what its program writes for the frames of the master', () => {
    const { regs, frame, received } = slave(SPH);
    for (const byte of [1, 2, 3]) regs.writeUint32(SSP.dr, byte);
    expect(regs.readUint32(SSP.sr) & (RNE | BSY)).toBe(BSY); // none went out by itself
    expect([frame(10), frame(20), frame(30)]).toEqual([1, 2, 3]);
    expect(regs.readUint32(SSP.sr) & BSY).toBe(0);
    expect(received()).toEqual([10, 20, 30]);
  });

  it('has one frame of a transaction with SPH = 0, and the next once SS was high', () => {
    const { regs, unit, frame, received } = slave(0);
    for (const byte of [1, 2]) regs.writeUint32(SSP.dr, byte);
    expect(frame(10)).toBe(1);
    frame(20);
    frame(30);
    unit.deselect();
    expect(frame(40)).toBe(2);
    expect(received()).toEqual([10, 40]);
  });

  it('sends the word of eight writes ago when it has none', () => {
    const { regs, frame } = slave(SPH);
    expect(frame(0)).toBe(0);
    for (let i = 1; i <= 8; i++) {
      regs.writeUint32(SSP.dr, i);
      expect(frame(0)).toBe(i);
    }
    expect([frame(0), frame(0)]).toEqual([1, 1]);
    regs.writeUint32(SSP.dr, 9);
    expect([frame(0), frame(0)]).toEqual([9, 2]);
  });

  it('raises the receive timeout after 32 bits of silence, until the FIFO is read', () => {
    const { mcu, regs, frame } = slave(SPH);
    regs.writeUint32(SSP.imsc, RT);
    const clock = mcu.clock as unknown as { tick(nanos: number): void };
    frame(1);
    clock.tick(20_000);
    frame(2);
    clock.tick(30_000);
    expect(regs.readUint32(SSP.ris) & RT).toBe(0);
    clock.tick(3_000);
    expect(regs.readUint32(SSP.ris) & RT).toBe(RT);
    expect(pending(mcu, IRQ.spi0)).toBe(true);
    expect(regs.readUint32(SSP.dr)).toBe(1);
    expect(pending(mcu, IRQ.spi0)).toBe(true);
    expect(regs.readUint32(SSP.dr)).toBe(2);
    expect(pending(mcu, IRQ.spi0)).toBe(false);
    clock.tick(100_000);
    expect(regs.readUint32(SSP.ris) & RT).toBe(0);
  });

  it('keeps the eight words it has when a ninth comes, and says so', () => {
    const { mcu, regs, frame, received } = slave(SPH);
    regs.writeUint32(SSP.imsc, ROR);
    for (let i = 1; i <= 8; i++) frame(i);
    expect(pending(mcu, IRQ.spi0)).toBe(false);
    frame(9);
    expect(pending(mcu, IRQ.spi0)).toBe(true);
    expect(received()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    regs.writeUint32(SSP.icr, ROR);
    expect(pending(mcu, IRQ.spi0)).toBe(false);
  });

  it('leaves the line alone with SOD where the pad has its output enable', () => {
    for (const letsGo of [false, true]) {
      const { regs, unit } = slave(SPH, letsGo);
      regs.writeUint32(SSP.dr, 0x42);
      expect(unit.next()).toBe(0x42);
      regs.writeUint32(SSP.cr1, MS | SSE | SOD);
      expect(unit.next()).toBe(letsGo ? null : 0x42);
    }
  });
});
