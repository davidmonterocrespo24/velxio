/**
 * The analog output of a chip, a channel of its DAC, on the circuit.
 *
 * analogWrite(PA4) of an STM32F4 put a voltage on the pin inside the engine
 * and on nothing else. In the netlist it is a source where a digital output is
 * one, behind what the DAC's output can carry: with its buffer on an STM32's
 * is specified with 5 kOhm or more, and gets to 0.2 V of either rail there;
 * with it off the converter's own 12.5 kOhm (15 at most) are in the way
 * (DS6329 table 68, DS8626 table 74, AN4566).
 */
import { describe, it, expect } from 'vitest';
import type { PinVolts } from '../simulation/PinManager';
import { boardPinGroupFor, dacDriveOf } from '../simulation/spice/boardPinGroups';
import { dacOutputCards, dacPinVolts, dacUnloaded } from '../simulation/spice/dacOutput';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import type { PinSourceState } from '../simulation/spice/types';
import { findSourceConflicts } from '../simulation/verify/circuitVerifier';
import { pinCurrentFindings } from '../simulation/verify/pinCurrent';
import { solveInput } from './helpers/solveInput';

type Part = { id: string; metadataId: string; properties: Record<string, unknown> };
const wire = (id: string, a: string, b: string) => {
  const end = (s: string) => ({
    componentId: s.slice(0, s.indexOf(':')),
    pinName: s.slice(s.indexOf(':') + 1),
  });
  return { id, start: end(a), end: end(b) };
};
const resistor = (id: string, ohms: number): Part => ({
  id,
  metadataId: 'resistor',
  properties: { value: String(ohms) },
});
const redLed: Part = { id: 'd1', metadataId: 'led', properties: { color: 'red' } };

/** An analog output at `v`: its buffer is on unless said. */
const dac = (v: number, buffered = true): PinSourceState => ({ type: 'analog', v, buffered });
const HIGH: PinSourceState = { type: 'digital', v: 3.3 };

async function solve(
  kind: string,
  pins: Record<string, PinSourceState>,
  parts: Part[],
  wires: Array<[string, string]>,
) {
  const input = {
    ...buildInputFromStore({
      components: parts,
      wires: wires.map(([a, b], i) => wire(`w${i}`, a, b)) as never,
      boards: [{ id: 'b', boardKind: kind as never, pinStates: pins }],
    }),
    analysis: { kind: 'op' as const },
  };
  const { netlist, pinNetMap } = buildNetlist(input);
  const solved = await solveInput(input);
  const onPins = new Map<number, PinVolts>();
  for (const [pin, state] of Object.entries(pins))
    if (state.type === 'analog')
      onPins.set(PIN[pin]!, { volts: state.v, buffered: state.buffered });
  return {
    netlist,
    volts: (pad: string) => solved.nodeVoltages[pinNetMap.get(pad)!]!,
    amps: (pin: string) => -solved.branchCurrents[`v_b_${pin}`.toLowerCase()]!,
    findings: pinCurrentFindings(
      [{ id: 'b', boardKind: kind }],
      solved.branchCurrents,
      pinNetMap,
      (_board, pin) => onPins.get(pin) ?? null,
    ),
    conflicts: findSourceConflicts(netlist, input),
  };
}
const PIN: Record<string, number> = { PA4: 4, PA5: 5, 'PA5.1': 5, PA6: 6, GPIO25: 25 };

const F4 = 'stm32-olimex-h405';
/** The load of one resistor from the pin to a rail. */
const loaded = (state: PinSourceState, ohms: number, rail = 'b:GND', kind = F4) =>
  solve(
    kind,
    { PA4: state },
    [resistor('r', ohms)],
    [
      ['b:PA4', 'r:1'],
      ['r:2', rail],
    ],
  );

/** One step of the converter. */
const LSB = 3.3 / 4096;

