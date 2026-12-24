// @vitest-environment node
/**
 * What the browser's solver keeps and what it says between two solves
 * (helpers/solverWorker.ts runs the worker the app runs).
 *
 * A deck stays loaded for as long as nobody changes the canvas, and every pad
 * edge of a circuit with a capacitor solves a transient on it. The library
 * keeps each result and each command until it is told not to.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { NgSpiceWorkerAdapter } from '../simulation/spice/adapters/NgSpiceWorkerAdapter';
import { EngineDeadError, NgSpiceInteractive } from '../simulation/spice/wasm/NgSpiceInteractive';
import { installSolverWorker } from './helpers/solverWorker';

/** A pin that charges a capacitor through a resistor. */
const RC = [
  '* rc',
  'V_uno_8 pad 0 DC 0',
  'R_uno_8_out pad n0 25',
  'R_r1 n0 n1 10000',
  'C_c1 n1 0 100u IC=0',
  '.end',
].join('\n');

const STEP = {
  kind: 'tran',
  step: '1e-3',
  stop: '1',
  uic: true,
  ic: [{ device: 'C_c1', value: 0 }],
} as const;

/** An expression nested too deep for the engine's stack, which dies of it. */
const DEADLY = [
  '* deep',
  `B1 a 0 V=${'-('.repeat(2000)}1${')'.repeat(2000)}`,
  'R1 a 0 1000',
  '.end',
].join('\n');

const worker = installSolverWorker();
const client = new NgSpiceInteractive();
const solver = new NgSpiceWorkerAdapter(client);

/** The capacitor a second after its pin went to `volts`. */
async function charge(volts: number): Promise<number> {
  const result = await solver.solveAltered([{ source: 'V_uno_8', volts }], STEP, {
    vectorsOfInterest: ['v(n1)', 'time'],
  });
  return result.vectors.get('v(n1)')!.real.at(-1)!;
}

/** The results the engine still holds, but for its table of constants. */
async function resultsHeld(): Promise<number> {
  const { stdout } = await client.command('setplot');
  return stdout.filter((line) => /^\s*(Current\s+)?(op|tran|ac)\d+\s/.test(line)).length;
}

