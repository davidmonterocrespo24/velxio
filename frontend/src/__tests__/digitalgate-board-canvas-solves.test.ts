/**
 * A canvas with a board is solved by ngspice whatever logic parts it holds.
 *
 * The circuit service leaves an all-digital canvas to the digital gate
 * engine (isAllDigital). With a flip-flop on it, that test also takes the
 * parts a bench circuit is built from: fixed-value resistors, 74HC packages,
 * a breadboard, the bench supply. Those are exactly what a board's circuit is
 * built from too, and there the netlist is where the board's pins meet them:
 * a 74HC00 beside an Arduino has no other model, and the engine's network
 * knows no board pin. So the bench parts count on a canvas with no board
 * only, and a board canvas that holds them keeps its solve.
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  CircuitSimulationService,
  type MixedModeSchedulerPort,
  type SimulatorStorePort,
} from '../simulation/spice/CircuitSimulationService';
import {
  getMixedModeScheduler,
  __resetMixedModeScheduler,
  __setSchedulerSolverFactoryForTests,
} from '../simulation/spice/MixedModeScheduler';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import { createElectricalStorePort } from '../simulation/spice/start';
import { useElectricalStore } from '../store/useElectricalStore';
import type { PinSourceState } from '../simulation/spice/types';

const W = (id: string, a: [string, string], b: [string, string]) => ({
  id,
  start: { componentId: a[0], pinName: a[1] },
  end: { componentId: b[0], pinName: b[1] },
});

/** Pin 13 -> 220 ohm -> LED -> GND, beside a D flip-flop and a 74HC00 on the same board. */
const canvas = {
  components: [
    { id: 'r', metadataId: 'resistor-220', properties: {} },
    { id: 'led', metadataId: 'led', properties: { color: 'red' } },
    { id: 'ff', metadataId: 'flip-flop-d', properties: {} },
    { id: 'u1', metadataId: 'ic-74hc00', properties: {} },
  ],
  wires: [
    W('w1', ['uno', '13'], ['r', '1']),
    W('w2', ['r', '2'], ['led', 'A']),
    W('w3', ['led', 'C'], ['uno', 'GND.1']),
    W('w4', ['uno', '12'], ['u1', '1A']),
    W('w5', ['u1', '1Y'], ['ff', 'D']),
  ],
};

const services: CircuitSimulationService[] = [];
afterEach(() => {
  for (const s of services.splice(0)) s.stop();
  __resetMixedModeScheduler();
  useElectricalStore.getState().reset();
});

async function tick(boards: Array<{ id: string; boardKind: string }>, pins: Record<string, PinSourceState>) {
  __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
  const svc = new CircuitSimulationService(
    {
      getState: () => ({ ...canvas, boards: boards.map((b) => ({ ...b, running: true })) }),
      subscribe: () => () => {},
    } as SimulatorStorePort,
    createElectricalStorePort(),
    getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
    { collectBoardPinStates: () => pins },
  );
  services.push(svc);
  await svc.tick();
  return useElectricalStore.getState();
}

describe('the circuit service and a canvas that holds a flip-flop and bench parts', () => {
  it('with a board: ngspice solves it, and the LED on pin 13 carries its current', { timeout: 60_000 }, async () => {
    const s = await tick([{ id: 'uno', boardKind: 'arduino-uno' }], { '13': { type: 'digital', v: 5 } });
    expect(s.pinNetMap.size).toBeGreaterThan(0);
    // The LED conducts: milliamperes through it, where a canvas left to the
    // digital engine has no current at all.
    expect(Math.abs(s.branchCurrents['v_led_sense'] ?? 0)).toBeGreaterThan(0.001);
  });

  it('with no board: the canvas is the digital engine\'s, and the service leaves it alone', { timeout: 60_000 }, async () => {
    const s = await tick([], {});
    expect(s.pinNetMap.size).toBe(0);
  });

  it('a solve asked for while the board was still there is not run once it is gone', { timeout: 60_000 }, async () => {
    // A project loads in several writes: its boards come off, its parts and
    // its wires come in. A solve asked for between two of them waits behind
    // the one that is running; when its turn comes the canvas is the
    // digital engine's, and solving it would publish a deck whose
    // flip-flops have no model, over what the engine painted.
    __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
    let boards: Array<{ id: string; boardKind: string; running: boolean }> = [
      { id: 'uno', boardKind: 'arduino-uno', running: true },
    ];
    let second: Promise<void> | null = null;
    const svc: CircuitSimulationService = new CircuitSimulationService(
      {
        getState: () => ({ ...canvas, boards }),
        subscribe: () => () => {},
      } as SimulatorStorePort,
      createElectricalStorePort(),
      getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
      {
        collectBoardPinStates: () => {
          if (!second) {
            // The first solve is under way: another is asked for, and then
            // the board is gone.
            second = svc.tick();
            boards = [];
          }
          return { '13': { type: 'digital', v: 5 } };
        },
      },
    );
    services.push(svc);
    await svc.tick();
    expect(second).not.toBeNull();
    await second;
    expect(svc.rebuildCount, 'only the solve of the canvas with its board ran').toBe(1);
    // What is published is that solve: the LED on pin 13 with its current.
    const s = useElectricalStore.getState();
    expect(Math.abs(s.branchCurrents['v_led_sense'] ?? 0)).toBeGreaterThan(0.001);
  });

  it('with the board still there, a solve asked for is run whatever the canvas has become', { timeout: 60_000 }, async () => {
    // The second ask is for canvases with no board. A board canvas whose
    // parts became gates and plain resistors while a solve waited keeps
    // that solve, as before: the pages that mount this service before the
    // project arrives (an embed, a restored draft) have always solved such
    // a canvas once, and this change is not about them.
    __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
    const gates = {
      components: [
        { id: 'r', metadataId: 'resistor', properties: { value: '220' } },
        { id: 'led', metadataId: 'led', properties: { color: 'red' } },
        { id: 'g', metadataId: 'logic-gate-and', properties: {} },
      ],
      wires: [
        W('w1', ['uno', '13'], ['r', '1']),
        W('w2', ['r', '2'], ['led', 'A']),
        W('w3', ['led', 'C'], ['uno', 'GND.1']),
        W('w4', ['uno', '12'], ['g', 'A']),
        W('w5', ['uno', '11'], ['g', 'B']),
      ],
    };
    const boards = [{ id: 'uno', boardKind: 'arduino-uno', running: true }];
    let now: typeof canvas | typeof gates = canvas;
    let second: Promise<void> | null = null;
    const svc: CircuitSimulationService = new CircuitSimulationService(
      {
        getState: () => ({ ...now, boards }),
        subscribe: () => () => {},
      } as SimulatorStorePort,
      createElectricalStorePort(),
      getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
      {
        collectBoardPinStates: () => {
          if (!second) {
            second = svc.tick();
            now = gates;
          }
          return { '13': { type: 'digital', v: 5 } };
        },
      },
    );
    services.push(svc);
    await svc.tick();
    expect(second).not.toBeNull();
    await second;
    expect(svc.rebuildCount, 'both solves ran').toBe(2);
    const s = useElectricalStore.getState();
    expect(Math.abs(s.branchCurrents['v_led_sense'] ?? 0)).toBeGreaterThan(0.001);
  });
});
