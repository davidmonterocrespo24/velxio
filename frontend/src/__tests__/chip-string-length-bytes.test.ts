/**
 * vx_attr_string_len counts UTF-8 bytes, as vx_attr_string_read writes them
 * and the worker counts them (velxio-prod #495).
 *
 * A chip sizes its buffer as the length + 1 (Wokwi's string_get_length
 * pattern). The tab answered the JS string's length in UTF-16 units, so a
 * label of "°C" (3 bytes) said 2, string_read(buf, 3) copied "°" and the
 * chip lost the C; in the worker it read "°C". Only non-ASCII text differed.
 *
 * abi-probe.wasm (board-buses fixtures) registers the string attribute
 * label = "abc".
 */
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ChipInstance } from '../simulation/customChips/ChipRuntime';
import { PinManager } from '../simulation/PinManager';

const WASM = new Uint8Array(
  readFileSync(join(__dirname, 'board-buses', 'fixtures', 'chips-abi-parity', 'abi-probe.wasm')),
);

type Imports = {
  vx_attr_string_len: (h: number) => number;
  vx_attr_string_read: (h: number, ptr: number, cap: number) => number;
};

let chip: ChipInstance | null = null;

async function withLabel(label?: string): Promise<{ imports: Imports; handle: number; memory: WebAssembly.Memory }> {
  chip = await ChipInstance.create({
    wasm: WASM,
    componentId: 'string-length-chip',
    pinManager: new PinManager(),
    wires: new Map(),
    attrs: new Map(),
    strAttrs: label === undefined ? new Map() : new Map([['label', label]]),
    log: () => {},
  });
  chip.start();
  const c = chip as unknown as {
    _buildVelxioImports: () => Imports;
    attrHandles: Array<{ name: string }>;
    memory: WebAssembly.Memory;
  };
  return { imports: c._buildVelxioImports(), handle: c.attrHandles.findIndex((a) => a.name === 'label'), memory: c.memory };
}

/** What a chip reads with a buffer of the length + 1, as a string. */
function readAll({ imports, handle, memory }: Awaited<ReturnType<typeof withLabel>>): string {
  const cap = imports.vx_attr_string_len(handle) + 1;
  const at = 60000; // inside the chip's memory, away from its own data
  const n = imports.vx_attr_string_read(handle, at, cap);
  return new TextDecoder().decode(new Uint8Array(memory.buffer, at, n));
}

afterEach(() => {
  chip?.dispose();
  chip = null;
});

describe('vx_attr_string_len', () => {
  it('counts the bytes of a non-ASCII value, so a buffer of the length + 1 holds all of it', async () => {
    const c = await withLabel('°C');
    expect(c.handle).toBeGreaterThanOrEqual(0);
    expect(c.imports.vx_attr_string_len(c.handle)).toBe(3);
    expect(readAll(c)).toBe('°C');
  });

  it('counts four bytes for a character outside the BMP (two UTF-16 units)', async () => {
    const c = await withLabel('µ😀');
    expect(c.imports.vx_attr_string_len(c.handle)).toBe(2 + 4);
    expect(readAll(c)).toBe('µ😀');
  });

  it('is the character count for ASCII, as before', async () => {
    const c = await withLabel();
    expect(c.imports.vx_attr_string_len(c.handle)).toBe(3);
    expect(readAll(c)).toBe('abc');
  });
});
