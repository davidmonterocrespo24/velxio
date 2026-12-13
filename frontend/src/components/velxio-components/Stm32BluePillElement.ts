/**
 * STM32 board Web Components.
 *
 * Per CLAUDE.md rule 6a, boards that take wire connections MUST be real Web
 * Components exposing a `pinInfo` getter. Two render modes:
 *
 *  - 'svg':    renders the official wokwi-boards SVG with hand-placed pin
 *              coordinates (Blue Pill / Black Pill, and the pin-compatible
 *              F103CB / F401 variants reuse those exact SVGs).
 *  - 'inline': draws the board in-component (no SVG file): a PCB with an MCU
 *              square and the board's real headers, pad for pad. Used by the
 *              Discovery / Olimex / Netduino boards, for which wokwi-boards
 *              ships no SVG. Not to scale: two pads of a double-row header
 *              share a line.
 *
 * Pin `name`s are the real port labels ('PA9', 'PC13', ...) so examples wire to
 * them; Stm32Bridge.stm32PinNameToLinear() maps them to the backend's linear
 * pin index (port*16 + pin). Saved projects are wired to these names: a name
 * may be added, never renamed or dropped.
 *
 * The on-board LEDs are lit through `onboardLeds` (which pin and which level
 * is BOARD_ONBOARD_LEDS in types/board.ts; here is only where each is drawn).
 * The on-board buttons announce themselves with 'button-press' and
 * 'button-release' ({ gpio }) and 'board-reset', as the overlay's boards do,
 * and whoever runs the board listens.
 *
 * Registers one custom element per board (one tag, one subclass), all driven by
 * the shared Stm32BoardElement class and the CONFIGS table.
 */
import type { BoardLedVisuals } from '../../types/board';
import { ledVisualColor, ledVisualOpacity } from './ledVisual';

interface PinDef {
  name: string;
  x: number;
  y: number;
  description?: string;
}

/** Where an on-board LED is drawn, and in which colour. Keyed by its id in BOARD_ONBOARD_LEDS. */
interface LedDef {
  x: number;
  y: number;
  color: string;
  /** Its name on the board, where the picture does not print it already. */
  label?: string;
}

/** A button of the board: a GPIO's (linear pin number) or the reset. */
interface ButtonDef {
  x: number;
  y: number;
  label: string;
  title: string;
  gpio?: number;
  /** The picture shows the button already: only its plunger is ours. */
  drawn?: boolean;
  color?: string;
}

interface BoardConfig {
  render: 'svg' | 'inline';
  w: number;
  h: number;
  pins: PinDef[];
  leds: Record<string, LedDef>;
  buttons: ButtonDef[];
  // 'svg' mode only:
  svgUrl?: string;
  // 'inline' mode only:
  label?: string;
  pads?: PadDef[];
}

/** A drawn pad of an inline board, and the text beside it. */
interface PadDef {
  x: number;
  y: number;
  text: string;
  side: 'left' | 'right';
}

