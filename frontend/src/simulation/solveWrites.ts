/**
 * Whether the level being put on a pad is a solve's.
 *
 * A solve gives every pad of a line its level, a frame or more after the
 * circuit was read. An edge that goes from one board to another lands at its
 * moment, so on a line that moves the solve is behind: written over a frame of
 * SoftwareSerial, an old level is one more start bit (one line in thirty was
 * lost to it). What takes edges between boards asks here, and passes none of
 * the solve's on.
 */
let solving = false;

/** Runs `write`, which puts the levels of a solve on a board's pads. */
export function fromSolve(write: () => void): void {
  const outer = solving;
  solving = true;
  try {
    write();
  } finally {
    solving = outer;
  }
}

export function isSolveWrite(): boolean {
  return solving;
}
