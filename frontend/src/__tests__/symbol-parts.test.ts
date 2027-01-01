// @vitest-environment jsdom
/**
 * The ground symbol, the supply symbol and the text label (parts `gnd`, `vcc`
 * and `text`): Wokwi's names for the same three things, so a Wokwi diagram
 * brings them in and takes them out with no table in between.
 *
 * What is protected here: each is in the catalogue under its tag; the two
 * symbols have the one pin whose name the netlist reads (GND is node 0, VCC
 * the logic rail unless another supply holds the net); each symbol marks
 * itself on the wrong rail; the label shows its text and has no pins; a
 * Wokwi diagram imports and exports all three; and a project saved while the
 * ground symbol was `pro-ground` still finds it.
 */
import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  groundSymbolPins,
  vccSymbolPins,
  TEXT_LABEL_TAG,
  TEXT_LABEL_PLACEHOLDER,
} from '../components/velxio-components/SymbolElements';
import {
  GROUND_ID,
  VCC_ID,
  TEXT_LABEL_ID,
  groundSymbolFault,
  vccSymbolFault,
} from '../simulation/parts/SymbolParts';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { GROUND_PIN_RE, VCC_PIN_RE, buildNetlist } from '../simulation/spice/NetlistBuilder';
import { currentPartId } from '../lib/legacyPartIds';
import { hasDoc } from '../components/componentDocs';
import { buildWokwiDiagram, importFromWokwiZip } from '../utils/wokwiZip';

type Meta = {
  id: string;
  tagName: string;
  pinCount: number;
  category: string;
  properties: Array<{ name: string; control?: string }>;
};
const METADATA = JSON.parse(
  readFileSync(resolve(__dirname, '../../public/components-metadata.json'), 'utf8'),
) as { components: Meta[] };
const OVERRIDES = JSON.parse(
  readFileSync(resolve(__dirname, '../../../scripts/component-overrides.json'), 'utf8'),
) as { _customComponents: Meta[] };
const metaOf = (id: string) => METADATA.components.find((c) => c.id === id);

describe('the catalogue', () => {
  it('has the three parts under their tags, and the generator keeps them', () => {
    expect(metaOf(GROUND_ID)).toMatchObject({
      tagName: 'velxio-ground-symbol',
      pinCount: 1,
      category: 'passive',
    });
    expect(metaOf(VCC_ID)).toMatchObject({
      tagName: 'velxio-vcc-symbol',
      pinCount: 1,
      category: 'passive',
    });
    expect(metaOf(TEXT_LABEL_ID)).toMatchObject({ tagName: TEXT_LABEL_TAG, pinCount: 0 });
    expect(metaOf(TEXT_LABEL_ID)!.properties.map((p) => [p.name, p.control])).toEqual([
      ['text', 'text'],
    ]);
    for (const id of [GROUND_ID, VCC_ID, TEXT_LABEL_ID]) {
      expect(customElements.get(metaOf(id)!.tagName), id).toBeTruthy();
      expect(
        OVERRIDES._customComponents.find((c) => c.id === id),
        `${id} in component-overrides.json`,
      ).toEqual(metaOf(id));
      expect(hasDoc(id), `${id} datasheet`).toBe(true);
    }
  });
});

describe('the two symbols', () => {
  it('have one pin each, named as the netlist reads it', () => {
    expect(groundSymbolPins.map((p) => p.name)).toEqual(['GND']);
    expect(vccSymbolPins.map((p) => p.name)).toEqual(['VCC']);
    expect(GROUND_PIN_RE.test('GND')).toBe(true);
    expect(VCC_PIN_RE.test('VCC')).toBe(true);
  });

  const circuit = (withBattery: boolean) =>
    buildNetlist({
      boards: [],
      analysis: { kind: 'op' as const },
      components: [
        { id: 'vcc', metadataId: VCC_ID, properties: {} },
        { id: 'gnd', metadataId: GROUND_ID, properties: {} },
        { id: 'r1', metadataId: 'resistor', properties: { value: '1k' } },
        ...(withBattery ? [{ id: 'bat', metadataId: 'battery-9v', properties: {} }] : []),
      ],
      wires: [
        {
          id: 'w1',
          start: { componentId: 'vcc', pinName: 'VCC' },
          end: { componentId: 'r1', pinName: '1' },
        },
        {
          id: 'w2',
          start: { componentId: 'r1', pinName: '2' },
          end: { componentId: 'gnd', pinName: 'GND' },
        },
        ...(withBattery
          ? [
              {
                id: 'w3',
                start: { componentId: 'bat', pinName: '+' },
                end: { componentId: 'r1', pinName: '1' },
              },
              {
                id: 'w4',
                start: { componentId: 'bat', pinName: '−' },
                end: { componentId: 'gnd', pinName: 'GND' },
              },
            ]
          : []),
      ],
    } as never);

  it('put their nets on the logic rail and on node 0', () => {
    expect(circuit(false).pinNetMap.get('r1:1')).toBe('vcc_rail');
    expect(circuit(false).pinNetMap.get('r1:2')).toBe('0');
  });

  it('leave a net to the battery that holds it: no second source on it', () => {
    expect(circuit(true).pinNetMap.get('r1:1')).not.toBe('vcc_rail');
    expect(circuit(true).pinNetMap.get('bat:−')).toBe('0');
  });

  it('mark themselves on the wrong rail only', () => {
    expect(groundSymbolFault({ kind: 'rail', rail: 'vcc' })).toMatch(/supply pin/);
    expect(groundSymbolFault({ kind: 'rail', rail: 'gnd' })).toBe(null);
    expect(groundSymbolFault({ kind: 'board', boardId: 'uno', pin: 4 })).toBe(null);
    expect(groundSymbolFault({ kind: 'floating' })).toBe(null);
    expect(vccSymbolFault({ kind: 'rail', rail: 'gnd' })).toMatch(/ground/);
    expect(vccSymbolFault({ kind: 'rail', rail: 'vcc' })).toBe(null);
    expect(vccSymbolFault({ kind: 'board', boardId: 'uno', pin: 4 })).toBe(null);
    expect(vccSymbolFault({ kind: 'floating' })).toBe(null);
  });

  it('turn red through the element, and back', () => {
    const el = document.createElement('velxio-vcc-symbol') as HTMLElement & {
      fault: string | null;
    };
    expect(el.shadowRoot!.innerHTML).not.toContain('#c0392b');
    el.fault = 'wired to ground';
    expect(el.shadowRoot!.innerHTML).toContain('#c0392b');
    expect(el.shadowRoot!.querySelector('title')!.textContent).toBe('wired to ground');
    el.fault = null;
    expect(el.shadowRoot!.innerHTML).not.toContain('#c0392b');
  });

  it('have their behaviour registered, under the old ground id too', () => {
    expect(PartSimulationRegistry.get(GROUND_ID)?.attachEvents).toBeTypeOf('function');
    expect(PartSimulationRegistry.get(VCC_ID)?.attachEvents).toBeTypeOf('function');
    expect(currentPartId('pro-ground')).toBe(GROUND_ID);
    expect(PartSimulationRegistry.get('pro-ground')).toBe(PartSimulationRegistry.get(GROUND_ID));
    expect(currentPartId('led')).toBe('led');
  });
});

