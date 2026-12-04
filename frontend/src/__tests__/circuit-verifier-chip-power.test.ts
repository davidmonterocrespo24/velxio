/**
 * circuitVerifier: a chip-backed part (registerChipBackedPart, the 74HC595 on
 * the sn74hc595 model) takes its power on its own pads.
 *
 * The chip host runs the model whether or not VCC is wired, and the
 * unpowered-net rules only judge the pins that are wired, so a 74HC595 whose
 * VCC was left open passed the Run check with no finding at all while a real
 * one would do nothing. The verifier now names the open supply (or ground)
 * pad, read from the part's own pin list, so a part an overlay registers is
 * covered the same way. A pad seated in an empty breadboard column counts as
 * open. The user-programmed custom chip stays self-powered.
 */
import { describe, it, expect } from 'vitest';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import { recordChipBackedPart } from '../simulation/customChips/chipBackedParts';
import { BOARD_PIN_GROUPS } from '../simulation/spice/boardPinGroups';
import { registerInternalNetGroups } from '../utils/breadboardNets';
import type { BoardForSpice, BuildNetlistInput } from '../simulation/spice/types';
// Registers the '74hc595' chip-backed part, as the app does at startup.
import '../simulation/parts/ChipParts';

type Comp = BuildNetlistInput['components'][number];
type Wire = BuildNetlistInput['wires'][number];

/** An ESP32 DevKit as storeAdapter builds it. */
function esp32(): BoardForSpice {
  const g = BOARD_PIN_GROUPS.esp32;
  return {
    id: 'esp32',
    boardKind: 'esp32',
    vcc: g.vcc,
    pins: {
      '23': { type: 'digital', v: 3.3 },
      '18': { type: 'digital', v: 0 },
      '5': { type: 'digital', v: 0 },
    },
    groundPinNames: g.gnd,
    vccPinNames: g.vcc_pins,
    auxPinNames: g.aux?.pins,
    auxVolts: g.aux?.volts,
  };
}

const w = (id: string, a: [string, string], b: [string, string]): Wire => ({
  id,
  start: { componentId: a[0], pinName: a[1] },
  end: { componentId: b[0], pinName: b[1] },
});
const part = (id: string, metadataId: string, properties: Record<string, unknown> = {}): Comp => ({
  id,
  metadataId,
  properties,
});

/** A shift register clocked by the ESP32, Q0 lighting an LED behind 220 ohm. */
const shiftRegister = (): Comp[] => [
  part('sr', '74hc595'),
  part('r1', 'resistor', { value: '220' }),
  part('led1', 'led', { color: 'red' }),
];
const dataWires: Wire[] = [
  w('d1', ['esp32', '23'], ['sr', 'DS']),
  w('d2', ['esp32', '18'], ['sr', 'SHCP']),
  w('d3', ['esp32', '5'], ['sr', 'STCP']),
  w('d4', ['sr', 'Q0'], ['r1', '1']),
  w('d5', ['r1', '2'], ['led1', 'A']),
  w('d6', ['led1', 'C'], ['esp32', 'GND.1']),
];
const vccWire = w('p1', ['sr', 'VCC'], ['esp32', '3V3']);
const gndWire = w('p2', ['sr', 'GND'], ['esp32', 'GND.2']);

async function findings(
  components: Comp[],
  wires: Wire[],
  boards: BoardForSpice[] = [esp32()],
  config: Parameters<typeof verifyCircuit>[1] = {},
) {
  const r = await verifyCircuit({ components, wires, boards, analysis: { kind: 'op' } }, config);
  return [...r.errors, ...r.warnings];
}
const missingOf = (fs: Awaited<ReturnType<typeof findings>>, id: string) =>
  fs.filter((f) => f.code === 'missing-connection' && f.componentId === id);

