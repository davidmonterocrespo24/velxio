/**
 * The border of a wire (utils/wireEdge.ts): a darker shade of its colour, so a
 * wire reads on both canvases. It was the canvas's own colour before: GND, the
 * most used colour of the gallery, is black and could not be seen on the dark
 * canvas, and on the light one every wire wore a white border.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { wireEdge } from '../utils/wireEdge';
import { WIRE_JUMPER_PALETTE, WIRE_KEY_COLORS } from '../utils/wireUtils';
import { WIRE_COLORS } from '../utils/wireColors';

const css = readFileSync(join(__dirname, '../tokens/colors.css'), 'utf8');
const [DARK, LIGHT] = [...css.matchAll(/--wb-1:\s*(#[0-9a-f]{6})/gi)].map((m) => m[1]);

const rgb = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
const lum = (c: string) => {
  const [r, g, b] = rgb(c).map((v) =>
    v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) =>
  (Math.max(lum(a), lum(b)) + 0.05) / (Math.min(lum(a), lum(b)) + 0.05);
const edge = (c: string, bed: string) => wireEdge(c, bed, 'FALLBACK');

const EVERY = [
  ...new Set(
    [...Object.values(WIRE_KEY_COLORS), ...WIRE_JUMPER_PALETTE, ...Object.values(WIRE_COLORS)].map(
      (c) => c.toLowerCase(),
    ),
  ),
];

describe('wireEdge', () => {
  it('reads the two canvases from the tokens', () => {
    expect(lum(DARK)).toBeLessThan(0.05);
    expect(lum(LIGHT)).toBeGreaterThan(0.7);
  });

  it("is the wire's colour, darker", () => {
    for (const bed of [DARK, LIGHT]) {
      expect(edge('#ff0000', bed)).toBe('#8c0000');
      expect(edge('#ffd700', bed)).toBe('#8c7600');
    }
    expect(edge('#0000cc', LIGHT)).toBe('#000070');
    expect(edge('#ffffff', LIGHT), 'a white wire on the light canvas').toBe('#8c8c8c');
  });

  it.each([
    ['dark', DARK],
    ['light', LIGHT],
  ])('no wire a person can pick is lost on the %s canvas', (_name, bed) => {
    for (const color of EVERY) {
      const seen = Math.max(contrast(color, bed), contrast(edge(color, bed), bed));
      expect(seen, `${color} with ${edge(color, bed)}`).toBeGreaterThanOrEqual(2);
      expect(
        contrast(color, edge(color, bed)),
        `${color} against its border`,
      ).toBeGreaterThanOrEqual(1.15);
    }
  });

  it('lights up the border of a wire as dark as the canvas, and only there', () => {
    expect(contrast(edge('#000000', DARK), DARK)).toBeGreaterThanOrEqual(3.2);
    expect(contrast(edge('#0000cc', DARK), DARK)).toBeGreaterThanOrEqual(3.2);
    expect(lum(edge('#0000cc', DARK))).toBeGreaterThan(lum('#0000cc'));
    expect(lum(edge('#0000cc', LIGHT))).toBeLessThan(lum('#0000cc'));
  });

  it('tells two black wires apart where they cross on the light canvas', () => {
    expect(contrast(edge('#000000', LIGHT), '#000000')).toBeGreaterThanOrEqual(2.6);
  });

  it('reads the names and the short forms projects carry', () => {
    expect(edge('black', DARK)).toBe(edge('#000000', DARK));
    expect(edge('RED', LIGHT)).toBe(edge('#f00', LIGHT));
    expect(edge('#ff0000ff', LIGHT)).toBe(edge('#ff0000', LIGHT));
  });

  it('falls back for a colour it cannot read', () => {
    for (const c of ['', 'rgb(1,2,3)', '#12', 'notacolour']) expect(edge(c, DARK)).toBe('FALLBACK');
  });
});
