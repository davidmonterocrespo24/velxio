/**
 * The edges of a batch on their way to the circuit (edgeBatch.ts).
 *
 * A board whose engine runs in a worker sends what it did for some milliseconds
 * in one message, and the page replays it: thousands of edges of its pads, each
 * with the board's own time. They may not cost the page a clock read and a
 * promise each, and what the circuit makes of them (how long each state of the
 * pads was held: an LED's brightness, a filter's voltage) has to be what it
 * makes of the same edges one by one, by the board's clock.
 *
 * The page's clock is the fake timers' here: it stands still while code runs,
 * but for `stall`, which is a page that was busy with something else.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CircuitSimulationService,
  type ElectricalSnapshot,
  type MixedModeSchedulerPort,
  type SimulatorStorePort,
} from '../simulation/spice/CircuitSimulationService';
import {
  __resetMixedModeScheduler,
  __setSchedulerSolverFactoryForTests,
  getMixedModeScheduler,
} from '../simulation/spice/MixedModeScheduler';
import { FakeSolverAdapter } from '../simulation/spice/adapters/FakeSolverAdapter';
import { batchReplaying, replayTogether } from '../simulation/spice/edgeBatch';
import { __resetEdgeSolves, edgeSolvePending } from '../simulation/spice/edgeSolveHold';
import { MAX_EDGES_PER_WINDOW } from '../simulation/spice/PadTimeline';

const WINDOW = CircuitSimulationService.PUBLISH_WINDOW_MS;

const running: CircuitSimulationService[] = [];
function leave(): void {
  for (const s of running.splice(0)) s.stop();
  __resetMixedModeScheduler();
  __resetEdgeSolves();
  vi.useRealTimers();
}
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  leave();
  vi.restoreAllMocks();
});

/** Two boards with two wired output pins each, and pins that are wired to nothing. */
async function circuit() {
  const pins = [
    ['one', '4'],
    ['one', '5'],
    ['two', '4'],
    ['two', '5'],
  ];
  __setSchedulerSolverFactoryForTests(() => new FakeSolverAdapter({ vectors: { 'v(vcc_rail)': 3.3 } }));
  const state = {
    components: pins.map(([b, p]) => ({ id: `r${b}${p}`, metadataId: 'resistor', properties: { value: '1k' } })),
    wires: pins.flatMap(([b, p], i) => [
      { id: `a${i}`, start: { componentId: b, pinName: p }, end: { componentId: `r${b}${p}`, pinName: '1' } },
      { id: `b${i}`, start: { componentId: `r${b}${p}`, pinName: '2' }, end: { componentId: b, pinName: 'GND' } },
    ]),
    boards: [
      { id: 'one', boardKind: 'esp32' },
      { id: 'two', boardKind: 'esp32' },
    ],
  };
  const published: ElectricalSnapshot[] = [];
  /** What each board's pins are when the deck is built: a pin that is not here has no source in it. */
  const known: Record<string, { type: 'digital'; v: number }> = {
    '4': { type: 'digital', v: 0 },
    '5': { type: 'digital', v: 0 },
  };
  /** The level an edge put each pin at last, by board: a pin is at what its program drove. */
  const put: Record<string, Record<string, number>> = { one: {}, two: {} };
  const store: SimulatorStorePort = { getState: () => state, subscribe: () => () => {} };
  const service = new CircuitSimulationService(
    store,
    { publish: (s) => published.push(s) },
    getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
    {
      collectBoardPinStates: (board) => {
        const pads = Object.entries(known);
        return Object.fromEntries(
          pads.map(([pin, pad]) => [pin, { ...pad, v: put[board]?.[pin] ?? pad.v }]),
        );
      },
    },
  );
  running.push(service);
  service.start();
  await vi.advanceTimersByTimeAsync(200);
  published.length = 0;
  const edge = (pin: string, high: boolean, boardMs: number | null, board = 'one') => {
    put[board][pin] = high ? 3.3 : 0;
    return service.handleMcuEdge(board, pin, high, 3.3, boardMs);
  };
  /** The window that closes next: how long each state of the pads was held in it. */
  const nextWindow = async () => {
    const n = published.length;
    for (let ms = 0; ms < 3 * WINDOW; ms++) {
      await vi.advanceTimersByTimeAsync(1);
      const w = published.slice(n).find((s) => s.window)?.window;
      if (w) {
        const held: Record<string, number> = {};
        for (const { levels, ms: t } of w.states) {
          const up = Object.entries(levels).filter(([, v]) => v > 0).map(([k]) => k.replace(/^v_/, ''));
          held[up.join('+') || 'none'] = t;
        }
        return { ms: w.ms, held };
      }
    }
    throw new Error('no window closed');
  };
  return { service, published, known, edge, nextWindow };
}

