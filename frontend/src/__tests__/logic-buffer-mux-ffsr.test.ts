// @vitest-environment jsdom
/**
 * The buffer, the 2:1 multiplexer and the D flip-flops with reset / set and
 * reset, in each of the layers a logic part lives in: the board-less engine,
 * the part a board drives, the circuit mapper and the catalogue; and their
 * Wokwi names (wokwi-gate-buffer, wokwi-mux-2, wokwi-flip-flop-dr / -dsr),
 * in and out.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { resetBusNets } from '../simulation/customChips/busNets';
import { buildDigitalNetwork, type DigitalComponent, type DigitalWire } from '../simulation/digital/digitalGateEngine';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/LogicGateParts';
import '../components/velxio-components/LogicGateElements';
import '../components/velxio-components/FlipFlopElements';
import { isSpiceMapped, logicGateLinks } from '../simulation/spice/componentToSpice';
import { importOwnWokwiPart, exportOwnWokwiPart } from '../utils/wokwiOwnParts';

beforeEach(() => {
  resetBusNets();
  let raf = 0;
  vi.stubGlobal('requestAnimationFrame', () => ++raf);
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
});
afterEach(() => vi.unstubAllGlobals());

const W = (a: string, ap: string, b: string, bp: string): DigitalWire => ({
  start: { componentId: a, pinName: ap },
  end: { componentId: b, pinName: bp },
});
const src: DigitalComponent = {
  id: 'src',
  metadataId: 'signal-generator',
  properties: { waveform: 'dc', offset: 5, amplitude: 0, frequency: 1 },
};
const sw = (id: string): DigitalComponent => ({ id, metadataId: 'slide-switch', properties: { value: 0 } });
/** A switch from the 5 V rail to a pad: closed is 1. */
const input = (id: string, part: string, pad: string) => [W('src', 'SIG', id, '3'), W(id, '2', part, pad)];

describe('on a canvas with no board', () => {
  it('the buffer follows its input', () => {
    const net = buildDigitalNetwork([src, sw('a'), { id: 'g', metadataId: 'logic-gate-buffer' }], input('a', 'g', 'A'));
    const Y = net.netOf('g', 'Y')!;
    expect(net.readNet(Y)).toBe(0);
    net.setSwitch('a', 1);
    expect(net.readNet(Y)).toBe(1);
    net.setSwitch('a', 0);
    expect(net.readNet(Y)).toBe(0);
  });

  it('the multiplexer gives A with SEL low and B with SEL high', () => {
    const net = buildDigitalNetwork(
      [src, sw('a'), sw('b'), sw('s'), { id: 'm', metadataId: 'logic-gate-mux' }],
      [...input('a', 'm', 'A'), ...input('b', 'm', 'B'), ...input('s', 'm', 'SEL')],
    );
    const Y = net.netOf('m', 'Y')!;
    for (const [a, b, s] of [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]] as const) {
      net.setSwitch('a', a);
      net.setSwitch('b', b);
      net.setSwitch('s', s);
      expect(net.readNet(Y), `A=${a} B=${b} SEL=${s}`).toBe(s ? b : a);
    }
  });

  it('the D flip-flop with set and reset: clocked like a D, held by S and by R, R over S', () => {
    const net = buildDigitalNetwork(
      [src, sw('clk'), sw('d'), sw('s'), sw('r'), { id: 'ff', metadataId: 'flip-flop-dsr' }],
      [...input('clk', 'ff', 'CLK'), ...input('d', 'ff', 'D'), ...input('s', 'ff', 'S'), ...input('r', 'ff', 'R')],
    );
    const Q = net.netOf('ff', 'Q')!;
    const NQ = net.netOf('ff', 'Qbar')!;
    const pulse = () => {
      net.setSwitch('clk', 1);
      net.setSwitch('clk', 0);
    };
    expect([net.readNet(Q), net.readNet(NQ)]).toEqual([0, 1]);
    net.setSwitch('d', 1);
    pulse();
    expect([net.readNet(Q), net.readNet(NQ)], 'D=1 clocked').toEqual([1, 0]);
    net.setSwitch('r', 1);
    expect(net.readNet(Q), 'R holds Q low with no clock').toBe(0);
    pulse();
    expect(net.readNet(Q), 'a clock edge changes nothing while R is high').toBe(0);
    net.setSwitch('r', 0);
    expect(net.readNet(Q), 'Q stays where R left it').toBe(0);
    net.setSwitch('d', 0);
    net.setSwitch('s', 1);
    expect(net.readNet(Q), 'S holds Q high').toBe(1);
    pulse();
    expect(net.readNet(Q), 'and a clock edge with D=0 does not clear it').toBe(1);
    net.setSwitch('r', 1);
    expect(net.readNet(Q), 'R wins over S').toBe(0);
    net.setSwitch('r', 0);
    expect(net.readNet(Q), 'S still high: Q goes back up').toBe(1);
    net.setSwitch('s', 0);
    pulse();
    expect(net.readNet(Q), 'released, D=0 clocks in').toBe(0);
  });

  it('the D flip-flop with reset works with R left unwired', () => {
    const open = buildDigitalNetwork(
      [src, sw('clk'), sw('d'), { id: 'ff', metadataId: 'flip-flop-dr' }],
      [...input('clk', 'ff', 'CLK'), ...input('d', 'ff', 'D')],
    );
    open.setSwitch('d', 1);
    open.setSwitch('clk', 1);
    expect(open.readNet(open.netOf('ff', 'Q')!)).toBe(1);
  });

  it('and resets when R is wired', () => {
    const net = buildDigitalNetwork(
      [src, sw('clk'), sw('d'), sw('r'), { id: 'ff', metadataId: 'flip-flop-dr' }],
      [...input('clk', 'ff', 'CLK'), ...input('d', 'ff', 'D'), ...input('r', 'ff', 'R')],
    );
    const Q = net.netOf('ff', 'Q')!;
    net.setSwitch('d', 1);
    net.setSwitch('clk', 1);
    expect(net.readNet(Q)).toBe(1);
    net.setSwitch('r', 1);
    expect(net.readNet(Q)).toBe(0);
  });
});

