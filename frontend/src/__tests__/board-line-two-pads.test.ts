/**
 * A board can bring one line of its chip out on two pads: PA5 on both headers
 * of a Nucleo, A4 beside AREF on an Uno R3, D13 on a Nano's ICSP header. They
 * are copper between them, one net with one driver. The netlist had a net and
 * a driver for each: a bare LED on one pad pulled it to 1.87 V while the other
 * read 3.28 V, and two loads were driven through half the pin's resistance.
 */
import { describe, it, expect, vi } from 'vitest';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import type { CircuitSimulationService } from '../simulation/spice/CircuitSimulationService';
import { samePads } from '../simulation/spice/collectPinStates';
import { connectMcuEdgesToService } from '../simulation/spice/connectMcuEdgesToService';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import type { PinSourceState } from '../simulation/spice/types';
import { pinCurrentFindings } from '../simulation/verify/pinCurrent';
import { findSourceConflicts } from '../simulation/verify/circuitVerifier';
import { useElectricalStore } from '../store/useElectricalStore';
import { getBoardPinManager, useSimulatorStore } from '../store/useSimulatorStore';
import { solveInput } from './helpers/solveInput';

type Part = { id: string; metadataId: string; properties: Record<string, unknown> };
const wire = (id: string, a: string, b: string) => {
  const end = (s: string) => ({ componentId: s.slice(0, s.indexOf(':')), pinName: s.slice(s.indexOf(':') + 1) });
  return { id, start: end(a), end: end(b) };
};
const resistor = (id: string, ohms: number): Part => ({ id, metadataId: 'resistor', properties: { value: String(ohms) } });

function inputOf(kind: string, pins: Record<string, PinSourceState>, parts: Part[], wires: ReturnType<typeof wire>[]) {
  return {
    ...buildInputFromStore({
      components: parts,
      wires: wires as never,
      boards: [{ id: 'b', boardKind: kind as never, pinStates: pins }],
    }),
    analysis: { kind: 'op' as const },
  };
}

async function solve(...args: Parameters<typeof inputOf>) {
  const input = inputOf(...args);
  const { netlist, pinNetMap } = buildNetlist(input);
  const solved = await solveInput(input);
  return {
    netlist,
    volts: (pin: string) => solved.nodeVoltages[pinNetMap.get(`b:${pin}`)!]!,
    amps: (pin: string) => -solved.branchCurrents[`v_b_${pin}`.toLowerCase()]!,
    findings: pinCurrentFindings([{ id: 'b', boardKind: args[0] }], solved.branchCurrents, pinNetMap),
    conflicts: findSourceConflicts(netlist, input),
  };
}

const DIGITAL = (v: number): PinSourceState => ({ type: 'digital', v });

describe('the pads that are one line', () => {
  it.each([
    ['arduino-uno', ['A4', 'A4.2', 'A5'], [['A4', 'A4.2']]],
    ['arduino-nano', ['13', 'D2', '13.2', '12'], [['13', '13.2']]],
    ['arduino-mega', ['20', 'SDA', '21'], [['20', 'SDA']]],
    ['stm32-olimex-h405', ['PA5', 'PA5.1', 'PA6', 'PC13.1', 'PC13'], [['PA5', 'PA5.1'], ['PC13.1', 'PC13']]],
    ['stm32-bluepill', ['PA5', 'PB5', 'PA5'], []],
  ])('%s: %j', (kind, pads, lines) => {
    expect(samePads(kind as never, pads)).toEqual(lines);
  });

  it.each(['arduino-uno', 'stm32-olimex-h405', 'raspberry-pi-pico', 'esp32'])(
    '%s: grounds and supplies are no lines of the chip',
    (kind) => {
      expect(samePads(kind as never, ['GND', 'GND.1', 'GND.2', '5V', '5V.1', '3V3', '3V3.1', '3.3V', 'VIN'])).toEqual([]);
    },
  );
});

