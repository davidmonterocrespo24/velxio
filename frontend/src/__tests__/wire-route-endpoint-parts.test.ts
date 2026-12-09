// @vitest-environment jsdom
/**
 * An auto-routed wire keeps off the body of the parts at its own ends
 * (velxio/velxio-prod#268): those parts were taken out of the obstacles, so
 * a wire from a resistor's pin ran along the resistor over its bands, and
 * across the face of a meter it ended on.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { useSimulatorStore, keepWireShapes } from '../store/useSimulatorStore';
import { expandOrthogonalPoints } from '../utils/wireUtils';

const PIN = [{ name: 'P', x: 0, y: 0, signals: [] }];

function mountComponent(id: string, w = 40, h = 12): void {
  document.getElementById(id)?.remove();
  document
    .querySelector(`.dynamic-component-wrapper[data-component-id="${id}"]`)
    ?.remove();
  const wrapper = document.createElement('div');
  wrapper.className = 'dynamic-component-wrapper';
  wrapper.setAttribute('data-component-id', id);
  Object.defineProperty(wrapper, 'offsetWidth', { value: w, configurable: true });
  Object.defineProperty(wrapper, 'offsetHeight', { value: h, configurable: true });
  const el = document.createElement('div');
  el.id = id;
  (el as unknown as { pinInfo: unknown }).pinInfo = PIN;
  wrapper.appendChild(el);
  document.body.appendChild(wrapper);
}

function wireBetween(
  id: string,
  fromId: string,
  toId: string,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    start: { componentId: fromId, pinName: 'P', x: 0, y: 0 },
    end: { componentId: toId, pinName: 'P', x: 0, y: 0 },
    waypoints: [],
    color: '#000',
    ...extra,
  };
}

describe("the parts at a wire's own ends (#268)", () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    const s = useSimulatorStore.getState();
    // A long body whose pin sits near its top-left corner, and a far part.
    s.setComponents([
      { id: 'long', metadataId: 'resistor', x: 100, y: 90, properties: {} },
      { id: 'far', metadataId: 'resistor', x: 400, y: 94, properties: {} },
    ] as never);
    mountComponent('long', 120, 20);
    mountComponent('far');
    s.setWires([]);
  });

  it('leaves the pin and goes round the body instead of along it', () => {
    const s = useSimulatorStore.getState();
    s.setWires([wireBetween('w', 'long', 'far', { autoRouted: true })] as never);
    s.recalculateAllWirePositions();
    const w = useSimulatorStore.getState().wires[0];
    const pts = expandOrthogonalPoints([{ x: w.start.x, y: w.start.y }, ...w.waypoints, { x: w.end.x, y: w.end.y }]);
    // The body is x 100..220, y 90..110. A horizontal run inside it, past
    // the stub that leaves the pin, is the wire lying over the part.
    const across = pts.slice(1).some((b, i) => {
      const a = pts[i]!;
      return a.y === b.y && a.y > 90 && a.y < 110 && Math.max(a.x, b.x) > 140 && Math.min(a.x, b.x) < 220;
    });
    expect(across, JSON.stringify(pts)).toBe(false);
  });
});
