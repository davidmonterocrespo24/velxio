/**
 * Raspberry Pi Pico and Pico W Web Components
 *
 * Dimensions: 20.9 mm × 52.75 mm → 105 × 264 px (× 5 px/mm)
 *
 * The two boards share the footprint and the 40 castellated pads, so they
 * share the pin table below and differ in the picture only: the Pico W
 * carries the CYW43439 wireless module and its antenna at the far end from
 * the USB port. `velxio-pi-pico` draws the Pico, `velxio-pi-pico-w` the
 * Pico W. Until 2026-12 both kinds drew the Pico W (issue #429).
 *
 * Only the Pico lights its LED: GP25 drives it. The Pico W's hangs from the
 * wireless chip, which no sketch's GP25 reaches.
 */
import type { BoardLedVisuals } from '../../types/board';
import { lightLedDot } from './ledVisual';

const PICO_ART = {
  'pico-w': { src: '/boards/pi-pico-w.svg', alt: 'Raspberry Pi Pico W' },
  pico: { src: '/boards/pi-pico.svg', alt: 'Raspberry Pi Pico' },
} as const;

// Pi Pico W pins: 1.6 mm → x=8 (left), 19.3 mm → x=97 (right)
const PINS_PI_PICO_W = [
  { name: 'GP0', x: 8, y: 17 },
  { name: 'GP1', x: 8, y: 30 },
  { name: 'GND.1', x: 8, y: 42 },
  { name: 'GP2', x: 8, y: 55 },
  { name: 'GP3', x: 8, y: 68 },
  { name: 'GP4', x: 8, y: 81 },
  { name: 'GP5', x: 8, y: 93 },
  { name: 'GND.2', x: 8, y: 106 },
  { name: 'GP6', x: 8, y: 119 },
  { name: 'GP7', x: 8, y: 131 },
  { name: 'GP8', x: 8, y: 144 },
  { name: 'GP9', x: 8, y: 157 },
  { name: 'GND.3', x: 8, y: 169 },
  { name: 'GP10', x: 8, y: 182 },
  { name: 'GP11', x: 8, y: 195 },
  { name: 'GP12', x: 8, y: 207 },
  { name: 'GP13', x: 8, y: 220 },
  { name: 'GND.4', x: 8, y: 233 },
  { name: 'GP14', x: 8, y: 246 },
  { name: 'GP15', x: 8, y: 258 },
  { name: 'GP16', x: 97, y: 258 },
  { name: 'GP17', x: 97, y: 246 },
  { name: 'GND.5', x: 97, y: 233 },
  { name: 'GP18', x: 97, y: 220 },
  { name: 'GP19', x: 97, y: 207 },
  { name: 'GP20', x: 97, y: 195 },
  { name: 'GP21', x: 97, y: 182 },
  { name: 'GND.6', x: 97, y: 169 },
  { name: 'GP22', x: 97, y: 157 },
  { name: 'RUN', x: 97, y: 144 },
  { name: 'GP26', x: 97, y: 131 },
  // Alias entries: examples and saved projects also reference the ADC pins
  // as A0/A1/A2 (Arduino-style) — same physical pins, same coordinates.
  // Without these the wire endpoint anchored at the board corner. Mirrors
  // the RX2/16 dual-entry precedent in Esp32Element.
  { name: 'A0', x: 97, y: 131 },
  { name: 'GP27', x: 97, y: 119 },
  { name: 'A1', x: 97, y: 119 },
  { name: 'GND.7', x: 97, y: 106 },
  { name: 'GP28', x: 97, y: 93 },
  { name: 'A2', x: 97, y: 93 },
  { name: 'ADC_VREF', x: 97, y: 81 },
  { name: '3V3', x: 97, y: 68 },
  { name: '3V3_EN', x: 97, y: 55 },
  { name: 'GND.8', x: 97, y: 42 },
  { name: 'VSYS', x: 97, y: 30 },
  { name: 'VBUS', x: 97, y: 17 },
  // GP25 is the onboard LED, not a header pin — but pico-blink-style
  // examples wire an external LED to it for visibility. Anchor at the LED
  // silk so those wires stop falling back to the board corner.
  { name: 'GP25', x: 40, y: 14 },
];

/** The Pico's LED, on the body its picture draws above the "LED" silk. */
const PICO_LED = { x: 23.7, y: 32.9, size: 6, color: '#3ddc6a' };

class PiPicoWElement extends HTMLElement {
  /** Which board this element draws (the subclass below draws the Pico). */
  protected get art(): (typeof PICO_ART)[keyof typeof PICO_ART] {
    return PICO_ART['pico-w'];
  }

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
  }

  connectedCallback() {
    this.render();
  }

  get pinInfo() {
    return PINS_PI_PICO_W;
  }

  private render() {
    if (!this.shadowRoot) return;
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: inline-block; line-height: 0; position: relative; }
        img   { display: block; }
      </style>
      <img
        src="${this.art.src}"
        width="105"
        height="264"
        draggable="false"
        alt="${this.art.alt}"
      />
    `;
  }
}

/** The Pico: same pads, its own picture (no wireless module), and its LED. */
class PiPicoElement extends PiPicoWElement {
  private _leds: BoardLedVisuals = {};
  private dot: HTMLElement | null = null;

  protected override get art(): (typeof PICO_ART)[keyof typeof PICO_ART] {
    return PICO_ART.pico;
  }

  override connectedCallback() {
    super.connectedCallback();
    const { x, y, size } = PICO_LED;
    this.dot = document.createElement('div');
    this.dot.dataset.onboardLed = 'led';
    this.dot.style.cssText =
      `position:absolute;left:${x - size / 2}px;top:${y - size / 2}px;width:${size}px;height:${size}px;` +
      'border-radius:50%;opacity:0;transition:opacity 40ms linear;pointer-events:none;';
    this.shadowRoot?.appendChild(this.dot);
    this.applyLeds();
  }

  /** What the canvas worked out for the LED, as on the ESP32's element. */
  set onboardLeds(v: BoardLedVisuals | undefined) {
    this._leds = v ?? {};
    this.applyLeds();
  }
  get onboardLeds(): BoardLedVisuals {
    return this._leds;
  }

  private applyLeds() {
    if (this.dot) lightLedDot(this.dot, this._leds.led, PICO_LED.size, PICO_LED.color);
  }
}

if (!customElements.get('velxio-pi-pico-w')) {
  customElements.define('velxio-pi-pico-w', PiPicoWElement);
}
if (!customElements.get('velxio-pi-pico')) {
  customElements.define('velxio-pi-pico', PiPicoElement);
}
