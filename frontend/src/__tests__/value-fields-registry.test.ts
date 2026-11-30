/**
 * registerValueFields: a part a private build ships declares its number
 * fields next to the SPICE mapper it registers (registerSpiceMapper), and the
 * readers of valueFields.ts treat it as one of the table's parts: the
 * fallback the netlist uses, the invalid-value finding, the inspector's
 * readout, the number a drawn field hands its element. An id nobody
 * registered reads no number, as before, and an OSS part keeps its own row.
 */
import { describe, it, expect } from 'vitest';
import { componentToSpice, registerSpiceMapper } from '../simulation/spice/componentToSpice';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import { parseValueWithUnits } from '../simulation/spice/valueParser';
import {
  elementValueOf,
  readValueField,
  readoutOf,
  registerValueFields,
  unreadableValues,
  valueFieldOf,
  valueFieldsOf,
  type ValueField,
} from '../simulation/spice/valueFields';

/** A cell whose voltage and internal resistance are properties, read with
 *  the fallbacks its fields declare. */
const CELL = 'test-registered-cell';
const CELL_FIELDS: ValueField[] = [
  { prop: 'voltage', label: 'voltage', unit: 'V', fallback: 3.7 },
  { prop: 'resistance', label: 'internal resistance', unit: 'Ω', fallback: 0.1, drawn: true },
];
registerSpiceMapper(CELL, (comp, netLookup) => {
  const pos = netLookup('+');
  const neg = netLookup('−');
  if (!pos || !neg) return null;
  return {
    cards: [
      `V_${comp.id} ${pos} ${comp.id}_int DC ${parseValueWithUnits(comp.properties.voltage, 3.7)}`,
      `R_${comp.id}_esr ${comp.id}_int ${neg} ${parseValueWithUnits(comp.properties.resistance, 0.1)}`,
    ],
    modelsUsed: new Set(),
  };
});
registerValueFields(CELL, CELL_FIELDS);

function emit(metadataId: string, properties: Record<string, unknown>): string {
  const out = componentToSpice(
    { id: 'x', metadataId, properties },
    (pin) => `n_${pin === '+' ? 'p' : 'n'}`,
    { vcc: 5 },
  );
  return out ? out.cards.join('\n') : '';
}

describe('registerValueFields: a registered part', () => {
  it('has the fields it registered, one by one', () => {
    expect(valueFieldsOf(CELL).map((f) => f.prop)).toEqual(['voltage', 'resistance']);
    expect(valueFieldOf(CELL, 'voltage')?.fallback).toBe(3.7);
    expect(valueFieldOf(CELL, 'colour')).toBeUndefined();
  });

  it('emits the fallback its table promises, missing, at the fallback and unreadable', () => {
    for (const field of valueFieldsOf(CELL)) {
      const missing = emit(CELL, {});
      expect(missing, field.prop).toContain('DC 3.7');
      expect(emit(CELL, { [field.prop]: field.fallback }), field.prop).toBe(missing);
      expect(emit(CELL, { [field.prop]: 'not a value' }), field.prop).toBe(missing);
      expect(readValueField({ metadataId: CELL, properties: {} }, field.prop), field.prop).toBe(
        field.fallback,
      );
    }
    expect(readValueField({ metadataId: CELL, properties: { voltage: '12V' } }, 'voltage')).toBe(
      12,
    );
  });

  it('reports a text that is not a value, and an empty one as empty', () => {
    expect(
      unreadableValues({ metadataId: CELL, properties: { voltage: 'twelve', resistance: '' } }).map(
        (u) => [u.field.prop, u.empty],
      ),
    ).toEqual([
      ['voltage', false],
      ['resistance', true],
    ]);
    expect(unreadableValues({ metadataId: CELL, properties: { voltage: '7.4' } })).toEqual([]);
  });

  it('gets the readout and, for a drawn field, the number its element is given', () => {
    expect(readoutOf(valueFieldOf(CELL, 'voltage')!, '3.3V')).toEqual({ ok: true, text: '3.3 V' });
    expect(elementValueOf(CELL, 'resistance', '100m')).toBe('0.1');
    expect(elementValueOf(CELL, 'voltage', '3.3V')).toBe('3.3V');
  });
});