describe('the volts of an analog output', () => {
  it('stands on a divider as on the bench', async () => {
    const { volts, amps, findings, conflicts } = await solve(
      F4,
      { PA4: dac(1.65) },
      [resistor('r1', 10_000), resistor('r2', 10_000)],
      [
        ['b:PA4', 'r1:1'],
        ['r1:2', 'r2:1'],
        ['r2:2', 'b:GND'],
      ],
    );
    expect(Math.abs(volts('b:PA4') - 1.65)).toBeLessThan(LSB);
    expect(Math.abs(volts('r2:1') - 0.825)).toBeLessThan(LSB);
    expect(amps('PA4')).toBeCloseTo(1.65 / 20_000, 7);
    expect(findings).toEqual([]);
    expect(conflicts).toEqual([]);
  });

  it.each([
    ['stm32-olimex-h405', 3.3],
    ['stm32-netduino2', 3.3],
    ['stm32-f4-discovery', 3.0],
  ])(
    '%s: with 5 kOhm it gets to 0.2 V of either rail, as its data sheet has it',
    async (kind, vdda) => {
      const high = await loaded(dac(vdda), 5000, 'b:GND', kind);
      expect(high.volts('b:PA4')).toBeGreaterThan(vdda - 0.2);
      expect(high.volts('b:PA4')).toBeLessThan(vdda - 0.17);
      const low = await loaded(dac(0), 5000, 'b:3V3', kind);
      expect(low.volts('b:PA4')).toBeLessThan(0.2);
      expect(low.volts('b:PA4')).toBeGreaterThan(0.17);
      // The data sheet's own load is nothing to be told of.
      expect([...high.findings, ...low.findings]).toEqual([]);
    },
  );

  it('is what the buffer holds or its last stage leaves, whatever hangs on it', async () => {
    const figures = dacDriveOf(boardPinGroupFor(F4))!;
    for (const v of [0, 0.05, 1, 2.5, 3.27]) {
      for (const [ohms, rail] of [
        [1e6, 0],
        [2000, 0],
        [330, 0],
        [100, 0],
        [1, 0],
        [2000, 3.3],
        [330, 3.3],
        [1, 3.3],
      ] as const) {
        const { volts, amps } = await loaded(dac(v), ohms, rail === 0 ? 'b:GND' : 'b:3V3');
        const at = volts('b:PA4');
        expect(at, `${v} V, ${ohms} ohms to ${rail} V`).toBeCloseTo(
          dacPinVolts(v, amps('PA4'), 3.3, figures),
          1,
        );
        expect(amps('PA4')).toBeCloseTo((at - rail) / ohms, 5);
        // No more than 3.3 V over the 320 ohms of the stage.
        expect(Math.abs(amps('PA4'))).toBeLessThan(3.3 / figures.stageOhms + 1e-4);
      }
    }
  });

  it('with its buffer off is behind the converter: 12.5 kOhm more halve it', async () => {
    const { volts, netlist } = await loaded(dac(2, false), 12_500);
    expect(volts('b:PA4')).toBeCloseTo(1, 3);
    expect(netlist).not.toMatch(/_stage /);
    const { volts: free } = await loaded(dac(2, false), 1e9);
    expect(free('b:PA4')).toBeCloseTo(2, 3);
  });

  it('is one output on the two pads of a line', async () => {
    const { volts, amps, netlist, conflicts } = await solve(
      F4,
      { PA5: dac(2), 'PA5.1': dac(2) },
      [resistor('r1', 10_000), resistor('r2', 10_000)],
      [
        ['b:PA5', 'r1:1'],
        ['r1:2', 'b:GND'],
        ['b:PA5.1', 'r2:1'],
        ['r2:2', 'b:GND'],
      ],
    );
    expect(volts('b:PA5')).toBeCloseTo(2, 3);
    expect(volts('b:PA5.1')).toBe(volts('b:PA5'));
    expect(amps('PA5') + amps('PA5.1')).toBeCloseTo(4e-4, 6);
    expect(netlist.match(/^B_b_PA5.*_stage /gm)).toHaveLength(1);
    expect(conflicts).toEqual([]);
  });

  it('holds the net of a chip whose data sheet gives no figures, as an ideal pin does', async () => {
    const { volts, findings, netlist } = await solve(
      'esp32',
      { GPIO25: dac(1.5) },
      [resistor('r', 330)],
      [
        ['b:GPIO25', 'r:1'],
        ['r:2', 'b:GND'],
      ],
    );
    expect(volts('b:GPIO25')).toBeCloseTo(1.5, 1);
    expect(netlist).not.toMatch(/_stage /);
    expect(findings).toEqual([]);
  });
});

