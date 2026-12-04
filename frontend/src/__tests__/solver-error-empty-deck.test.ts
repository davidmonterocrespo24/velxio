/**
 * A deck with nothing on a net is no reading yet, not a solver fault
 * (velxio/velxio-prod#270): a project's parts arrive before its wires, and
 * when the solver got to that moment ngspice answered "There are no vectors
 * currently active", which every meter of the new project showed as
 * "— solver error" until the real deck solved.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { createElectricalStorePort } from '../simulation/spice/start';
import { useElectricalStore } from '../store/useElectricalStore';
import type { ElectricalSnapshot } from '../simulation/spice/CircuitSimulationService';

const snap = (pinNetMap: Map<string, string>, warnings: string[]): ElectricalSnapshot => ({
  nodeVoltages: {},
  branchCurrents: {},
  pinNetMap,
  analysisMode: 'op',
  warnings,
  sourcedNets: new Set(),
  voltageSources: [],
});

describe('the solver error of a deck with nothing to solve (#270)', () => {
  beforeEach(() => useElectricalStore.getState().reset());

  it('is no error when no part pin is on a net', () => {
    createElectricalStorePort().publish(snap(new Map(), ['Error: There are no vectors currently active.']));
    expect(useElectricalStore.getState().error).toBeNull();
    expect(useElectricalStore.getState().converged).toBe(false);
  });

  it('is still the error when the circuit has nets', () => {
    createElectricalStorePort().publish(snap(new Map([['R1:1', 'n1']]), ['Error: singular matrix']));
    expect(useElectricalStore.getState().error).toBe('Error: singular matrix');
  });
});
