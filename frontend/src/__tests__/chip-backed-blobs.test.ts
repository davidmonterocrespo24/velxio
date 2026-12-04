/**
 * A chip-backed part keeps its chip's blobs (vx_blob_*) in its component
 * properties: what the chip wrote in one Run is there in the next, the way a
 * real EEPROM keeps its cells with the power off (ChipBackedPartSpec.blobs,
 * customChips/chipBlobs). The runtime always had named blobs (the microSD card
 * image rides one), but registerChipBackedPart handed the chip none, so a
 * memory part forgot everything at every Run.
 *
 * The chip is the vx_blob_* conformance probe (board-buses/fixtures/
 * chips-blob-abi/blob-probe.wasm): its exports read and write a span of the
 * blob "card" through a scratch buffer. The part is attached the way
 * DynamicComponent attaches it, through the PartSimulationRegistry, on a
 * board-less canvas; detaching it is what Stop does.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { registerChipBackedPart } from '../simulation/parts/CustomChipPart';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { registerChipAttachExtension } from '../simulation/customChips/chipAttachExtensions';
import { blobFromProperty, blobToProperty } from '../simulation/customChips/chipBlobs';
import type { ChipInstance } from '../simulation/customChips/ChipRuntime';
import { PinManager } from '../simulation/PinManager';
import { useSimulatorStore } from '../store/useSimulatorStore';

// ── Frame clock ──────────────────────────────────────────────────────────────
const frameCallbacks = new Map<number, FrameRequestCallback>();
let frameId = 0;
vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
  frameCallbacks.set(++frameId, cb);
  return frameId;
});
vi.stubGlobal('cancelAnimationFrame', (id: number) => {
  frameCallbacks.delete(id);
});
if (typeof (globalThis as { document?: unknown }).document === 'undefined') {
  vi.stubGlobal('document', { getElementById: () => null, activeElement: null });
}
function frame(): void {
  const due = [...frameCallbacks.values()];
  frameCallbacks.clear();
  for (const cb of due) cb(0);
}
vi.spyOn(console, 'log').mockImplementation(() => {});
vi.spyOn(console, 'info').mockImplementation(() => {});

// ── The probe chip ───────────────────────────────────────────────────────────
const WASM_B64 = readFileSync(
  fileURLToPath(new URL('./board-buses/fixtures/chips-blob-abi/blob-probe.wasm', import.meta.url)),
).toString('base64');

const MEMORY = 'test-chip-backed-memory';
const VOLATILE = 'test-chip-backed-no-blobs';
registerChipBackedPart(MEMORY, {
  wasmBase64: WASM_B64,
  pins: ['SCL', 'SDA'],
  outputs: [],
  blobs: { card: { bytes: 16, property: 'cells', fill: 0xff } },
});
registerChipBackedPart(VOLATILE, { wasmBase64: WASM_B64, pins: ['SCL', 'SDA'], outputs: [] });

/** The live instance of each attached part, as an overlay extension sees it. */
const instances = new Map<string, ChipInstance>();
registerChipAttachExtension((ctx) => {
  if (ctx.instance) instances.set(ctx.componentId, ctx.instance);
});

type Exports = Record<string, (...a: number[]) => number>;
const exportsOf = (chip: ChipInstance) => chip.exports as Exports;
/** Write `data` at `offset` of the blob "card" through the probe. */
function write(chip: ChipInstance, offset: number, data: number[]): number {
  const ptr = exportsOf(chip).scratch_ptr();
  new Uint8Array(chip.memory!.buffer, ptr, data.length).set(data);
  return exportsOf(chip).blob_write(0, offset, data.length);
}
/** Read `len` bytes at `offset` of the blob "card" through the probe. */
function read(chip: ChipInstance, offset: number, len: number): number[] {
  const n = exportsOf(chip).blob_read(0, offset, len);
  const ptr = exportsOf(chip).scratch_ptr();
  return [...new Uint8Array(chip.memory!.buffer, ptr, n)];
}

/** Press Run: the part attaches (synchronously, its module compiled once). */
function run(id: string, metadataId: string): { chip: ChipInstance; stop: () => void } {
  instances.delete(id);
  const stop = PartSimulationRegistry.get(metadataId)!.attachEvents!(
    { id } as unknown as HTMLElement,
    { pinManager: new PinManager() } as never,
    () => null,
    id,
  );
  const chip = instances.get(id);
  if (!chip) throw new Error(`${metadataId} ${id} did not start its chip`);
  return { chip, stop };
}

const props = (id: string) =>
  useSimulatorStore.getState().components.find((c) => c.id === id)?.properties as Record<string, unknown>;

function canvas(parts: Array<{ id: string; metadataId: string; properties?: Record<string, unknown> }>): void {
  useSimulatorStore.setState({
    components: parts.map((p) => ({ x: 0, y: 0, properties: {}, ...p })),
    wires: [],
  } as never);
}

afterEach(() => {
  frameCallbacks.clear();
  useSimulatorStore.setState({ components: [], wires: [] } as never);
});

