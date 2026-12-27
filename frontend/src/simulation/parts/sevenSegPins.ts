/**
 * What a 7-segment display's pins carry, as its LEDs see it.
 *
 * A segment lights, and a digit is selected, by the current a pin lets
 * through, and a pin nothing drives lets none through. A board pad the guest
 * released (an input: its weak pull, if any, passes far too little current to
 * see) or never configured (every pad comes out of reset an input) is such a
 * pin. The level channel cannot tell: it keeps the last level a pad had, and
 * a pin nobody ever drove reads LOW there. So a display pin on a board pad
 * reads the pad's drive state where the engine reports it (the pad channel:
 * AVR, RP2040; the direction channel: the ESP32 bridges), and a pin that no
 * channel has said anything about is open.
 *
 * A transistor between the board and a display pin (the classic multiplexed
 * common: an NPN pulling a cathode's common to ground, a PNP lifting an
 * anode's to the supply) is a switch. With a board on the canvas the display
 * is not in the circuit's netlist, so the collector's node holds nothing but
 * the collector and reads the same level with the transistor on and off. The
 * pin follows the base's drive instead, through the switch: driven while the
 * transistor conducts, open while it is off. The base's edges come on the
 * board's clock, which the display's persistence needs.
 */

import type { PinState } from '../PinResolver';
import { partPinsOnNode, traceDetailed, type TraceState } from '../PinTrace';
import { boardPadVolts } from '../customChips/chipRailPads';

/** The channels of a board's PinManager a display pin reads; a test double may have only the first. */
export interface DisplayPinChannels {
  onPinChange(pin: number, cb: (pin: number, state: boolean) => void): () => void;
  peekPinState?(pin: number): boolean | undefined;
  peekPad?(pin: number): { drive: 'low' | 'high' | 'z' } | undefined;
  onPadChange?(pin: number, cb: () => void): () => void;
  getPinDirection?(pin: number): 0 | 1 | undefined;
  onPinConfigChange?(pin: number, cb: () => void): () => void;
}

/** A display pin's level, and its changes. */
export interface PinFeed {
  read(): PinState;
  /** Calls `cb` when the level may have changed; returns the unsubscribe. */
  watch(cb: () => void): () => void;
}

/**
 * A resolver as a feed. The level its callback hands over is the one that
 * counts (a resolver need not have its getCurrentState up to date by then).
 */
export function resolverFeed(resolver: {
  getCurrentState(): PinState;
  onChange(cb: (state: PinState) => void): () => void;
}): PinFeed {
  let level = resolver.getCurrentState();
  return {
    read: () => level,
    watch: (cb) =>
      resolver.onChange((state) => {
        level = state;
        cb();
      }),
  };
}

/**
 * The level channel of a pin: the level last put on it, FLOATING while
 * nothing has. A pin manager that cannot be asked (a test double) is known by
 * the changes it reports.
 */
export function levelFeed(pm: DisplayPinChannels, pin: number): PinFeed {
  const peek = typeof pm.peekPinState === 'function' ? (p: number) => pm.peekPinState!(p) : null;
  let heard: PinState = 'FLOATING';
  const read = (): PinState => {
    if (!peek) return heard;
    const level = peek(pin);
    return level === undefined ? 'FLOATING' : level ? 'HIGH' : 'LOW';
  };
  return {
    read,
    watch: (cb) =>
      pm.onPinChange(pin, (_pin, state) => {
        heard = state ? 'HIGH' : 'LOW';
        cb();
      }),
  };
}

/**
 * What a board pad puts on the wire, `level` being what its level channel
 * says: open while the guest does not drive the pad (released, or never
 * configured since reset), its driven level while it does.
 */
