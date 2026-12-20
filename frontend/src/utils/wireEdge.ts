/**
 * The border a wire is drawn with: its own colour, darker. It gives the wire
 * body and keeps two that cross apart, on the dark canvas and on the light one.
 *
 * Two cases where darker is no border at all, and it is made lighter instead,
 * just enough: a wire nearly as dark as the canvas (GND is black by convention,
 * and so is the canvas) would be lost, and black has nothing darker, so two
 * black wires that cross would look joined.
 */

/** CSS names that wires carry: the gallery's and the Wokwi palette's. */
const NAMED: Record<string, string> = {
  black: '#000000',
  white: '#ffffff',
  red: '#ff0000',
  green: '#008000',
  blue: '#0000ff',
  yellow: '#ffff00',
  orange: '#ffa500',
  gold: '#ffd700',
  brown: '#a52a2a',
  gray: '#808080',
  grey: '#808080',
  purple: '#800080',
  violet: '#ee82ee',
  magenta: '#ff00ff',
  cyan: '#00ffff',
  limegreen: '#32cd32',
  lime: '#00ff00',
  pink: '#ffc0cb',
};

type Rgb = [number, number, number];

function parse(color: string): Rgb | null {
  const c = color.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})(?:[0-9a-f]{2})?$/.exec(NAMED[c] ?? c)?.[1];
  if (!hex) return null;
  const full = hex.length === 3 ? hex.replace(/./g, '$&$&') : hex;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16)) as Rgb;
}

const mix = (from: Rgb, to: number, share: number): Rgb =>
  from.map((v) => Math.round(v + (to - v) * share)) as Rgb;
const css = (c: Rgb) => `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;

function luminance(c: Rgb): number {
  const [r, g, b] = c.map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio of two colours, 1 (the same) to 21. */
function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** How much darker the border is than the wire. */
const DARKER = 0.45;
/** Below this against the canvas the wire itself is lost. */
const WIRE_SEEN = 2;
/** What the lighter border of such a wire reaches against the canvas. */
const EDGE_SEEN = 3.2;
/** Below this a border cannot be told from its wire; a lighter one reaches LIGHTER. */
const BORDER_SEEN = 1.15;
const LIGHTER = 2.6;

const cache = new Map<string, string>();

/** The border colour for a wire of `color` on a canvas of `bed`. A colour this
 *  cannot read (none at all, rgb(), a rare name) gets `fallback`. */
export function wireEdge(color: string | undefined, bed: string, fallback: string): string {
  // An old or hand-made project can hold a wire with no colour.
  if (typeof color !== 'string') return fallback;
  const key = `${color}|${bed}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const wire = parse(color);
  const ground = parse(bed);
  if (!wire || !ground) return fallback;
  let edge = mix(wire, 0, DARKER);
  const lost = contrast(wire, ground) < WIRE_SEEN && contrast(edge, ground) < WIRE_SEEN;
  if (lost || contrast(edge, wire) < BORDER_SEEN) {
    for (let share = 0.05; share <= 1; share += 0.05) {
      edge = mix(wire, 255, share);
      if (contrast(edge, wire) >= LIGHTER && (!lost || contrast(edge, ground) >= EDGE_SEEN)) break;
    }
  }
  const out = css(edge);
  cache.set(key, out);
  return out;
}
