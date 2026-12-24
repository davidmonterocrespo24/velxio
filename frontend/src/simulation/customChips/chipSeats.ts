/**
 * Where each chip that runs in this tab keeps its pins: the board it lives on
 * and that board's PinManager. The solve puts the levels of a chip's inputs
 * there. They used to go to the PinManager of the board on screen, so a chip of
 * another board read no button until the user selected its board.
 */
import type { PinManager } from '../PinManager';

export interface ChipSeat {
  /** Null for a chip on a canvas with no board. */
  readonly boardId: string | null;
  readonly pinManager: PinManager;
}

const seats = new Map<string, ChipSeat>();

/** The chip is on, until what this returns is called or it is seated again. */
export function seatChip(componentId: string, seat: ChipSeat): () => void {
  seats.set(componentId, seat);
  return () => {
    if (seats.get(componentId) === seat) seats.delete(componentId);
  };
}

export function chipSeat(componentId: string): ChipSeat | undefined {
  return seats.get(componentId);
}
