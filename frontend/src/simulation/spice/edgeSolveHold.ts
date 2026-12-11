/**
 * A board's pad edge whose solve is still under way, for the ADC hooks
 * (velxio/velxio-prod#299).
 *
 * An edge of a pad that drives a reactive circuit starts a step: the circuit
 * service runs a transient from where the circuit is, and the ADC hooks read
 * that curve at the guest time since the edge (CircuitSimulationService,
 * `step`). The solve takes the solver's time, the guest does not wait for it,
 * and until the curve is published a conversion reads the circuit as it was
 * before the edge. capacitor-charge.vlx printed 0 V for its 25 ms and 50 ms
 * lines while C1 was already at 1.1 V.
 *
 * So the service marks the board's edge here while the solve that answers it
 * runs (beginEdgeSolve), and an ADC hook that is asked for a conversion
 * meanwhile holds its guest where it is (the guest's clock does not move),
 * waits for the answer (whenEdgeSolvesSettle) and converts then, at the guest
 * time the conversion started. A sketch that reads no ADC is never held. A
 * hold is capped in wall time: a solve that never answers ends it with what
 * the circuit holds then.
 */

const inFlight = new Map<string, number>();
const waiters = new Map<string, Set<() => void>>();

/** A solve that answers an edge of `boardId` starts; call the result when it is published (or given up). */
export function beginEdgeSolve(boardId: string): () => void {
  inFlight.set(boardId, (inFlight.get(boardId) ?? 0) + 1);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const left = (inFlight.get(boardId) ?? 1) - 1;
    if (left > 0) {
      inFlight.set(boardId, left);
      return;
    }
    inFlight.delete(boardId);
    const ws = waiters.get(boardId);
    waiters.delete(boardId);
    for (const w of ws ?? []) w();
  };
}

/** True while a solve answering an edge of `boardId` has not been published. */
export function edgeSolvePending(boardId: string): boolean {
  return (inFlight.get(boardId) ?? 0) > 0;
}

/**
 * Call `fn` once no solve answering an edge of `boardId` is under way, or
 * after `maxMs` of wall time, whichever comes first; at once when none is.
 */
export function whenEdgeSolvesSettle(boardId: string, maxMs: number, fn: () => void): void {
  if (!edgeSolvePending(boardId)) {
    fn();
    return;
  }
  let fired = false;
  const once = () => {
    if (fired) return;
    fired = true;
    clearTimeout(timer);
    waiters.get(boardId)?.delete(once);
    fn();
  };
  const timer = setTimeout(once, maxMs);
  let set = waiters.get(boardId);
  if (!set) {
    set = new Set();
    waiters.set(boardId, set);
  }
  set.add(once);
}

/** How long an ADC hook holds its guest for a solve, at most (wall ms). */
export const EDGE_SOLVE_HOLD_MAX_MS = 2000;

/** For tests: forget every solve under way, releasing whoever waits on one. */
export function __resetEdgeSolves(): void {
  inFlight.clear();
  const all = Array.from(waiters.values());
  waiters.clear();
  for (const set of all) for (const w of set) w();
}
