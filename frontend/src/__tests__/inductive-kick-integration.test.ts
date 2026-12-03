/**
 * A coil a transistor switches off, without a flyback diode, with the step a
 * 50 Hz square wave gets (velxio/velxio-prod#246). The trapezoidal rule
 * carried the ringing after the drain's avalanche as an oscillation that
 * never decays: the coil read -555 mA after the MOSFET opened, where it falls
 * to zero (a fine run rings to -0.6 mA). The deck now integrates with Gear.
 */
import { describe, it, expect } from 'vitest';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { runNetlist } from './helpers/testSolver';

const w = (id: string, a: [string, string], b: [string, string]) => ({ id, start: { componentId: a[0], pinName: a[1] }, end: { componentId: b[0], pinName: b[1] } });

function kick(withTransistor = true) {
  const components: Array<{ id: string; metadataId: string; properties: Record<string, unknown> }> = [
    { id: 'PS1', metadataId: 'power-supply', properties: { voltage: 5 } },
    { id: 'R1', metadataId: 'resistor', properties: { value: '100' } },
    { id: 'L1', metadataId: 'inductor', properties: { value: '100m' } },
    { id: 'A1', metadataId: 'instr-ammeter', properties: {} },
    { id: 'G1', metadataId: 'signal-generator', properties: { waveform: 'square', frequency: 50, amplitude: 2.5, offset: 2.5 } },
  ];
  const wires = [
    w('w1', ['PS1', 'SIG'], ['R1', '1']), w('w2', ['R1', '2'], ['L1', '1']), w('w3', ['L1', '2'], ['A1', 'A+']),
    w('w7', ['G1', 'GND'], ['PS1', 'GND']),
  ];
  if (withTransistor) {
    components.push({ id: 'M1', metadataId: 'mosfet-2n7000', properties: {} });
    wires.push(w('w4', ['A1', 'A-'], ['M1', 'D']), w('w5', ['M1', 'S'], ['PS1', 'GND']), w('w6', ['G1', 'SIG'], ['M1', 'G']));
  } else {
    wires.push(w('w4', ['A1', 'A-'], ['G1', 'SIG']));
  }
  return buildNetlist(buildInputFromStore({ components, wires, boards: [] } as never));
}

describe('a coil switched off by a MOSFET (#246)', () => {
  it('integrates with Gear, and its current falls to zero instead of ringing to -555 mA', { timeout: 120_000 }, async () => {
    const { netlist } = kick();
    expect(netlist).toMatch(/^\.options method=gear maxord=2$/m);
    const r = await runNetlist(netlist);
    const i = r.vec('i(v_a1_sense)') as number[];
    const t = r.vec('time') as number[];
    const start = Number(netlist.split('\n').find((l) => l.startsWith('.tran'))!.split(/\s+/)[3] ?? 0);
    const window = i.filter((_, k) => t[k]! >= start);
    expect(Math.min(...window) * 1e3).toBeGreaterThan(-5);
    expect(Math.max(...window) * 1e3).toBeCloseTo(48.9, 0);
  });

  it('a coil with no transistor keeps the default method', () => {
    expect(kick(false).netlist).not.toMatch(/\.options/);
  });
});
