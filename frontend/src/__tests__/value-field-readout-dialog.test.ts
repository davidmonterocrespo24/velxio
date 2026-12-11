// @vitest-environment jsdom
/**
 * The part inspector says what a number field means (velxio/velxio-prod#105,
 * #101, #118): "= 4.7 kΩ" under a resistor's "4k7", "= 1 MΩ" under "1M",
 * and, for a text the simulator cannot read, that it is not a value and
 * which number the simulation uses instead. Before, nothing showed that "1M"
 * was a milliohm or that "100nF" was 100 femtofarads.
 *
 * The real PartInspectorDialog is rendered with the canvas's own
 * onPropertyChange contract, and the field is typed into.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PartInspectorDialog } from '../components/simulator/PartInspectorDialog';
import { useSimulatorStore } from '../store/useSimulatorStore';
import type { ComponentMetadata } from '../types/component-metadata';
import { ldrParams } from '../simulation/spice/ldrModel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const META: ComponentMetadata[] = JSON.parse(
  readFileSync(resolve(process.cwd(), 'public/components-metadata.json'), 'utf-8'),
).components;
const meta = (id: string) => {
  const m = META.find((c) => c.id === id);
  if (!m) throw new Error(`no metadata for ${id}`);
  return m;
};

let host: HTMLDivElement;
let root: Root;
let unsubscribe: (() => void) | null = null;

beforeEach(() => {
  useSimulatorStore.setState({ components: [], wires: [] } as never);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  unsubscribe?.();
  unsubscribe = null;
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = '';
  useSimulatorStore.setState({ components: [], wires: [] } as never);
});

function openDialog(id: string, metadata: ComponentMetadata, properties: Record<string, unknown>) {
  useSimulatorStore.getState().setComponents([
    { id, metadataId: metadata.id, x: 0, y: 0, properties },
  ] as never);
  const render = () => {
    const comp = useSimulatorStore.getState().components.find((c) => c.id === id)!;
    root.render(
      createElement(PartInspectorDialog, {
        componentId: id,
        componentMetadata: metadata,
        componentProperties: comp.properties,
        pinInfo: [],
        onClose: () => {},
        onDelete: () => {},
        onPropertyChange: (cid, propName, value) => {
          const c = useSimulatorStore.getState().components.find((x) => x.id === cid)!;
          useSimulatorStore.getState().updateComponent(cid, {
            properties: { ...c.properties, [propName]: value },
          });
        },
      }),
    );
  };
  act(() => render());
  unsubscribe = useSimulatorStore.subscribe(() => act(() => render()));
}

function type(input: HTMLInputElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const readouts = () => [...document.querySelectorAll('.pid-value-readout')].map((e) => e.textContent);
const errors = () => [...document.querySelectorAll('.pid-value-error')].map((e) => e.textContent ?? '');
const textInputs = () => [...document.querySelectorAll<HTMLInputElement>('.pid-tab-body input.pid-input')];

describe('the inspector shows what a number field means', () => {
  it('a resistor: "4k7" reads 4.7 kΩ, then "1M" reads 1 MΩ and "1m" 1 mΩ', () => {
    openDialog('r1', meta('resistor'), { value: '4k7' });
    expect(readouts()).toEqual(['= 4.7 kΩ']);
    type(textInputs()[0]!, '1M');
    expect(readouts()).toEqual(['= 1 MΩ']);
    type(textInputs()[0]!, '1m');
    expect(readouts()).toEqual(['= 1 mΩ']);
  });

  it('a preset capacitor typed as "100nF" reads 100 nF (it was 100 fF)', () => {
    openDialog('c1', meta('cap-100n'), { value: '100nF' });
    expect(readouts()).toEqual(['= 100 nF']);
  });

  it('the power supply reads each field in its unit', () => {
    openDialog('ps', meta('power-supply'), { mode: 'dc', voltage: '12V', frequency: '60', currentLimit: '500mA' });
    expect(readouts()).toEqual(['= 12 V', '= 60 Hz', '= 500 mA']);
  });

  it('a text that is not a value says so, and what the simulation uses', () => {
    openDialog('g', meta('signal-generator'), { waveform: 'sine', frequency: '1,5k', amplitude: 'big', offset: 0 });
    expect(readouts()).toEqual(['= 0 V']);
    const [comma, junk] = errors();
    expect(comma).toContain('4.7k');
    expect(comma).toContain('1 kHz');
    expect(junk).toContain('1 V');
    const invalid = textInputs().filter((i) => i.getAttribute('aria-invalid') === 'true');
    expect(invalid).toHaveLength(2);
  });

  it('a field the simulator does not read as a number gets no readout', () => {
    openDialog('pot', meta('potentiometer'), { value: 512 });
    expect(readouts()).toEqual([]);
    expect(errors()).toEqual([]);
  });

  // A field the part's mode does not read is never validated: clearing a DC
  // supply's "AC mode only" frequency showed "Not a value ... Simulates as
  // 50 Hz" although nothing simulates it (velxio/velxio-prod#118 follow-up).
  it("a DC supply's cleared frequency gets no note; in AC mode it does", () => {
    openDialog('ps', meta('power-supply'), { mode: 'dc', voltage: 5, frequency: 50, currentLimit: 1 });
    type(textInputs()[1]!, '');
    expect(errors()).toEqual([]);
    expect(textInputs().filter((i) => i.getAttribute('aria-invalid') === 'true')).toEqual([]);
    expect(readouts()).toEqual(['= 5 V', '= 1 A']);
    const select = document.querySelector<HTMLSelectElement>('.pid-tab-body select.pid-select')!;
    act(() => {
      select.value = 'ac';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const [note] = errors();
    expect(note).toContain('50 Hz');
  });

  it("a DC generator's amplitude is not checked, its offset is", () => {
    openDialog('g', meta('signal-generator'), { waveform: 'dc', frequency: '1,5k', amplitude: 'big', offset: 'five' });
    const [only, ...rest] = errors();
    expect(rest).toEqual([]);
    expect(only).toContain('0 V');
  });

  it('an empty field the mode reads keeps its note', () => {
    openDialog('ps', meta('power-supply'), { mode: 'dc', voltage: '', frequency: 50, currentLimit: 1 });
    const [note] = errors();
    expect(note).toContain('5 V');
  });
});

// velxio/velxio-prod#289: a resistor's value took "39k" and "4k7", but the
// sensors' constants were number boxes that refused them: the NTC module's
// "Fixed resistor (Ω)" and the photoresistor's "RL10 (kΩ)" wanted 39000.
describe('the sensors\' magnitude fields take value notation (#289)', () => {
  const inputOf = (label: string) => {
    const row = [...document.querySelectorAll('.pid-row')].find(
      (r) => r.querySelector('.pid-row-label')?.textContent === label,
    );
    return row?.querySelector<HTMLInputElement>('input') ?? null;
  };
  const props = (id: string) => useSimulatorStore.getState().components.find((c) => c.id === id)!.properties;

  it('the NTC module\'s fixed resistor takes "39k" and reads 39 kΩ', () => {
    openDialog('rt1', meta('ntc-temperature-sensor'), { pullup: 10000 });
    const input = inputOf('Fixed resistor (Ω)');
    expect(input, 'the field').not.toBeNull();
    expect(input!.type).toBe('text');
    type(input!, '39k');
    expect(props('rt1').pullup).toBe('39k');
    expect(readouts()).toContain('= 39 kΩ');
  });

  it('the photoresistor\'s RL10 (kΩ) takes "39k" as 39 kΩ, and a plain number stays in kΩ', () => {
    openDialog('ldr1', meta('photoresistor-sensor'), { rl10: 15 });
    const input = inputOf('RL10 (kΩ)');
    expect(input, 'the field').not.toBeNull();
    expect(input!.type).toBe('text');
    type(input!, '39k');
    expect(ldrParams(props('ldr1')).rl10).toBe(39);
    type(input!, '6');
    expect(ldrParams(props('ldr1')).rl10).toBe(6);
  });

  it('a field that is not a magnitude stays a number box', () => {
    openDialog('hb', meta('heart-beat-sensor'), { bpm: 72 });
    const box = [...document.querySelectorAll<HTMLInputElement>('.pid-tab-body input.pid-input')].find(
      (i) => i.value === '72',
    );
    expect(box?.type).toBe('number');
  });
});

// velxio/velxio-prod#290: the inspector edited only list, text and number
// fields. The relay's integrated diode (include_flyback) and the power
// transistors' heatsink sat in the read-only defaults, under their stored
// names and with the catalogue's default: a book project with the diode
// removed still said "true", and chapters 8 and 13 ask the reader to tick or
// untick that box.
describe('the inspector edits on/off fields (#290)', () => {
  const box = (label: string) => {
    const row = [...document.querySelectorAll('.pid-row')].find(
      (r) => r.querySelector('.pid-row-label')?.textContent === label,
    );
    return row?.querySelector<HTMLInputElement>('input[type="checkbox"]') ?? null;
  };
  const props = (id: string) => useSimulatorStore.getState().components.find((c) => c.id === id)!.properties;
  const click = (el: HTMLElement) => act(() => el.click());

  it('the relay\'s diode is a checkbox with its label, showing the project\'s value', () => {
    openDialog('k1', meta('relay'), { coil_voltage: 5, include_flyback: false });
    const diode = box('Integrated flyback diode across coil');
    expect(diode, 'the checkbox').not.toBeNull();
    expect(diode!.checked).toBe(false);
    click(diode!);
    expect(props('k1').include_flyback).toBe(true);
    // Not listed again among the read-only defaults under its stored name.
    const dim = [...document.querySelectorAll('.pid-row--dim .pid-row-label')].map((e) => e.textContent);
    expect(dim).not.toContain('include_flyback');
  });

  it('a saved "false" reads unticked, and a missing value takes the catalogue default', () => {
    openDialog('k2', meta('relay'), { include_flyback: 'false' });
    expect(box('Integrated flyback diode across coil')!.checked).toBe(false);
    unsubscribe?.();
    unsubscribe = null;
    act(() => root.unmount());
    root = createRoot(host);
    openDialog('k3', meta('relay'), {});
    expect(box('Integrated flyback diode across coil')!.checked).toBe(true);
  });

  it('a power transistor\'s heatsink can be ticked', () => {
    openDialog('q1', meta('mosfet-irf540'), {});
    const sink = box('Heatsink');
    expect(sink, 'the checkbox').not.toBeNull();
    expect(sink!.checked).toBe(false);
    click(sink!);
    expect(props('q1').heatsink).toBe(true);
  });
});


describe('the relay netlist reads a saved "false" as no diode (#290)', () => {
  it('include_flyback "false" leaves the diode out', async () => {
    const { buildNetlist } = await import('../simulation/spice/NetlistBuilder');
    const w = (id: string, a: [string, string], b: [string, string]) => ({
      id,
      start: { componentId: a[0], pinName: a[1] },
      end: { componentId: b[0], pinName: b[1] },
    });
    const input = (flag: unknown) => ({
      // The relay-pull-in spec's circuit: the coil on a bench supply, COM
      // through NO to a 1 k load (a relay with nothing on its contacts is
      // left out of the deck).
      components: [
        { id: 'psu1', metadataId: 'power-supply', properties: { voltage: 5, currentLimit: 1 } },
        { id: 'k1', metadataId: 'relay', properties: { coil_voltage: 5, include_flyback: flag } },
        { id: 'rl', metadataId: 'resistor', properties: { value: '1000' } },
      ],
      wires: [
        w('w1', ['psu1', '+'], ['k1', 'COIL+']),
        w('w2', ['k1', 'COIL-'], ['psu1', '-']),
        w('w3', ['psu1', '+'], ['k1', 'COM']),
        w('w4', ['k1', 'NO'], ['rl', '1']),
        w('w5', ['rl', '2'], ['psu1', '-']),
      ],
      boards: [],
      analysis: { kind: 'op' as const },
    });
    // The deck's first line is a timestamp.
    const deck = (flag: unknown) => buildNetlist(input(flag) as never).netlist.replace(/^\* Velxio circuit @.*\n/, '');
    const withDiode = deck(true);
    const text = deck('false');
    const bool = deck(false);
    expect(withDiode).toMatch(/^D_k1_fly /m);
    expect(text).toBe(bool);
    expect(text).not.toMatch(/^D_k1_fly /m);
  });
});