describe('driven by a board', () => {
  function rig(id: string, pins: Record<string, number>) {
    const listeners = new Map<number, (pin: number, s: boolean) => void>();
    const out = new Map<number, boolean>();
    const sim = {
      pinManager: {
        onPinChange: (pin: number, cb: (pin: number, s: boolean) => void) => {
          listeners.set(pin, cb);
          return () => listeners.delete(pin);
        },
      },
      setPinState: (pin: number, s: boolean) => out.set(pin, s),
    };
    const el = { addEventListener() {}, removeEventListener() {} } as unknown as HTMLElement;
    PartSimulationRegistry.get(id)!.attachEvents!(el, sim as never, (name) => pins[name] ?? null, 'p');
    return { set: (name: string, s: boolean) => listeners.get(pins[name])!(pins[name], s), read: (name: string) => out.get(pins[name]) };
  }

  it('the buffer and the multiplexer', () => {
    const buf = rig('logic-gate-buffer', { A: 1, Y: 2 });
    expect(buf.read('Y')).toBe(false);
    buf.set('A', true);
    expect(buf.read('Y')).toBe(true);

    const mux = rig('logic-gate-mux', { A: 1, B: 2, SEL: 3, Y: 4 });
    mux.set('A', true);
    expect(mux.read('Y')).toBe(true);
    mux.set('SEL', true);
    expect(mux.read('Y')).toBe(false);
    mux.set('B', true);
    expect(mux.read('Y')).toBe(true);
  });

  it('the flip-flop with set and reset', () => {
    const ff = rig('flip-flop-dsr', { CLK: 1, D: 2, S: 3, R: 4, Q: 5, Qbar: 6 });
    const pulse = () => {
      ff.set('CLK', true);
      ff.set('CLK', false);
    };
    expect([ff.read('Q'), ff.read('Qbar')]).toEqual([false, true]);
    ff.set('D', true);
    pulse();
    expect([ff.read('Q'), ff.read('Qbar')]).toEqual([true, false]);
    ff.set('R', true);
    expect(ff.read('Q')).toBe(false);
    pulse();
    expect(ff.read('Q')).toBe(false);
    ff.set('R', false);
    ff.set('S', true);
    expect(ff.read('Q')).toBe(true);
  });

  it('the flip-flop with reset, its R not wired to the board', () => {
    const ff = rig('flip-flop-dr', { CLK: 1, D: 2, Q: 5, Qbar: 6 });
    ff.set('D', true);
    ff.set('CLK', true);
    expect(ff.read('Q')).toBe(true);
  });
});

