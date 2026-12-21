/**
 * The browser runtime's DAC and ROM calls follow velxio-chip.h (velxio-prod
 * #497, the tab's half).
 *
 * vx_pin_dac_write:
 * - a value that is not finite (NaN, an infinity) drives nothing, asks for no
 *   solve and calls no hook: NaN used to reach the netlist as `DC NaN` and ask
 *   for a solve on every write;
 * - the level holds the pad's net through a solve, until vx_pin_write or
 *   vx_pin_set_mode takes the pad back: the solve that re-publishes the
 *   outputs used to drop it as soon as any pin of the chip was an
 *   OUTPUT_LOW/HIGH.
 *
 * vx_rom_read(offset, dst, len): the three are uint32_t, and an i32 arrives
 * signed. An offset of 0xFFFFFFFE used to copy the ROM's last 2 bytes; a len of
 * 0xFFFFFFFF threw a RangeError instead of copying the ROM. A destination the
 * chip's memory does not hold fails with one sentence, the worker's too; with
 * no ROM, an offset past the end or a len of 0, dst is not looked at.
 *
 * The chips are WAT, assembled here (helpers/wat.ts).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PinManager } from '../simulation/PinManager';
import { ChipInstance, romReadOutsideMemory } from '../simulation/customChips/ChipRuntime';
import { getChipDrivenPins, clearChipDrives } from '../simulation/customChips/chipPinDrives';
import { syntheticChipPin } from '../simulation/customChips/syntheticPins';
import { setElectricalResolveHook } from '../simulation/spice/electricalResolveHook';
import { useElectricalStore } from '../store/useElectricalStore';
import { assembleWat } from './helpers/wat';

const CHIP = 'dacrom';
const VX_INPUT = 0;
const VX_OUTPUT_HIGH = 17;
// Handles in registration order: AOUT is VX_ANALOG, DOUT VX_OUTPUT_HIGH.
const AOUT = 0;
const DOUT = 1;

const IMPORTS = `
  (import "env" "memory" (memory 1))
  (import "env" "vx_pin_register" (func $reg (param i32 i32) (result i32)))
  (import "env" "vx_pin_write" (func $write (param i32 i32)))
  (import "env" "vx_pin_set_mode" (func $mode (param i32 i32)))
  (import "env" "vx_pin_dac_write" (func $dac (param i32 f64)))
  (import "env" "vx_rom_size" (func $rsz (result i32)))
  (import "env" "vx_rom_read" (func $rrd (param i32 i32 i32)))
  (data (i32.const 64) "AOUT\\00DOUT\\00")`;

const EXPORTS = `
  (func (export "dac") (param i32 f64) (call $dac (local.get 0) (local.get 1)))
  (func (export "write") (param i32 i32) (call $write (local.get 0) (local.get 1)))
  (func (export "set_mode") (param i32 i32) (call $mode (local.get 0) (local.get 1)))
  (func (export "rom_size") (result i32) (call $rsz))
  (func (export "rom_read") (param i32 i32 i32)
    (call $rrd (local.get 0) (local.get 1) (local.get 2)))`;

const CHIP_WAT = `(module ${IMPORTS}
  (func (export "chip_setup")
    (drop (call $reg (i32.const 64) (i32.const 4)))
    (drop (call $reg (i32.const 69) (i32.const 17))))
  ${EXPORTS})`;

/** Its setup reads 4 bytes of ROM to 0xFFFFFFF0. */
const SETUP_READS_OUTSIDE_WAT = `(module ${IMPORTS}
  (func (export "chip_setup")
    (call $rrd (i32.const 0) (i32.const -16) (i32.const 4)))
  ${EXPORTS})`;

const ROM = Uint8Array.from({ length: 16 }, (_, i) => 0xa0 + i);
const DST = 1024;
const UNTOUCHED = 0x55;

type Exports = {
  dac: (h: number, v: number) => void;
  write: (h: number, v: number) => void;
  set_mode: (h: number, m: number) => void;
  rom_size: () => number;
  rom_read: (offset: number, dst: number, len: number) => void;
};

const offs: Array<() => void> = [];
afterEach(() => {
  while (offs.length) offs.pop()!();
  setElectricalResolveHook(null);
});

beforeEach(() => {
  clearChipDrives(CHIP);
  useElectricalStore.setState({ nodeVoltages: {}, pinNetMap: new Map() } as never);
});