describe('registerValueFields: what it leaves alone', () => {
  it('an id nobody registered reads no number, whatever its properties hold', () => {
    const id = 'test-unregistered-cell';
    expect(valueFieldsOf(id)).toEqual([]);
    expect(unreadableValues({ metadataId: id, properties: { voltage: 'twelve' } })).toEqual([]);
    expect(readValueField({ metadataId: id, properties: {} }, 'voltage')).toBeNaN();
    expect(elementValueOf(id, 'voltage', 'twelve')).toBe('twelve');
  });

  it('an OSS part keeps its own row: the table is read before the registry', () => {
    const before = valueFieldsOf('resistor');
    registerValueFields('resistor', [
      { prop: 'value', label: 'resistance', unit: 'Ω', fallback: 1 },
    ]);
    registerValueFields('resistor-4k7', [
      { prop: 'value', label: 'resistance', unit: 'Ω', fallback: 1 },
    ]);
    expect(valueFieldsOf('resistor')).toBe(before);
    expect(valueFieldOf('resistor', 'value')?.fallback).toBe(1000);
    expect(valueFieldOf('resistor-4k7', 'value')?.fallback).toBe(1000);
  });

  it('registering an id again replaces its fields', () => {
    const id = 'test-registered-twice';
    registerValueFields(id, [{ prop: 'a', label: 'a', unit: 'V', fallback: 1 }]);
    registerValueFields(id, [{ prop: 'b', label: 'b', unit: 'A', fallback: 2 }]);
    expect(valueFieldsOf(id).map((f) => f.prop)).toEqual(['b']);
  });
});

describe("a 'ratio' field: a fraction or a percentage, from 0 to 1", () => {
  // A converter's efficiency, the case that had no unit: "85%" was no value
  // to the shared parser, so the field had no readout and a wrong text no
  // finding.
  const CONVERTER = 'test-registered-ratio-part';
  registerValueFields(CONVERTER, [
    { prop: 'efficiency', label: 'efficiency', unit: 'ratio', fallback: 0.85 },
  ]);
  const part = (efficiency?: unknown) => ({
    metadataId: CONVERTER,
    properties: efficiency === undefined ? {} : { efficiency },
  });

  it('reads 0.85, 85% and 85 % as 0.85, and a number as it is', () => {
    expect(readValueField(part('0.85'), 'efficiency')).toBe(0.85);
    expect(readValueField(part('85%'), 'efficiency')).toBe(0.85);
    expect(readValueField(part(' 85 % '), 'efficiency')).toBe(0.85);
    expect(readValueField(part('100%'), 'efficiency')).toBe(1);
    expect(readValueField(part('0%'), 'efficiency')).toBe(0);
    expect(readValueField(part(0.7), 'efficiency')).toBe(0.7);
    expect(readValueField(part(), 'efficiency')).toBe(0.85);
  });

  it('a text out of 0 to 1 (or 0% to 100%), or not a ratio, runs with the fallback and is reported', () => {
    for (const bad of ['85', '120%', '-5%', '1.5', 'high', '850m', '0,85']) {
      expect(readValueField(part(bad), 'efficiency'), bad).toBe(0.85);
      const found = unreadableValues(part(bad));
      expect(found.map((u) => [u.field.prop, u.empty]), bad).toEqual([['efficiency', false]]);
    }
    expect(unreadableValues(part('85'))[0]!.why).toContain('85%');
    expect(unreadableValues(part('0,85'))[0]!.why).toContain('comma');
    expect(unreadableValues(part(''))[0]!.empty).toBe(true);
    for (const ok of ['0.85', '85%', '1', '0']) expect(unreadableValues(part(ok)), ok).toEqual([]);
  });

  it('reads out as a percentage, and so does the fallback', () => {
    const f = valueFieldOf(CONVERTER, 'efficiency')!;
    expect(readoutOf(f, '0.9')).toEqual({ ok: true, text: '90 %' });
    expect(readoutOf(f, '87.5%')).toEqual({ ok: true, text: '87.5 %' });
    const bad = readoutOf(f, '90');
    expect(bad.ok).toBe(false);
    expect(bad.ok ? '' : bad.fallback).toBe('85 %');
  });

  it('the circuit check names the field and the percentage it runs with', { timeout: 30_000 }, async () => {
    const r = await verifyCircuit({
      components: [{ id: 'u1', metadataId: CONVERTER, properties: { efficiency: '85' } }],
      wires: [],
      boards: [],
      analysis: { kind: 'op' },
    });
    const finding = r.errors.find((e) => e.code === 'invalid-value' && e.componentId === 'u1');
    expect(finding).toBeDefined();
    expect(finding!.message).toContain('efficiency "85"');
    expect(finding!.message).toContain('runs with 85 %');
  });

  it('a unit that is not a ratio still reads "85%" as no value, as before', () => {
    expect(readValueField({ metadataId: CELL, properties: { voltage: '85%' } }, 'voltage')).toBe(3.7);
  });
});
