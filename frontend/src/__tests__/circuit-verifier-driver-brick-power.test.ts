/**
 * circuitVerifier: a load on the outputs of a driver that declares internal
 * nets is powered through the driver.
 *
 * The power-reachability rules leave a breadboard out of their regions: its
 * strips are folded into the nets already and it conducts nowhere else. Every
 * part that declares internal nets was treated that way, and a motor driver
 * module does declare them (a header shorted to its screws, two grounds
 * joined). So nothing reached what hung on its screws, and a motor there got
 * "No power source reaches" in a circuit that runs. A part that drives loads
 * off pads of its own (registerChipLikePads), or that the netlist maps, is a
 * part like any other beside its internal nets: its supply reaches its
 * outputs. A part that only joins pads is still left out.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import { registerChipLikePads } from '../simulation/customChips/chipLikePads';
import { BOARD_PIN_GROUPS } from '../simulation/spice/boardPinGroups';
import { registerInternalNetGroups } from '../utils/breadboardNets';
import { registerSpiceMapper } from '../simulation/spice/componentToSpice';
import type { BoardForSpice, BuildNetlistInput } from '../simulation/spice/types';

type Comp = BuildNetlistInput['components'][number];
type Wire = BuildNetlistInput['wires'][number];

function esp32(): BoardForSpice {
  const g = BOARD_PIN_GROUPS.esp32;
  return {
    id: 'esp32',
    boardKind: 'esp32',
    vcc: g.vcc,
    pins: { '23': { type: 'digital', v: 3.3 } },
    groundPinNames: g.gnd,
    vccPinNames: g.vcc_pins,
    auxPinNames: g.aux?.pins,
    auxVolts: g.aux?.volts,
  };
}

const w = (id: string, a: [string, string], b: [string, string]): Wire => ({
  id,
  start: { componentId: a[0], pinName: a[1] },
  end: { componentId: b[0], pinName: b[1] },
});
const part = (id: string, metadataId: string, properties: Record<string, unknown> = {}): Comp => ({
  id,
  metadataId,
  properties,
});

beforeAll(() => {
  // A driver brick: its two grounds are one node, and its model drives the
  // two screws.
  registerInternalNetGroups('test-driver-brick', (pad) => (pad === 'GND' || pad === 'GND2' ? 'gnd' : null));
  registerChipLikePads('test-driver-brick', ['M+', 'M-']);
  // A driver the netlist maps, with no pad of its own declared: its output
  // follows its input through a resistance, and its two grounds are one node.
  registerInternalNetGroups('test-mapped-driver', (pad) => (pad === 'GND' || pad === 'GND2' ? 'gnd' : null));
  registerSpiceMapper('test-mapped-driver', (comp, netLookup) => {
    const vcc = netLookup('VCC');
    const out = netLookup('OUT');
    return vcc && out ? { cards: [`R_${comp.id}_on ${vcc} ${out} 1`], modelsUsed: new Set() } : null;
  });
  // A terminal block: each way joins its two screws and nothing else.
  registerInternalNetGroups('test-terminal-block', (pad) => (/^[12][AB]$/.test(pad) ? `way${pad[0]}` : null));
});

async function unpowered(components: Comp[], wires: Wire[]): Promise<string[]> {
  const r = await verifyCircuit({ components, wires, boards: [esp32()], analysis: { kind: 'op' } }, {});
  return [...r.errors, ...r.warnings].filter((f) => f.code === 'unpowered-net').map((f) => f.message);
}

/** A load between the brick's screws. */
const load = (): Comp[] => [part('drv', 'test-driver-brick'), part('rl', 'resistor', { value: '100' })];
const loadWires: Wire[] = [w('l1', ['drv', 'M+'], ['rl', '1']), w('l2', ['rl', '2'], ['drv', 'M-'])];

describe('a load on a driver brick that declares internal nets', () => {
  it('is powered through the brick when the brick is', { timeout: 60_000 }, async () => {
    const wires = [
      ...loadWires,
      w('p1', ['drv', 'VCC'], ['esp32', '3V3']),
      w('p2', ['drv', 'GND'], ['esp32', 'GND.1']),
      w('p3', ['drv', 'SIG'], ['esp32', '23']),
    ];
    expect(await unpowered(load(), wires)).toEqual([]);
  });

  it('is still reported when nothing powers the brick', { timeout: 60_000 }, async () => {
    // The brick and its load on a canvas of their own: no source anywhere.
    const found = await unpowered(load(), loadWires);
    expect(found.length).toBe(1);
    expect(found[0]).toMatch(/No power source reaches/);
  });
});

describe('a driver with internal nets that the netlist maps', () => {
  it('powers the load on its output too', { timeout: 60_000 }, async () => {
    const components = [part('drv', 'test-mapped-driver'), part('rl', 'resistor', { value: '100' })];
    const wires = [
      w('p1', ['drv', 'VCC'], ['esp32', '3V3']),
      w('p2', ['drv', 'GND'], ['esp32', 'GND.1']),
      w('l1', ['drv', 'OUT'], ['rl', '1']),
      w('l2', ['rl', '2'], ['drv', 'GND2']),
    ];
    expect(await unpowered(components, wires)).toEqual([]);
  });
});

describe('a part that only joins pads is still left out of the regions', () => {
  // Way 1 of the block is fed from the board; way 2 is not, and a load hangs
  // on it alone.
  const block = (): Comp[] => [
    part('tb', 'test-terminal-block'),
    part('rl', 'resistor', { value: '100' }),
    part('j', 'junction'),
  ];
  const onWayTwo: Wire[] = [
    w('p1', ['tb', '1A'], ['esp32', '3V3']),
    w('l1', ['tb', '2B'], ['rl', '1']),
    w('l2', ['rl', '2'], ['j', 'J']),
  ];

  it('the block does not carry power from one way to the next: a load on the unfed way is unpowered', { timeout: 60_000 }, async () => {
    // Were the block taken for a part that conducts across all of its pads,
    // the 3V3 on way 1 would reach the load on way 2 and nothing be said.
    const found = await unpowered(block(), onWayTwo);
    expect(found.length).toBe(1);
    expect(found[0]).toMatch(/resistor rl/);
  });

  it('a load fed through one way is powered: its two screws are folded into one net', { timeout: 60_000 }, async () => {
    const wires = [
      w('p1', ['tb', '1A'], ['esp32', '3V3']),
      w('l1', ['tb', '1B'], ['rl', '1']),
      w('l2', ['rl', '2'], ['esp32', 'GND.1']),
    ];
    expect(await unpowered(block(), wires)).toEqual([]);
  });
});
