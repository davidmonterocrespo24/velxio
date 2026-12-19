/**
 * A relay's coil is a load with nothing on its contacts.
 *
 * The relay left the deck whole until COM was wired: a coil across a supply,
 * the first thing a relay is wired to, drew nothing, an ammeter in series
 * with it read 0 A, and the transistor or the pin that was to drive it
 * carried no current. A real 5 V / 70 ohm coil draws 71 mA whatever sits on
 * its contacts. Only the contacts need COM.
 *
 * Solved on the deck the builder emits, as spice-relay-coil-resistance does.
 */
import { describe, it, expect } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { runNetlist } from './helpers/testSolver';
import type { BuildNetlistInput } from '../simulation/spice/types';

type Lead = [string, string];

/** 5V -> ammeter -> COIL+, COIL- -> GND, and whatever `contacts` wires. */
function relayInput(contacts: Array<[Lead, Lead]>, extra: BuildNetlistInput['components'] = []): BuildNetlistInput {
  const wires: BuildNetlistInput['wires'] = [];
  const wire = (a: Lead, b: Lead) =>
    wires.push({
      id: `w${wires.length}`,
      start: { componentId: a[0], pinName: a[1] },
      end: { componentId: b[0], pinName: b[1] },
    });
  wire(['b', '5V'], ['amm', 'A+']);
  wire(['amm', 'A-'], ['rly', 'COIL+']);
  wire(['rly', 'COIL-'], ['b', 'GND']);
  for (const [a, b] of contacts) wire(a, b);
  return {
    components: [
      { id: 'rly', metadataId: 'relay', properties: { coil_voltage: 5, coil_resistance: 70 } },
      { id: 'amm', metadataId: 'instr-ammeter', properties: {} },
      ...extra,
    ],
    wires,
    boards: [{ id: 'b', vcc: 5, pins: {}, groundPinNames: ['GND'], vccPinNames: ['5V'] }],
    analysis: { kind: 'op' },
  };
}

describe('a relay coil with nothing on its contacts', () => {
  it('draws its coil current from the supply', { timeout: 60_000 }, async () => {
    const { netlist } = buildNetlist(relayInput([]));
    expect(netlist).toMatch(/^R_rly_coil /m);
    expect(netlist).toMatch(/^L_rly_coil /m);
    // No contact is wired: no switch, and no control node for one.
    expect(netlist).not.toMatch(/^S_rly_/m);
    expect(netlist).not.toMatch(/^B_rly_coilv /m);
    const cooked = await runNetlist(netlist);
    // 5 V over 70 ohm.
    expect(cooked.dcValue('i(v_amm_sense)')).toBeCloseTo(5 / 70, 4);
  });

  it('with NO wired and COM not, it is still only the coil', { timeout: 60_000 }, async () => {
    const built = buildNetlist(
      relayInput([[['rly', 'NO'], ['rload', '1']], [['rload', '2'], ['b', 'GND']]], [
        { id: 'rload', metadataId: 'resistor', properties: { value: '1000' } },
      ]),
    );
    const { netlist } = built;
    // A switch needs both of its ends: none is emitted on a net that is not there.
    expect(netlist).not.toMatch(/^S_rly_/m);
    expect(netlist).not.toMatch(/\bnull\b/);
    const cooked = await runNetlist(netlist);
    expect(cooked.dcValue('i(v_amm_sense)')).toBeCloseTo(5 / 70, 4);
  });

  it('a throw wired with nothing on COM is no node of the relay: a board input on it is left alone', () => {
    // NO straight to a board input, COM in the air. Nothing in the deck sits
    // on that net, so it is not "sourced": the solve's level of an empty node
    // is not thresholded into the pin. With the coil's cards counted on
    // every wired pin, it was.
    const built = buildNetlist(relayInput([[['rly', 'NO'], ['b', '2']]]));
    const no = built.pinNetMap.get('rly:NO')!;
    expect(no).toBeTruthy();
    expect(built.sourcedNets.has(no)).toBe(false);
    // The coil's own net is.
    expect(built.sourcedNets.has(built.pinNetMap.get('rly:COIL+')!)).toBe(true);
  });

  it('with COM and NO wired the contact closes, as before', { timeout: 60_000 }, async () => {
    const { netlist } = buildNetlist(
      relayInput(
        [
          [['b', '5V'], ['rly', 'NO']],
          [['rly', 'COM'], ['rload', '1']],
          [['rload', '2'], ['b', 'GND']],
        ],
        [{ id: 'rload', metadataId: 'resistor', properties: { value: '1000' } }],
      ),
    );
    expect(netlist).toMatch(/^S_rly_no /m);
    expect(netlist).toMatch(/^B_rly_coilv /m);
    const cooked = await runNetlist(netlist);
    const comNet = /^S_rly_no (\S+) /m.exec(netlist)![1]!;
    expect(cooked.dcValue(`v(${comNet})`)).toBeGreaterThan(4.9);
  });
});
