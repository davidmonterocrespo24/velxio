/**
 * A click near two wires picks the one under the pointer
 * (velxio/velxio-prod#293): findWireNearPoint returned the first wire
 * within 8 px, from the top of the draw order. With G1's wire to C1 4 px
 * from the ground wires beside it, a right-click on it added GND to the
 * scope.
 */
import { describe, it, expect } from 'vitest';
import { findWireNearPoint, findSegmentNearPoint } from '../utils/wireHitDetection';
import type { Wire } from '../types/wire';

function wire(id: string, y: number): Wire {
  return {
    id,
    start: { componentId: 'a', pinName: '1', x: 0, y },
    end: { componentId: 'b', pinName: '1', x: 100, y },
    waypoints: [],
    color: '#000',
  } as unknown as Wire;
}

describe('findWireNearPoint', () => {
  it('picks the nearest wire, not the one drawn on top', () => {
    // n3 at y = 50, GND at y = 54 drawn after it (on top).
    const wires = [wire('n3', 50), wire('gnd', 54)];
    expect(findWireNearPoint(wires, 40, 50.5, 8)?.id).toBe('n3');
    expect(findWireNearPoint(wires, 40, 53.5, 8)?.id).toBe('gnd');
  });

  it('a tie goes to the wire drawn on top, as before', () => {
    const wires = [wire('under', 50), wire('over', 54)];
    expect(findWireNearPoint(wires, 40, 52, 8)?.id).toBe('over');
  });

  it('nothing within the threshold is nothing', () => {
    expect(findWireNearPoint([wire('n3', 50)], 40, 70, 8)).toBeNull();
  });
});

describe('findSegmentNearPoint', () => {
  it('picks the nearest leg of a wire near its corner', () => {
    const w = {
      ...wire('w', 0),
      start: { componentId: 'a', pinName: '1', x: 0, y: 0 },
      end: { componentId: 'b', pinName: '1', x: 100, y: 100 },
      waypoints: [{ x: 100, y: 0 }],
    } as unknown as Wire;
    // (97, 6): 6 px from the horizontal leg, 3 px from the vertical one.
    const seg = findSegmentNearPoint(w, 97, 6, 8)!;
    expect(seg.x1).toBe(seg.x2);
  });
});
