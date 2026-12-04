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
import { clearGateOutputs, gateOutputLevel, recordGateOutputs } from '../simulation/digital/latchHandoff';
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