// ── STM32 Blue Pill (F103C8) — 22.855 x 54.193 mm -> 114 x 271 px ───────────
const BLUEPILL_PINS: PinDef[] = [
  { name: 'PB12', x: 18, y: 14 },
  { name: 'PB13', x: 18, y: 27 },
  { name: 'PB14', x: 18, y: 40 },
  { name: 'PB15', x: 18, y: 53 },
  { name: 'PA8', x: 18, y: 65 },
  { name: 'PA9', x: 18, y: 78 },
  { name: 'PA10', x: 18, y: 91 },
  { name: 'PA11', x: 18, y: 103 },
  { name: 'PA12', x: 18, y: 116 },
  { name: 'PA15', x: 18, y: 129 },
  { name: 'PB3', x: 18, y: 142 },
  { name: 'PB4', x: 18, y: 154 },
  { name: 'PB5', x: 18, y: 167 },
  { name: 'PB6', x: 18, y: 180 },
  { name: 'PB7', x: 18, y: 192 },
  { name: 'PB8', x: 18, y: 205 },
  { name: 'PB9', x: 18, y: 218 },
  { name: '5V', x: 18, y: 230 },
  { name: 'GND', x: 18, y: 243 },
  { name: '3V3', x: 18, y: 256 },
  { name: 'GND', x: 96, y: 14 },
  { name: 'GND', x: 96, y: 27 },
  { name: '3V3', x: 96, y: 40 },
  { name: 'NRST', x: 96, y: 53 },
  { name: 'PB11', x: 96, y: 65 },
  { name: 'PB10', x: 96, y: 78 },
  { name: 'PB1', x: 96, y: 91 },
  { name: 'PB0', x: 96, y: 103 },
  { name: 'PA7', x: 96, y: 116 },
  { name: 'PA6', x: 96, y: 129 },
  { name: 'PA5', x: 96, y: 142 },
  { name: 'PA4', x: 96, y: 154 },
  { name: 'PA3', x: 96, y: 167 },
  { name: 'PA2', x: 96, y: 180 },
  { name: 'PA1', x: 96, y: 192 },
  { name: 'PA0', x: 96, y: 205 },
  { name: 'PC15', x: 96, y: 218 },
  { name: 'PC14', x: 96, y: 230 },
  { name: 'PC13', x: 96, y: 243 },
  { name: 'VBAT', x: 96, y: 256 },
];

// ── STM32 Black Pill (F411CE) — 20.695 x 53.125 mm -> 103 x 266 px ──────────
const BLACKPILL_PINS: PinDef[] = [
  { name: 'VBAT', x: 13, y: 16 },
  { name: 'PC13', x: 13, y: 28 },
  { name: 'PC14', x: 13, y: 41 },
  { name: 'PC15', x: 13, y: 54 },
  { name: 'NRST', x: 13, y: 67 },
  { name: 'PA0', x: 13, y: 79 },
  { name: 'PA1', x: 13, y: 92 },
  { name: 'PA2', x: 13, y: 105 },
  { name: 'PA3', x: 13, y: 117 },
  { name: 'PA4', x: 13, y: 130 },
  { name: 'PA5', x: 13, y: 143 },
  { name: 'PA6', x: 13, y: 155 },
  { name: 'PA7', x: 13, y: 168 },
  { name: 'PB0', x: 13, y: 181 },
  { name: 'PB1', x: 13, y: 194 },
  { name: 'PB2', x: 13, y: 206 },
  { name: 'PB10', x: 13, y: 219 },
  { name: '3V3', x: 13, y: 232 },
  { name: 'GND', x: 13, y: 244 },
  { name: '5V', x: 13, y: 257 },
  { name: '3V3', x: 89, y: 14 },
  { name: 'GND', x: 89, y: 27 },
  { name: '5V', x: 89, y: 40 },
  { name: 'PB9', x: 89, y: 53 },
  { name: 'PB8', x: 89, y: 65 },
  { name: 'PB7', x: 89, y: 78 },
  { name: 'PB6', x: 89, y: 91 },
  { name: 'PB5', x: 89, y: 103 },
  { name: 'PB4', x: 89, y: 116 },
  { name: 'PB3', x: 89, y: 129 },
  { name: 'PA15', x: 89, y: 142 },
  { name: 'PA12', x: 89, y: 154 },
  { name: 'PA11', x: 89, y: 167 },
  { name: 'PA10', x: 89, y: 180 },
  { name: 'PA9', x: 89, y: 192 },
  { name: 'PA8', x: 89, y: 205 },
  { name: 'PB15', x: 89, y: 218 },
  { name: 'PB14', x: 89, y: 230 },
  { name: 'PB13', x: 89, y: 243 },
  { name: 'PB12', x: 89, y: 256 },
];

// ── Inline-rendered boards (no SVG): a PCB drawn from its header layout ──────
// Geometry constants shared by every inline board.
const PAD_PITCH = 13;
const MARGIN_TOP = 24;
const MARGIN_BOTTOM = 16;
const INLINE_W = 158;
const TIP_L = 9; // left header, outer column: pin tip x (wire connection point)
const TIP_R = INLINE_W - 9; // right header, outer column

