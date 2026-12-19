/**
 * STM32 board Web Components.
 *
 * Per CLAUDE.md rule 6a, boards that take wire connections MUST be real Web
 * Components exposing a `pinInfo` getter. Every board is a picture of the real
 * one, public/boards/<file>.svg, with its pins, LEDs and buttons placed on it:
 *
 *  - the Blue Pill and the Black Pill are the official wokwi-boards SVGs with
 *    hand-placed pin coordinates (the pin-compatible F103CB / F401 variants
 *    reuse those exact SVGs);
 *  - the Discovery, the Olimex and the two Netduinos were drawn for Velxio
 *    from their makers' layouts, in mm, and their pins are the pads of their
 *    real headers, placed in the same mm (see px() below).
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
 * the shared Stm32BoardElement class and the CONFIGS table. A private overlay
 * adds a board of its own to them with registerStm32BoardConfig().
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
  /** Its light; an RGB LED (a WS2812) shows the colour it is driven with instead. */
  color: string;
  /** No pin drives it: it is lit while the board has power, as 'power' is. */
  powered?: boolean;
}

/** A button of the board: a GPIO's (linear pin number) or the reset. */
interface ButtonDef {
  x: number;
  y: number;
  title: string;
  gpio?: number;
  /** The picture shows the button already: only its plunger is ours. */
  drawn?: boolean;
  /**
   * The picture draws the plunger as well, this wide and this high (px): ours
   * is then clear, a lid that lights the drawn one while it is pressed.
   */
  plunger?: readonly [number, number];
}

interface BoardConfig {
  svgUrl: string;
  w: number;
  h: number;
  pins: PinDef[];
  leds: Record<string, LedDef>;
  buttons: ButtonDef[];
}

export type {
  BoardConfig as Stm32BoardConfig,
  PinDef as Stm32PinDef,
  LedDef as Stm32LedDef,
  ButtonDef as Stm32ButtonDef,
};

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

const LED_GREEN = '#00e676';
const LED_ORANGE = '#ff9100';
const LED_RED = '#ff3b30';
const LED_BLUE = '#2f9bff';
const LED_WHITE = '#fff6d8';

// ── Boards drawn for Velxio, in mm ──────────────────────────────────────────
// Their pictures are drawn in mm (1 SVG unit = 1 mm from the top left of the
// picture, a connector that sticks out past the board included) and the canvas
// shows them at 5 px per mm, as it does the Pills: their pads are written in mm
// below, and px() turns a length into the canvas's.
const PX_PER_MM = 5;
const px = (mm: number) => Math.round(mm * PX_PER_MM * 100) / 100;

/** A pad where the picture draws it: its wire name, x and y in mm, and what the board calls it. */
type PadAt = readonly [name: string, x: number, y: number, description?: string];

/**
 * The pads of a header, one line per row as its maker lists them: one pad, or
 * two separated by a blank (the odd pin, then the even one). A pad is its wire
 * name ('PA0'), 'name|text' where the board or its manual says another text
 * ('3V3|VDD'), or 'NC' for a pad with nothing on it. Pin n of the header (1 is
 * the first pad of the first line) is at `at(n)`, in mm.
 */
function header(
  label: string,
  lines: readonly string[],
  at: (n: number) => readonly [number, number],
): PadAt[] {
  const pads: PadAt[] = [];
  let n = 0;
  for (const line of lines) {
    for (const pad of line.split(' ')) {
      n += 1;
      const [name, text] = pad.split('|');
      const [x, y] = at(n);
      pads.push([name, x, y, text ? `${label} pin ${n}, ${text}` : `${label} pin ${n}`]);
    }
  }
  return pads;
}

/** Pin n of a double-row header: its row (0 is the first), and whether it is odd. */
const row = (n: number) => Math.floor((n - 1) / 2);
const odd = (n: number) => n % 2 === 1;

/**
 * A board's pins from its pads, in order. Pads that repeat a name (GND, 3V3)
 * get '.1', '.2'... after the first, so a wire stays on the pad it was drawn
 * to; an 'NC' pad has no pin.
 */
function pinsOf(pads: readonly PadAt[]): PinDef[] {
  const seen = new Map<string, number>();
  const pins: PinDef[] = [];
  for (const [name, x, y, description] of pads) {
    if (name === 'NC') continue;
    const n = seen.get(name) ?? 0;
    seen.set(name, n + 1);
    pins.push({
      name: n === 0 ? name : `${name}.${n}`,
      x: px(x),
      y: px(y),
      ...(description ? { description } : {}),
    });
  }
  return pins;
}