describe("the browser's solver", () => {
  beforeAll(async () => {
    await solver.init();
  }, 60_000);
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(() => {
    solver.dispose();
    worker.restore();
  });

  it('solves what a pin charges through a resistor', async () => {
    await solver.loadCircuit(RC);
    expect(await charge(5)).toBeCloseTo(5 * (1 - Math.exp(-1 / 1.0025)), 2);
  });

  it('answers a transient once, and says nothing while it runs', async () => {
    await solver.loadCircuit(RC);
    await charge(5);
    const before = new Map(worker.posted);
    await charge(0);
    const said = [...worker.posted]
      .map(([type, n]) => [type, n - (before.get(type) ?? 0)] as const)
      .filter(([, n]) => n > 0);
    expect(said.reduce((sum, [, n]) => sum + n, 0)).toBeLessThan(20);
    expect(said).toContainEqual(['state-result', 1]);
  });

  it('holds the newest result and none of those before it', async () => {
    await solver.loadCircuit(RC);
    for (let i = 0; i < 10; i++) await charge(i % 2 ? 0 : 5);
    expect(await resultsHeld()).toBe(1);
    // The three-message path as well: the analysis, then the reads.
    for (let i = 0; i < 5; i++) {
      const op = await solver.solve({ kind: 'op' }, { vectorsOfInterest: ['v(n1)'] });
      expect(op.vectors.get('v(n1)')!.real).toHaveLength(1);
    }
    expect(await resultsHeld()).toBe(1);
  });

  it('has another engine take over from one that died, at the levels the pins had', async () => {
    await solver.loadCircuit(RC);
    await solver.alterSources([{ source: 'V_uno_8', volts: 5 }]);
    const { workers } = worker;
    vi.spyOn(NgSpiceInteractive.prototype, 'command').mockRejectedValueOnce(
      new EngineDeadError('trap'),
    );
    // Two questions at once: both are the new engine's to answer, and it is one.
    const ask = () => solver.solve({ kind: 'op' }, { vectorsOfInterest: ['v(n1)'] });
    for (const op of await Promise.all([ask(), ask()])) {
      expect(op.vectors.get('v(n1)')!.real[0]).toBeCloseTo(5, 3);
    }
    expect(worker.workers).toBe(workers + 1);
  });

  it('hands the one that takes over the resistances it had, too', async () => {
    await solver.loadCircuit('* divider\nV1 top 0 DC 5\nR1 top mid 1000\nR2 mid 0 1000\n.end');
    const middle = async (ohms?: number) => {
      const op = await solver.solveAltered(
        ohms === undefined ? [] : [{ resistor: 'R2', ohms }],
        { kind: 'op' },
        { vectorsOfInterest: ['v(mid)'] },
      );
      return op.vectors.get('v(mid)')!.real[0];
    };
    expect(await middle()).toBeCloseTo(2.5, 6);
    expect(await middle(3000)).toBeCloseTo(3.75, 6);
    vi.spyOn(NgSpiceInteractive.prototype, 'solveState').mockRejectedValueOnce(
      new EngineDeadError('trap'),
    );
    const { workers } = worker;
    expect(await middle()).toBeCloseTo(3.75, 6);
    expect(worker.workers).toBe(workers + 1);
  });

  it('answers what is asked right behind a circuit about that one, on another engine too', async () => {
    const halves = (volts: number) =>
      `* halves\nV1 top 0 DC ${volts}\nR1 top mid 1000\nR2 mid 0 1000\n.end`;
    /** Reads a circuit in and asks about it, in one go. */
    const ask = async (volts: number) => {
      const loading = solver.loadCircuit(halves(volts));
      const [op] = await Promise.all([
        solver.solveAltered([], { kind: 'op' }, { vectorsOfInterest: ['v(mid)'] }),
        loading,
      ]);
      return op.vectors.get('v(mid)')!.real[0];
    };
    expect(await Promise.all([ask(2), ask(4), ask(6)])).toEqual([1, 2, 3]);
    vi.spyOn(NgSpiceInteractive.prototype, 'loadNetlist').mockRejectedValueOnce(
      new EngineDeadError('trap'),
    );
    const { workers } = worker;
    expect(await ask(8)).toBeCloseTo(4, 6);
    expect(worker.workers).toBe(workers + 1);
  });

  it('gives up on a circuit that kills two engines, and solves the next one', async () => {
    await solver.loadCircuit(RC);
    const { workers } = worker;
    await expect(solver.loadCircuit(DEADLY)).rejects.toBeInstanceOf(EngineDeadError);
    await expect(charge(5)).rejects.toBeInstanceOf(EngineDeadError);
    expect(worker.workers).toBe(workers + 1);
    await solver.loadCircuit(RC);
    expect(await charge(5)).toBeCloseTo(5 * (1 - Math.exp(-1 / 1.0025)), 2);
  });

  it('comes up at the next question when it could not be fetched', async () => {
    vi.spyOn(NgSpiceInteractive.prototype, 'init').mockRejectedValueOnce(
      new Error('Failed to fetch'),
    );
    const late = new NgSpiceWorkerAdapter();
    await expect(late.loadCircuit(RC)).rejects.toThrow('Failed to fetch');
    await late.loadCircuit(RC);
    const op = await late.solve({ kind: 'op' }, { vectorsOfInterest: ['v(n0)'] });
    expect(op.vectors.get('v(n0)')!.real[0]).toBeCloseTo(0, 6);
    late.dispose();
  });

  it('loads a circuit after thousands of commands to the one before', async () => {
    await solver.loadCircuit(RC);
    const edges = Array.from({ length: 1000 }, (_, i) => ({
      source: 'V_uno_8',
      volts: i % 2 ? 0 : 5,
    }));
    for (let i = 0; i < 10; i++) await solver.alterSources(edges);
    await solver.loadCircuit(RC);
    expect(await charge(5)).toBeCloseTo(5 * (1 - Math.exp(-1 / 1.0025)), 2);
  });
});
