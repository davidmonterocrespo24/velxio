/**
 * The pads of the boards whose level comes from the read-back (PadReadBack).
 *
 * The connectors that carry the solves of the canvas to the boards remember
 * what they put on a pad, so it is not enough that a board refuses their
 * levels while a pad is served: they leave it alone, and write it again when
 * it is given back, whatever they had there before.
 */
type GivenBack = (boardId: string, pins: readonly number[]) => void;

const served = new Map<string, Set<number>>();
const listeners = new Set<GivenBack>();

export function isServedPad(boardId: string, pin: number): boolean {
  return served.get(boardId)?.has(pin) ?? false;
}

export function setPadsServed(boardId: string, pins: readonly number[], on: boolean): void {
  let own = served.get(boardId);
  if (!own) served.set(boardId, (own = new Set()));
  if (on) {
    for (const pin of pins) own.add(pin);
    return;
  }
  const back = pins.filter((pin) => own.delete(pin));
  if (back.length > 0) for (const given of listeners) given(boardId, back);
}

export function onPadsGivenBack(listener: GivenBack): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}
