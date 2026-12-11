/**
 * ldrModel — the resistance of a CdS photoresistor (LDR) against light.
 *
 * Datasheets give an LDR as a power law: R = R10 · (10 / lux)^γ, where R10 is
 * the resistance at 10 lux and γ = lg(R10 / R100) is the slope of the log-log
 * curve (Senba GL55 series manual), down to a dark resistance it never
 * exceeds. The defaults are a GL5528, the LDR of the common breakout module:
 * 10-20 kΩ at 10 lux (15 kΩ here), γ = 0.6, at least 1 MΩ dark. Across the
 * GL55 series the dark resistance is about 67 times R10 (0.5 MΩ for the
 * 5-10 kΩ GL5516, 10 MΩ for the 100-200 kΩ GL5549), so a part given only its
 * `rl10` gets the matching dark resistance.
 *
 * The model used before was R = Rdark / (1 + k · lux / 1000) with Rdark 1 MΩ
 * and k = 5: 952 kΩ at 10 lux and 167 kΩ at 1000 lux, 50 to 270 times a real
 * part, so the module's AO only moved between 0.05 and 0.28 V
 * (velxio/velxio-prod#103). `k` means nothing any more.
 *
 * The properties take Wokwi's names for the same element, so an imported
 * project keeps its values: `rl10` (kΩ at 10 lux) and `gamma`. `dark` is the
 * dark resistance in ohms with SPICE suffixes ("1Meg").
 */
import { parseValue, parseValueWithUnits } from './valueParser';

/** GL5528 (Senba GL55 series manual): R10 10-20 kΩ, γ 0.6, dark ≥ 1 MΩ. */
export const LDR_DEFAULTS = { rl10: 15, gamma: 0.6, darkOhms: 1_000_000 } as const;

export interface LdrParams {
  /** Resistance at 10 lux, kΩ. */
  rl10: number;
  /** Slope of log(R) against log(lux). */
  gamma: number;
  /** Dark resistance, ohms: the most the LDR ever reads. */
  darkOhms: number;
}

