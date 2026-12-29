/**
 * Pad edges that reach the page together.
 *
 * An engine on the page tells of an edge as its program makes it. One that runs
 * elsewhere, in a worker, sends what it did for a few milliseconds in one
 * message, and the page replays it in one go: a thousand edges that lie ten
 * milliseconds apart on the board's clock come in within two or three of the
 * page's, faster or slower as the page has time. When one of them came in says
 * nothing about when it happened; that is with the edge (guestMs, see
 * guestClock.ts). So whoever replays such a message does it through
 * `replayTogether`, and the circuit service places the edges of it by the
 * board's clock alone, and asks the page's clock only now and then instead of
 * for every edge (CircuitSimulationService, `arrival`).
 *
 * An edge outside of it is by itself, as every edge was before there was a batch.
 */
let replaying = 0;
let batches = 0;

/** Run `replay`, which tells of what a board did in one stretch. */
export function replayTogether(replay: () => void): void {
  // What a batch sets off is told in the middle of it, and is a part of it.
  if (replaying !== 0) {
    replay();
    return;
  }
  replaying = ++batches;
  try {
    replay();
  } finally {
    replaying = 0;
  }
}

/** Which batch is being replayed, or 0: each has a number of its own. */
export function batchReplaying(): number {
  return replaying;
}
