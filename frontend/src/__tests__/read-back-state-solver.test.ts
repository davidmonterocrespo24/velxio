/**
 * readBack/StateSolver: in which order the questions of the programs reach the
 * solver, and what becomes of them when it cannot answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PadLevels } from '../simulation/readBack/PadReadBack';
import { planGroups, type ReadableGroup } from '../simulation/readBack/planGroups';
import {
  __setStateEngineForTests,
  StateSolver,
  type ReadableCircuit,
  type StateEngine,
} from '../simulation/readBack/stateSolver';
import type { Alteration } from '../simulation/spice/ports/SolverPort';

/** Two pins of an Uno with a resistor between them. */
function twoPins(ohms: string): ReadableGroup {
  const end = (componentId: string, pinName: string) => ({ componentId, pinName });
  const { groups } = planGroups({
    components: [{ id: 'r', metadataId: 'resistor', properties: { value: ohms } }],
    wires: [
      { id: 'a', start: end('uno', '4'), end: end('r', '1') },
      { id: 'b', start: end('r', '2'), end: end('uno', '8') },
    ],
    boards: [{ id: 'uno', boardKind: 'arduino-uno' }],
  } as unknown as Parameters<typeof planGroups>[0]);
  return groups[0]!;
}

/** An engine whose solves end when the test says so. */
class SlowEngine implements StateEngine {
  readonly decks: string[] = [];
  readonly solves: Array<{ deck: string; end(volts: number | Error): void }> = [];
  disposed = false;
  init = vi.fn(async () => {});
  async loadCircuit(deck: string) {
    this.decks.push(deck);
  }
  solveAltered(
    _changes: readonly Alteration[],
    _analysis: unknown,
    options: { vectorsOfInterest: readonly string[] },
  ) {
    return new Promise<never>((resolve, reject) => {
      const deck = this.decks.at(-1)!;
      const end = (volts: number | Error) => {
        if (volts instanceof Error) return reject(volts);
        const vectors = new Map(
          options.vectorsOfInterest.map((v) => [v.toLowerCase(), { real: [volts] }]),
        );
        resolve({ vectors } as never);
      };
      this.solves.push({ deck, end });
    });
  }
  solve = () => Promise.reject(new Error('not asked for'));
  alterSource = () => Promise.reject(new Error('not asked for'));
  dispose() {
    this.disposed = true;
  }
}

