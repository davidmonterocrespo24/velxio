/**
 * <velxio-tp4056>: the TP4056 single-cell Li-ion / LiPo charger module with
 * protection, drawn from the board that is sold (03962A, 28 x 17.3 mm, the
 * USB-C one) at 4.5 px per mm:
 *
 *   left    the USB socket between the IN+ and IN- pads
 *   middle  the charger (SOP-8) under its two status LEDs, R3 sets the current
 *   right   the protection, DW01A (SOT-23-6) and FS8205A (TSSOP-8), and the
 *           pads OUT+, B+, B-, OUT- from top to bottom, at the edge with the
 *           two notches
 *
 * The LEDs are drawn off. The electrical behaviour is the 'tp4056' mapper in
 * componentToSpice.ts.
 */

const W = 126;
const H = 78;
const LEFT_X = 7;
const RIGHT_X = 117;

const PIN_INFO = [
  { name: 'IN+', x: LEFT_X, y: 8, number: 1, signals: [{ type: 'power', signal: 'VCC' }] },
  { name: 'IN-', x: LEFT_X, y: 70, number: 2, signals: [{ type: 'power', signal: 'GND' }] },
  { name: 'B+', x: RIGHT_X, y: 23, number: 3, signals: [] as unknown[] },
  { name: 'B-', x: RIGHT_X, y: 55, number: 4, signals: [{ type: 'power', signal: 'GND' }] },
  { name: 'OUT+', x: RIGHT_X, y: 8, number: 5, signals: [] as unknown[] },
  { name: 'OUT-', x: RIGHT_X, y: 70, number: 6, signals: [{ type: 'power', signal: 'GND' }] },
];

const each = (at: number[], draw: (v: number) => string) => at.map(draw).join('');

/** A chip resistor or capacitor: two solder ends, a body, the silk around it. */
function smd(x: number, y: number, w: number, h: number, body: string, code = ''): string {
  const lying = w > h;
  const end = lying
    ? `<rect x="${x}" y="${y}" width="${w * 0.24}" height="${h}"/><rect x="${x + w * 0.76}" y="${y}" width="${w * 0.24}" height="${h}"/>`
    : `<rect x="${x}" y="${y}" width="${w}" height="${h * 0.24}"/><rect x="${x}" y="${y + h * 0.76}" width="${w}" height="${h * 0.24}"/>`;
  const mid = lying
    ? `<rect x="${x + w * 0.24}" y="${y}" width="${w * 0.52}" height="${h}" fill="${body}"/>`
    : `<rect x="${x}" y="${y + h * 0.24}" width="${w}" height="${h * 0.52}" fill="${body}"/>`;
  const text = code
    ? `<text x="${x + w / 2}" y="${y + h / 2 + 0.9}" font-size="2.6" fill="#f2f2f2" text-anchor="middle">${code}</text>`
    : '';
  return `<rect x="${x - 1}" y="${y - 1}" width="${w + 2}" height="${h + 2}" rx="1.2" fill="none" stroke="#e9eef6" stroke-width="0.5"/>
    <g fill="#cfd3d8">${end}</g>${mid}${text}`;
}

/** A status LED, off: white package, clear lens over the die. */
function led(x: number, y: number, die: string): string {
  return `<rect x="${x - 1}" y="${y - 1}" width="15" height="7.5" fill="none" stroke="#e9eef6" stroke-width="0.6"/>
    <rect x="${x}" y="${y}" width="13" height="5.5" fill="#cfd3d8"/>
    <rect x="${x + 2.6}" y="${y}" width="7.8" height="5.5" fill="#f4f1e4"/>
    <rect x="${x + 4}" y="${y + 1}" width="5" height="3.5" rx="1" fill="${die}"/>`;
}

const PAD = (p: { x: number; y: number }) =>
  `<rect x="${p.x - 4.6}" y="${p.y - 4.6}" width="9.2" height="9.2" rx="0.8" fill="#dfe2e5" stroke="#a9afb6" stroke-width="0.5"/>
   <circle cx="${p.x}" cy="${p.y}" r="2.3" fill="#10151c" stroke="#8d949c" stroke-width="0.7"/>`;

