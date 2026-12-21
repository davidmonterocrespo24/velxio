/**
 * <velxio-custom-chip> — Web Component that draws a Velxio custom chip on
 * the canvas: a small board with a plated pad per pin and each pin's name
 * printed beside its pad.
 *
 * Reads `chipJson` (JSON string with `pins`) from a property and exposes a
 * `pinInfo` getter that DynamicComponent + PinOverlay consume to place
 * wires.
 *
 * Pin order: pins are split evenly between the left and right sides, in
 * order of declaration, each side top to bottom. Empty-string entries in
 * `pins` skip a slot, as in Wokwi's chip.json. (Wokwi runs its right side
 * bottom to top; the examples, the agent and the docs here rely on top to
 * bottom, so it stays.)
 *
 * Two layouts, chosen by the `layout` property:
 *  - 'breakout', what a chip placed now gets: the pads sit on the 0.1 in
 *    (9.6 px) pitch of a board's header and a breadboard's holes, a wire
 *    lands on a pad's centre, and the chip's name is printed between the
 *    two columns of pin names.
 *  - 'classic', and no layout at all (every chip saved before 'breakout'
 *    existed): the 20 px layout. Its size and its pin positions never
 *    change, so a saved project's wires, their corners and its breadboard
 *    seats stay where they were. Only the drawing is new: the pins used to
 *    be 6 px squares centred on the svg's edge, which cut them to 3 px
 *    slivers, on a body the colour of the canvas.
 */

import { normalizeChipPins } from '../simulation/customChips/chipJson';

// ── Classic layout. Its numbers place the pins of saved chips: never change
// one (custom-chip-element.test.ts pins the geometry they give).
const PIN_PITCH = 20;          // px between adjacent pins
const PIN_INSET = 0;           // pin x-offset from chip edge
const CHIP_PAD_Y = 14;         // top/bottom margin for first/last pin
const CHIP_MIN_W = 84;
const CHIP_MIN_H = 60;
/** Advance width budgeted per pin-label glyph (the labels draw at 8.5 px). */
const CH_LABEL = 5.2;
/** Advance width budgeted per name glyph (the name draws at 11 px bold). */
const CH_NAME = 6.8;
/** Edge pad + gap before a pin label starts (labels draw at x = pin ± 10). */
const LABEL_PAD = 12;
/** Breathing room between the two label columns when they face each other. */
const CENTER_GAP = 14;
/** Height of the silkscreen band the chip name gets at the FOOT of the body.
 *  A band below the last pin row is the only place the name cannot collide
 *  with a pin label — and growing the body downward leaves every pin where
 *  it was, so no existing wire moves. */
const NAME_BAND = 17;
const CLASSIC_LABEL_FONT = 8.5;

// ── Breakout layout.
/** 0.1 in at 96 px to the inch: the pitch of a board's header pins and of a
 *  breadboard's holes. */
const BO_PITCH = 9.6;
/** Board edge to the first row of pads, and the last row to the edge. */
const BO_MARGIN_Y = 3.84;
/** A pad's centre sits half a pitch in from the board's side. */
const BO_PAD_X = BO_PITCH / 2;
/** Where a pin name starts, from the board's side: just past its pad. */
const BO_LABEL_X = 10.4;
const BO_LABEL_FONT = 6.8;
const BO_NAME_FONT = 8.6;
const BO_NAME_LINE = 10;
/** Room between each column of pin names and the chip name between them. */
const BO_NAME_GAP = 6;
const BO_MIN_ROWS = 2;
const BO_MIN_W = 8 * BO_PITCH;
/** Pin names longer than this get an ellipsis (the full name in a <title>). */
const BO_LABEL_MAX = 12;
/** A name printed on one line is cut past this many characters. */
const BO_NAME_ONE_LINE_MAX = 24;

/** The widest advance of the monospace fonts the stack below lands on
 *  (DejaVu Sans Mono and Menlo 0.602 em, Courier New 0.6, Consolas 0.55).
 *  Widths are budgeted from it, never measured: a measured width differs
 *  from one machine to the next, and with it the place of every pin on a
 *  chip's right side. */
const MONO_EM = 0.61;
const MONO = "ui-monospace, Menlo, Consolas, 'DejaVu Sans Mono', 'Liberation Mono', monospace";

