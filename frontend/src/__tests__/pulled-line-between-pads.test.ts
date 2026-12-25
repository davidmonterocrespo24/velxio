/**
 * A line that only a chip's own pull holds, read at another pad.
 *
 * A pin with its pull-up on, wired to an input of a second board or to another
 * pin of its own, has the two at its supply: an input takes nothing from it.
 * The deck had the pull and the net solved at the supply, but it counted as a
 * net without a source, which is left to a part with no model, so the other pad
 * read LOW.
 *
 * On the circuit service and ngspice, with the connector that tells the pads.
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
import { boardPinLevel } from '../simulation/customChips/busNets';
import { collectPinStates } from '../simulation/spice/collectPinStates';
import { connectDigitalInputsToMcu } from '../simulation/spice/connectDigitalInputsToMcu';
import { createElectricalStorePort } from '../simulation/spice/start';
import { useElectricalStore } from '../store/useElectricalStore';
import {
  getBoardPinManager,
  getBoardSimulator,
  useSimulatorStore,
} from '../store/useSimulatorStore';

type Canvas = ReturnType<SimulatorStorePort['getState']>;
type Part = { id: string; metadataId: string; properties: Record<string, unknown> };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const undo of cleanups.splice(0).reverse()) undo();
  useSimulatorStore.setState({ wires: [], components: [] });
  useElectricalStore.getState().reset();
});

/** The pin of '4', of GP4 and of PA4. */
const PAD = 4;
const PULL = { up: 1, down: 2 } as const;

/** Boards `#0`, `#1`... with these wires (`#1:GP4` is a pad of the second) and parts, solved as the app does it. */
function bench(kinds: string[], wires: Array<[string, string]>, parts: Part[] = []) {
  const ids = kinds.map((kind) => {
    const id = useSimulatorStore.getState().addBoard(kind as BoardKind, 0, 0);
    cleanups.push(() => useSimulatorStore.getState().removeBoard(id));
    return id;
  });
  /** The levels each board's pads were told: `#1 4 high`. */
  const told: string[] = [];
  ids.forEach((id, i) =>
    Object.assign(getBoardSimulator(id)!, {
      setPinState: (pin: number, high: boolean) =>
        void told.push(`#${i} ${pin} ${high ? 'high' : 'low'}`),
    }),
  );
  const end = (at: string) => {
    const [owner, pinName] = at.split(':');
    return {
      componentId: owner!.startsWith('#') ? ids[Number(owner!.slice(1))]! : owner!,
      pinName: pinName!,
    };
  };
  const canvas = {
    components: parts,
    wires: wires.map(([a, b], i) => ({
      id: `w${i}`,
      start: end(a),
      end: end(b),
    })) as Canvas['wires'],
    boards: ids.map((id, i) => ({ id, boardKind: kinds[i]!, running: true })),
  };
  useSimulatorStore.setState({ components: parts, wires: canvas.wires } as never);
  __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
  const service = new CircuitSimulationService(
    { getState: () => canvas as never, subscribe: () => () => {} },
    createElectricalStorePort(),
    getMixedModeScheduler() as unknown as MixedModeSchedulerPort,
    { collectBoardPinStates: (b, k, w) => collectPinStates(b, k as never, w as never) },
  );
  cleanups.push(() => {
    service.stop();
    __resetMixedModeScheduler();
  }, connectDigitalInputsToMcu());
  return {
    solve: async () => {
      told.length = 0;
      await service.tick();
      return [...told].sort();
    },
    pins: (board: number) => getBoardPinManager(ids[board]!)!,
    pull: (board: number, pin: number, way: keyof typeof PULL) =>
      getBoardPinManager(ids[board]!)!.setPinPull(pin, PULL[way]),
    drive: (board: number, pin: number, level: boolean) =>
      getBoardPinManager(ids[board]!)!.triggerPinChange(pin, level, 'mcu'),
  };
}

const TIMEOUT = { timeout: 60_000 };

describe("a line that only a chip's own pull holds", () => {
  it.each([
    ['arduino-uno', '4', 'arduino-uno', '4'],
    // 3.3 V, over the 0.6 VCC an ATmega328P asks for
    ['raspberry-pi-pico', 'GP4', 'arduino-uno', '4'],
    ['stm32-bluepill', 'PA4', 'raspberry-pi-pico', 'GP4'],
  ])(
    'a pull-up of an %s (%s) is HIGH at an input of an %s (%s)',
    TIMEOUT,
    async (kind, pad, other, input) => {
      const b = bench([kind, other], [[`#0:${pad}`, `#1:${input}`]]);
      b.pull(0, PAD, 'up');
      expect(await b.solve()).toContain(`#1 ${PAD} high`);
    },
  );

  it('is at the level of a pull-down too', TIMEOUT, async () => {
    const b = bench(['raspberry-pi-pico', 'arduino-uno'], [['#0:GP4', '#1:4']]);
    b.pull(0, PAD, 'down');
    expect(await b.solve()).toContain(`#1 ${PAD} low`);
    // The pad that reads it has no pull of its own to have it from.
    expect(boardPinLevel(b.pins(1), PAD)).toBe(false);
  });

  it('is the same at another pad of its own, and across a breadboard', TIMEOUT, async () => {
    const own = bench(['arduino-uno'], [['#0:4', '#0:7']]);
    own.pull(0, PAD, 'up');
    expect(await own.solve()).toContain('#0 7 high');
    const over = bench(
      ['arduino-uno', 'arduino-uno'],
      [
        ['#0:4', 'bb:1t.a'],
        ['bb:1t.e', '#1:4'],
      ],
      [{ id: 'bb', metadataId: 'breadboard', properties: {} }],
    );
    over.pull(0, PAD, 'up');
    expect(await over.solve()).toContain(`#1 ${PAD} high`);
  });

  it(
    'is left to a part with no model that is on it, whose edges are its own',
    TIMEOUT,
    async () => {
      const b = bench(
        ['arduino-uno', 'arduino-uno'],
        [
          ['#0:4', 'e:CLK'],
          ['#1:4', 'e:CLK'],
        ],
        [{ id: 'e', metadataId: 'ky-040', properties: {} }],
      );
      b.pull(0, PAD, 'up');
      expect(await b.solve()).toEqual([]);
    },
  );
});