const DRAWING = `
  <defs>
    <linearGradient id="tp-shell" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#9da3aa"/><stop offset="0.14" stop-color="#eef0f2"/>
      <stop offset="0.5" stop-color="#cdd1d6"/><stop offset="0.86" stop-color="#e3e6e9"/><stop offset="1" stop-color="#8d939a"/>
    </linearGradient>
  </defs>

  <!-- PCB, with the two notches of the battery edge -->
  <path d="M3 0.5H125.5V1.6A2 2 0 0 0 123.5 3.6V74.4A2 2 0 0 0 125.5 76.4V77.5H3A1.5 1.5 0 0 1 1.5 76V2A1.5 1.5 0 0 1 3 0.5Z"
        fill="#1552a0" stroke="#0c3266" stroke-width="0.8"/>

  <!-- Copper under the solder mask -->
  <g fill="none" stroke="#2b6cbd" stroke-linecap="round" stroke-linejoin="round">
    <path d="M12 8H21L31 18V27" stroke-width="2.4"/>
    <path d="M12 70H23L31 62V56" stroke-width="2.4"/>
    <path d="M112 8H104L98 14V20H112" stroke-width="2.4"/>
    <path d="M62 27V20H70L78 28V34H98L104 27H112" stroke-width="1.6"/>
    <path d="M112 55H105M112 70H103L99 66" stroke-width="2.4"/>
    <path d="M44 28V17M50 28V22H64V17M56 52V60H66" stroke-width="1"/>
  </g>

  <!-- USB-C socket -->
  <g fill="#dfe2e5">
    <rect x="8" y="20" width="7" height="4.5" rx="1"/><rect x="8" y="53.5" width="7" height="4.5" rx="1"/>
    <rect x="23" y="20" width="7" height="4.5" rx="1"/><rect x="23" y="53.5" width="7" height="4.5" rx="1"/>
    ${each([28.5, 32.5, 36.5, 40.5, 44.5, 48.5], (y) => `<rect x="30" y="${y - 1}" width="5" height="2"/>`)}
  </g>
  <rect x="0" y="22.5" width="31.5" height="33" rx="2" fill="url(#tp-shell)" stroke="#767c84" stroke-width="0.7"/>
  <path d="M2.2 24V54" stroke="#7d838b" stroke-width="0.6"/>
  <g fill="none" stroke="#8b9199" stroke-width="0.6">
    <path d="M11 30.5H19V34H11ZM11 44H19V47.5H11Z"/><path d="M25.5 23V55"/>
  </g>

  <!-- Status LEDs and their resistors -->
  ${led(37, 3.6, '#f0b9ab')}
  ${led(56, 3.6, '#b9cdf0')}
  ${smd(38, 14, 9, 4.4, '#17181b', '102')}
  ${smd(58, 14, 9, 4.4, '#17181b', '102')}

  <!-- TP4056, SOP-8 -->
  <g fill="#d5d9dd">
    ${each([42, 48, 54, 60], (x) => `<rect x="${x - 1.2}" y="22.5" width="2.4" height="33"/>`)}
  </g>
  <rect x="38.5" y="28" width="25" height="22" rx="0.8" fill="#1b1c1f" stroke="#08090a" stroke-width="0.6"/>
  <circle cx="41.7" cy="46.6" r="1.2" fill="#3a3c41"/>
  <text x="51" y="38.4" font-size="5" fill="#b9bec5" text-anchor="middle">TP4056</text>
  <text x="51" y="44" font-size="3.4" fill="#8d939b" text-anchor="middle">B1702U</text>

  <!-- Capacitors, the current-setting resistor R3 -->
  ${smd(68.5, 33, 5, 10, '#b08a5c')}
  ${smd(78, 33, 5, 10, '#b08a5c')}
  ${smd(38, 62, 10, 5, '#b08a5c')}
  ${smd(57, 62, 10, 5, '#17181b', '122')}
  ${smd(78, 13, 5, 9.6, '#17181b')}
  ${smd(78, 52, 5, 9.6, '#17181b')}

  <!-- DW01A, SOT-23-6 -->
  <g fill="#d5d9dd">${each([92, 96.5, 101], (x) => `<rect x="${x - 0.9}" y="15" width="1.8" height="15"/>`)}</g>
  <rect x="89.5" y="18" width="14" height="9" rx="0.6" fill="#1b1c1f" stroke="#08090a" stroke-width="0.5"/>
  <text x="96.5" y="24" font-size="3.6" fill="#a9afb6" text-anchor="middle">DW01A</text>

  <!-- FS8205A, TSSOP-8 -->
  <g fill="#d5d9dd">${each([39.5, 44.5, 49.5, 54.5], (y) => `<rect x="87.5" y="${y - 0.9}" width="18" height="1.8"/>`)}</g>
  <rect x="90.5" y="35.5" width="12" height="23" rx="0.6" fill="#1b1c1f" stroke="#08090a" stroke-width="0.5"/>
  <circle cx="92.6" cy="37.8" r="0.8" fill="#3a3c41"/>
  <text transform="translate(97.8 47) rotate(-90)" font-size="4" fill="#a9afb6" text-anchor="middle">8205A</text>

  <!-- Silkscreen -->
  <g fill="#f3f6fb" font-weight="700">
    <text x="14.5" y="10.6" font-size="8">+</text>
    <text x="14.5" y="72.6" font-size="8">-</text>
    <text x="110.5" y="10.4" font-size="6.4" text-anchor="end">OUT+</text>
    <text x="117" y="34.4" font-size="6.4" text-anchor="middle">B+</text>
    <text x="117" y="48.4" font-size="6.4" text-anchor="middle">B-</text>
    <text x="110.5" y="72.6" font-size="6.4" text-anchor="end">OUT-</text>
    <text x="81" y="74.6" font-size="4.6" text-anchor="middle">03962A</text>
    <text x="52.5" y="73.4" font-size="3.6" text-anchor="middle">R3</text>
  </g>

  ${PIN_INFO.map(PAD).join('')}`;

export class Tp4056Element extends HTMLElement {
  readonly pinInfo = PIN_INFO;

  constructor() {
    super();
    this.attachShadow({ mode: 'open' }).innerHTML = `
      <style>
        :host { display: inline-block; line-height: 0; }
        svg { display: block; overflow: visible; }
        text { font-family: Arial, Helvetica, sans-serif; pointer-events: none; }
      </style>
      <svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg">${DRAWING}</svg>`;
  }
}

if (!customElements.get('velxio-tp4056')) {
  customElements.define('velxio-tp4056', Tp4056Element);
}
