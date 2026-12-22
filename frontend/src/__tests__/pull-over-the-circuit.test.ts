/**
 * What a pad's own pull does to the level the circuit has on it.
 *
 * A guest that turns a pull on reads its level at once on a bare pad, so the
 * level is put on the pad with the pinMode and the solve answers after it. On
 * the ESP32 boards that level stood where the circuit is the stronger one. A
 * mode strap wired to GND read HIGH in the setup() that asked for the pull-up,
 * until the solve; and once the solves had the pad LOW already (a sketch that
 * sets the pin up seconds into its run), the next one had nothing new to say
 * and a closed switch read open for good.
 *
 * On the circuit service and ngspice, with the store's own handler of the
 * pull the engine reports.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { BoardKind } from '../types/board';
import {
  CircuitSimulationService,
  type MixedModeSchedulerPort,
  type SimulatorStorePort,
} from '../simulation/spice/CircuitSimulationService';
import {
  __resetMixedModeScheduler,
  __setSchedulerSolverFactoryForTests,
  getMixedModeScheduler,
} from '../simulation/spice/MixedModeScheduler';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import { collectPinStates } from '../simulation/spice/collectPinStates';
import { connectDigitalInputsToMcu } from '../simulation/spice/connectDigitalInputsToMcu';
import { createElectricalStorePort } from '../simulation/spice/start';
import { useElectricalStore } from '../store/useElectricalStore';
import { getBoardPinManager, getBoardSimulator, getEsp32Bridge, useSimulatorStore } from '../store/useSimulatorStore';

type Canvas = ReturnType<SimulatorStorePort['getState']>;

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const undo of cleanups.splice(0).reverse()) undo();
  useElectricalStore.getState().reset();
});

const PAD = 4;
const PULL = { up: 1, down: 2 } as const;

/** A board with a pad on `rail`, by a wire or through a contact of `ohms`, that the circuit has been solved for. */
async function bench(kind: string, padName: string, rail: 'GND' | '3V3' | '5V', ohms?: number) {
  const id = useSimulatorStore.getState().addBoard(kind as BoardKind, 0, 0);
  const told: boolean[] = [];
  Object.assign(getBoardSimulator(id)!, {
    setPinState: (pin: number, high: boolean) => void (pin === PAD && told.push(high)),
  });
  const pad = { componentId: id, pinName: padName };
  const supply = { componentId: id, pinName: rail };
  const canvas = {
    components: ohms === undefined ? [] : [{ id: 'sw', metadataId: 'resistor', properties: { value: String(ohms) } }],
    wires: (ohms === undefined
      ? [{ id: 'w', start: pad, end: supply }]
      : [
          { id: 'a', start: pad, end: { componentId: 'sw', pinName: '1' } },
          { id: 'b', start: supply, end: { componentId: 'sw', pinName: '2' } },
        ]) as Canvas['wires'],
    boards: [{ id, boardKind: kind, running: true }],
  };
  __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
  const service = new CircuitSimulationService(
    { getState: () => canvas as never, subscribe: () => () => {} },
    createElectricalStorePort(),
    getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
    { collectBoardPinStates: (b, k, wires) => collectPinStates(b, k as never, wires as never) },
  );
  cleanups.push(
    () => useSimulatorStore.getState().removeBoard(id),
    () => {
      service.stop();
      __resetMixedModeScheduler();
    },
    connectDigitalInputsToMcu(),
  );
  await service.tick();
  return {
    /** What the pad was told last, and since when. */
    reads: () => told.at(-1),
    told,
    solve: () => service.tick(),
    pull: (way: keyof typeof PULL) => {
      const pull = PULL[way];
      const bridge = getEsp32Bridge(id);
      if (bridge) bridge.onPinPull!(PAD, pull);
      else getBoardPinManager(id)!.setPinPull(PAD, pull);
    },
  };
}

describe.each([
  ['esp32', '4', '3V3'],
  ['arduino-uno', '4', '5V'],
] as const)('a pad of an %s wired straight', (kind, name, supply) => {
  it('to GND is LOW from the pinMode that turns its pull-up on', { timeout: 60_000 }, async () => {
    const pad = await bench(kind, name, 'GND');
    expect(pad.reads()).toBe(false);
    pad.pull('up');
    expect(pad.told).not.toContain(true);
    await pad.solve();
    expect(pad.told).not.toContain(true);
  });

  it('to nothing yet has the level of its pull', { timeout: 60_000 }, async () => {
    const pad = await bench(kind, name, supply, 1e9);
    pad.told.length = 0;
    pad.pull('up');
    expect(pad.reads()).toBe(true);
    await pad.solve();
    expect(pad.reads()).toBe(true);
  });
});

describe('a pad of an esp32', () => {
  it('wired straight to 3V3 is HIGH from the pinMode that turns its pull-down on', { timeout: 60_000 }, async () => {
    const pad = await bench('esp32', '4', '3V3');
    expect(pad.reads()).toBe(true);
    pad.pull('down');
    await pad.solve();
    expect(pad.told).not.toContain(false);
  });

  it.each([
    ['GND', 'up', false],
    ['3V3', 'down', true],
  ] as const)(
    'behind a contact closed to %s is back at it with the solve after its pull-%s came on',
    { timeout: 60_000 },
    async (rail, way, level) => {
      const pad = await bench('esp32', '4', rail, 100);
      expect(pad.reads()).toBe(level);
      pad.pull(way);
      await pad.solve();
      expect(pad.reads()).toBe(level);
    },
  );
});