const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('StateSolver', () => {
  let engine: SlowEngine;
  let restore: () => void;
  let warned: ReturnType<typeof vi.spyOn>;
  let answers: Array<[circuit: number, state: string, answer: PadLevels | null]>;
  let solver: StateSolver;
  const boot = (factory: () => StateEngine | null) => {
    restore = __setStateEngineForTests(factory);
    solver = new StateSolver((circuit, state, answer) =>
      answers.push([circuit.number, state, answer]),
    );
  };
  beforeEach(() => {
    answers = [];
    engine = new SlowEngine();
    warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    boot(() => engine);
  });
  afterEach(() => {
    solver.dispose();
    restore();
    warned.mockRestore();
  });
  const states = () => answers.map(([, state]) => state);
  const ask = (circuit: ReadableCircuit, ...asked: string[]) =>
    asked.forEach((state) => solver.ask(circuit, state, false));

  it('reads a deck in once and asks about it several states at a time', async () => {
    const circuit = solver.circuitOf(twoPins('1000'));
    ask(circuit, 'lz', 'hz', 'zl', 'zh');
    expect(engine.decks).toEqual([]);
    await settled();
    expect(engine.solves).toHaveLength(4);
    expect(engine.decks).toEqual([circuit.group.deck]);
    engine.solves[2]!.end(0);
    for (const i of [1, 0, 3]) engine.solves[i]!.end(5);
    await settled();
    expect(states().sort()).toEqual(['hz', 'lz', 'zh', 'zl']);
    expect(answers.find(([, state]) => state === 'zl')![2]).toEqual({
      levels: [false, false],
      volts: [0, 0],
    });
  });

  it('asks right behind the deck, and has no answer when it cannot be read in', async () => {
    const circuit = solver.circuitOf(twoPins('1000'));
    let end!: (err?: Error) => void;
    engine.loadCircuit = (deck) => {
      engine.decks.push(deck);
      return new Promise<void>((resolve, reject) => {
        end = (err) => (err ? reject(err) : resolve());
      });
    };
    ask(circuit, 'lz', 'hz');
    await settled();
    expect(engine.solves).toHaveLength(2);
    end(new Error('no memory'));
    engine.solves.forEach((s) => s.end(5));
    await settled();
    expect(answers).toEqual([
      [circuit.number, 'lz', null],
      [circuit.number, 'hz', { levels: [true, true], volts: [5, 5] }],
    ]);
    // What comes next has the deck in again.
    ask(circuit, 'zl');
    await settled();
    expect(engine.decks).toHaveLength(2);
  });

  it('puts the question of a guest that stands still before the others', async () => {
    const circuit = solver.circuitOf(twoPins('1000'));
    const uses = ['l', 'h', 'z', 'u', 'd'];
    ask(circuit, ...uses.flatMap((a) => uses.map((b) => a + b)).slice(0, 18));
    await settled();
    // Sixteen of them are under way, and two wait.
    expect(engine.solves).toHaveLength(16);
    solver.ask(circuit, 'dd', true);
    engine.solves[0]!.end(0);
    await settled();
    engine.solves[16]!.end(3);
    await settled();
    expect(states()).toEqual(['ll', 'dd']);
  });

  it('is done with one deck before it reads in another', async () => {
    const one = solver.circuitOf(twoPins('1000'));
    const two = solver.circuitOf(twoPins('2000'));
    ask(one, 'lz', 'hz');
    ask(two, 'lz');
    solver.ask(two, 'hz', true);
    await settled();
    // The guest that stands still has its deck first.
    expect(engine.decks).toEqual([two.group.deck]);
    for (let i = 0; i < 4; i++) {
      engine.solves[i]!.end(5);
      await settled();
    }
    expect(engine.solves.map((s) => s.deck === two.group.deck)).toEqual([true, true, false, false]);
    expect(answers.map(([number]) => number)).toEqual([
      two.number,
      two.number,
      one.number,
      one.number,
    ]);
  });

  it('keeps the answers of a circuit that comes back, and never answers inside the question', async () => {
    const circuit = solver.circuitOf(twoPins('1000'));
    ask(circuit, 'hz');
    await settled();
    engine.solves[0]!.end(5);
    await settled();
    solver.circuitOf(twoPins('2000'));
    const again = solver.circuitOf(twoPins('1000'));
    expect(again).toBe(circuit);
    answers = [];
    ask(again, 'hz');
    expect(answers).toEqual([]);
    await settled();
    expect(answers).toEqual([[circuit.number, 'hz', { levels: [true, true], volts: [5, 5] }]]);
    expect(engine.solves).toHaveLength(1);
  });

  it('knows whether a program still waits to hear what a circuit reads', async () => {
    const [one, other] = [solver.circuitOf(twoPins('1000')), solver.circuitOf(twoPins('2000'))];
    expect(solver.asking(one)).toBe(false);
    ask(one, 'lz');
    expect([solver.asking(one), solver.asking(other)]).toEqual([true, false]);
    await settled();
    expect(solver.asking(one)).toBe(true);
    engine.solves[0]!.end(0);
    await settled();
    expect(solver.asking(one)).toBe(false);
  });

  it('keeps no more than 512 answers of a circuit, the last ones', async () => {
    // The output of a chip that wanders: each voltage is a state of its own.
    const circuit = solver.circuitOf(twoPins('1000'));
    engine.solveAltered = (async (_changes: unknown, _analysis: unknown, options: any) => ({
      vectors: new Map(options.vectorsOfInterest.map((v: string) => [v, { real: [0] }])),
    })) as never;
    const states = Array.from({ length: 600 }, (_, i) => `lz|${i}/1`);
    ask(circuit, ...states);
    while (solver.asking(circuit)) await settled();
    expect([...circuit.answers.keys()]).toEqual(states.slice(-512));
    expect(answers).toHaveLength(600);
  });

  it('drops what is still to be asked about circuits that are gone', async () => {
    const one = solver.circuitOf(twoPins('1000'));
    const two = solver.circuitOf(twoPins('2000'));
    ask(one, 'lz', 'hz');
    ask(two, 'lz');
    solver.only(new Set([two]));
    await settled();
    engine.solves[0]!.end(0);
    await settled();
    expect(answers.map(([number]) => number)).toEqual([two.number]);
    expect(engine.solves).toHaveLength(1);
  });

  it('has no answer for a state that fails, and reads the deck in again for the next', async () => {
    const circuit = solver.circuitOf(twoPins('1000'));
    ask(circuit, 'lz');
    await settled();
    engine.solves[0]!.end(new Error('singular matrix'));
    await settled();
    expect(answers).toEqual([[circuit.number, 'lz', null]]);
    expect(warned).toHaveBeenCalledTimes(1);
    ask(circuit, 'hz');
    await settled();
    engine.solves[1]!.end(5);
    await settled();
    expect(answers.at(-1)).toEqual([circuit.number, 'hz', { levels: [true, true], volts: [5, 5] }]);
    expect(engine.decks).toHaveLength(2);
  });

  it('goes on when whoever was to use an answer fails over it', async () => {
    const failed = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(answers, 'push').mockImplementationOnce(() => {
      throw new Error('a part');
    });
    ask(solver.circuitOf(twoPins('1000')), 'lz');
    await settled();
    engine.solves[0]!.end(5);
    await settled();
    expect(failed).toHaveBeenCalledTimes(1);
    failed.mockRestore();
    // Another deck is read in only when nothing is under way.
    ask(solver.circuitOf(twoPins('2000')), 'lz');
    await settled();
    expect(engine.decks).toHaveLength(2);
  });

  it.each([
    ['there is no engine', () => null, 0],
    [
      'the engine does not boot',
      () => Object.assign(new SlowEngine(), { init: () => Promise.reject(new Error('no memory')) }),
      1,
    ],
  ])('answers all the same when %s', async (_, factory, warnings) => {
    solver.dispose();
    restore();
    boot(factory);
    const circuit = solver.circuitOf(twoPins('1000'));
    solver.ask(circuit, 'lz', true);
    ask(circuit, 'hz');
    await settled();
    expect(await solver.boot()).toBe(false);
    expect(answers).toEqual([
      [circuit.number, 'lz', null],
      [circuit.number, 'hz', null],
    ]);
    expect(warned).toHaveBeenCalledTimes(warnings);
  });

  it('says nothing after its end, and takes the engine with it, also one that was still to boot', async () => {
    const circuit = solver.circuitOf(twoPins('1000'));
    ask(circuit, 'lz');
    solver.dispose();
    await settled();
    expect(engine.disposed).toBe(true);
    expect(answers).toEqual([]);
    expect(warned).not.toHaveBeenCalled();
  });
});
