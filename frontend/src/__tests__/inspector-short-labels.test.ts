/**
 * The inspector's labels are short and consistent (velxio/velxio-prod#291):
 * the signal generator showed `waveform` next to long phrases the row cut
 * with an ellipsis, the NTC's R0 had no short label, stored names sat next to
 * real labels, the relay warning quoted `coil_voltage = 24` while the
 * inspector says "Coil voltage (V)", and help texts used the options' stored
 * names ("auto", "cathode") while the lists show Auto and Cathode.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import type { BuildNetlistInput } from '../simulation/spice/types';

interface Prop {
  name: string;
  label?: string;
  description?: string;
  control?: string;
  options?: string[];
}
const META: Array<{ id: string; properties: Prop[] }> = JSON.parse(
  readFileSync(resolve(process.cwd(), 'public/components-metadata.json'), 'utf-8'),
).components;
const prop = (id: string, name: string): Prop => {
  const p = META.find((c) => c.id === id)?.properties.find((x) => x.name === name);
  if (!p) throw new Error(`no ${id}.${name}`);
  return p;
};

describe('catalogue labels (#291)', () => {
  it.each([
    ['signal-generator', 'waveform', 'Waveform'],
    ['signal-generator', 'frequency', 'Frequency (Hz)'],
    ['signal-generator', 'amplitude', 'Amplitude (V)'],
    ['signal-generator', 'offset', 'Offset (V)'],
    ['power-supply', 'frequency', 'Frequency (Hz)'],
    ['ntc-temperature-sensor', 'R0', 'R0 (Ω)'],
    ['resistor', 'value', 'Value'],
    ['resistor', 'power', 'Power rating (W)'],
    ['led', 'color', 'Color'],
    ['pushbutton', 'pressed', 'Pressed'],
    ['capacitor-electrolytic', 'voltage', 'Voltage rating (V)'],
    ['cap-elec-10u', 'voltage', 'Voltage rating (V)'],
    ['cap-elec-1000u', 'voltage', 'Voltage rating (V)'],
    ['lcd1602-i2c', 'background', 'Panel color'],
    ['lcd1602-i2c', 'color', 'Pixel color'],
    ['lcd2004-i2c', 'i2cAddress', 'I2C address'],
    ['relay', 'include_flyback', 'Flyback diode'],
  ])('%s.%s is labelled "%s"', (id, name, label) => {
    expect(prop(id, name).label).toBe(label);
  });

  it('no description in the catalogue uses British spelling for colour', () => {
    const british = META.flatMap((c) =>
      c.properties.filter((p) => /colour/i.test(`${p.label ?? ''} ${p.description ?? ''}`)).map((p) => `${c.id}.${p.name}`),
    );
    expect(british).toEqual([]);
  });

  it('the common-pin help texts name the options as the list shows them', () => {
    for (const id of ['rgb-led', '7segment']) {
      const p = prop(id, 'common');
      for (const opt of p.options ?? []) {
        // An option is introduced by its list name ("Cathode: ..."), never by
        // the stored one ("cathode: ..."); "a common cathode" in a sentence
        // is prose, not the option.
        expect(p.description, `${id}: "${opt}"`).not.toMatch(new RegExp(`(?:^|[.:;] )${opt}\\b`, 'u'));
      }
      expect(p.description).toMatch(/Cathode/);
    }
  });
});

describe('the relay warning names the field as the inspector does (#291)', () => {
  it('a 24 V coil on 5 V says "Coil voltage", not coil_voltage = 24', async () => {
    const w = (id: string, a: [string, string], b: [string, string]) => ({
      id,
      start: { componentId: a[0], pinName: a[1] },
      end: { componentId: b[0], pinName: b[1] },
    });
    const input: BuildNetlistInput = {
      components: [
        { id: 'psu1', metadataId: 'power-supply', properties: { voltage: 5, currentLimit: 1 } },
        { id: 'k1', metadataId: 'relay', properties: { coil_voltage: 24 } },
        { id: 'rl', metadataId: 'resistor', properties: { value: '1000' } },
      ],
      wires: [
        w('w1', ['psu1', '+'], ['k1', 'COIL+']),
        w('w2', ['k1', 'COIL-'], ['psu1', '-']),
        w('w3', ['psu1', '+'], ['k1', 'COM']),
        w('w4', ['k1', 'NO'], ['rl', '1']),
        w('w5', ['rl', '2'], ['psu1', '-']),
      ],
      boards: [],
      analysis: { kind: 'op' },
    };
    const warning = (await verifyCircuit(input)).warnings.find((x) => x.code === 'voltage-mismatch' && x.componentId === 'k1');
    expect(warning?.message).toBeDefined();
    expect(warning!.message).not.toContain('coil_voltage');
    expect(warning!.message).toContain('Coil voltage');
  });
});
