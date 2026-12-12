/**
 * The parts a canvas with no board solves as circuit: names shared by their
 * SPICE mappers (spice/componentToSpice, BENCH_MAPPERS) and by the parts that
 * read the solve back (simulation/parts).
 *
 * With a board on the canvas a buzzer and a 7-segment display follow the
 * board's pins, as they always have, and are not in the netlist. With none
 * nothing drove them: a buzzer across a battery stayed silent, a display
 * behind a decoder stayed dark, a DIP switch closed nothing. There the
 * circuit is all there is, so there they are circuit. The DIP switch is
 * circuit with a board too (since 2026-12-12), as the slide switch is: the
 * board reads each lever's pin from the solve.
 *
 *
 *   - buzzer: a buzzer that sounds on DC, 5 V and 30 mA, from about a third
 *     of its rated current. It has no polarity: the part never had one with a board
 *     (either lead on the pin sounds it), and of the saved projects that
 *     ground one of its leads a third ground the red one (2026-12-11);
 *   - 7segment: one LED die per segment of each digit, between the segment
 *     pin and that digit's common, turned by the `common` property. A segment
 *     is lit by the current through its die. A display with a chip's output
 *     on one of its pins is left to its pins, as with a board (see the
 *     mapper);
 *   - dip-switch-8: eight contacts, switch n between its pins `na` and `nb`,
 *     closed where the `values` property holds a 1 (its mapper is in MAPPERS,
 *     not BENCH_MAPPERS: with a board or without one).
 */
import { branchKey } from './spice/branchKey';

// ── Buzzer ─────────────────────────────────────────────────────────────────

/** The buzzer's two leads, as the element names them (black, red). */
export const BUZZER_PINS = ['1', '2'] as const;
/** An active magnetic buzzer of the 5 V kind draws about 30 mA at 5 V. */
export const BUZZER_RATED_V = 5;
export const BUZZER_RATED_A = 0.03;
/** It starts to sound from about a third of its rated current: 10.5 mA,
 *  1.75 V across it. Half the rated voltage, and a drive switched on half
 *  the time from the rated voltage, sit clear of the threshold and sound; a
 *  single 1.5 V cell does not. */
export const BUZZER_SOUND_A = BUZZER_RATED_A * 0.35;
/** The note of its built-in oscillator. */
export const BUZZER_TONE_HZ = 2300;

export function buzzerSenseSource(componentId: string): string {
  return `V_${componentId}_sense`;
}

// ── 7-segment display ──────────────────────────────────────────────────────

export const SEVEN_SEGMENT_PINS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'DP'] as const;
export type SevenSegmentPin = (typeof SEVEN_SEGMENT_PINS)[number];
/** A segment is lit from this current through its die (a dim, visible LED). */
export const SEGMENT_LIT_A = 1e-3;

/** How many digits the display has (its `digits` property; 1 when unset). */
export function sevenSegmentDigits(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : parseInt(String(raw ?? 1), 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(8, Math.floor(n));
}

/** How many of its digits have a common of their own. The element has a pin
 *  per digit for 2, 3 and 4 digits; any other count keeps the pins of a
 *  single display (COM.1 and COM.2), however many digits it draws, and they
 *  all show what that one set of dies does. */
export function sevenSegmentWiredDigits(digits: number): number {
  return digits >= 2 && digits <= 4 ? digits : 1;
}

/** The common pins of digit `digit` (0-based): a display wired as a single
 *  one brings its common out on two pins, a larger one has a pin per digit. */
export function sevenSegmentCommons(digits: number, digit: number): readonly string[] {
  return sevenSegmentWiredDigits(digits) === 1 ? ['COM.1', 'COM.2'] : [`DIG${digit + 1}`];
}

/** Every pin a display of `digits` digits has, for a rule that asks what
 *  hangs on any of them. */
export function sevenSegmentAllPins(digits: number): string[] {
  const wired = sevenSegmentWiredDigits(digits);
  const commons = new Set<string>();
  for (let d = 0; d < wired; d++) for (const pin of sevenSegmentCommons(digits, d)) commons.add(pin);
  return [...SEVEN_SEGMENT_PINS, ...commons, 'COM', 'CLN'];
}

/** The 0 V source in series with the die of one segment of one digit. */
export function sevenSegmentSenseSource(componentId: string, digit: number, pin: SevenSegmentPin): string {
  return `V_${componentId}_d${digit + 1}_${pin.toLowerCase()}_sense`;
}

/** The key the solve publishes that source's current under. */
export function sevenSegmentSenseKey(componentId: string, digit: number, pin: SevenSegmentPin): string {
  return branchKey(sevenSegmentSenseSource(componentId, digit, pin));
}

/** The source in series with the colon's die (CLN to COM on a clock display). */
export function sevenSegmentColonSource(componentId: string): string {
  return `V_${componentId}_cln_sense`;
}

// ── DIP switch ─────────────────────────────────────────────────────────────

export const DIP_SWITCH_POSITIONS = 8;

/** The eight positions of a DIP switch from its `values` property: an array,
 *  or the text one is saved as ("1,0,0,..." or JSON). Open where unset. */
export function dipSwitchValues(raw: unknown): boolean[] {
  let list: unknown = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    try {
      list = text.startsWith('[') ? JSON.parse(text) : text.split(',');
    } catch {
      list = [];
    }
  }
  const values = Array.isArray(list) ? list : [];
  return Array.from({ length: DIP_SWITCH_POSITIONS }, (_, i) => {
    const v = values[i];
    return v === 1 || v === true || (typeof v === 'string' && (v.trim() === '1' || v.trim() === 'true'));
  });
}
