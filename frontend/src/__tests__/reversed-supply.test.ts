// @vitest-environment jsdom
/**
 * A part with its supply and its ground swapped is named by the circuit check
 * (2026-12-22): a real module can burn at once, and the simulation runs a
 * sensor's model whatever feeds it, so nothing said a word.
 *
 * Which pins are the supply and the ground is read off the real elements of
 * the catalogue, and the last test goes through the check the Run button
 * makes. A private build with parts of its own holds them to the same rule.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

// The part catalogue asks for its file as it loads: answer with the file itself.
await vi.hoisted(async () => {
  const { readFileSync } = await import('node:fs');
  const catalogue = readFileSync(`${process.cwd()}/public/components-metadata.json`, 'utf-8');
  // Only that file: the circuit solver fetches its own.
  const { fetch } = globalThis;
  globalThis.fetch = async (input, init) =>
    String(input).endsWith('/components-metadata.json') ? new Response(catalogue) : fetch(input, init);
});

import '../elements-register';
import ComponentRegistry from '../services/ComponentRegistry';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { __resetMixedModeScheduler, __setSchedulerSolverFactoryForTests } from '../simulation/spice/MixedModeScheduler';
import { NgSpiceNodeAdapter } from '../simulation/spice/adapters/NgSpiceNodeAdapter';
import { powerPinsOf, powerPinsOfPart, registerReversibleParts } from '../simulation/verify/partPowerPins';
import { reversedSupplies } from '../simulation/verify/reversedSupply';
import { verifyCircuitFromStore } from '../simulation/verify/verifyFromStore';

const end = (e: string) => ({ componentId: e.slice(0, e.indexOf(':')), pinName: e.slice(e.indexOf(':') + 1) });
const circuit = (part: string, wires: Array<[string, string]>, properties: Record<string, unknown> = {}) => ({
  boards: [{ id: 'uno', boardKind: 'arduino-uno' }],
  components: [{ id: 'p1', metadataId: part, properties }],
  wires: wires.map(([a, b], i) => ({ id: `w${i}`, start: end(a), end: end(b) })),
});
const said = (...args: Parameters<typeof circuit>) =>
  reversedSupplies(circuit(...args) as never, powerPinsOfPart).map((f) => f.kind);

beforeAll(async () => {
  if (typeof (globalThis as { ImageData?: unknown }).ImageData === 'undefined') {
    const native = document.createElement('canvas').getContext('2d')?.createImageData(1, 1);
    if (native) (globalThis as { ImageData?: unknown }).ImageData = native.constructor;
  }
  await ComponentRegistry.loadPromise;
});

describe('a part fed the wrong way round', () => {
  it('every part with a supply and a ground: silent when it is right, named when it is swapped', () => {
    const judged: string[] = [];
    for (const { id } of ComponentRegistry.getAllComponents()) {
      const power = powerPinsOfPart({ id: 'p1', metadataId: id, properties: {} });
      if (!power) continue;
      const [vcc, gnd] = [power.supply[0], power.ground[0]];
      expect(said(id, [[`p1:${vcc}`, 'uno:5V'], [`p1:${gnd}`, 'uno:GND.1']]), id).toEqual([]);
      expect(said(id, [[`p1:${vcc}`, 'uno:GND.1'], [`p1:${gnd}`, 'uno:5V']]), id).toEqual(['swapped']);
      judged.push(id);
    }
    expect(judged).toEqual(
      expect.arrayContaining(['dht22', 'hc-sr04', 'ssd1306', 'mpu6050', 'servo', 'neopixel', 'lcd1602', '74hc595']),
    );
  });

  it('parts that work either way round, or have no such pair, are left alone', () => {
    for (const id of ['potentiometer', 'slide-potentiometer', 'analog-joystick', 'ky-040', 'led', 'resistor', 'buzzer', 'custom-chip']) {
      expect(powerPinsOfPart({ id: 'p1', metadataId: id, properties: {} }), id).toBeNull();
    }
    registerReversibleParts(['a-switch-of-a-private-build']);
    const pins = [{ name: 'VCC' }, { name: 'GND' }, { name: 'SIG' }];
    expect(powerPinsOf('a-switch-of-a-private-build', pins)).toBeNull();
    expect(powerPinsOf('a-sensor-of-a-private-build', pins)).toEqual({ supply: ['VCC'], ground: ['GND'] });
  });

  it("a board's own table names its supply pads, whatever is printed beside them", () => {
    const wires: Array<[string, string]> = [['p1:VCC', 'b:GD'], ['p1:GND', 'b:V3']];
    const on = (board: Record<string, unknown>) =>
      reversedSupplies(
        { ...circuit('dht22', wires), boards: [{ id: 'b', boardKind: 'a-board-of-a-private-build', ...board }] } as never,
        powerPinsOfPart,
      ).map((f) => f.kind);
    expect(on({ groundPinNames: ['GD'], vccPinNames: ['V3'] })).toEqual(['swapped']);
    expect(on({ groundPinNames: ['GD'], auxPinNames: ['V3'], auxVolts: 5 })).toEqual(['swapped']);
    expect(on({})).toEqual([]);
  });

  it("an LCD's I2C backpack has other pins, and they are the ones judged", () => {
    const swapped: Array<[string, string]> = [['p1:VCC', 'uno:GND.1'], ['p1:GND', 'uno:5V']];
    expect(said('lcd1602', swapped, { pins: 'i2c' })).toEqual(['swapped']);
    expect(said('lcd1602', [['p1:VSS', 'uno:5V'], ['p1:VDD', 'uno:GND.1']], { pins: 'full' })).toEqual(['swapped']);
  });

  it('a DIN held high is no ground on a supply, whatever the NeoPixel element declares', () => {
    expect(said('neopixel', [['p1:VDD', 'uno:5V'], ['p1:VSS', 'uno:GND.1'], ['p1:DIN', 'uno:3.3V']])).toEqual([]);
  });

  it('only what a board feeds is judged: what a battery makes of a net depends on what else is on it', () => {
    const c = circuit('dht22', [['p1:VCC', 'bat:−'], ['p1:GND', 'bat:+']]);
    c.components.push({ id: 'bat', metadataId: 'battery-9v', properties: {} });
    expect(reversedSupplies(c as never, powerPinsOfPart)).toEqual([]);
  });

  it('the check Run makes says it as a warning, and does not stop the run', { timeout: 60_000 }, async () => {
    const check = async (wires: Array<[string, string]>) => {
      const c = circuit('dht22', wires);
      useSimulatorStore.setState({
        boards: c.boards.map((b) => ({ ...b, x: 0, y: 0 })),
        components: c.components.map((p) => ({ ...p, x: 0, y: 0 })),
        wires: c.wires,
      } as never);
      __resetMixedModeScheduler();
      __setSchedulerSolverFactoryForTests(() => new NgSpiceNodeAdapter());
      return (await verifyCircuitFromStore())!;
    };
    const data: [string, string] = ['p1:SDA', 'uno:2'];
    const wrong = await check([['p1:VCC', 'uno:GND.1'], ['p1:GND', 'uno:5V'], data]);
    expect(wrong.errors).toEqual([]);
    expect(wrong.warnings.map((w) => [w.code, w.componentId])).toEqual([['reverse-polarity', 'p1']]);
    expect(wrong.warnings[0].message).toMatch(/VCC pin is on GND\.1 of uno and its GND pin on 5V of uno/);
    const right = await check([['p1:VCC', 'uno:5V'], ['p1:GND', 'uno:GND.1'], data]);
    expect([...right.errors, ...right.warnings]).toEqual([]);
  });
});
