/**
 * connectReadBack: which changes of the canvas make a new plan of the pins
 * that feel each other. A plan costs about what the netlist of the whole
 * canvas does, and a drag moves the canvas with each step of the mouse.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  Object.assign(globalThis, { window: globalThis });
});
vi.mock('../simulation/readBack/planGroups', async (importOriginal) => {
  const own = await importOriginal<typeof import('../simulation/readBack/planGroups')>();
  return { ...own, planGroups: vi.fn(own.planGroups) };
});
import { connectReadBack } from '../simulation/readBack/connectReadBack';
import type { PadGroup } from '../simulation/readBack/PadReadBack';
import { planGroups } from '../simulation/readBack/planGroups';
import type { ReadBackDesk } from '../simulation/readBack/seat';
import { __setStateEngineForTests } from '../simulation/readBack/stateSolver';
import { partCircuitChanged } from '../simulation/spice/electricalResolveHook';
import { getBoardSimulator, useSimulatorStore } from '../store/useSimulatorStore';

type Canvas = ReturnType<typeof useSimulatorStore.getState>;

const wire = (id: string, from: string, to: string) => {
  const end = (at: string) => {
    const [componentId, pinName] = at.split(':');
    return { componentId, pinName, x: 0, y: 0 };
  };
  return { id, start: end(from), end: end(to), waypoints: [], color: '#0af' };
};
const resistor = (id: string) => ({ id, metadataId: 'resistor', properties: { value: '1000' } });

describe('connectReadBack', () => {
  let stop = () => {};
  afterEach(() => stop());

  /** Two pins of an Uno joined by a resistor, and another resistor between two supplies. */
  async function canvas(boards: unknown[]) {
    useSimulatorStore.setState({
      boards,
      components: [resistor('r'), resistor('apart')],
      wires: [
        wire('a', 'uno:4', 'r:1'),
        wire('b', 'r:2', 'uno:8'),
        wire('c', 'uno:5V', 'apart:1'),
        wire('d', 'apart:2', 'uno:GND.1'),
      ],
    } as unknown as Partial<Canvas>);
    stop = connectReadBack();
    /** How many plans it takes, once all is quiet. */
    const plans = async (change: () => void) => {
      vi.mocked(planGroups).mockClear();
      change();
      await new Promise((resolve) => setTimeout(resolve, 80));
      return vi.mocked(planGroups).mock.calls.length;
    };
    expect(await plans(() => {})).toBeLessThanOrEqual(1);
    return plans;
  }
  const uno = { id: 'uno', boardKind: 'arduino-uno', running: false };
  /** What a step of a drag does: the same wires, with new ends on the canvas. */
  const drag = () =>
    useSimulatorStore.setState((s) => ({
      wires: s.wires.map((w) => ({ ...w, start: { ...w.start, x: w.start.x + 1 } })),
      components: s.components.map((c) => ({ ...c, x: 7 })),
    }));

  it('plans again for another wire, and not for one that is dragged', async () => {
    const plans = await canvas([uno]);
    expect(await plans(drag)).toBe(0);
    expect(
      await plans(() => useSimulatorStore.setState((s) => ({ wires: s.wires.slice(1) }))),
    ).toBe(1);
    expect(
      await plans(() =>
        useSimulatorStore.setState((s) => ({
          wires: s.wires.map((w) => (w.id === 'b' ? { ...wire('b', 'r:2', 'uno:9') } : w)) as never,
        })),
      ),
    ).toBe(1);
  });

  it('plans again when a part of a group changes by itself', async () => {
    const plans = await canvas([uno]);
    expect(await plans(() => partCircuitChanged('r'))).toBe(1);
    expect(await plans(() => partCircuitChanged('apart'))).toBe(0);
  });

  describe('with a board that runs', () => {
    /** The board's own clock, which goes with the page's unless it stands still. */
    let clock = 0;
    const pass = async (ms: number, { still = false } = {}) => {
      for (let i = 0; i < ms; i++) {
        if (!still) clock++;
        await vi.advanceTimersByTimeAsync(1);
      }
    };
    const set = (properties: object) =>
      useSimulatorStore.setState((s) => ({
        components: s.components.map((c) => ({
          ...c,
          properties: { ...c.properties, ...properties },
        })),
      }));
    /** What the property was in each circuit that the board has been told. */
    const told = (property: string) =>
      vi
        .mocked(planGroups)
        .mock.calls.map(([{ components }]) => components[0]!.properties[property])
        .filter((value, i, all) => value !== all[i - 1]);

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      clock = 0;
    });
    afterEach(() => {
      stop();
      useSimulatorStore.getState().removeBoard('uno');
      vi.useRealTimers();
    });

    /** An Uno whose pins 4 and 8 (and ground) are at the ends of a part, and a solver that answers at once. */
    async function run(metadataId: string, ends: string[], properties: object) {
      const engine = {
        init: async () => {},
        loadCircuit: async () => {},
        solveAltered: async (_: unknown, __: unknown, asked: { vectorsOfInterest: string[] }) => ({
          vectors: new Map(asked.vectorsOfInterest.map((v) => [v, { real: [0] }])),
        }),
        dispose() {},
      };
      const restore = __setStateEngineForTests(() => engine as never);
      useSimulatorStore.getState().addBoard('arduino-uno', 0, 0, 'uno');
      Object.assign(getBoardSimulator('uno')!, {
        getCurrentCycles: () => clock * 16_000,
        seatReadBack: ({ ask }: ReadBackDesk) => ({
          plan([group]: PadGroup[]) {
            if (group?.known.length === 0) ask(group.id, group.circuit, 'lu', false);
          },
          answered() {},
          chipsMoved() {},
          dispose() {},
        }),
      });
      useSimulatorStore.setState(
        (s) =>
          ({
            components: [{ id: 'x', metadataId, properties }],
            wires: ends.map((end, i) => wire(`w${i}`, `uno:${['4', '8', 'GND.1'][i]}`, `x:${end}`)),
            boards: s.boards.map((board) => ({ ...board, running: true })),
          }) as unknown as Partial<Canvas>,
      );
      const off = connectReadBack();
      stop = () => {
        off();
        restore();
      };
      await pass(200);
      vi.mocked(planGroups).mockClear();
    }

    it('tells it every click of many in a row', async () => {
      await run('pushbutton', ['1.l', '2.l'], { pressed: false });
      for (let click = 0; click < 10; click++) {
        set({ pressed: true });
        await pass(40);
        set({ pressed: false });
        await pass(40);
      }
      await pass(1000);
      expect(told('pressed')).toEqual(Array.from({ length: 20 }, (_, i) => i % 2 === 0));
    });

    it('tells it where a knob is, and not each step of the way', async () => {
      await run('potentiometer', ['VCC', 'SIG', 'GND'], { value: 0 });
      for (let value = 1; value <= 100; value++) {
        set({ value: value * 10 });
        await pass(4);
      }
      await pass(100);
      expect(told('value').length).toBeLessThan(20);
      expect(told('value').at(-1)).toBe(1000);
    });

    it('leaves a click in the circuit until the board has had time to see it', async () => {
      await run('pushbutton', ['1.l', '2.l'], { pressed: false });
      set({ pressed: true });
      await pass(60, { still: true });
      set({ pressed: false });
      await pass(300, { still: true });
      expect(told('pressed')).toEqual([true]);
      await pass(100);
      expect(told('pressed')).toEqual([true, false]);
    });
  });

  it('builds no circuit for a canvas without a board', async () => {
    expect(vi.mocked(planGroups)({ components: [], wires: [], boards: [] })).toEqual({
      groups: [],
      onRails: [],
      parts: new Set(),
    });
    const plans = await canvas([]);
    expect(await plans(drag)).toBe(0);
  });
});
