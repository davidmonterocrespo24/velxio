/**
 * An STM32 board's pin is a driver with an output resistance and a current
 * limit (velxio/velxio-prod#364), as an ATmega's is (#140,
 * avr-pin-current.test.ts).
 *
 * Its pins were ideal sources with no limit: a motor or a bare LED straight
 * on a Blue Pill pin took whatever current it asked for and nothing said so.
 * The data sheets of the chips on these boards agree on a pin ("Output
 * driving current" and "Output voltage characteristics": DS5319 for the F103,
 * DS6329 for the F205, DS9716 for the F401, DS8626 for the F405 and F407,
 * DS10314 for the F411): 8 mA with VOL at most 0.4 V and VOH at least
 * VDD - 0.4 V, so 50 ohms at the worst; 20 mA with those levels relaxed to
 * 1.3 V; 25 mA absolute maximum; 3 mA on PC13, PC14 and PC15. They differ in
 * what all the pins may carry together.
 */
import { describe, it, expect } from 'vitest';
import { boardPinGroupFor } from '../simulation/spice/boardPinGroups';
import { buildNetlist } from '../simulation/spice/NetlistBuilder';
import { buildInputFromStore } from '../simulation/spice/storeAdapter';
import type { PinSourceState } from '../simulation/spice/types';
import { verifyCircuit } from '../simulation/verify/circuitVerifier';
import { pinCurrentFindings } from '../simulation/verify/pinCurrent';
import { buildPreflightSnapshot } from '../simulation/verify/verifyFromStore';
import { solveInput } from './helpers/solveInput';

/** Board, chip, and what its pins may carry together, mA, in the words of its data sheet's limit. */
const BOARDS: Array<[kind: string, chip: string, totalMa: number, of: string]> = [
  ['stm32-bluepill', 'STM32F103', 150, 'supply pins'],
  ['stm32-bluepill-f103cb', 'STM32F103', 150, 'supply pins'],
  ['stm32-blackpill', 'STM32F411', 120, 'I/O pins'],
  ['stm32-blackpill-f401', 'STM32F401', 120, 'I/O pins'],
  ['stm32-f4-discovery', 'STM32F407', 240, 'supply pins'],
  ['stm32-olimex-h405', 'STM32F405', 240, 'supply pins'],
  ['stm32-netduino-plus2', 'STM32F405', 240, 'supply pins'],
  ['stm32-netduino2', 'STM32F205', 120, 'supply pins'],
];

const HIGH: PinSourceState = { type: 'digital', v: 3.3 };
const LOW: PinSourceState = { type: 'digital', v: 0 };

type Part = { id: string; metadataId: string; properties: Record<string, unknown> };
const wire = (id: string, a: string, b: string) => {
  const end = (s: string) => ({ componentId: s.slice(0, s.indexOf(':')), pinName: s.slice(s.indexOf(':') + 1) });
  return { id, start: end(a), end: end(b) };
};
const resistor = (id: string, ohms: number): Part => ({ id, metadataId: 'resistor', properties: { value: String(ohms) } });
const redLed: Part = { id: 'd1', metadataId: 'led', properties: { color: 'red' } };

/** The pins' solved currents, A (positive out of the pin), their volts, and what the run's check says of them. */
async function run(kind: string, pins: Record<string, PinSourceState>, parts: Part[], wires: ReturnType<typeof wire>[]) {
  const input = {
    ...buildInputFromStore({
      components: parts,
      wires: wires as never,
      boards: [{ id: 'b', boardKind: kind as never, pinStates: pins }],
    }),
    analysis: { kind: 'op' as const },
  };
  const { netlist, pinNetMap } = buildNetlist(input);
  const solved = await solveInput(input);
  return {
    netlist,
    volts: (pin: string) => solved.nodeVoltages[pinNetMap.get(`b:${pin}`)!]!,
    amps: (pin: string) => -solved.branchCurrents[`v_b_${pin}`.toLowerCase()]!,
    findings: pinCurrentFindings([{ id: 'b', boardKind: kind }], solved.branchCurrents, pinNetMap),
  };
}

/** The check on given currents, mA out of each pad. */
function checkOf(kind: string, currents: Record<string, number>) {
  const map = new Map(Object.keys(currents).map((pad) => [`b:${pad}`, `n_${pad}`]));
  const branches = Object.fromEntries(Object.entries(currents).map(([pad, ma]) => [`v_b_${pad}`.toLowerCase(), -ma / 1000]));
  return pinCurrentFindings([{ id: 'b', boardKind: kind }], branches, map);
}

