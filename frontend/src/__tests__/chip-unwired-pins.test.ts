/**
 * A chip pin with no wire reads what it drives itself.
 *
 * A pin no wire reaches is a net with one member, resolved by the rule every
 * net is (modeToDrive): an output reads its own last level, a pulled input
 * its pull, a floating input low. The tab answered 0 whatever the mode, and
 * forgot a write to such a pin, so a chip that leaves an enable or reset pin
 * to its pull-up saw it asserted (a Wokwi RA8875 port with RST left open sat
 * in reset; velxio-prod #498). The worker answers the same
 * (test/backend/unit/test_chip_unwired_pins.py).
 *
 * The chip is abi-probe.wasm (board-buses fixtures); the calls below are the
 * ones its vx_pin_read / vx_pin_write / vx_pin_set_mode imports make.
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ChipInstance } from '../simulation/customChips/ChipRuntime';
import { PinManager } from '../simulation/PinManager';

const WASM = new Uint8Array(
  readFileSync(join(__dirname, 'board-buses', 'fixtures', 'chips-abi-parity', 'abi-probe.wasm')),
);

// Handles in the order abi-probe.c registers them: IN (VX_INPUT),
// OUT (VX_OUTPUT_LOW), DIR (VX_INPUT), CS and CS2 (VX_INPUT_PULLUP).
const IN = 0;
const OUT = 1;
const CS = 3;
const CS2 = 4;

const VX_INPUT = 0;
const VX_INPUT_PULLUP = 2;
const VX_INPUT_PULLDOWN = 3;
const VX_ANALOG = 4;
const VX_OUTPUT_HIGH = 17;

interface PinCalls {
  _pin_read(handle: number): number;
  _pin_write(handle: number, value: number): void;
  _pin_set_mode(handle: number, mode: number): void;
}

let chip: ChipInstance | null = null;

async function make(wires: Record<string, number> = {}, pm = new PinManager()): Promise<PinCalls> {
  chip = await ChipInstance.create({
    wasm: WASM,
    componentId: 'unwired-chip',
    pinManager: pm,
    wires: new Map(Object.entries(wires)),
    attrs: new Map(),
    strAttrs: new Map(),
    log: () => {},
  });
  chip.start();
  return chip as unknown as PinCalls;
}

afterEach(() => {
  chip?.dispose();
  chip = null;
});

describe('a chip pin with no wire', () => {
  it('reads high when it is a pulled-up input', async () => {
    const c = await make();
    expect(c._pin_read(CS)).toBe(1);
    expect(c._pin_read(CS2)).toBe(1);
  });

  it('reads low when it is a plain input', async () => {
    const c = await make();
    expect(c._pin_read(IN)).toBe(0);
  });

  it('follows its mode', async () => {
    const c = await make();
    c._pin_set_mode(IN, VX_INPUT_PULLUP);
    expect(c._pin_read(IN)).toBe(1);
    c._pin_set_mode(IN, VX_INPUT_PULLDOWN);
    expect(c._pin_read(IN)).toBe(0);
    c._pin_set_mode(CS, VX_ANALOG);
    expect(c._pin_read(CS)).toBe(0);
    c._pin_set_mode(CS, VX_INPUT);
    expect(c._pin_read(CS)).toBe(0);
  });

  it('reads back its own level when it is an output', async () => {
    const c = await make();
    expect(c._pin_read(OUT)).toBe(0);
    c._pin_write(OUT, 1);
    expect(c._pin_read(OUT)).toBe(1);
    c._pin_write(OUT, 0);
    expect(c._pin_read(OUT)).toBe(0);
    c._pin_set_mode(OUT, VX_OUTPUT_HIGH);
    expect(c._pin_read(OUT)).toBe(1);
  });
});

describe('a chip pin with a wire', () => {
  it('still reads the wire', async () => {
    const pm = new PinManager();
    const c = await make({ IN: 9 }, pm);
    pm.setPinState(9, true);
    expect(c._pin_read(IN)).toBe(1);
    pm.setPinState(9, false);
    expect(c._pin_read(IN)).toBe(0);
    // The unwired pull-up next to it is unaffected.
    expect(c._pin_read(CS)).toBe(1);
  });
});
