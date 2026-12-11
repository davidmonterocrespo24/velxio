/**
 * The fields of a part that the simulator reads as a number, with their unit
 * and the number it uses when the field is missing or unreadable.
 *
 * The mappers in componentToSpice read these properties through the shared
 * parser (valueParser.ts) with the same defaults; this table is what the
 * other readers of the same fields consult, so they agree with the netlist:
 *
 *   - the circuit check reports a field whose text is not a value, naming the
 *     part, the field and the number the simulation uses instead
 *     (circuitVerifier, invalid-value);
 *   - the part inspector shows the interpreted value next to the field
 *     ("= 4.7 kΩ"), or why the text is not one;
 *   - the transient window (storeAdapter) and the source checks read the
 *     frequency, voltage and current limit the netlist was built with.
 *
 * A spec builds every part with each field missing, at its fallback and
 * unreadable, and requires the three netlists to agree, so a default changed
 * in one place and not the other fails there (value-fields.test.ts).
 */
import { PASSIVE_PRESETS } from './componentToSpice';
import { parseValue, parseRatio, formatQuantity, formatRatio, type ValueParse } from './valueParser';
import { dipSwitchValues } from '../benchParts';

/**
 * A field's unit. 'ratio' is a dimensionless share (a converter's
 * efficiency): its text is a fraction ("0.85") or a percentage ("85%"), from
 * 0 to 1 (parseRatio), and it reads out as a percentage. A mapper reads such
 * a field through readValueField, which knows the unit; parseValueWithUnits
 * would take "85%" for no value at all.
 */
export type ValueUnit = 'Ω' | 'F' | 'H' | 'V' | 'A' | 'Hz' | 'ratio';

export interface ValueField {
  /** The component property that holds the text. */
  prop: string;
  /** How messages name the field. */
  label: string;
  unit: ValueUnit;
  /** What the simulator uses when the property is missing or unreadable. */
  fallback: number;
  /**
   * The field is read only in some modes of the part: a supply's frequency
   * only in AC, a generator's frequency and amplitude on any waveform but DC.
   * `prop` is the property that picks the mode, `default` the mode the mapper
   * takes when it is missing; the field is read when the mode (lower case) is
   * in `in`, or is not in `notIn`. Absent: the field is always read.
   */
  readIn?: { prop: string; default: string; in?: readonly string[]; notIn?: readonly string[] };
  /**
   * The part's drawing shows this field, and its element reads the number
   * itself: wokwi-resistor draws its colour bands from parseFloat(value), so
   * the field's text "4k7" drew the bands of 4 ohms and "1M" those of 1 ohm
   * (velxio/velxio-prod#230). Such a field reaches the element as the number
   * the simulation uses (elementValueOf), never as the text.
   */
  drawn?: boolean;
}

const field = (
  prop: string,
  label: string,
  unit: ValueUnit,
  fallback: number,
  readIn?: ValueField['readIn'],
  drawn?: boolean,
): ValueField => ({
  prop,
  label,
  unit,
  fallback,
  ...(readIn ? { readIn } : {}),
  ...(drawn ? { drawn } : {}),
});

/** The power supply's modes, as its mapper reads them (componentToSpice). */
const SUPPLY_AC_ONLY = { prop: 'mode', default: 'dc', in: ['ac'] } as const;
/** The generator's waveforms: DC emits only the offset. */
const GENERATOR_NOT_DC = { prop: 'waveform', default: 'sine', notIn: ['dc'] } as const;

const RESISTOR = [field('value', 'resistance', 'Ω', 1000, undefined, true)];
const CAPACITOR = [field('value', 'capacitance', 'F', 1e-6)];
const INDUCTOR = [field('value', 'inductance', 'H', 1e-3)];

