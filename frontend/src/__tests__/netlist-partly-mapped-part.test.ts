/**
 * A part mapped by only some of its pins is in the netlist on those pins and
 * on no other.
 *
 * Every wired pin of a part the netlist maps counted as backed by a real
 * element: its net became "sourced" (so the solved level is thresholded into
 * a board input on it) and was joined to the part's other nets (so a
 * capacitor there made a PWM pad that reached the part reactive). That is
 * right for a resistor or a relay, whose cards touch every pin. A gear motor
 * with an encoder is in the netlist by its winding alone: its encoder lines
 * are driven by the part's own code (registerMappedPartDrivesPins) and
 * nothing in the deck sits on them. Counted as backed, an encoder line read
 * the level of a node with nothing on it, and a capacitor on it was taken for
 * one on the winding.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { registerMappedPartDrivesPins, registerSpiceMapper, type Mapper } from '../simulation/spice/componentToSpice';
import type { BuildNetlistInput } from '../simulation/spice/types';

/** A winding between W1 and W2; SIG is not in the cards. */
const winding: Mapper = (comp, netLookup) => {
  const a = netLookup('W1');
  const b = netLookup('W2');
  if (!a || !b) return null;
  return { cards: [`R_${comp.id}_w ${a} ${b} 100`], modelsUsed: new Set() };
};

beforeAll(() => {
  registerSpiceMapper('test-partly-mapped', winding);
  registerMappedPartDrivesPins('test-partly-mapped');
  registerSpiceMapper('test-wholly-mapped', winding);
});

/** The part's winding between pin 9 and GND, its SIG line on pin 2; with `cap`, a capacitor from that line to ground. */
function input(metadataId: string, cap: boolean): BuildNetlistInput {
  const wires: BuildNetlistInput['wires'] = [];
  const wire = (a: [string, string], b: [string, string]) =>
    wires.push({
      id: `w${wires.length}`,
      start: { componentId: a[0], pinName: a[1] },
      end: { componentId: b[0], pinName: b[1] },
    });
  wire(['b', '9'], ['m', 'W1']);
  wire(['m', 'W2'], ['b', 'GND']);
  wire(['m', 'SIG'], ['b', '2']);
  if (cap) {
    wire(['c1', '1'], ['b', '2']);
    wire(['c1', '2'], ['b', 'GND']);
  }
  return {
    components: [
      { id: 'm', metadataId, properties: {} },
      ...(cap ? [{ id: 'c1', metadataId: 'capacitor', properties: { value: '100n' } }] : []),
    ],
    wires,
    boards: [
      {
        id: 'b',
        vcc: 5,
        pins: { '9': { type: 'pwm', duty: 0.5 } },
        groundPinNames: ['GND'],
        vccPinNames: ['5V'],
      },
    ],
    analysis: { kind: 'op' },
  };
}

describe('a part mapped by only some of its pins', () => {
  it('leaves the line its own code drives unsourced: nothing in the deck sits on it', () => {
    const built = buildNetlist(input('test-partly-mapped', false));
    const sig = built.pinNetMap.get('m:SIG')!;
    expect(sig).toBeTruthy();
    expect(built.sourcedNets.has(sig)).toBe(false);
  });

  it('does not join that line to its winding: a capacitor on it is not on the pad that feeds the winding', () => {
    const built = buildNetlist(input('test-partly-mapped', true));
    // The pad reaches a resistor and nothing that stores energy: its PWM is
    // its two levels, not its mean.
    expect([...built.staticPads]).toContain('v_b_9');
  });

  it('a net is not taken for the part\'s because the part\'s id spells its name', () => {
    // Nets are named n0, n1, ...; the cards carry the part's id in their
    // element names. An id with a segment that reads like a net must not
    // make that net the part's.
    const built = buildNetlist(input('test-partly-mapped', false));
    const sig = built.pinNetMap.get('m:SIG')!;
    const spelled = input('test-partly-mapped', false);
    spelled.components[0]!.id = `x-${sig}-y`;
    for (const w of spelled.wires) {
      for (const end of [w.start, w.end]) if (end.componentId === 'm') end.componentId = `x-${sig}-y`;
    }
    const again = buildNetlist(spelled);
    const sigAgain = again.pinNetMap.get(`x-${sig}-y:SIG`)!;
    expect(sigAgain).toBe(sig);
    expect(again.sourcedNets.has(sigAgain)).toBe(false);
  });

  it('a part mapped by all of its pins still counts every wired pin (negative control)', () => {
    const bare = buildNetlist(input('test-wholly-mapped', false));
    expect(bare.sourcedNets.has(bare.pinNetMap.get('m:SIG')!)).toBe(true);
    // Its SIG net is the part's own, so the capacitor there is in the
    // network of the pad that feeds it.
    const withCap = buildNetlist(input('test-wholly-mapped', true));
    expect([...withCap.staticPads]).not.toContain('v_b_9');
  });
});
