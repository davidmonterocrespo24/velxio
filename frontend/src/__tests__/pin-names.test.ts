/**
 * The pin that a wire's name means. Boards, gallery examples and saved
 * projects do not all spell a pin alike, and the canvas finds it anyway
 * (pinPositionCalculator.ts `findPin`).
 */
import { describe, expect, it } from 'vitest';
import { findPin } from '../utils/pinPositionCalculator';

const pins = (...names: string[]) => names.map((name) => ({ name, x: 0, y: 0 }));
const UNO = pins('GND.1', 'GND.2', '5V', '3.3V', '13', 'A0');
const ESP32 = pins('GND', 'GND2', '3V3', 'VIN', '13', 'VP', 'VN');
const PICO = pins('GP13', 'GND.1', 'GND.2', 'VBUS', '3V3');

describe('the pin that a name means', () => {
  it.each([
    ['its own name first', UNO, 'GND.2', 'GND.2'],
    ['the first of several', UNO, 'GND', 'GND.1'],
    ['one that has no number here', ESP32, 'GND.1', 'GND'],
    ['3V3 on a board that says 3.3V', UNO, '3V3', '3.3V'],
    ['3.3V on a board that says 3V3', ESP32, '3.3V', '3V3'],
    ['5V where USB brings it', PICO, '5V', 'VBUS'],
    ['5V where it comes in', ESP32, '5V', 'VIN'],
    ['GND2 on a board that says GND.2', UNO, 'GND2', 'GND.2'],
    ['D13 on a board that says 13', ESP32, 'D13', '13'],
    ['D13 on a board that says GP13', PICO, 'D13', 'GP13'],
    ['13 on a board that says GP13', PICO, '13', 'GP13'],
    ['36 on a board that says VP', ESP32, '36', 'VP'],
    ['39 on a board that says VN', ESP32, '39', 'VN'],
  ])('%s', (_, board, asked, found) => {
    expect(findPin(board, asked)?.name).toBe(found);
  });

  it('GP15 by what the pin is described as', () => {
    const nano = [{ name: 'D2', description: 'GPIO25' }, { name: 'D3', description: 'GPIO15' }];
    expect(findPin(nano, 'GP15')?.name).toBe('D3');
  });

  it('none, when the board has nothing like it', () => {
    expect(findPin(UNO, 'A7')).toBeUndefined();
    expect(findPin(ESP32, 'D50')).toBeUndefined();
    expect(findPin([], 'GND')).toBeUndefined();
  });
});