const FIELDS: Readonly<Record<string, readonly ValueField[]>> = {
  resistor: RESISTOR,
  'resistor-us': RESISTOR,
  'analog-resistor': RESISTOR,
  capacitor: CAPACITOR,
  'capacitor-electrolytic': CAPACITOR,
  'analog-capacitor': CAPACITOR,
  inductor: INDUCTOR,
  'analog-inductor': INDUCTOR,
  potentiometer: [
    field('total', 'track resistance', 'Ω', 10_000),
    field('resistance', 'track resistance', 'Ω', 10_000),
  ],
  'ntc-temperature-sensor': [
    field('R0', 'resistance at 25 °C', 'Ω', 10_000),
    field('pullup', 'pull-up resistance', 'Ω', 10_000),
  ],
  photoresistor: [
    field('dark', 'dark resistance', 'Ω', 1_000_000),
    field('pullup', 'pull-up resistance', 'Ω', 10_000),
    // The module's DO comparator (ldrModel, LDR_MODULE_DO_THRESHOLD_V).
    field('threshold', 'DO threshold', 'V', 2.5),
  ],
  'power-supply': [
    field('voltage', 'voltage', 'V', 5),
    field('frequency', 'frequency', 'Hz', 50, SUPPLY_AC_ONLY),
    field('currentLimit', 'current limit', 'A', 1),
  ],
  'signal-generator': [
    field('frequency', 'frequency', 'Hz', 1000, GENERATOR_NOT_DC),
    field('amplitude', 'amplitude', 'V', 1, GENERATOR_NOT_DC),
    field('offset', 'offset', 'V', 0),
  ],
  relay: [field('coil_resistance', 'coil resistance', 'Ω', 70), field('coil_voltage', 'coil voltage', 'V', 5)],
};

/** Catalog ids that are the same part as an entry above (componentToSpice's aliases). */
const ALIASES: Readonly<Record<string, string>> = {
  ...PASSIVE_PRESETS,
  'photoresistor-sensor': 'photoresistor',
};

// Overlay seam: a private build registers the number fields of a part it
// ships outside the OSS tree, next to the SPICE mapper it registers for the
// same id (componentToSpice, registerSpiceMapper), with the fallbacks that
// mapper uses. Every reader above then agrees with its netlist: the circuit
// check's invalid-value, the inspector's readout, readValueField. Empty in a
// pure OSS build, and consulted after FIELDS so an OSS part keeps its own.
const registeredFields: Record<string, readonly ValueField[]> = {};

/**
 * Declare the number fields of a part a private build ships (see the note
 * above), each as a row of FIELDS is. Registering the same id again replaces
 * its fields.
 */
export function registerValueFields(metadataId: string, fields: readonly ValueField[]): void {
  registeredFields[metadataId] = [...fields];
}

/** The number fields of a part (none for a part the simulator reads no number from). */
export function valueFieldsOf(metadataId: string): readonly ValueField[] {
  return (
    FIELDS[metadataId] ?? FIELDS[ALIASES[metadataId] ?? ''] ?? registeredFields[metadataId] ?? []
  );
}

/** One number field of a part, or undefined if that property is not one. */
export function valueFieldOf(metadataId: string, prop: string): ValueField | undefined {
  return valueFieldsOf(metadataId).find((f) => f.prop === prop);
}

interface PartLike {
  metadataId: string;
  properties: Record<string, unknown>;
}

/** A field's text read for its unit: a ratio by parseRatio, any other unit by
 *  the shared parser. */
export function parseFieldValue(unit: ValueUnit, raw: unknown): ValueParse {
  return unit === 'ratio' ? parseRatio(raw) : parseValue(raw);
}

/** A field's number as a person reads it: "4.7 kΩ", "85 %". */
export function formatFieldValue(value: number, unit: ValueUnit): string {
  return unit === 'ratio' ? formatRatio(value) : formatQuantity(value, unit);
}

/**
 * The number the netlist uses for a field: its text read by the shared
 * parser (parseFieldValue, for the field's unit), or the field's fallback
 * when it is missing or unreadable.
 */