async function chipOf(opts: { wat?: string; rom?: Uint8Array | null } = {}) {
  const chip = await ChipInstance.create({
    wasm: assembleWat(opts.wat ?? CHIP_WAT),
    componentId: CHIP,
    pinManager: new PinManager(),
    wires: new Map([
      ['AOUT', syntheticChipPin(CHIP, 'AOUT')],
      ['DOUT', syntheticChipPin(CHIP, 'DOUT')],
    ]),
    romBytes: opts.rom === undefined ? ROM : opts.rom,
    log: () => {},
  });
  offs.push(() => chip.dispose());
  return chip;
}

async function started(opts: { rom?: Uint8Array | null } = {}) {
  const chip = await chipOf(opts);
  chip.start();
  return { chip, x: chip.exports as unknown as Exports };
}

/** The voltage the chip drives on a pad's net, if it drives one. */
const drive = (pin: string) => getChipDrivenPins(CHIP).find((d) => d.pin === pin)?.voltage;

/** A solve publishes new node voltages (what onSolve listens for). */
const solve = () => useElectricalStore.setState({ nodeVoltages: { n1: Math.random() } } as never);

/** The chip's memory, with DST..DST+32 set to UNTOUCHED. */
function memoryOf(chip: ChipInstance): Uint8Array {
  const mem = new Uint8Array(chip.memory!.buffer);
  mem.fill(UNTOUCHED, DST, DST + 32);
  return mem;
}

describe('vx_pin_dac_write', () => {
  it('drives the pad net at the voltage, and tells the host', async () => {
    const { chip, x } = await started();
    const heard: Array<[string, number]> = [];
    chip.onDacWrite((pin, v) => heard.push([pin, v]));
    x.dac(AOUT, 1.5);
    expect(drive('AOUT')).toBe(1.5);
    expect(heard).toEqual([['AOUT', 1.5]]);
  });

  it.each([
    ['NaN', NaN],
    ['+Infinity', Infinity],
    ['-Infinity', -Infinity],
  ])('drives nothing for %s, asks for no solve and calls no hook', async (_, v) => {
    const { chip, x } = await started();
    const heard: number[] = [];
    chip.onDacWrite((_pin, volts) => heard.push(volts));
    const resolves = vi.fn();
    setElectricalResolveHook(resolves);
    x.dac(AOUT, v);
    x.dac(AOUT, v);
    expect(drive('AOUT')).toBeUndefined();
    expect(resolves).not.toHaveBeenCalled();
    expect(heard).toEqual([]);
  });

  it('keeps the level it holds when the chip then writes NaN', async () => {
    const { x } = await started();
    x.dac(AOUT, 2.25);
    x.dac(AOUT, NaN);
    expect(drive('AOUT')).toBe(2.25);
  });

  it('holds the level through a solve while another pin is an OUTPUT_HIGH', async () => {
    const { x } = await started();
    // DOUT is VX_OUTPUT_HIGH from its registration: it drives, so every solve
    // re-publishes the chip's pins.
    expect(drive('DOUT')).toBeDefined();
    x.dac(AOUT, 1.5);
    solve();
    solve();
    expect(drive('AOUT')).toBe(1.5);
  });

  it('lets the pad go on a vx_pin_write, and a solve does not bring the level back', async () => {
    const { x } = await started();
    x.dac(AOUT, 1.5);
    x.write(AOUT, 1);
    // AOUT is VX_ANALOG: a digital write drives nothing on it.
    expect(drive('AOUT')).toBeUndefined();
    solve();
    expect(drive('AOUT')).toBeUndefined();
  });

  it('lets the pad go on a vx_pin_set_mode to an input', async () => {
    const { x } = await started();
    x.dac(AOUT, 1.5);
    x.set_mode(AOUT, VX_INPUT);
    expect(drive('AOUT')).toBeUndefined();
    solve();
    expect(drive('AOUT')).toBeUndefined();
  });

  it('gives the pad to a digital level on a vx_pin_set_mode that carries one', async () => {
    const { x } = await started();
    const high = drive('DOUT');
    x.dac(AOUT, 1.5);
    x.set_mode(AOUT, VX_OUTPUT_HIGH);
    expect(drive('AOUT')).toBe(high);
    solve();
    expect(drive('AOUT')).toBe(high);
  });

  it('ignores a handle the chip does not have', async () => {
    const { x } = await started();
    x.dac(7, 1.5);
    x.dac(-1, 1.5);
    expect(getChipDrivenPins(CHIP).map((d) => d.pin).sort()).toEqual(['DOUT']);
  });

  it('leaves the other pins alone', async () => {
    const { x } = await started();
    const high = drive('DOUT');
    x.dac(AOUT, 0.7);
    expect(drive('DOUT')).toBe(high);
    expect(DOUT).toBe(1);
  });
});

