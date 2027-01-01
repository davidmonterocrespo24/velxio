/**
 * The schematic symbols and the text label: <velxio-ground-symbol> (part
 * `gnd`), <velxio-vcc-symbol> (part `vcc`) and <velxio-text-label> (part
 * `text`). They carry Wokwi's names for the same three things (wokwi-gnd,
 * wokwi-vcc, wokwi-text), pins included, so a Wokwi diagram imports and
 * exports them as they are.
 */

/*
 * <velxio-ground-symbol>: the schematic ground, one pin named GND at the top.
 *
 * The netlist makes the net of any pin called GND node 0 (NetlistBuilder,
 * GROUND_PIN_RE), so the symbol needs no model of its own: wiring it is what
 * gives a circuit without a board its 0 V reference.
 *
 * `fault` is set by the part (simulation/parts/SymbolParts.ts) when the symbol sits on a supply,
 * which the simulation ignores and a bench would not: the bars turn red and
 * the hover title says why.
 */

export const GROUND_PIN = 'GND';
const W = 28;
const H = 34;

export const groundSymbolPins = [
  { name: GROUND_PIN, x: W / 2, y: 0, number: 1, signals: [{ type: 'power', signal: 'GND' }] },
];

const OK_TITLE = 'Ground: the net on GND is node 0 (0 V)';

const escapeText = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function groundSymbolSvg(fault: string | null): string {
  const ink = fault ? '#c0392b' : '#1a1a1a';
  const c = W / 2;
  return `
      <style>
        :host { display: inline-block; line-height: 0; }
        svg   { display: block; overflow: visible; }
        .silk { font: 700 5.5px sans-serif; text-anchor: middle; pointer-events: none; }
      </style>
      <svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Ground symbol">
        <title>${escapeText(fault ?? OK_TITLE)}</title>
        <line x1="${c}" y1="0" x2="${c}" y2="10" stroke="#555555" stroke-width="2" />
        <rect x="2" y="10" width="24" height="23" rx="3" fill="#eaefea" stroke="${fault ? '#c0392b' : '#2a2a2a'}" stroke-width="1.2" />
        <line x1="${c}" y1="10" x2="${c}" y2="15" stroke="${ink}" stroke-width="1.8" />
        <line x1="${c - 8}" y1="15.5" x2="${c + 8}" y2="15.5" stroke="${ink}" stroke-width="1.8" />
        <line x1="${c - 5}" y1="19.5" x2="${c + 5}" y2="19.5" stroke="${ink}" stroke-width="1.8" />
        <line x1="${c - 2}" y1="23.5" x2="${c + 2}" y2="23.5" stroke="${ink}" stroke-width="1.8" />
        <text class="silk" x="${c}" y="30.6" fill="${ink}">GND</text>
      </svg>`;
}

if (typeof customElements !== 'undefined' && !customElements.get('velxio-ground-symbol')) {
  customElements.define(
    'velxio-ground-symbol',
    class extends HTMLElement {
      readonly pinInfo = groundSymbolPins;
      private _fault: string | null = null;
      constructor() {
        super();
        this.attachShadow({ mode: 'open' }).innerHTML = groundSymbolSvg(null);
      }
      /** Why this symbol cannot be ground where it is, or null when it can. */
      get fault(): string | null {
        return this._fault;
      }
      set fault(why: string | null) {
        const next = why || null;
        if (next === this._fault) return;
        this._fault = next;
        if (next) this.dataset.fault = '';
        else delete this.dataset.fault;
        if (this.shadowRoot) this.shadowRoot.innerHTML = groundSymbolSvg(next);
      }
    },
  );
}

/*
 * <velxio-vcc-symbol>: the schematic supply symbol, one pin named VCC at the
 * bottom. The twin of the ground symbol, and Wokwi's `wokwi-vcc`.
 *
 * The netlist puts the net of a pin called VCC on the logic rail where no
 * other supply holds that net (NetlistBuilder, VCC_PIN_RE), so the symbol
 * needs no model of its own: with a board it is the board's logic supply
 * (5 V on an Uno, 3.3 V on an ESP32), and a supply the user wired to the same
 * net (a battery, a bench supply, a regulator) wins over it.
 *
 * `fault` is set by the part (simulation/parts/SymbolParts.ts) when the symbol sits on a ground,
 * which a bench would not forgive: the arrow turns red and the hover title
 * says why.
 */