export function readValueField(comp: PartLike, prop: string): number {
  const f = valueFieldOf(comp.metadataId, prop);
  const raw = comp.properties[prop];
  const parsed = f ? parseFieldValue(f.unit, raw) : parseValue(raw);
  if (parsed.ok) return parsed.value;
  return f ? f.fallback : NaN;
}

/**
 * What a part's element is given for one of its properties. A number field
 * the drawing shows (`drawn`) gets the number the simulation uses, written
 * out plainly: "4700" for "4k7", and the field's fallback for a text that is
 * not a value, which is what the inspector says the simulation runs. So the
 * colour bands and the netlist agree. A DIP switch's positions go as an
 * array of the element's own. Every other property passes as it is, and the
 * project keeps the text the user typed.
 */
export function elementValueOf(metadataId: string, prop: string, raw: unknown): unknown {
  // A DIP switch's element flips a lever by writing into the array it holds,
  // and tells of it with an event of its own. Handed the project's array it
  // changed the project behind the store's back, so the canvas took the flip
  // for no change at all; handed the text a project can save the positions
  // as, it drew the characters. It gets an array of its own, read the way the
  // netlist reads the property (benchParts.dipSwitchValues).
  if (metadataId === 'dip-switch-8' && prop === 'values') return dipSwitchValues(raw).map((on) => (on ? 1 : 0));
  const f = valueFieldOf(metadataId, prop);
  if (!f?.drawn) return raw;
  const parsed = parseFieldValue(f.unit, raw);
  return String(parsed.ok ? parsed.value : f.fallback);
}

/**
 * Whether the part, in the mode its properties pick, reads this field at all.
 * A DC supply never reads its frequency, nor a DC generator its frequency or
 * amplitude: whatever those fields hold, the netlist is the same.
 */
export function fieldIsRead(comp: PartLike, f: ValueField): boolean {
  const when = f.readIn;
  if (!when) return true;
  const mode = String(comp.properties[when.prop] ?? when.default).toLowerCase();
  if (when.in && !when.in.includes(mode)) return false;
  if (when.notIn && when.notIn.includes(mode)) return false;
  return true;
}

export interface UnreadableValue {
  field: ValueField;
  /** What the property holds. */
  raw: unknown;
  /** Why it is not a value (the parser's words). */
  why: string;
  /** The field is empty: no text the simulation would contradict. */
  empty: boolean;
}

/**
 * The fields of a part that hold something the simulator cannot read. A
 * missing property is not one of them: the part simply has its default.
 * An empty one is, since it reads as a value the user removed; `empty` says
 * so. A field the part's mode does not read is never one of them: a DC
 * supply whose "AC mode only" frequency was empty blocked Run over a number
 * nothing used (velxio/velxio-prod#118).
 */
export function unreadableValues(comp: PartLike): UnreadableValue[] {
  const out: UnreadableValue[] = [];
  for (const f of valueFieldsOf(comp.metadataId)) {
    if (!fieldIsRead(comp, f)) continue;
    const raw = comp.properties[f.prop];
    if (raw === undefined || raw === null) continue;
    const parsed = parseFieldValue(f.unit, raw);
    if (!parsed.ok) out.push({ field: f, raw, why: parsed.message, empty: parsed.reason === 'empty' });
  }
  return out;
}

/** What a field's text means, for the readout next to it. */
export type ValueReadout =
  | { ok: true; text: string }
  | { ok: false; comma: boolean; fallback: string; why: string };

export function readoutOf(field: ValueField, raw: unknown): ValueReadout {
  const parsed = parseFieldValue(field.unit, raw);
  if (parsed.ok) return { ok: true, text: formatFieldValue(parsed.value, field.unit) };
  return {
    ok: false,
    comma: parsed.reason === 'comma',
    fallback: formatFieldValue(field.fallback, field.unit),
    why: parsed.message,
  };
}
