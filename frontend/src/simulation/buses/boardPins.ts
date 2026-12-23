/**
 * The BoardPins every engine adapter hands the fabric, built from the board's
 * PinManager so all of them read a chip select the same way (level channel,
 * pad drive state, and the host path for driving an input).
 */

import { boardPinRest } from '../customChips/busNets';
import type { PinManager } from '../PinManager';
import type { BoardPins } from './types';

/**
 * The buses' way into a board's inputs, through the two doors of its simulator
 * that the circuit uses too (connectDigitalInputsToMcu). The circuit pushes a
 * level when it changes and not again, so a pad a bus lets go of is given it here.
 */
export function inputDoors(sim: {
  pinManager: PinManager;
  setPinState(pin: number, level: boolean): void;
  releasePinState?(pin: number): void;
}): Required<Pick<BoardPins, 'driveInput' | 'releaseInput'>> {
  return {
    driveInput: (pin, level) => sim.setPinState(pin, level),
    releaseInput: (pin) => {
      const level = boardPinRest(sim.pinManager, pin);
      if (level === undefined) sim.releasePinState?.(pin);
      else sim.setPinState(pin, level);
    },
  };
}

export function boardPinsFromPinManager(
  pm: PinManager,
  driveInput?: (pin: number, level: boolean) => void,
): BoardPins {
  return {
    onPinChange: (pin, cb) => pm.onPinChange(pin, cb),
    peekPinState: (pin) => pm.peekPinState(pin),
    peekPad: (pin) => {
      const p = pm.peekPad(pin);
      return p ? { drive: p.drive, pull: p.pull } : undefined;
    },
    onPadChange: (pin, cb) => pm.onPadChange(pin, () => cb()),
    pinHost: pm,
    ...(driveInput ? { driveInput } : {}),
  };
}
