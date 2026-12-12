/**
 * TP4056 single-cell Li-ion/LiPo charger module (with protection), as a
 * Web Component. 120 x 60 px; pins along the bottom edge (y = 60):
 *   IN+ (10)   IN- (26)   B+ (50)   B- (66)   OUT+ (90)   OUT- (106)
 * The electrical behaviour is the 'tp4056' mapper in componentToSpice.ts.
 */

const STYLE = ':host{display:inline-block;line-height:0}';
const PIN_LABEL = 'font-family="monospace" font-size="6" font-weight="bold" fill="#f3f3f3"';

const TP4056_PINS = [
  { name: 'IN+',  x: 10,  y: 60, number: 1, signals: [{ type: 'power', signal: 'VCC' }] },
  { name: 'IN-',  x: 26,  y: 60, number: 2, signals: [{ type: 'power', signal: 'GND' }] },
  { name: 'B+',   x: 50,  y: 60, number: 3, signals: [] as string[] },
  { name: 'B-',   x: 66,  y: 60, number: 4, signals: [{ type: 'power', signal: 'GND' }] },
  { name: 'OUT+', x: 90,  y: 60, number: 5, signals: [] as string[] },
  { name: 'OUT-', x: 106, y: 60, number: 6, signals: [{ type: 'power', signal: 'GND' }] },
];

class Tp4056Element extends HTMLElement {
  readonly pinInfo = TP4056_PINS;

  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>${STYLE}</style>
      <svg width="120" height="60" viewBox="0 0 120 60" xmlns="http://www.w3.org/2000/svg">
        ${TP4056_PINS.map((p) => `<line x1="${p.x}" y1="46" x2="${p.x}" y2="60" stroke="#b8b8b8" stroke-width="2"/>`).join('')}
        <rect x="2" y="2" width="116" height="46" rx="3" fill="#1d4f8c" stroke="#0d2c52" stroke-width="1.2"/>
        <rect x="38" y="0" width="44" height="7" rx="1" fill="#c9ccd1" stroke="#555" stroke-width="0.8"/>
        <rect x="44" y="18" width="32" height="18" rx="1" fill="#15181e"/>
        <text x="60" y="30" text-anchor="middle" font-family="monospace" font-size="7" fill="#e8e8e8">TP4056</text>
        <circle cx="14" cy="14" r="3" fill="#e0b000"/>
        <circle cx="26" cy="14" r="3" fill="#3cb043"/>
        <text x="6" y="22" font-family="monospace" font-size="4" fill="#cfe0f5">CHRG</text>
        <text x="20" y="22" font-family="monospace" font-size="4" fill="#cfe0f5">STDBY</text>
        ${TP4056_PINS.map((p) => `<text x="${p.x}" y="54" text-anchor="middle" ${PIN_LABEL}>${p.name}</text>`).join('')}
      </svg>`;
  }
}

if (!customElements.get('velxio-tp4056')) {
  customElements.define('velxio-tp4056', Tp4056Element);
}