describe('the text label', () => {
  type Label = HTMLElement & { text: string; pinInfo: unknown[] };
  const shown = (el: Label) => el.shadowRoot!.querySelector('.text')!;

  it('shows its text, line breaks kept, and escapes markup', () => {
    const el = document.createElement(TEXT_LABEL_TAG) as Label;
    el.text = 'Sensor A\n<b>3.3 V</b>';
    expect(shown(el).textContent).toBe('Sensor A\n<b>3.3 V</b>');
    expect(shown(el).querySelector('b')).toBeNull();
  });

  it('shows a placeholder while empty, and has no pins', () => {
    const el = document.createElement(TEXT_LABEL_TAG) as Label;
    expect(shown(el).textContent).toBe(TEXT_LABEL_PLACEHOLDER);
    expect(shown(el).classList.contains('empty')).toBe(true);
    el.text = 'x';
    expect(shown(el).classList.contains('empty')).toBe(false);
    el.text = undefined as never;
    expect(el.text).toBe('');
    expect(el.pinInfo).toEqual([]);
  });
});

describe('a Wokwi diagram', () => {
  const PARTS = [
    { type: 'wokwi-arduino-uno', id: 'uno', top: 0, left: 0, attrs: {} },
    { type: 'wokwi-vcc', id: 'vcc1', top: 100, left: 300, attrs: {} },
    { type: 'wokwi-gnd', id: 'gnd1', top: 300, left: 300, attrs: {} },
    { type: 'wokwi-led', id: 'led1', top: 200, left: 300, attrs: { color: 'red' } },
    { type: 'wokwi-text', id: 'note1', top: 300, left: 400, attrs: { text: 'Power\nLED' } },
  ];

  it('brings the three in as the parts of the same name, wires on their pins', async () => {
    const zip = new JSZip();
    zip.file(
      'diagram.json',
      JSON.stringify({
        version: 1,
        author: 'test',
        editor: 'wokwi',
        parts: PARTS,
        connections: [
          ['vcc1:VCC', 'led1:A', 'red', []],
          ['led1:C', 'gnd1:GND', 'black', []],
        ],
      }),
    );
    zip.file('sketch.ino', 'void setup() {}\nvoid loop() {}\n');
    const result = await importFromWokwiZip(
      new File([await zip.generateAsync({ type: 'blob' })], 'p.zip'),
    );
    const byId = Object.fromEntries(result.components.map((c) => [c.id, c]));
    expect(byId.vcc1.metadataId).toBe(VCC_ID);
    expect(byId.gnd1.metadataId).toBe(GROUND_ID);
    expect(byId.note1).toMatchObject({
      metadataId: TEXT_LABEL_ID,
      properties: { text: 'Power\nLED' },
    });
    const ends = result.wires.map(
      (w) => `${w.start.componentId}:${w.start.pinName} ${w.end.componentId}:${w.end.pinName}`,
    );
    expect(ends).toEqual(['vcc1:VCC led1:A', 'led1:C gnd1:GND']);

    // And out again under Wokwi's own types.
    const diagram = buildWokwiDiagram(
      result.components,
      result.wires,
      result.boardType ?? 'arduino-uno',
    );
    const types = Object.fromEntries(diagram.parts.map((p) => [p.id, p.type]));
    expect(types.vcc1).toBe('wokwi-vcc');
    expect(types.gnd1).toBe('wokwi-gnd');
    expect(types.note1).toBe('wokwi-text');
    expect(diagram.parts.find((p) => p.id === 'note1')!.attrs).toMatchObject({
      text: 'Power\nLED',
    });
  });
});
