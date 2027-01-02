/**
 * A pad that a board takes or lets go of rebuilds the netlist only if the
 * netlist is another one by then (velxio/velxio-prod#818).
 *
 * The netlist has a source for a pad that is driven and none for one that is
 * not, so a pad that changes sides asks for a rebuild. A sketch that scans a
 * key matrix takes each column for some microseconds and leaves the pads as
 * it found them, a hundred times a second: each of those was a rebuild that
 * loaded the deck that was loaded, and started the window of the pads anew.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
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
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import {
  __resetEdgeSolves,
  edgeSolvePending,
  whenEdgeSolvesSettle,
} from '../simulation/spice/edgeSolveHold';

const services: CircuitSimulationService[] = [];
const ends: Array<() => void> = [];
afterEach(() => {
  for (const end of ends.splice(0)) end();
  for (const service of services.splice(0)) service.stop();
  __resetMixedModeScheduler();
  __resetEdgeSolves();
});

type Pad =
  | { type: 'digital'; v: number }
  | { type: 'pwm'; duty: number }
  | { type: 'input'; pull: 0 | 1 | 2 }
  | { type: 'analog'; v: number; buffered: boolean };

const wire = (id: string, pin: string, part: string) => ({
  id,
  start: { componentId: 'uno', pinName: pin },
  end: { componentId: part, pinName: '1' },
});
const toGround = (id: string, part: string) => ({
  id,
  start: { componentId: part, pinName: '2' },
  end: { componentId: 'uno', pinName: 'GND' },
});
/** An Uno with a resistor to ground on each of D2, D3 and D4. */
const CANVAS = {
  components: ['r2', 'r3', 'r4'].map((id) => ({
    id,
    metadataId: 'resistor',
    properties: { value: '1k' },
  })),
  wires: [
    wire('a2', '2', 'r2'),
    toGround('b2', 'r2'),
    wire('a3', '3', 'r3'),
    toGround('b3', 'r3'),
    wire('a4', '4', 'r4'),
    toGround('b4', 'r4'),
  ],
  boards: [{ id: 'uno', boardKind: 'arduino-uno' }],
};

/** CANVAS with a capacitor beside the resistor of D3: its deck steps to where an edge takes it. */
const WITH_CAPACITOR = {
  ...CANVAS,
  components: [
    ...CANVAS.components,
    { id: 'c3', metadataId: 'capacitor', properties: { value: '1u' } },
  ],
  wires: [...CANVAS.wires, wire('a5', '3', 'c3'), toGround('b5', 'c3')],
};