/** The page does something else for so long, and none of its timers comes. */
const stall = (ms: number) => vi.advanceTimersByTime(ms);

describe('a batch', () => {
  it('has a number while it is replayed, another than the one before, and what it sets off is a part of it', () => {
    expect(batchReplaying()).toBe(0);
    const seen: number[] = [];
    const note = () => seen.push(batchReplaying());
    replayTogether(() => {
      note();
      replayTogether(note);
      note();
    });
    expect(batchReplaying()).toBe(0);
    replayTogether(note);
    expect(seen[0]).toBeGreaterThan(0);
    expect(seen.slice(0, 3)).toEqual([seen[0], seen[0], seen[0]]);
    expect(seen[3]).not.toBe(seen[0]);
  });

  it('is over when its replay throws', () => {
    expect(() =>
      replayTogether(() => {
        throw new Error('a part');
      }),
    ).toThrow('a part');
    expect(batchReplaying()).toBe(0);
  });
});

describe('the edges of a batch', () => {
  it('cost the page neither a clock read nor a promise each', async () => {
    const { edge, service } = await circuit();
    void edge('4', true, 100); // the window is open
    const clock = vi.spyOn(performance, 'now');
    const before = service.edgeCount;
    const answers = new Set<Promise<void>>();
    replayTogether(() => {
      // 5 ms of the board's clock, 2,000 edges a millisecond.
      for (let k = 0; k < 10_000; k++) answers.add(edge('5', k % 2 === 0, 101 + k / 2000));
    });
    expect(service.edgeCount - before).toBe(10_000);
    expect(answers.size, 'a promise for an edge that nobody waits for').toBe(1);
    expect(clock.mock.calls.length, 'reads of the clock').toBeLessThanOrEqual(25);
  });

  it('lie as far from each other as on the board, whatever the page did between them', async () => {
    const { edge, nextWindow } = await circuit();
    replayTogether(() => {
      void edge('4', true, 100);
      stall(10); // of the page; the board held the pad high for 3 ms
      void edge('4', false, 103);
    });
    const { held } = await nextWindow();
    expect(held.one_4).toBeCloseTo(3, 6);
  });

  it('are averaged as on the board: a duty of 30 % on a page that takes them in jerks', async () => {
    const { edge, nextWindow } = await circuit();
    // The window is open, and 20 ms of it have gone by, when the batch comes.
    void edge('5', true, 80);
    await vi.advanceTimersByTimeAsync(20);
    replayTogether(() => {
      for (let k = 0; k < 20; k++) {
        void edge('4', true, 100 + k);
        // It is busy for 8 ms while the pad is high, once.
        if (k === 9) stall(8);
        void edge('4', false, 100.3 + k);
      }
    });
    const { held } = await nextWindow();
    // 20 periods of 1 ms, 0.3 of each.
    expect(held['one_4+one_5']).toBeCloseTo(6, 6);
  });

  it('are solved and shown as the same edges one by one', async () => {
    // Everything that an edge can be, in stretches that a page takes at once:
    // so nothing in it may depend on whether they came as a batch.
    const play = async (together: boolean) => {
      const c = await circuit();
      const deliver = together ? replayTogether : (replay: () => void) => replay();
      let s = 7;
      const roll = (n: number) => {
        s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
        return Math.floor((s / 0x80000000) * n);
      };
      let boardMs = 100;
      for (let batch = 0; batch < 200; batch++) {
        // Now and then more edges than a window keeps.
        const count = roll(25) === 0 ? MAX_EDGES_PER_WINDOW + 500 : roll(40);
        const step = [0.0005, 0.02, 0.3, 1.7][roll(4)];
        deliver(() => {
          for (let k = 0; k < count; k++) {
            boardMs += step * (1 + roll(3));
            const board = roll(12) === 0 ? 'two' : 'one';
            const pin = roll(30) === 0 ? '9' : roll(3) ? '4' : '5';
            const time = roll(40) === 0 ? null : boardMs;
            if (roll(20) === 0) void c.service.handlePadVolts(board, '5', roll(33) / 10, time);
            else void c.service.handleMcuEdge(board, pin, roll(2) === 0, 3.3, time, roll(50) === 0);
          }
          if (roll(30) === 0) boardMs = 1; // the chip started over
        });
        await vi.advanceTimersByTimeAsync([0, 1, 4, 9, 40][roll(5)]);
      }
      await vi.advanceTimersByTimeAsync(200);
      const { edgeCount, stateSolveCount, rebuildCount, windowCount } = c.service;
      return { counts: { edgeCount, stateSolveCount, rebuildCount, windowCount }, shown: c.published };
    };
    const one = await play(false);
    // From the same moment of the page's clock, so to the last digit.
    leave();
    vi.useFakeTimers();
    const batch = await play(true);
    expect(batch.counts).toEqual(one.counts);
    expect(one.counts.edgeCount).toBeGreaterThan(MAX_EDGES_PER_WINDOW * 3);
    expect(batch.shown.length).toBeGreaterThan(80);
    expect(batch.shown.map((s) => s.window)).toEqual(one.shown.map((s) => s.window));
    expect(batch.shown.map((s) => s.nodeVoltages)).toEqual(one.shown.map((s) => s.nodeVoltages));
  });
});

