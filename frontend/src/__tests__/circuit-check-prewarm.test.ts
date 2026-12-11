/**
 * The Run check's solver starts while the user is still editing
 * (velxio/velxio-prod#283): the first check of a fresh page started the
 * ngspice worker, 24 MB of WASM to fetch and compile, and sat on "Checking
 * circuit..." for 3.7 to 6.5 s on velxio.dev, against 0.1 to 0.3 s for the
 * next ones. Once the canvas holds something the check would analyse (a
 * board or a supply), the editor starts that solver after a short pause.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';

const prewarm = vi.fn(() => Promise.resolve());
vi.mock('../simulation/spice/runNetlist', async (orig) => ({
  ...(await orig<typeof import('../simulation/spice/runNetlist')>()),
  prewarmRunNetlist: () => prewarm(),
}));

import { useSimulatorStore } from '../store/useSimulatorStore';
import { prewarmCircuitCheckWhenNeeded } from '../simulation/verify/verifyFromStore';

const stops: Array<() => void> = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
  vi.useRealTimers();
  prewarm.mockClear();
  const st = useSimulatorStore.getState();
  for (const b of [...st.boards]) st.removeBoard(b.id);
});

describe('the Run check\'s solver is started before the first Run (velxio/velxio-prod#283)', () => {
  it('waits for something to check, then starts it once, after the pause', () => {
    vi.useFakeTimers();
    const st = useSimulatorStore.getState();
    for (const b of [...st.boards]) st.removeBoard(b.id);
    stops.push(prewarmCircuitCheckWhenNeeded(1000));
    vi.advanceTimersByTime(5000);
    expect(prewarm).not.toHaveBeenCalled();

    useSimulatorStore.getState().addBoard('arduino-uno', 0, 0, 'uno-prewarm');
    vi.advanceTimersByTime(999);
    expect(prewarm).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(prewarm).toHaveBeenCalledTimes(1);

    useSimulatorStore.getState().addBoard('arduino-nano', 100, 0, 'nano-prewarm');
    vi.advanceTimersByTime(5000);
    expect(prewarm).toHaveBeenCalledTimes(1);
  });

  it('a project opened with a board starts it without any change', () => {
    vi.useFakeTimers();
    useSimulatorStore.getState().addBoard('arduino-uno', 0, 0, 'uno-prewarm');
    stops.push(prewarmCircuitCheckWhenNeeded(1000));
    vi.advanceTimersByTime(1000);
    expect(prewarm).toHaveBeenCalledTimes(1);
  });

  it('leaving the editor before the pause ends starts nothing', () => {
    vi.useFakeTimers();
    useSimulatorStore.getState().addBoard('arduino-uno', 0, 0, 'uno-prewarm');
    const stop = prewarmCircuitCheckWhenNeeded(1000);
    vi.advanceTimersByTime(500);
    stop();
    vi.advanceTimersByTime(5000);
    expect(prewarm).not.toHaveBeenCalled();
  });
});