describe('verifyCircuit: a chip-backed part without its supply', () => {
  it('names the open VCC of a 74HC595 whose data pins are wired', async () => {
    const fs = await findings(shiftRegister(), [...dataWires, gndWire]);
    const missing = missingOf(fs, 'sr');
    expect(missing).toHaveLength(1);
    expect(missing[0]!.severity).toBe('warning');
    expect(missing[0]!.message).toMatch(
      /^74hc595 sr is wired up but its VCC pin connects to nothing/,
    );
    expect(missing[0]!.message).toContain('no power');
    expect(missing[0]!.message).toContain(
      "Wire VCC to the supply its logic runs from, the board's 5V or 3V3 pin.",
    );
    // No em dash in what the person reads.
    expect(missing[0]!.message).not.toContain('—');
  });

  it('names VCC and GND when both are open, and nothing once both are wired', async () => {
    const open = missingOf(await findings(shiftRegister(), dataWires), 'sr');
    expect(open.map((f) => f.message.match(/its (\w+) pin/)?.[1])).toEqual(['VCC', 'GND']);
    expect(open[1]!.message).toContain("Wire GND to the board's GND.");

    const wired = await findings(shiftRegister(), [...dataWires, vccWire, gndWire]);
    expect(missingOf(wired, 'sr')).toEqual([]);
  });

  it('says nothing about a chip that is only placed, not wired yet', async () => {
    const fs = await findings([part('sr', '74hc595')], []);
    expect(missingOf(fs, 'sr')).toEqual([]);
  });

  it('counts a VCC seated in an empty breadboard column as open, and one the column feeds as wired', async () => {
    // Every pin of the seated chip has a seat wire to the hole under it.
    const seat = (pin: string, hole: string) => w(`bb-${pin}`, ['sr', pin], ['bb1', hole]);
    const seated: Wire[] = [
      seat('DS', '10t.a'),
      seat('VCC', '11t.a'),
      seat('GND', '12t.a'),
      seat('SHCP', '13t.a'),
      seat('STCP', '14t.a'),
      w('j1', ['esp32', '23'], ['bb1', '10t.c']),
      w('j2', ['esp32', 'GND.1'], ['bb1', '12t.c']),
      w('j3', ['esp32', '18'], ['bb1', '13t.c']),
      w('j4', ['esp32', '5'], ['bb1', '14t.c']),
    ];
    const comps = [part('bb1', 'breadboard'), part('sr', '74hc595')];

    const open = missingOf(await findings(comps, seated), 'sr');
    expect(open).toHaveLength(1);
    expect(open[0]!.message).toContain('its VCC pin connects to nothing');

    const fed = await findings(comps, [...seated, w('j5', ['esp32', '3V3'], ['bb1', '11t.e'])]);
    expect(missingOf(fed, 'sr')).toEqual([]);

    // Seated with nothing else wired: not a mistake yet.
    const onlySeated = seated.filter((x) => x.id.startsWith('bb-'));
    expect(missingOf(await findings(comps, onlySeated), 'sr')).toEqual([]);
  });

  it("a VCC tied only to the chip's own MR pin is still open", async () => {
    const fs = await findings(shiftRegister(), [
      ...dataWires,
      gndWire,
      w('m1', ['sr', 'VCC'], ['sr', 'MR']),
    ]);
    expect(missingOf(fs, 'sr').map((f) => f.message.match(/its (\w+) pin/)?.[1])).toEqual(['VCC']);
  });

  it('covers a part registered from outside, with VDD / VSS pads (a CMOS counter)', async () => {
    recordChipBackedPart('test-cmos-counter', {
      wasmBase64: '',
      pins: ['CLK', 'Q0', 'VSS', 'VDD'],
      outputs: ['Q0'],
    });
    const counter = part('u1', 'test-cmos-counter');
    const clocked = w('c1', ['esp32', '23'], ['u1', 'CLK']);
    const open = missingOf(
      await findings([counter], [clocked, w('c2', ['u1', 'VSS'], ['esp32', 'GND'])]),
      'u1',
    );
    expect(open).toHaveLength(1);
    expect(open[0]!.message).toMatch(
      /^test-cmos-counter u1 is wired up but its VDD pin connects to nothing/,
    );

    const fed = await findings(
      [counter],
      [clocked, w('c2', ['u1', 'VSS'], ['esp32', 'GND']), w('c3', ['u1', 'VDD'], ['esp32', '3V3'])],
    );
    expect(missingOf(fed, 'u1')).toEqual([]);
  });

  it('counts a VCC on a carrier pad that a seated board sits on as connected', async () => {
    // A carrier a board plugs into (a socket), which joins its two GND pads
    // itself: the wire walk crosses such a part like a strip. The board's
    // 3V3 pad is on the carrier's 3V3 with no wire drawn, which only the
    // canvas knows (VerifierConfig.socketSeatedPad, from the seating).
    registerInternalNetGroups('test-socket-carrier', (pin) => (/^GND/.test(pin) ? 'gnd' : null));
    const comps = [...shiftRegister(), part('car', 'test-socket-carrier')];
    const wires = [...dataWires, gndWire, w('s1', ['sr', 'VCC'], ['car', '3V3'])];

    // The board is seated: its 3V3 is on the carrier's.
    const seated = (id: string, pin: string) => id === 'car' && pin === '3V3';
    expect(
      missingOf(await findings(comps, wires, [esp32()], { socketSeatedPad: seated }), 'sr'),
    ).toEqual([]);

    // Nothing seated there: the carrier pad is a dead end, VCC is open.
    const open = missingOf(
      await findings(comps, wires, [esp32()], { socketSeatedPad: () => false }),
      'sr',
    );
    expect(open.map((f) => f.message.match(/its (\w+) pin/)?.[1])).toEqual(['VCC']);
  });

  it('leaves the user-programmed custom chip alone: it is self-powered', async () => {
    const fs = await findings(
      [part('cc', 'custom-chip')],
      [w('k1', ['esp32', '23'], ['cc', 'IN']), w('k2', ['cc', 'GND'], ['esp32', 'GND'])],
    );
    expect(fs.filter((f) => f.componentId === 'cc')).toEqual([]);
  });

  it('keeps a chip-backed part NOT self-powered: its VCC on a net nothing feeds is unpowered', async () => {
    // No board, no source: VCC feeds an LED, and nothing feeds VCC.
    const wires = [
      w('a', ['sr', 'VCC'], ['r1', '1']),
      w('b', ['r1', '2'], ['led1', 'A']),
      w('c', ['led1', 'C'], ['sr', 'GND']),
    ];
    const fs = await findings(shiftRegister(), wires, []);
    expect(
      fs.some(
        (f) => f.code === 'unpowered-net' && f.componentId === 'sr' && /VCC pin/.test(f.message),
      ),
    ).toBe(true);
    // The custom chip in the same place drives its pins: no finding at all.
    const asCustom = shiftRegister().map((c) => (c.id === 'sr' ? part('sr', 'custom-chip') : c));
    expect(await findings(asCustom, wires, [])).toEqual([]);
  });
});
