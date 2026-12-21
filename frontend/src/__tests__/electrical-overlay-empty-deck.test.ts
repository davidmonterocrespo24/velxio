// @vitest-environment jsdom
/**
 * The SPICE pill of an empty canvas (velxio/velxio-prod#492). A deck with no
 * part pin on a net is no reading yet (#270): the store keeps `converged`
 * false and `error` null for it, so the meters stay dimmed. The overlay read
 * that pair as a failed solve and printed "SPICE Warning: did not converge"
 * over every blank project, before anything was on the canvas.
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ElectricalSnapshot } from '../simulation/spice/CircuitSimulationService';

vi.mock('../lib/theme', () => ({ cssVar: () => '#808080' }));
vi.mock('../hooks/useTheme', () => ({ useResolvedTheme: () => 'dark' }));
const { ElectricalOverlay } = await import('../components/analog-ui/ElectricalOverlay');
const { createElectricalStorePort } = await import('../simulation/spice/start');
const { useElectricalStore } = await import('../store/useElectricalStore');

const snap = (
  pinNetMap: Map<string, string>,
  warnings: string[],
  nodeVoltages = {},
): ElectricalSnapshot => ({
  nodeVoltages,
  branchCurrents: {},
  pinNetMap,
  analysisMode: 'op',
  warnings,
  sourcedNets: new Set(),
  voltageSources: [],
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
/** The overlay as a browser draws it, from the store as it is now. */
const drawn = () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  act(() => root.render(createElement(ElectricalOverlay)));
  const text = host.textContent ?? '';
  act(() => root.unmount());
  return text;
};

describe('the SPICE pill over a canvas with nothing to solve (#492)', () => {
  beforeEach(() => useElectricalStore.getState().reset());

  it('says nothing about convergence when no part pin is on a net', () => {
    createElectricalStorePort().publish(
      snap(new Map(), ['Error: There are no vectors currently active.']),
    );
    expect(useElectricalStore.getState().converged).toBe(false); // #270 keeps the meters dimmed
    const html = drawn();
    expect(html).not.toContain('did not converge');
    expect(html).not.toContain('SPICE');
  });

  it('still warns when a circuit with nets did not converge', () => {
    createElectricalStorePort().publish(
      snap(new Map([['R1:1', 'n1']]), ['Warning: gmin stepping failed']),
    );
    useElectricalStore.setState({ error: null, converged: false });
    expect(drawn()).toContain('did not converge');
  });

  it('still shows the nets of a circuit that solved', () => {
    createElectricalStorePort().publish(snap(new Map([['R1:1', 'n1']]), [], { n1: 5 }));
    expect(drawn()).toContain('1 nets');
  });
});
