// @vitest-environment jsdom
/**
 * A pin the AVR set HIGH itself when the firmware enabled its pull-up is
 * decided by the input band from where it was (velxio/velxio-prod#259).
 * Inside the band (2.1-2.6 V on a 5 V ATmega) the connector held the level
 * it had, and it skipped a pin with no history, or one it already had LOW:
 * the seeded HIGH stood. A pull-up the circuit holds at 2.548 V read HIGH,
 * where a chip whose pin rises from 0 V reads LOW.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const sims: Record<string, { setPinState: ReturnType<typeof vi.fn>; spiceDrivenInputs: boolean; ownsPin: () => boolean }> = {
  uno: { setPinState: vi.fn(), spiceDrivenInputs: true, ownsPin: () => false },
  pico: { setPinState: vi.fn(), spiceDrivenInputs: true, ownsPin: () => false },
};
const pinManager = { getOutputPins: () => new Set<number>() };

vi.mock('../store/useSimulatorStore', async () => {
  const boards = [
    { id: 'uno', boardKind: 'arduino-uno', vcc: 5 },
    { id: 'pico', boardKind: 'raspberry-pi-pico', vcc: 3.3 },
  ];
  return {
    useSimulatorStore: {
      getState: () => ({ boards }),
      subscribe: () => () => {},
    },
    getBoardSimulator: (id: string) => sims[id],
    getBoardPinManager: () => pinManager,
  };
});

type Listener = (state: unknown, prev: unknown) => void;
const listeners: Listener[] = [];
let electrical = {
  nodeVoltages: {} as Record<string, number>,
  pinNetMap: new Map<string, string>([
    ['uno:2', 'n_uno'],
    ['pico:GP2', 'n_pico'],
  ]),
  sourcedNets: new Set<string>(['n_uno', 'n_pico']),
};
vi.mock('../store/useElectricalStore', () => ({
  useElectricalStore: {
    getState: () => electrical,
    subscribe: (fn: Listener) => {
      listeners.push(fn);
      return () => {};
    },
  },
}));

const { connectDigitalInputsToMcu, reviewDigitalInputs } = await import(
  '../simulation/spice/connectDigitalInputsToMcu'
);
const { notePullSeed } = await import('../simulation/pullSeeds');

/** One connector for the whole test, so the hysteresis band can hold a level. */
function mount(): (volts: number, board?: 'uno' | 'pico') => boolean | undefined {
  listeners.length = 0;
  // The connector reads the store once as it mounts: start from no solve.
  electrical = { ...electrical, nodeVoltages: {} };
  connectDigitalInputsToMcu();
  return (volts, board = 'uno') => {
    const sim = sims[board];
    sim.setPinState.mockClear();
    const prev = electrical;
    electrical = { ...electrical, nodeVoltages: { [`n_${board}`]: volts } };
    for (const l of listeners) l(electrical, prev);
    const calls = sim.setPinState.mock.calls as Array<[number, boolean]>;
    return calls.length ? calls[calls.length - 1]![1] : undefined;
  };
}

describe('a pull-up seed and the input band (#259)', () => {
  beforeEach(() => {
    for (const s of Object.values(sims)) s.setPinState.mockClear();
  });

  it('a seeded pin with no history that the circuit holds in the band reads LOW', () => {
    const solve = mount();
    notePullSeed(sims.uno, 2);
    expect(solve(2.548)).toBe(false);
  });

  it('a seeded pin the connector already had LOW is pushed LOW again', () => {
    const solve = mount();
    expect(solve(0)).toBe(false);
    notePullSeed(sims.uno, 2);
    expect(solve(2.548)).toBe(false);
  });

  it('a seeded pin the circuit takes above the band reads HIGH; without a seed the band still holds', () => {
    const solve = mount();
    notePullSeed(sims.uno, 2);
    expect(solve(4.9)).toBe(true);
    expect(solve(2.3)).toBeUndefined();
  });
});

describe('a pull-up seed that no solve comes for (velxio/velxio-prod#818)', () => {
  // The program took a pad for a moment and let go of it onto its pull-up: the
  // deck that is loaded has the pad as it is again, so nothing is solved
  // (CircuitSimulationService.tick), and the level the simulator placed stood.
  it('is decided by the solve there is, once the connector is told to look again', () => {
    const solve = mount();
    expect(solve(0.3)).toBe(false);
    notePullSeed(sims.uno, 2);
    sims.uno.setPinState.mockClear();
    reviewDigitalInputs();
    expect(sims.uno.setPinState.mock.calls).toEqual([[2, false]]);
    // Once: the seed is taken, and the level is the one the connector has.
    reviewDigitalInputs();
    expect(sims.uno.setPinState.mock.calls).toEqual([[2, false]]);
  });

  it('stands once the connector is gone: there is nobody to look', () => {
    listeners.length = 0;
    electrical = { ...electrical, nodeVoltages: { n_uno: 0.3 } };
    const gone = connectDigitalInputsToMcu();
    notePullSeed(sims.uno, 2);
    sims.uno.setPinState.mockClear();
    gone();
    reviewDigitalInputs();
    expect(sims.uno.setPinState).not.toHaveBeenCalled();
  });
});
