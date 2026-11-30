/**
 * An ESP32 pad over its 3.6 V while the circuit runs (velxio/velxio-prod#261):
 * the check before Run sees only the canvas as it stood, so a potentiometer
 * turned up during the run reached the pad unwarned; and the message printed
 * the reading with one decimal, "at 3.6 V — above the 3.6 V".
 */
import { describe, it, expect } from 'vitest';
import { solvedGpioOverVoltages } from '../simulation/verify/gpioOverVoltage';

const esp = [{ id: 'esp', boardKind: 'esp32' }];
const map = new Map([
  ['esp:4', 'n_pot'],
  ['esp:GND', '0'],
  ['esp:VIN', 'n_vin'],
]);

describe('GPIO over-voltage from a published solve (#261)', () => {
  it('flags a pad a hair over the limit, with the digits that show it', () => {
    const found = solvedGpioOverVoltages(esp, { n_pot: 3.611, n_vin: 5 }, map);
    expect(found).toHaveLength(1);
    expect(found[0]!.pinName).toBe('4');
    expect(found[0]!.message).toContain('GPIO4 at 3.61 V — above the 3.6 V an ESP32 pin takes (VDD + 0.3 V)');
  });

  it('keeps one decimal when it already tells the reading from the limit', () => {
    const found = solvedGpioOverVoltages(esp, { n_pot: 4.98 }, map);
    expect(found[0]!.message).toContain('at 5.0 V — above the 3.6 V');
  });

  it('is quiet at the limit, on a supply pin and on a board that declares none', () => {
    expect(solvedGpioOverVoltages(esp, { n_pot: 3.6, n_vin: 5 }, map)).toEqual([]);
    const stm = [{ id: 'esp', boardKind: 'stm32-bluepill' }];
    expect(solvedGpioOverVoltages(stm, { n_pot: 5 }, map)).toEqual([]);
  });
});
