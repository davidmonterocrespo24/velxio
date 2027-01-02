/**
 * The pull resistors a module has on its own board, which nobody draws: the
 * two that take SDA and SCL to VCC on an I2C breakout, those of a TM1637
 * display on CLK and DIO (velxio/velxio-prod#426).
 *
 * Declared once per part, for whoever has to know of them:
 *  - the netlist has each one between the net of its pad and the net of the
 *    module's supply or ground (spice/NetlistBuilder). Without them an idle
 *    I2C line solved at 0 V, where the bench reads the supply, and a
 *    controller that looks at its lines before a START (an STM32's) would
 *    take that for a bus somebody holds;
 *  - the checks of a pad's voltage, which do not name a line that only they
 *    take above the chip's rating (verify/gpioOverVoltage).
 * The digital net of a board pin (customChips/busNets) has them from the
 * part's host, ChipInstanceOptions.pulls, and those of SDA and SCL from the
 * software I2C bus (buses/softI2c).
 *
 * A bare chip has none: an EEPROM in a DIP package needs the two in the
 * drawing, as on a breadboard.
 */
import { CUSTOM_CHIP_ID, chipBackedPart, chipPinPad } from './customChips/chipBackedParts';
import { normalizeChipPulls } from './customChips/chipJson';

/** One resistor of a module's board, from a pad to the module's supply or to its ground. */
export interface ModulePull {
  pad: string;
  pull: 'up' | 'down';
  /** Absent: MODULE_PULL_OHMS. */
  ohms?: number;
}

/** What a module's pull has where its board's own value is not known. Most carry 10 kOhm, the others 2.2 to 4.7. */
export const MODULE_PULL_OHMS = 10_000;

/** The pull-ups of an I2C module, on SDA and SCL. */
export function i2cPullUps(ohms?: number): ModulePull[] {
  return ['SDA', 'SCL'].map((pad) => ({ pad, pull: 'up', ...(ohms && { ohms }) }));
}

const modules = new Map<string, readonly ModulePull[]>([
  ['bmp280', i2cPullUps()],
  // The Adafruit breakout's: https://learn.adafruit.com/ds1307-real-time-clock-breakout-board-kit
  ['ds1307', i2cPullUps(2200)],
  ['ds3231', i2cPullUps(4700)],
  ['lcd1602-i2c', i2cPullUps(4700)],
  ['lcd2004-i2c', i2cPullUps(4700)],
  ['mpu6050', [...i2cPullUps(4700), { pad: 'AD0', pull: 'down', ohms: 4700 }]],
  ['ssd1306-i2c-4pin', i2cPullUps(4700)],
]);

/** Say what resistors the board of `metadataId` has. Again for the same part, it replaces what was said. */
export function registerModulePulls(metadataId: string, pulls: readonly ModulePull[]): void {
  modules.set(metadataId, pulls);
}

const byPad = (
  pulls: Readonly<Record<string, 'up' | 'down'>>,
  padOf = (pin: string) => pin,
): ModulePull[] => Object.entries(pulls).map(([pin, pull]) => ({ pad: padOf(pin), pull }));

/** The resistors on the board of a part of the canvas. */
export function modulePulls(part: {
  metadataId: string;
  properties?: Readonly<Record<string, unknown>>;
}): readonly ModulePull[] {
  const said = modules.get(part.metadataId);
  if (said) return said;
  // A parallel LCD set to its I2C header is the backpack, pull-ups included
  // (how Wokwi writes an I2C LCD; see ProtocolParts).
  if (
    (part.metadataId === 'lcd1602' || part.metadataId === 'lcd2004') &&
    String(part.properties?.pins ?? '').trim().toLowerCase() === 'i2c'
  ) {
    return modules.get(`${part.metadataId}-i2c`) ?? [];
  }
  if (part.metadataId === CUSTOM_CHIP_ID) {
    try {
      return byPad(normalizeChipPulls(JSON.parse(String(part.properties?.chipJson || '{}')).pulls));
    } catch {
      return []; // the chip's host reports a manifest it cannot read
    }
  }
  const chip = chipBackedPart(part.metadataId);
  return chip?.pulls ? byPad(chip.pulls, (pin) => chipPinPad(chip, pin)) : [];
}