// ── STM32F4 Discovery (MB997) — 66 x 101.4 mm -> 330 x 507 px ──────────────
// The board is 66 x 97 mm (UM1472 figure 5); CN1 sticks out 1.65 mm past its
// top edge and the audio jack 2.75 mm past its bottom one. P1 and P2, pin 1 at
// the top left of each (UM1472 table 7): the odd pins in the left column, the
// first row 33.82 mm below the board's top edge.
const DISCOVERY: BoardConfig = {
  svgUrl: '/boards/stm32-f4-discovery.svg',
  w: 330,
  h: 507,
  pins: pinsOf([
    ...header(
      'P1',
      [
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
      (n) => [odd(n) ? 6.33 : 8.87, 35.47 + 2.54 * row(n)],
    ),
    ...header(
      'P2',
      [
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
        'BOOT0 3V3|VDD',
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
      (n) => [odd(n) ? 57.13 : 59.67, 35.47 + 2.54 * row(n)],
    ),
  ]),
  // The four user LEDs are the cross around the accelerometer.
  leds: {
    ld3: { x: px(33.51), y: px(63.37), color: LED_ORANGE },
    ld4: { x: px(29.34), y: px(67.57), color: LED_GREEN },
    ld5: { x: px(37.65), y: px(67.57), color: LED_RED },
    ld6: { x: px(33.53), y: px(71.76), color: LED_BLUE },
    power: { x: px(41.54), y: px(14.01), color: LED_RED },
    // LD1 COM, the ST-LINK's: red while the board is on the PC's USB, green
    // only while the PC talks to the ST-LINK (UM1472 7.5).
    com: { x: px(16.35), y: px(9.08), color: LED_RED, powered: true },
    ld7: { x: px(29.2), y: px(96.33), color: LED_GREEN },
    ld8: { x: px(44.39), y: px(96.33), color: LED_RED },
  },
  buttons: [
    { x: px(21.01), y: px(66.87), title: 'B1 USER (PA0)', gpio: 0, drawn: true, plunger: [18, 18] },
    { x: px(44.95), y: px(66.87), title: 'B2 RESET', drawn: true, plunger: [18, 18] },
  ],
};

// ── Olimex STM32-H405 (rev. C) — 67.818 x 34.29 mm -> 339 x 171 px ─────────
// The board is 60.96 x 34.29 mm; the USB-B shell sticks out 6.858 mm past its
// left edge. EXT1 runs along the bottom edge and EXT2 along the top, turned
// 180 degrees from each other (user's manual 2.3 and 6.3, Olimex's dimension
// drawing): pin 1 of each is the square pad, the odd pins are on the inner
// row. The 2x10 JTAG box at the right edge carries PA13 to PA15, PB3, PB4 and
// the reset too (schematic); its pins 11, 17 and 19 reach resistors only.
const OLIMEX_H405: BoardConfig = {
  svgUrl: '/boards/stm32-olimex-h405.svg',
  w: 339,
  h: 171,
  pins: pinsOf([
    ...header(
      'EXT1',
      [
        'PA11 PA8',
        'PA12 PA9',
        '3V3|3.3V GND',
        'PA10 PC10',
        'PC11|DISC PC12|LED',
        'PD2 PB5',
        'PB6 PA6',
        'PB7 PB8',
        'PB9 PA5',
        'PC0 PC1',
        'PB0 PA7',
        'VBAT PC13',
        'NRST|RST PB1',
      ],
      (n) => [24.003 + 2.54 * row(n), odd(n) ? 28.575 : 31.115],
    ),
    ...header(
      'EXT2',
      [
        'VDDA PC2',
        'AGND|VSS PA0',
        '3V3|3.3V GND',
        'PA2 PA1',
        'PC3 PA3',
        'PA4 PC4|USB_P',
        'PC5 PB10',
        'PB11 PB13',
        'PB12 PB14',
        'PB15 PC6',
        'PC7 PC8',
        '5V|+5V_USB PC9',
        'GND|GND_VSS VIN',
      ],
      (n) => [54.483 - 2.54 * row(n), odd(n) ? 5.715 : 3.175],
    ),
    ...header(
      'JTAG',
      [
        '3V3|VREF 3V3',
        'PB4|TRST GND',
        'PA15|TDI GND',
        'PA13|TMS/SWDIO GND',
        'PA14|TCK/SWCLK GND',
        'NC GND',
        'PB3|TDO/SWO GND',
        'NRST|RST GND',
        'NC GND',
        'NC GND',
      ],
      (n) => [odd(n) ? 62.103 : 64.643, 5.715 + 2.54 * row(n)],
    ),
  ]),
  leds: {
    led: { x: px(10.465), y: px(31.674), color: LED_GREEN },
    power: { x: px(10.465), y: px(28.169), color: LED_RED },
  },
  buttons: [
    { x: px(22.098), y: px(21.158), title: 'BUT (PA0)', gpio: 0, drawn: true, plunger: [16, 16] },
    { x: px(22.098), y: px(12.446), title: 'RESET', drawn: true, plunger: [14, 8] },
  ],
};

// ── Netduino 2 / Netduino Plus 2 — 71.12 x 53.34 mm -> 356 x 267 px ────────
// The boards are 68.58 x 53.34 mm, the Arduino outline, drawn 2.54 mm from the
// picture's left edge: the power jack and the USB (and the RJ45 on the Plus 2)
// stick out past theirs. Both have the Arduino headers with the same pin on
// each pad (MicroPython boards/NETDUINO_PLUS_2/pins.csv, and the boards'
// netlists in WildernessLabs/Netduino_Hardware). PA4, PA5, PA7, PB0 and PB1
// are on no header: velxio drew them on one before the real headers were here,
// and saved projects are wired to them, so each picture gives them a strip of
// pads where its board has room (`strip`, from x0 on, `step` mm apart). PA10
// is at the LED it drives and PB11 at the button.
const D13_TO_D8 = ['PB13', 'PB14', 'PB15', 'PB10', 'PA6', 'PA0'];
const D7_TO_D0 = ['PA1', 'PB9', 'PB8', 'PB12', 'PA2', 'PA3', 'PC6', 'PC7'];
const A0_TO_A5 = ['PC0', 'PC1', 'PC2', 'PC3', 'PC4', 'PC5'];

function netduino(opts: {
  svgUrl: string;
  strip: { x0: number; y: number; step: number; notes: readonly string[] };
  powerLed: readonly [number, number];
}): BoardConfig {
  const { x0, y, step, notes } = opts.strip;
  return {
    svgUrl: opts.svgUrl,
    w: 356,
    h: 267,
    pins: pinsOf([
      // The power header, after its first socket (not connected) and IOREF.
      ['NRST', 35.56, 50.8, '/RESET'],
      ['3V3', 38.1, 50.8],
      ['5V', 40.64, 50.8],
      ['GND', 43.18, 50.8],
      ['GND', 45.72, 50.8],
      ['VIN', 48.26, 50.8],
      ...A0_TO_A5.map((name, i): PadAt => [name, 53.34 + 2.54 * i, 50.8, `A${i}`]),
      ...['PA4', 'PA5', 'PA7', 'PB0', 'PB1'].map(
        (name, i): PadAt => [name, x0 + step * i, y, notes[i]],
      ),
      ['PA10', 62.39, 11.89, 'the LED, on no header'],
      ['PB11', 54.285, 24.726, 'the button BTN, on no header'],
      // The digital header: SCL, SDA, AREF (not connected), GND, D13 to D8.
      ['PB6', 21.336, 2.54, 'SCL'],
      ['PB7', 23.876, 2.54, 'SDA'],
      ['GND', 28.956, 2.54],
      ...D13_TO_D8.map((name, i): PadAt => [name, 31.496 + 2.54 * i, 2.54, `D${13 - i}`]),
      ...D7_TO_D0.map((name, i): PadAt => [name, 48.26 + 2.54 * i, 2.54, `D${7 - i}`]),
      // The power header's second pad: the 3V3 pad's net, which shields
      // read for the level of the logic.
      ['IOREF', 33.02, 50.8],
    ]),
    leds: {
      led: { x: px(62.39), y: px(10.84), color: LED_BLUE },
      power: { x: px(opts.powerLed[0]), y: px(opts.powerLed[1]), color: LED_WHITE },
    },
    buttons: [
      {
        x: px(57.735),
        y: px(26.226),
        title: 'BTN (SW1, PB11)',
        gpio: 27,
        drawn: true,
        plunger: [13, 13],
      },
    ],
  };
}

const NETDUINO2 = netduino({
  svgUrl: '/boards/stm32-netduino2.svg',
  // Nothing on the Netduino 2 is wired to them.
  strip: {
    x0: 50.94,
    y: 22.35,
    step: 2.54,
    notes: new Array<string>(5).fill('on no header, not connected'),
  },
  powerLed: [12.075, 33.328],
});
const NETDUINO_PLUS2 = netduino({
  svgUrl: '/boards/stm32-netduino-plus2.svg',
  // On the Plus 2 the Ethernet controller and the microSD card have them.
  strip: {
    x0: 49.19,
    y: 9.95,
    step: 2.25,
    notes: [
      'on no header: the Ethernet INT',
      'on no header: the Ethernet SCK',
      'on no header: the Ethernet MOSI',
      'on no header: the microSD CS',
      'on no header: the microSD power',
    ],
  },
  powerLed: [12.119, 28.448],
});

// What the pin-compatible boards share.
const BLUEPILL: BoardConfig = {
  svgUrl: '/boards/stm32-bluepill.svg',
  w: 114,
  h: 271,
  pins: BLUEPILL_PINS,
  leds: { led: { x: 37, y: 228, color: LED_RED }, power: { x: 74.5, y: 227.5, color: LED_RED } },
  buttons: [{ x: 57, y: 44, title: 'RESET' }],
};
const BLACKPILL: BoardConfig = {
  svgUrl: '/boards/stm32-blackpill.svg',
  w: 103,
  h: 266,
  pins: BLACKPILL_PINS,
  leds: { led: { x: 26.5, y: 55, color: LED_BLUE }, power: { x: 76, y: 55, color: LED_RED } },
  buttons: [
    { x: 61, y: 59, title: 'KEY (PA0)', gpio: 0, drawn: true },
    { x: 39.5, y: 188.5, title: 'NRST', drawn: true },
  ],
};

const CONFIGS: Record<string, BoardConfig> = {
  'stm32-bluepill': BLUEPILL,
  'stm32-bluepill-f103cb': BLUEPILL,
  'stm32-blackpill': BLACKPILL,
  'stm32-blackpill-f401': BLACKPILL,
  'stm32-f4-discovery': DISCOVERY,
  'stm32-olimex-h405': OLIMEX_H405,
  'stm32-netduino-plus2': NETDUINO_PLUS2,
  'stm32-netduino2': NETDUINO2,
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

  /** Whether the board has power, which is while it runs: its power LED, and the LEDs lit by power alone. */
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
      const visual = id === 'power' || led.powered ? this._powered : this._leds[id];
      const color = ledVisualColor(visual, led.color);
      el.style.opacity = color ? String(ledVisualOpacity(visual)) : '0';
      // An addressable LED (a WS2812's first pixel) shows the colour it is
      // driven with; a single-colour LED keeps its own (the same colour).
      if (color) {
        el.style.backgroundColor = color;
        el.style.boxShadow = `0 0 6px 2px ${color}`;
      }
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
        .btn { position: absolute; cursor: pointer; border-radius: 3px; touch-action: none; }
        .btn.ours { background: #b9bcc0; box-shadow: 0 1px 1px rgba(0,0,0,0.5); }
        .btn .cap { position: absolute; border-radius: 50%; }
        .btn:hover .cap { filter: brightness(1.5); }
        .btn.down .cap { transform: scale(0.82); filter: brightness(1.8); }
        .btn.lid:hover .cap { filter: none; backdrop-filter: brightness(1.3); }
        .btn.lid.down .cap {
          transform: none; filter: none; backdrop-filter: brightness(1.75);
          box-shadow: inset 0 1px 3px rgba(0,0,0,0.6);
        }
      </style>
      <img src="${cfg.svgUrl}" width="${cfg.w}" height="${cfg.h}" draggable="false" alt="STM32 board" />
      ${Object.entries(cfg.leds)
        // background-color, not the shorthand: beside box-shadow, jsdom drops
        // the whole style with it, and the tests read where an LED is.
        .map(
          ([id, l]) =>
            `<div class="led" id="led-${id}" data-onboard-led="${id}" style="left:${l.x - 4}px; top:${l.y - 4}px; background-color:${l.color}; box-shadow:0 0 6px 2px ${l.color};"></div>`,
        )
        .join('')}
      ${cfg.buttons
        .map((b, i) => {
          const [cw, ch] = b.plunger ?? (b.drawn ? [12, 16] : [8, 8]);
          const [w, h] = [cw + 5, ch + 5];
          const kind = b.plunger ? ' lid' : b.drawn ? '' : ' ours';
          const fill = b.plunger ? '' : ' background:#26181f;';
          return `<div class="btn${kind}" data-button="${i}" title="${b.title}" style="left:${b.x - w / 2}px; top:${b.y - h / 2}px; width:${w}px; height:${h}px;"><div class="cap" style="left:2.5px; top:2.5px; width:${cw}px; height:${ch}px;${fill}"></div></div>`;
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

/**
 * Draw one more STM32 board with this element, as `velxio-<kind>`. A private overlay calls it
 * before the board is first rendered; the open-source build never does.
 */
export function registerStm32BoardConfig(kind: string, config: BoardConfig): void {
  CONFIGS[kind] = config;
  const tag = `velxio-${kind}`;
  TAG_TO_KIND[tag] = kind;
  if (typeof customElements !== 'undefined' && !customElements.get(tag)) {
    customElements.define(tag, class extends Stm32BoardElement {});
  }
}