const LED_GREEN = '#00e676';
const LED_ORANGE = '#ff9100';
const LED_RED = '#ff3b30';
const LED_BLUE = '#2f9bff';

/**
 * One pad of a header as it is written below: 'PA0' (the wire name, printed
 * as it is), 'name|text' where the board prints another text ('3V3|VDD', '_'
 * for a blank), or 'NC' for a pad with nothing on it.
 */
type Pad = string;

/**
 * A BoardConfig for an inline board from its headers. Each line of a header
 * is one pad, or two separated by a blank: the order on the board, left to
 * right. Pads that repeat a name (GND, 3V3) get '.1', '.2'... after the first,
 * so a wire stays on the pad it was drawn to.
 */
function inlineConfig(opts: {
  label: string;
  left: readonly string[];
  right: readonly string[];
  leds: Record<string, LedDef>;
  buttons: ButtonDef[];
}): BoardConfig {
  const rows = Math.max(opts.left.length, opts.right.length);
  const h = MARGIN_TOP + rows * PAD_PITCH + MARGIN_BOTTOM;
  const pins: PinDef[] = [];
  const pads: PadDef[] = [];
  const seen = new Map<string, number>();
  const add = (pad: Pad, x: number, y: number, side: 'left' | 'right') => {
    const [name, silk = name] = pad.split('|');
    const text = silk.replace('_', ' ');
    pads.push({ x, y, text, side });
    if (!name || name === 'NC') return;
    const n = seen.get(name) ?? 0;
    seen.set(name, n + 1);
    pins.push({
      name: n === 0 ? name : `${name}.${n}`,
      x,
      y,
      ...(text !== name ? { description: text } : {}),
    });
  };
  const header = (lines: readonly string[], side: 'left' | 'right') =>
    lines.forEach((line, i) => {
      const y = MARGIN_TOP + i * PAD_PITCH + PAD_PITCH / 2;
      const two = line.split(' ');
      if (side === 'left') two.forEach((pad, c) => add(pad, TIP_L + c * PAD_PITCH, y, side));
      else two.forEach((pad, c) => add(pad, TIP_R - (two.length - 1 - c) * PAD_PITCH, y, side));
    });
  header(opts.left, 'left');
  header(opts.right, 'right');
  return {
    render: 'inline',
    label: opts.label,
    w: INLINE_W,
    h,
    pins,
    pads,
    leds: opts.leds,
    buttons: opts.buttons,
  };
}

const CX = INLINE_W / 2;

// The Netduino 2 and the Netduino Plus 2 share the Arduino headers and which
// pin each carries (MicroPython boards/NETDUINO_PLUS_2/pins.csv). The second
// text is the board's silk. The last seven on the left are on no header: five
// pads velxio drew on one before the real headers were here, and the LED and
// the button; saved projects are wired to them.
const NETDUINO_LEFT = [
  'NRST|RST',
  '3V3',
  '5V',
  'GND',
  'GND',
  'VIN',
  'PC0|PC0_A0',
  'PC1|PC1_A1',
  'PC2|PC2_A2',
  'PC3|PC3_A3',
  'PC4|PC4_A4',
  'PC5|PC5_A5',
  'PA4|(PA4)',
  'PA5|(PA5)',
  'PA7|(PA7)',
  'PB0|(PB0)',
  'PB1|(PB1)',
  'PA10|(PA10)',
  'PB11|(PB11)',
];
const NETDUINO_RIGHT = [
  'PB6|SCL_PB6',
  'PB7|SDA_PB7',
  'GND',
  'PB13|D13_PB13',
  'PB14|D12_PB14',
  'PB15|D11_PB15',
  'PB10|D10_PB10',
  'PA6|D9_PA6',
  'PA0|D8_PA0',
  'PA1|D7_PA1',
  'PB9|D6_PB9',
  'PB8|D5_PB8',
  'PB12|D4_PB12',
  'PA2|D3_PA2',
  'PA3|D2_PA3',
  'PC6|D1_PC6',
  'PC7|D0_PC7',
];
const netduino = (label: string): BoardConfig =>
  inlineConfig({
    label,
    left: NETDUINO_LEFT,
    right: NETDUINO_RIGHT,
    leds: { led: { x: CX, y: 46, color: LED_BLUE, label: 'LED' } },
    buttons: [{ x: CX, y: 226, label: 'SW1', title: 'SW1 (PB11)', gpio: 27 }],
  });

