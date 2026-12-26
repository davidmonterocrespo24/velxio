/**
 * The TP4056 module, solved as the Run button solves it: the cell feeds the
 * load with no USB (how the module is used most of the time), the charger
 * holds the output with no cell, the current stops at what is set and at
 * 4.2 V, and a battery that does not belong on B+ is left alone. The first
 * model gave 0 V in the first two, and 10.9 kV on IN+ in the last.
 */
import { describe, it, expect } from 'vitest';
import { buildPreflightSnapshot, type PreflightState } from '../simulation/verify/verifyFromStore';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import { solveInput } from './helpers/solveInput';

type Parts = PreflightState['components'];
const wire = (text: string, i: number) => {
  const [a, b] = text.split(' > ').map((end) => end.split(':'));
  return {
    id: `w${i}`,
    start: { componentId: a![0]!, pinName: a![1]! },
    end: { componentId: b![0]!, pinName: b![1]! },
  };
};
const supply = (id: string, voltage: number) => ({
  id,
  metadataId: 'power-supply',
  properties: { mode: 'dc', voltage, frequency: 50, currentLimit: 2 },
});
const resistor = (id: string, value: string) => ({ id, metadataId: 'resistor', properties: { value } });
const module = (chargeCurrent = '1') => ({ id: 'tp', metadataId: 'tp4056', properties: { chargeCurrent } });
const battery = (metadataId: string) => ({ id: 'bat', metadataId, properties: {} });

const USB = ['usb:SIG > tp:IN+', 'usb:GND > tp:IN-'];
const CELL = ['bat:+ > tp:B+', 'bat:− > tp:B-'];
const LOAD = ['tp:OUT+ > r:1', 'r:2 > tp:OUT-'];
/** A 3.7 V cell with 150 mOhm inside, made of parts that ship here. */
const LIPO = ['cell:SIG > esr:1', 'esr:2 > tp:B+', 'cell:GND > tp:B-'];
const lipo = (volts = 3.7) => [supply('cell', volts), resistor('esr', '0.15')];

async function run(components: Parts, wires: string[]) {
  const { snap, synthesizedPins } = buildPreflightSnapshot({ components, wires: wires.map(wire), boards: [] });
  const input = buildInputFromStore(snap);
  const check = await verifyCircuit(input, { synthesizedPins });
  const solve = await solveInput(input);
  const v = (pin: string) => {
    const net = solve.pinNetMap.get(pin) ?? '';
    return net === '0' ? 0 : (solve.nodeVoltages[net] ?? NaN);
  };
  return { errors: check.errors.map((e) => e.code), v, amps: solve.branchCurrents['v_tp_chg'] ?? 0 };
}

describe('TP4056 module', () => {
  it('feeds the load from the cell with no USB', async () => {
    const { v, errors } = await run([module(), battery('battery-coin-cell'), resistor('r', '1000')], [...CELL, ...LOAD]);
    expect(errors).toEqual([]);
    expect(v('tp:OUT+')).toBeCloseTo(2.97, 2);
  });

  it('holds the output near 4.2 V with USB and no cell', async () => {
    const { v, errors } = await run([module(), supply('usb', 5), resistor('r', '1000')], [...USB, ...LOAD]);
    expect(errors).toEqual([]);
    expect(v('tp:OUT+')).toBeCloseTo(4.2, 2);
  });

  it.each([['1', 1], ['0.5', 0.5], ['0.1', 0.1]])('charges a 3.7 V cell at the %s A that is set', async (set, amps) => {
    const got = await run([module(set), supply('usb', 5), ...lipo()], [...USB, ...LIPO]);
    expect(got.errors).toEqual([]);
    expect(got.amps).toBeCloseTo(amps, 2);
    expect(got.v('tp:B+')).toBeCloseTo(3.7 + 0.15 * amps, 1);
  });

  it('gives nothing to a full cell, nor with less than 4 V on the input', async () => {
    const full = await run([module(), supply('usb', 5), ...lipo(4.2)], [...USB, ...LIPO]);
    expect(Math.abs(full.amps)).toBeLessThan(0.001);
    const low = await run([module(), supply('usb', 3.9), ...lipo()], [...USB, ...LIPO]);
    expect(Math.abs(low.amps)).toBeLessThan(0.001);
    expect(low.v('tp:B+')).toBeCloseTo(3.7, 2);
  });

  it('never gives more than 1 A, whatever hangs from the output', async () => {
    const { v, amps } = await run([module(), supply('usb', 5), resistor('r', '2')], [...USB, ...LOAD]);
    expect(amps).toBeCloseTo(1, 2);
    expect(v('tp:OUT+')).toBeCloseTo(2, 1);
  });

  it('leaves a 9 V battery on B+ alone', async () => {
    const got = await run([module(), supply('usb', 5), battery('battery-9v'), resistor('r', '1000')], [...USB, ...CELL, ...LOAD]);
    expect(got.errors).toEqual([]);
    expect(Math.abs(got.amps)).toBeLessThan(0.001);
    expect(got.v('tp:IN+')).toBeCloseTo(5, 2);
  });
});