describe('an edge has an arrival of its own', () => {
  it('outside of a batch', async () => {
    const { edge, nextWindow } = await circuit();
    void edge('4', true, 100);
    stall(4);
    // The board's clock says hardly anything between them, and they are one
    // burst: the last of it lies where it arrived.
    void edge('5', true, 100.1);
    const { held } = await nextWindow();
    expect(held['one_4+one_5']).toBeCloseTo(WINDOW - 4, 6);
  });

  it('when it is a quarter of a millisecond or more after the last one that has', async () => {
    const { edge, nextWindow } = await circuit();
    replayTogether(() => {
      void edge('4', true, 100);
      stall(4);
      void edge('5', true, 100.3);
    });
    const { held } = await nextWindow();
    expect(held['one_4+one_5'], 'the last edge of the burst lies where it arrived').toBeCloseTo(WINDOW - 4, 6);
    expect(held.one_4).toBeCloseTo(0.3, 6);
  });

  it('when it is another board that moved', async () => {
    const { edge, nextWindow } = await circuit();
    replayTogether(() => {
      void edge('4', true, 100, 'one');
      stall(4);
      void edge('4', true, 100, 'two');
    });
    const { held } = await nextWindow();
    expect(held.one_4).toBeCloseTo(4, 6);
    expect(held['one_4+two_4']).toBeCloseTo(WINDOW - 4, 6);
  });

  it('when nobody knows the time on its board', async () => {
    const { edge, nextWindow } = await circuit();
    replayTogether(() => {
      void edge('4', true, 100);
      stall(4);
      void edge('5', true, null);
      stall(4);
      void edge('4', false, null);
    });
    const { held } = await nextWindow();
    expect(held.one_4).toBeCloseTo(4, 6);
    expect(held['one_4+one_5']).toBeCloseTo(4, 6);
    expect(held.one_5).toBeCloseTo(WINDOW - 8, 6);
  });

  it('when its board has started over', async () => {
    const { edge, nextWindow } = await circuit();
    replayTogether(() => {
      void edge('4', true, 100);
      stall(4);
      void edge('5', true, 0.1);
    });
    const { held } = await nextWindow();
    expect(held['one_4+one_5']).toBeCloseTo(WINDOW - 4, 6);
  });

  it('when a window opens at it', async () => {
    const { edge, nextWindow } = await circuit();
    replayTogether(() => {
      void edge('9', true, 100); // wired to nothing: no window for it
      stall(4);
      void edge('4', true, 100.1);
    });
    const { ms, held } = await nextWindow();
    expect(ms, 'the window has the time before its first edge in it').toBeCloseTo(WINDOW, 6);
    expect(held).toEqual({ one_4: WINDOW });
  });

  it('when it is of the next batch', async () => {
    const { edge, nextWindow } = await circuit();
    replayTogether(() => void edge('4', true, 100));
    stall(4);
    replayTogether(() => void edge('5', true, 100.1));
    const { held } = await nextWindow();
    expect(held['one_4+one_5']).toBeCloseTo(WINDOW - 4, 6);
  });
});