describe('an LED on an analog output', () => {
  const led = (state: PinSourceState) =>
    solve(
      F4,
      { PA4: state },
      [redLed, resistor('r', 220)],
      [
        ['b:PA4', 'r:1'],
        ['r:2', 'd1:A'],
        ['d1:C', 'b:GND'],
      ],
    );

  it('takes about half of what a digital pin gives it, and is dark below its own voltage', async () => {
    const digital = (await led(HIGH)).amps('PA4');
    const full = (await led(dac(3.27))).amps('PA4');
    expect(digital).toBeGreaterThan(0.0045);
    expect(full).toBeGreaterThan(0.002);
    expect(full).toBeLessThan(0.7 * digital);
    expect((await led(dac(1))).amps('PA4')).toBeLessThan(1e-5);
  });

  it('is not lit by a converter with its buffer off', async () => {
    expect((await led(dac(3.3, false))).amps('PA4')).toBeLessThan(2e-4);
  });

  it('is more than the DAC is made for, and the run says what to do', async () => {
    const { findings, volts } = await led(dac(3.27));
    expect(findings).toHaveLength(1);
    const [{ message, ...finding }] = findings as [(typeof findings)[number]];
    expect(finding).toMatchObject({ boardId: 'b', pinName: 'PA4', severity: 'warning' });
    expect(message).toMatch(
      /^Pin PA4 of b is sourcing \d\.\d mA, more than the 0\.7 mA the STM32F405's DAC is specified for, a load of 5000 ohms or more\./,
    );
    expect(message).toContain(`the pin is at about ${volts('b:PA4').toFixed(2)} V, not at 3.27 V`);
    expect(message).toContain('through a transistor or an op-amp, or use a pin without a DAC');
  });
});

describe('the current of an analog output', () => {
  const [a4, map] = [{ id: 'b', boardKind: F4 }, new Map([['b:PA4', 'n0']])];
  const check = (mA: number, at: PinVolts | null) =>
    pinCurrentFindings([a4], { v_b_pa4: -mA / 1000 }, map, () => at).map((f) => [
      f.severity,
      f.message,
    ]);

  it('is not held to the ratings of a digital pin, which start at 8 mA', () => {
    expect(check(0.6, { volts: 3, buffered: true })).toEqual([]);
    expect(check(5, null)).toEqual([]);
    expect(check(10, null)[0]![1]).toContain('output levels are specified at');
    // Straight to GND: all that the last stage gives, and no error, which starts at 25 mA.
    expect(check(10, { volts: 3, buffered: true })).toEqual([
      ['warning', expect.stringContaining('about 0.10 V, not at 3.00 V')],
    ]);
  });

  it('counts both ways, and says so where the volts still stand', () => {
    expect(check(-2, { volts: 0.1, buffered: true })).toEqual([
      ['warning', expect.stringContaining('is sinking 2.0 mA')],
    ]);
    expect(check(-2, { volts: 0.1, buffered: true })[0]![1]).toContain(
      'about 0.64 V, not at 0.10 V',
    );
    expect(check(1, { volts: 1.5, buffered: true })[0]![1]).toContain('the 1.50 V may be off');
  });

  it('is part of what all the pins of the chip carry', () => {
    const pads = Object.fromEntries([...Array(16)].map((_, i) => [`v_b_pb${i}`, -0.0149]));
    const nets = new Map([...map, ...[...Array(16)].map((_, i) => [`b:PB${i}`, `m${i}`] as const)]);
    const total = (mA: number) =>
      pinCurrentFindings([a4], { ...pads, v_b_pa4: -mA / 1000 }, nets, (_b, pin) =>
        pin === 4 ? { volts: 1, buffered: true } : null,
      ).filter((f) => f.pinName === undefined);
    // The F405 may carry 240 mA: 16 pins give 238.4 of them.
    expect(total(0.5)).toEqual([]);
    expect(total(2)).toMatchObject([{ severity: 'error' }]);
  });

  it('leaves the output where it is while it is next to none', () => {
    const figures = dacDriveOf(boardPinGroupFor(F4))!;
    expect(dacUnloaded(1e-6, figures, true)).toBe(true);
    expect(dacUnloaded(1e-4, figures, true)).toBe(false);
    // A 10 MOhm meter takes 0.3 uA: nothing to a buffer, 4 mV of a bare converter.
    expect(dacUnloaded(3.3e-7, figures, true)).toBe(true);
    expect(dacUnloaded(3.3e-7, figures, false)).toBe(false);
    // A chip that cannot turn its buffer off has it, whatever is said of it, in the deck too.
    const always = { ...figures, bareOhms: undefined };
    expect(dacUnloaded(1e-4, always, false)).toBe(false);
    expect(dacOutputCards('x', 'p', 'n', 3.3, always, false)).toEqual(
      dacOutputCards('x', 'p', 'n', 3.3, always, true),
    );
  });
});
