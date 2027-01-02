/**
 * Where a Wokwi part and the part of this catalogue that simulates it differ,
 * for the parts this repository has itself. (A part a consumer adds brings
 * its own translation through registerWokwiPartTranslator, and that one is
 * asked first.)
 *
 * The cases so far:
 *
 *  - The character LCDs. In Wokwi the I2C backpack is an attribute of the one
 *    part: `wokwi-lcd1602` (or `wokwi-lcd2004`) with `pins: "i2c"` has the
 *    four pins GND VCC SDA SCL and answers at `i2cAddress` (0x27). Here the
 *    backpack is a part of its own, `lcd1602-i2c` / `lcd2004-i2c`, and
 *    `lcd1602` / `lcd2004` are the parallel ones. Imported under the bare
 *    name, an I2C LCD got the parallel model: drawn with its four pins, wired
 *    right, and blank, since nothing answered on the bus. It is the most
 *    used part that came in wrong (34,517 projects of the 350,673 of the
 *    Wokwi corpus use the 16x2 this way and 7,509 the 20x4).
 *
 *  - The A4988 driver. Wokwi names its two grounds GND.1 (beside VDD, the
 *    logic side) and GND.2 (beside VMOT); this catalogue's part names the one
 *    beside VMOT `GND` and the one beside VDD `GND.2`. A wire to GND.1 named
 *    no pin and hung from the part's corner (2,885 corpus projects).
 *
 *  - Four logic parts: the buffer, the 2:1 multiplexer and the D flip-flops
 *    with reset, and with set and reset (see LOGIC below).
 *
 *  - The clock generator, which is the signal generator set to a square with
 *    its reference on a ground symbol (import only: a signal generator is
 *    written out as what it is).
 *
 * Both directions are here, so that a project exported to Wokwi names the
 * part and its pins as Wokwi does.
 */

type Attrs = Record<string, unknown>;

export interface OwnPartImport {
  metadataId: string;
  properties: Attrs;
  pin?: (wokwiPin: string) => string;
  /**
   * A pin of the imported part that the importer wires to a ground symbol it
   * adds beside it: the Wokwi part is referenced to ground with no pin for
   * it, and the part here has its reference on a pad.
   */
  groundPin?: string;
}

export interface OwnPartExport {
  type: string;
  attrs: Attrs;
  pin?: (velxioPin: string) => string;
}

/** Wokwi LCD type -> the part with the I2C backpack. */
const I2C_LCD: Readonly<Record<string, string>> = {
  'wokwi-lcd1602': 'lcd1602-i2c',
  'wokwi-lcd2004': 'lcd2004-i2c',
};
const I2C_LCD_TYPE: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(I2C_LCD).map(([type, id]) => [id, type]),
);
/** Wokwi's default address for the backpack. */
const LCD_I2C_ADDRESS = '0x27';

const A4988_IN: Readonly<Record<string, string>> = { 'GND.1': 'GND.2', 'GND.2': 'GND' };
const A4988_OUT: Readonly<Record<string, string>> = { 'GND.2': 'GND.1', GND: 'GND.2' };

/**
 * The logic parts Wokwi names another way: its buffer and its 2:1 multiplexer
 * call the output OUT (and the buffer's input IN), its flip-flops the
 * inverted output NOTQ. Each row is the Velxio part and Wokwi's pin -> ours.
 */
const LOGIC: Readonly<Record<string, { id: string; pins: Readonly<Record<string, string>> }>> = {
  'wokwi-gate-buffer': { id: 'logic-gate-buffer', pins: { IN: 'A', OUT: 'Y' } },
  'wokwi-mux-2': { id: 'logic-gate-mux', pins: { OUT: 'Y' } },
  'wokwi-flip-flop-dr': { id: 'flip-flop-dr', pins: { NOTQ: 'Qbar' } },
  'wokwi-flip-flop-dsr': { id: 'flip-flop-dsr', pins: { NOTQ: 'Qbar' } },
};
const inverse = (pins: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(pins).map(([wokwi, ours]) => [ours, wokwi]));
const LOGIC_OUT: Readonly<Record<string, { type: string; pins: Readonly<Record<string, string>> }>> =
  Object.fromEntries(Object.entries(LOGIC).map(([type, row]) => [row.id, { type, pins: inverse(row.pins) }]));

/**
 * Wokwi's clock generator is one pin, CLK, a square wave between ground and
 * the logic supply at `frequency` ("10k" when it says none; "k" and "m" are
 * kHz and MHz). Here that is the signal generator set to a square, with its
 * GND pad on a ground symbol. The swing is 0 to 3.3 V: a logic 1 for a 5 V
 * board and for the gates, and within what a 3.3 V board's pins take.
 */
const CLOCK_SWING_V = 3.3;
const CLOCK_DEFAULT_HZ = 10_000;
export function clockHz(frequency: unknown): number {
  const m = /^\s*([0-9]*\.?[0-9]+)\s*([kKmM]?)/.exec(String(frequency ?? ''));
  if (!m) return CLOCK_DEFAULT_HZ;
  const scale = m[2] === '' ? 1 : m[2].toLowerCase() === 'k' ? 1e3 : 1e6;
  const hz = parseFloat(m[1]) * scale;
  return hz > 0 ? hz : CLOCK_DEFAULT_HZ;
}

const rename = (table: Readonly<Record<string, string>>) => (pin: string) => table[pin] ?? pin;

/** What a Wokwi part of this catalogue's own is imported as, or null for the part of the same name. */
export function importOwnWokwiPart(type: string, attrs: Attrs): OwnPartImport | null {
  const lcd = I2C_LCD[type];
  if (lcd && String(attrs.pins ?? '').trim().toLowerCase() === 'i2c') {
    return {
      metadataId: lcd,
      properties: { ...attrs, pins: 'i2c', i2cAddress: attrs.i2cAddress ?? LCD_I2C_ADDRESS },
    };
  }
  if (type === 'wokwi-a4988') {
    return { metadataId: 'a4988', properties: { ...attrs }, pin: rename(A4988_IN) };
  }
  if (type === 'wokwi-clock-generator') {
    return {
      metadataId: 'signal-generator',
      properties: {
        waveform: 'square',
        frequency: clockHz(attrs.frequency),
        amplitude: CLOCK_SWING_V / 2,
        offset: CLOCK_SWING_V / 2,
      },
      pin: rename({ CLK: 'SIG' }),
      groundPin: 'GND',
    };
  }
  const logic = LOGIC[type];
  if (logic) return { metadataId: logic.id, properties: { ...attrs }, pin: rename(logic.pins) };
  return null;
}

/** What a part of this catalogue is written as in a Wokwi diagram, or null for `wokwi-<id>` as it is. */
export function exportOwnWokwiPart(metadataId: string, attrs: Attrs): OwnPartExport | null {
  const lcd = I2C_LCD_TYPE[metadataId];
  if (lcd) return { type: lcd, attrs: { ...attrs, pins: 'i2c' } };
  if (metadataId === 'a4988') return { type: 'wokwi-a4988', attrs, pin: rename(A4988_OUT) };
  const logic = LOGIC_OUT[metadataId];
  if (logic) return { type: logic.type, attrs, pin: rename(logic.pins) };
  return null;
}
