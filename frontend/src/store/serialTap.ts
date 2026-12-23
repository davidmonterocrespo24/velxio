/**
 * serialTap — a seam for consumers that need every board's RAW serial
 * bytes as they arrive, not the annotated text the store keeps.
 *
 * The serial batcher calls emitSerialTap once per board per flush, BEFORE
 * annotateSerialChunk adds its one-line explanations (issue #270), so a
 * consumer matching on what the firmware actually printed can never be
 * satisfied by our own commentary. For the same reason the lines the
 * simulator writes into a monitor itself (the store's appendSimulatorNote)
 * never come this way: they have a tap of their own, installSimulatorNoteTap.
 * Nothing in OSS installs either; the pro overlay's CI runner does. A null
 * tap is a no-op.
 */

export type SerialTap = (boardId: string, chunk: string) => void;

let tap: SerialTap | null = null;
let warned = false;

/** Install (or clear with null) the single raw-serial consumer. */
export function installSerialTap(fn: SerialTap | null): void {
  tap = fn;
}

/**
 * Called by the store's serial batcher; a no-op until a tap is installed.
 * A tap that throws must never cost the serial monitor its frame of output,
 * so the error stops here.
 */
export function emitSerialTap(boardId: string, chunk: string): void {
  if (!tap) return;
  try {
    tap(boardId, chunk);
  } catch (err) {
    if (!warned) {
      warned = true;
      console.warn('[serialTap] tap threw; further errors are silent:', err);
    }
  }
}

/**
 * What the simulator itself says about a board's run:
 *  - 'note': a line in the board's monitor; the run goes on;
 *  - 'error': the same, of a run that ends there (a start that was refused, an
 *    engine that failed);
 *  - 'crash': the firmware is dead. It faulted, and only a reset takes it out
 *    of there. No line in the monitor: the fault had its own when it happened.
 */
export interface SimulatorNote {
  kind: 'note' | 'error' | 'crash';
  text: string;
}

export type SimulatorNoteTap = (boardId: string, note: SimulatorNote) => void;

let noteTap: SimulatorNoteTap | null = null;

/** Install (or clear with null) the single consumer of the simulator's notes. */
export function installSimulatorNoteTap(fn: SimulatorNoteTap | null): void {
  noteTap = fn;
}

/** Called by the store; like the serial tap, one that throws costs nobody else their note. */
export function emitSimulatorNote(boardId: string, note: SimulatorNote): void {
  if (!noteTap) return;
  try {
    noteTap(boardId, note);
  } catch (err) {
    console.warn('[serialTap] the note tap threw:', err);
  }
}