describe('blobFromProperty / blobToProperty', () => {
  const spec = { bytes: 4, property: 'cells', fill: 0xff };
  it('a missing, empty or unreadable property is a blank blob of the declared size', () => {
    expect([...blobFromProperty(undefined, spec)]).toEqual([0xff, 0xff, 0xff, 0xff]);
    expect([...blobFromProperty('', spec)]).toEqual([0xff, 0xff, 0xff, 0xff]);
    expect([...blobFromProperty('%%% not base64', spec)]).toEqual([0xff, 0xff, 0xff, 0xff]);
    expect([...blobFromProperty(undefined, { bytes: 2, property: 'x' })]).toEqual([0, 0]);
  });

  it('a saved value is padded or cut to the declared size', () => {
    expect([...blobFromProperty(blobToProperty(Uint8Array.from([1, 2])), spec)]).toEqual([1, 2, 0xff, 0xff]);
    expect([...blobFromProperty(blobToProperty(Uint8Array.from([1, 2, 3, 4, 5, 6])), spec)]).toEqual([1, 2, 3, 4]);
  });

  it('round-trips a large memory', () => {
    const big = Uint8Array.from({ length: 32768 }, (_, i) => (i * 7) & 0xff);
    expect(blobFromProperty(blobToProperty(big), { bytes: big.length, property: 'x' })).toEqual(big);
  });
});

describe('a chip-backed part keeps its blob in its properties across Runs', () => {
  it('data written in one Run reads back in the next', () => {
    canvas([{ id: 'u1', metadataId: MEMORY, properties: { label: 'kept' } }]);

    const first = run('u1', MEMORY);
    // A fresh part: a blank blob of the declared size, every byte the fill.
    expect(exportsOf(first.chip).blob_size(0)).toBe(16);
    expect(read(first.chip, 0, 4)).toEqual([0xff, 0xff, 0xff, 0xff]);
    expect(write(first.chip, 2, [0xde, 0xad, 0xbe, 0xef])).toBe(4);
    first.stop(); // Stop

    // The property holds the whole blob; the part's other properties stay.
    const saved = props('u1');
    expect(saved.label).toBe('kept');
    expect([...blobFromProperty(saved.cells, { bytes: 16, property: 'cells' })]).toEqual([
      0xff, 0xff, 0xde, 0xad, 0xbe, 0xef, ...new Array(10).fill(0xff),
    ]);

    const second = run('u1', MEMORY); // Run again
    expect(read(second.chip, 0, 8)).toEqual([0xff, 0xff, 0xde, 0xad, 0xbe, 0xef, 0xff, 0xff]);
    second.stop();
  });

  it('what the chip writes reaches the property while it runs, not only at Stop', () => {
    canvas([{ id: 'u2', metadataId: MEMORY }]);
    const { chip, stop } = run('u2', MEMORY);
    expect(props('u2').cells).toBeUndefined();
    write(chip, 0, [0x42]);
    frame();
    expect([...blobFromProperty(props('u2').cells, { bytes: 1, property: 'cells' })]).toEqual([0x42]);
    stop();
  });

  it('a Run that writes nothing leaves the properties alone', () => {
    canvas([{ id: 'u3', metadataId: MEMORY }]);
    const { stop } = run('u3', MEMORY);
    frame();
    stop();
    expect(props('u3')).toEqual({});
  });

  it('writes still unsaved when another project is loaded never land in its part of the same id', () => {
    // Gallery projects reuse ids (u1, u2): the next project may hold a part
    // with the id of the one still running.
    canvas([{ id: 'u1', metadataId: MEMORY }]);
    const { chip, stop } = run('u1', MEMORY);
    write(chip, 0, [0x11, 0x22]);
    frame(); // saved while it runs (the first save is never held back)
    expect([...blobFromProperty(props('u1').cells, { bytes: 2, property: 'cells' })]).toEqual([0x11, 0x22]);

    write(chip, 0, [0x33]); // inside the 500 ms gap: not saved yet
    const other = blobToProperty(Uint8Array.from([0xa5, 0xa5]));
    // The load (setComponents, a bulk replacement) lands before the old
    // part's Stop does.
    useSimulatorStore.getState().setComponents([
      { id: 'u1', metadataId: MEMORY, x: 0, y: 0, properties: { cells: other, label: 'other project' } },
    ] as never);
    frame(); // the old chip's tick, between the load and its detach
    stop(); // and its detach: the last writes of that Run
    expect(props('u1')).toEqual({ cells: other, label: 'other project' });
  });

  it('a part that declares no blob gives its chip none, as before', () => {
    canvas([{ id: 'u4', metadataId: VOLATILE }]);
    const { chip, stop } = run('u4', VOLATILE);
    expect(exportsOf(chip).blob_size(0)).toBe(0);
    expect(write(chip, 0, [1])).toBe(0);
    stop();
    expect(props('u4')).toEqual({});
  });
});
