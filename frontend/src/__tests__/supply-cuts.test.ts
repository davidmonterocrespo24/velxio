/**
 * A board whose program switches off what feeds some of its supply pads (simulation/supplyCuts.ts): what is on
 * them has no supply, in the circuit and on the buses, and gets it back. On the netlist, ngspice, and the bus
 * registry, with a stock ESP32 whose 3V3 pad is taken to be such a one.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { BoardKind } from '../types/board';
import type { Wire } from '../types/wire';
import { BusRegistry } from '../simulation/buses/registry';
import type { I2cTarget, NetResolver, SpiDevice } from '../simulation/buses/types';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { runNetlist } from '../simulation/spice/runNetlist';
import { buildInputFromStore, liveParts, type StoreSnapshot } from '../simulation/spice/storeAdapter';
import { setSupplyCuts } from '../simulation/supplyCuts';

type Part = StoreSnapshot['components'][number];

const part = (id: string, metadataId: string, properties: Record<string, unknown> = {}): Part => ({ id, metadataId, properties });
const METER = part('m', 'instr-voltmeter');

/** An ESP32 `b` with an Uno `u` beside it, wired as told: `3V3` is a pad of the first, `r:1` a leg of a part or a pad of the second. */
function circuit(deadPads: string[], parts: Part[], wires: Array<[string, string]>) {
  const end = (at: string) => {
    const [componentId, pinName] = at.includes(':') ? at.split(':') : ['b', at];
    return { componentId: componentId!, pinName: pinName!, x: 0, y: 0 };
  };
  const { netlist, pinNetMap } = buildNetlist(
    buildInputFromStore({
      components: parts,
      wires: wires.map(([a, b], i): Wire => ({ id: `w${i}`, start: end(a), end: end(b), waypoints: [], color: '#0f0' })),
      boards: [
        { id: 'b', boardKind: 'esp32' as BoardKind, pinStates: {}, deadPads },
        { id: 'u', boardKind: 'arduino-uno' as BoardKind, pinStates: {} },
      ],
    }),
  );
  return async (at: string) => (await runNetlist(netlist)).dcValue(`v(${pinNetMap.get(at)})`);
}

describe('a supply pad that gives nothing', { timeout: 60_000 }, () => {
  const LIGHT: Array<[string, string]> = [['3V3', 'r:1'], ['r:2', 'd:A'], ['d:C', 'GND'], ['m:V+', '3V3'], ['m:V-', 'GND']];
  const lamp = [part('r', 'resistor', { value: '220' }), part('d', 'led', { color: 'red' }), METER];

  it('leaves a light on it dark, which it lights while it gives', async () => {
    const [on, off] = [circuit([], lamp, LIGHT), circuit(['3V3'], lamp, LIGHT)];
    expect(await on('m:V+')).toBeCloseTo(3.3, 3);
    expect(await on('d:A')).toBeGreaterThan(1.5);
    expect(await off('m:V+')).toBeCloseTo(0, 3);
    expect(await off('d:A')).toBeCloseTo(0, 3);
  });

  it.each([
    ['on the pad', [], ['3V3', 'p:VCC']],
    ['behind a closed switch', [part('sw', 'slide-switch', { value: 0 })], ['3V3', 'sw:1'], ['sw:2', 'p:VCC']],
  ] as Array<[string, Part[], ...Array<[string, string]>]>)("is not made good by a part's own VCC pin %s", async (_where, more, ...feed) => {
    const parts = [part('p', 'potentiometer', { value: 1023 }), METER, ...more];
    const wires: Array<[string, string]> = [...feed, ['p:GND', 'GND'], ['m:V+', 'p:VCC'], ['m:V-', 'GND']];
    expect(await circuit([], parts, wires)('m:V+')).toBeCloseTo(3.3, 2);
    expect(await circuit(['3V3'], parts, wires)('m:V+')).toBeCloseTo(0, 2);
  });

  it('is held up by another supply that is wired to it', async () => {
    const wires: Array<[string, string]> = [['3V3', 'u:3.3V'], ['m:V+', '3V3'], ['m:V-', 'GND'], ['GND', 'u:GND.1']];
    expect(await circuit(['3V3'], [METER], wires)('m:V+')).toBeCloseTo(3.3, 3);
  });
});

describe('a part with no supply because of it', () => {
  const dark = new Set<string>();
  afterEach(() => {
    dark.clear();
    setSupplyCuts(null);
  });
  const cut = () => setSupplyCuts({ deadPads: () => [], isDark: (id) => dark.has(id) });

  it('is out of the circuit, like one that burnt out', () => {
    const parts = [part('a', 'led'), part('b', 'led'), part('c', 'led')];
    expect(liveParts({ components: parts })).toBe(parts);
    cut();
    dark.add('b');
    const ids = (burntComponents?: Set<string>) => liveParts({ components: parts, burntComponents }).map(({ id }) => id);
    expect(ids()).toEqual(['a', 'c']);
    expect(ids(new Set(['a']))).toEqual(['c']);
  });

  it('is on no bus, without a word about its wires, and back on it with the supply', () => {
    const PINS: Record<string, number> = { SDA: 21, SCL: 22, SCK: 18, MOSI: 23, CS: 5, RX: 16 };
    const resolver: NetResolver = {
      resolve: (ref) => ({ kind: 'board', boardId: 'b', pin: ref.kind === 'board' ? ref.pin : PINS[ref.pinName]! }),
      boardKind: () => 'esp32',
      boards: () => ['b'],
    };
    const buses = new BusRegistry();
    const notes: string[] = [];
    buses.onDiagnostic((d) => notes.push(d.message));
    buses.setResolver(resolver);
    const sensor: I2cTarget = { start: () => true, write: () => true, read: () => 0, stop: () => {} };
    const panel: SpiDevice = { transfer: () => 0xff, writeOnly: true };
    buses.attachI2c({ owner: 'sensor', addresses: [0x40], pins: { sda: 'SDA', scl: 'SCL' } }, sensor);
    buses.attachSpi({ owner: 'panel:display', componentId: 'panel', pins: { sck: 'SCK', mosi: 'MOSI', cs: 'CS' } }, panel);
    buses.attachUart({ owner: 'printer', pins: { rx: 'RX' } }, { receive: () => {} } as never);
    const placed = () => [buses.i2cPlacement('sensor'), buses.placement('panel:display'), buses.uartPlacement('printer')?.rx].map(Boolean);
    expect(placed()).toEqual([true, true, true]);

    cut();
    for (const id of ['sensor', 'panel', 'printer']) dark.add(id);
    buses.netlistChanged();
    expect(placed()).toEqual([false, false, false]);

    dark.clear();
    buses.netlistChanged();
    expect(placed()).toEqual([true, true, true]);
    expect(notes).toEqual([]);
  });
});