describe('vx_rom_size and vx_rom_read', () => {
  it('answers the ROM length, and 0 with no ROM', async () => {
    expect((await started()).x.rom_size()).toBe(ROM.length);
    expect((await started({ rom: null })).x.rom_size()).toBe(0);
  });

  it('copies what fits and leaves the rest of the destination alone', async () => {
    const { chip, x } = await started();
    const mem = memoryOf(chip);
    x.rom_read(14, DST, 8);
    expect(Array.from(mem.subarray(DST, DST + 4))).toEqual([0xae, 0xaf, UNTOUCHED, UNTOUCHED]);
  });

  it('copies the whole ROM from offset 0', async () => {
    const { chip, x } = await started();
    const mem = memoryOf(chip);
    x.rom_read(0, DST, ROM.length);
    expect(Array.from(mem.subarray(DST, DST + ROM.length))).toEqual(Array.from(ROM));
    expect(mem[DST + ROM.length]).toBe(UNTOUCHED);
  });

  it('copies nothing from an offset of 2^31 or more (0xFFFFFFFE)', async () => {
    const { chip, x } = await started();
    const mem = memoryOf(chip);
    x.rom_read(0xfffffffe, DST, 200);
    expect(Array.from(mem.subarray(DST, DST + 32))).toEqual(new Array(32).fill(UNTOUCHED));
  });

  it('copies the whole ROM for a len of 2^31 or more (0xFFFFFFFF)', async () => {
    const { chip, x } = await started();
    const mem = memoryOf(chip);
    x.rom_read(0, DST, 0xffffffff);
    expect(Array.from(mem.subarray(DST, DST + ROM.length))).toEqual(Array.from(ROM));
    expect(mem[DST + ROM.length]).toBe(UNTOUCHED);
  });

  it('fails for a destination outside the chip memory, with the sentence both hosts give', async () => {
    const { chip, x } = await started();
    const size = chip.memory!.buffer.byteLength;
    expect(() => x.rom_read(0, 0xfffffff0, 4)).toThrow(romReadOutsideMemory(4, 0xfffffff0));
    // Two bytes inside and two outside are outside too.
    expect(() => x.rom_read(0, size - 2, 4)).toThrow(romReadOutsideMemory(4, size - 2));
    expect(romReadOutsideMemory(4, 0xfffffff0)).toBe(
      "vx_rom_read: the destination (4 bytes at 0xfffffff0) is outside the chip's memory",
    );
  });

  it('reads up to the last byte of the chip memory', async () => {
    const { chip, x } = await started();
    const size = chip.memory!.buffer.byteLength;
    x.rom_read(0, size - 4, 4);
    expect(Array.from(new Uint8Array(chip.memory!.buffer, size - 4, 4))).toEqual(Array.from(ROM.subarray(0, 4)));
  });

  it('checks only the bytes it copies: a read the ROM cuts short fits at the end of memory', async () => {
    const { chip, x } = await started();
    const size = chip.memory!.buffer.byteLength;
    // 8 asked from offset 14 of a 16-byte ROM: 2 copied, into the last 2 bytes.
    x.rom_read(14, size - 2, 8);
    expect(Array.from(new Uint8Array(chip.memory!.buffer, size - 2, 2))).toEqual([0xae, 0xaf]);
  });

  it('reads the end of the chip memory at each call: grown, it holds a destination it did not', async () => {
    const { chip, x } = await started();
    const old = chip.memory!.buffer.byteLength;
    chip.memory!.grow(1);
    x.rom_read(0, old, 4);
    expect(Array.from(new Uint8Array(chip.memory!.buffer, old, 4))).toEqual(Array.from(ROM.subarray(0, 4)));
  });

  it('does not look at the destination for a len of 0 or an offset past the end', async () => {
    const { x } = await started();
    expect(() => x.rom_read(0, 0xfffffff0, 0)).not.toThrow();
    expect(() => x.rom_read(ROM.length, 0xfffffff0, 4)).not.toThrow();
    expect(() => x.rom_read(0xfffffffe, 0xfffffff0, 4)).not.toThrow();
  });

  it('with no ROM, copies nothing and does not look at the destination', async () => {
    const { chip, x } = await started({ rom: null });
    const mem = memoryOf(chip);
    expect(() => x.rom_read(0, 0xfffffff0, 4)).not.toThrow();
    x.rom_read(0, DST, 4);
    expect(Array.from(mem.subarray(DST, DST + 4))).toEqual([UNTOUCHED, UNTOUCHED, UNTOUCHED, UNTOUCHED]);
  });

  it('fails the start with that sentence when chip_setup reads to outside its memory', async () => {
    const chip = await chipOf({ wat: SETUP_READS_OUTSIDE_WAT });
    expect(() => chip.start()).toThrow(romReadOutsideMemory(4, 0xfffffff0));
  });
});
