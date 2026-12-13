// @vitest-environment jsdom
/**
 * A NeoPixel ring and a matrix show the colour and the brightness they are
 * sent, on the elements themselves.
 *
 * Both elements take each channel as a share of full. They were handed the
 * bytes of the wire, so any channel that was not zero was drawn at full: a
 * fade jumped from dark to bright, setBrightness() did nothing, and (0, 8, 128)
 * was cyan. The single NeoPixel was right, which is why it went unseen.
 */
import { describe, it, expect, afterEach } from 'vitest';
import '@wokwi/elements';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts/SensorParts';

type Rgb = { r: number; g: number; b: number };

const offs: Array<() => void> = [];
afterEach(() => {
  for (const off of offs.splice(0)) off();
  document.body.innerHTML = '';
});

async function place(tag: string, part: string, props: Record<string, unknown>) {
  const el = Object.assign(document.createElement(tag), props) as HTMLElement & {
    updateComplete: Promise<unknown>;
  };
  document.body.appendChild(el);
  await el.updateComplete;
  let show: (pixels: Rgb[]) => void = () => {};
  const sim = {
    subscribeWs2812: (_pin: number, sink: (pixels: Rgb[]) => void) => ((show = sink), () => {}),
  };
  const off = PartSimulationRegistry.get(part)!.attachEvents!(
    el,
    sim as never,
    (name) => (name === 'DIN' ? 6 : null),
    part,
  );
  offs.push(off);
  return { el, show };
}

const rgb = (css: string) => css.match(/\d+/g)!.map(Number);

describe('the ring', () => {
  it('draws the hue it is sent, dimmer for a dimmer pixel, and dark for none', async () => {
    const { el, show } = await place('wokwi-led-ring', 'led-ring', { pixels: 5 });
    show([
      { r: 255, g: 0, b: 0 },
      { r: 128, g: 0, b: 0 },
      { r: 10, g: 0, b: 0 },
      { r: 0, g: 8, b: 128 },
      { r: 0, g: 0, b: 0 },
    ]);
    const fills = [...el.shadowRoot!.querySelectorAll<SVGElement>('rect.pixel')].map((p) =>
      rgb(p.style.fill),
    );
    expect(fills[0]).toEqual([255, 0, 0]);
    const [full, half, tenth] = [fills[0][0], fills[1][0], fills[2][0]];
    expect(full > half && half > tenth && tenth > 40).toBe(true);
    // blue with a little green in it, not cyan
    expect(fills[3][2]).toBeGreaterThan(2.5 * fills[3][1]);
    expect(fills[4]).toEqual([0, 0, 0]);
  });
});

describe('the matrix', () => {
  it('glows with the brightness it is sent', async () => {
    const { el, show } = await place('wokwi-neopixel-matrix', 'neopixel-matrix', { rows: 1, cols: 4 });
    show([
      { r: 255, g: 0, b: 0 },
      { r: 64, g: 0, b: 0 },
      { r: 0, g: 0, b: 0 },
      { r: 0, g: 8, b: 128 },
    ]);
    const glow = [...el.shadowRoot!.querySelectorAll('g.pixel')].map(
      (p) => p.querySelectorAll<SVGElement>('ellipse')[3],
    );
    const opacity = glow.map((g) => Number(g.style.opacity));
    expect(opacity[0]).toBe(1);
    expect(opacity[1] > 0.1 && opacity[1] < 0.6).toBe(true);
    expect(opacity[2]).toBe(0);
    const [r, g, b] = rgb(glow[3].style.fill);
    expect(b > 2.5 * g && r < g).toBe(true);
  });
});
