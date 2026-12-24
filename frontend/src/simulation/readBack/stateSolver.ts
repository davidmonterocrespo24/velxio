/**
 * The solver of a program's questions: what the pins of a group are at in a
 * state (planGroups).
 *
 * It is not the one that makes the picture. A question would wait there behind
 * a transient of the whole canvas, and a deck that ngspice refuses would take
 * the place of the canvas's.
 *
 * A question is a few alterations of the group's deck, an operating point and
 * a read, in one message. That of a guest that stands still goes first, then
 * those about the deck that is loaded, some of them at a time: an answer waits
 * for the page to be done with its frame, and a scan that goes on while a knob
 * turns has a dozen of them to renew. The answers stay with their circuit, so
 * going back to a circuit finds them again.
 */
import { NgSpiceWorkerAdapter } from '../spice/adapters/NgSpiceWorkerAdapter';
import type { SolverPort } from '../spice/ports/SolverPort';
import { MAX_STATES, type PadLevels } from './PadReadBack';
import { alterationsFor, levelsOf, type ReadableGroup } from './planGroups';

/** What lies between the pins of a group: the same object whenever it is the same circuit. */
export interface ReadableCircuit {
  readonly number: number;
  readonly group: ReadableGroup;
  /** By state; null where the circuit has no operating point. */
  readonly answers: ReadonlyMap<string, PadLevels | null>;
}

interface Kept extends ReadableCircuit {
  readonly answers: Map<string, PadLevels | null>;
}

interface Question {
  circuit: Kept;
  state: string;
  held: boolean;
}

/** An engine that can answer: SolverPort with its one-message solve. */
export type StateEngine = SolverPort & Required<Pick<SolverPort, 'solveAltered'>>;

/** Circuits kept with their answers: the positions of a knob, the keys of a pad. */
const MAX_CIRCUITS = 64;
/** Questions sent before the first of them is answered: a whole scan, and what a guest that stands still may have before it. */
const AT_ONCE = 16;

/** Null where there is no engine to be had: outside a browser. */
let newEngine: () => StateEngine | null = () =>
  typeof Worker === 'undefined' ? null : new NgSpiceWorkerAdapter();

/** Tests: an engine of their own. Returns what puts the app's back. */
export function __setStateEngineForTests(factory: () => StateEngine | null): () => void {
  const before = newEngine;
  newEngine = factory;
  return () => {
    newEngine = before;
  };
}

export class StateSolver {
  private engine: StateEngine | null = null;
  private booting: Promise<boolean> | null = null;
  private readonly circuits = new Map<string, Kept>();
  private count = 0;
  private loaded: Kept | null = null;
  private questions: Question[] = [];
  /** Those of them that are with the engine. */
  private readonly underWay = new Set<Question>();
  private gone = false;
  private readonly answered: (
    circuit: ReadableCircuit,
    state: string,
    answer: PadLevels | null,
  ) => void;

  /** `answered` is never called from inside `ask`. */
  constructor(
    answered: (circuit: ReadableCircuit, state: string, answer: PadLevels | null) => void,
  ) {
    this.answered = answered;
  }

  /** Start the engine. False: there is none, and every answer is null. */
  boot(): Promise<boolean> {
    this.booting ??= (async () => {
      const engine = newEngine();
      if (!engine) return false;
      await engine.init();
      if (this.gone) engine.dispose();
      else this.engine = engine;
      return true;
    })().catch((err) => {
      console.warn('[readBack] no solver for what the pins read:', err);
      return false;
    });
    return this.booting;
  }

  circuitOf(group: ReadableGroup): ReadableCircuit {
    const key = JSON.stringify(group);
    const circuit = this.circuits.get(key) ?? { number: ++this.count, group, answers: new Map() };
    this.circuits.delete(key);
    this.circuits.set(key, circuit);
    if (this.circuits.size > MAX_CIRCUITS) this.circuits.delete(this.circuits.keys().next().value!);
    return circuit;
  }

  /** `held`: a guest stands still for it. */
  ask(circuit: ReadableCircuit, state: string, held: boolean): void {
    const waiting = this.questions.find((q) => q.circuit === circuit && q.state === state);
    if (waiting) waiting.held ||= held;
    else this.questions.push({ circuit: circuit as Kept, state, held });
    // Not inside the call that asked, for an answer at hand either.
    void this.boot().then(() => this.sendNext());
  }

  /** Has a question about a circuit been asked that is still to be answered? */
  asking(circuit: ReadableCircuit): boolean {
    return [...this.questions, ...this.underWay].some((q) => q.circuit === circuit);
  }

  /** The circuits of the canvas are these now: what is still to be answered about others is not wanted. */
  only(circuits: ReadonlySet<ReadableCircuit>): void {
    this.questions = this.questions.filter((q) => circuits.has(q.circuit));
  }

  dispose(): void {
    this.gone = true;
    this.questions = [];
    this.engine?.dispose();
    this.engine = null;
  }

  private sendNext(): void {
    while (this.underWay.size < AT_ONCE) {
      const next =
        this.questions.find((q) => q.held) ??
        this.questions.find((q) => q.circuit === this.loaded) ??
        this.questions[0];
      // Another deck is read in when all is said about this one.
      if (!next || (next.circuit !== this.loaded && this.underWay.size > 0)) return;
      this.questions.splice(this.questions.indexOf(next), 1);
      this.underWay.add(next);
      void this.answer(next)
        // A part that fails over a level it was given does not end it for the others.
        .catch((err) => console.error('[readBack] an answer was of no use:', err))
        .then(() => {
          this.underWay.delete(next);
          this.sendNext();
        });
    }
  }

  private async answer(question: Question): Promise<void> {
    const { circuit, state } = question;
    const { answers } = circuit;
    if (this.engine && !answers.has(state)) {
      try {
        answers.set(state, await this.solve(circuit, state));
        // The output of a chip that wanders makes a new state each time.
        if (answers.size > MAX_STATES) answers.delete(answers.keys().next().value!);
      } catch (err) {
        this.loaded = null;
        if (!this.gone)
          console.warn('[readBack] the solver has no answer for a state of the pins:', err);
      }
    }
    this.underWay.delete(question);
    if (!this.gone) this.answered(circuit, state, answers.get(state) ?? null);
  }

  private async solve(circuit: Kept, state: string): Promise<PadLevels | null> {
    const engine = this.engine!;
    const { group } = circuit;
    // The questions go right behind their deck: a reply that the page has to
    // see first waits for the page to be done with its frame.
    const loading = this.loaded === circuit ? undefined : engine.loadCircuit(group.deck);
    this.loaded = circuit;
    const [{ vectors }] = await Promise.all([
      engine.solveAltered(
        alterationsFor(group, state),
        { kind: 'op' },
        { vectorsOfInterest: group.vectors },
      ),
      loading,
    ]);
    return levelsOf(
      group,
      group.vectors.map((name) => vectors.get(name.toLowerCase())?.real[0]),
    );
  }
}