describe('an STM32 pin in the solve', () => {
  it.each(BOARDS)('%s: at 8 mA it holds the levels its data sheet gives, and nothing is said', async (kind) => {
    const { vcc } = boardPinGroupFor(kind);
    const load = resistor('r', vcc / 0.008 - 49.99); // with the pin's own 50 ohms, a hair under 8 mA
    const sourcing = await run(kind, { PA1: { type: 'digital', v: vcc } }, [load], [wire('a', 'b:PA1', 'r:1'), wire('c', 'r:2', 'b:GND')]);
    expect(sourcing.volts('PA1')).toBeCloseTo(vcc - 0.4, 4);
    expect(sourcing.findings).toEqual([]);
    const sinking = await run(kind, { PA1: LOW }, [load], [wire('a', 'b:PA1', 'r:1'), wire('c', 'r:2', 'b:3V3')]);
    expect(sinking.volts('PA1')).toBeCloseTo(0.4, 4);
    expect(sinking.findings).toEqual([]);
  });

  it('a red LED straight on a Blue Pill pin lights, with the pin sagged, and the pin is reported', async () => {
    const { amps, volts, findings } = await run('stm32-bluepill', { PA0: HIGH }, [redLed], [
      wire('a', 'b:PA0', 'd1:A'),
      wire('c', 'd1:C', 'b:GND'),
    ]);
    expect(amps('PA0')).toBeGreaterThan(0.02);
    expect(amps('PA0')).toBeLessThan(0.03);
    expect(volts('PA0')).toBeLessThan(2.3);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ boardId: 'b', pinName: 'PA0' });
    expect(findings[0]!.message).toContain('Pin PA0 of b is sourcing');
    expect(findings[0]!.message).toContain('STM32F103');
  });

  it('the same LED behind 220 ohm is a quiet 5 mA', async () => {
    const { amps, findings } = await run('stm32-bluepill', { PA0: HIGH }, [redLed, resistor('r', 220)], [
      wire('a', 'b:PA0', 'r:1'),
      wire('m', 'r:2', 'd1:A'),
      wire('c', 'd1:C', 'b:GND'),
    ]);
    expect(amps('PA0')).toBeGreaterThan(0.0045);
    expect(amps('PA0')).toBeLessThan(0.006);
    expect(findings).toEqual([]);
  });

  it('a pin driven HIGH into GND is a short: an error', async () => {
    const { amps, findings } = await run('stm32-bluepill', { PA0: HIGH }, [], [wire('a', 'b:PA0', 'b:GND')]);
    expect(amps('PA0')).toBeCloseTo(0.066, 4);
    expect(findings.map((f) => [f.pinName, f.severity])).toEqual([['PA0', 'error']]);
    expect(findings[0]!.message).toContain("above the STM32F103's 25.0 mA absolute maximum per I/O pin");
  });

  it('a pin the sketch only reads is no driver: a button that closes it to GND is silent', async () => {
    const { netlist, findings } = await run('stm32-bluepill', { PA0: { type: 'input', pull: 1 } }, [], [wire('a', 'b:PA0', 'b:GND')]);
    expect(netlist).not.toMatch(/^V_b_PA0 /m);
    expect(findings).toEqual([]);
  });
});

