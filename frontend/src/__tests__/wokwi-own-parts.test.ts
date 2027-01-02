// @vitest-environment jsdom
/**
 * The Wokwi parts this catalogue simulates under another shape (wokwiOwnParts):
 * the I2C character LCD and the A4988's grounds.
 *
 * What is protected here: a Wokwi LCD with `pins: "i2c"` arrives as the part
 * with the backpack, at its address, its four wires on pins that part draws;
 * a parallel LCD stays the parallel part; the A4988's GND.1 and GND.2 land on
 * the grounds beside VDD and VMOT; all of it is written back under Wokwi's
 * names; and a consumer's translator is still asked first.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import JSZip from 'jszip';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { importOwnWokwiPart, exportOwnWokwiPart } from '../utils/wokwiOwnParts';

type WokwiZipModule = typeof import('../utils/wokwiZip');
let mod: WokwiZipModule;
beforeEach(async () => {
  vi.resetModules();
  mod = await import('../utils/wokwiZip');
});

const METADATA = JSON.parse(
  readFileSync(resolve(__dirname, '../../public/components-metadata.json'), 'utf8'),
) as { components: Array<{ id: string; tagName: string }> };

async function zipOf(parts: unknown[], connections: unknown[]): Promise<File> {
  const zip = new JSZip();
  zip.file('diagram.json', JSON.stringify({ version: 1, author: 't', editor: 'wokwi', parts, connections }));
  zip.file('sketch.ino', 'void setup() {}\nvoid loop() {}\n');
  return new File([await zip.generateAsync({ type: 'blob' })], 'p.zip');
}

const UNO = { type: 'wokwi-arduino-uno', id: 'uno', top: 0, left: 0, attrs: {} };
const ends = (wires: Array<{ start: { componentId: string; pinName: string }; end: { componentId: string; pinName: string } }>) =>
  wires.map((w) => `${w.start.componentId}:${w.start.pinName} ${w.end.componentId}:${w.end.pinName}`);

describe('the I2C character LCD', () => {
  it('is the part with the backpack, at the address of the diagram or 0x27', () => {
    expect(importOwnWokwiPart('wokwi-lcd1602', { pins: 'i2c' })).toMatchObject({
      metadataId: 'lcd1602-i2c',
      properties: { pins: 'i2c', i2cAddress: '0x27' },
    });
    expect(importOwnWokwiPart('wokwi-lcd2004', { pins: 'I2C', i2cAddress: '0x3F', background: 'blue' })).toMatchObject({
      metadataId: 'lcd2004-i2c',
      properties: { pins: 'i2c', i2cAddress: '0x3F', background: 'blue' },
    });
  });

  it('a parallel LCD, or one that says nothing, stays the parallel part', () => {
    expect(importOwnWokwiPart('wokwi-lcd1602', {})).toBeNull();
    expect(importOwnWokwiPart('wokwi-lcd1602', { pins: 'full' })).toBeNull();
    expect(importOwnWokwiPart('wokwi-lcd2004', { pins: 'none' })).toBeNull();
    expect(importOwnWokwiPart('wokwi-led', { pins: 'i2c' })).toBeNull();
  });

  it('both parts exist in the catalogue', () => {
    for (const id of ['lcd1602-i2c', 'lcd2004-i2c', 'lcd1602', 'lcd2004', 'a4988']) {
      expect(METADATA.components.some((c) => c.id === id), id).toBe(true);
    }
  });

  it('comes in through a whole import and goes out as Wokwi wrote it', async () => {
    const file = await zipOf(
      [
        UNO,
        { type: 'wokwi-lcd1602', id: 'lcd1', top: -100, left: 0, attrs: { pins: 'i2c' } },
        { type: 'wokwi-lcd2004', id: 'lcd2', top: -300, left: 0, attrs: { pins: 'i2c', i2cAddress: '0x26' } },
        { type: 'wokwi-lcd1602', id: 'lcd3', top: -500, left: 0, attrs: {} },
      ],
      [
        ['lcd1:GND', 'uno:GND.1', 'black', []],
        ['lcd1:VCC', 'uno:5V', 'red', []],
        ['lcd1:SDA', 'uno:A4', 'green', []],
        ['lcd1:SCL', 'uno:A5', 'green', []],
        ['lcd3:RS', 'uno:12', 'green', []],
      ],
    );
    const result = await mod.importFromWokwiZip(file);
    const byId = Object.fromEntries(result.components.map((c) => [c.id, c]));
    expect(byId.lcd1).toMatchObject({ metadataId: 'lcd1602-i2c', properties: { pins: 'i2c', i2cAddress: '0x27' } });
    expect(byId.lcd2).toMatchObject({ metadataId: 'lcd2004-i2c', properties: { i2cAddress: '0x26' } });
    expect(byId.lcd3.metadataId).toBe('lcd1602');
    expect(ends(result.wires)).toEqual([
      'lcd1:GND arduino-uno:GND.1',
      'lcd1:VCC arduino-uno:5V',
      'lcd1:SDA arduino-uno:A4',
      'lcd1:SCL arduino-uno:A5',
      'lcd3:RS arduino-uno:12',
    ]);

    const diagram = mod.buildWokwiDiagram(result.components, result.wires, 'arduino-uno');
    const out = Object.fromEntries(diagram.parts.map((p) => [p.id, p]));
    expect(out.lcd1).toMatchObject({ type: 'wokwi-lcd1602', attrs: { pins: 'i2c', i2cAddress: '0x27' } });
    expect(out.lcd2).toMatchObject({ type: 'wokwi-lcd2004', attrs: { pins: 'i2c', i2cAddress: '0x26' } });
    expect(out.lcd3.type).toBe('wokwi-lcd1602');
    expect(out.lcd3.attrs.pins).toBeUndefined();
  });
});

describe("the A4988's grounds", () => {
  it('GND.1 is the ground beside VDD and GND.2 the one beside VMOT, both ways', () => {
    const into = importOwnWokwiPart('wokwi-a4988', {})!;
    expect(into.metadataId).toBe('a4988');
    expect(into.pin!('GND.1')).toBe('GND.2');
    expect(into.pin!('GND.2')).toBe('GND');
    expect(into.pin!('STEP')).toBe('STEP');
    const out = exportOwnWokwiPart('a4988', {})!;
    expect(out.type).toBe('wokwi-a4988');
    for (const pin of ['GND.1', 'GND.2', 'VDD', 'VMOT', '1A']) expect(out.pin!(into.pin!(pin))).toBe(pin);
  });

  it('through a whole import and export', async () => {
    const file = await zipOf(
      [UNO, { type: 'wokwi-a4988', id: 'drv', top: 0, left: 300, attrs: {} }],
      [
        ['drv:GND.1', 'uno:GND.1', 'black', []],
        ['drv:VDD', 'uno:5V', 'red', []],
        ['uno:3', 'drv:STEP', 'green', []],
      ],
    );
    const result = await mod.importFromWokwiZip(file);
    expect(ends(result.wires)).toEqual(['drv:GND.2 arduino-uno:GND.1', 'drv:VDD arduino-uno:5V', 'arduino-uno:3 drv:STEP']);
    const diagram = mod.buildWokwiDiagram(result.components, result.wires, 'arduino-uno');
    expect(diagram.connections.map((c) => `${c[0]} ${c[1]}`)).toEqual(['drv:GND.1 uno:GND.1', 'drv:VDD uno:5V', 'uno:3 drv:STEP']);
  });
});

describe('a consumer translator', () => {
  it('is asked first, and what it leaves alone falls to this table', async () => {
    mod.registerWokwiPartTranslator((type) =>
      type === 'wokwi-lcd1602' ? { metadataId: 'their-lcd', properties: {} } : null,
    );
    const file = await zipOf(
      [
        UNO,
        { type: 'wokwi-lcd1602', id: 'lcd1', top: 0, left: 0, attrs: { pins: 'i2c' } },
        { type: 'wokwi-lcd2004', id: 'lcd2', top: 0, left: 0, attrs: { pins: 'i2c' } },
      ],
      [],
    );
    const byId = Object.fromEntries((await mod.importFromWokwiZip(file)).components.map((c) => [c.id, c.metadataId]));
    expect(byId).toEqual({ lcd1: 'their-lcd', lcd2: 'lcd2004-i2c' });
  });
});

describe('the clock generator', () => {
  it('reads Wokwi frequencies: plain Hz, k, m, and 10 kHz when it says none', async () => {
    const { clockHz } = await import('../utils/wokwiOwnParts');
    expect(clockHz('1')).toBe(1);
    expect(clockHz('10000')).toBe(10000);
    expect(clockHz('1k')).toBe(1000);
    expect(clockHz('1.3m')).toBe(1_300_000);
    expect(clockHz(25)).toBe(25);
    expect(clockHz(undefined)).toBe(10000);
    expect(clockHz('fast')).toBe(10000);
    expect(clockHz('0')).toBe(10000);
  });

  it('is a square signal generator on CLK, with a ground symbol of its own on GND', async () => {
    const file = await zipOf(
      [
        UNO,
        { type: 'wokwi-clock-generator', id: 'clk1', top: 0, left: 300, attrs: { frequency: '2' } },
        { type: 'wokwi-clock-generator', id: 'clk2', top: 100, left: 300, attrs: {} },
      ],
      [['clk1:CLK', 'uno:2', 'green', []]],
    );
    const result = await mod.importFromWokwiZip(file);
    const byId = Object.fromEntries(result.components.map((c) => [c.id, c]));
    expect(byId.clk1).toMatchObject({
      metadataId: 'signal-generator',
      properties: { waveform: 'square', frequency: 2, amplitude: 1.65, offset: 1.65 },
    });
    expect(byId.clk2.properties.frequency).toBe(10000);
    expect(byId['clk1-gnd'].metadataId).toBe('gnd');
    expect(byId['clk2-gnd'].metadataId).toBe('gnd');
    expect(ends(result.wires)).toEqual([
      'clk1:SIG arduino-uno:2',
      'clk1:GND clk1-gnd:GND',
      'clk2:GND clk2-gnd:GND',
    ]);
  });

  it('clocks a flip-flop on a canvas with no board', async () => {
    const { buildDigitalNetwork } = await import('../simulation/digital/digitalGateEngine');
    const { importOwnWokwiPart } = await import('../utils/wokwiOwnParts');
    const clk = importOwnWokwiPart('wokwi-clock-generator', { frequency: '1' })!;
    const net = buildDigitalNetwork(
      [
        { id: 'rail', metadataId: 'signal-generator', properties: { waveform: 'dc', offset: 5, amplitude: 0, frequency: 1 } },
        { id: 'clk', metadataId: clk.metadataId, properties: clk.properties },
        { id: 'ff', metadataId: 'flip-flop-t' },
      ],
      [
        { start: { componentId: 'rail', pinName: 'SIG' }, end: { componentId: 'ff', pinName: 'T' } },
        { start: { componentId: 'clk', pinName: clk.pin!('CLK') }, end: { componentId: 'ff', pinName: 'CLK' } },
      ],
    );
    const Q = net.netOf('ff', 'Q')!;
    const seen = new Set<number>();
    for (let i = 1; i <= 40; i++) {
      net.advance(i * 0.1);
      seen.add(net.readNet(Q));
    }
    expect([...seen].sort()).toEqual([0, 1]);
  });
});
