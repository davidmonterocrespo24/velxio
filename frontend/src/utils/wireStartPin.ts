/**
 * A click on the pin a wire starts from.
 *
 * A wire from a pin to itself joins nothing, and until 2026-12 the second
 * click on a pin made one: in the week of 2026-12-15, 1,187 of the 3,516
 * people who laid wires one at a time did it at least once. So such a click
 * never makes a wire. What it means goes by when it comes:
 *   - the second click of a double click: the hand was only fast, the wire
 *     stays in it;
 *   - later: the wire is put down where it was picked up, and is gone.
 */
import type { WireEndpoint, WireInProgress } from '../types/wire';

/**
 * A click on the square of a pin, as its event tells it: never the time its
 * handler runs. With 51 parts and 163 wires on the canvas, a busy machine took
 * over a second to draw the wire just picked up, and the second click of a
 * double click waits for that (2026-12-22).
 */
export interface PinClick {
  /** The clicks in a row, as the browser counts them: by the double click the person's own system is set to. A finger has none. */
  detail: number;
  timeStamp: number;
}

/**
 * How long after the first tap of a finger the second one of a double tap may
 * come, ms. The usual figure: what we record of a wire is the moment it was
 * finished, not the moment it was picked up, so our own data cannot say.
 */
export const DOUBLE_CLICK_MS = 400;

/**
 * One pin of one part, by name, which is all a wire keeps of its end. GND.1
 * and GND.2 of an Uno are two pins; the eight pads a Raspberry Pi calls GND
 * are one, and a wire between two of them would be drawn on the first of them
 * from end to end, with nothing to see.
 */
export function isSamePin(
  a: Pick<WireEndpoint, 'componentId' | 'pinName'>,
  b: Pick<WireEndpoint, 'componentId' | 'pinName'>,
): boolean {
  return a.componentId === b.componentId && a.pinName === b.pinName;
}

/**
 * Is this click on the start pin the rest of the double click that picked the
 * wire up? One with no event of its own is not: the pin was picked from a list
 * that closes at the first click, so it was opened again on purpose.
 */
export function isRestOfDoubleClick(wire: Pick<WireInProgress, 'startedAt'>, click?: PinClick): boolean {
  if (!click) return false;
  if (click.detail > 1) return true;
  return wire.startedAt !== undefined && click.timeStamp - wire.startedAt <= DOUBLE_CLICK_MS;
}
