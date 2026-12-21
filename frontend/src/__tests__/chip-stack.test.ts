/**
 * A call into a chip that fails leaves the chip's C stack where the call found
 * it, in the tab (velxio-prod #511).
 *
 * A trap unwinds the chip's wasm frames but not the C stack they took. Left
 * alone, the stack pointer sank a frame with every failure, until the chip's
 * stack ran into its own data: a chip whose timer failed an assert read
 * outside its memory after some 4000 failures. The app exports the pointer
 * from every chip it compiles (chip_compile.py, -Wl,--export=__stack_pointer)
 * and the runtime puts it back.
 *
 * stack.wat is the chip, assembled from its source (helpers/wat.ts) to the
 * bytes whose hash assembled-sha256.json records; test_chip_stack_after_trap.py
 * runs the same bytes in the ESP32 worker.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assembleWat } from './helpers/wat';
import { ChipInstance } from '../simulation/customChips/ChipRuntime';
import { PinManager } from '../simulation/PinManager';

const TRAPS_DIR = join(__dirname, 'fixtures', 'chip-traps');
const source = (name: string) => readFileSync(join(TRAPS_DIR, `${name}.wat`), 'utf8');

/** Where stack.wat's stack starts, and the frames its functions take. */
const TOP = 65536;
const SEND_FRAME = 32;

const offs: Array<() => void> = [];
afterEach(() => {
  while (offs.length) offs.pop()!();
});

async function chipOf(wasm: Uint8Array<ArrayBuffer>, heard: string[] = []): Promise<ChipInstance> {
  const chip = await ChipInstance.create({
    wasm,
    componentId: 'stack',
    pinManager: new PinManager(),
    wires: new Map(),
    log: () => {},
    onError: (where) => heard.push(where),
  });
  offs.push(() => chip.dispose());
  return chip;
}

const stackOf = (chip: ChipInstance) => (chip.exports.__stack_pointer as WebAssembly.Global).value as number;
const wordAt = (chip: ChipInstance, at: number) => new DataView(chip.memory!.buffer).getInt32(at, true);

describe("a chip's C stack after a call into the chip fails", () => {
  it('is back at its top after each timer callback that failed in its frame', async () => {
    const heard: string[] = [];
    const chip = await chipOf(assembleWat(source('stack')), heard);
    chip.start();
    expect(stackOf(chip)).toBe(TOP);
    for (let k = 1; k <= 3; k++) {
      chip.tickTimers(k * 1_000_000 + 500_000);
      expect(stackOf(chip)).toBe(TOP); // 16 bytes lower a failure, before
    }
    expect(heard).toEqual(['timer', 'timer', 'timer']);
  });

  it('is back at its top in an instance made at once from a compiled module', () => {
    const heard: string[] = [];
    const chip = ChipInstance.createSync({
      wasm: new WebAssembly.Module(assembleWat(source('stack'))),
      componentId: 'stack',
      pinManager: new PinManager(),
      wires: new Map(),
      log: () => {},
      onError: (where) => heard.push(where),
    });
    offs.push(() => chip.dispose());
    chip.start();
    chip.tickTimers(1_500_000);
    expect(heard).toEqual(['timer']);
    expect(stackOf(chip)).toBe(TOP);
  });

  it('goes back where a callback that failed inside the chip found it, not to its top', async () => {
    const heard: string[] = [];
    const chip = await chipOf(assembleWat(source('stack')), heard);
    chip.start();
    // send() takes a 32-byte frame and writes a byte out of the UART, whose
    // on_tx_done takes 16 more and fails: send() goes on in its frame, and
    // writes at 0 where the stack stands once the write is back.
    (chip.exports.send as () => void)();
    expect(heard).toEqual(['uart_write_done']);
    expect(wordAt(chip, 0)).toBe(TOP - SEND_FRAME);
    expect(stackOf(chip)).toBe(TOP);
  });

  it('is back at its top after a setup that failed in its frame', async () => {
    const chip = await chipOf(assembleWat(source('stack')));
    new DataView(chip.memory!.buffer).setInt32(400, 0, true); // setup divides by it
    expect(() => chip.start()).toThrow(WebAssembly.RuntimeError);
    expect(stackOf(chip)).toBe(TOP);
  });

  it.each([
    ['not mutable', '(global (export "__stack_pointer") i32 (i32.const 65536))'],
    ['not a global', '(func (export "__stack_pointer"))'],
  ])('is left alone when the module exports a stack pointer it cannot write (%s)', async (_, field) => {
    // trap-chip.wat's timer callback fails, beside a __stack_pointer the host
    // cannot write: it leaves it alone, and goes on as before.
    const text = source('trap-chip').replace('(func $boom', `${field}\n  (func $boom`);
    expect(text).toContain(field);
    const heard: string[] = [];
    const chip = await chipOf(assembleWat(text), heard);
    chip.start();
    chip.tickTimers(1_500_000);
    chip.tickTimers(2_500_000);
    expect(heard).toEqual(['timer', 'timer']);
  });
});
