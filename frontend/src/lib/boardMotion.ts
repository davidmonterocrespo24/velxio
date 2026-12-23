/**
 * The boards of this tree with a motion sensor of their own that an overlay
 * emulates: their control row has the tilt pad (BoardSensorControls), as a
 * board the overlay defines has it for ProBoardDef.builtInImu. The pad calls
 * setImuAcceleration on the board's bridge.
 *
 * Empty in the open-source build. Read when the row is drawn, and the canvas
 * draws it again once an overlay's boards are in.
 */
const kinds = new Set<string>();

export function registerBoardMotion(kind: string): void {
  kinds.add(kind);
}

export function boardHasMotion(kind: string): boolean {
  return kinds.has(kind);
}
