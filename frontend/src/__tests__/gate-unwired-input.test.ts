/**
 * A logic gate with an input left unwired reads that input LOW, as the
 * digital engine does (velxio/velxio-prod#287). The analog netlist left the
 * whole gate out instead, so its output read 0 V whatever the gate: in the
 * book's chapter 17 logic probe, deleting the probe tip dropped two gates and
 * turned the wrong LED on.
 */
import { describe, it, expect } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import { runNetlist } from './helpers/testSolver';

type Part = { id: string; metadataId: string; properties: Record<string, unknown> };
type Link = [string, string, string, string];

const supply: Part = { id: 'ps1', metadataId: 'power-supply', properties: { mode: 'dc', voltage: 5, currentLimit: 1 } };

/** The gate's output on a 10 k load to ground, its wired inputs on the 5 V rail. */
async function outputVolts(metadataId: string, wired: string[], all: string[], prefix = ''): Promise<number> {
  const parts: Part[] = [supply, { id: 'g1', metadataId, properties: {} }, { id: 'rl', metadataId: 'resistor', properties: { value: '10k' } }];
  const links: Link[] = [['g1', `${prefix}Y`, 'rl', '1'], ['rl', '2', 'ps1', 'GND']];
  for (const pin of all) if (wired.includes(pin)) links.push(['ps1', 'SIG', 'g1', `${prefix}${pin}`]);
  if (metadataId.startsWith('ic-')) links.push(['ps1', 'SIG', 'g1', 'VCC'], ['g1', 'GND', 'ps1', 'GND']);
  const wires = links.map(([a, pa, b, pb], i) => ({
    id: `w${i}`,
    start: { componentId: a, pinName: pa, x: 0, y: 0 },
    end: { componentId: b, pinName: pb, x: 0, y: 0 },
    color: '#666',
    waypoints: [],
  }));
  const input = buildInputFromStore({ components: parts, wires, boards: [] } as never);
  const built = buildNetlist({ ...input, analysis: { kind: 'op' } } as never);
  const net = built.pinNetMap.get(`g1:${prefix}Y`);
  expect(net, 'the output is in the deck').toBeDefined();
  expect(built.netlist, 'the gate is in the deck').toMatch(/^B_g1/m);
  return (await runNetlist(built.netlist)).dcValue(`v(${net})`);
}

describe('an unwired gate input reads LOW (#287)', () => {
  it('a NOT with its input unwired drives HIGH', { timeout: 60_000 }, async () => {
    expect(await outputVolts('logic-gate-not', [], ['A'])).toBeGreaterThan(4.5);
  });

  it('a NAND with one input HIGH and one unwired drives HIGH', { timeout: 60_000 }, async () => {
    expect(await outputVolts('logic-gate-nand', ['A'], ['A', 'B'])).toBeGreaterThan(4.5);
  });

  it('an AND with one input HIGH and one unwired drives LOW', { timeout: 60_000 }, async () => {
    expect(await outputVolts('logic-gate-and', ['A'], ['A', 'B'])).toBeLessThan(0.5);
  });

  it('a 3-input NOR with every input unwired drives HIGH', { timeout: 60_000 }, async () => {
    expect(await outputVolts('logic-gate-nor-3', [], ['A', 'B', 'C'])).toBeGreaterThan(4.5);
  });

  it('a 74HC00 gate with one input unwired drives HIGH', { timeout: 60_000 }, async () => {
    expect(await outputVolts('ic-74hc00', ['A'], ['A', 'B'], '1')).toBeGreaterThan(4.5);
  });

  it('a 74HC04 inverter with its input unwired drives HIGH', { timeout: 60_000 }, async () => {
    expect(await outputVolts('ic-74hc04', [], ['A'], '1')).toBeGreaterThan(4.5);
  });
});
