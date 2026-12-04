/**
 * registerHandSwitch: a part a private build ships whose contacts a person
 * works on the canvas (a latching button, a selector) is a hand switch as a
 * pushbutton is. Its cards are the deck's hand contacts (NetlistBuilder,
 * handContacts), which the circuit service blanks to tell a press from any
 * other rebuild (velxio/velxio-prod#107), and a canvas that stores energy is
 * told how long a press settles (AnalysisMode.switchSettleS). An id nobody
 * registered is neither, as before.
 */
import { describe, it, expect } from 'vitest';
import {
  isHandSwitch,
  registerHandSwitch,
  registerSpiceMapper,
  type Mapper,
} from '../simulation/spice/componentToSpice';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { buildInputFromStore, type StoreSnapshot } from '../simulation/spice/storeAdapter';
import type { AnalysisMode } from '../simulation/spice/types';

/** A latching contact between 1 and 2: closed while `closed` is true. */
const latch: Mapper = (comp, netLookup) => {
  const a = netLookup('1');
  const b = netLookup('2');
  if (!a || !b) return null;
  return {
    cards: [`R_${comp.id}_k ${a} ${b} ${comp.properties.closed ? 0.01 : 1e9}`],
    modelsUsed: new Set(),
  };
};
const SWITCH = 'test-registered-latch';
const UNREGISTERED = 'test-unregistered-latch';
registerSpiceMapper(SWITCH, latch);
registerSpiceMapper(UNREGISTERED, latch);

const switchSettleOf = (a: AnalysisMode): number | undefined =>
  a.kind === 'ac' ? undefined : a.switchSettleS;

type Wire = StoreSnapshot['wires'][number];
const w = (id: string, a: [string, string], b: [string, string]): Wire =>
  ({
    id,
    start: { componentId: a[0], pinName: a[1] },
    end: { componentId: b[0], pinName: b[1] },
  }) as Wire;

/** 5 V through the contact into 10 kΩ and 100 µF: an RC a press starts. */
function canvas(switchId: string): StoreSnapshot {
  return {
    components: [
      { id: 'src', metadataId: 'signal-generator', properties: { waveform: 'dc', offset: 5 } },
      { id: 'k1', metadataId: switchId, properties: { closed: false } },
      { id: 'r1', metadataId: 'resistor', properties: { value: '10k' } },
      { id: 'c1', metadataId: 'capacitor', properties: { value: '100u' } },
    ],
    wires: [
      w('w1', ['src', 'SIG'], ['k1', '1']),
      w('w2', ['k1', '2'], ['r1', '1']),
      w('w3', ['r1', '2'], ['c1', '1']),
      w('w4', ['c1', '2'], ['src', 'GND']),
    ],
    boards: [],
  };
}

describe('registerHandSwitch', () => {
  it('makes the id a hand switch, and leaves the built-in ones and other ids as they were', () => {
    const id = 'test-registered-later';
    expect(isHandSwitch(id)).toBe(false);
    registerHandSwitch(id);
    expect(isHandSwitch(id)).toBe(true);
    for (const builtIn of ['pushbutton', 'pushbutton-6mm', 'slide-switch'])
      expect(isHandSwitch(builtIn)).toBe(true);
    expect(isHandSwitch(UNREGISTERED)).toBe(false);
  });

  it("a registered switch's cards are the deck's hand contacts; an unregistered one's are not", () => {
    registerHandSwitch(SWITCH);
    const registered = buildNetlist(buildInputFromStore(canvas(SWITCH)));
    expect([...registered.handContacts]).toEqual(['r_k1_k']);
    const unregistered = buildNetlist(buildInputFromStore(canvas(UNREGISTERED)));
    expect([...unregistered.handContacts]).toEqual([]);
  });

  it('a canvas with a registered switch and a capacitor is told how long a press settles', () => {
    registerHandSwitch(SWITCH);
    const registered = buildInputFromStore(canvas(SWITCH)).analysis;
    expect(registered.kind).toBe('op');
    expect(switchSettleOf(registered)).toBeGreaterThan(0);
    expect(switchSettleOf(buildInputFromStore(canvas(UNREGISTERED)).analysis)).toBeUndefined();
  });
});
