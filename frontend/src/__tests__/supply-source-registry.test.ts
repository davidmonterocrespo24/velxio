/**
 * registerSupplySource: a part a private build ships is a power source to the
 * circuit check's graph rules, with the positive pins and the voltage its
 * reader takes from the part's properties, as a battery is: a board supply
 * pin over its rating, a source with no return path. An id nobody registered
 * is no source to them, as before, even when it emits a voltage source.
 */
import { describe, it, expect } from 'vitest';
import { registerSupplySource, verifyCircuit } from '../simulation/verify/circuitVerifier';
import { registerSpiceMapper, type Mapper } from '../simulation/spice/componentToSpice';
import { parseValueWithUnits } from '../simulation/spice/valueParser';
import type { BuildNetlistInput } from '../simulation/spice/types';

/** A cell whose voltage is a property ('+' / '−', like battery-9v). */
const cellMapper: Mapper = (comp, netLookup) => {
  const pos = netLookup('+');
  const neg = netLookup('−');
  if (!pos || !neg) return null;
  return {
    cards: [
      `V_${comp.id} ${pos} ${comp.id}_int DC ${parseValueWithUnits(comp.properties.voltage, 3.7)}`,
      `R_${comp.id}_esr ${comp.id}_int ${neg} 0.1`,
    ],
    modelsUsed: new Set(),
    supplies: [pos],
  };
};
const CELL = 'test-registered-supply';
const UNREGISTERED = 'test-unregistered-supply';
registerSpiceMapper(CELL, cellMapper);
registerSpiceMapper(UNREGISTERED, cellMapper);
registerSupplySource(CELL, (comp) => ({
  posPins: ['+'],
  volts: parseValueWithUnits(comp.properties.voltage, 3.7),
}));

/** A converter's output (OUT+ / OUT-): its return pin is not named as a
 *  battery's, so it says which one it is. */
const outputMapper: Mapper = (comp, netLookup) => {
  const pos = netLookup('OUT+');
  const neg = netLookup('OUT-');
  if (!pos || !neg) return null;
  return {
    cards: [
      `V_${comp.id} ${pos} ${comp.id}_int DC 5`,
      `R_${comp.id}_out ${comp.id}_int ${neg} 0.05`,
    ],
    modelsUsed: new Set(),
    supplies: [pos],
  };
};
const OUTPUT = 'test-registered-output';
const OUTPUT_NO_NEG = 'test-registered-output-no-neg';
registerSpiceMapper(OUTPUT, outputMapper);
registerSpiceMapper(OUTPUT_NO_NEG, outputMapper);
registerSupplySource(OUTPUT, () => ({ posPins: ['OUT+'], negPins: ['OUT-'], volts: 5 }));
registerSupplySource(OUTPUT_NO_NEG, () => ({ posPins: ['OUT+'], volts: 5 }));

type Part = BuildNetlistInput['components'][number];
const part = (id: string, metadataId: string, properties: Record<string, unknown> = {}): Part => ({
  id,
  metadataId,
  properties,
});

function w(
  id: string,
  from: [string, string],
  to: [string, string],
): BuildNetlistInput['wires'][number] {
  return {
    id,
    start: { componentId: from[0], pinName: from[1] },
    end: { componentId: to[0], pinName: to[1] },
  };
}

const esp32: BuildNetlistInput['boards'][number] = {
  id: 'esp32',
  boardKind: 'esp32',
  vcc: 3.3,
  pins: {},
  groundPinNames: ['GND', 'GND.1', 'GND.2'],
  vccPinNames: ['3V3', 'VIN', '5V'],
};

/** The cell's + on an ESP32's VIN (6 V maximum), its − on GND. */
function onVin(metadataId: string, voltage: string): BuildNetlistInput {
  return {
    components: [part('bat', metadataId, { voltage })],
    wires: [w('w1', ['bat', '+'], ['esp32', 'VIN']), w('w2', ['esp32', 'GND'], ['bat', '−'])],
    boards: [esp32],
    analysis: { kind: 'op' },
  };
}

const overVoltage = (r: Awaited<ReturnType<typeof verifyCircuit>>) =>
  r.warnings.find((x) => x.code === 'over-voltage' && x.componentId === 'esp32');
const noReturn = (r: Awaited<ReturnType<typeof verifyCircuit>>, id: string) =>
  r.warnings.find((x) => x.code === 'no-return-path' && x.componentId === id);

describe('registerSupplySource: a board supply pin over its rating', () => {
  it('a registered 12 V cell on VIN is named, with its voltage', { timeout: 30_000 }, async () => {
    const ov = overVoltage(await verifyCircuit(onVin(CELL, '12V')));
    expect(ov, 'over-voltage on the ESP32').toBeDefined();
    expect(ov!.metric).toBe(12);
    expect(ov!.message).toContain('12.0 V');
  });

  it(
    'the voltage is the property: the same cell at 5 V is within VIN',
    { timeout: 30_000 },
    async () => {
      expect(overVoltage(await verifyCircuit(onVin(CELL, '5')))).toBeUndefined();
    },
  );

  it(
    'the same 12 V source unregistered is not read as one, as before',
    { timeout: 30_000 },
    async () => {
      expect(overVoltage(await verifyCircuit(onVin(UNREGISTERED, '12V')))).toBeUndefined();
    },
  );
});

describe('registerSupplySource: a source needs its return path', () => {
  const halfWired = (metadataId: string): BuildNetlistInput => ({
    components: [
      part('bat', metadataId, { voltage: '9' }),
      part('r1', 'resistor', { value: '1k' }),
    ],
    wires: [w('w1', ['bat', '+'], ['r1', '1'])],
    boards: [],
    analysis: { kind: 'op' },
  });

  it('a registered cell with only + wired has no return path', { timeout: 30_000 }, async () => {
    const finding = noReturn(await verifyCircuit(halfWired(CELL)), 'bat');
    expect(finding).toBeDefined();
    expect(finding!.message).toContain('positive (+)');
  });

  it('an unregistered one is no source to the rule', { timeout: 30_000 }, async () => {
    expect(noReturn(await verifyCircuit(halfWired(UNREGISTERED)), 'bat')).toBeUndefined();
  });

  const closedLoop = (metadataId: string): BuildNetlistInput => ({
    components: [part('out', metadataId), part('r1', 'resistor', { value: '1k' })],
    wires: [w('w1', ['out', 'OUT+'], ['r1', '1']), w('w2', ['r1', '2'], ['out', 'OUT-'])],
    boards: [],
    analysis: { kind: 'op' },
  });

  it(
    'negPins names the return pin of an output whose pins are not + and −',
    { timeout: 30_000 },
    async () => {
      expect(noReturn(await verifyCircuit(closedLoop(OUTPUT)), 'out')).toBeUndefined();
      // Without it, OUT- is not a return pin and the closed loop reads as open.
      expect(noReturn(await verifyCircuit(closedLoop(OUTPUT_NO_NEG)), 'out')?.message).toContain(
        'positive (+)',
      );
    },
  );
});
