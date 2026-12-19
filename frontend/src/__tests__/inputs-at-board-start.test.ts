// @vitest-environment jsdom
/**
 * A board that starts reads the levels the circuit already solved
 * (connectDigitalInputsToMcu).
 *
 * The connector pushed a level after a solve, and at Run it only forgot what
 * it had pushed. A sketch that reads a switch once, in setup(), read the pin
 * before the first solve after Run: a closed DIP lever from 5 V to D2 with a
 * pull-down read 0 for the first 100 ms of the sketch, where the part's own
 * seed had read 1 from the first instruction (review of 2026-12-12).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sim = { setPinState: vi.fn(), spiceDrivenInputs: true, ownsPin: () => false };
const pinManager = { getOutputPins: () => new Set<number>() };
type Board = { id: string; boardKind: string; running: boolean; x?: number };
let boards: Board[] = [{ id: 'uno', boardKind: 'arduino-uno', running: false }];
let onBoards: (state: { boards: Board[] }, prev: { boards: Board[] }) => void = () => {};
let onSolve: (state: { nodeVoltages: unknown }, prev: { nodeVoltages: unknown }) => void = () => {};

vi.mock('../store/useSimulatorStore', () => ({
  useSimulatorStore: {
    getState: () => ({ boards }),
    subscribe: (cb: typeof onBoards) => {
      onBoards = cb;
      return () => {};
    },
  },
  getBoardSimulator: () => sim,
  getBoardPinManager: () => pinManager,
}));

const electrical = {
  nodeVoltages: { n0: 5 } as Record<string, number>,
  pinNetMap: new Map<string, string>([['uno:2', 'n0']]),
  sourcedNets: new Set<string>(['n0']),
  voltageSources: ['v_vcc_rail'],
};
vi.mock('../store/useElectricalStore', () => ({
  useElectricalStore: {
    getState: () => electrical,
    subscribe: (cb: typeof onSolve) => {
      onSolve = cb;
      return () => {};
    },
  },
}));

const { connectDigitalInputsToMcu } = await import('../simulation/spice/connectDigitalInputsToMcu');

/** The store changes its boards, as Run, a drag or Stop does. */
function setBoards(next: Board[]) {
  const prev = boards;
  boards = next;
  onBoards({ boards }, { boards: prev });
}
const calls = () => sim.setPinState.mock.calls as Array<[number, boolean]>;

describe('a board that starts', () => {
  beforeEach(() => {
    boards = [{ id: 'uno', boardKind: 'arduino-uno', running: false }];
    electrical.nodeVoltages = { n0: 5 };
    connectDigitalInputsToMcu();
    sim.setPinState.mockClear();
  });

  it('gets the solved level of its inputs at once, before any new solve', () => {
    setBoards([{ id: 'uno', boardKind: 'arduino-uno', running: true }]);
    expect(calls()).toEqual([[2, true]]);
  });

  it('gets it again at the next solve: an engine still connecting dropped the first', () => {
    setBoards([{ id: 'uno', boardKind: 'arduino-uno', running: true }]);
    sim.setPinState.mockClear();
    const before = electrical.nodeVoltages;
    electrical.nodeVoltages = { n0: 5 };
    onSolve({ nodeVoltages: electrical.nodeVoltages }, { nodeVoltages: before });
    expect(calls()).toEqual([[2, true]]);
  });

  it('a board that is dragged, or one that stops, gets nothing pushed', () => {
    setBoards([{ id: 'uno', boardKind: 'arduino-uno', running: false, x: 40 }]);
    expect(calls()).toEqual([]);
    setBoards([{ id: 'uno', boardKind: 'arduino-uno', running: true }]);
    sim.setPinState.mockClear();
    setBoards([{ id: 'uno', boardKind: 'arduino-uno', running: true, x: 80 }]);
    setBoards([{ id: 'uno', boardKind: 'arduino-uno', running: false }]);
    expect(calls()).toEqual([]);
  });
});
