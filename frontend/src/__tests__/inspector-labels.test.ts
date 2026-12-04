/**
 * How the part dialogs name catalog fields and list options:
 * - a short label, the description as help (velxio/velxio-prod#254);
 * - options as they read, not upper-cased: "0x76", not "0X76" (#263);
 * - the project's own value shown even when the list lacks it (#248).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { optionLabel, propertyLabel, selectOptions } from '../components/simulator/propertyLabels';

interface CatalogProp {
  name: string;
  label?: string;
  description?: string;
  control?: string;
  options?: string[];
}
const catalog = JSON.parse(
  readFileSync(resolve(__dirname, '../../public/components-metadata.json'), 'utf8'),
) as { components: Array<{ id: string; properties: CatalogProp[] }> };

describe('inspector labels and options', () => {
  it('a field with a short label keeps its description as help', () => {
    const supply = catalog.components.find((c) => c.id === 'power-supply')!;
    const limit = supply.properties.find((p) => p.name === 'currentLimit')!;
    const { label, help } = propertyLabel(limit);
    expect(label).toBe('Current limit (A)');
    expect(help).toMatch(/^Current limit in A\. Below it/);
    const bmp = catalog.components.find((c) => c.id === 'bmp280')!;
    expect(propertyLabel(bmp.properties.find((p) => p.name === 'i2cAddress')!).label).toBe('I2C address');
  });

  it('a field without one is labelled by its description, as before', () => {
    expect(propertyLabel({ name: 'power', description: 'Power rating (W)' })).toEqual({ label: 'Power rating (W)' });
    expect(propertyLabel({ name: 'value' })).toEqual({ label: 'value' });
  });

  it('every long catalog description has a short label', () => {
    const long = catalog.components.flatMap((c) =>
      c.properties
        .filter((p) => (p.description ?? '').length > 45 && !p.label)
        .map((p) => `${c.id}.${p.name}`),
    );
    // Parts whose fields are not edited in the inspector's list keep theirs.
    expect(long.filter((k) => !/^(gps-neo6m|ir-receiver|heart-beat-sensor)\./.test(k))).toEqual([]);
  });

  it('options read as written: addresses and numbers unchanged, words capitalised', () => {
    expect(optionLabel('0x76')).toBe('0x76');
    expect(optionLabel('0.125')).toBe('0.125');
    expect(optionLabel('dc')).toBe('DC');
    expect(optionLabel('sine')).toBe('Sine');
    expect(optionLabel('cathode')).toBe('Cathode');
  });

  it("a value the list lacks is offered, so the field shows what the project holds", () => {
    expect(selectOptions(['0.25', '5'], '10')).toEqual(['0.25', '5', '10']);
    expect(selectOptions(['0.25', '5'], '5')).toEqual(['0.25', '5']);
    expect(selectOptions(['0.25', '5'], '')).toEqual(['0.25', '5']);
    const resistor = catalog.components.find((c) => c.id === 'resistor')!;
    expect(resistor.properties.find((p) => p.name === 'power')!.options).toContain('25');
  });
});
