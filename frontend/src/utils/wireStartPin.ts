/**
 * A second click on a pin.
 *
 * A wire from a pin to itself joins nothing, and until 2026-12 the second
 * click on a pin made one: in the week of 2026-12-15, 1,187 of the 3,516
 * people who laid wires one at a time did it at least once. So such a click
 * never makes a wire. What it means goes by when it comes:
 *   - the rest of a double click: the hand was only fast, and what the first
 *     click did stands. The wire it picked up stays in the hand, the wire it
 *     ended is made, and no other one is picked up from there: 108 people of
 *     that week double clicked every pin, start and end;
 *   - later, on the pin the wire starts from: the wire is put down where it
 *     was picked up, and is gone.
 */
import type { WireEndpoint } from '../types/wire';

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

/** The pin clicked last, and when. */
export interface ClickedPin extends Pick<WireEndpoint, 'componentId' | 'pinName'> {
  timeStamp: number;
}

/**
 * Is this click on `pin` the rest of the double click that the click before it
 * (on a pin, and nowhere else since) began? The browser's count says it
 * whichever square it fell on: the hand may drift by a pixel or two between
 * the two, and the pins of a header are ten apart. A finger's taps have to be
 * on one pin.
 */
export function isRestOfDoubleClick(
  before: ClickedPin,
  pin: Pick<WireEndpoint, 'componentId' | 'pinName'>,
  click: PinClick,
): boolean {
  return click.detail > 1 || (isSamePin(before, pin) && click.timeStamp - before.timeStamp <= DOUBLE_CLICK_MS);
}
