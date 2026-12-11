/**
 * A latch the digital engine ran keeps its state when the circuit moves to
 * ngspice (velxio/velxio-prod#250). The two engines powered a fresh SR latch
 * of two NANDs up in opposite states (digital Q = 0, analog Q = 1), so adding
 * a voltmeter to it flipped Q. The digital engine records each gate output
 * (latchHandoff) and the analog deck seeds a latch it has no memory of from
 * it; a remembered state still wins, and another canvas's levels never count.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import {
  clearGateOutputs,
  digitalPowerUpLevels,
  gateOutputLevel,
  recordGateOutputs,
} from '../simulation/digital/latchHandoff';
import { buildDigitalNetwork } from '../simulation/digital/digitalGateEngine';
import type { BuildNetlistInput } from '../simulation/spice/types';
import type { Wire } from '../types/wire';

const w = (id: string, a: [string, string], b: [string, string]) =>
  ({ id, start: { componentId: a[0], pinName: a[1] }, end: { componentId: b[0], pinName: b[1] } }) as Wire;
const dc = (id: string) => ({ id, metadataId: 'signal-generator', properties: { waveform: 'dc', offset: 5, amplitude: 0, frequency: 1 } });

const latch = (memory?: BuildNetlistInput['memory']): BuildNetlistInput => ({
  components: [
    dc('G1'),
    dc('G2'),
    { id: 'N1', metadataId: 'logic-gate-nand', properties: {} },
    { id: 'N2', metadataId: 'logic-gate-nand', properties: {} },
    { id: 'VM1', metadataId: 'instr-voltmeter', properties: {} },
  ],
  wires: [
    w('w1', ['G1', 'SIG'], ['N1', 'A']),
    w('w2', ['G2', 'SIG'], ['N2', 'B']),
    w('w3', ['N1', 'Y'], ['N2', 'A']),
    w('w4', ['N2', 'Y'], ['N1', 'B']),
    w('w5', ['N1', 'Y'], ['VM1', 'V+']),
    w('w6', ['G1', 'GND'], ['VM1', 'V-']),
    w('w7', ['G2', 'GND'], ['G1', 'GND']),
  ],
  boards: [],
  analysis: { kind: 'op' },
  memory,
});

function seeds(input: BuildNetlistInput): { q: number; qbar: number } {
  const { netlist, pinNetMap } = buildNetlist(input);
  const line = netlist.split('\n').find((l) => l.startsWith('.nodeset'))!;
  const at = (net: string) => Number(new RegExp(`V\\(${net}\\)=([-\\d.]+)`).exec(line)![1]);
  return { q: at(pinNetMap.get('N1:Y')!), qbar: at(pinNetMap.get('N2:Y')!) };
}

describe('a latch handed from the digital engine to ngspice (#250)', () => {
  beforeEach(() => clearGateOutputs());

  it('starts where the digital engine left it', () => {
    recordGateOutputs(7, new Map<string, 0 | 1>([['N1:Y', 0], ['N2:Y', 1]]));
    expect(seeds(latch({ handoff: (k) => gateOutputLevel(7, k) }))).toEqual({ q: 0, qbar: 5 });
    recordGateOutputs(7, new Map<string, 0 | 1>([['N1:Y', 1], ['N2:Y', 0]]));
    expect(seeds(latch({ handoff: (k) => gateOutputLevel(7, k) }))).toEqual({ q: 5, qbar: 0 });
  });

  it('a remembered state wins over the handoff', () => {
    recordGateOutputs(7, new Map<string, 0 | 1>([['N1:Y', 0], ['N2:Y', 1]]));
    const nodes = new Map([['N1:Y', 5], ['N2:Y', 0]]);
    expect(seeds(latch({ nodes, handoff: (k) => gateOutputLevel(7, k) }))).toEqual({ q: 5, qbar: 0 });
  });

  it("another canvas's levels are not handed on", () => {
    recordGateOutputs(7, new Map<string, 0 | 1>([['N1:Y', 0], ['N2:Y', 1]]));
    expect(gateOutputLevel(8, 'N1:Y')).toBeUndefined();
    // With nothing handed on, the deck's own power-up rule decides, as before.
    expect(seeds(latch({ handoff: (k) => gateOutputLevel(8, k) }))).toEqual(seeds(latch()));
  });
});

// velxio/velxio-prod#284: a project saved with the voltmeter already on the
// latch opens on ngspice, which had no digital state to inherit and seeded
// the latch by its own rule (Q = 1), while the same project without the
// voltmeter opens on the digital engine (Q = 0). With nothing handed on, the
// analog deck now starts from the digital engine's power-up of the same
// circuit without its probes.
describe('a latch that opens on ngspice powers up as the digital engine does (#284)', () => {
  beforeEach(() => clearGateOutputs());

  const digitalLevels = (input: BuildNetlistInput) => {
    const parts = input.components.filter((c) => c.metadataId !== 'instr-voltmeter');
    const net = buildDigitalNetwork(parts as never, input.wires as never);
    expect(net.ok).toBe(true);
    return { q: net.readNet(net.netOf('N1', 'Y')!), qbar: net.readNet(net.netOf('N2', 'Y')!) };
  };

  it('the levels are the digital engine\'s, voltmeter or not', () => {
    const input = latch();
    const levels = digitalPowerUpLevels(input.components as never, input.wires as never);
    expect({ q: levels.get('N1:Y'), qbar: levels.get('N2:Y') }).toEqual(digitalLevels(input));
  });

  it('the analog deck seeds the latch with them', () => {
    const input = latch();
    const levels = digitalPowerUpLevels(input.components as never, input.wires as never);
    const { q, qbar } = digitalLevels(input);
    expect(seeds(latch({ handoff: (k) => levels.get(k) }))).toEqual({ q: q * 5, qbar: qbar * 5 });
  });

  it('a circuit with a part the digital engine cannot model gives no levels', () => {
    const input = latch();
    const withOpamp = [...input.components, { id: 'U1', metadataId: 'opamp-lm358', properties: {} }];
    expect(digitalPowerUpLevels(withOpamp as never, input.wires as never).size).toBe(0);
  });

  it('an ammeter in series is a wire to the digital engine', () => {
    const input = latch();
    const comps = [...input.components, { id: 'AM1', metadataId: 'instr-ammeter', properties: {} }];
    // N2's output reaches N1's B through the ammeter instead of a wire.
    const wires = input.wires
      .filter((x) => x.id !== 'w4')
      .concat([w('w8', ['N2', 'Y'], ['AM1', 'A+']), w('w9', ['AM1', 'A-'], ['N1', 'B'])]);
    const levels = digitalPowerUpLevels(comps as never, wires as never);
    expect({ q: levels.get('N1:Y'), qbar: levels.get('N2:Y') }).toEqual(digitalLevels(input));
  });
});

