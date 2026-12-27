// @vitest-environment jsdom
/**
 * registerWokwiPartTranslator: the seam that lets a consumer say which Velxio
 * part a Wokwi part is, when it is not the part of the same name.
 *
 * Wokwi's DS18B20 is `wokwi-ds18b20` with a VCC pin; the part Velxio
 * simulates has another id and calls that pin VDD. Imported by its bare name,
 * the part is an id nothing answers to and its wires join nothing.
 *
 * What is protected here: with nothing registered every part keeps its bare
 * name and its attrs (the OSS default, and how imports behaved before the
 * seam); a translation renames the part, replaces its properties and renames
 * the wire ends on that part, and only on that part; rotation still travels;
 * and a translator that throws or answers nothing usable leaves the part as
 * it was.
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

/** An Uno with a DS18B20 on pin 2 and an LED on pin 13. */
async function unoZip(): Promise<File> {
  const zip = new JSZip();
  zip.file('diagram.json', JSON.stringify({
    version: 1,
    author: 'test',
    editor: 'wokwi',
    parts: [
      { type: 'wokwi-arduino-uno', id: 'uno', top: 0, left: 0, attrs: {} },
      { type: 'wokwi-ds18b20', id: 'temp1', top: 100, left: 100, rotate: 90, attrs: { temperature: '31.5' } },
      { type: 'wokwi-led', id: 'led1', top: 100, left: 200, attrs: { color: 'red' } },
    ],
    connections: [
      ['uno:5V', 'temp1:VCC', 'red', []],
      ['temp1:DQ', 'uno:2', 'green', []],
      ['uno:GND.1', 'temp1:GND', 'black', []],
      ['uno:13', 'led1:A', 'green', []],
      ['led1:C', 'uno:GND.2', 'black', []],
    ],
  }));
  zip.file('sketch.ino', 'void setup() {}\nvoid loop() {}\n');
  const blob = await zip.generateAsync({ type: 'blob' });
  return new File([blob], 'project.zip');
}

type Result = Awaited<ReturnType<WokwiZipModule['importFromWokwiZip']>>;

function ends(result: Result) {
  return result.wires.map((w) => [
    `${w.start.componentId}:${w.start.pinName}`,
    `${w.end.componentId}:${w.end.pinName}`,
  ]);
}

const part = (result: Result, id: string) => result.components.find((c) => c.id === id)!;

describe('registerWokwiPartTranslator', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it('with nothing registered, a part keeps its bare name, its attrs and its pin names', async () => {
    const mod = await freshModule();
    const result = await mod.importFromWokwiZip(await unoZip());
    expect(part(result, 'temp1').metadataId).toBe('ds18b20');
    expect(part(result, 'temp1').properties).toEqual({ temperature: '31.5', rotation: 90 });
    expect(ends(result)).toContainEqual(['arduino-uno:5V', 'temp1:VCC']);
  });

  it('renames the part, replaces its properties and renames the pins on that part only', async () => {
    const mod = await freshModule();
    const asked: string[] = [];
    mod.registerWokwiPartTranslator((type, attrs) => {
      asked.push(type);
      if (type !== 'wokwi-ds18b20') return null;
      return {
        metadataId: 'pro-ds18b20',
        properties: { temperature: Number(attrs.temperature) },
        pin: (pin) => (pin === 'VCC' ? 'VDD' : pin),
      };
    });
    const result = await mod.importFromWokwiZip(await unoZip());

    // Asked about the parts, never about the board.
    expect(asked.sort()).toEqual(['wokwi-ds18b20', 'wokwi-led']);
    expect(part(result, 'temp1').metadataId).toBe('pro-ds18b20');
    // The translated properties, and the rotation Wokwi keeps outside attrs.
    expect(part(result, 'temp1').properties).toEqual({ temperature: 31.5, rotation: 90 });
    // A part the translator leaves alone is imported as before.
    expect(part(result, 'led1')).toMatchObject({ metadataId: 'led', properties: { color: 'red' } });

    expect(ends(result)).toEqual([
      ['arduino-uno:5V', 'temp1:VDD'],
      ['temp1:DQ', 'arduino-uno:2'],
      ['arduino-uno:GND.1', 'temp1:GND'],
      ['arduino-uno:13', 'led1:A'],
      ['led1:C', 'arduino-uno:GND.2'],
    ]);
    // And for a reader of the diagram's names that draws no wire.
    expect(result.pinOf('temp1', 'VCC')).toBe('VDD');
    expect(result.pinOf('led1', 'VCC')).toBe('VCC');
  });

  it('a translator that throws, or answers without a part, leaves the part as written', async () => {
    for (const translator of [
      () => {
        throw new Error('boom');
      },
      () => ({ metadataId: '', properties: {} }),
    ]) {
      const mod = await freshModule();
      mod.registerWokwiPartTranslator(translator);
      const result = await mod.importFromWokwiZip(await unoZip());
      expect(part(result, 'temp1')).toMatchObject({ metadataId: 'ds18b20', properties: { temperature: '31.5' } });
      expect(ends(result)).toContainEqual(['arduino-uno:5V', 'temp1:VCC']);
    }
  });

  it('a pin translation that throws or answers nothing keeps the pin name', async () => {
    const mod = await freshModule();
    mod.registerWokwiPartTranslator((type) =>
      type === 'wokwi-ds18b20'
        ? {
            metadataId: 'pro-ds18b20',
            properties: {},
            pin: (pin) => {
              if (pin === 'VCC') throw new Error('boom');
              return '';
            },
          }
        : null,
    );
    const result = await mod.importFromWokwiZip(await unoZip());
    expect(ends(result)).toContainEqual(['arduino-uno:5V', 'temp1:VCC']);
    expect(ends(result)).toContainEqual(['temp1:DQ', 'arduino-uno:2']);
  });

  it('registering null removes the translation', async () => {
    const mod = await freshModule();
    mod.registerWokwiPartTranslator(() => ({ metadataId: 'pro-ds18b20', properties: {} }));
    mod.registerWokwiPartTranslator(null);
    const result = await mod.importFromWokwiZip(await unoZip());
    expect(part(result, 'temp1').metadataId).toBe('ds18b20');
  });
});
