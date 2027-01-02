/**
 * <velxio-logic-analyzer>: the eight-channel logic analyzer, part
 * `logic-analyzer`. Wokwi's `wokwi-logic-analyzer`, with its pins: D0 to D7
 * and GND.
 *
 * The instrument itself is the oscilloscope panel: the part puts each wired
 * channel on it (simulation/parts/LogicAnalyzerPart.ts). It draws no current
 * and changes nothing on the lines it watches.
 */

export const LOGIC_ANALYZER_TAG = 'velxio-logic-analyzer';
export const LOGIC_ANALYZER_CHANNELS = 8;

const W = 96;
const PITCH = 12;
const FIRST_Y = 16;
const H = FIRST_Y + LOGIC_ANALYZER_CHANNELS * PITCH + 14;

export const logicAnalyzerPins = [
  ...Array.from({ length: LOGIC_ANALYZER_CHANNELS }, (_, i) => ({
    name: `D${i}`,
    x: 0,
    y: FIRST_Y + i * PITCH,
    number: i + 1,
    signals: [] as Array<unknown>,
  })),
  {
    name: 'GND',
    x: 0,
    y: FIRST_Y + LOGIC_ANALYZER_CHANNELS * PITCH,
    number: LOGIC_ANALYZER_CHANNELS + 1,
    signals: [{ type: 'power', signal: 'GND' }] as Array<unknown>,
  },
];

const TRACE = ['#4fc3f7', '#81c784', '#ffb74d', '#e57373', '#ba68c8', '#fff176', '#4db6ac', '#f06292'];

function svg(): string {
  const leads = logicAnalyzerPins
    .map(
      (p) => `
        <line x1="0" y1="${p.y}" x2="14" y2="${p.y}" stroke="#555555" stroke-width="2" />
        <text x="18" y="${p.y + 2.2}" font-family="monospace" font-size="6" fill="#d7dde6">${p.name}</text>`,
    )
    .join('');
  // A small square wave per channel, as the screen of the instrument.
  const waves = Array.from({ length: LOGIC_ANALYZER_CHANNELS }, (_, i) => {
    const y = FIRST_Y + i * PITCH;
    const step = 6 + (i % 3) * 3;
    let d = `M40,${y + 3}`;
    for (let x = 40, up = false; x < 86; x += step, up = !up) {
      d += ` V${up ? y + 3 : y - 3} H${Math.min(86, x + step)}`;
    }
    return `<path d="${d}" fill="none" stroke="${TRACE[i]}" stroke-width="1.1" />`;
  }).join('');
  return `
      <style>
        :host { display: inline-block; line-height: 0; }
        svg   { display: block; overflow: visible; }
      </style>
      <svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Logic analyzer">
        <rect x="14" y="3" width="${W - 16}" height="${H - 6}" rx="4" fill="#23282f" stroke="#10141a" stroke-width="1.5" />
        <rect x="36" y="8" width="54" height="${H - 16}" rx="2" fill="#0d1117" stroke="#3a424d" stroke-width="1" />
        ${waves}
        ${leads}
      </svg>`;
}

if (typeof customElements !== 'undefined' && !customElements.get(LOGIC_ANALYZER_TAG)) {
  customElements.define(
    LOGIC_ANALYZER_TAG,
    class extends HTMLElement {
      readonly pinInfo = logicAnalyzerPins;
      /** Comma-separated names for the channels, D0 first (Wokwi's attribute). */
      channelNames = '';
      constructor() {
        super();
        this.attachShadow({ mode: 'open' }).innerHTML = svg();
      }
    },
  );
}
