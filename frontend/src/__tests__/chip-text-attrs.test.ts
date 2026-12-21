// @vitest-environment jsdom
/**
 * A chip's text attributes reach it whole, in the tab and in the QEMU worker
 * (velxio-prod #494).
 *
 * vx_attr_register_string reads a value the diagram gives as text. The tab
 * passed each value through parseFloat and kept the text only when that gave
 * no number, so "3.3V", "0x40" or a start time ("2024-01-01 12:00") never
 * reached a text attribute and the chip read its C default; and the record a
 * chip in the ESP32 worker is sent carried no text at all. Now splitAttrs
 * puts every value in both maps, each read takes its own, and the record
 * carries the text map as str_attrs (the worker side is
 * test/backend/unit/test_chip_text_attrs.py).
 *
 * The chip is the cross-host probe (chips-abi-parity/abi-probe.c): it
 * registers the text attribute `label` with the default "abc".
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ChipInstance } from '../simulation/customChips/ChipRuntime';
import { PinManager } from '../simulation/PinManager';
import { splitAttrs } from '../simulation/parts/CustomChipPart';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts';
import { useSimulatorStore } from '../store/useSimulatorStore';

const WASM = new Uint8Array(
  readFileSync(join(__dirname, 'board-buses', 'fixtures', 'chips-abi-parity', 'abi-probe.wasm')),
);

describe('splitAttrs: one value, read both ways', () => {
  it('keeps text that begins with a digit as text', () => {
    const { attrs, strAttrs } = splitAttrs({ label: '3.3V', when: '2024-01-01 12:00', addr: '0x40' });
    expect(strAttrs).toEqual({ label: '3.3V', when: '2024-01-01 12:00', addr: '0x40' });
    // A chip that registers the same names as numbers reads what it did.
    expect(attrs).toEqual({ label: 3.3, when: 2024, addr: 0 });
  });

  it('gives a number its text as well, and text that is no number only its text', () => {
    const { attrs, strAttrs } = splitAttrs({ gain: 2.5, count: 42, name: 'abc' });
    expect(attrs).toEqual({ gain: 2.5, count: 42 });
    expect(strAttrs).toEqual({ gain: '2.5', count: '42', name: 'abc' });
  });

  it('reads nothing from a value that is neither', () => {
    expect(splitAttrs({ on: true, none: null })).toEqual({ attrs: {}, strAttrs: {} });
  });
});

let chip: ChipInstance | null = null;
afterEach(() => {
  chip?.dispose();
  chip = null;
});

/** What the probe chip in the tab reads for its text attribute `label`. */
async function tabLabel(diagram: Record<string, unknown>): Promise<string> {
  const { attrs, strAttrs } = splitAttrs(diagram);
  chip = await ChipInstance.create({
    wasm: WASM,
    componentId: 'text-attrs-chip',
    pinManager: new PinManager(),
    wires: new Map(),
    attrs: new Map(Object.entries(attrs)),
    strAttrs: new Map(Object.entries(strAttrs)),
    log: () => {},
  });
  chip.start();
  const c = chip as unknown as {
    _buildVelxioImports: () => {
      vx_attr_string_len: (h: number) => number;
      vx_attr_string_read: (h: number, ptr: number, cap: number) => number;
    };
    attrHandles: Array<{ name: string }>;
    memory: WebAssembly.Memory;
  };
  const imports = c._buildVelxioImports();
  const handle = c.attrHandles.findIndex((a) => a.name === 'label');
  const at = 60000; // inside the chip's memory, away from its own data
  const n = imports.vx_attr_string_read(handle, at, imports.vx_attr_string_len(handle) + 1);
  return new TextDecoder().decode(new Uint8Array(c.memory.buffer, at, n));
}

describe('a chip in the tab', () => {
  it('reads text that begins with a digit as the diagram wrote it', async () => {
    expect(await tabLabel({ label: '3.3V' })).toBe('3.3V');
    expect(await tabLabel({ label: '2024-01-01 12:00' })).toBe('2024-01-01 12:00');
  });

  it('reads a number the diagram gives a text attribute as its text', async () => {
    expect(await tabLabel({ label: 42 })).toBe('42');
  });

  it('reads its own default when the diagram gives none', async () => {
    expect(await tabLabel({})).toBe('abc');
  });
});

describe('a chip in the ESP32 worker', () => {
  const offs: Array<() => void> = [];
  afterEach(() => {
    while (offs.length) offs.pop()?.();
    useSimulatorStore.setState((s) => ({ components: s.components.filter((c) => c.id !== 'text-chip') }) as never);
  });

  it('is sent the text values with its record, beside the numbers', async () => {
    useSimulatorStore.setState(
      (s) =>
        ({
          components: [
            ...s.components.filter((c) => c.id !== 'text-chip'),
            {
              id: 'text-chip',
              metadataId: 'custom-chip',
              x: 0,
              y: 0,
              properties: {
                wasmBase64: Buffer.from(WASM).toString('base64'),
                chipJson: JSON.stringify({ name: 'text-attrs', pins: [] }),
                attrs: { label: '3.3V', gain: 2.5 },
              },
            },
          ],
        }) as never,
    );
    const records: Array<Record<string, unknown>> = [];
    // An ESP32 simulator whose worker hosts the board's custom chips.
    const workerSim = {
      sendPinEvent: () => {},
      registerSensor: (_type: string, _pin: number, record: Record<string, unknown>) => {
        records.push(record);
        return true;
      },
      unregisterSensor: () => {},
      hostsCustomChips: () => true,
    };
    const off = PartSimulationRegistry.get('custom-chip')!.attachEvents!(
      { id: 'text-chip' } as unknown as HTMLElement,
      workerSim as never,
      () => null,
      'text-chip',
    );
    if (off) offs.push(off);
    await vi.waitFor(() => expect(records.length).toBe(1), { timeout: 5000, interval: 5 });
    expect(records[0].attrs).toEqual({ label: 3.3, gain: 2.5 });
    expect(records[0].str_attrs).toEqual({ label: '3.3V', gain: '2.5' });
  });
});
