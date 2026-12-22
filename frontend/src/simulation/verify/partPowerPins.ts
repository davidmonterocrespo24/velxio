/**
 * Which pins of a part take its supply and which its ground: the one place
 * that says so, for the checks that judge how a part is fed (reversedSupply
 * here, and whatever a private build exports from it for its own checks).
 *
 * An element says it of its own pins (`pinInfo[].signals`, { type: 'power',
 * signal: 'VCC' | 'GND' }), and that is what is read first. The names alone
 * decide only for a part that declares no power pin at all (the 74HC chips,
 * the op-amps, a data-driven brick). A part that declares one of the two and
 * not the other is taken at its word: it has no supply of its own to get
 * backwards (a relay driver's GND, a rotary dialer's).
 *
 * Null for a part this question is not for:
 *   - one that works either way round: a potentiometer, a joystick, a contact
 *     with a pull-up. Swapping its two ends turns the reading round, and
 *     somebody may want that (velxio/velxio-prod#21);
 *   - a custom chip, whose pins are its author's, and an instrument, whose
 *     probes go anywhere.
 */
import { ComponentRegistry } from '../../services/ComponentRegistry';
import { readPinInfo } from '../../utils/readPinInfo';
import { GROUND_PIN_RE } from '../spice/NetlistBuilder';

export interface PowerPins {
  supply: readonly string[];
  ground: readonly string[];
  /** It also runs from its data line, with its supply pin on ground: the parasite power of a bare 1-Wire chip. */
  parasite?: true;
}

/** One pin as its element declares it. */
export interface DeclaredPin {
  name: string;
  signals?: readonly unknown[];
}

/** A supply pin by name, for a part whose element declares none. */
const SUPPLY_NAME_RE = /^(vcc|vdd|vin|vs|vm|vmot|v\+|12v|5v|3v3|3\.3v)([._]?\d+)?$/i;
/** A ground by name: the netlist's, and an op-amp's negative supply. */
const isGroundName = (name: string): boolean => GROUND_PIN_RE.test(name) || name === 'V-';

/**
 * Parts that work either way round. The 7905 is here because its input is
 * the negative one: fed from below its ground, its VIN rightly sits on what
 * the rest of the circuit calls ground.
 */
const REVERSIBLE = new Set<string>([
  'potentiometer',
  'slide-potentiometer',
  'analog-joystick',
  'ky-040',
  'tilt-switch',
  'ntc-temperature-sensor',
  'reg-7905',
]);

/** Declare parts that work either way round, for a build that adds its own. */
export function registerReversibleParts(ids: Iterable<string>): void {
  for (const id of ids) REVERSIBLE.add(id);
}

const PARASITE_POWERED = new Set<string>();

/** Declare parts that also run from their data line (PowerPins.parasite), for a build that has some. */
export function registerParasitePoweredParts(ids: Iterable<string>): void {
  for (const id of ids) PARASITE_POWERED.add(id);
}

/** What an element's `signals` say of a pin: supply, ground, or nothing about power. */
function declaredRole(pin: DeclaredPin): 'supply' | 'ground' | null {
  for (const s of pin.signals ?? []) {
    const signal = s as { type?: unknown; signal?: unknown } | null;
    if (signal?.type === 'power') return signal.signal === 'GND' ? 'ground' : 'supply';
  }
  return null;
}

/** The supply and ground pins of a part with these pins, or null (see above). */
export function powerPinsOf(metadataId: string, pins: readonly DeclaredPin[]): PowerPins | null {
  if (REVERSIBLE.has(metadataId) || metadataId === 'custom-chip' || metadataId.startsWith('instr-')) return null;
  let supply = pins.filter((p) => declaredRole(p) === 'supply').map((p) => p.name);
  let ground = pins.filter((p) => declaredRole(p) === 'ground').map((p) => p.name);
  if (supply.length === 0 && ground.length === 0) {
    supply = pins.map((p) => p.name).filter((n) => SUPPLY_NAME_RE.test(n));
    ground = pins.map((p) => p.name).filter(isGroundName);
  }
  // The NeoPixel's element declares its DIN a ground, beside the VSS that is one.
  if (ground.some(isGroundName)) ground = ground.filter(isGroundName);
  if (supply.length === 0 || ground.length === 0) return null;
  const power: PowerPins = { supply: [...new Set(supply)], ground: [...new Set(ground)] };
  return PARASITE_POWERED.has(metadataId) ? { ...power, parasite: true } : power;
}

/**
 * The power pins of a part of the store, from its element: the one on the
 * canvas, or a loose one with the part's defaults and properties (an LCD has
 * other pins with its I2C backpack).
 */
export function powerPinsOfPart(part: {
  id: string;
  metadataId: string;
  properties: Record<string, unknown>;
}): PowerPins | null {
  if (typeof document === 'undefined') return null;
  let pins = readPinInfo<DeclaredPin>(document.getElementById(part.id));
  if (!pins) {
    const meta = ComponentRegistry.getInstance().getById(part.metadataId);
    if (!meta || !customElements.get(meta.tagName)) return null;
    const loose = document.createElement(meta.tagName) as HTMLElement & Record<string, unknown>;
    for (const [key, value] of Object.entries({ ...meta.defaultValues, ...part.properties })) {
      if (typeof value === 'object' || !(key in loose)) continue;
      try {
        loose[key] = value;
      } catch {
        // A property the element only reads: its pins do not depend on it.
      }
    }
    pins = readPinInfo<DeclaredPin>(loose);
  }
  return pins ? powerPinsOf(part.metadataId, pins) : null;
}
