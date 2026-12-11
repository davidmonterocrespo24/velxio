// @vitest-environment jsdom
/**
 * A part burnt in one project does not burn the next one
 * (velxio/velxio-prod#257).
 *
 * The burnt set is kept by part id, and nothing emptied it when another
 * canvas came in: after the book's inductive kick burnt its R1, the next
 * project imported in that tab had its own R1 drawn charred and left out of
 * the netlist (A1 0 nA, VM1 0 V) until a page reload. On a canvas with no
 * board there was no way back either: Run only re-armed parts when custom
 * chips were present, and Reset needs a board.
 */
import { describe, it, expect } from 'vitest';
import { useSimulatorStore } from '../store/useSimulatorStore';

type LoadPayload = Parameters<ReturnType<typeof useSimulatorStore.getState>['loadProjectState']>[0];

function project(): LoadPayload {
  const part = (id: string, metadataId: string, properties: Record<string, unknown>) => ({
    id,
    metadataId,
    x: 0,
    y: 0,
    properties,
  });
  const wire = (id: string, a: [string, string], b: [string, string]) => ({
    id,
    start: { componentId: a[0], pinName: a[1], x: 0, y: 0 },
    end: { componentId: b[0], pinName: b[1], x: 0, y: 0 },
    waypoints: [],
    color: '#00ff00',
  });
  return {
    boards: [],
    fileGroups: {},
    folderGroups: {},
    activeBoardId: null,
    components: [
      part('V1', 'battery-9v', {}),
      part('R1', 'resistor', { value: '1000' }),
      part('D1', 'led', { color: 'red' }),
    ],
    wires: [
      wire('w1', ['V1', '+'], ['R1', '1']),
      wire('w2', ['R1', '2'], ['D1', 'A']),
      wire('w3', ['D1', 'C'], ['V1', '−']),
    ],
  } as unknown as LoadPayload;
}

describe('burnt parts and the next project (#257)', () => {
  it('importing another project empties the burnt set and re-arms the parts', () => {
    const sim = useSimulatorStore.getState();
    sim.loadProjectState(project());
    useSimulatorStore.getState().markComponentBurnt('R1');
    useSimulatorStore.getState().markComponentBurnt('D1');
    const epoch = useSimulatorStore.getState().hexEpoch;

    useSimulatorStore.getState().loadProjectState(project());

    const after = useSimulatorStore.getState();
    expect([...after.burntComponents]).toEqual([]);
    // The LED keeps a burnout latch of its own; a new epoch re-attaches it.
    expect(after.hexEpoch).toBeGreaterThan(epoch);
  });

  it('a load with nothing burnt leaves the epoch alone', () => {
    useSimulatorStore.getState().loadProjectState(project());
    const epoch = useSimulatorStore.getState().hexEpoch;
    useSimulatorStore.getState().loadProjectState(project());
    expect(useSimulatorStore.getState().hexEpoch).toBe(epoch);
  });

  it('deleting a burnt part takes it out of the burnt set', () => {
    useSimulatorStore.getState().loadProjectState(project());
    useSimulatorStore.getState().markComponentBurnt('R1');
    useSimulatorStore.getState().markComponentBurnt('D1');
    useSimulatorStore.getState().removeComponent('R1');
    expect([...useSimulatorStore.getState().burntComponents]).toEqual(['D1']);
  });

  // velxio/velxio-prod#285: the canvas deletes through the undoable path
  // (Delete key, the action bar, the inspector, the pin picker), which left
  // the id in the burnt set: a part added later under that id came in burnt.
  it('deleting a burnt part from the canvas takes it out too, and undo brings it back burnt', () => {
    useSimulatorStore.getState().loadProjectState(project());
    useSimulatorStore.getState().markComponentBurnt('R1');
    useSimulatorStore.getState().markComponentBurnt('D1');
    useSimulatorStore.getState().recordRemoveComponent('R1');
    expect([...useSimulatorStore.getState().burntComponents]).toEqual(['D1']);

    useSimulatorStore.getState().undo();
    expect(useSimulatorStore.getState().components.some((c) => c.id === 'R1')).toBe(true);
    expect([...useSimulatorStore.getState().burntComponents].sort()).toEqual(['D1', 'R1']);

    useSimulatorStore.getState().redo();
    expect([...useSimulatorStore.getState().burntComponents]).toEqual(['D1']);
  });

  it('undoing the removal of a part that was not burnt does not burn it', () => {
    useSimulatorStore.getState().loadProjectState(project());
    useSimulatorStore.getState().recordRemoveComponent('R1');
    useSimulatorStore.getState().undo();
    expect([...useSimulatorStore.getState().burntComponents]).toEqual([]);
  });
});
