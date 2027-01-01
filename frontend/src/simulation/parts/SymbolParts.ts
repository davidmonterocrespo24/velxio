/**
 * The ground and supply symbols (parts `gnd` and `vcc`).
 *
 * Neither has a model, because the netlist already knows them by their pin:
 * a pin named GND is node 0, and a pin named VCC is on the logic rail where
 * no other supply holds its net (NetlistBuilder, GROUND_PIN_RE / VCC_PIN_RE).
 *
 * The one behaviour here is each symbol's warning. On a board's supply net
 * the netlist keeps the board's rail and ignores a ground symbol (a part's
 * pin name never overrides a board's supply), which a bench would not: there
 * the symbol is a short. A supply symbol on a ground is the mirror of it. The
 * part says so on the symbol itself.
 */
import { PartSimulationRegistry } from './PartSimulationRegistry';
import { busRegistry } from '../buses';
import type { ResolvedPin } from '../buses/types';

export const GROUND_ID = 'gnd';
export const VCC_ID = 'vcc';
export const TEXT_LABEL_ID = 'text';
const GROUND_PIN = 'GND';
const VCC_PIN = 'VCC';

/**
 * Why a ground symbol cannot be ground where it is wired, or null when it
 * can: on a board's supply pad. Only what the trace can name. A GPIO is not a
 * fault: an input strapped to ground is wiring somebody may want.
 */
export function groundSymbolFault(at: ResolvedPin): string | null {
  if (at.kind === 'rail' && at.rail === 'vcc') {
    return (
      'This ground symbol is wired to a board supply pin. The simulation ignores it there; ' +
      'on a bench it shorts the supply. Wire it to a GND pin, or remove it.'
    );
  }
  return null;
}

/**
 * Why a supply symbol cannot be a supply where it is wired, or null when it
 * can: on a ground. A GPIO is not a fault (a pin tied high is wiring somebody
 * may want), and neither is a board's own supply pad.
 */
export function vccSymbolFault(at: ResolvedPin): string | null {
  if (at.kind === 'rail' && at.rail === 'gnd') {
    return (
      'This supply symbol is wired to ground. On a bench that shorts the supply. ' +
      'Wire it to the pin that needs power, or remove it.'
    );
  }
  return null;
}

type FaultElement = HTMLElement & { fault?: string | null };

// The canvas attaches a part on mount and again after every wire edit, so the
// mark follows the wiring whether or not the simulation runs.
const marked = (id: string, pin: string, faultAt: (at: ResolvedPin) => string | null) =>
  PartSimulationRegistry.register(id, {
    attachEvents: (element, _simulator, _getPin, componentId) => {
      const el = element as FaultElement;
      let at: ResolvedPin = { kind: 'floating' };
      try {
        at = busRegistry.resolvePin(componentId, pin);
      } catch {
        /* no circuit to read yet: nothing to say */
      }
      el.fault = faultAt(at);
      return () => {
        el.fault = null;
      };
    },
  });
marked(GROUND_ID, GROUND_PIN, groundSymbolFault);
marked(VCC_ID, VCC_PIN, vccSymbolFault);