/** WITH_CAPACITOR with another one, beside the resistor of D4. */
const WITH_TWO_CAPACITORS = {
  ...WITH_CAPACITOR,
  components: [
    ...WITH_CAPACITOR.components,
    { id: 'c4', metadataId: 'capacitor', properties: { value: '1u' } },
  ],
  wires: [...WITH_CAPACITOR.wires, wire('a6', '4', 'c4'), toGround('b6', 'c4')],
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Until the page's clock has moved on: two stamps of one instant are no order. */
const later = () => {
  const from = performance.now();
  while (performance.now() === from);
};

/**
 * The service over a canvas, with `pads` as what the board's pin manager has
 * of them. `first` runs once the service is started, before it has any deck.
 */
async function mount(
  pads: Record<string, Pad>,
  solveDelayMs = 0,
  canvas = CANVAS,
  first?: (service: CircuitSimulationService) => void,
) {
  // What the stand-in solver gives: a test may add the voltage of a net to
  // it as the solver is told of a source (onAlter).
  const vectors: Record<string, number> = { 'v(vcc_rail)': 5 };
  const fake = new FakeSolverAdapter({ vectors, solveDelayMs });
  __setSchedulerSolverFactoryForTests(() => fake);
  let state: typeof CANVAS & { hydrationSeq?: number } = canvas;
  const port: SimulatorStorePort = {
    getState: () => state,
    subscribe: () => () => {},
  };
  const snapshots: ElectricalSnapshot[] = [];
  /** `published` runs as each snapshot is published. */
  const after: { published?: () => void } = {};
  const kept = vi.fn();
  const service = new CircuitSimulationService(
    port,
    {
      publish: (snapshot) => {
        snapshots.push(snapshot);
        after.published?.();
      },
    },
    getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
    { collectBoardPinStates: () => ({ ...pads }), deckKept: kept },
  );
  services.push(service);
  ends.push(service.start());
  first?.(service);
  await vi.waitFor(() => expect(snapshots.length).toBe(1), { timeout: 2000, interval: 2 });
  return {
    pads,
    fake,
    vectors,
    service,
    snapshots,
    after,
    kept,
    decks: () => fake.calls.loadCircuit.length,
    /** An edge of a pad, as the board's pin manager tells it. */
    edge(pin: string, high: boolean) {
      pads[pin] = { type: 'digital', v: high ? 5 : 0 };
      void service.handleMcuEdge('uno', pin, high, 5);
    },
    load(next: { hydrationSeq: number }) {
      state = { ...state, ...next };
    },
  };
}

const D2_OUT: Record<string, Pad> = { '2': { type: 'digital', v: 0 } };

/** The board's time at which the state that the last rebuild solved began, as the service notes it. */
const began = (service: CircuitSimulationService) =>
  (service.debugState().trace as Array<{ rebuild?: number; began?: number | null }>)
    .filter((note) => note.rebuild)
    .at(-1)?.began;

/** The board's time at which the answer that ended the turn of the last rebuild began, as the service notes it. */
const answeredFrom = (service: CircuitSimulationService) =>
  (service.debugState().trace as Array<{ answered?: number; began?: number | null }>)
    .filter((note) => note.answered)
    .at(-1)?.began;

describe('a tick that a pad asked for', () => {
  it('loads nothing while the pads are the ones of the deck, and says so', async () => {
    const { service, decks, kept, snapshots } = await mount({ ...D2_OUT });
    await service.tick(true);
    await service.tick(true);
    expect(decks()).toBe(1);
    expect(snapshots.length).toBe(1);
    expect(kept).toHaveBeenCalledTimes(2);
    expect(service.rebuildCount).toBe(1);
    expect(service.keptDeckCount).toBe(2);
  });

  const others: Array<[string, (pads: Record<string, Pad>) => void]> = [
    ['a pad more is driven', (pads) => (pads['3'] = { type: 'digital', v: 0 })],
    ['a pad was let go of', (pads) => delete pads['2']],
    ['a pad was let go of onto its pull', (pads) => (pads['2'] = { type: 'input', pull: 1 })],
    ['the pull of an input came on', (pads) => (pads['4'] = { type: 'input', pull: 1 })],
    ['a pad has a duty now', (pads) => (pads['2'] = { type: 'pwm', duty: 0.5 })],
    ['a pad is at a level that came as no edge', (pads) => (pads['2'] = { type: 'digital', v: 5 })],
  ];
  it.each(others)('rebuilds when %s', async (_name, change) => {
    const { pads, service, decks, kept } = await mount({ ...D2_OUT });
    change(pads);
    await service.tick(true);
    expect(decks()).toBe(2);
    expect(kept).not.toHaveBeenCalled();
    // And that deck is the pads' from here on.
    await service.tick(true);
    expect(decks()).toBe(2);
    expect(kept).toHaveBeenCalledTimes(1);
  });

  it('rebuilds for another duty of the same pad, and for a pull turned over', async () => {
    const { pads, service, decks } = await mount({
      '2': { type: 'pwm', duty: 0.25 },
      '4': { type: 'input', pull: 1 },
    });
    pads['2'] = { type: 'pwm', duty: 0.75 };
    await service.tick(true);
    expect(decks()).toBe(2);
    pads['4'] = { type: 'input', pull: 2 };
    await service.tick(true);
    expect(decks()).toBe(3);
  });

  it('tells a pad at full duty from an input on its pull-up', async () => {
    const { pads, service, decks } = await mount({ '2': { type: 'pwm', duty: 1 } });
    pads['2'] = { type: 'input', pull: 1 };
    await service.tick(true);
    expect(decks()).toBe(2);
  });

  it('tells the output of a DAC that is buffered from one that is not', async () => {
    const { pads, service, decks } = await mount({
      '2': { type: 'analog', v: 1, buffered: false },
    });
    pads['2'] = { type: 'analog', v: 1, buffered: true };
    await service.tick(true);
    expect(decks()).toBe(2);
  });

  it('rebuilds after a rebuild that loaded nothing, with the pads as they were', async () => {
    const { fake, service, decks, kept } = await mount({ ...D2_OUT });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(fake, 'loadCircuit').mockRejectedValueOnce(new Error('the solver refused it'));
    const loads = vi.mocked(fake.loadCircuit).mock.calls;
    await service.tick();
    expect(loads.length).toBe(1);
    // What is loaded is nobody's deck now: the pads being the same says nothing of it.
    await service.tick(true);
    expect(loads.length).toBe(2);
    expect(kept).not.toHaveBeenCalled();
    expect(decks()).toBe(2);
  });

  it("builds no deck for pads that are the deck's again at its turn: a scan", async () => {
    const { pads, service, decks, kept } = await mount({ ...D2_OUT });
    // Taken and let go of in one run of the board, before anybody looks.
    pads['3'] = { type: 'digital', v: 0 };
    const ticked = service.tick(true);
    delete pads['3'];
    await ticked;
    expect(decks()).toBe(1);
    expect(kept).toHaveBeenCalledTimes(1);
  });

  it('builds the deck of a pad that is driven at its turn, however short it is to be', async () => {
    // To wait and see whether the pad stays driven left out one that was let
    // go of within the wait, each time: an LED strobed for a frame was dark.
    const { pads, service, decks, fake } = await mount({ ...D2_OUT });
    pads['3'] = { type: 'digital', v: 5 };
    const ticked = service.tick(true);
    await sleep(0);
    await sleep(0);
    delete pads['3'];
    await ticked;
    expect(decks()).toBe(2);
    expect(fake.calls.loadCircuit.at(-1)).toMatch(/V_uno_3 \S+ 0 DC 5/);
  });

  it('is waited for by who waits for the circuit', async () => {
    const { pads, service, decks } = await mount({ ...D2_OUT });
    pads['3'] = { type: 'digital', v: 0 };
    void service.tick(true);
    await service.whenPublished();
    expect(decks()).toBe(2);
  });

  it('builds nothing once the service is stopped', async () => {
    const { pads, service, decks } = await mount({ ...D2_OUT });
    pads['3'] = { type: 'digital', v: 0 };
    const ticked = service.tick(true);
    service.stop();
    await ticked;
    expect(decks()).toBe(1);
  });

  it('keeps the deck when the level of a pad came as its edge', async () => {
    const { service, decks, edge } = await mount({ ...D2_OUT });
    edge('2', true);
    await service.tick(true);
    expect(decks()).toBe(1);
  });

  it('rebuilds when another circuit was loaded meanwhile', async () => {
    const { service, decks, load } = await mount({ ...D2_OUT });
    load({ hydrationSeq: 7 });
    await service.tick(true);
    expect(decks()).toBe(2);
  });

  it('is a rebuild when anybody in the same turn wants one whatever the pads are', async () => {
    const first = await mount({ ...D2_OUT }, 10);
    void first.service.tick(true);
    void first.service.tick();
    await first.service.whenPublished();
    expect(first.decks()).toBe(2);

    __resetMixedModeScheduler();
    const second = await mount({ ...D2_OUT }, 10);
    void second.service.tick();
    void second.service.tick(true);
    await second.service.whenPublished();
    expect(second.decks()).toBe(2);
    // The one after is asked by a pad alone again.
    await second.service.tick(true);
    expect(second.decks()).toBe(2);
  });

  it('a tick with no reason given is the rebuild it always was', async () => {
    const { service, decks, kept } = await mount({ ...D2_OUT });
    await service.tick();
    expect(decks()).toBe(2);
    expect(kept).not.toHaveBeenCalled();
  });
});

describe('an edge of a pad that the deck has no source for', () => {
  it('rebuilds once the pad is one of the outputs', async () => {
    const { pads, service, decks, fake } = await mount({ ...D2_OUT });
    pads['3'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '3', true, 5);
    // The board that waits for what its edge did (an ADC hook) waits until the deck has the pad.
    expect(decks()).toBe(1);
    expect(edgeSolvePending('uno')).toBe(true);
    await service.whenPublished();
    expect(decks()).toBe(2);
    expect(edgeSolvePending('uno')).toBe(false);
    expect(fake.calls.loadCircuit.at(-1)).toMatch(/V_uno_3 \S+ 0 DC 5/);
  });

  it('leaves the deck alone while the pad is none: a column between two scans', async () => {
    const { service, decks, kept } = await mount({ ...D2_OUT });
    // D3 was taken, moved and let go of before the tick: the pin manager has it as an input again.
    void service.handleMcuEdge('uno', '3', false, 5);
    void service.handleMcuEdge('uno', '3', true, 5);
    await service.whenPublished();
    expect(decks()).toBe(1);
    expect(kept).toHaveBeenCalledTimes(1);
  });

  it('asks again as the pad is taken for good, a moment after its deck was kept', async () => {
    // A pad that asked used to ask again only a quarter of a second later. Taken
    // for good a tenth of a second after a scan, it got its deck late and from
    // nobody its board's ADC waited for: a conversion read the circuit without
    // the pad, 0.
    const { pads, service, decks, fake } = await mount({ ...D2_OUT });
    void service.handleMcuEdge('uno', '3', true, 5);
    await service.whenPublished();
    expect(decks()).toBe(1);
    await sleep(100);

    pads['3'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '3', true, 5);
    expect(edgeSolvePending('uno')).toBe(true);
    await service.whenPublished();
    expect(edgeSolvePending('uno')).toBe(false);
    expect(decks()).toBe(2);
    expect(fake.calls.loadCircuit.at(-1)).toMatch(/V_uno_3 \S+ 0 DC 5/);
  });

  it('is nothing to wait for once the pad is let go of, and asks anew when taken', async () => {
    // A scan, a conversion and a pad taken for good in one run of the board:
    // nobody has had a turn between them.
    const { pads, service, decks, kept, fake } = await mount({ ...D2_OUT });
    pads['3'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '3', true, 5);
    delete pads['3'];
    // What a conversion asks: the deck that is loaded is the circuit again.
    expect(edgeSolvePending('uno')).toBe(false);
    pads['3'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '3', true, 5);
    expect(edgeSolvePending('uno')).toBe(true);
    await service.whenPublished();
    expect(edgeSolvePending('uno')).toBe(false);
    expect(decks()).toBe(2);
    expect(kept).not.toHaveBeenCalled();
    expect(fake.calls.loadCircuit.at(-1)).toMatch(/V_uno_3 \S+ 0 DC 5/);
  });

  /** The times a pad asked for a rebuild, as the service notes them. */
  const asks = (service: CircuitSimulationService) =>
    (service.debugState().trace as Array<{ heal?: string }>).filter((note) => note.heal).length;

  it('asks once until it has had its turn, however often the pad moves', async () => {
    const { pads, service, decks } = await mount({ ...D2_OUT });
    pads['3'] = { type: 'digital', v: 5 };
    for (const high of [true, false, true, false, true]) {
      void service.handleMcuEdge('uno', '3', high, 5);
    }
    expect(asks(service)).toBe(1);
    await service.whenPublished();
    expect(decks()).toBe(2);
  });

  it('keeps a deck that was built with the pad driven, and holds no conversion', async () => {
    // D7 has no wire, and no source in any deck. Such a pad got a deck every quarter
    // of a second for as long as it moved, and its board's ADC waited for each.
    const { service, decks, kept } = await mount({ ...D2_OUT, '7': { type: 'digital', v: 5 } });
    for (const high of [false, true, false]) {
      void service.handleMcuEdge('uno', '7', high, 5);
      expect(edgeSolvePending('uno')).toBe(false);
      await sleep(10);
    }
    expect(decks()).toBe(1);
    expect(kept).toHaveBeenCalledTimes(3);
  });

  it('asks when its deck was built with the pad an input on its pull', async () => {
    const { pads, service, decks } = await mount({ ...D2_OUT, '3': { type: 'input', pull: 1 } });
    pads['3'] = { type: 'digital', v: 0 };
    void service.handleMcuEdge('uno', '3', false, 5);
    expect(edgeSolvePending('uno')).toBe(true);
    await service.whenPublished();
    expect(decks()).toBe(2);
  });

  it('asks again when its turn built nothing: the solver refused the deck', async () => {
    const { pads, service, decks, fake } = await mount({ ...D2_OUT });
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(fake, 'loadCircuit').mockRejectedValueOnce(new Error('the solver refused it'));
    const loads = vi.mocked(fake.loadCircuit).mock.calls;
    pads['3'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '3', true, 5);
    await service.whenPublished();
    expect(loads.length).toBe(1);
    void service.handleMcuEdge('uno', '3', false, 5);
    expect(edgeSolvePending('uno')).toBe(true);
    await service.whenPublished();
    expect(loads.length).toBe(2);
    expect(decks()).toBe(2);
  });

  it('is waited for until its rebuild is published, not until its deck is loaded', async () => {
    // The deck is the pads' from its first solve on, and a rebuild solves again
    // before it publishes: the step from where the circuit was. A conversion
    // that asked in that time was let through, and read the circuit of before
    // the edge.
    const { pads, service, fake, decks } = await mount({ ...D2_OUT }, 0, WITH_CAPACITOR);
    const solve = fake.solve.bind(fake);
    const waited: boolean[] = [];
    vi.spyOn(fake, 'solve').mockImplementation((analysis, options) => {
      // What a conversion that comes as this solve starts is told.
      waited.push(edgeSolvePending('uno'));
      return solve(analysis, options);
    });
    pads['3'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '3', true, 5);
    await service.whenPublished();
    expect(decks()).toBe(2);
    expect(waited.length).toBeGreaterThan(1);
    expect(waited).not.toContain(false);
    expect(edgeSolvePending('uno')).toBe(false);
  });

  it('begins its state at the last edge of the pad: a scan of it before was no take', async () => {
    // Taken and let go of at 100 ms of the board's clock, and taken for good at
    // 108, with no turn between. The first edge dated the rebuild: a capacitor
    // that the pin charges had 8 ms of charge too many when it was read.
    const { pads, service, decks } = await mount({ ...D2_OUT }, 0, WITH_CAPACITOR);
    void service.handleMcuEdge('uno', '3', true, 5, 100);
    void service.handleMcuEdge('uno', '3', false, 5, 100.02);
    pads['3'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '3', true, 5, 108);
    await service.whenPublished();
    expect(decks()).toBe(2);
    expect(began(service)).toBe(108);
  });

  it('is dated by no pad that its deck gives no source: one scanned, one on no net', async () => {
    // D4 is scanned before D3 is taken, and D7, which has no wire, moves after.
    const { pads, service, decks } = await mount(
      { ...D2_OUT, '7': { type: 'digital', v: 0 } },
      0,
      WITH_CAPACITOR,
    );
    void service.handleMcuEdge('uno', '4', true, 5, 100);
    void service.handleMcuEdge('uno', '4', false, 5, 100.02);
    pads['3'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '3', true, 5, 108);
    pads['7'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '7', true, 5, 111);
    await service.whenPublished();
    expect(decks()).toBe(2);
    expect(began(service)).toBe(108);
  });

  it.each([
    ['after', '3', '4', 100],
    ['before', '4', '3', 108],
  ])(
    'is dated by the take of the pad that reaches the capacitor, with another taken %s it',
    async (_when, first, second, at) => {
      // D3 charges the capacitor, and D4 has a resistor to ground: nothing that
      // stores. Taken 8 ms apart with no turn between, in either order, the
      // charge began when D3 was taken. The last take of the two dated it, and
      // a pin taken after the one that charges took 8 ms of its charge away.
      const { pads, service, decks } = await mount({ ...D2_OUT }, 0, WITH_CAPACITOR);
      pads[first] = { type: 'digital', v: 5 };
      void service.handleMcuEdge('uno', first, true, 5, 100);
      later();
      pads[second] = { type: 'digital', v: 5 };
      void service.handleMcuEdge('uno', second, true, 5, 108);
      await service.whenPublished();
      expect(decks()).toBe(2);
      expect(began(service)).toBe(at);
    },
  );

  it.each([
    ['that both reach a capacitor', WITH_TWO_CAPACITORS, '3'],
    ['that reach none', WITH_CAPACITOR, '2'],
  ])('is dated by the last take of two pads %s', async (_name, canvas, other) => {
    // One date for a deck: the takes of two such pads, apart and in one turn,
    // are one state that began at the last. Whichever asked first: D4 was
    // scanned before the other was taken, and is taken for good after it.
    const { pads, service, decks } = await mount({}, 0, canvas);
    void service.handleMcuEdge('uno', '4', true, 5, 90);
    void service.handleMcuEdge('uno', '4', false, 5, 90.02);
    later();
    pads[other] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', other, true, 5, 100);
    later();
    pads['4'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '4', true, 5, 108);
    await service.whenPublished();
    expect(decks()).toBe(2);
    expect(began(service)).toBe(108);

    // And the other way about, once both were let go of.
    for (const pin of [other, '4']) delete pads[pin];
    await service.tick(true);
    expect(decks()).toBe(3);
    pads['4'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '4', true, 5, 200);
    later();
    pads[other] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', other, true, 5, 208);
    await service.whenPublished();
    expect(decks()).toBe(4);
    expect(began(service)).toBe(208);
  });

  it('is dated by the take of a pad that reaches no such part when no other was taken', async () => {
    const { pads, service, decks } = await mount({ ...D2_OUT }, 0, WITH_CAPACITOR);
    pads['4'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '4', true, 5, 150);
    await service.whenPublished();
    expect(decks()).toBe(2);
    expect(began(service)).toBe(150);
  });

  it.each([
    [
      'the take, when the pad of the duty reaches no part that stores',
      WITH_CAPACITOR,
      '3',
      '4',
      100,
    ],
    ['the duty, which came last, when its pad reaches one too', WITH_TWO_CAPACITORS, '4', '3', 108],
  ])(
    'is dated, of the take of a pad on a capacitor and a new duty after it, by %s',
    async (_name, canvas, taken, dimmed, at) => {
      // An LED that fades beside the pin that charges a capacitor: its new
      // duty, 8 ms after the take and before the circuit's turn, dated the
      // netlist, and the charge began at the duty.
      const { pads, service, decks } = await mount({}, 0, canvas);
      pads[taken] = { type: 'digital', v: 5 };
      void service.handleMcuEdge('uno', taken, true, 5, 100);
      later();
      pads[dimmed] = { type: 'pwm', duty: 0.5 };
      service.notePadChange('uno', 108, dimmed);
      void service.tick();
      await service.whenPublished();
      expect(decks()).toBe(2);
      expect(began(service)).toBe(at);
    },
  );

  it('is not dated by the new duty of a pad that it has no source of: the pin was made an input since', async () => {
    // D4 fades a load, and is let go of before the circuit's turn, 8 ms after
    // D3 began to charge its capacitor. What was noted of a pad counted as a
    // pad that reaches a part that stores whenever the deck had no source of
    // it, and the charge began at the duty.
    const { pads, service, fake, decks } = await mount(
      { '4': { type: 'pwm', duty: 0.3 } },
      0,
      WITH_CAPACITOR,
    );
    pads['3'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '3', true, 5, 100);
    later();
    service.notePadChange('uno', 108, '4');
    delete pads['4'];
    void service.tick(true);
    await service.whenPublished();
    expect(decks()).toBe(2);
    expect(fake.calls.loadCircuit.at(-1)).not.toMatch(/V_uno_4 /);
    expect(began(service)).toBe(100);
  });

  it('is dated, the first of all, by the edge that came before there was any', async () => {
    // The board runs before the circuit has its first netlist, and its first
    // digitalWrite began the state that this netlist solves.
    const pads: Record<string, Pad> = {};
    const { service, decks } = await mount(pads, 0, WITH_CAPACITOR, (started) => {
      pads['3'] = { type: 'digital', v: 5 };
      void started.handleMcuEdge('uno', '3', true, 5, 77);
    });
    await service.whenPublished();
    expect(decks()).toBe(1);
    expect(began(service)).toBe(77);
  });

  it('is dated by the new duty of a pad that reaches no part that stores when nothing else changed', async () => {
    const { pads, service, decks } = await mount({ ...D2_OUT }, 0, WITH_CAPACITOR);
    pads['4'] = { type: 'pwm', duty: 0.5 };
    service.notePadChange('uno', 150, '4');
    await service.tick();
    expect(decks()).toBe(2);
    expect(began(service)).toBe(150);
  });

  it('is dated by what came last of a take and a new duty, of two pads that reach as much', async () => {
    // Neither reaches a part that stores, and then both do.
    const { pads, service, decks } = await mount({ ...D2_OUT }, 0, WITH_CAPACITOR);
    service.notePadChange('uno', 90, '2');
    later();
    pads['4'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '4', true, 5, 108);
    await service.whenPublished();
    expect(decks()).toBe(2);
    expect(began(service)).toBe(108);

    pads['3'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '3', true, 5, 200);
    later();
    service.notePadChange('uno', 204, '3');
    await service.whenPublished();
    expect(decks()).toBe(3);
    expect(began(service)).toBe(204);
  });
});

describe('a pad that its board takes', () => {
  // pinMode(OUTPUT) on a pin that reads what its latch holds moves no level: no
  // edge tells of it, and the board drives the pad from there on.
  const D2_HIGH: Record<string, Pad> = { '2': { type: 'digital', v: 5 } };

  it('has the source that the deck still has of it where the board drives it, at once', async () => {
    // HIGH, made an input (its latch cleared, which moves no source) and driven
    // again, LOW, before the deck without it: the line stayed at the supply
    // until the next one.
    const { pads, service, fake, decks } = await mount({ ...D2_HIGH });
    delete pads['2'];
    void service.handleMcuEdge('uno', '2', false, 5, null, false, false);
    pads['2'] = { type: 'digital', v: 0 };
    void service.handlePadTaken('uno', '2', false, 5);
    // Its board's ADC waits for the answer, as for any edge.
    expect(edgeSolvePending('uno')).toBe(true);
    await service.whenPublished();
    expect(fake.calls.alterSource).toEqual([['V_uno_2', 0]]);
    expect(edgeSolvePending('uno')).toBe(false);
    // And the deck is the pads': nothing to build.
    await service.tick(true);
    expect(decks()).toBe(1);
  });

  it('is nothing when the source is at that level already', async () => {
    const { service, fake, snapshots } = await mount({ ...D2_HIGH });
    void service.handlePadTaken('uno', '2', true, 5);
    expect(edgeSolvePending('uno')).toBe(false);
    await sleep(60);
    await service.whenPublished();
    expect(fake.calls.alterSource).toEqual([]);
    expect(snapshots.length).toBe(1);
  });

  it('asks for its deck when it has no source, and its board waits for it', async () => {
    // It was the throttled request of the pin manager alone: a conversion that
    // came before it read the circuit without the pad.
    const { pads, service, fake, decks } = await mount({ ...D2_OUT });
    pads['3'] = { type: 'digital', v: 0 };
    void service.handlePadTaken('uno', '3', false, 5);
    expect(edgeSolvePending('uno')).toBe(true);
    await service.whenPublished();
    expect(edgeSolvePending('uno')).toBe(false);
    expect(decks()).toBe(2);
    expect(fake.calls.loadCircuit.at(-1)).toMatch(/V_uno_3 \S+ 0 DC 0/);
  });

  it('builds nothing for one that is let go of again before its turn: a scan', async () => {
    const { pads, service, decks, kept } = await mount({ ...D2_OUT });
    pads['3'] = { type: 'digital', v: 0 };
    void service.handlePadTaken('uno', '3', false, 5);
    delete pads['3'];
    await service.whenPublished();
    expect(decks()).toBe(1);
    expect(kept).toHaveBeenCalledTimes(1);
  });

  it('asks once for the takes of a scan until its turn, however many they are', async () => {
    const { pads, service, decks, kept } = await mount({ ...D2_OUT });
    for (let scan = 0; scan < 50; scan++) {
      pads['3'] = { type: 'digital', v: 0 };
      void service.handlePadTaken('uno', '3', false, 5, scan);
      delete pads['3'];
    }
    await service.whenPublished();
    expect(decks()).toBe(1);
    expect(kept).toHaveBeenCalledTimes(1);
  });

  /**
   * Runs `during` once while the next deck loads: as it is handed to the
   * solver (`loadCircuit`), or as its first solve starts. Its netlist is
   * built then, and its pads are not loaded.
   */
  const whileLoading = (
    fake: FakeSolverAdapter,
    at: 'loadCircuit' | 'solve',
    during: () => void,
  ) => {
    const real = (fake[at] as (...args: unknown[]) => Promise<unknown>).bind(fake);
    let ran = false;
    vi.spyOn(fake, at).mockImplementation(((...args: unknown[]) => {
      if (!ran) {
        ran = true;
        during();
      }
      return real(...args);
    }) as never);
  };

  it.each([
    ['handed to the solver, at the level its old source is at', 'loadCircuit', false],
    ['solved first, at the level its old source is at', 'solve', false],
    ['handed to the solver, at the other level', 'loadCircuit', true],
    ['solved first, at the other level', 'solve', true],
  ] as const)(
    'asks for a deck of its own when it is taken while the one without it is %s',
    async (_name, at, high) => {
      // D2 was let go of, and is taken again while the deck without it loads. A
      // pad's index is the loaded deck's until the new one's pads are loaded,
      // so the take found its old source: in place, and asked for nothing, or
      // at the other level, and moved a source that was about to leave. The
      // deck that loaded had no D2, and the one with it came at the pin
      // manager's throttled request, which no conversion waits for: a divider
      // that the pin pulls down read as without it, or settled.
      const { pads, service, fake, decks } = await mount({ ...D2_OUT });
      const volts = high ? 5 : 0;
      let waits = false;
      whileLoading(fake, at, () => {
        pads['2'] = { type: 'digital', v: volts };
        if (high) void service.handleMcuEdge('uno', '2', true, 5, 300);
        else void service.handlePadTaken('uno', '2', false, 5, 300);
        waits = edgeSolvePending('uno');
      });
      delete pads['2'];
      void service.tick(true);
      await service.whenPublished();
      await service.whenPublished();
      expect(waits).toBe(true);
      expect(decks()).toBe(3);
      expect(fake.calls.loadCircuit.at(-2)).not.toMatch(/V_uno_2 /);
      expect(fake.calls.loadCircuit.at(-1)).toMatch(new RegExp(`V_uno_2 \\S+ 0 DC ${volts}`));
      expect(edgeSolvePending('uno')).toBe(false);
      expect(began(service)).toBe(300);
    },
  );

  it('hears nothing new in a level that a solve put on it while the deck without it loads', async () => {
    // What the circuit does to a pad that is an input by now is no edge of the
    // board, with the source that is leaving as with none.
    const { pads, service, fake, decks, kept } = await mount({ ...D2_OUT });
    whileLoading(fake, 'solve', () => {
      void service.handleMcuEdge('uno', '2', true, 5, null, true, false);
    });
    delete pads['2'];
    void service.tick(true);
    await service.whenPublished();
    await service.whenPublished();
    expect(decks()).toBe(2);
    expect(kept).not.toHaveBeenCalled();
    expect(edgeSolvePending('uno')).toBe(false);
  });

  it('is answered in the turn of the deck that gives it its source, for what it did while that loaded', async () => {
    // D3 is made an output, LOW, and goes HIGH while the deck with its source
    // loads. That level was put back on the new deck's timeline and left to
    // the window, which closes some tens of milliseconds later, and the wait
    // of the board's ADC ended with the turn: a conversion 3 ms after the
    // edge read a circuit with the pin LOW.
    const { pads, service, fake, decks, snapshots } = await mount({ ...D2_OUT });
    whileLoading(fake, 'solve', () => {
      pads['3'] = { type: 'digital', v: 5 };
      void service.handleMcuEdge('uno', '3', true, 5, 300);
    });
    pads['3'] = { type: 'digital', v: 0 };
    void service.handlePadTaken('uno', '3', false, 5, 290);
    await service.whenPublished();
    await service.whenPublished();
    // No timer has run by now: the window of that level is still open.
    expect(service.debugState().windowOpen).toBe(true);
    expect(decks()).toBe(2);
    expect(edgeSolvePending('uno')).toBe(false);
    const told = fake.calls.alterSource.map(([name, volts]) => `${name.toLowerCase()} ${volts}`);
    expect(told).toContain('v_uno_3 5');
    expect(snapshots.length).toBe(3);
  });

  it.each([
    ['its own edge, which came after that of a pad that both decks have', true],
    ['the edge of a pad that both decks have, which came after its own', false],
  ])(
    'dates the state that it took while its deck loaded by the last edge: %s',
    async (_name, ownLast) => {
      // D2 has its source all along and D3 gets one with the deck that loads.
      // The edge of D3 was no edge of the timeline, and the answer to both
      // was dated by D2's: a charge that D3 began 5 ms after D2 moved was
      // read as 5 ms older.
      const { pads, service, fake, decks } = await mount({ ...D2_OUT }, 5);
      const edge = (pin: string, at: number) => {
        pads[pin] = { type: 'digital', v: 5 };
        void service.handleMcuEdge('uno', pin, true, 5, at);
      };
      let stamps: [number, number] = [0, 0];
      whileLoading(fake, 'solve', () => {
        edge(ownLast ? '2' : '3', 295);
        later();
        const from = performance.now();
        edge(ownLast ? '3' : '2', 300);
        stamps = [from, performance.now()];
      });
      pads['3'] = { type: 'digital', v: 0 };
      void service.handlePadTaken('uno', '3', false, 5, 290);
      await service.whenPublished();
      await service.whenPublished();
      expect(decks()).toBe(2);
      const { lastEdge } = service.debugState() as {
        lastEdge: { wallMs: number; guestMs: number | null };
      };
      expect(lastEdge.guestMs).toBe(300);
      // At its own time, not when the deck was loaded, a solve later.
      expect(lastEdge.wallMs).toBeGreaterThanOrEqual(stamps[0]);
      expect(lastEdge.wallMs).toBeLessThanOrEqual(stamps[1]);
    },
  );

  it.each([
    [
      'the pad that charges, though one that reaches no part that stores moved after it',
      WITH_CAPACITOR,
      '2',
      ['3', '2'],
      300,
    ],
    ['the pad that charges, which moved last', WITH_CAPACITOR, '2', ['2', '3'], 318],
    ['the last of two that reach no part that stores', CANVAS, '2', ['3', '2'], 318],
    ['the last of two that both charge', WITH_TWO_CAPACITORS, '4', ['3', '4'], 318],
    [
      'the last of two that both charge, the other way round',
      WITH_TWO_CAPACITORS,
      '4',
      ['4', '3'],
      318,
    ],
  ] as const)(
    'begins the answer of its turn at the edge of %s',
    async (_name, canvas, other, order, from) => {
      // D3 gets its source with the deck that loads and goes HIGH while it
      // loads; another pin, which both decks have, goes HIGH 18 ms of the
      // board before or after. With a capacitor on D3 and only a resistor on
      // the other, D3's edge is where the charge began, and the answer was
      // dated by the last edge, whoever's: the pin that only lights an LED
      // took 18 ms off the charge.
      const { pads, service, fake, decks } = await mount(
        { [other]: { type: 'digital', v: 0 } },
        5,
        canvas,
      );
      const edge = (pin: string, at: number) => {
        pads[pin] = { type: 'digital', v: 5 };
        void service.handleMcuEdge('uno', pin, true, 5, at);
      };
      whileLoading(fake, 'solve', () => {
        edge(order[0], 300);
        later();
        edge(order[1], 318);
      });
      pads['3'] = { type: 'digital', v: 0 };
      void service.handlePadTaken('uno', '3', false, 5, 290);
      await service.whenPublished();
      await service.whenPublished();
      expect(decks()).toBe(2);
      expect(answeredFrom(service)).toBe(from);
    },
  );

  it('begins it at the edge of the pad that changed, when one that charges moved and went back meanwhile', async () => {
    // D3, on the capacitor, has its source in both decks: it goes HIGH and
    // LOW again while the deck with D4 loads, and D2 goes HIGH after it. The
    // deck read D3 LOW and that is where it is: nothing of it is owed.
    const { pads, service, fake, decks } = await mount(
      { ...D2_OUT, '3': { type: 'digital', v: 0 } },
      5,
      WITH_CAPACITOR,
    );
    const edge = (pin: string, high: boolean, at: number) => {
      pads[pin] = { type: 'digital', v: high ? 5 : 0 };
      void service.handleMcuEdge('uno', pin, high, 5, at);
    };
    whileLoading(fake, 'solve', () => {
      edge('3', true, 300);
      later();
      edge('3', false, 305);
      later();
      edge('2', true, 318);
    });
    pads['4'] = { type: 'digital', v: 0 };
    void service.handlePadTaken('uno', '4', false, 5, 290);
    await service.whenPublished();
    await service.whenPublished();
    expect(decks()).toBe(2);
    expect(answeredFrom(service)).toBe(318);
  });

  /** The pads of the deck with `pin` are loaded: an edge from here on is one of its timeline. */
  const loaded = (service: CircuitSimulationService, pin: string) =>
    vi.waitFor(
      () =>
        expect(
          (service.debugState().padSources as string[]).map((source) => source.toLowerCase()),
        ).toContain(`v_uno_${pin}`),
      { timeout: 5000, interval: 1 },
    );

  it('begins it there when the other pad moves after the deck is loaded, with the turn still running', async () => {
    // D4 dims a load, so the deck publishes the HIGH and the LOW of its duty
    // after its pads are loaded: three solves of 25 ms. D3 went HIGH while
    // the deck loaded, and D2 goes HIGH in those solves: an edge of the new
    // timeline, which was the last edge when the turn answered.
    const { pads, service, fake, decks } = await mount(
      { ...D2_OUT, '4': { type: 'pwm', duty: 0.5 } },
      25,
      WITH_CAPACITOR,
    );
    whileLoading(fake, 'solve', () => {
      pads['3'] = { type: 'digital', v: 5 };
      void service.handleMcuEdge('uno', '3', true, 5, 300);
    });
    pads['3'] = { type: 'digital', v: 0 };
    void service.handlePadTaken('uno', '3', false, 5, 290);
    await loaded(service, '3');
    expect(service.debugState().rebuilding).toBe(true);
    pads['2'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '2', true, 5, 318);
    await service.whenPublished();
    await service.whenPublished();
    expect(decks()).toBe(2);
    expect(answeredFrom(service)).toBe(300);
  });

  it('begins it at the edge of a pad that charges which came after the deck was loaded, too', async () => {
    // The other way round: D3, on the capacitor, has its source all along,
    // and D2 gets one with the deck that loads. D3 goes HIGH after the pads
    // are loaded, and D2 moves once more after that.
    const { pads, service, fake, decks } = await mount(
      { '3': { type: 'digital', v: 0 }, '4': { type: 'pwm', duty: 0.5 } },
      25,
      WITH_CAPACITOR,
    );
    whileLoading(fake, 'solve', () => {
      pads['2'] = { type: 'digital', v: 5 };
      void service.handleMcuEdge('uno', '2', true, 5, 300);
    });
    pads['2'] = { type: 'digital', v: 0 };
    void service.handlePadTaken('uno', '2', false, 5, 290);
    await loaded(service, '2');
    expect(service.debugState().rebuilding).toBe(true);
    pads['3'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '3', true, 5, 318);
    later();
    pads['2'] = { type: 'digital', v: 0 };
    void service.handleMcuEdge('uno', '2', false, 5, 325);
    await service.whenPublished();
    await service.whenPublished();
    expect(decks()).toBe(2);
    expect(answeredFrom(service)).toBe(318);
  });

  /** An Uno whose D3 charges 100 uF through 10 k, with a resistor to ground on D2 and on D4. */
  const CHARGING = {
    components: [
      { id: 'r2', metadataId: 'resistor', properties: { value: '1k' } },
      { id: 'r4', metadataId: 'resistor', properties: { value: '1k' } },
      { id: 'r3', metadataId: 'resistor', properties: { value: '10000' } },
      { id: 'c3', metadataId: 'capacitor', properties: { value: '100u' } },
    ],
    wires: [
      wire('a2', '2', 'r2'),
      toGround('b2', 'r2'),
      wire('a4', '4', 'r4'),
      toGround('b4', 'r4'),
      wire('a3', '3', 'r3'),
      {
        id: 'm3',
        start: { componentId: 'r3', pinName: '2' },
        end: { componentId: 'c3', pinName: '1' },
      },
      toGround('b3', 'c3'),
    ],
    boards: [{ id: 'uno', boardKind: 'arduino-uno' }],
  };

  /** The service over CHARGING with the real solver, once its first deck is published. */
  const onRealSolver = async (pads: Record<string, Pad>) => {
    __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
    const snapshots: ElectricalSnapshot[] = [];
    const service = new CircuitSimulationService(
      { getState: () => CHARGING, subscribe: () => () => {} },
      { publish: (snapshot) => void snapshots.push(snapshot) },
      getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
      { collectBoardPinStates: () => ({ ...pads }) },
    );
    services.push(service);
    ends.push(service.start());
    await vi.waitFor(() => expect(snapshots.length).toBeGreaterThanOrEqual(1), {
      timeout: 20_000,
      interval: 5,
    });
    await service.whenPublished();
    return service;
  };

  /** Where the step that the service follows began, on each board's clock. */
  const stepBegan = (service: CircuitSimulationService) =>
    (service.debugState().step as { oneShot?: { guestMs?: Record<string, number> } } | null)
      ?.oneShot?.guestMs;

  it.each([
    ['with no other pad', {}],
    ['with a pad that dims a load beside them', { '4': { type: 'pwm', duty: 0.5 } }],
  ] as const)(
    'runs the step of that answer from the edge of the pad that charges, on the real solver, %s',
    async (_name, dimmed) => {
      // The step that the turn's answer runs is the curve that the board's
      // ADC reads: it begins where the charge did, at D3's edge. A deck with
      // a pad that dims a load runs it through the states of its duty
      // (pwmStepFrom).
      const pads: Record<string, Pad> = { ...D2_OUT, ...dimmed };
      const service = await onRealSolver(pads);

      const solver = NgSpiceNodeAdapter.prototype;
      const solve = solver.solve;
      let ran = false;
      const spy = vi.spyOn(solver, 'solve').mockImplementation(function (
        this: NgSpiceNodeAdapter,
        ...args
      ) {
        if (!ran) {
          ran = true;
          pads['3'] = { type: 'digital', v: 5 };
          void service.handleMcuEdge('uno', '3', true, 5, 300);
          later();
          pads['2'] = { type: 'digital', v: 5 };
          void service.handleMcuEdge('uno', '2', true, 5, 318);
        }
        return solve.apply(this, args);
      });
      try {
        pads['3'] = { type: 'digital', v: 0 };
        void service.handlePadTaken('uno', '3', false, 5, 290);
        await service.whenPublished();
        await service.whenPublished();
      } finally {
        spy.mockRestore();
      }
      expect(ran).toBe(true);
      expect(stepBegan(service)).toEqual({ uno: 300 });
    },
    60_000,
  );

  it.each([
    ['in a run of edges that went on over the rebuild', true],
    ['with no run', false],
  ] as const)(
    'begins the answer of a pad that charges and moved as the answer of the turn was solved at its edge, on the real solver, %s',
    async (_name, run) => {
      // D4 is taken, and D2 goes HIGH while its deck loads: the turn ends
      // by answering that. Each of its solves takes longer than a window
      // lasts, and D3 goes HIGH in the last one, with the pads read and no
      // window open. D2 goes LOW again after it, and was the last edge when
      // the state with D3 HIGH was solved first: by the answer of an edge,
      // behind the turn, or by a window. The charge of D3 was counted from
      // there.
      const pads: Record<string, Pad> = { ...D2_OUT, '3': { type: 'digital', v: 0 } };
      const service = await onRealSolver(pads);
      const edge = (pin: string, high: boolean, guestMs: number) => {
        pads[pin] = { type: 'digital', v: high ? 5 : 0 };
        void service.handleMcuEdge('uno', pin, high, 5, guestMs);
      };
      if (run) {
        edge('2', true, 200);
        later();
        edge('2', false, 201);
        await vi.waitFor(() => expect(service.debugState().streaming).toBe(true), {
          timeout: 20_000,
          interval: 1,
        });
      }
      const solver = NgSpiceNodeAdapter.prototype;
      const solve = solver.solve;
      let slow = true;
      let ran = false;
      const spy = vi.spyOn(solver, 'solve').mockImplementation(async function (
        this: NgSpiceNodeAdapter,
        ...args
      ) {
        if (!ran) {
          ran = true;
          edge('2', true, 285);
        }
        if (slow) await sleep(120);
        return solve.apply(this, args);
      });
      try {
        pads['4'] = { type: 'digital', v: 0 };
        void service.handlePadTaken('uno', '4', false, 5, 280);
        // The turn has read the pads for its answer, and no window is open.
        await vi.waitFor(
          () => {
            const { trace, windowOpen } = service.debugState();
            expect((trace as Array<{ answered?: number }>).some((note) => note.answered)).toBe(
              true,
            );
            expect(windowOpen).toBe(false);
          },
          { timeout: 20_000, interval: 1 },
        );
        const { rebuilding, streaming } = service.debugState();
        expect([rebuilding, streaming]).toEqual([true, run]);
        edge('3', true, 300);
        later();
        edge('2', false, 318);
        slow = false;
        await service.whenPublished();
        await service.whenPublished();
      } finally {
        spy.mockRestore();
      }
      expect(stepBegan(service)).toEqual({ uno: 300 });
    },
    60_000,
  );

  it('a window that closed before the pads were answered again gives the state that was answered as the one the pads hold', async () => {
    // D4 dims a load: the deck publishes the states of its duty after its
    // pads are loaded, three solves of 100 ms, nine times what a window
    // lasts. D3 goes HIGH then: it opens a window and has an answer of its
    // own, which waits behind the turn. The window closes, and D2 goes HIGH,
    // with the turn still running. When the answer of D3's edge had its
    // turn, it answered both, and the window, after it, published the pads
    // as they were when it closed, with D2 LOW: over a newer answer, whose
    // step it ended.
    const { pads, service, fake, vectors, snapshots, decks } = await mount(
      { ...D2_OUT, '4': { type: 'pwm', duty: 0.5 } },
      100,
    );
    // The net of D2 reads what its source was told last: the level of D2 in
    // the state that a publish gives as the one the pads hold.
    const net = snapshots[0]!.pinNetMap.get('uno:2')!;
    fake.onAlter = (name, volts) => {
      if (name.toLowerCase() === 'v_uno_2') vectors[`v(${net.toLowerCase()})`] = volts;
    };
    pads['3'] = { type: 'digital', v: 0 };
    void service.handlePadTaken('uno', '3', false, 5, 290);
    await loaded(service, '3');
    pads['3'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '3', true, 5, 300);
    expect(service.debugState().windowOpen).toBe(true);
    await vi.waitFor(() => expect(service.debugState().windowOpen).toBe(false), {
      timeout: 2000,
      interval: 1,
    });
    // The turn of the rebuild is not over: the window waits behind it.
    expect(service.debugState().rebuilding).toBe(true);
    pads['2'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '2', true, 5, 340);
    await vi.waitFor(() => expect(service.debugState().windowOpen).toBe(false), {
      timeout: 2000,
      interval: 1,
    });
    await service.whenPublished();
    await service.whenPublished();
    expect(decks()).toBe(2);
    // Once D2 is published HIGH, it is not published LOW again.
    const d2 = snapshots.map((snapshot) => snapshot.nodeVoltages[net] ?? 0);
    expect(d2).toContain(5);
    expect(d2.slice(d2.indexOf(5))).not.toContain(0);
    // The window is published all the same, with the time that the pads
    // spent as it found them, D3 HIGH and D2 LOW: a window that is dropped
    // does not say whether a run of edges goes on.
    const own = snapshots.filter((snapshot) =>
      snapshot.window?.states.some(
        (state) => state.weight > 0 && state.levels.v_uno_3 === 5 && state.levels.v_uno_2 === 0,
      ),
    );
    expect(own.length).toBe(1);
    expect(own[0]!.nodeVoltages[net]).toBe(5);
  });

  it('a window that closed before the pads were answered again, on the state that was answered, publishes it', async () => {
    // The same, with no edge of D2: the answer of D3's edge, given after the
    // window closed, is of the state that the window closed on.
    const { pads, service, snapshots, decks } = await mount(
      { ...D2_OUT, '4': { type: 'pwm', duty: 0.5 } },
      100,
    );
    pads['3'] = { type: 'digital', v: 0 };
    void service.handlePadTaken('uno', '3', false, 5, 290);
    await loaded(service, '3');
    pads['3'] = { type: 'digital', v: 5 };
    void service.handleMcuEdge('uno', '3', true, 5, 300);
    await vi.waitFor(() => expect(service.debugState().windowOpen).toBe(false), {
      timeout: 2000,
      interval: 1,
    });
    expect(service.debugState().rebuilding).toBe(true);
    await service.whenPublished();
    await service.whenPublished();
    expect(decks()).toBe(2);
    // The first deck, then the one with D3, the answer that ends its turn,
    // the answer of D3's edge, and the window.
    expect(snapshots.length).toBe(5);
  });

  it('is answered in that turn though the window of its level closed before the turn ended', async () => {
    // D4 dims a load, and a deck with such a pad publishes the HIGH and the
    // LOW of its duty: three solves after its pads are loaded, longer than a
    // window lasts with a solver that takes 25 ms. The window of the level
    // that D3 took meanwhile closes in that time, and nothing was pending as
    // the turn ended: the wait of the board's ADC ended on the circuit with
    // D3 LOW, and the window published the HIGH after it.
    const { pads, service, fake, decks } = await mount(
      { ...D2_OUT, '4': { type: 'pwm', duty: 0.5 } },
      25,
    );
    whileLoading(fake, 'solve', () => {
      pads['3'] = { type: 'digital', v: 5 };
      void service.handleMcuEdge('uno', '3', true, 5, 300);
    });
    pads['3'] = { type: 'digital', v: 0 };
    void service.handlePadTaken('uno', '3', false, 5, 290);
    // As the wait of the board's ADC ends: what the solver was told, and the window.
    let waited: { told: string[]; windowOpen: unknown; pending: unknown } | null = null;
    whenEdgeSolvesSettle('uno', 5000, () => {
      const { windowOpen, pendingEdges } = service.debugState();
      waited = {
        told: fake.calls.alterSource.map(([name, volts]) => `${name.toLowerCase()} ${volts}`),
        windowOpen,
        pending: pendingEdges,
      };
    });
    await vi.waitFor(() => expect(waited).not.toBeNull(), { timeout: 5000, interval: 5 });
    expect(decks()).toBe(2);
    expect(waited!.windowOpen).toBe(false);
    expect(waited!.pending).toBe(0);
    expect(waited!.told).toContain('v_uno_3 5');
  });

  it('asks for nothing when the deck that loads has the pad as the one before did', async () => {
    // D3 is taken, and D2, which both decks have, moves while the one with D3
    // loads: its level goes back on the new timeline, and there is no turn
    // after that one.
    const { pads, service, fake, decks, kept } = await mount({ ...D2_OUT });
    whileLoading(fake, 'solve', () => {
      pads['2'] = { type: 'digital', v: 5 };
      void service.handleMcuEdge('uno', '2', true, 5, 300);
    });
    pads['3'] = { type: 'digital', v: 0 };
    void service.handlePadTaken('uno', '3', false, 5, 290);
    await service.whenPublished();
    await service.whenPublished();
    await sleep(60);
    await service.whenPublished();
    expect(decks()).toBe(2);
    expect(kept).not.toHaveBeenCalled();
    expect(service.debugState().currentLevels).toEqual([5, 0]);
  });

  it('dates its deck: the state begins at the take', async () => {
    const { pads, service, decks } = await mount({ ...D2_OUT }, 0, WITH_CAPACITOR);
    pads['3'] = { type: 'digital', v: 5 };
    void service.handlePadTaken('uno', '3', true, 5, 250);
    await service.whenPublished();
    expect(decks()).toBe(2);
    expect(began(service)).toBe(250);
  });
});

describe('the level of a pad that its board does not drive', () => {
  // pinMode(INPUT) on a pin that was HIGH clears its latch as well, and the pin
  // manager tells that level to who listens. The deck has the source of the pad
  // until it is built again.
  const D2_HIGH: Record<string, Pad> = { '2': { type: 'digital', v: 5 } };

  it('moves no source that the deck still has of the pad, and begins nothing', async () => {
    const { pads, service, fake, decks } = await mount({ ...D2_HIGH });
    delete pads['2'];
    void service.handleMcuEdge('uno', '2', false, 5, null, false, false);
    expect(edgeSolvePending('uno')).toBe(false);
    await sleep(60);
    await service.whenPublished();
    expect(fake.calls.alterSource).toEqual([]);
    expect(decks()).toBe(1);
    // The deck without the pad is the one its release asks for.
    await service.tick(true);
    expect(decks()).toBe(2);
    expect(fake.calls.loadCircuit.at(-1)).not.toMatch(/V_uno_2 /);
  });

  it('moves it while the board drives the pad', async () => {
    const { service, fake, edge } = await mount({ ...D2_HIGH });
    edge('2', false);
    await service.whenPublished();
    expect(fake.calls.alterSource).toEqual([['V_uno_2', 0]]);
  });

  it('moves it to the level that a solve put on the pad', async () => {
    const { pads, service, fake } = await mount({ ...D2_HIGH });
    delete pads['2'];
    void service.handleMcuEdge('uno', '2', false, 5, null, true, false);
    await service.whenPublished();
    expect(fake.calls.alterSource).toEqual([['V_uno_2', 0]]);
  });

  it('asks for the deck with its pull, which came on with that level', async () => {
    // The seed of a pull-up that came on (pinMode(INPUT_PULLUP)) is such a level,
    // and the board's ADC waits for the deck that has the pull.
    const { pads, service, decks, fake } = await mount({ ...D2_HIGH });
    pads['3'] = { type: 'input', pull: 1 };
    void service.handleMcuEdge('uno', '3', true, 5, null, false, false);
    expect(edgeSolvePending('uno')).toBe(true);
    await service.whenPublished();
    expect(decks()).toBe(2);
    expect(fake.calls.loadCircuit.at(-1)).toMatch(/R_pull_uno_3 /);
  });
});

describe('the window of the pads', () => {
  /** The states of the widest window published after `from`. */
  const states = (snapshots: ElectricalSnapshot[], from: number) =>
    Math.max(0, ...snapshots.slice(from).map((s) => s.window?.states.length ?? 0));

  it('goes on over a kept deck: both levels of a pad that blinks have their share', async () => {
    const { service, snapshots, edge, decks } = await mount({ ...D2_OUT });
    edge('2', true);
    await service.whenPublished();
    const from = snapshots.length;
    await sleep(8);
    edge('2', false);
    await sleep(8);
    await service.tick(true); // a column of the matrix beside it, taken and let go of
    edge('2', true);
    await sleep(60);
    await service.whenPublished();
    expect(decks()).toBe(1);
    expect(states(snapshots, from)).toBe(2);
  });

  it('starts anew at a rebuild, which publishes the one state the pads are in', async () => {
    const { service, snapshots, edge, decks } = await mount({ ...D2_OUT });
    edge('2', true);
    await service.whenPublished();
    const from = snapshots.length;
    await sleep(8);
    edge('2', false);
    await sleep(8);
    await service.tick();
    await sleep(60);
    await service.whenPublished();
    expect(decks()).toBe(2);
    expect(states(snapshots, from)).toBeLessThan(2);
  });

  it('ends its run of edges at a rebuild: the next edge is answered at once', async () => {
    // D2 pulses, and the window of the pulse says that another follows: until
    // that one is published no edge is answered by itself. It closes while
    // the deck that D3 asked for loads, and a window of the timeline before
    // is dropped: nothing said that the run was over, and the next edge of a
    // pin that stays an output, which a conversion 3 ms later has to wait
    // for, got no answer.
    const { pads, service, fake, edge, decks } = await mount({ ...D2_OUT });
    // The solver takes longer over the deck with D3 than a window lasts.
    const solve = fake.solve.bind(fake);
    let slow = false;
    vi.spyOn(fake, 'solve').mockImplementation(async (...args) => {
      if (slow) {
        slow = false;
        await sleep(120);
      }
      return solve(...args);
    });
    edge('2', true);
    later();
    edge('2', false);
    await vi.waitFor(() => expect(service.debugState().streaming).toBe(true), {
      timeout: 2000,
      interval: 1,
    });
    // The window that follows is open, and the take comes before it closes.
    expect(service.debugState().windowOpen).toBe(true);
    slow = true;
    pads['3'] = { type: 'digital', v: 0 };
    void service.handlePadTaken('uno', '3', false, 5);
    await vi.waitFor(() => expect(decks()).toBe(2), { timeout: 2000, interval: 1 });
    await service.whenPublished();
    expect(service.debugState().windowOpen).toBe(false);
    expect(edgeSolvePending('uno')).toBe(false);

    edge('2', true);
    expect(edgeSolvePending('uno')).toBe(true);
    await service.whenPublished();
    expect(edgeSolvePending('uno')).toBe(false);
  });

  /** Until nothing is left of a run of edges: no window open, nothing queued, no run. */
  const settled = async (service: CircuitSimulationService) => {
    await vi.waitFor(
      () => {
        const state = service.debugState();
        expect(state.windowOpen || state.busy || state.streaming).toBe(false);
      },
      { timeout: 3000, interval: 2 },
    );
    await service.whenPublished();
  };

  it.each([
    [
      'goes on over a rebuild when a pad moved while its deck loaded: the edge that follows has no answer of its own',
      true,
      true,
      // The deck, and the answer that ends its turn.
      2,
    ],
    [
      'that goes on over a rebuild ends by itself when no edge follows',
      true,
      false,
      // The deck.
      1,
    ],
    [
      'does not start at a rebuild: with none before it, the edge that follows is answered at once',
      false,
      true,
      // The deck, the answer that ends its turn, the answer to the pulse
      // that came while it loaded, and the answer to the edge that follows.
      4,
    ],
  ] as const)('a run of edges %s', async (_name, run, follows, alone) => {
    const { pads, service, fake, snapshots, edge, decks, after } = await mount({ ...D2_OUT });
    // The deck with D3 takes longer to solve than a window lasts, and D2
    // pulses as its solve starts: the pads are as the deck found them, and
    // no window is left open when they are loaded.
    const solve = fake.solve.bind(fake);
    let loading = false;
    vi.spyOn(fake, 'solve').mockImplementation(async (...args) => {
      if (loading) {
        loading = false;
        edge('2', true);
        later();
        edge('2', false);
        await sleep(120);
      }
      return solve(...args);
    });
    if (run) {
      edge('2', true);
      later();
      edge('2', false);
      await vi.waitFor(() => expect(service.debugState().streaming).toBe(true), {
        timeout: 2000,
        interval: 1,
      });
    }
    const from = snapshots.length;
    loading = true;
    if (follows) {
      // The first edge after the deck: as it is published.
      after.published = () => {
        after.published = undefined;
        edge('2', true);
      };
    }
    pads['3'] = { type: 'digital', v: 0 };
    void service.handlePadTaken('uno', '3', false, 5);
    await vi.waitFor(() => expect(decks()).toBe(2), { timeout: 2000, interval: 1 });
    await settled(service);
    // The publishes of one state of the pads, outside any window.
    expect(snapshots.slice(from).filter((snapshot) => !snapshot.window).length).toBe(alone);
    // And the run is over: the next edge is answered at once.
    expect(edgeSolvePending('uno')).toBe(false);
    edge('2', !follows);
    expect(edgeSolvePending('uno')).toBe(true);
    await service.whenPublished();
    expect(edgeSolvePending('uno')).toBe(false);
  });

  /**
   * D2 pulses: a run. D4 is taken, and `loading` goes HIGH as the solve of
   * its deck starts, so the run goes on over it and the turn ends by
   * answering that level. Each of the first `slow` solves of the turn takes
   * longer than a window lasts: the deck, its step, the answer. Resolves in
   * the answer's, with the pads read for it and no window open.
   */
  const inTheAnswerOfATurn = async (slow: number, loading = '2') => {
    const bench = await mount({ ...D2_OUT, '3': { type: 'digital', v: 0 } }, 0, WITH_CAPACITOR);
    const { pads, service, fake, snapshots, edge } = bench;
    const solve = fake.solve.bind(fake);
    let left = 0;
    vi.spyOn(fake, 'solve').mockImplementation(async (...args) => {
      if (left > 0) {
        if (left === slow) edge(loading, true);
        left--;
        await sleep(120);
      }
      return solve(...args);
    });
    edge('2', true);
    later();
    edge('2', false);
    await vi.waitFor(() => expect(service.debugState().streaming).toBe(true), {
      timeout: 2000,
      interval: 1,
    });
    const from = snapshots.length;
    left = slow;
    pads['4'] = { type: 'digital', v: 0 };
    void service.handlePadTaken('uno', '4', false, 5);
    await answers(service, 1);
    const { rebuilding, streaming, windowOpen } = service.debugState();
    expect([rebuilding, streaming, windowOpen]).toEqual([true, true, false]);
    /** The publishes of one state of the pads, outside any window, since the take. */
    const alone = () => snapshots.slice(from).filter((snapshot) => !snapshot.window).length;
    return { ...bench, alone };
  };

  /** Until the turn of a rebuild has read the pads for its `count`th answer, with no window open. */
  const answers = (service: CircuitSimulationService, count: number) =>
    vi.waitFor(
      () => {
        const { trace, windowOpen } = service.debugState();
        const notes = (trace as Array<{ answered?: number }>).filter((note) => note.answered);
        expect(notes.length).toBe(count);
        expect(windowOpen).toBe(false);
      },
      { timeout: 2000, interval: 1 },
    );

  it.each([
    [
      'answers a pad that charges and moved in it',
      '2',
      [['3', true]],
      // The deck, the answer that ends its turn, and the one of that edge.
      3,
    ],
    [
      'answers such a pad when it moved with a window open, too',
      '2',
      [
        ['4', true],
        ['3', true],
      ],
      3,
    ],
    [
      'leaves a pad that reaches no such part to its window, as any edge of a run',
      '2',
      [['4', true]],
      // The deck, and the answer that ends its turn.
      2,
    ],
    [
      'leaves it there too when that answer began at the edge of a pad that charges',
      '3',
      [['4', true]],
      2,
    ],
    [
      'has nothing to add for a pad that charges and is back where that answer found it',
      '2',
      [
        ['3', true],
        ['3', false],
      ],
      2,
    ],
  ] as const)(
    'the turn of a rebuild that a run went on over, as its answer is solved, %s',
    async (_name, loading, edges, answered) => {
      // The turn has read the pads, and a run answers no edge by itself: for
      // D3, on a capacitor, the wait of the board's ADC ended with the turn,
      // on the circuit with D3 LOW.
      const { service, fake, edge, decks, alone } = await inTheAnswerOfATurn(3, loading);
      for (const [pin, high] of edges) {
        later();
        edge(pin, high);
      }
      // As the wait of the board's ADC ends: what the solver was told.
      let told: string[] | null = null;
      whenEdgeSolvesSettle('uno', 5000, () => {
        told = fake.calls.alterSource.map(([name, volts]) => `${name.toLowerCase()} ${volts}`);
      });
      await vi.waitFor(() => expect(told).not.toBeNull(), { timeout: 5000, interval: 5 });
      expect(decks()).toBe(2);
      if (answered === 3) expect(told).toContain('v_uno_3 5');
      await settled(service);
      expect(alone()).toBe(answered);
    },
  );

  it('the turn of a rebuild answers such a pad once: what it does as that answer is solved is left to its window', async () => {
    const { service, edge, decks, alone } = await inTheAnswerOfATurn(4);
    edge('3', true);
    await answers(service, 2);
    edge('3', false);
    await settled(service);
    expect(decks()).toBe(2);
    expect(alone()).toBe(3);
  });

  /** An Uno with a resistor to ground on D3, on D12 and on each pin of a counter, D4 to D6. */
  const BITS = ['4', '5', '6'];
  const COUNTER = {
    ...CANVAS,
    components: ['3', '12', ...BITS].map((pin) => ({
      id: `r${pin}`,
      metadataId: 'resistor',
      properties: { value: '1k' },
    })),
    wires: ['3', '12', ...BITS].flatMap((pin) => [
      wire(`a${pin}`, pin, `r${pin}`),
      toGround(`b${pin}`, `r${pin}`),
    ]),
  };

  it('is a run again once another pad was taken, behind a solver that takes longer than a window', async () => {
    // D12 dims a load, so each state of the pads is three solves of 25 ms,
    // and D4 to D6 count, one count every 20 ms. D3 is made an output: its
    // deck knows no state of the pads yet, and the answer to an edge is
    // given after the window of that edge has closed. Such a window was
    // dropped, and it is the window that says that a run of edges goes on:
    // every edge that opened one was answered by itself from there on, each
    // answer later than its window, and no window was published again.
    const pads: Record<string, Pad> = {
      '12': { type: 'pwm', duty: 0.5 },
      ...Object.fromEntries(BITS.map((pin) => [pin, { type: 'digital', v: 0 }])),
    };
    const { service, snapshots, edge, decks } = await mount(pads, 25, COUNTER);
    let count = 0;
    /** Counts for `ms`; whether the edges were a run, after each count. */
    const counting = async (ms: number) => {
      const runs: boolean[] = [];
      const until = performance.now() + ms;
      while (performance.now() < until) {
        count++;
        BITS.forEach((pin, bit) => {
          const high = ((count >> bit) & 1) === 1;
          if ((pads[pin] as { v: number }).v !== (high ? 5 : 0)) edge(pin, high);
        });
        await sleep(20);
        runs.push(service.debugState().streaming === true);
      }
      return runs;
    };
    await counting(150);
    pads['3'] = { type: 'digital', v: 0 };
    void service.handlePadTaken('uno', '3', false, 5);
    const from = snapshots.length;
    // A run after every count, where it was one after 2, 3 and 9 counts of
    // 23 with such windows dropped. More than half is asked: a count that
    // comes late on a loaded machine leaves a window with no edge in it, and
    // the run ends there until the next.
    const runs = await counting(450);
    expect(runs.filter(Boolean).length).toBeGreaterThan(runs.length / 2);
    await service.whenPublished();
    expect(decks()).toBe(2);
    // The windows that were published since, each with more than one count in it.
    const counts = (snapshot: ElectricalSnapshot) =>
      new Set(
        snapshot.window?.states.map((state) =>
          BITS.map((pin) => state.levels[`v_uno_${pin}`]).join(),
        ),
      ).size;
    expect(
      snapshots.slice(from).filter((snapshot) => counts(snapshot) > 1).length,
    ).toBeGreaterThanOrEqual(4);
  });

  it('gives the state that it closed on as the one the pads hold when they were answered before it closed', async () => {
    const { service, fake, vectors, snapshots, edge } = await mount({
      ...D2_OUT,
      '3': { type: 'digital', v: 0 },
    });
    // The net of D3 reads what its source was told last.
    const net = snapshots[0]!.pinNetMap.get('uno:3')!;
    fake.onAlter = (name, volts) => {
      if (name.toLowerCase() === 'v_uno_3') vectors[`v(${net.toLowerCase()})`] = volts;
    };
    // D2 opens a window and is answered at once; D3 goes HIGH in that window,
    // and has no answer of its own.
    edge('2', true);
    await service.whenPublished();
    expect(snapshots.length).toBe(2);
    expect(service.debugState().windowOpen).toBe(true);
    edge('3', true);
    await vi.waitFor(() => expect(snapshots.length).toBe(3), { timeout: 2000, interval: 1 });
    expect(snapshots[2]!.window?.states.length).toBe(2);
    expect(snapshots[2]!.nodeVoltages[net]).toBe(5);
  });
});
