/**
 * instantEngine — runtime seam for an in-browser engine that can replace a
 * QEMU-Linux boot for the boards that don't need a real OS.
 *
 * QEMU-Linux boards (Raspberry Pi family + overlay piFamily kinds) cost a
 * backend process and ~90 s of boot per run. Most projects are just a
 * Python script driving GPIO and a screen — those can run in the browser
 * in a couple of seconds. An overlay registers an engine here; the store
 * asks it, per board, whether it can take this run:
 *
 *     Run pressed
 *       -> engine.decide(boardId)  ->  'instant'  : engine.run(boardId)
 *                                      'linux'    : boot the QEMU guest
 *
 * The decision is data (`EngineDecision`), not a boolean, so the UI can
 * explain WHY a board needs Linux ("script.py:12 uses subprocess") instead
 * of silently taking 90 s. Nothing is registered in the OSS build, so the
 * QEMU path stays exactly as it was.
 */

export interface EngineDecision {
  /** Which engine should take this run. */
  engine: 'instant' | 'linux';
  /** Short, user-facing reason. Empty when 'instant' with nothing to say. */
  reason: string;
  /** Optional `file:line` the reason refers to, for the tooltip. */
  where?: string;
}

export interface InstantEngine {
  /** Decide which engine runs this board's current files. */
  decide(boardId: string): EngineDecision;
  /** Run the board's files in the browser. Resolves when the script ends. */
  run(boardId: string): Promise<void>;
  /** Cancel a running script (the runtime may stay warm). */
  stop(boardId: string): void;
}

let engine: InstantEngine | null = null;
const listeners = new Set<() => void>();

export function registerInstantEngine(e: InstantEngine | null): void {
  engine = e;
  for (const l of listeners) l();
}

export function getInstantEngine(): InstantEngine | null {
  return engine;
}

/** Subscribe to registration (the overlay loads asynchronously). */
export function subscribeInstantEngine(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

/*
 * An engine the overlay is still loading.
 *
 * The overlay registers its engine from an async import that can land
 * seconds after the editor has painted (behind the example chunks on a cold
 * page). A Run pressed in that window found no engine and booted the Linux
 * guest: ~90 s, and a trial session, for a script the browser would have run
 * in two. The overlay announces the load here; a start of a Pi board waits
 * for it. Nothing is announced in the OSS build, so nothing ever waits.
 */
let loading: Promise<unknown> | null = null;
/** The load announced last, kept after `loading` is cleared. */
let lastLoad: Promise<unknown> | null = null;
const announced = new Set<() => void>();
/** The start that waits for each board: one a board. */
const waiting = new Map<string, () => void>();

/** Longest a start waits for an announced engine before it goes on without. */
export const INSTANT_ENGINE_WAIT_MS = 20_000;

/**
 * An engine is being loaded; `load` settles once it has registered (or failed
 * to). main.tsx announces the overlay itself, which takes a second to come and
 * could not say it before; the overlay then announces the engine's own load,
 * and whoever was waiting waits for that one instead.
 */
export function expectInstantEngine(load: Promise<unknown>): void {
  loading = load;
  lastLoad = load;
  for (const follow of [...announced]) follow();
}

/** Settles with the load announced last, however many are announced meanwhile. */
function lastLoadSettled(): Promise<void> {
  return new Promise((resolve) => {
    const follow = () => {
      const load = lastLoad;
      const done = () => {
        if (lastLoad !== load) return;
        announced.delete(follow);
        resolve();
      };
      load?.then(done, done);
    };
    announced.add(follow);
    follow();
  });
}

/**
 * True when the start of `boardId` is put off until the announced engine has
 * loaded, failed to, or INSTANT_ENGINE_WAIT_MS has passed: `start` runs then,
 * once, however many times the board was started meanwhile, unless the start
 * was given up first (`cancelDeferredStart`). One given up and asked again
 * runs when the wait of the first ask ends. False, with nothing scheduled,
 * when an engine is registered or none is being loaded.
 */
export function deferUntilInstantEngine(boardId: string, start: () => void): boolean {
  if (engine || !loading) return false;
  if (waiting.has(boardId)) return true;
  waiting.set(boardId, start);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, INSTANT_ENGINE_WAIT_MS);
  });
  void Promise.race([lastLoadSettled(), timeout]).then(() => {
    clearTimeout(timer);
    // Loaded, failed or late: either way the next start does not wait again.
    loading = null;
    // Given up meanwhile: a board that was stopped stays stopped. Given up
    // and asked again, it is the later ask that starts it.
    const asked = waiting.get(boardId);
    if (!asked) return;
    waiting.delete(boardId);
    asked();
  });
  return true;
}

/**
 * The start of `boardId` that was put off is given up. Said when the board is
 * stopped or leaves the canvas, and by whatever stops every board (the
 * toolbar's Stop, a project file that replaces the circuit): the start waited
 * for the engine, and it used to run when the engine landed, after the stop.
 */
export function cancelDeferredStart(boardId: string): void {
  waiting.delete(boardId);
}

/**
 * Which engine should run this board, honouring a user override.
 *
 * `pinned` comes from the board instance (the user clicked the mode chip
 * or turned on the Linux terminal); when set it wins over the detector,
 * because predictability beats cleverness for a project you already know.
 */
export function decideEngine(
  boardId: string,
  pinned?: 'instant' | 'linux',
): EngineDecision {
  if (pinned === 'linux') {
    return { engine: 'linux', reason: 'Linux mode is on for this project' };
  }
  if (!engine) {
    return { engine: 'linux', reason: 'the instant engine is not available' };
  }
  if (pinned === 'instant') {
    return { engine: 'instant', reason: 'instant mode is pinned for this project' };
  }
  try {
    return engine.decide(boardId);
  } catch {
    // A detector bug must never block a run: fall back to the real machine.
    return { engine: 'linux', reason: 'could not analyse the project' };
  }
}
