/**
 * A wire from a board to itself belongs to the board's engine when its bridge
 * takes it (joinPads): the engine has the two pads on one line, a PWM and a
 * serial port's bits too, and no edge comes by the interconnect. A bridge that
 * has no such thing, or does not take the wire, has its edges carried as ever,
 * and so does a wire to another board.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PinManager } from '../simulation/PinManager';
import {
  bindBoard,
  resetInterconnect,
  setInterconnectRuntime,
  updateWires,
} from '../simulation/Interconnect';
import type { Wire } from '../types/wire';

const wire = (from: [string, string], to: [string, string]): Wire => ({
  id: `${from}-${to}`,
  start: { componentId: from[0], pinName: from[1], x: 0, y: 0 },
  end: { componentId: to[0], pinName: to[1], x: 0, y: 0 },
  waypoints: [],
  color: '#000',
});

/** An ESP32's bridge as the interconnect reaches it. `takes`: its engine can join pads. */
function espBridge(takes: boolean) {
  const sent: Array<[number, boolean]> = [];
  const joined: string[] = [];
  return {
    sent,
    joined,
    onPinChange: null as ((pin: number, level: boolean) => void) | null,
    sendPinEvent: (pin: number, level: boolean) => sent.push([pin, level]),
    joinPads(a: number, b: number): (() => void) | null {
      if (!takes) return null;
      const key = [a, b].sort((x, y) => x - y).join('-');
      joined.push(key);
      return () => joined.splice(joined.indexOf(key), 1);
    },
  };
}

const bridges = new Map<string, ReturnType<typeof espBridge>>();
const pads = new Map<string, PinManager>();

function board(id: string, takes: boolean) {
  const bridge = espBridge(takes);
  bridges.set(id, bridge);
  pads.set(id, new PinManager());
  bindBoard(id, 'esp32');
  return bridge;
}

const ITSELF = wire(['e', '4'], ['e', '5']);

beforeEach(() => {
  resetInterconnect();
  setInterconnectRuntime({
    getBoardSimulator: () => undefined,
    getBoardPinManager: (id) => pads.get(id),
    getBoardBridge: () => undefined,
    getEsp32Bridge: (id) => bridges.get(id),
    getStm32Bridge: () => undefined,
  });
});
afterEach(() => {
  resetInterconnect();
  bridges.clear();
  pads.clear();
});

describe('a wire from a board to itself', () => {
  it("is its engine's, and no edge of it comes by here", () => {
    const e = board('e', true);
    updateWires([ITSELF]);
    expect(e.joined).toEqual(['4-5']);
    e.onPinChange?.(4, true);
    expect(e.sent).toEqual([]);
    updateWires([]);
    expect(e.joined).toEqual([]);
  });

  it('is carried edge by edge when the bridge does not take it', () => {
    const e = board('e', false);
    updateWires([ITSELF]);
    e.onPinChange?.(4, true);
    expect(e.sent).toEqual([[5, true]]);
  });

  it('goes to the bridge that the board gets later', () => {
    const before = board('e', true);
    updateWires([ITSELF]);
    const after = espBridge(true);
    bridges.set('e', after);
    updateWires([ITSELF]);
    expect(before.joined).toEqual([]);
    expect(after.joined).toEqual(['4-5']);
  });

  it('goes to the first bridge that the board gets', () => {
    pads.set('e', new PinManager());
    bindBoard('e', 'esp32');
    updateWires([ITSELF]);
    const e = espBridge(true);
    bridges.set('e', e);
    updateWires([ITSELF]);
    expect(e.joined).toEqual(['4-5']);
    e.onPinChange?.(4, true);
    expect(e.sent).toEqual([]);
  });
});

it("a wire to another board is no engine's", () => {
  const e = board('e', true);
  const f = board('f', true);
  updateWires([ITSELF, wire(['e', '5'], ['f', '18'])]);
  expect(e.joined).toEqual(['4-5']);
  expect(f.joined).toEqual([]);
  e.onPinChange?.(4, true);
  expect(e.sent).toEqual([]);
  expect(f.sent).toEqual([[18, true]]);
});
