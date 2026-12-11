// @vitest-environment jsdom
/**
 * Importing another project leaves nothing selected
 * (velxio/velxio-prod#280).
 *
 * The selection is kept by id. With w3 selected in ohms-law.vlx, importing
 * npn-led-switch.vlx showed that project's own w3 selected, with its handles
 * and the Wire bar: another wire under the same id.
 */
import { describe, it, expect } from 'vitest';
import { useSimulatorStore } from '../store/useSimulatorStore';

type LoadPayload = Parameters<ReturnType<typeof useSimulatorStore.getState>['loadProjectState']>[0];

function project(): LoadPayload {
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
      { id: 'V1', metadataId: 'battery-9v', x: 0, y: 0, properties: {} },
      { id: 'R1', metadataId: 'resistor', x: 0, y: 0, properties: { value: '1000' } },
    ],
    wires: [wire('w3', ['V1', '+'], ['R1', '1'])],
  } as unknown as LoadPayload;
}

describe('the selection and the next project (#280)', () => {
  it('a selected wire is not selected in the project imported next', () => {
    useSimulatorStore.getState().loadProjectState(project());
    useSimulatorStore.getState().setSelectedWire('w3');
    expect(useSimulatorStore.getState().selectedWireId).toBe('w3');

    useSimulatorStore.getState().loadProjectState(project());
    expect(useSimulatorStore.getState().selectedWireId).toBeNull();
  });
});