describe('a line on two pads in the solve', () => {
  const twoLoads = (kind: string, a: string, b: string, state: PinSourceState) =>
    solve(kind, { [a]: state, [b]: state }, [resistor('r1', 300), resistor('r2', 1000)], [
      wire('w1', `b:${a}`, 'r1:1'),
      wire('w2', 'r1:2', 'b:GND'),
      wire('w3', `b:${b}`, 'r2:1'),
      wire('w4', 'r2:2', 'b:GND'),
    ]);

  it('one voltage on both, and one driver for the current of both', async () => {
    const { volts, amps, findings, conflicts } = await twoLoads('stm32-olimex-h405', 'PA5', 'PA5.1', DIGITAL(3.3));
    // 300 || 1000 = 230.8 ohms, behind the pin's 50.
    const load = (300 * 1000) / 1300;
    expect(volts('PA5')).toBeCloseTo((3.3 * load) / (load + 50), 3);
    expect(volts('PA5.1')).toBe(volts('PA5'));
    expect(amps('PA5') + amps('PA5.1')).toBeCloseTo(3.3 / (load + 50), 5);
    expect(findings.map((f) => f.pinName)).toEqual(['PA5']); // 11.8 mA, once
    expect(conflicts).toEqual([]);
  });

  it('an ideal pin too: two sources on one net are no conflict', async () => {
    // The Pico has no output resistance here, and its GP26 pad is also A0.
    const { volts, conflicts, netlist } = await twoLoads('raspberry-pi-pico', 'GP26', 'A0', DIGITAL(3.3));
    expect(volts('GP26')).toBeCloseTo(3.3, 6);
    expect(volts('A0')).toBe(volts('GP26'));
    expect(conflicts).toEqual([]);
    expect(netlist).toMatch(/^V_b_A0 pad_b_A0 0 DC 3\.3$/m);
  });

  it('each driven pad keeps a source of its name, for its edges and its readers', async () => {
    const { netlist } = await twoLoads('stm32-olimex-h405', 'PA5', 'PA5.1', { type: 'pwm', duty: 0.25 });
    expect(netlist.match(/^V_b_PA5(?:\.1)? .*$/gm)).toEqual([
      'V_b_PA5 pad_b_PA5 0 DC 0.825',
      'V_b_PA5.1 pad_b_PA5.1 0 DC 0.825',
    ]);
    expect(netlist.match(/^R_b_PA5.*_out .*$/gm)).toHaveLength(1);
  });

  it('the deck lists the source of each of them, for the edges that alter it', () => {
    // A name that stopped at the dot left 'V_b_A4.2' off the list: the pad was
    // none the service knew, and its edges built the netlist again.
    const ofPads = (input: ReturnType<typeof inputOf>) =>
      buildNetlist(input).voltageSources.filter((name) => name.startsWith('V_b_'));
    const load = [resistor('r1', 1000)];
    const wires = [wire('w1', 'b:A4.2', 'r1:1'), wire('w2', 'r1:2', 'b:GND.1')];
    expect(ofPads(inputOf('arduino-uno', { 'A4.2': DIGITAL(5) }, load, wires))).toEqual([
      'V_b_A4.2',
    ]);

    const both = { PA5: DIGITAL(3.3), 'PA5.1': DIGITAL(3.3) };
    const onTwo = [
      wire('w1', 'b:PA5', 'r1:1'),
      wire('w2', 'r1:2', 'b:GND'),
      wire('w3', 'b:PA5.1', 'r1:1'),
    ];
    expect(ofPads(inputOf('stm32-olimex-h405', both, load, onTwo))).toEqual([
      'V_b_PA5',
      'V_b_PA5.1',
    ]);
  });

  it('one internal pull-up: a 45k to ground on the other pad halves it', async () => {
    const pull: PinSourceState = { type: 'input', pull: 1 };
    const { volts, netlist } = await solve('stm32-olimex-h405', { PA5: pull, 'PA5.1': pull }, [resistor('r1', 45_000), resistor('r2', 1e9)], [
      wire('w1', 'b:PA5.1', 'r1:1'),
      wire('w2', 'r1:2', 'b:GND'),
      wire('w3', 'b:PA5', 'r2:1'),
      wire('w4', 'r2:2', 'b:GND'),
    ]);
    expect(netlist.match(/^R_pull_/gm)).toHaveLength(1);
    expect(volts('PA5')).toBeCloseTo(1.65, 2);
    expect(volts('PA5.1')).toBe(volts('PA5'));
  });

  it('a part that drives one pad is read on the other', async () => {
    const { volts } = await solve('arduino-uno', {}, [resistor('r1', 1000), resistor('r2', 1000), resistor('r3', 1e9)], [
      wire('w1', 'b:5V', 'r1:1'),
      wire('w2', 'r1:2', 'b:A4'),
      wire('w3', 'b:A4', 'r2:1'),
      wire('w4', 'r2:2', 'b:GND.1'),
      wire('w5', 'b:A4.2', 'r3:1'),
      wire('w6', 'r3:2', 'b:GND.1'),
    ]);
    expect(volts('A4')).toBeCloseTo(2.5, 3);
    expect(volts('A4.2')).toBe(volts('A4'));
  });

  it('a jumper between the two pads changes nothing', async () => {
    const pads = { PA5: DIGITAL(3.3), 'PA5.1': DIGITAL(3.3) };
    const { volts, conflicts } = await solve('stm32-olimex-h405', pads, [resistor('r1', 450)], [
      wire('w0', 'b:PA5', 'b:PA5.1'),
      wire('w1', 'b:PA5.1', 'r1:1'),
      wire('w2', 'r1:2', 'b:GND'),
    ]);
    expect(volts('PA5')).toBeCloseTo(2.97, 3);
    expect(conflicts).toEqual([]);
  });
});

describe('a line on two pads in the running circuit', () => {
  it('each edge reaches each pad once, however often the netlist was rebuilt, and none after', () => {
    const service = { handleMcuEdge: vi.fn(), notePadChange: vi.fn(), tick: vi.fn() };
    useSimulatorStore.getState().addBoard('arduino-nano', 0, 0, 'n');
    const stop = connectMcuEdgesToService(service as unknown as CircuitSimulationService);
    for (let i = 0; i < 20; i++) {
      // A rebuild publishes a new map, and every listener is made again.
      useElectricalStore.setState({ pinNetMap: new Map([['n:13', 'net0'], ['n:13.2', 'net0'], ['n:7', 'net1']]) });
    }
    const pins = getBoardPinManager('n')!;
    pins.triggerPinChange(13, true, 'mcu');
    pins.triggerPinChange(13, false, 'mcu');
    const edges = service.handleMcuEdge.mock.calls.map(([, pad, high]) => `${pad} ${high ? 'high' : 'low'}`);
    expect(edges.sort()).toEqual(['13 high', '13 low', '13.2 high', '13.2 low']);

    pins.updatePwm(13, 0.5);
    expect(service.notePadChange).toHaveBeenCalledTimes(1);

    stop();
    pins.updatePwm(13, 0);
    pins.triggerPinChange(13, true, 'mcu');
    expect(service.handleMcuEdge).toHaveBeenCalledTimes(4);
    expect(service.notePadChange).toHaveBeenCalledTimes(1);
    useSimulatorStore.getState().removeBoard('n');
    useElectricalStore.getState().reset();
  });
});
