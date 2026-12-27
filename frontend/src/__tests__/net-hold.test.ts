/**
 * How well a net is held (BuildNetlistResult.netHold), for the pads that read
 * it: 'firm' when no pad's own pull can move it, 'open' when there is nothing
 * on it but contacts that are open, 'pull' when only the pulls of the pads on
 * it have it, and none of them when only a solve can tell.
 */
import { describe, expect, it } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import type { BoardForSpice } from '../simulation/spice/types';

type Part = [id: string, metadataId: string, properties?: Record<string, unknown>];

/** What holds the net of pad 4 of a 3.3 V board with these parts and wires on it. */
function hold(parts: Part[], wires: Array<[string, string]>, pins: BoardForSpice['pins'] = {}) {
  const end = (at: string) => {
    const [componentId, pinName] = at.includes(':') ? at.split(':') : ['mcu', at];
    return { componentId: componentId!, pinName: pinName! };
  };
  const { netHold, pinNetMap } = buildNetlist({
    components: parts.map(([id, metadataId, properties = {}]) => ({ id, metadataId, properties })),
    wires: wires.map(([a, b], i) => ({ id: `w${i}`, start: end(a), end: end(b) })),
    boards: [{ id: 'mcu', vcc: 3.3, pins, groundPinNames: ['GND'], vccPinNames: ['3V3'] }],
    analysis: { kind: 'op' },
  });
  return netHold.get(pinNetMap.get('mcu:4')!);
}

const through = (ohms: number, to = 'GND') =>
  [[['r', 'resistor', { value: String(ohms) }]], [['4', 'r:1'], ['r:2', to]]] as [Part[], Array<[string, string]>];
const key = (pressed: boolean): Part => ['k', 'pushbutton', { pressed }];
const onKey: Array<[string, string]> = [['4', 'k:1.l'], ['k:2.l', 'GND']];

describe('what holds the net of a pad', () => {
  it.each<[string, Part[], Array<[string, string]>, BoardForSpice['pins']?]>([
    ['a pressed button', [key(true)], onKey],
    ['100 ohm to ground', ...through(100)],
    ['10 kohm to the supply', ...through(10_000, '3V3')],
    ['a divider', [['a', 'resistor', { value: '4700' }], ['b', 'resistor', { value: '4700' }]], [['3V3', 'a:1'], ['a:2', '4'], ['4', 'b:1'], ['b:2', 'GND']]],
    ['an output of the board', [['r', 'resistor', { value: '220' }]], [['4', 'r:1'], ['r:2', '5']], { '5': { type: 'digital', v: 0 } }],
  ])('%s holds it firm', (_what, parts, wires, pins) => {
    expect(hold(parts, wires, pins)).toBe('firm');
  });

  it.each<[string, Part[], Array<[string, string]>]>([
    ['a button nobody presses', [key(false)], onKey],
    ['a button and the capacitor that debounces it', [key(false), ['c', 'capacitor', { value: '100n' }]], [...onKey, ['4', 'c:1'], ['c:2', 'GND']]],
    ['an open button behind a resistor', [key(false), ['r', 'resistor', { value: '1000' }]], [['4', 'r:1'], ['r:2', 'k:1.l'], ['k:2.l', 'GND']]],
    ['the gate of a transistor', [['m', 'mosfet-2n7000']], [['4', 'm:G'], ['m:S', 'GND']]],
  ])('nothing does behind %s', (_what, parts, wires) => {
    expect(hold(parts, wires)).toBe('open');
  });

  const up: BoardForSpice['pins'][string] = { type: 'input', pull: 1 };
  it.each<[string, Part[], Array<[string, string]>]>([
    ['an open button', [key(false)], onKey],
    ['an open button behind a resistor', [key(false), ['r', 'resistor', { value: '1000' }]], [['4', 'r:1'], ['r:2', 'k:1.l'], ['k:2.l', 'GND']]],
    ['the pull of another pad across an open button', [key(false)], [['4', 'k:1.l'], ['k:2.l', '5']]],
  ])('its own pull does with %s on it', (_what, parts, wires) => {
    expect(hold(parts, wires, { '4': up, '5': up })).toBe('pull');
  });

  // The contact of a relay is open or closed as the solve decides.
  it.each<[string, Part[], Array<[string, string]>, BoardForSpice['pins']?]>([
    ['a resistor its pull can beat', ...through(47_000)],
    ['a resistor its pull can beat, and its pull', ...through(47_000), { '4': up }],
    ['the pull of another pad', ...through(1000, '5'), { '5': up }],
    ['its own pull and that of another pad', ...through(1000, '5'), { '4': up, '5': up }],
    ["its own pull and that of another pad over a relay's contact", [['k1', 'relay']], [['4', 'k1:NO'], ['k1:COM', '5'], ['k1:COIL+', '6'], ['k1:COIL-', 'GND']], { '4': up, '5': up, '6': { type: 'digital', v: 3.3 } }],
    ['the collector of a transistor', [['q', 'bjt-2n2222']], [['4', 'q:C'], ['q:E', 'GND'], ['q:B', '5']], { '5': { type: 'digital', v: 0 } }],
    ["a relay's contact", [['k1', 'relay']], [['4', 'k1:NO'], ['k1:COM', '3V3'], ['k1:COIL+', '5'], ['k1:COIL-', 'GND']], { '5': { type: 'digital', v: 3.3 } }],
    ['a diode', [['d', 'diode']], [['4', 'd:A'], ['d:C', 'GND']]],
  ])('only a solve can tell with %s on it', (_what, parts, wires, pins) => {
    expect(hold(parts, wires, pins)).toBeUndefined();
  });
});