// One palette for both layouts: a PCB, gold pads, white silkscreen. Each
// stands out from the dark canvas and from the light one.
const BOARD = '#0d7a45';
const BOARD_EDGE = '#0a5a34';
const PAD = '#d4ad4a';
const PAD_EDGE = '#8a6d20';
const HOLE = '#101418';
const SILK = '#f2f5f9';
/** Under text printed over a face image, whose brightness nobody knows. */
const HALO = ' stroke="#000" stroke-width="2.4" stroke-opacity="0.75" paint-order="stroke"';

/** Truncate to a pixel budget with an ellipsis; the full text goes into a
 *  <title> so hover still reveals it. */
function fitText(text: string, maxPx: number, charPx: number): string {
  const maxChars = Math.max(1, Math.floor(maxPx / charPx));
  return fitChars(text, maxChars);
}

function fitChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, Math.max(1, maxChars - 1)) + '…';
}

/** Words into lines of at most `max` characters; a longer word is cut. */
function wrapWords(text: string, max: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const raw of text.split(/\s+/).filter(Boolean)) {
    const word = fitChars(raw, max);
    if (!line) line = word;
    else if (line.length + 1 + word.length <= max) line += ' ' + word;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  return lines;
}

/** The chip's name as at most `maxLines` lines. */
function nameLines(name: string, maxLines: number): string[] {
  const text = name.trim();
  if (!text) return [];
  if (maxLines <= 1) return [fitChars(text.replace(/\s+/g, ' '), BO_NAME_ONE_LINE_MAX)];
  const longestWord = Math.max(...text.split(/\s+/).map((w) => w.length));
  const max = Math.min(20, Math.max(14, longestWord));
  const lines = wrapWords(text, max);
  if (lines.length <= maxLines) return lines;
  const kept = lines.slice(0, maxLines - 1);
  kept.push(fitChars(lines.slice(maxLines - 1).join(' '), max));
  return kept;
}

/** Two decimals: the pitch is 9.6 px, and 0.1 sums drift. */
function r2(v: number): number {
  return Math.round(v * 100) / 100;
}

/** A plated through-hole pad: a ring and its hole. Pin 1's is square, as on
 *  a PCB. */
function holePad(x: number, y: number, square: boolean): string {
  const ring = square
    ? `<rect x="${r2(x - 2.9)}" y="${r2(y - 2.9)}" width="5.8" height="5.8" rx="0.5" fill="${PAD}" stroke="${PAD_EDGE}" stroke-width="0.7"/>`
    : `<circle cx="${r2(x)}" cy="${r2(y)}" r="2.9" fill="${PAD}" stroke="${PAD_EDGE}" stroke-width="0.7"/>`;
  return `${ring}<circle cx="${r2(x)}" cy="${r2(y)}" r="1.25" fill="${HOLE}"/>`;
}

/** A castellated pad on the board's side: copper from the edge inward and
 *  the hole the edge cuts in half, so the wire lands on the edge, where the
 *  classic layout has always put a pin. Drawn whole inside the svg. */
function edgePad(x: number, y: number, left: boolean): string {
  const w = 7.5;
  const h = 8;
  const sweep = left ? 1 : 0;
  return (
    `<rect x="${r2(left ? x : x - w)}" y="${r2(y - h / 2)}" width="${w}" height="${h}" rx="1.2" fill="${PAD}" stroke="${PAD_EDGE}" stroke-width="0.7"/>` +
    `<path d="M ${r2(x)} ${r2(y - 2.2)} A 2.2 2.2 0 0 ${sweep} ${r2(x)} ${r2(y + 2.2)} Z" fill="${HOLE}"/>`
  );
}

interface PinInfo {
  name: string;
  x: number;
  y: number;
  signals?: string[];
}

interface PlacedPin {
  name: string;
  x: number;
  y: number;
  /** 'free' for a pin chip.json places itself ({name, x, y}). */
  side: 'left' | 'right' | 'free';
  /** Its place among the auto-laid-out pins, empty slots counted. */
  slot?: number;
}

interface Geometry {
  width: number;
  height: number;
  placed: PlacedPin[];
  /** The breakout layout's name, line by line. */
  lines?: string[];
}

type ChipPin = { name: string; x?: number; y?: number };
type Display = { width: number; height: number };

class VelxioCustomChip extends HTMLElement {
  private _chipJson: string =
    '{"name":"Custom Chip","pins":["IN","OUT","GND","VCC"]}';
  private _chipName: string = 'Custom Chip';
  private _pinInfo: PinInfo[] = [];
  private _layoutName = '';
  /** The pins and size last drawn, to tell when a render moved a pin. */
  private _drawnGeometry = '';