/** A positive finite number from a property, or the fallback. */
function positive(raw: unknown, fallback: number): number {
  const n = typeof raw === 'string' ? Number(raw.trim()) : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * RL10, in kΩ. A plain number is kΩ, as the field's label says; a value with
 * a scale factor or a unit ("39k", "39 kΩ", "4k7") is read in ohms the way the
 * resistor's field reads it, so "39k" is 39 kΩ, not 39 MΩ
 * (velxio/velxio-prod#289).
 */
function kiloOhms(raw: unknown, fallback: number): number {
  if (typeof raw === 'string' && !/^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\s*$/.test(raw)) {
    const parsed = parseValue(raw);
    return parsed.ok && parsed.value > 0 ? parsed.value / 1000 : fallback;
  }
  return positive(raw, fallback);
}

/**
 * The LDR parameters a part's properties ask for, with the GL5528 defaults.
 * `onBadDark` hears about a dark value too small to be one (see below).
 */
export function ldrParams(
  properties: Record<string, unknown>,
  onBadDark?: (raw: unknown, parsed: number) => void,
): LdrParams {
  const rl10 = kiloOhms(properties.rl10, LDR_DEFAULTS.rl10);
  // The dark resistance scales with R10 across the GL55 series (1 MΩ at 15 kΩ).
  let darkOhms = LDR_DEFAULTS.darkOhms * (rl10 / LDR_DEFAULTS.rl10);
  // `dark` goes through the SPICE suffix convention, where M is MILLI and
  // mega is `Meg`. A dark resistance below 1k is not a photoresistor: it is
  // almost always "1M" written meaning 1 megaohm, which parses to 0.001 ohm
  // and shorts the LDR whatever the light. Keep the default and say so.
  if (properties.dark !== undefined) {
    const parsed = parseValueWithUnits(properties.dark, darkOhms);
    if (parsed >= 1_000) darkOhms = parsed;
    else onBadDark?.(properties.dark, parsed);
  }
  return { rl10, gamma: positive(properties.gamma, LDR_DEFAULTS.gamma), darkOhms };
}

/** The LDR's resistance in ohms at `lux`. */
export function ldrResistance(lux: number, p: LdrParams = LDR_DEFAULTS): number {
  if (!(lux > 0)) return p.darkOhms;
  return Math.min(p.darkOhms, p.rl10 * 1000 * Math.pow(10 / lux, p.gamma));
}

/**
 * The breakout module (the LM393 light-sensor board, Wokwi's
 * wokwi-photoresistor-sensor): a fixed 10 kΩ from VCC to AO and the LDR from
 * AO to GND, so AO FALLS as the light rises. Dark reads near VCC, bright light
 * near 0 V:
 *
 *   AO = VCC · R_ldr / (R_ldr + 10 kΩ)
 *
 * - Wokwi: "The AO pin is connected between the LDR and the 10K resistor"; its
 *   table gives 4.96 V at 0.1 lux and 0.83 V at 1000 lux on 5 V (rl10 50 kΩ,
 *   gamma 0.7), and its lux formula takes the LDR as R = 10 kΩ · V / (5 − V)
 *   (docs.wokwi.com/parts/wokwi-photoresistor-sensor).
 * - The board's schematic: R2 10K from VCC to AO, the photoresistor R3 from AO
 *   to GND, and the LM393 driving DO HIGH in the dark.
 *
 * Velxio had the LDR on the VCC side until this was fixed, so AO rose with the
 * light, and a sketch written for the real module read darkness as light.
 * `pullup` overrides the fixed resistor (SPICE suffixes); a bare LDR part has
 * no fixed resistor and no polarity.
 */
export const LDR_MODULE_FIXED_OHMS = 10_000;

/** The module's fixed VCC-to-AO resistor in ohms: `pullup`, or 10 kΩ. */
export function ldrModuleFixedOhms(properties: Record<string, unknown>): number {
  const ohms = parseValueWithUnits(properties.pullup, LDR_MODULE_FIXED_OHMS);
  return ohms > 0 ? ohms : LDR_MODULE_FIXED_OHMS;
}

/** The module's AO on `vcc`, unloaded, with an LDR of `ldrOhms` (see above). */
export function ldrModuleAoVolts(
  vcc: number,
  ldrOhms: number,
  fixedOhms: number = LDR_MODULE_FIXED_OHMS,
): number {
  return (vcc * ldrOhms) / (ldrOhms + fixedOhms);
}

/**
 * The module's comparator, its LM393, against the threshold its potentiometer
 * sets: DO is HIGH while AO is above the threshold, in the dark, and LOW in
 * the light, when the module's DO LED lights. Wokwi's element takes the
 * threshold as `threshold`, in volts, 2.5 by default (about 100 lux with its
 * own LDR): "The digital output ("DO") pin goes high when it's dark, and low
 * when there's light" (docs.wokwi.com/parts/wokwi-photoresistor-sensor).
 */
export const LDR_MODULE_DO_THRESHOLD_V = 2.5;

/** The module's DO threshold in volts: `threshold`, or 2.5 V. */
export function ldrModuleDoThreshold(properties: Record<string, unknown>): number {
  return parseValueWithUnits(properties.threshold, LDR_MODULE_DO_THRESHOLD_V);
}

/** Whether the module drives DO HIGH (dark) with AO at `aoVolts` (see above). */
export function ldrModuleDoHigh(aoVolts: number, thresholdVolts: number): boolean {
  return aoVolts > thresholdVolts;
}

/**
 * DO's output stage. The LM393's output is an open collector, and the board
 * pulls it up to VCC through 10 kΩ (R3 on the common schematic), so DO is
 * HIGH only through that resistor: a load on DO in the dark gets what the
 * pull-up gives (about 0.4 mA into a transistor's base, 0.3 mA through a bare
 * LED), never the supply itself.
 */
export const LDR_MODULE_DO_PULLUP_OHMS = 10_000;

/**
 * The LM393's output transistor while it sinks, as I = I_SINK · tanh(V / knee):
 * 3.9 mA at 0.25 V and 14.5 mA at 1.5 V against the datasheet's typical
 * "saturation voltage 250 mV at I_SINK ≤ 4 mA" and "output sink current
 * 16 mA at V_O ≤ 1.5 V" (LM393, National / TI). A pin driven HIGH against it
 * in the light meets about 16 mA, not a short.
 */
export const LDR_MODULE_DO_SINK_AMPS = 0.016;
export const LDR_MODULE_DO_SINK_KNEE_VOLTS = 1;

/**
 * The output transistor while it is off: 1 GΩ, 5 nA at 5 V, between the
 * datasheet's 0.1 nA typical and 1 µA at most ("output leakage current").
 */
export const LDR_MODULE_DO_OFF_OHMS = 1e9;
