/**
 * A store that does not list its parts or wires yet is an empty circuit to
 * the bus fabric's resolver, not a crash.
 *
 * Since boards link SPI and I2C to each other (#432, #433), every netlist
 * change walks the circuit from each bound board's slave pins. A canvas still
 * loading can hold `components: undefined`, and the walk iterated it: a
 * "components is not iterable" thrown from a store subscriber, which the
 * velxio.dev deploy gate counts as a failed run.
 */
import { describe, it, expect } from 'vitest';
import { createStoreNetResolver } from '../simulation/buses/storeResolver';
import type { TraceState } from '../simulation/PinTrace';
import '../simulation/buses/boardPinTables';

const wire = (a: [string, string], b: [string, string]) => ({
  id: `${a.join('.')}-${b.join('.')}`,
  start: { componentId: a[0], pinName: a[1] },
  end: { componentId: b[0], pinName: b[1] },
  waypoints: [],
  color: '#0af',
});
const uno = { id: 'uno', boardKind: 'arduino-uno', x: 0, y: 0, running: true };

function storeWithout(field: 'components' | 'wires') {
  const state = {
    boards: [uno],
    components: [{ id: 'r1', metadataId: 'resistor', x: 0, y: 0, properties: { value: '1000' } }],
    wires: [wire(['uno', '13'], ['r1', '1'])],
  } as Record<string, unknown>;
  state[field] = undefined;
  return createStoreNetResolver(() => state as unknown as TraceState);
}

describe('bus resolver on a store that lists no parts or wires yet', () => {
  it('walks a board pad without parts: the pad itself, no throw', () => {
    const r = storeWithout('components');
    expect(r.resolveAll!({ kind: 'board', boardId: 'uno', pin: 13 })).toEqual([
      { kind: 'board', boardId: 'uno', pin: 13 },
    ]);
  });

  it('resolves a part pin without parts or without wires', () => {
    for (const field of ['components', 'wires'] as const) {
      const r = storeWithout(field);
      expect(() => r.resolve({ kind: 'component', componentId: 'r1', pinName: '1' }), field).not.toThrow();
      expect(() => r.resolveAll!({ kind: 'component', componentId: 'r1', pinName: '1' }), field).not.toThrow();
    }
  });
});