  static get observedAttributes(): string[] {
    return ['chip-json', 'chip-name', 'image', 'layout'];
  }

  set chipJson(v: string) {
    this._chipJson = v ?? '';
    this._render();
  }
  get chipJson(): string {
    return this._chipJson;
  }

  set chipName(v: string) {
    this._chipName = v ?? 'Custom Chip';
    this._render();
  }
  get chipName(): string {
    return this._chipName;
  }

  /** 'breakout', or the classic layout for anything else (see the top of
   *  this file). */
  set layout(v: string) {
    const next = String(v ?? '');
    if (next === this._layoutName) return;
    this._layoutName = next;
    if (this.isConnected) this._render();
  }
  get layout(): string {
    return this._layoutName;
  }

  private _image = '';

  /** Optional face image (a data: URL — png, jpeg or svg+xml). When set it
   *  covers the body, scaled to the chip's size; pins and their labels stay
   *  where they are so no wire ever moves. */
  set image(v: string) {
    const next = String(v ?? '');
    if (next === this._image) return;
    this._image = next;
    if (this.isConnected) this._render();
  }

  get image(): string {
    return this._image;
  }

  /** Contract consumed by DynamicComponent.tsx and PinOverlay.tsx. */
  get pinInfo(): PinInfo[] {
    return this._pinInfo;
  }

  attributeChangedCallback(name: string, _old: string, value: string): void {
    if (name === 'chip-json') this.chipJson = value;
    if (name === 'chip-name') this.chipName = value;
    if (name === 'layout') this.layout = value;
  }

  connectedCallback(): void {
    this._render();
  }

  /**
   * Parse the `pins` array. Each entry can be:
   *   - a string (Wokwi-compatible) — pin name, auto-laid out left/right.
   *   - an object {name, x, y} — explicit position relative to chip body.
   * Empty strings are slots to skip.
   */
  private _parsePins(): ChipPin[] {
    try {
      const obj = JSON.parse(this._chipJson || '{}');
      return normalizeChipPins(obj.pins);
    } catch { /* ignore */ }
    return [];
  }

  /** Read optional `display: { width, height }` from chip.json. */
  private _parseDisplay(): Display | null {
    try {
      const obj = JSON.parse(this._chipJson || '{}');
      if (obj.display && typeof obj.display.width === 'number' && typeof obj.display.height === 'number') {
        return { width: obj.display.width, height: obj.display.height };
      }
    } catch { /* ignore */ }
    return null;
  }

  private _classicLayout(pins: ChipPin[], display: Display | null): Geometry {
    const explicit = pins.filter((p) => p.x !== undefined && p.y !== undefined);
    const auto = pins.filter((p) => p.x === undefined || p.y === undefined);

    const half = Math.ceil(auto.length / 2);
    const left = auto.slice(0, half);
    const right = auto.slice(half);
    const placed: PlacedPin[] = [];

    const tallest = Math.max(left.length, right.length);
    // Two independent width budgets, because the old single-longest-label
    // formula let OPPOSING labels grow toward each other and meet in the
    // middle: (1) both label columns plus a center gap; (2) the chip name,
    // which no longer shares a horizontal band with any label (see nameY
    // below) and therefore only competes with the body edges.
    const leftMax = Math.max(0, ...left.map((p) => p.name.length));
    const rightMax = Math.max(0, ...right.map((p) => p.name.length));
    let width = Math.max(
      CHIP_MIN_W,
      Math.ceil(LABEL_PAD * 2 + (leftMax + rightMax) * CH_LABEL + CENTER_GAP),
      Math.ceil(16 + Math.min(this._chipName.length, 24) * CH_NAME),
    );
    let height = Math.max(CHIP_MIN_H, CHIP_PAD_Y * 2 + Math.max(0, tallest - 1) * PIN_PITCH);
    // Reserve the name band under the last pin row (image chips print no
    // name, so they skip it). Pin y coordinates are unaffected.
    if (this._chipName && !this._image) {
      const lastPinY = CHIP_PAD_Y + Math.max(0, tallest - 1) * PIN_PITCH;
      height = Math.max(height, lastPinY + 10 + NAME_BAND);
    }

    // If a display is configured, expand the chip body to fit it.
    if (display) {
      width = Math.max(width, display.width + 16);
      height = Math.max(height, display.height + 30); // top label + display + bottom margin
    }

    for (const p of explicit) {
      if (p.x !== undefined && p.x + 8 > width) width = p.x + 8;
      if (p.y !== undefined && p.y + 8 > height) height = p.y + 8;
    }

    left.forEach((p, i) => {
      if (!p.name) return;
      placed.push({ name: p.name, x: PIN_INSET, y: CHIP_PAD_Y + i * PIN_PITCH, side: 'left', slot: i });
    });
    right.forEach((p, i) => {
      if (!p.name) return;
      placed.push({ name: p.name, x: width - PIN_INSET, y: CHIP_PAD_Y + i * PIN_PITCH, side: 'right', slot: half + i });
    });
    explicit.forEach((p) => {
      if (!p.name) return;
      placed.push({ name: p.name, x: p.x!, y: p.y!, side: 'free' });
    });

    return { width, height, placed };
  }