export const VCC_PIN = 'VCC';

export const vccSymbolPins = [
  { name: VCC_PIN, x: W / 2, y: H, number: 1, signals: [{ type: 'power', signal: 'VCC' }] },
];

const VCC_OK_TITLE = "Supply: the net on VCC is the logic rail (the board's supply voltage)";

export function vccSymbolSvg(fault: string | null): string {
  const ink = fault ? '#c0392b' : '#b03a2e';
  const c = W / 2;
  return `
      <style>
        :host { display: inline-block; line-height: 0; }
        svg   { display: block; overflow: visible; }
        .silk { font: 700 5.5px sans-serif; text-anchor: middle; pointer-events: none; }
      </style>
      <svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="Supply symbol">
        <title>${escapeText(fault ?? VCC_OK_TITLE)}</title>
        <line x1="${c}" y1="${H}" x2="${c}" y2="${H - 10}" stroke="#555555" stroke-width="2" />
        <rect x="2" y="1" width="24" height="23" rx="3" fill="#f3ecea" stroke="${fault ? '#c0392b' : '#2a2a2a'}" stroke-width="1.2" />
        <text class="silk" x="${c}" y="8.4" fill="${ink}">VCC</text>
        <line x1="${c - 8}" y1="12.5" x2="${c + 8}" y2="12.5" stroke="${ink}" stroke-width="1.8" />
        <line x1="${c}" y1="12.5" x2="${c}" y2="24" stroke="${ink}" stroke-width="1.8" />
      </svg>`;
}

if (typeof customElements !== 'undefined' && !customElements.get('velxio-vcc-symbol')) {
  customElements.define(
    'velxio-vcc-symbol',
    class extends HTMLElement {
      readonly pinInfo = vccSymbolPins;
      private _fault: string | null = null;
      constructor() {
        super();
        this.attachShadow({ mode: 'open' }).innerHTML = vccSymbolSvg(null);
      }
      /** Why this symbol cannot be a supply where it is, or null when it can. */
      get fault(): string | null {
        return this._fault;
      }
      set fault(why: string | null) {
        const next = why || null;
        if (next === this._fault) return;
        this._fault = next;
        if (next) this.dataset.fault = '';
        else delete this.dataset.fault;
        if (this.shadowRoot) this.shadowRoot.innerHTML = vccSymbolSvg(next);
      }
    },
  );
}

/*
 * <velxio-text-label>: a line or a block of text on the canvas. Wokwi's
 * `wokwi-text`.
 *
 * It has no pins and is no part of the circuit: it says what a board, a wire
 * or a corner of the canvas is. `text` is the only thing it has, as in Wokwi;
 * a line break in it starts a new line.
 *
 * The colour is the canvas's own foreground, so the text reads in the dark
 * and in the light theme alike.
 */

export const TEXT_LABEL_TAG = 'velxio-text-label';
/** What an empty label shows, so that it can still be found and clicked. */
export const TEXT_LABEL_PLACEHOLDER = 'Text';

export function textLabelHtml(text: string): string {
  const empty = text === '';
  return `
      <style>
        :host { display: inline-block; }
        .text {
          font: 14px/1.25 system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
          color: var(--wb-12, #d6d9de);
          white-space: pre;
          padding: 2px 3px;
          min-width: 8px;
          min-height: 17px;
          user-select: none;
        }
        .text.empty { opacity: 0.45; font-style: italic; }
      </style>
      <div class="text${empty ? ' empty' : ''}">${escapeText(empty ? TEXT_LABEL_PLACEHOLDER : text)}</div>`;
}

if (typeof customElements !== 'undefined' && !customElements.get(TEXT_LABEL_TAG)) {
  customElements.define(
    TEXT_LABEL_TAG,
    class extends HTMLElement {
      /** No pins: nothing to wire. */
      readonly pinInfo: never[] = [];
      private _text = '';
      constructor() {
        super();
        this.attachShadow({ mode: 'open' }).innerHTML = textLabelHtml('');
      }
      get text(): string {
        return this._text;
      }
      set text(value: string) {
        const next = value === undefined || value === null ? '' : String(value);
        if (next === this._text) return;
        this._text = next;
        if (this.shadowRoot) this.shadowRoot.innerHTML = textLabelHtml(next);
      }
    },
  );
}