// What the pin-compatible boards share.
const BLUEPILL: BoardConfig = {
  render: 'svg',
  svgUrl: '/boards/stm32-bluepill.svg',
  w: 114,
  h: 271,
  pins: BLUEPILL_PINS,
  leds: { led: { x: 37, y: 228, color: LED_RED }, power: { x: 74.5, y: 227.5, color: LED_RED } },
  buttons: [{ x: 57, y: 44, label: '', title: 'RESET' }],
};
const BLACKPILL: BoardConfig = {
  render: 'svg',
  svgUrl: '/boards/stm32-blackpill.svg',
  w: 103,
  h: 266,
  pins: BLACKPILL_PINS,
  leds: { led: { x: 26.5, y: 55, color: LED_BLUE }, power: { x: 76, y: 55, color: LED_RED } },
  buttons: [
    { x: 61, y: 59, label: '', title: 'KEY (PA0)', gpio: 0, drawn: true },
    { x: 39.5, y: 188.5, label: '', title: 'NRST', drawn: true },
  ],
};

const CONFIGS: Record<string, BoardConfig> = {
  'stm32-bluepill': BLUEPILL,
  'stm32-bluepill-f103cb': BLUEPILL,
  'stm32-blackpill': BLACKPILL,
  'stm32-blackpill-f401': BLACKPILL,
  // P1 and P2, pin 1 at the top left of each: UM1472 table 5. The LEDs are the
  // cross around the accelerometer.
  'stm32-f4-discovery': inlineConfig({
    label: 'STM32F4 Discovery',
    left: [
      'GND GND',
      '3V3|VDD 3V3|VDD',
      'GND NRST',
      'PC1 PC0',
      'PC3 PC2',
      'PA1 PA0',
      'PA3 PA2',
      'PA5 PA4',
      'PA7 PA6',
      'PC5 PC4',
      'PB1 PB0',
      'GND PB2',
      'PE7 PE8',
      'PE9 PE10',
      'PE11 PE12',
      'PE13 PE14',
      'PE15 PB10',
      'PB11 PB12',
      'PB13 PB14',
      'PB15 PD8',
      'PD9 PD10',
      'PD11 PD12',
      'PD13 PD14',
      'PD15 NC',
      'GND GND',
    ],
    right: [
      'GND GND',
      '5V 5V',
      '3V3|3V 3V3|3V',
      'PH0 PH1',
      'PC14 PC15',
      'PE6 PC13',
      'PE4 PE5',
      'PE2 PE3',
      'PE0 PE1',
      'PB8 PB9',
      'BOOT0|BT0 3V3|VDD',
      'PB6 PB7',
      'PB4 PB5',
      'PD7 PB3',
      'PD5 PD6',
      'PD3 PD4',
      'PD1 PD2',
      'PC12 PD0',
      'PC10 PC11',
      'PA14 PA15',
      'PA10 PA13',
      'PA8 PA9',
      'PC8 PC9',
      'PC6 PC7',
      'GND GND',
    ],
    leds: {
      ld3: { x: CX, y: 218, color: LED_ORANGE },
      ld4: { x: CX - 11, y: 229, color: LED_GREEN },
      ld5: { x: CX + 11, y: 229, color: LED_RED },
      ld6: { x: CX, y: 240, color: LED_BLUE },
      power: { x: CX, y: 24, color: LED_RED },
      ld7: { x: CX - 13, y: 326, color: LED_GREEN, label: 'LD7' },
      ld8: { x: CX + 13, y: 326, color: LED_RED, label: 'LD8' },
    },
    buttons: [
      { x: CX - 9, y: 276, label: 'B1', title: 'B1 USER (PA0)', gpio: 0, color: '#1f6feb' },
      { x: CX + 9, y: 276, label: 'RST', title: 'B2 RESET' },
    ],
  }),
  // EXT1 and EXT2: STM32-H405 user's manual 6.3.1 and 6.3.2.
  'stm32-olimex-h405': inlineConfig({
    label: 'Olimex STM32-H405',
    left: [
      'PA11 PA8',
      'PA12 PA9',
      '3V3 GND',
      'PA10 PC10',
      'PC11 PC12',
      'PD2 PB5',
      'PB6 PA6',
      'PB7 PB8',
      'PB9 PA5',
      'PC0 PC1',
      'PB0 PA7',
      'VBAT|VBT PC13',
      'NRST|RST PB1',
    ],
    right: [
      'VDDA PC2',
      'AGND PA0',
      '3V3 GND',
      'PA2 PA1',
      'PC3 PA3',
      'PA4 PC4',
      'PC5 PB10',
      'PB11 PB13',
      'PB12 PB14',
      'PB15 PC6',
      'PC7 PC8',
      '5V PC9',
      'GND VIN',
    ],
    leds: {
      led: { x: CX - 8, y: 34, color: LED_GREEN, label: 'STAT' },
      power: { x: CX + 8, y: 34, color: LED_RED, label: 'PWR' },
    },
    buttons: [
      { x: CX - 9, y: 156, label: 'BUT', title: 'BUT (PA0)', gpio: 0 },
      { x: CX + 9, y: 156, label: 'RST', title: 'RESET' },
    ],
  }),
  'stm32-netduino-plus2': netduino('Netduino Plus 2'),
  'stm32-netduino2': netduino('Netduino 2'),
};

