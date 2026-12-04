/**
 * Raspberry Pi 4 Model B — Velxio board art.
 *
 * Uses a realistic top-down product photo of the Raspberry Pi 4 as the board
 * sprite. The source shipped on a solid white background; it was flood-filled
 * to a transparent PNG and cropped tight to the board outline so it composites
 * cleanly on the canvas -> frontend/src/assets/raspberry-pi-4-board.png.
 *
 * The 40-pin GPIO header coordinates were calibrated against that image and
 * are exposed through the `pinInfo` getter, so the wire system anchors every
 * wire on the real header pins. Pin names follow the standard BCM/40-pin
 * convention shared by every Pi from the 1B+ onwards, so example wires
 * transfer between Pi models by name.
 */

import pi4img from '../../assets/raspberry-pi-4-board.png';
import { buildPi40PinHeader } from './pi40PinHeader';

// Native size of the cropped, transparent board PNG, and on-canvas render size.
const NATIVE_W = 925;
const NATIVE_H = 602;
const DISPLAY_W = 330;
const SCALE = DISPLAY_W / NATIVE_W;
const DISPLAY_H = Math.round(NATIVE_H * SCALE);

// GPIO 40-pin header calibration, in native cropped-PNG pixels: the centre
// of column 1 (pin 1 / pin 2), the pitch, and the two rows. The edge row is
// the even pins (5V, 5V, GND...), the inner row the odd ones (3V3, GPIO2...):
// see pi40PinHeader.ts.
const HDR_X0 = 108;
const HDR_STEP = 25.8;
const HDR_Y_EDGE = 26;
const HDR_Y_INNER = 51;

class RaspberryPi4Element extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
  }

  connectedCallback() {
    this.render();
  }

  /**
   * Pin tip coordinates in CSS pixels relative to the element's top-left,
   * calibrated to the GPIO header in the board photo.
   */
  get pinInfo() {
    return buildPi40PinHeader({
      xStart: HDR_X0 * SCALE,
      xStep: HDR_STEP * SCALE,
      yEdge: HDR_Y_EDGE * SCALE,
      yInner: HDR_Y_INNER * SCALE,
    });
  }

  render() {
    this.shadowRoot!.innerHTML = `
      <style>
        :host {
          display: block;
          width: ${DISPLAY_W}px;
          height: ${DISPLAY_H}px;
          position: relative;
        }
        img {
          width: 100%;
          height: 100%;
          display: block;
          user-select: none;
          -webkit-user-drag: none;
          pointer-events: none;
        }
      </style>
      <img src="${pi4img}" alt="Raspberry Pi 4 Model B" draggable="false" />
    `;
  }
}

if (!customElements.get('velxio-raspberry-pi-4')) {
  customElements.define('velxio-raspberry-pi-4', RaspberryPi4Element);
}

export {};