  private _breakoutLayout(pins: ChipPin[], display: Display | null): Geometry {
    const explicit = pins.filter((p) => p.x !== undefined && p.y !== undefined);
    const auto = pins.filter((p) => p.x === undefined || p.y === undefined);
    const half = Math.ceil(auto.length / 2);
    const left = auto.slice(0, half);
    const right = auto.slice(half);
    const rows = Math.max(BO_MIN_ROWS, left.length, right.length);

    const labelAdvance = MONO_EM * BO_LABEL_FONT;
    const nameAdvance = MONO_EM * BO_NAME_FONT;
    const longest = (side: ChipPin[]) =>
      Math.min(BO_LABEL_MAX, Math.max(0, ...side.map((p) => p.name.length)));
    // A side's width: its pads and its longest pin name, or a bare margin.
    const sideWidth = (chars: number) => (chars ? BO_LABEL_X + chars * labelAdvance : BO_PITCH);

    let height = rows * BO_PITCH + 2 * BO_MARGIN_Y;
    // The name gets as many lines as fit beside the pins; one, above the
    // display, on a chip that has one. A chip with a face image prints it
    // nowhere (the artwork is its face, the name its title) but its board
    // keeps the name's room: adding or removing an image moves no pin.
    const maxLines = display ? 1 : Math.max(1, Math.floor((height - 2 * BO_MARGIN_Y) / BO_NAME_LINE));
    const lines = nameLines(this._chipName, maxLines);
    const nameWidth = lines.length ? Math.max(...lines.map((l) => l.length)) * nameAdvance : 0;
    const centre = Math.max(nameWidth, display ? display.width : 0);
    let width = Math.max(
      BO_MIN_W,
      sideWidth(longest(left)) + sideWidth(longest(right)) + (centre ? centre + 2 * BO_NAME_GAP : BO_NAME_GAP),
    );
    if (display) {
      height = Math.max(height, 2 * BO_MARGIN_Y + (lines.length ? BO_NAME_LINE + 2 : 0) + display.height);
    }
    for (const p of explicit) {
      if (p.x !== undefined && p.x + 8 > width) width = p.x + 8;
      if (p.y !== undefined && p.y + 8 > height) height = p.y + 8;
    }
    // A whole number of pitches across, so the two columns of pads are a
    // whole number of 0.1 in apart.
    width = r2(Math.ceil(width / BO_PITCH - 1e-6) * BO_PITCH);
    height = r2(height);

    const placed: PlacedPin[] = [];
    const rowY = (i: number) => r2(BO_MARGIN_Y + BO_PITCH / 2 + i * BO_PITCH);
    left.forEach((p, i) => {
      if (!p.name) return;
      placed.push({ name: p.name, x: r2(BO_PAD_X), y: rowY(i), side: 'left', slot: i });
    });
    right.forEach((p, i) => {
      if (!p.name) return;
      placed.push({ name: p.name, x: r2(width - BO_PAD_X), y: rowY(i), side: 'right', slot: half + i });
    });
    explicit.forEach((p) => {
      if (!p.name) return;
      placed.push({ name: p.name, x: p.x!, y: p.y!, side: 'free' });
    });
    return { width, height, placed, lines };
  }

  /** Internal canvas used to render framebuffer pixels (when display is configured). */
  private _displayCanvas: HTMLCanvasElement | null = null;

  /** Re-paint the framebuffer canvas with RGBA bytes from the chip. */
  paintFramebuffer(rgba: Uint8Array, width: number, height: number): void {
    if (!this._displayCanvas) return;
    const ctx = this._displayCanvas.getContext('2d');
    if (!ctx) return;
    const img = ctx.createImageData(width, height);
    img.data.set(rgba.subarray(0, width * height * 4));
    ctx.putImageData(img, 0, 0);
  }