/** Tag name -> CONFIGS key. One custom element per board kind. */
const TAG_TO_KIND: Record<string, string> = {
  'velxio-stm32-bluepill': 'stm32-bluepill',
  'velxio-stm32-blackpill': 'stm32-blackpill',
  'velxio-stm32-bluepill-f103cb': 'stm32-bluepill-f103cb',
  'velxio-stm32-blackpill-f401': 'stm32-blackpill-f401',
  'velxio-stm32-f4-discovery': 'stm32-f4-discovery',
  'velxio-stm32-olimex-h405': 'stm32-olimex-h405',
  'velxio-stm32-netduino-plus2': 'stm32-netduino-plus2',
  'velxio-stm32-netduino2': 'stm32-netduino2',
};

// Import-safe base. vitest runs in the 'node' environment where HTMLElement is
// undefined, and tests there import this module for its tables. Fall back to a
// dummy base so it loads in node; in the browser this is the real HTMLElement.
const HTMLElementCtor: typeof HTMLElement =
  typeof HTMLElement !== 'undefined' ? HTMLElement : (class {} as unknown as typeof HTMLElement);

class Stm32BoardElement extends HTMLElementCtor {
  static get observedAttributes() {
    return ['board-kind'];
  }
  private _leds: BoardLedVisuals = {};
  private _powered = false;

  constructor() {
    super();
    this.attachShadow({ mode: 'open' });
  }

  connectedCallback() {
    this.render();
  }
  attributeChangedCallback() {
    this.render();
  }

  private get config(): BoardConfig {
    const kind = this.getAttribute('board-kind') ?? this._defaultKind();
    return CONFIGS[kind] ?? CONFIGS['stm32-bluepill'];
  }

  private _defaultKind(): string {
    return TAG_TO_KIND[this.tagName.toLowerCase()] ?? 'stm32-bluepill';
  }

  /** Pin tip coordinates in CSS px relative to element top-left (rule 6a). */
  get pinInfo(): PinDef[] {
    return this.config.pins;
  }