describe('the circuit mapper and the catalogue', () => {
  it('maps the two gates, and says which input drives their output', () => {
    expect(isSpiceMapped('logic-gate-buffer')).toBe(true);
    expect(isSpiceMapped('logic-gate-mux')).toBe(true);
    expect(logicGateLinks('logic-gate-buffer')).toEqual([{ inverts: false, inputs: ['A'], output: 'Y' }]);
    expect(logicGateLinks('logic-gate-mux')![0].inputs).toEqual(['A', 'B', 'SEL']);
  });

  it('has the four parts, each with the pins its element draws, in the generator list too', () => {
    type Meta = { id: string; tagName: string; pinCount: number };
    const read = (file: string) => JSON.parse(readFileSync(resolve(__dirname, file), 'utf8'));
    const catalogue = (read('../../public/components-metadata.json') as { components: Meta[] }).components;
    const overrides = (read('../../../scripts/component-overrides.json') as { _customComponents: Meta[] })._customComponents;
    const pins: Record<string, string[]> = {
      'logic-gate-buffer': ['A', 'Y'],
      'logic-gate-mux': ['A', 'B', 'SEL', 'Y'],
      'flip-flop-dr': ['D', 'CLK', 'R', 'Q', 'Qbar'],
      'flip-flop-dsr': ['D', 'CLK', 'S', 'R', 'Q', 'Qbar'],
    };
    for (const [id, names] of Object.entries(pins)) {
      const m = catalogue.find((c) => c.id === id)!;
      expect(m, id).toBeTruthy();
      expect(overrides.find((c) => c.id === id), `${id} in component-overrides.json`).toEqual(m);
      const el = document.createElement(m.tagName) as HTMLElement & { pinInfo: Array<{ name: string }> };
      expect(el.pinInfo.map((p) => p.name), id).toEqual(names);
      expect(m.pinCount, id).toBe(names.length);
      expect(PartSimulationRegistry.get(id)?.attachEvents, id).toBeTypeOf('function');
    }
  });
});

describe("Wokwi's names for them", () => {
  it('come in as these parts, with the pins renamed, and go back out', () => {
    const cases: Array<[string, string, Record<string, string>]> = [
      ['wokwi-gate-buffer', 'logic-gate-buffer', { IN: 'A', OUT: 'Y' }],
      ['wokwi-mux-2', 'logic-gate-mux', { A: 'A', B: 'B', SEL: 'SEL', OUT: 'Y' }],
      ['wokwi-flip-flop-dr', 'flip-flop-dr', { D: 'D', CLK: 'CLK', R: 'R', Q: 'Q', NOTQ: 'Qbar' }],
      ['wokwi-flip-flop-dsr', 'flip-flop-dsr', { D: 'D', CLK: 'CLK', S: 'S', R: 'R', Q: 'Q', NOTQ: 'Qbar' }],
    ];
    for (const [type, id, pins] of cases) {
      const into = importOwnWokwiPart(type, {})!;
      expect(into.metadataId, type).toBe(id);
      const out = exportOwnWokwiPart(id, {})!;
      expect(out.type, id).toBe(type);
      const drawn = new Set(
        (document.createElement(`velxio-${id.replace('logic-gate-', 'logic-')}`) as HTMLElement & { pinInfo: Array<{ name: string }> }).pinInfo.map((p) => p.name),
      );
      for (const [wokwi, ours] of Object.entries(pins)) {
        expect(into.pin!(wokwi), `${type} ${wokwi}`).toBe(ours);
        expect(drawn.has(ours), `${id} draws ${ours}`).toBe(true);
        expect(out.pin!(ours), `${id} ${ours}`).toBe(wokwi);
      }
    }
  });
});
