// @vitest-environment jsdom
/**
 * The Pico and the Pico W each draw as themselves (issue #429).
 *
 * Both kinds rendered <velxio-pi-pico-w>, so a plain Pico showed the Pico W's
 * wireless module, and the picker's Pico card showed an Arduino Nano RP2040
 * Connect. The two boards share the footprint and every pad, so they share
 * the pin table and differ in the picture only.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';
import '../components/velxio-components/PiPicoWElement';

type PicoEl = HTMLElement & { pinInfo: Array<{ name: string; x: number; y: number }> };

function mount(tag: string): PicoEl {
  const el = document.createElement(tag) as PicoEl;
  document.body.appendChild(el);
  return el;
}

const src = (rel: string) => readFileSync(join(__dirname, rel), 'utf8');

describe('Pico and Pico W art', () => {
  it('the Pico draws pi-pico.svg and the Pico W draws pi-pico-w.svg', () => {
    const pico = mount('velxio-pi-pico').shadowRoot!.querySelector('img')!;
    const picoW = mount('velxio-pi-pico-w').shadowRoot!.querySelector('img')!;
    expect(pico.getAttribute('src')).toBe('/boards/pi-pico.svg');
    expect(pico.getAttribute('alt')).toBe('Raspberry Pi Pico');
    expect(picoW.getAttribute('src')).toBe('/boards/pi-pico-w.svg');
    expect(picoW.getAttribute('alt')).toBe('Raspberry Pi Pico W');
  });

  it('both keep the one pin table, so wires land on the same pads', () => {
    expect(mount('velxio-pi-pico').pinInfo).toEqual(mount('velxio-pi-pico-w').pinInfo);
  });

  it('the canvas renders each kind with its own element', () => {
    const canvas = src('../components/simulator/BoardOnCanvas.tsx');
    expect(canvas).toMatch(/case 'raspberry-pi-pico':\s*return <PiPico /);
    expect(canvas).toMatch(/case 'pi-pico-w':\s*return <PiPicoW /);
  });

  it("the picker's Pico card is a Pico, not a Nano RP2040 Connect", () => {
    const picker = src('../components/ComponentPickerModal.tsx');
    expect(picker).toContain("'raspberry-pi-pico': 'velxio-pi-pico',");
    expect(picker).not.toContain("'raspberry-pi-pico': 'wokwi-nano-rp2040-connect'");
  });

  it('the docs no longer show one picture for both boards', () => {
    const docs = join(__dirname, '../../../docs/img/boards');
    const pico = readFileSync(join(docs, 'raspberry-pi-pico.png'));
    const picoW = readFileSync(join(docs, 'pi-pico-w.png'));
    expect(pico.equals(picoW)).toBe(false);
  });
});