  /** What each on-board LED shows, keyed by its id in BOARD_ONBOARD_LEDS. */
  set onboardLeds(v: BoardLedVisuals | undefined) {
    this._leds = v ?? {};
    this.paintLeds();
  }
  get onboardLeds(): BoardLedVisuals {
    return this._leds;
  }

  /** Whether the board has power, which is while it runs: its power LED. */
  set powered(on: boolean) {
    if (this._powered === on) return;
    this._powered = on;
    this.paintLeds();
  }
  get powered(): boolean {
    return this._powered;
  }

  private paintLeds() {
    for (const [id, led] of Object.entries(this.config.leds)) {
      const el = this.shadowRoot?.getElementById(`led-${id}`);
      if (!el) continue;
      const visual = id === 'power' ? this._powered : this._leds[id];
      const color = ledVisualColor(visual, led.color);
      el.style.opacity = color ? String(ledVisualOpacity(visual)) : '0';
    }
  }

  private render() {
    const root = this.shadowRoot;
    if (!root) return;
    const cfg = this.config;
    root.innerHTML = `
      <style>
        :host { display: inline-block; line-height: 0; position: relative; }
        img { display: block; }
        .led {
          position: absolute; width: 8px; height: 8px; border-radius: 50%;
          opacity: 0; transition: opacity 40ms linear; pointer-events: none;
        }
        .off {
          position: absolute; width: 6px; height: 4px; background: #cfd4cf; opacity: 0.55;
          pointer-events: none;
        }
        .btn { position: absolute; cursor: pointer; border-radius: 3px; touch-action: none; }
        .btn.ours { background: #b9bcc0; box-shadow: 0 1px 1px rgba(0,0,0,0.5); }
        .btn .cap { position: absolute; border-radius: 50%; }
        .btn:hover .cap { filter: brightness(1.5); }
        .btn.down .cap { transform: scale(0.82); filter: brightness(1.8); }
        .tiny {
          position: absolute; font: 5px ui-sans-serif, system-ui, sans-serif; color: #d6efe0;
          line-height: 1; white-space: nowrap; transform: translateX(-50%); pointer-events: none;
        }
      </style>
      ${cfg.render === 'inline' ? this.inlineBody(cfg) : `<img src="${cfg.svgUrl}" width="${cfg.w}" height="${cfg.h}" draggable="false" alt="STM32 board" />`}
      ${Object.entries(cfg.leds)
        .map(([id, l]) => {
          const body =
            cfg.render === 'inline'
              ? `<div class="off" style="left:${l.x - 3}px; top:${l.y - 2}px;"></div>`
              : '';
          const label = l.label
            ? `<div class="tiny" style="left:${l.x}px; top:${l.y + 6}px;">${l.label}</div>`
            : '';
          return `${body}<div class="led" id="led-${id}" data-onboard-led="${id}" style="left:${l.x - 4}px; top:${l.y - 4}px; background:${l.color}; box-shadow:0 0 6px 2px ${l.color};"></div>${label}`;
        })
        .join('')}
      ${cfg.buttons
        .map((b, i) => {
          const s = b.drawn ? { w: 17, h: 21, cw: 12, ch: 16 } : { w: 13, h: 13, cw: 8, ch: 8 };
          const label = b.label
            ? `<div class="tiny" style="left:${b.x}px; top:${b.y + s.h / 2 + 2}px;">${b.label}</div>`
            : '';
          return `<div class="btn${b.drawn ? '' : ' ours'}" data-button="${i}" title="${b.title}" style="left:${b.x - s.w / 2}px; top:${b.y - s.h / 2}px; width:${s.w}px; height:${s.h}px;"><div class="cap" style="left:${(s.w - s.cw) / 2}px; top:${(s.h - s.ch) / 2}px; width:${s.cw}px; height:${s.ch}px; background:${b.color ?? '#26181f'};"></div></div>${label}`;
        })
        .join('')}
    `;
    root.querySelectorAll<HTMLElement>('.btn').forEach((el) => {
      const def = cfg.buttons[Number(el.dataset.button)];
      if (def) this.wireButton(el, def);
    });
    this.paintLeds();
  }

