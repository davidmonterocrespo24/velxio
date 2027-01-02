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
 *
 * Not every edge that asks for a solve gets one. A pad that the deck has no
 * source for asks for the deck to be built again, and a program that scans
 * has let go of it some microseconds later: the deck that is loaded is the
 * circuit again, and the conversion that follows has nothing to wait for. So
 * who starts such a solve says how to ask whether it is still to come
 * (`wanted`), and it is asked when a conversion finds it under way.
 */

interface Solve {
  /** Still to come? Absent: it is, until it is ended. */
  wanted?: () => boolean;
  end: () => void;
}

const inFlight = new Map<string, Set<Solve>>();
const waiters = new Map<string, Set<() => void>>();

/**
 * A solve that answers an edge of `boardId` starts; call the result when it
 * is published (or given up). `wanted` is asked by a conversion that finds
 * the solve under way: false ends it there.
 */
export function beginEdgeSolve(boardId: string, wanted?: () => boolean): () => void {
  let solves = inFlight.get(boardId);
  if (!solves) inFlight.set(boardId, (solves = new Set()));
  const mine = solves;
  let ended = false;
  const solve: Solve = {
    wanted,
    end: () => {
      if (ended) return;
      ended = true;
      mine.delete(solve);
      // Gone already (__resetEdgeSolves), or another one is under way.
      if (mine.size > 0 || inFlight.get(boardId) !== mine) return;
      inFlight.delete(boardId);
      const ws = waiters.get(boardId);
      waiters.delete(boardId);
      for (const w of ws ?? []) w();
    },
  };
  mine.add(solve);
  return solve.end;
}

/**
 * True while a solve answering an edge of `boardId` has not been published.
 * One that is no longer to come (`wanted`) ends here, for who waits too.
 */
export function edgeSolvePending(boardId: string): boolean {
  const solves = inFlight.get(boardId);
  if (!solves) return false;
  // One question for the solves that ask the same thing: every pad that asked
  // its service for a rebuild asks whether the deck is still not the pads'.
  const answers = new Map<() => boolean, boolean>();
  for (const solve of [...solves]) {
    const { wanted } = solve;
    if (!wanted) continue;
    let answer = answers.get(wanted);
    if (answer === undefined) answers.set(wanted, (answer = wanted()));
    if (!answer) solve.end();
  }
  return inFlight.get(boardId) === solves;
}

/**
 * Call `fn` once no solve answering an edge of `boardId` is under way, or
 * after `maxMs` of wall time, whichever comes first; at once when none is.
 */
export function whenEdgeSolvesSettle(boardId: string, maxMs: number, fn: () => void): void {
  if (!inFlight.has(boardId)) {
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
