/**
 * The levels that the circuit's solves put on the pads of the boards.
 *
 * They look like any other change of a pad to whoever listens to it, and two
 * listeners have to know better: a link between two boards does not pass them
 * on, since a solve gives every pad of a line its own level (Interconnect),
 * and the circuit does not take them for something the program did
 * (connectMcuEdgesToService).
 */
let solving = false;

/** Runs `write`, which puts levels of a solve on a board's pads. */
export function fromSolve(write: () => void): void {
  const before = solving;
  solving = true;
  try {
    write();
  } finally {
    solving = before;
  }
}

/** Whether the change of a pad that is being told comes from a solve. */
export function isFromSolve(): boolean {
  return solving;
}