describe('the limits of a pin', () => {
  it('from 8 to 20 mA the level sags, which the chip allows; above that the pin is over its rating', () => {
    const [allowed] = checkOf('stm32-bluepill', { PB0: 12 });
    expect(allowed).toMatchObject({ pinName: 'PB0', severity: 'warning' });
    expect(allowed!.message).toContain("more than the 8.0 mA the STM32F103's output levels are specified at");
    expect(allowed!.message).toContain('allows up to 20.0 mA');
    expect(allowed!.message).toContain('sags to about 2.70 V');
    expect(allowed!.message).not.toContain('above its rated current');
    const [over] = checkOf('stm32-bluepill', { PB0: 22 });
    expect(over).toMatchObject({ severity: 'warning' });
    expect(over!.message).toContain('above its rated current');
    expect(over!.message).not.toContain('allows up to');
    expect(checkOf('stm32-bluepill', { PB0: -26 })[0]).toMatchObject({ severity: 'error', amps: -0.026 });
  });

  it('a level an input still reads is not called a misread: 2.0 V for HIGH, 0.8 V for LOW', () => {
    // LEDs behind 100 ohm, or scanned in a matrix, work on the bench at 10 mA.
    const said = (ma: number) => checkOf('stm32-bluepill', { PB0: ma })[0]!.message;
    expect(said(-10)).toContain('rises to about 0.50 V');
    for (const ma of [10, 20, -10, -15.9]) expect(said(ma)).not.toContain('may no longer read it');
    expect(said(-16.1)).toContain('may no longer read it as LOW');
    expect(said(-24)).toContain('may no longer read it as LOW');
  });

  it.each(BOARDS.map(([kind, chip]) => [kind, chip]))('%s: 3 mA on PC13, PC14 and PC15', (kind, chip) => {
    expect(checkOf(kind, { PC13: 2.9, PC14: -2.9, PC15: 2.9, PC12: 7.9 })).toEqual([]);
    for (const pad of ['PC13', 'PC14', 'PC15']) {
      // An LED behind 220 ohm, which any other pin carries.
      const found = checkOf(kind, { [pad]: 5 });
      expect(found.map((f) => [f.pinName, f.severity])).toEqual([[pad, 'warning']]);
      expect(found[0]!.message).toContain(`above the 3.0 mA the ${chip} allows on PC13, PC14 and PC15`);
    }
    expect(checkOf(kind, { PC13: 26 })[0]!.severity).toBe('error');
  });

  it('a chip pin on two pads is one pin: its currents add up, and it is reported once', () => {
    // The Olimex brings PA5 out on two headers; each LED alone is within 8 mA.
    expect(checkOf('stm32-olimex-h405', { PA5: 5, PB0: 5 })).toEqual([]);
    const found = checkOf('stm32-olimex-h405', { PA5: 5, 'PA5.1': 5 });
    expect(found.map((f) => [f.pinName, f.severity])).toEqual([['PA5', 'warning']]);
    expect(found[0]!.message).toContain('sourcing 10.0 mA');
    expect(checkOf('stm32-olimex-h405', { PC13: 2, 'PC13.1': 2 })).toHaveLength(1);
  });
});

describe('what all the pins carry together', () => {
  /** `n` pins at 7.9 mA, each within its own limit. */
  const pinsAt = (n: number, ma: number) =>
    Object.fromEntries(Array.from({ length: n }, (_, i) => [`P${'ABDE'[i >> 4]}${i % 16}`, ma]));

  it.each(BOARDS)('%s: the %s takes %i mA through its %s', (kind, chip, totalMa, of) => {
    const fits = Math.floor(totalMa / 7.9);
    expect(checkOf(kind, pinsAt(fits, 7.9))).toEqual([]);
    expect(checkOf(kind, pinsAt(fits, -7.9))).toEqual([]);
    const sourced = checkOf(kind, pinsAt(fits + 1, 7.9));
    expect(sourced.map((f) => [f.pinName, f.severity])).toEqual([[undefined, 'error']]);
    expect(sourced[0]!.message).toContain(`above the ${totalMa}.0 mA the ${chip}'s ${of}`);
    const sunk = checkOf(kind, pinsAt(fits + 1, -7.9));
    expect(sunk).toHaveLength(1);
    expect(sunk[0]!.message).toContain('sinking');
  });
});

describe('the check before Run', () => {
  it('still stops a bare red LED on an STM32 pin, now with the current the pin gives it', async () => {
    const { snap, synthesizedPins } = buildPreflightSnapshot({
      components: [redLed],
      wires: [wire('a', 'b:PA0', 'd1:A'), wire('c', 'd1:C', 'b:GND')],
      boards: [{ id: 'b', boardKind: 'stm32-bluepill' }],
    });
    const { errors } = await verifyCircuit(buildInputFromStore(snap), { synthesizedPins });
    expect(errors.map((e) => e.code)).toEqual(['led-overcurrent']);
    expect(errors[0]!.message).toMatch(/LED d1 is carrying 2\d\.\d mA/);
  });

  it('leaves a pin tied to GND alone: the sketch may only read it', async () => {
    const { snap, synthesizedPins } = buildPreflightSnapshot({
      components: [],
      wires: [wire('a', 'b:PA0', 'b:GND')],
      boards: [{ id: 'b', boardKind: 'stm32-bluepill' }],
    });
    const result = await verifyCircuit(buildInputFromStore(snap), { synthesizedPins });
    expect([...result.errors, ...result.warnings]).toEqual([]);
  });
});
