// @vitest-environment jsdom
/**
 * registerWokwiBoardPinResolver: the seam that lets a consumer translate the
 * pad names a Wokwi diagram gives a board into the names the board's element
 * draws.
 *
 * Wokwi's Blue Pill calls its pads `A9`, `GND.2`; the element Velxio draws
 * calls them `PA9`, `GND`. A wire naming a pad the element does not have is
 * drawn from the board's corner and joins no net.
 *
 * What is protected here: with nothing registered every name is kept as
 * written (the OSS default, and how imports behaved before the seam); the
 * translation touches the board's end of a wire and never a component's; and
 * a resolver that throws or answers nothing cannot lose the name.
 *
 * The registry is module state, so each case re-imports the module fresh.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import JSZip from 'jszip';

type WokwiZipModule = typeof import('../utils/wokwiZip');

async function freshModule(): Promise<WokwiZipModule> {
  vi.resetModules();
  return import('../utils/wokwiZip');
}

/** A Blue Pill diagram with an LED on A9 and its cathode on GND.2. */
async function bluePillZip(): Promise<File> {
  const zip = new JSZip();
  zip.file('diagram.json', JSON.stringify({
    version: 1,
    author: 'test',
    editor: 'wokwi',
    parts: [
      { type: 'board-stm32-bluepill', id: 'stm32', top: 0, left: 0, attrs: {} },
      { type: 'wokwi-led', id: 'led1', top: 100, left: 100, attrs: { color: 'red' } },
    ],
    connections: [
      ['stm32:A9', 'led1:A', 'green', []],
      ['led1:C', 'stm32:GND.2', 'black', []],
    ],
  }));
  zip.file('sketch.ino', 'void setup() {}\nvoid loop() {}\n');
  const blob = await zip.generateAsync({ type: 'blob' });
  return new File([blob], 'project.zip');
}

const ROWS = [{ type: 'board-stm32-bluepill', kind: 'stm32-bluepill' }];
const PADS: Record<string, string> = { A9: 'PA9', 'GND.2': 'GND' };

function ends(result: Awaited<ReturnType<WokwiZipModule['importFromWokwiZip']>>) {
  return result.wires.map((w) => [
    `${w.start.componentId}:${w.start.pinName}`,
    `${w.end.componentId}:${w.end.pinName}`,
  ]);
}

describe('registerWokwiBoardPinResolver', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('with nothing registered, board pads keep the names the diagram wrote', async () => {
    const mod = await freshModule();
    mod.registerWokwiBoardMappings(ROWS);
    const result = await mod.importFromWokwiZip(await bluePillZip());
    expect(ends(result)).toEqual([
      ['stm32-bluepill:A9', 'led1:A'],
      ['led1:C', 'stm32-bluepill:GND.2'],
    ]);
  });

  it('translates the board end of each wire and leaves the component end alone', async () => {
    const mod = await freshModule();
    mod.registerWokwiBoardMappings(ROWS);
    const asked: Array<[string, string]> = [];
    mod.registerWokwiBoardPinResolver((kind, pin) => {
      asked.push([kind, pin]);
      return PADS[pin] ?? pin;
    });
    const result = await mod.importFromWokwiZip(await bluePillZip());
    expect(ends(result)).toEqual([
      ['stm32-bluepill:PA9', 'led1:A'],
      ['led1:C', 'stm32-bluepill:GND'],
    ]);
    // Only the board's pads are asked about, and with the board's kind.
    expect(asked).toEqual([
      ['stm32-bluepill', 'A9'],
      ['stm32-bluepill', 'GND.2'],
    ]);
  });

  it('names a pad no wire touches as it would name it in a wire', async () => {
    const mod = await freshModule();
    mod.registerWokwiBoardMappings(ROWS);
    mod.registerWokwiBoardPinResolver((_kind, pin) => ({ ...PADS, B0: 'PB0' })[pin] ?? pin);
    const { pinOf } = await mod.importFromWokwiZip(await bluePillZip());
    expect(pinOf('stm32', 'B0')).toBe('PB0');
    expect(pinOf('stm32', 'Z99')).toBe('Z99');
    // Another part's pin of the same name is its own.
    expect(pinOf('led1', 'A9')).toBe('A9');
    expect(pinOf('nobody', 'A9')).toBe('A9');
  });

  it('a resolver that throws or answers nothing keeps the written name', async () => {
    const mod = await freshModule();
    mod.registerWokwiBoardMappings(ROWS);
    mod.registerWokwiBoardPinResolver((_kind, pin) => {
      if (pin === 'A9') throw new Error('boom');
      return '';
    });
    const result = await mod.importFromWokwiZip(await bluePillZip());
    expect(ends(result)).toEqual([
      ['stm32-bluepill:A9', 'led1:A'],
      ['led1:C', 'stm32-bluepill:GND.2'],
    ]);
  });

  it('registering null removes the translation', async () => {
    const mod = await freshModule();
    mod.registerWokwiBoardMappings(ROWS);
    mod.registerWokwiBoardPinResolver((_kind, pin) => PADS[pin] ?? pin);
    mod.registerWokwiBoardPinResolver(null);
    const result = await mod.importFromWokwiZip(await bluePillZip());
    expect(ends(result)[0]).toEqual(['stm32-bluepill:A9', 'led1:A']);
  });
});
