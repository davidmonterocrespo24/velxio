/**
 * Part ids in upper case, as every project of the book writes them (`D1`,
 * `A1`, `V1`): ngspice folds names to lower case and the solve stores the
 * currents that way, so a reader that looked them up with the id as written
 * found nothing. The LED stayed dark, the ammeter said "— no sense reading"
 * and the Run check passed an LED overcurrent and a short unseen
 * (velxio/velxio-prod#244).
 */
import { describe, it, expect } from 'vitest';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { readAmmeter } from '../simulation/spice/probes';
import { senseBranchKey } from '../simulation/spice/branchKey';
import { runNetlist } from './helpers/testSolver';
import type { BuildNetlistInput } from '../simulation/spice/types';
import type { Wire } from '../types/wire';

const w = (id: string, a: [string, string], b: [string, string]) =>
  ({ id, start: { componentId: a[0], pinName: a[1] }, end: { componentId: b[0], pinName: b[1] } }) as Wire;

const source = (id: string, volts = 5): BuildNetlistInput['components'][number] => ({
  id,
  metadataId: 'signal-generator',
  properties: { waveform: 'dc', offset: volts, amplitude: 0, frequency: 1 },
});

describe('part ids in upper case (#244)', () => {
  it('the Run check sees an LED overcurrent on D1', { timeout: 30_000 }, async () => {
    // 5 V -> 10 ohm -> LED -> GND: about 300 mA, far over the LED's rating.
    const result = await verifyCircuit({
      components: [source('V1'), { id: 'R1', metadataId: 'resistor', properties: { value: '10' } }, { id: 'D1', metadataId: 'led', properties: { color: 'red' } }],
      wires: [w('w1', ['V1', 'SIG'], ['R1', '1']), w('w2', ['R1', '2'], ['D1', 'A']), w('w3', ['D1', 'C'], ['V1', 'GND'])],
      boards: [],
      analysis: { kind: 'op' },
    });
    const err = result.errors.find((e) => e.code === 'led-overcurrent');
    expect(err, JSON.stringify(result.errors)).toBeDefined();
    expect(err!.componentId).toBe('D1');
  });

  it('the Run check sees a short across V1', { timeout: 30_000 }, async () => {
    const result = await verifyCircuit({
      components: [source('V1'), { id: 'R1', metadataId: 'resistor', properties: { value: '0.01' } }],
      wires: [w('w1', ['V1', 'SIG'], ['R1', '1']), w('w2', ['R1', '2'], ['V1', 'GND'])],
      boards: [],
      analysis: { kind: 'op' },
    });
    const codes = result.errors.map((e) => e.code);
    expect(codes, JSON.stringify(result.errors)).toContain('short-circuit');
  });

  it('the ammeter A1 reads the current the solve stored', { timeout: 30_000 }, async () => {
    // 9 V -> A1 -> 1 kOhm -> GND: 9 mA.
    const { netlist } = buildNetlist({
      components: [
        { id: 'B1', metadataId: 'battery-9v', properties: {} },
        { id: 'A1', metadataId: 'instr-ammeter', properties: {} },
        { id: 'R1', metadataId: 'resistor', properties: { value: '1000' } },
      ],
      wires: [w('w1', ['B1', '+'], ['A1', 'A+']), w('w2', ['A1', 'A-'], ['R1', '1']), w('w3', ['R1', '2'], ['B1', '−'])],
      boards: [],
      analysis: { kind: 'op' },
    });
    const result = await runNetlist(netlist);
    // Stored as CircuitSimulationService stores them: the names ngspice gives.
    const branchCurrents: Record<string, number> = {};
    for (const name of result.variableNames) {
      const m = name.match(/^i\((.+)\)$/i);
      if (m) branchCurrents[m[1]!.toLowerCase()] = result.dcValue(name);
    }
    const reading = readAmmeter({ id: 'A1', metadataId: 'instr-ammeter', properties: {} }, {
      nodeVoltages: {},
      branchCurrents,
      converged: true,
      error: null,
      solveMs: 0,
      submittedNetlist: netlist,
      pinNetMap: new Map(),
      analysisMode: 'op' as const,
    });
    expect(reading.display).not.toMatch(/no sense reading/);
    expect(reading.unit).toBe('mA');
    expect(reading.value).toBeCloseTo(9, 1);
  });

  it("the LED's key is the name of the sense source the netlist emits, folded", () => {
    const { netlist } = buildNetlist({
      components: [source('V1'), { id: 'R1', metadataId: 'resistor', properties: { value: '220' } }, { id: 'D1', metadataId: 'led', properties: { color: 'red' } }],
      wires: [w('w1', ['V1', 'SIG'], ['R1', '1']), w('w2', ['R1', '2'], ['D1', 'A']), w('w3', ['D1', 'C'], ['V1', 'GND'])],
      boards: [],
      analysis: { kind: 'op' },
    });
    const sense = netlist.split('\n').find((l) => /^V_D1_sense\b/.test(l));
    expect(sense, netlist).toBeDefined();
    expect(senseBranchKey('D1')).toBe(sense!.split(/\s+/)[0]!.toLowerCase());
  });
});
