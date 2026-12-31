/**
 * Which remote boards (the Pi family and the QEMU ESP32s) the canvas should
 * start or stop when the simulation state changes.
 *
 * Each board is started AT MOST ONCE per simulation session. The rule used
 * to be "the simulation is running and this board is not, so start it",
 * which re-ran a Raspberry Pi whose script had simply finished: in a project
 * with a second board keeping the simulation running, a short script was
 * restarted about five times a second until Stop (production, 2026-09:
 * sessions of 5,964 and 8,664 runs, each spending the free trial and, on the
 * Linux engine, a guest). A script that ends on a real Pi stays ended.
 *
 * `started` is the caller's memory of the boards already started in this
 * session; it is updated in place and cleared when the simulation stops. A
 * board that is running is recorded too, so one the toolbar started is not
 * restarted when its own run ends. A board added while the simulation runs
 * still starts, once.
 */
export interface RemoteBoardState {
  id: string;
  running?: boolean;
}

export function remoteBoardActions(
  running: boolean,
  boards: readonly RemoteBoardState[],
  started: Set<string>,
): { start: string[]; stop: string[] } {
  const start: string[] = [];
  const stop: string[] = [];
  if (!running) {
    started.clear();
    for (const b of boards) if (b.running) stop.push(b.id);
    return { start, stop };
  }
  for (const b of boards) {
    if (b.running) {
      started.add(b.id);
    } else if (!started.has(b.id)) {
      started.add(b.id);
      start.push(b.id);
    }
  }
  return { start, stop };
}

/** The kinds that come along with the simulation. */
const REMOTE_KINDS: ReadonlySet<string> = new Set([
  'raspberry-pi-3',
  'raspberry-pi-4',
  'raspberry-pi-5',
  'esp32',
  'esp32-s3',
  'esp32-c3',
]);

export interface CanvasBoardState extends RemoteBoardState {
  boardKind: string;
}

/**
 * What the canvas remembers between two looks at its boards: the remote boards
 * started in this session (`started`, as above), and those among them whose
 * run the canvas started itself and that have run ever since (`own`).
 */
export interface RemoteBoardMemory {
  started: Set<string>;
  own: Set<string>;
}

export const newRemoteBoardMemory = (): RemoteBoardMemory => ({
  started: new Set(),
  own: new Set(),
});

/**
 * The memory of the page's canvas. It belongs to the page and not to a canvas:
 * the boards run on while the editor is left for another page, and the canvas
 * that mounts on the way back has to know which of them came along, or they
 * would not leave with the session any more. It also keeps a Raspberry Pi
 * whose script had ended from being run again by that canvas.
 */
export const canvasRemoteBoards: RemoteBoardMemory = newRemoteBoardMemory();

/**
 * The remote boards to start and to stop, from all the boards of the canvas.
 *
 * A session is on while a board runs that the canvas did not start: somebody
 * did, the toolbar, the assistant, a board's own Run. While it is on, the
 * remote boards that do not run come along when the selected board runs
 * (`selectedRuns`, the store's `running`), each once a session. The caller
 * starts them and says of each whether it runs (`cameAlong`). Those are the
 * canvas's own, and they leave with the session: when no other board runs any
 * more, they are stopped and the session is forgotten.
 *
 * A board is the canvas's own for one run. Once somebody asks it to start
 * again, after that run has ended or while it goes on, it is theirs
 * (`boardStartAsked`, said by the store), and the canvas does not stop it.
 *
 * The end of a session used to be asked of `selectedRuns` alone, so a click
 * on a board that does not run read as the end of the simulation: every ESP32
 * and Raspberry Pi that ran was stopped, one that was not the selected board
 * could not run at all, and a click back started a Pi whose script had
 * finished once more (velxio/velxio-prod#735).
 */
export function remoteBoardsFollow(
  selectedRuns: boolean,
  boards: readonly CanvasBoardState[],
  memory: RemoteBoardMemory,
): { start: string[]; stop: string[] } {
  const remote = boards.filter((b) => REMOTE_KINDS.has(b.boardKind));
  // A board that left the canvas is forgotten, and so is one that is no longer
  // of these kinds (a project file can change the kind of the selected board):
  // what comes under its id is another board.
  for (const ids of [memory.started, memory.own]) {
    for (const id of ids) if (!remote.some((b) => b.id === id)) ids.delete(id);
  }
  // A run that ended is nobody's any more.
  for (const b of remote) if (!b.running) memory.own.delete(b.id);

  const sessionOn = boards.some((b) => b.running && !memory.own.has(b.id));
  // Only boards that came along run, or none: they leave.
  if (!sessionOn) return remoteBoardActions(false, remote, memory.started);
  if (!selectedRuns) {
    // The selected board is one that does not run: that ends nothing and
    // brings nothing along. What runs is remembered as started all the same.
    for (const b of remote) if (b.running) memory.started.add(b.id);
    return { start: [], stop: [] };
  }
  return remoteBoardActions(true, remote, memory.started);
}

/**
 * Said of each board `remoteBoardsFollow` asked to start, once the start was
 * asked: one that runs now came along, and is the canvas's own. One that does
 * not (its start was refused, or a Raspberry Pi's waits for the engine that is
 * still loading, which somebody else may have asked for first) is not: if it
 * runs later, it is taken for a board that somebody started.
 */
export function cameAlong(memory: RemoteBoardMemory, id: string, runs: boolean): void {
  if (runs) memory.own.add(id);
}

/**
 * Said by the store whenever a board is asked to start, whoever asks and
 * whether or not the start goes through. A run the canvas had started is not
 * its own from then on: somebody has asked for the board. The canvas says
 * `cameAlong` after the starts it asks for itself.
 */
export function boardStartAsked(id: string, memory: RemoteBoardMemory = canvasRemoteBoards): void {
  memory.own.delete(id);
}