describe('an edge, in a batch or not', () => {
  it('that opens a window is answered at once, and its board\'s ADC waits for that', async () => {
    const { edge, published } = await circuit();
    void edge('4', true, 100);
    expect(edgeSolvePending('one')).toBe(true);
    expect(edgeSolvePending('two')).toBe(false);
    void edge('5', true, 100.2); // the window is open: this one waits for its close
    await vi.advanceTimersByTimeAsync(0);
    expect(published.length).toBe(1);
    expect(edgeSolvePending('one')).toBe(false);
  });

  it('that opens a window while one follows the other is not: the window before it says what the pads hold', async () => {
    const { edge, published, nextWindow } = await circuit();
    void edge('4', true, 100);
    stall(5);
    void edge('4', false, 105);
    await nextWindow();
    const instants = () => published.filter((s) => !s.window).length;
    const before = instants();
    // The next one closes, and an edge comes before it is published.
    vi.advanceTimersByTime(WINDOW);
    void edge('4', true, 150);
    expect(edgeSolvePending('one')).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(instants() - before).toBe(0);
    expect((await nextWindow()).held).toEqual({ one_4: WINDOW });
  });

  it('of a pad that the circuit no longer has moves no other pad', async () => {
    const { edge, known, nextWindow } = await circuit();
    delete known['4'];
    void edge('9', true, 100); // of a pin that has no source either: the deck is built again
    await vi.advanceTimersByTimeAsync(20);
    void edge('4', true, 120); // asks too, once: the deck is the pads' by then, and stays
    await vi.advanceTimersByTimeAsync(20);
    void edge('5', false, 130); // the window is open, and 10 ms of it have gone by, when the batch comes
    await vi.advanceTimersByTimeAsync(10);
    replayTogether(() => {
      void edge('5', true, 140);
      void edge('4', true, 141);
      void edge('4', false, 142);
      void edge('5', false, 146);
    });
    expect((await nextWindow()).held.one_5).toBeCloseTo(6, 6);
  });

  it('that a solve put on a pad is followed by a source, and asks for nothing where there is none', async () => {
    const { service, known, edge, nextWindow } = await circuit();
    const decks = service.rebuildCount;
    void service.handleMcuEdge('one', '9', true, 3.3, 100, true);
    await vi.advanceTimersByTimeAsync(2 * WINDOW);
    expect(service.rebuildCount - decks).toBe(0);
    known['9'] = { type: 'digital', v: 3.3 }; // the program's own: the pad is an output by then
    void edge('9', true, 200);
    await vi.advanceTimersByTimeAsync(2 * WINDOW);
    expect(service.rebuildCount - decks).toBe(1);
    void service.handleMcuEdge('one', '4', true, 3.3, 300, true);
    expect((await nextWindow()).held).toEqual({ one_4: WINDOW });
  });

  it('is nothing to a service that has stopped', async () => {
    const { service, edge } = await circuit();
    service.stop();
    const { edgeCount, rebuildCount } = service;
    void edge('4', true, 100);
    expect(edgeSolvePending('one'), 'a board waits for a circuit that is gone').toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * WINDOW);
    expect(service.edgeCount - edgeCount).toBe(0);
    expect(service.rebuildCount - rebuildCount).toBe(0);
  });
});
