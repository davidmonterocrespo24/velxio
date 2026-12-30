/**
 * What a user does with a part, on its way from the drawing to the part's
 * simulation: an overlay seam.
 *
 * A drawing tells of a press, a turn or a switch by an event, and the part's
 * simulation listens to it (attachEvents) and acts at once. That is right as
 * long as the board keeps up with the wall clock. An overlay whose boards may
 * run slower than that can take the way over, and hand a part what the user did
 * at the pace of its board: it attaches the part itself (`attach`), is told what
 * the user does to it elsewhere than on its drawing (`act`), says which
 * properties of a drawing are where the hand has them and not yet where the
 * circuit has them (`ahead`), and counts on the board's clock what goes on by
 * itself once the user has begun it, a remote's repeats or a dial that runs
 * back (`after`, `every`).
 *
 * With nothing installed each of these calls straight through: the part is
 * attached as it is, it is told at once, and its timers are the browser's.
 */
import type { PartSimulationLogic } from './PartSimulationRegistry';

type AttachEvents = NonNullable<PartSimulationLogic['attachEvents']>;

export interface UserActs {
  /** Attach a part to the board that its wires reach, or to none (null). The result detaches it. */
  attach(boardId: string | null, logic: PartSimulationLogic, part: Parameters<AttachEvents>): () => void;
  /** Do to an attached part what the user has asked for by a button of its panel, or by a slider that he drags: `slider` is its name. */
  act(componentId: string, run: () => void, slider?: string): void;
  /** Whether the hand has moved this property of the drawing on, and the circuit has yet to follow. */
  ahead(componentId: string, property: string): boolean;
  /** Run `cb` once, `ms` after now. The result cancels it. */
  after(cb: () => void, ms: number): () => void;
  /** Run `cb` every `ms` from now on. The result ends it. */
  every(cb: () => void, ms: number): () => void;
}

const atOnce: UserActs = {
  attach: (_boardId, logic, part) => logic.attachEvents!(...part),
  act: (_componentId, run) => run(),
  ahead: () => false,
  after: (cb, ms) => {
    const timer = setTimeout(cb, ms);
    return () => clearTimeout(timer);
  },
  every: (cb, ms) => {
    const timer = setInterval(cb, ms);
    return () => clearInterval(timer);
  },
};

/** Whoever has the way now. An overlay installs its own; null puts the default back. */
export let userActs: UserActs = atOnce;

export function installUserActs(acts: UserActs | null): void {
  userActs = acts ?? atOnce;
}
