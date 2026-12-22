/**
 * The resistors a board has soldered on its own pads (registerBoardPadLoads),
 * in the circuit of what is wired there.
 *
 * Without them a meter or an open button on such a pad solved at 0 V, and the
 * connector pushed that LOW over the level the board gives it
 * (velxio/velxio-prod#363). On the netlist and ngspice.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { BoardKind } from '../types/board';
import type { Wire } from '../types/wire';
import { registerBoardPadLoads, type PadLoad } from '../lib/proBoardRegistry';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { runNetlist } from '../simulation/spice/runNetlist';
import { buildInputFromStore, type StoreSnapshot } from '../simulation/spice/storeAdapter';

type Part = StoreSnapshot['components'][number];
type PinState = StoreSnapshot['boards'][number]['pinStates'][string];

const OLIMEX = 'stm32-olimex-h405' as BoardKind;
const UNO = 'arduino-uno' as BoardKind;

afterEach(() => registerBoardPadLoads(OLIMEX, []));

/** An Olimex `b` with these resistors on it, and what is wired: `PC4` is a pad of it, `r:1` a leg of a part or a pad of the Uno `u`. */
function circuit(
  loads: PadLoad[],
  parts: Part[],
  wires: Array<[string, string]>,
  opts: { pins?: Record<string, PinState>; behindUno?: boolean } = {},
) {
  registerBoardPadLoads(OLIMEX, loads);
  const end = (at: string) => {
    const [componentId, pinName] = at.includes(':') ? at.split(':') : ['b', at];
    return { componentId: componentId!, pinName: pinName!, x: 0, y: 0 };
  };
  const board = { id: 'b', boardKind: OLIMEX, pinStates: opts.pins ?? {} };
  const built = buildNetlist(
    buildInputFromStore({
      components: parts,
      wires: wires.map(([a, b], i): Wire => ({ id: `w${i}`, start: end(a), end: end(b), waypoints: [], color: '#0f0' })),
      boards: opts.behindUno ? [{ id: 'u', boardKind: UNO, pinStates: {} }, board] : [board],
    }),
  );
  const netOf = (pad: string) => built.pinNetMap.get(`b:${pad}`)!;
  return {
    ...built,
    netOf,
    volts: async (pad: string) => (await runNetlist(built.netlist)).dcValue(`v(${netOf(pad)})`),
  };
}

const button = (id = 'sw'): Part => ({ id, metadataId: 'pushbutton', properties: { pressed: false } });
const resistor = (value: string): Part => ({ id: 'r', metadataId: 'resistor', properties: { value } });
const meter: Part = { id: 'm', metadataId: 'instr-voltmeter', properties: {} };

const UP: PadLoad = { pad: 'PC4', volts: 3.3, ohms: 4700 };
const DOWN: PadLoad = { pad: 'PC4', volts: 0, ohms: 10_000 };

describe('a resistor of the board on a wired pad', () => {
  it.each([
    ['to the supply', UP, 3.3],
    ['to ground', DOWN, 0],
    ['between the two', { pad: 'PC4', volts: 1.2, ohms: 1000 }, 1.2],
  ])('%s has the pad behind an open button', { timeout: 60_000 }, async (_where, load, volts) => {
    const c = circuit([load], [button()], [['PC4', 'sw:1.l'], ['sw:2.l', 'GND']]);
    expect(await c.volts('PC4')).toBeCloseTo(volts, 2);
    // No pull of the chip moves it.
    expect(c.netHold.get(c.netOf('PC4'))).toBe('firm');
  });

  it.each([
    ['a pull-up', UP, (3.3 * 10) / 14.7],
    ['a level between', { pad: 'PC4', volts: 1.2, ohms: 1000 }, (1.2 * 10) / 11],
  ])('%s makes a divider with a resistor to ground', { timeout: 60_000 }, async (_what, load, volts) => {
    const c = circuit([load], [resistor('10k')], [['PC4', 'r:1'], ['r:2', 'GND']]);
    expect(await c.volts('PC4')).toBeCloseTo(volts, 2);
  });

  it('gives way to the pin the sketch drives, and to a wire to a supply', { timeout: 60_000 }, async () => {
    const low = circuit([UP], [meter], [['PC4', 'm:V+'], ['m:V-', 'GND']], { pins: { PC4: { type: 'digital', v: 0 } } });
    // 0.7 mA into the pin
    expect(await low.volts('PC4')).toBeLessThan(0.05);
    const wired = circuit([DOWN], [meter], [['PC4', 'm:V+'], ['m:V-', 'GND'], ['PC4', '3V3']]);
    expect(await wired.volts('PC4')).toBeCloseTo(3.3, 3);
  });

  it('goes to the supply of its own board, behind another on the canvas', { timeout: 60_000 }, async () => {
    const c = circuit([UP], [meter], [['PC4', 'm:V+'], ['m:V-', 'GND'], ['u:GND.1', 'GND']], { behindUno: true });
    expect(await c.volts('PC4')).toBeCloseTo(3.3, 2);
  });

  it('is one for the line, on whichever of its pads a wire lands', { timeout: 60_000 }, async () => {
    const load: PadLoad = { pad: 'PB4', volts: 3.3, ohms: 10_000 };
    const half = async (pads: string[]) => {
      const c = circuit([load], [resistor('10k')], [...pads.map((p): [string, string] => [p, 'r:1']), ['r:2', 'GND']]);
      return c.volts(pads[0]!);
    };
    expect(await half(['PB4.1'])).toBeCloseTo(1.65, 2);
    expect(await half(['PB4', 'PB4.1'])).toBeCloseTo(1.65, 2);
  });

  it('is no source: a part with no model on the pad goes on driving it', () => {
    // A bare wire to another input: nothing of the circuit is on the net.
    const c = circuit([UP], [], [['PC4', 'PC5']]);
    expect(c.netlist).toMatch(/^R_b_PC4_/m);
    expect(c.sourcedNets.has(c.netOf('PC4'))).toBe(false);
  });

  it('is not in the circuit of a pad with no wire on it', () => {
    const wires: Array<[string, string]> = [['PC5', 'm:V+'], ['m:V-', 'GND']];
    const body = (netlist: string) => netlist.split('\n').slice(1);
    expect(body(circuit([UP], [meter], wires).netlist)).toEqual(body(circuit([], [meter], wires).netlist));
  });
});
