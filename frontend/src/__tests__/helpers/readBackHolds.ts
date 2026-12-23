/**
 * A program that stands still at a pin it wants to read (simulation/readBack),
 * and what else may happen to its board meanwhile. The same for every board
 * whose engine runs on the page.
 */
import { expect, it } from 'vitest';
import { __setStateEngineForTests, type StateEngine } from '../../simulation/readBack/stateSolver';
import { NgSpiceWorkerAdapter } from '../../simulation/spice/adapters/NgSpiceWorkerAdapter';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import type { BoardKind } from '../../types/board';
import { boardBench, type BoardBench } from './boardBench';

/** The app's solver of the pins' states, whose answers wait while `shut` is on. */
class GatedEngine extends NgSpiceWorkerAdapter implements StateEngine {
  shut = false;
  asked = 0;
  private go: Array<() => void> = [];
  override async solveAltered(...question: Parameters<NgSpiceWorkerAdapter['solveAltered']>) {
    this.asked++;
    if (this.shut) await new Promise<void>((resolve) => this.go.push(resolve));
    return super.solveAltered(...question);
  }
  open(): void {
    this.shut = false;
    for (const go of this.go.splice(0)) go();
  }
}

/** A program that drives one pin and reads another one through a resistor, over and over. */
export interface Follower {
  kind: BoardKind;
  program: string | Uint8Array;
  drives: string;
  reads: string;
  ground: string;
  /** The reads that were wrong, by each report that the program has sent. */
  wrong(text: string): number[];
}

const turns = async (n: number) => {
  for (let i = 0; i < n; i++) await new Promise<void>((resolve) => setImmediate(resolve));
};
const store = () => useSimulatorStore.getState();

export function readBackHolds({ kind, program, drives, reads, ground, wrong }: Follower): void {
  let engine: GatedEngine;
  const press = async (shut: boolean): Promise<BoardBench> => {
    engine = new GatedEngine();
    engine.shut = shut;
    const restore = __setStateEngineForTests(() => engine);
    const bench = await boardBench(
      kind,
      program,
      [{ id: 'r', metadataId: 'resistor', properties: { value: '1000' } }],
      [
        [
          ['board', drives],
          ['r', '1'],
        ],
        [
          ['r', '2'],
          ['board', reads],
        ],
      ],
    );
    restore();
    return bench;
  };
  const held = (bench: BoardBench) => (bench.sim as { guestHeld?: boolean }).guestHeld === true;
  /** Frames of the page, with a few turns after each, until the program stands still. */
  const untilHeld = async (bench: BoardBench) => {
    for (let i = 0; i < 400 && !held(bench); i++) {
      bench.frame();
      await turns(4);
    }
    expect(held(bench)).toBe(true);
  };
  /** The program runs and reads its pin right from here on. */
  const isRight = async (bench: BoardBench) => {
    const before = wrong(bench.text).length;
    const told = await bench.until(() => {
      const reports = wrong(bench.text).slice(before);
      return reports.length > 5 && reports;
    });
    expect(told).toEqual(told.map(() => 0));
  };

  it('stands still until the circuit is solved, then does the rest of its frame', async () => {
    const bench = await press(true);
    await untilHeld(bench);
    const at = bench.guestMs();
    await turns(20);
    expect(bench.guestMs()).toBe(at);
    expect(engine.asked).toBe(1);
    engine.open();
    // No frame of the page from here on.
    await turns(200);
    expect(held(bench)).toBe(false);
    expect(bench.guestMs()).toBeGreaterThan(at);
    // The longest frame there is, after a pause of the page.
    expect(bench.guestMs() - at).toBeLessThan(51);
    await isRight(bench);
  }, 60_000);

  it('does not make up for the frames that went by meanwhile', async () => {
    const bench = await press(true);
    await untilHeld(bench);
    const at = bench.guestMs();
    for (let i = 0; i < 30; i++) bench.frame();
    engine.open();
    await turns(200);
    bench.frame();
    expect(bench.guestMs() - at).toBeLessThan(35);
    await isRight(bench);
  }, 60_000);

  it('starts over when it is reset', async () => {
    const bench = await press(true);
    await untilHeld(bench);
    store().resetBoard('board');
    expect(held(bench)).toBe(false);
    store().startBoard('board');
    await untilHeld(bench);
    engine.open();
    await isRight(bench);
  }, 60_000);

  it('runs nothing once it is stopped', async () => {
    const bench = await press(true);
    await untilHeld(bench);
    store().stopBoard('board');
    const at = bench.guestMs();
    engine.open();
    await turns(200);
    bench.frame();
    expect(bench.guestMs()).toBe(at);
    store().startBoard('board');
    await isRight(bench);
  }, 60_000);

  it('gives way to another program', async () => {
    const bench = await press(true);
    await untilHeld(bench);
    store().stopBoard('board');
    store().compileBoardProgram(
      'board',
      typeof program === 'string' ? program : Buffer.from(program).toString('base64'),
    );
    store().startBoard('board');
    expect(held(bench)).toBe(false);
    engine.open();
    await isRight(bench);
  }, 60_000);

  it('goes on when what it waited for is taken off the canvas', async () => {
    const bench = await press(true);
    await untilHeld(bench);
    useSimulatorStore.setState({ components: [], wires: [] } as never);
    await turns(5);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(held(bench)).toBe(false);
    const before = wrong(bench.text).length;
    await bench.run(50);
    // Nothing is on the pin any more: half of its reads are not what the other one drives.
    const told = wrong(bench.text).slice(before + 1);
    expect(told.length).toBeGreaterThan(0);
    expect(Math.min(...told)).toBeGreaterThan(0);
  }, 60_000);

  it('follows the wires as they change', async () => {
    const bench = await press(false);
    await isRight(bench);
    // The resistor goes to ground instead: the pin reads LOW, whatever the other one does.
    useSimulatorStore.setState((s) => ({
      wires: s.wires.map((w, i) =>
        i === 0 ? { ...w, start: { ...w.start, pinName: ground } } : w,
      ),
    }));
    await bench.run(100);
    const between = wrong(bench.text).length;
    await bench.run(50);
    expect(Math.min(...wrong(bench.text).slice(between + 1))).toBeGreaterThan(0);
    useSimulatorStore.setState((s) => ({
      wires: s.wires.map((w, i) =>
        i === 0 ? { ...w, start: { ...w.start, pinName: drives } } : w,
      ),
    }));
    await bench.run(100);
    await isRight(bench);
  }, 60_000);
}