  /** Pointer events, not mouse events: the canvas takes the mousedown of a board for its drag. */
  private wireButton(el: HTMLElement, def: ButtonDef) {
    let held = false;
    const tell = (type: string) =>
      this.dispatchEvent(
        new CustomEvent(type, {
          detail: def.gpio === undefined ? undefined : { gpio: def.gpio },
          bubbles: true,
          composed: true,
        }),
      );
    const press = (e: PointerEvent) => {
      if (e.button !== 0) return;
      e.stopPropagation();
      held = true;
      el.classList.add('down');
      try {
        el.setPointerCapture(e.pointerId);
      } catch {
        // capture is best effort
      }
      if (def.gpio !== undefined) tell('button-press');
    };
    const release = (e: PointerEvent) => {
      if (!held) return;
      e.stopPropagation();
      held = false;
      el.classList.remove('down');
      tell(def.gpio === undefined ? 'board-reset' : 'button-release');
    };
    el.addEventListener('mousedown', (e) => e.stopPropagation());
    el.addEventListener('pointerdown', press);
    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);
  }

  private inlineBody(cfg: BoardConfig): string {
    const { w, h, pads = [], label } = cfg;
    const rows = new Map<string, PadDef[]>();
    for (const p of pads) {
      const key = `${p.side}/${p.y}`;
      const row = rows.get(key);
      if (row) row.push(p);
      else rows.set(key, [p]);
    }
    const padHtml = pads
      .map((p) => {
        const none = p.text === 'NC' ? ' nc' : '';
        return `<div class="pad${none}" style="left:${p.x - 4.5}px; top:${p.y - 4}px;"></div>`;
      })
      .join('');
    const labelHtml = [...rows.values()]
      .map((row) => {
        const text = row.map((p) => p.text).join(' ');
        const at =
          row[0].side === 'left'
            ? `left:${Math.max(...row.map((p) => p.x)) + 6.5}px;`
            : `right:${w - Math.min(...row.map((p) => p.x)) + 6.5}px;`;
        return `<div class="plabel" style="top:${row[0].y - 3}px; ${at}">${text}</div>`;
      })
      .join('');
    const mcu = 32;
    return `
      <style>
        .pcb {
          position: relative; box-sizing: border-box;
          background: #0b6b3a; border-radius: 8px;
          box-shadow: inset 0 0 0 1px rgba(255,255,255,0.10);
          font-family: ui-sans-serif, system-ui, sans-serif;
        }
        .title {
          position: absolute; top: 6px; left: 0; right: 0; text-align: center;
          font-size: 8px; color: #d6efe0; letter-spacing: 0.3px; line-height: 1;
        }
        .mcu {
          position: absolute; background: #161616; border-radius: 3px;
          box-shadow: inset 0 0 0 1px #333, 0 1px 2px rgba(0,0,0,0.4);
        }
        .pad {
          position: absolute; width: 9px; height: 8px;
          background: #d4af37; border-radius: 2px;
        }
        .pad.nc { opacity: 0.4; }
        .plabel {
          position: absolute; font-size: 6px; color: #eaf5ee;
          line-height: 1; white-space: nowrap;
        }
      </style>
      <div class="pcb" style="width:${w}px; height:${h}px;">
        <div class="title">${label ?? 'STM32'}</div>
        <div class="mcu" style="left:${w / 2 - mcu / 2}px; top:${h * 0.4}px; width:${mcu}px; height:${mcu}px;"></div>
        ${padHtml}
        ${labelHtml}
      </div>`;
  }
}

export { Stm32BoardElement as Stm32BluePillElement };

// One unique constructor per tag — customElements.define() requires it.
// Guarded for non-DOM environments (vitest 'node') where customElements
// is undefined; registration only matters in the browser.
if (typeof customElements !== 'undefined') {
  for (const tag of Object.keys(TAG_TO_KIND)) {
    if (!customElements.get(tag)) {
      const cls = class extends Stm32BoardElement {};
      customElements.define(tag, cls);
    }
  }
}
