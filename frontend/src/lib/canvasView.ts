/**
 * Moves what the canvas shows, for whoever changes its size from outside: a
 * panel that takes a strip of it keeps the circuit in the middle with this.
 * The canvas registers the move while it is mounted, as it does the commands
 * of the View menu (editorCommands.ts), which take no numbers.
 */
type Pan = (dx: number, dy: number) => void;

let pan: Pan | null = null;

export function registerCanvasPan(fn: Pan): () => void {
  pan = fn;
  return () => {
    // A remount registers the new one before the old one's cleanup runs.
    if (pan === fn) pan = null;
  };
}

/** By this many pixels of the screen. Nothing happens while there is no canvas. */
export function panCanvas(dx: number, dy: number): void {
  if (dx || dy) pan?.(dx, dy);
}