  private _render(): void {
    const pins = this._parsePins();
    const display = this._parseDisplay();
    const breakout = this._layoutName === 'breakout';
    const geometry = breakout ? this._breakoutLayout(pins, display) : this._classicLayout(pins, display);
    const { width, height, placed } = geometry;

    this._pinInfo = placed.map((p) => ({ name: p.name, x: p.x, y: p.y, signals: [] }));

    this.style.display = 'inline-block';
    this.style.width = `${width}px`;
    this.style.height = `${height}px`;

    this.innerHTML = breakout
      ? this._breakoutSvg(geometry, display)
      : this._classicSvg(geometry, display);

    this._displayCanvas = display
      ? (this.querySelector('canvas[data-display="1"]') as HTMLCanvasElement | null)
      : null;

    // A render that moved a pin (a layout, a pin list or a name that widens
    // the board) says so, as the other parts whose pins change do: the canvas
    // re-seats the chip on a breadboard and the inspector redraws its pins.
    const drawn = `${width}x${height}|${placed.map((p) => `${p.name}@${p.x},${p.y}`).join('|')}`;
    const before = this._drawnGeometry;
    this._drawnGeometry = drawn;
    if (before && before !== drawn && this.isConnected) {
      this.dispatchEvent(new Event('pininfo-change'));
    }
  }

  private _displaySvg(display: Display, x: number, y: number): string {
    return `<foreignObject x="${r2(x)}" y="${r2(y)}" width="${display.width}" height="${display.height}">
           <canvas xmlns="http://www.w3.org/1999/xhtml" data-display="1"
                   width="${display.width}" height="${display.height}"
                   style="image-rendering:pixelated;background:#000;display:block"></canvas>
         </foreignObject>`;
  }

  private _imageSvg(x: number, y: number, w: number, h: number): string {
    return `<image href="${this._image.replace(/"/g, '&quot;')}" x="${x}" y="${y}"
                width="${r2(w)}" height="${r2(h)}"
                preserveAspectRatio="xMidYMid meet"/>`;
  }

  private _boardSvg(width: number, height: number, rx: number): string {
    return `<rect x="0.5" y="0.5" width="${r2(width - 1)}" height="${r2(height - 1)}" rx="${rx}" ry="${rx}" fill="${BOARD}" stroke="${BOARD_EDGE}" stroke-width="1"/>`;
  }

  private _classicSvg({ width, height, placed }: Geometry, display: Display | null): string {
    // Each side's label may use its column up to the center gap; anything
    // longer gets an ellipsis and keeps its full name in a hover <title>.
    const labelBudget = Math.max(CH_LABEL * 2, (width - CENTER_GAP) / 2 - LABEL_PAD);
    const halo = this._image ? HALO : '';
    const pinsSvg = placed
      .map((p) => {
        const leftSide = p.x < width / 2;
        const labelX = leftSide ? p.x + 10 : p.x - 10;
        const anchor = leftSide ? 'start' : 'end';
        const shown = fitText(p.name, labelBudget, CH_LABEL);
        const title = shown === p.name ? '' : `<title>${escapeText(p.name)}</title>`;
        const onEdge = p.x <= 0.5 || p.x >= width - 0.5;
        const pad = onEdge ? edgePad(p.x, p.y, leftSide) : holePad(p.x, p.y, false);
        return (
          `<g>${title}${pad}` +
          `<text x="${labelX}" y="${p.y}" text-anchor="${anchor}" font-family="${MONO}" font-size="${CLASSIC_LABEL_FONT}" font-weight="600" fill="${SILK}" dominant-baseline="middle"${halo}>${escapeText(shown)}</text></g>`
        );
      })
      .join('');

    // Center the display (if any) horizontally; pad it 16px from top so the
    // chip name sits above (or beside, in narrow chips).
    const displaySvg = display ? this._displaySvg(display, (width - display.width) / 2, 16) : '';

    // The name lives in the silkscreen band at the FOOT of the body, clear of
    // every pin row. Centring it (height/2) put it exactly ON the middle row
    // whenever a side had an odd pin count, and inside the label band even
    // when it didn't — both halves of the overlap reports.
    const nameY = display ? 10 : height - NAME_BAND / 2 - 2;
    const shownName = fitText(this._chipName, width - 16, CH_NAME);
    // With a face image the body IS the artwork: the name would just sit on
    // top of it, so it moves to the hover title instead.
    const bandSvg =
      this._image || display
        ? ''
        : `<line x1="12" y1="${height - NAME_BAND - 2}" x2="${width - 12}" y2="${height - NAME_BAND - 2}" stroke="${SILK}" stroke-opacity="0.45" stroke-width="0.8"/>`;
    const nameSvg = this._image
      ? ''
      : `<text x="${width / 2}" y="${nameY}"
              text-anchor="middle" dominant-baseline="middle"
              font-family="${MONO}" font-size="${display ? 9 : 11}" fill="${SILK}"
              font-weight="bold">${escapeText(shownName)}</text>`;
    const imageSvg = this._image ? this._imageSvg(8, 4, width - 16, height - 8) : '';
    return `
      <svg xmlns="http://www.w3.org/2000/svg"
           width="${width}" height="${height}"
           viewBox="0 0 ${width} ${height}">
        <title>${escapeText(this._chipName)}</title>
        ${this._boardSvg(width, height, 3)}
        ${imageSvg}
        ${bandSvg}
        ${nameSvg}
        ${displaySvg}
        ${pinsSvg}
      </svg>
    `;
  }

