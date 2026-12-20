/** How WireRenderer uses the border of utils/wireEdge.ts, as drawn. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Wire } from '../types/wire';

vi.mock('../lib/theme', () => ({
  cssVar: (name: string) =>
    ({ '--color-canvas-bg': '#1a1a1a', '--color-wire-marker': '#ffffff' })[name] ?? '#00f00f',
}));
const { WireRenderer } = await import('../components/simulator/WireRenderer');

const wire = (color: string, more: Partial<Wire> = {}) =>
  ({
    id: 'w',
    color,
    waypoints: [],
    start: { componentId: 'a', pinName: '1', x: 0, y: 0 },
    end: { componentId: 'b', pinName: '1', x: 90, y: 40 },
    ...more,
  }) as unknown as Wire;
const draw = (w: Wire, state: { isSelected?: boolean; isHovered?: boolean; gaps?: string } = {}) =>
  renderToStaticMarkup(
    createElement(
      'svg',
      null,
      createElement(WireRenderer, { wire: w, isSelected: false, isHovered: false, ...state }),
    ),
  );
const paths = (html: string) =>
  [...html.matchAll(/<path[^>]*stroke="([^"]+)" stroke-width="([^"]+)"/g)].map(
    (m) => [m[1], Number(m[2])] as const,
  );

describe('WireRenderer', () => {
  it('draws the wire over a border of its own colour, darker and wider', () => {
    expect(paths(draw(wire('#ff0000')))).toEqual([
      ['#8c0000', 5],
      ['#ff0000', 3],
    ]);
  });

  it('gives a black wire on the dark canvas a border that can be seen', () => {
    const [[edge]] = paths(draw(wire('#000000')));
    expect(parseInt(edge.slice(1, 3), 16)).toBeGreaterThan(0x60);
  });

  it('keeps the wire on top of the hover glow, and grows it when selected', () => {
    expect(paths(draw(wire('#ff0000'), { isHovered: true })).map(([c]) => c)).toEqual([
      '#ffffff',
      '#8c0000',
      '#ff0000',
    ]);
    const [border, body] = paths(draw(wire('#ff0000'), { isSelected: true }));
    expect(border[1]).toBeGreaterThan(5);
    expect(body[1]).toBeGreaterThan(3);
  });

  it('leaves its gaps in the border and in the wire, with flat ends', () => {
    const html = draw(wire('#ff0000'), { gaps: '35 10 56 0' });
    expect(html.match(/stroke-dasharray="35 10 56 0" stroke-linecap="butt"/g)).toHaveLength(2);
    expect(draw(wire('#ff0000'))).not.toContain('dasharray');
  });

  it('draws a wire that has no colour, from an old project', () => {
    expect(paths(draw(wire(undefined as unknown as string)))[0]).toEqual(['#00f00f', 5]);
  });

  it('says which wire each group is, for the tools that count them', () => {
    expect(draw(wire('#ff0000')).match(/data-wire-id="w"/g)).toHaveLength(1);
  });

  it('draws nothing for a part seated in a breadboard', () => {
    expect(draw(wire('#ff0000', { bb: true } as Partial<Wire>))).toBe('<svg></svg>');
  });
});
