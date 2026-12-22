/**
 * The pads the solve fed and has nothing more to say about
 * (velxio/velxio-prod#361).
 *
 * connectDigitalInputsToMcu and connectAnalogInputsToMcu push the level and the
 * voltage of each pad a source is on. What a pad was told has to be taken back
 * when that ends, or a deleted wire goes on being read, in this run and in the
 * next: on the chip an input nothing drives sits at its own pull, or floats
 * (RM0008 9.1.7 and RM0090 8.3.9). So each connector remembers the pads it fed,
 * and after a solve lets go, once, of those nothing drives any more.
 *
 * A pad missing from a solve is not always such a pad. It is left as it is
 * while
 *   - the solve has no voltage at all: it failed, or had no board in it;
 *   - the canvas has a wire on the pad: the solve is older than the wire;
 *   - something the solve does not speak for is on its net. A part with no
 *     model writes the pad itself and claims nothing (a joystick's axis), and
 *     an open-drain line between two boards idles on a net without a source.
 */
import { isBreadboard } from '../../utils/breadboardNets';
import { isJunction } from '../../utils/junction';
import { isSpiceMapped, mappedPartDrivesPins } from './componentToSpice';

interface WireEnd {
  componentId: string;
  pinName: string;
}

/** What is drawn, as the simulator store has it; a store written by hand may have neither. */
export interface DrawnCircuit {
  wires?: ReadonlyArray<{ start: WireEnd; end: WireEnd }>;
  components?: ReadonlyArray<{ id: string; metadataId: string }>;
}

/** Did this solve bring any voltage? */
export function hasVoltages(nodeVoltages: Record<string, number>): boolean {
  return Object.values(nodeVoltages).some(Number.isFinite);
}

/**
 * The pads one connector fed, until it lets go of them. By simulator, which is
 * what holds a level from one run to the next: a change of the boards list
 * forgets nothing here, and a board's new simulator was told nothing yet.
 */
export class FedPads {
  private readonly bySim = new WeakMap<object, Set<number>>();

  add(sim: object, pin: number): void {
    const pins = this.bySim.get(sim);
    if (pins) pins.add(pin);
    else this.bySim.set(sim, new Set([pin]));
  }

  delete(sim: object, pin: number): void {
    this.bySim.get(sim)?.delete(pin);
  }

  /** The pads fed on `sim`, safe to delete from on the way. */
  of(sim: object): number[] {
    return [...(this.bySim.get(sim) ?? [])];
  }
}

/** Is the deck the whole truth about what this part does to a net? */
function solveSpeaksFor(metadataId: string | undefined): boolean {
  if (metadataId === undefined) return false;
  if (isBreadboard(metadataId) || isJunction(metadataId)) return true;
  return isSpiceMapped(metadataId) && !mappedPartDrivesPins(metadataId);
}

/**
 * Does nothing drive `pin` of `boardId`? Asked of a pad this solve has no
 * source on. `pinOf` gives the pin of a pad's name: a pad may have several.
 */
export function nothingDrives(
  boardId: string,
  pin: number,
  pinOf: (pinName: string) => number,
  pinNetMap: ReadonlyMap<string, string>,
  { wires = [], components = [] }: DrawnCircuit,
): boolean {
  const isPad = (end: WireEnd): boolean => end.componentId === boardId && pinOf(end.pinName) === pin;
  const ends = [...pinNetMap].map(([key, net]) => {
    const colon = key.indexOf(':');
    return { componentId: key.slice(0, colon), pinName: key.slice(colon + 1), net };
  });
  const nets = new Set(ends.filter(isPad).map((end) => end.net));
  if (nets.size === 0) return !wires.some(({ start, end }) => isPad(start) || isPad(end));
  const kinds = new Map(components.map((c) => [c.id, c.metadataId]));
  return ends.every((end) => !nets.has(end.net) || isPad(end) || solveSpeaksFor(kinds.get(end.componentId)));
}
