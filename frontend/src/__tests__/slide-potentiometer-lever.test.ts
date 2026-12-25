// @vitest-environment jsdom
/**
 * A sketch reads the lever of a slide potentiometer where it stands.
 *
 * Wired to VCC and GND the part is a divider in the netlist, and every solve
 * writes its SIG into the ADC. The mapper took `value`, which is where the
 * lever stands (0 to 100), for the ohms of the track, and the lever for always
 * in the middle: every sketch read half the supply wherever the lever stood,
 * and with the lever at its start the part was 2 ohms across the 5 V.
 *
 * The part also wrote the lever's volts itself at each move, solve or no
 * solve: the reading went right for a moment and back to half. Once a solve
 * feeds the pad the part leaves it alone, as the rotary one does
 * (esp32-knob-single-writer.test.ts).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { componentToSpice } from '../simulation/spice/componentToSpice';
import { BOARD_PIN_GROUPS } from '../simulation/spice/boardPinGroups';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import { getBoardSimulator, useSimulatorStore } from '../store/useSimulatorStore';
import { useElectricalStore } from '../store/useElectricalStore';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/ComplexParts';
import { connectAnalogInputsToMcu } from '../simulation/spice/connectAnalogInputsToMcu';
import { runNetlist } from './helpers/testSolver';

/** An Uno with the part on 5V, A0 and GND, as the canvas hands it to the solver. */
function lever(properties: Record<string, unknown>) {
  const g = BOARD_PIN_GROUPS['arduino-uno'];
  const wire = (id: string, a: [string, string], b: [string, string]) => ({ id, start: { componentId: a[0], pinName: a[1] }, end: { componentId: b[0], pinName: b[1] } });
  return {
    components: [{ id: 'fader', metadataId: 'slide-potentiometer', properties }],
    wires: [wire('w1', ['fader', 'VCC'], ['uno', '5V']), wire('w2', ['fader', 'SIG'], ['uno', 'A0']), wire('w3', ['fader', 'GND'], ['uno', 'GND.1'])],
    boards: [{ id: 'uno', boardKind: 'arduino-uno', vcc: g.vcc, pins: {}, groundPinNames: g.gnd, vccPinNames: g.vcc_pins }],
    analysis: { kind: 'op' as const },
  };
}
async function voltsAtA0(properties: Record<string, unknown>): Promise<number> {
  const { netlist, pinNetMap } = buildNetlist(lever(properties));
  return (await runNetlist(netlist)).dcValue(`v(${pinNetMap.get('uno:A0')})`);
}

describe('a slide potentiometer on 5V, A0 and GND', () => {
  it('gives A0 the share of the supply where the lever stands', { timeout: 60_000 }, async () => {
    for (const [value, volts] of [[0, 0], [10, 0.5], [50, 2.5], [84, 4.2], [100, 5]]) {
      expect(await voltsAtA0({ value }), `lever at ${value}`).toBeCloseTo(volts, 2);
    }
  });

  it('goes by its own min and max, and texts are numbers too', { timeout: 60_000 }, async () => {
    expect(await voltsAtA0({ min: 0, max: 1023, value: 256 })).toBeCloseTo((256 / 1023) * 5, 2);
    expect(await voltsAtA0({ min: '-50', max: '50', value: '25' })).toBeCloseTo(3.75, 2);
  });

  it('is 10 kohm across the supply wherever the lever stands: no short circuit at its ends', { timeout: 60_000 }, async () => {
    for (const value of [0, 100]) {
      const found = await verifyCircuit(lever({ value }), {});
      expect(found.errors.map((e) => e.code), `lever at ${value}`).toEqual([]);
    }
  });

  it('keeps `position` in per cent where a circuit says it, and is at its start with a value that is no number', () => {
    const cards = (properties: Record<string, unknown>) =>
      componentToSpice({ id: 'f', metadataId: 'slide-potentiometer', properties } as never, ((pin: string) => pin.toLowerCase()) as never, { vcc: 5 } as never)!.cards.map((c) => Number(c.split(' ').at(-1)));
    expect(cards({ value: '10k', position: 25 })).toEqual([7500, 2500]);
    expect(cards({ value: '10k' })).toEqual([10_000, 1]);
    expect(cards({ value: 20, total: '1k' })).toEqual([800, 200]);
  });
});

describe('the part and the solve do not both write the pad', () => {
  const undo: Array<() => void> = [];
  afterEach(() => { for (const off of undo.splice(0).reverse()) off(); useElectricalStore.getState().reset(); });

  it('the part writes until a solve feeds the pad, and then leaves it alone', () => {
    const id = useSimulatorStore.getState().addBoard('esp32' as never, 0, 0);
    undo.push(() => useSimulatorStore.getState().removeBoard?.(id));
    const writes: number[] = [];
    (getBoardSimulator(id) as unknown as { bridge: { setAdc(ch: number, mv: number): void } }).bridge.setAdc = (_ch, mv) => void writes.push(mv);
    let moved: () => void = () => {};
    const el = { min: 0, max: 100, value: 0, addEventListener: (_e: string, fn: () => void) => { moved = fn; }, removeEventListener: () => {} };
    PartSimulationRegistry.get('slide-potentiometer')!.attachEvents!(el as never, getBoardSimulator(id) as never, (pin: string) => (pin === 'SIG' ? 34 : null), 'fader');
    const push = (value: number) => { el.value = value; moved(); };
    undo.push(connectAnalogInputsToMcu());

    push(50);
    expect(writes.at(-1)).toBeCloseTo(1650, 6);
    useElectricalStore.getState().setSolveResult({
      ...useElectricalStore.getState(),
      nodeVoltages: { n_sig: 1.65, n_vcc: 3.3 },
      pinNetMap: new Map([[`${id}:34`, 'n_sig'], ['fader:SIG', 'n_sig']]),
      sourcedNets: new Set(['n_sig', 'n_vcc']),
    });
    writes.length = 0;
    push(80);
    expect(writes).toEqual([]);
  });
});
