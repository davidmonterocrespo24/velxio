/**
 * The Run button's pre-flight (verifyCircuitFromStore) checks a canvas with a
 * board or a power source on it, and skips any other (null: nothing drives a
 * current). A power source was a battery, the generator or the bench supply by
 * id prefix, so a board-less canvas powered by a part a private build
 * registered with registerSupplySource was never checked: a pack shorted by a
 * wire ran without a word, while the same circuit on a 9 V battery was blocked.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { registerSupplySource } from '../simulation/verify/circuitVerifier';
import { registerSpiceMapper } from '../simulation/spice/componentToSpice';
import { preflightHasSubject, verifyCircuitFromStore } from '../simulation/verify/verifyFromStore';
import { useSimulatorStore } from '../store/useSimulatorStore';

const PACK = 'test-preflight-registered-pack';
registerSpiceMapper(PACK, (comp, netLookup) => {
  const pos = netLookup('+');
  const neg = netLookup('−');
  if (!pos || !neg) return null;
  return {
    cards: [`V_${comp.id} ${pos} ${comp.id}_int DC 7.4`, `R_${comp.id}_esr ${comp.id}_int ${neg} 0.1`],
    modelsUsed: new Set(),
    supplies: [pos],
  };
});
registerSupplySource(PACK, () => ({ posPins: ['+'], volts: 7.4 }));

const part = (id: string, metadataId: string) => ({ id, metadataId, x: 0, y: 0, properties: {} });

describe('preflightHasSubject', () => {
  it('a board, a built-in source or a registered one is something to check', () => {
    expect(preflightHasSubject({ components: [], boards: [{ id: 'uno', boardKind: 'arduino-uno' }] })).toBe(true);
    expect(preflightHasSubject({ components: [part('b', 'battery-9v')], boards: [] })).toBe(true);
    expect(preflightHasSubject({ components: [part('g', 'signal-generator')], boards: [] })).toBe(true);
    expect(preflightHasSubject({ components: [part('p', 'power-supply')], boards: [] })).toBe(true);
    expect(preflightHasSubject({ components: [part('bat', PACK)], boards: [] })).toBe(true);
  });

  it('passive parts alone are not', () => {
    expect(preflightHasSubject({ components: [part('r1', 'resistor'), part('d1', 'led')], boards: [] })).toBe(false);
  });
});

describe('verifyCircuitFromStore on a board-less canvas powered by a registered pack', () => {
  const before = useSimulatorStore.getState();
  afterEach(() => {
    useSimulatorStore.setState({ components: before.components, wires: before.wires, boards: before.boards } as never);
    vi.restoreAllMocks();
  });

  it('checks it: the pack shorted by a wire is a short circuit', { timeout: 30_000 }, async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    useSimulatorStore.setState({
      components: [part('bat', PACK)],
      wires: [
        {
          id: 'w1',
          start: { componentId: 'bat', pinName: '+', x: 0, y: 0 },
          end: { componentId: 'bat', pinName: '−', x: 0, y: 0 },
          color: '#666',
          waypoints: [],
        },
      ],
      boards: [],
    } as never);
    const result = await verifyCircuitFromStore();
    expect(result, 'the pre-flight ran').not.toBeNull();
    expect(result!.errors.find((e) => e.code === 'short-circuit' && e.componentId === 'bat')).toBeDefined();
  });
});
