/**
 * The pads that were fed and nothing feeds any more (velxio/velxio-prod#361).
 *
 * connectDigitalInputsToMcu and connectAnalogInputsToMcu push the level and the
 * voltage of each pad a source is on. What a pad was told has to be taken back
 * when that ends, or a deleted wire goes on being read, in this run and in the
 * next: on the chip an input nothing drives sits at its own pull, or floats
 * (RM0008 9.1.7 and RM0090 8.3.9). So each connector remembers the pads that
 * were fed, by itself or by a part it left the pad to, which writes it and has
 * no way to take that back when it is deleted. After a solve it lets go, once,
 * of those nothing drives any more.
 *
 * A pad behind an open contact is one of them too: the net is in the solve, at
 * the 0 V of the deck's own pull-down, with nothing on it that holds it
 * (BuildNetlistResult.netHold).
 *
 * A pad missing from a solve is not always such a pad. It is left as it is
 * while
 *   - the solve has no voltage at all: it failed, or had no board in it;
 *   - the canvas has a wire on the pad: the solve is older than the wire;
 *   - something the solve does not speak for is on its net. A part with no
 *     model writes the pad itself and claims nothing (a joystick's axis), a
 *     chip that runs in the board's worker drives the pad from there, and an
 *     open-drain line between two boards idles on a net without a source.
 * A chip that runs in this tab is on such a net too, the netlist has no card
 * for it there. What it drives is asked of the chips (busNets.boardPinHeld,
 * chipPadVolts), and with that answered the solve speaks for the rest of it.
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
 * The fed pads one connector looks after, until it lets go of them. By
 * simulator, which is what holds a level from one run to the next: a change of
 * the boards list forgets nothing here, and a board's new simulator was told
 * nothing yet.
 */
export class FedPads {
  private readonly bySim = new WeakMap<object, Set<number>>();

  add(sim: object, pin: number): void {
    const pins = this.bySim.get(sim);
    if (pins) pins.add(pin);
    else this.bySim.set(sim, new Set([pin]));
  }

  has(sim: object, pin: number): boolean {
    return this.bySim.get(sim)?.has(pin) ?? false;
  }

  /** False for a pad that was not one of them. */
  delete(sim: object, pin: number): boolean {
    return this.bySim.get(sim)?.delete(pin) ?? false;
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

/** What can be asked of a pin that a solve has no source on. */
export interface UndrivenPads {
  /** Does nothing drive it? */
  nothingDrives(pin: number): boolean;
  /**
   * Is a part of this canvas on it that the solve does not speak for? It may
   * have written the pad, which goes with it then. An end that is no part of
   * the canvas proves nothing: until a new canvas has its first solve the
   * store has the one of the canvas before, and what is on the pad by then may
   * be of a part this canvas has there (a potentiometer with a wire missing is
   * not in the deck, and writes its own reading).
   */
  partWrites(pin: number): boolean;
}

/**
 * Asks of the pads of `boardId` that a solve has no source on. `pinOf` gives
 * the pin of a pad's name: a pad may have several. `inWorker` answers for a
 * part that runs in the board's worker, by its id. The nets are gone through
 * at the first question, and once.
 */
export function undrivenPads(
  boardId: string,
  pinOf: (pinName: string) => number,
  pinNetMap: ReadonlyMap<string, string>,
  { wires = [], components = [] }: DrawnCircuit,
  inWorker: (componentId: string) => boolean = () => false,
): UndrivenPads {
  const isPad = (end: WireEnd, pin: number): boolean => end.componentId === boardId && pinOf(end.pinName) === pin;
  let index: { onNet: Map<string, WireEnd[]>; kinds: Map<string, string> } | undefined;
  const build = () => {
    const onNet = new Map<string, WireEnd[]>();
    for (const [key, net] of pinNetMap) {
      const colon = key.indexOf(':');
      const end = { componentId: key.slice(0, colon), pinName: key.slice(colon + 1) };
      const ends = onNet.get(net);
      if (ends) ends.push(end);
      else onNet.set(net, [end]);
    }
    return { onNet, kinds: new Map(components.map((c) => [c.id, c.metadataId])) };
  };
  const indexed = () => (index ??= build());
  /** The other ends on the pin's nets that the solve does not speak for; undefined for a pin on no net. */
  const unspokenFor = (pin: number): WireEnd[] | undefined => {
    const { onNet, kinds } = indexed();
    const nets = [...onNet.values()].filter((ends) => ends.some((end) => isPad(end, pin)));
    if (nets.length === 0) return undefined;
    return nets
      .flat()
      .filter(
        (end) =>
          !isPad(end, pin) && !(solveSpeaksFor(kinds.get(end.componentId)) && !inWorker(end.componentId)),
      );
  };
  return {
    nothingDrives: (pin) => {
      const others = unspokenFor(pin);
      if (others) return others.length === 0;
      return !wires.some(({ start, end }) => isPad(start, pin) || isPad(end, pin));
    },
    partWrites: (pin) => unspokenFor(pin)?.some((end) => indexed().kinds.has(end.componentId)) ?? false,
  };
}