  private _breakoutSvg({ width, height, placed, lines = [] }: Geometry, display: Display | null): string {
    const halo = this._image ? HALO : '';
    const pinsSvg = placed
      .map((p) => {
        const leftSide = p.side === 'left' || (p.side === 'free' && p.x < width / 2);
        // A pin chip.json places itself gets its name beside its own pad.
        const labelX =
          p.side === 'left'
            ? BO_LABEL_X
            : p.side === 'right'
              ? width - BO_LABEL_X
              : leftSide
                ? p.x + (BO_LABEL_X - BO_PAD_X)
                : p.x - (BO_LABEL_X - BO_PAD_X);
        const shown = fitChars(p.name, BO_LABEL_MAX);
        const title = shown === p.name ? '' : `<title>${escapeText(p.name)}</title>`;
        const onEdge = p.x <= 0.5 || p.x >= width - 0.5;
        const pad = onEdge ? edgePad(p.x, p.y, leftSide) : holePad(p.x, p.y, p.slot === 0);
        return (
          `<g>${title}${pad}` +
          `<text x="${r2(labelX)}" y="${p.y}" text-anchor="${leftSide ? 'start' : 'end'}" font-family="${MONO}" font-size="${BO_LABEL_FONT}" font-weight="600" fill="${SILK}" dominant-baseline="middle"${halo}>${escapeText(shown)}</text></g>`
        );
      })
      .join('');

    // The name between the two columns of pin names: centred on the board,
    // or one line above the display. Baselines are placed by hand (0.35 em
    // under a line's middle) rather than with dominant-baseline, which not
    // every renderer honours on a <tspan>.
    const firstLineMid = display
      ? BO_MARGIN_Y + BO_NAME_LINE / 2
      : height / 2 - ((lines.length - 1) * BO_NAME_LINE) / 2;
    const nameSvg = lines.length && !this._image
      ? `<text text-anchor="middle" font-family="${MONO}" font-size="${BO_NAME_FONT}" font-weight="bold" fill="${SILK}">${lines
          .map(
            (line, i) =>
              `<tspan x="${r2(width / 2)}" y="${r2(firstLineMid + i * BO_NAME_LINE + 0.35 * BO_NAME_FONT)}">${escapeText(line)}</tspan>`,
          )
          .join('')}</text>`
      : '';
    const displaySvg = display
      ? this._displaySvg(display, (width - display.width) / 2, BO_MARGIN_Y + (lines.length ? BO_NAME_LINE + 2 : 0))
      : '';
    const imageSvg = this._image ? this._imageSvg(1, 1, width - 2, height - 2) : '';
    return `
      <svg xmlns="http://www.w3.org/2000/svg"
           width="${width}" height="${height}"
           viewBox="0 0 ${width} ${height}">
        <title>${escapeText(this._chipName)}</title>
        ${this._boardSvg(width, height, 3.2)}
        ${imageSvg}
        ${nameSvg}
        ${displaySvg}
        ${pinsSvg}
      </svg>
    `;
  }
}

function escapeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

if (typeof customElements !== 'undefined' && !customElements.get('velxio-custom-chip')) {
  customElements.define('velxio-custom-chip', VelxioCustomChip);
}

// React JSX intrinsic typing
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      'velxio-custom-chip': any;
    }
  }
}