export function padState(pm: DisplayPinChannels, pin: number, level: PinState): PinState {
  const pad = typeof pm.peekPad === 'function' ? pm.peekPad(pin) : undefined;
  if (pad) return pad.drive === 'z' ? 'FLOATING' : pad.drive === 'high' ? 'HIGH' : 'LOW';
  const direction = typeof pm.getPinDirection === 'function' ? pm.getPinDirection(pin) : undefined;
  if (direction === 0) return 'FLOATING';
  // A level channel that cannot be asked (a test double) is taken at its word.
  if (typeof pm.peekPinState !== 'function' || pm.peekPinState(pin) !== undefined) return level;
  // No level ever put on the pin: an output drives the level every pad comes
  // out of reset with, LOW; a pin of no known direction is one nobody
  // configured, an input.
  return direction === 1 ? 'LOW' : 'FLOATING';
}

/** A feed on a board pad: `level`, open while the guest does not drive the pad. */
export function padFeed(pm: DisplayPinChannels, pin: number, level: PinFeed): PinFeed {
  return {
    read: () => padState(pm, pin, level.read()),
    watch: (cb) => {
      const offs = [level.watch(cb)];
      if (typeof pm.onPadChange === 'function') offs.push(pm.onPadChange(pin, () => cb()));
      // The direction channel, and Stop's hard reset, which empties every
      // channel and says so here.
      if (typeof pm.onPinConfigChange === 'function') offs.push(pm.onPinConfigChange(pin, () => cb()));
      return () => offs.forEach((off) => off());
    },
  };
}

/** A transistor wired as a switch: an NPN on the low side, a PNP on the high side. */
export type DisplayPinSwitch = 'npn' | 'pnp';

/**
 * The display pin's level through the switch, `base` being what drives the
 * base: an NPN conducts while its base is HIGH and pulls the pin LOW, a PNP
 * conducts while its base is LOW and pulls it HIGH, and an off transistor
 * leaves the pin open.
 */
export function switchedState(sw: DisplayPinSwitch, base: PinState): PinState {
  if (sw === 'npn') return base === 'HIGH' ? 'LOW' : 'FLOATING';
  return base === 'LOW' ? 'HIGH' : 'FLOATING';
}

/** A display pin behind a switch, `base` being the feed of the pin that drives the base. */
export function switchFeed(sw: DisplayPinSwitch, base: PinFeed): PinFeed {
  return { read: () => switchedState(sw, base.read()), watch: (cb) => base.watch(cb) };
}

/**
 * Whether the wire walk from a display pin to what drives it crosses a
 * transistor (its C-B shortcut, PinTrace): the pad it finds then drives the
 * transistor's base, not the pin.
 */
export function crossesActiveDevice(state: TraceState, componentId: string, pinName: string): boolean {
  try {
    return traceDetailed(state, componentId, pinName, 0).crossedActiveDevice === true;
  } catch {
    return false;
  }
}

/** The BJTs the canvas has, by polarity (their SPICE cards: componentToSpice). */
const BJT_POLARITY: Readonly<Record<string, DisplayPinSwitch>> = {
  'bjt-2n2222': 'npn',
  'bjt-bc547': 'npn',
  'bjt-2n3055': 'npn',
  'bjt-2n3906': 'pnp',
  'bjt-bc557': 'pnp',
};

/**
 * The transistor switching a display pin, or null: a BJT whose collector is
 * on the pin's own node, no board pad being on it, and whose emitter is on the
 * rail that makes it a switch (an NPN's on ground, a PNP's on a supply).
 */
export function displayPinSwitch(state: TraceState, componentId: string, pinName: string): DisplayPinSwitch | null {
  try {
    const node = partPinsOnNode(state, componentId, pinName);
    if (node.boardPad) return null;
    for (const p of node.pins) {
      const sw = p.pinName === 'C' && p.metadataId ? BJT_POLARITY[p.metadataId] : undefined;
      if (!sw) continue;
      const emitter = traceDetailed(state, p.componentId, 'E', 0);
      if (emitter.arduinoPin !== -1 || !emitter.boardId || !emitter.railName) continue;
      const volts = boardPadVolts(state, emitter.boardId, emitter.railName);
      if (volts === null) continue;
      if (sw === 'npn' ? volts === 0 : volts > 0) return sw;
    }
  } catch {
    // A canvas the walk cannot read (a harness with no store): no switch.
  }
  return null;
}
