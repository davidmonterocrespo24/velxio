/**
 * ChipInstance.attrDefaults(): the default each numeric attribute was
 * registered with in C. A chip ported from Wokwi keeps its defaults there
 * (attr_init("temp", 25)) and not in chip.json, and the live controls panel
 * needs them to start a slider where the chip starts instead of at its
 * minimum (velxio-prod chip-sdk issue 6).
 *
 * abi-probe.wasm (board-buses fixtures) registers gain = 3.0 and the string
 * attribute label = "abc".
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ChipInstance } from '../simulation/customChips/ChipRuntime';
import { PinManager } from '../simulation/PinManager';

const WASM = new Uint8Array(
  readFileSync(join(__dirname, 'board-buses', 'fixtures', 'chips-abi-parity', 'abi-probe.wasm')),
);

let chip: ChipInstance | null = null;

async function make(attrs: Map<string, number> = new Map()): Promise<ChipInstance> {
  chip = await ChipInstance.create({
    wasm: WASM,
    componentId: 'attr-defaults-chip',
    pinManager: new PinManager(),
    wires: new Map(),
    attrs,
    strAttrs: new Map(),
    log: () => {},
  });
  return chip;
}

afterEach(() => {
  chip?.dispose();
  chip = null;
});

describe('ChipInstance.attrDefaults', () => {
  it('is empty before the chip has run chip_setup', async () => {
    expect((await make()).attrDefaults()).toEqual({});
  });

  it('gives the numeric defaults the chip registered, and no string attribute', async () => {
    const c = await make();
    c.start();
    expect(c.attrDefaults()).toEqual({ gain: 3 });
  });

  it('is the chip\'s own default, not the value the project gave the attribute', async () => {
    const c = await make(new Map([['gain', 7]]));
    c.start();
    expect(c.attrDefaults()).toEqual({ gain: 3 });
  });

  it('is not changed by a live update', async () => {
    const c = await make();
    c.start();
    c.setAttr('gain', 9);
    expect(c.attrDefaults()).toEqual({ gain: 3 });
  });
});
