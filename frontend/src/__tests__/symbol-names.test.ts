// @vitest-environment jsdom
/**
 * The names a part's drawing prints are read on both canvases, the dark one
 * and the light one.
 *
 * The parts drawn with a pale body had all their letters in one dark grey, and
 * the names beside the body were lost on the dark canvas, 1.4 to 1. The
 * ATtiny85's were nearly white and were lost on the light one. A third fault
 * hid in both: a name across the edge of its body, half on each ground (the
 * contacts of the relay, the pins of the logic ICs) (2026-12-22).
 *
 * jsdom lays no text out, so a name takes the room it has in Arial, whose
 * widths Helvetica and Liberation Sans share.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const DRAWINGS = import.meta.glob(
  '../components/velxio-components/{Diode,OpAmp,FlipFlop,Power,Relay,LogicIC,Attiny85}Element*.ts',
);
const THEMES = ['dark', 'light'] as const;
type Theme = (typeof THEMES)[number];

const css = readFileSync(resolve(__dirname, '../tokens/colors.css'), 'utf8');

/** What a colour is in a theme: a variable of the page, or itself. */
function colour(said: string, theme: Theme): string {
  const name = /^var\(--([\w-]+)\)$/.exec(said)?.[1];
  if (!name) return said === 'white' ? '#ffffff' : said.replace(/^#(\w)(\w)(\w)$/, '#$1$1$2$2$3$3');
  const light = css.indexOf(":root[data-theme='light'],");
  const own = theme === 'light' ? css.slice(light) + css.slice(0, light) : css.slice(0, light);
  const value = new RegExp(`--${name}:\\s*([^;]+);`).exec(own)?.[1]?.trim();
  if (!value) throw new Error(`no --${name} in colors.css`);
  return colour(value, theme);
}

function luminance(hex: string): number {
  if (!/^#[0-9a-f]{6}$/i.test(hex)) throw new Error(`no colour this test can read: ${hex}`);
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

/** Arial, in thousandths of the letter's size. A word in bold is up to 4 % wider. */
const WIDTHS: Array<[string, number]> = [
  ['ABEKPSVXY', 667],
  ['CDHNRU', 722],
  ['FTZ', 611],
  ['GOQ', 778],
  ['M', 833],
  ['J', 500],
  ['I', 278],
  ['L0123456789', 556],
  ['+−', 584],
  ['-', 333],
  ['\u0304', 0],
];

function widthOf(said: string, mono: boolean, bold: boolean): number {
  if (mono) return said.length * 0.6;
  const wide = [...said].reduce((sum, c) => {
    const found = WIDTHS.find(([letters]) => letters.includes(c));
    if (!found) throw new Error(`no width for "${c}" of "${said}"`);
    return sum + found[1] / 1000;
  }, 0);
  return bold ? wide * 1.04 : wide;
}

type Point = [number, number];
interface Shape {
  /** The outline, closed for a filled shape; a lead is its two ends. */
  points: Point[];
  fill: string | null;
  /** Half the width of the line drawn along it. */
  half: number;
}
interface Name {
  part: string;
  said: string;
  fill: string;
  outline: string | null;
  box: { x0: number; y0: number; x1: number; y1: number };
}
interface Drawing {
  names: Name[];
  shapes: Shape[];
  /** Null when the svg shows what is drawn outside of it. */
  edge: { width: number; height: number } | null;
}

function readDrawing(part: string): Drawing {
  const el = document.createElement(part);
  document.body.append(el);
  const root = el.shadowRoot!;
  const svg = root.querySelector('svg')!;
  const style = root.querySelector('style')?.textContent ?? '';
  const shapes: Shape[] = [];
  const names: Name[] = [];
  for (const n of svg.querySelectorAll('rect, image, circle, polygon, line, text')) {
    const said = (a: string) => n.getAttribute(a);
    const num = (a: string) => Number(said(a) ?? 0);
    if (n.tagName === 'text') {
      const rules = (said('class') ?? '')
        .split(' ')
        .map((c) => new RegExp(`\\.${c}\\s*\\{([^}]*)\\}`).exec(style)?.[1])
        .join(';');
      const of = (prop: string) =>
        [...rules.matchAll(new RegExp(`${prop}:\\s*([^;]+);`, 'g'))].at(-1)?.[1];
      const font = said('font-family') ?? of('font') ?? '';
      const size = Number(said('font-size') ?? /([\d.]+)px/.exec(font)?.[1]);
      const text = n.textContent!.trim();
      const wide = widthOf(text, /monospace/.test(font), said('font-weight') === 'bold') * size;
      const anchor = said('text-anchor') ?? of('text-anchor') ?? 'start';
      const x0 = num('x') - (anchor === 'end' ? wide : anchor === 'middle' ? wide / 2 : 0);
      // Capitals and digits: 0.716 of the size above the line, nothing below it.
      const box = { x0, y0: num('y') - 0.716 * size, x1: x0 + wide, y1: num('y') };
      names.push({
        part,
        said: text,
        fill: said('fill') ?? of('fill')!,
        outline: said('stroke'),
        box,
      });
      continue;
    }
    let points: Point[];
    if (n.tagName === 'line') {
      points = [
        [num('x1'), num('y1')],
        [num('x2'), num('y2')],
      ];
    } else if (n.tagName === 'polygon') {
      points = said('points')!
        .trim()
        .split(/\s+/)
        .map((p) => p.split(',').map(Number) as Point);
      points.push(points[0]!);
    } else if (n.tagName === 'circle') {
      points = Array.from({ length: 33 }, (_, i): Point => {
        const turn = (i / 16) * Math.PI;
        return [num('cx') + num('r') * Math.cos(turn), num('cy') + num('r') * Math.sin(turn)];
      });
    } else {
      const [x0, y0, x1, y1] = [
        num('x'),
        num('y'),
        num('x') + num('width'),
        num('y') + num('height'),
      ];
      points = [
        [x0, y0],
        [x1, y0],
        [x1, y1],
        [x0, y1],
        [x0, y0],
      ];
    }
    const fill = n.tagName === 'image' ? 'a picture' : n.tagName === 'line' ? 'none' : said('fill');
    shapes.push({ points, fill: fill === 'none' ? null : fill, half: num('stroke-width') / 2 });
  }
  el.remove();
  return {
    names,
    shapes,
    edge: /svg\s*\{[^}]*overflow:\s*visible/.test(style)
      ? null
      : { width: Number(svg.getAttribute('width')), height: Number(svg.getAttribute('height')) },
  };
}

/** Whether a line of the drawing passes through the letters. */
function crosses({ points, half }: Shape, { box }: Name): boolean {
  for (let i = 1; i < points.length; i++) {
    const [[ax, ay], [bx, by]] = [points[i - 1]!, points[i]!];
    const steps = Math.ceil(Math.hypot(bx - ax, by - ay) * 4);
    for (let s = 0; s <= steps; s++) {
      const [x, y] = [ax + ((bx - ax) * s) / steps, ay + ((by - ay) * s) / steps];
      if (x > box.x0 - half && x < box.x1 + half && y > box.y0 - half && y < box.y1 + half)
        return true;
    }
  }
  return false;
}

/** The colour a name stands on, or null for the bare canvas. */
function groundOf({ box }: Name, shapes: Shape[]): string | null {
  const [x, y] = [(box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2];
  const under = shapes.filter(({ fill, points }) => {
    let inside = false;
    for (let i = 1; fill && i < points.length; i++) {
      const [[ax, ay], [bx, by]] = [points[i - 1]!, points[i]!];
      if (ay > y !== by > y && x < ax + ((bx - ax) * (y - ay)) / (by - ay)) inside = !inside;
    }
    return inside;
  });
  return under.at(-1)?.fill ?? null;
}

const CANVAS = 'var(--color-canvas-bg)';
const drawings: Drawing[] = [];
const told = ({ part, said }: Name) => `${part} ${said}`;

beforeAll(async () => {
  const define = customElements.define.bind(customElements);
  const parts: string[] = [];
  vi.spyOn(customElements, 'define').mockImplementation((tag, cls, options) => {
    parts.push(tag);
    define(tag, cls, options);
  });
  for (const load of Object.values(DRAWINGS)) await load();
  drawings.push(...parts.map(readDrawing));
});

describe('the names of the parts drawn as a symbol', () => {
  it('are read from the drawings', () => {
    expect(drawings.length).toBeGreaterThanOrEqual(35);
    for (const { names } of drawings) expect(names.length).toBeGreaterThan(0);
  });

  it('stand whole on the body or whole beside it, clear of every line', () => {
    const cut = drawings.flatMap(({ names, shapes, edge }) =>
      names
        // A lone sign fills a cross of its box, not the box.
        .filter(({ said }) => !/^[+−]$/.test(said))
        .filter(
          (name) =>
            (edge &&
              (name.box.x0 < 0 ||
                name.box.y0 < 0 ||
                name.box.x1 > edge.width ||
                name.box.y1 > edge.height)) ||
            shapes.some((shape) => crosses(shape, name)),
        )
        .map(told),
    );
    expect(cut).toEqual([]);
  });

  it.each(THEMES)('can be read in the %s theme', (theme) => {
    const lost = drawings.flatMap(({ names, shapes }) =>
      names
        .map((name) => ({ name, on: colour(groundOf(name, shapes) ?? CANVAS, theme) }))
        .map(({ name, on }) => ({ name, ratio: contrast(colour(name.fill, theme), on) }))
        .filter(({ ratio }) => ratio < 4.5)
        .map(({ name, ratio }) => `${told(name)}: ${ratio.toFixed(1)}`),
    );
    expect(lost).toEqual([]);
  });

  // A breadboard is pale in both themes, so the letters of the dark canvas
  // would vanish on it: they carry a rim of the canvas's own colour.
  it('keep their rim where the part can sit on a breadboard', () => {
    const bare = drawings.flatMap(({ names, shapes, edge }) =>
      names.filter((name) => edge && !groundOf(name, shapes) && name.outline !== CANVAS).map(told),
    );
    expect(bare).toEqual([]);
  });
});
