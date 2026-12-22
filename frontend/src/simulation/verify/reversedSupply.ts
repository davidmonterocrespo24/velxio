/**
 * A part fed the wrong way round: its supply pin on the board's ground and
 * its ground pin on the board's supply. A real module can burn at once, and
 * the simulation, which runs a sensor's model whatever its supply, said
 * nothing of it (2026-12-22).
 *
 * Read off the wires alone, before any solve: the pads of the boards name
 * the nets, a breadboard's strips and a terminal block's screws join them.
 * Which pins of a part are its supply and its ground comes from the caller
 * (partPowerPins.ts); a part that works either way round has none.
 *
 * Only a board's supply is judged: what a battery's terminals make of a net
 * depends on what else hangs there. And a net that holds a supply and a
 * ground of a board is a short, which has a rule of its own.
 */
import { breadboardGroupKey, hasInternalNets } from '../../utils/breadboardNets';
import { UnionFind } from '../spice/unionFind';
import type { BoardForSpice, BuildNetlistInput } from '../spice/types';
import type { CircuitWarning } from './circuitVerifier';
import type { PowerPins } from './partPowerPins';

export type PowerPinsLookup = (part: BuildNetlistInput['components'][number]) => PowerPins | null;

/**
 * - swapped: its supply pin is on a board's ground and its ground pin on a
 *   board's supply;
 * - ground-on-supply: only the ground pin is wrong. No part has a ground
 *   that belongs on a supply;
 * - supply-on-ground: only the supply is wrong, and it has no other. A part
 *   with a second supply may well have one it does not use on ground, and one
 *   that runs from its data line has it there on purpose.
 */
export type ReversedSupply = 'swapped' | 'ground-on-supply' | 'supply-on-ground';

export interface ReversedSupplyFinding {
  kind: ReversedSupply;
  componentId: string;
  message: string;
}

/**
 * What a pad of a board gives the wire on it. The board's own table says it
 * first: the pads its netlist holds at ground or on a rail, whatever a maker
 * printed beside them. The name says it of what the table leaves out: an
 * Uno's VIN is on no rail there and feeds a part as its 5V does. An enable
 * (3V3_EN), an analog reference (AREF) and a GPIO are neither.
 */
export function boardPadRole(
  board: Pick<BoardForSpice, 'groundPinNames' | 'vccPinNames' | 'auxPinNames'>,
  pad: string,
): 'supply' | 'ground' | null {
  if (board.groundPinNames?.includes(pad)) return 'ground';
  if (board.vccPinNames?.includes(pad) || board.auxPinNames?.includes(pad)) return 'supply';
  if (/^a?gnd(\d+|\.[0-9a-z]+)?$/i.test(pad)) return 'ground';
  return /^\+?(3v3|3\.3v|3v|5v|vcc|vdd|vdda|vbus|vin|vsys|vusb|vbat|bat|ioref|adc_vref)(\.[0-9a-z]+)?$/i.test(pad)
    ? 'supply'
    : null;
}

export function reversedSupplies(
  input: Pick<BuildNetlistInput, 'boards' | 'components' | 'wires'>,
  powerPinsOf: PowerPinsLookup,
): ReversedSupplyFinding[] {
  if (input.boards.length === 0) return [];
  const boards = new Map(input.boards.map((b) => [b.id, b] as const));
  const metaOf = new Map(input.components.map((c) => [c.id, c.metadataId] as const));
  const uf = new UnionFind();
  const nodeOf = (id: string, pin: string): string => {
    const meta = metaOf.get(id);
    const group = meta && hasInternalNets(meta) ? breadboardGroupKey(meta, pin) : null;
    return group ? `${id}|${group}` : `${id}:${pin}`;
  };
  for (const w of input.wires) {
    uf.union(nodeOf(w.start.componentId, w.start.pinName), nodeOf(w.end.componentId, w.end.pinName));
  }

  /** net -> the first supply pad and the first ground pad of a board on it, "5V of uno". */
  const pads = new Map<string, { supply?: string; ground?: string }>();
  const wired = new Map<string, Set<string>>();
  for (const w of input.wires) {
    for (const end of [w.start, w.end]) {
      (wired.get(end.componentId) ?? wired.set(end.componentId, new Set()).get(end.componentId)!).add(end.pinName);
      const board = boards.get(end.componentId);
      const role = board ? boardPadRole(board, end.pinName) : null;
      if (!role) continue;
      const net = uf.find(nodeOf(end.componentId, end.pinName));
      const at = pads.get(net) ?? pads.set(net, {}).get(net)!;
      at[role] ??= `${end.pinName} of ${end.componentId}`;
    }
  }

  const out: ReversedSupplyFinding[] = [];
  for (const part of input.components) {
    const pins = wired.get(part.id);
    const power = pins && !boards.has(part.id) ? powerPinsOf(part) : null;
    if (!pins || !power) continue;
    /** The board pad of `role` a pin is on, when no pad of the other role is there. */
    const padOn = (pin: string, role: 'supply' | 'ground'): string | undefined => {
      const at = pads.get(uf.find(nodeOf(part.id, pin)));
      return at && !(at.supply && at.ground) ? at[role] : undefined;
    };
    const supplies = power.supply.filter((p) => pins.has(p));
    const grounded = supplies.find((p) => padOn(p, 'ground'));
    const fed = power.ground.find((p) => pins.has(p) && padOn(p, 'supply'));
    const who = `${part.metadataId} ${part.id}`;
    if (grounded && fed) {
      out.push({
        kind: 'swapped',
        componentId: part.id,
        message:
          `${who} is powered backwards: its ${grounded} pin is on ${padOn(grounded, 'ground')} and its ${fed} pin ` +
          `on ${padOn(fed, 'supply')}. The simulation may run it anyway; a real one would likely be damaged. ` +
          `Swap the two wires.`,
      });
    } else if (fed) {
      out.push({
        kind: 'ground-on-supply',
        componentId: part.id,
        message:
          `${who} has its ground pin ${fed} on ${padOn(fed, 'supply')}. The simulation may run it anyway; a real one ` +
          `would not work and could be damaged. Wire ${fed} to a GND pin.`,
      });
    } else if (grounded && !power.parasite && supplies.every((p) => padOn(p, 'ground'))) {
      out.push({
        kind: 'supply-on-ground',
        componentId: part.id,
        message:
          `${who} has its supply pin ${grounded} on ${padOn(grounded, 'ground')}, so it gets no power. The simulation ` +
          `may run it anyway; a real one would do nothing. Wire ${grounded} to the supply it runs from.`,
      });
    }
  }
  return out;
}

/**
 * The same, as the circuit check reports it. A warning, like the electrolytic
 * capacitor put in backwards and the supply above a part's maximum: a real
 * part would not survive either, and the simulation runs.
 */
export function reversedSupplyWarnings(
  input: Pick<BuildNetlistInput, 'boards' | 'components' | 'wires'>,
  powerPinsOf: PowerPinsLookup | undefined,
): CircuitWarning[] {
  if (!powerPinsOf) return [];
  return reversedSupplies(input, powerPinsOf).map(({ componentId, message }) => ({
    severity: 'warning',
    code: 'reverse-polarity',
    componentId,
    message,
  }));
}
