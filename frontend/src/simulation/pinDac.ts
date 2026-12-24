/**
 * An analog output of a chip (a channel of its DAC) on a pin, as its engine
 * tells it, for everything that hears of pins. The circuit has the volts from
 * the PinManager. What has no circuit of its own and listens to the pin's
 * level (a driver's enable, a chip of this tab) gets the one that a digital
 * input of this board would read there. It is no edge of a digital output: a
 * link to another pad goes by the volts (Interconnect).
 */
import { boardInputSwitch } from './LogicFamilies';
import { boardPinRest } from './customChips/busNets';
import type { PinDac } from './Esp32Bridge';
import type { PinManager } from './PinManager';
import { fromSolve } from './solvedLevels';

export function applyPinDac(
  pm: PinManager,
  boardKind: string,
  { gpio, volts, buffered }: PinDac,
): void {
  pm.setPinVolts(gpio, volts === null ? null : { volts, buffered });
  // The level of a digital output is the program's.
  if (pm.getPinDirection(gpio) === 1) return;
  const { rise, fall } = boardInputSwitch(boardKind);
  const was = pm.getPinState(gpio);
  const level =
    volts === null ? (boardPinRest(pm, gpio) ?? false) : volts >= rise || (was && volts > fall);
  if (level !== was) fromSolve(() => pm.triggerPinChange(gpio, level, 'external'));
}
