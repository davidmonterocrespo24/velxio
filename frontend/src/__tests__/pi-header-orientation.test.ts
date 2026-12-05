// @vitest-environment jsdom
/**
 * Issue #427: the 40-pin header of every Raspberry Pi was mirrored.
 *
 * Every Pi art is drawn with the header along the top edge, the way the
 * official board diagrams show it. On the real board the EVEN pins (5V, 5V,
 * GND, GPIO14...) run along the board edge and the ODD pins (3V3, GPIO2...)
 * sit on the inner row, with pin 1 at the left. The canvas had them the other
 * way round on all six boards, so the hover, the pin list and every wire put
 * 5V where 3V3 is. On top of that the Pi 3 pins sat two columns to the left
 * of the drawn pads (the first two on the mounting hole), the Pi 5 pitch was
 * short so the right half drifted off its pads, and the footprint of the
 * Zero, 1, 2 and 3 was still the 250 x 160 of the first placeholder, so the
 * selection outline and the click area covered part of the picture.
 *
 * Each board is mounted the way BoardOnCanvas mounts it and its pinInfo, the
 * same one the wires and the hover read, is checked against:
 *   - the orientation of the real header,
 *   - the pads of the art: parsed from the SVG for the three boards Velxio
 *     drew itself, and for the other three the pad centres of the first and
 *     last column measured on the art rendered in Chromium,
 *   - the drawn size, against boardSize().
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { createElement, act, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { RaspberryPiZero } from '../components/velxio-components/RaspberryPiZero';
import { RaspberryPi1 } from '../components/velxio-components/RaspberryPi1';
import { RaspberryPi2 } from '../components/velxio-components/RaspberryPi2';
import { RaspberryPi3 } from '../components/velxio-components/RaspberryPi3';
import '../components/velxio-components/RaspberryPi4Element';
import '../components/velxio-components/RaspberryPi5Element';
import { boardSize } from '../utils/boardGeometry';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Pin {
  name: string;
  x: number;
  y: number;
}
interface Drawn {
  pins: Pin[];
  w: number;
  h: number;
}

const WRAPPERS: Record<string, ComponentType<{ id?: string }>> = {
  'raspberry-pi-zero': RaspberryPiZero,
  'raspberry-pi-1': RaspberryPi1,
  'raspberry-pi-2': RaspberryPi2,
  'raspberry-pi-3': RaspberryPi3,
};
const ELEMENTS: Record<string, string> = {
  'raspberry-pi-4': 'velxio-raspberry-pi-4',
  'raspberry-pi-5': 'velxio-raspberry-pi-5',
};
const KINDS = [...Object.keys(WRAPPERS), ...Object.keys(ELEMENTS)];

async function mountWrapper(C: ComponentType<{ id?: string }>): Promise<Drawn> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(createElement(C, { id: 'pi' }));
  });
  const img = host.querySelector('img') as HTMLImageElement & { pinInfo?: Pin[] };
  const drawn = {
    pins: [...(img.pinInfo ?? [])],
    w: parseFloat(img.style.width),
    h: parseFloat(img.style.height),
  };
  await act(async () => root.unmount());
  host.remove();
  return drawn;
}

function mountElement(tag: string): Drawn {
  const el = document.createElement(tag) as HTMLElement & { pinInfo?: Pin[] };
  document.body.appendChild(el);
  const css = el.shadowRoot!.innerHTML;
  const drawn = {
    pins: [...(el.pinInfo ?? [])],
    w: Number(/width:\s*([\d.]+)px/.exec(css)![1]),
    h: Number(/height:\s*([\d.]+)px/.exec(css)![1]),
  };
  el.remove();
  return drawn;
}

const drawn = new Map<string, Drawn>();
beforeAll(async () => {
  for (const [kind, C] of Object.entries(WRAPPERS)) drawn.set(kind, await mountWrapper(C));
  for (const [kind, tag] of Object.entries(ELEMENTS)) drawn.set(kind, mountElement(tag));
});

function first(pins: Pin[], name: string): Pin {
  const p = pins.find((q) => q.name === name);
  if (!p) throw new Error(`no pin ${name}`);
  return p;
}

/** The 20 column x positions and the 2 row y positions, sorted. */
function grid(pins: Pin[]): { xs: number[]; ys: number[] } {
  const uniq = (v: number[]) =>
    [...v].sort((a, b) => a - b).filter((x, i, a) => i === 0 || x - a[i - 1] > 0.01);
  return { xs: uniq(pins.map((p) => p.x)), ys: uniq(pins.map((p) => p.y)) };
}

describe('Raspberry Pi 40-pin header (#427)', () => {
  it.each(KINDS)('%s: 40 pins on a 2 x 20 grid', (kind) => {
    const { pins } = drawn.get(kind)!;
    expect(pins).toHaveLength(40);
    const { xs, ys } = grid(pins);
    expect(xs).toHaveLength(20);
    expect(ys).toHaveLength(2);
  });

  it.each(KINDS)('%s: 5V and the even pins on the board edge, 3V3 and the odd pins inside, pin 1 at the left', (kind) => {
    const { pins } = drawn.get(kind)!;
    const { xs, ys } = grid(pins);
    const [edgeY, innerY] = ys; // header along the top edge: the edge row is the upper one
    const pin1 = first(pins, '3V3');
    const pin2 = first(pins, '5V');
    expect(pin1.x).toBeCloseTo(xs[0], 3);
    expect(pin2.x).toBeCloseTo(xs[0], 3);
    expect(pin1.y).toBeCloseTo(innerY, 3);
    expect(pin2.y).toBeCloseTo(edgeY, 3);
    // Unique names further along both rows.
    expect(first(pins, 'GPIO2').y).toBeCloseTo(innerY, 3); // pin 3
    expect(first(pins, 'GPIO14')).toMatchObject({ x: xs[3], y: edgeY }); // pin 8
    expect(first(pins, 'GPIO26')).toMatchObject({ x: xs[18], y: innerY }); // pin 37
    expect(first(pins, 'GPIO21')).toMatchObject({ x: xs[19], y: edgeY }); // pin 40
  });

  it.each(KINDS)('%s: the footprint is the size the board is drawn at, and holds every pin', (kind) => {
    const { pins, w, h } = drawn.get(kind)!;
    const size = boardSize(kind);
    expect(size.w).toBeCloseTo(w, 0);
    expect(size.h).toBeCloseTo(h, 0);
    for (const p of pins) {
      expect(p.x).toBeGreaterThan(0);
      expect(p.x).toBeLessThan(size.w);
      expect(p.y).toBeGreaterThan(0);
      expect(p.y).toBeLessThan(size.h);
    }
  });

  // The three boards Velxio drew itself: the pads are in the SVG.
  it.each([
    ['raspberry-pi-zero', 'Raspberry_Pi_Zero_illustration.svg', /<circle cx="([\d.]+)" cy="([\d.]+)" r="5\.2" fill="#c7b99a"\/>/g, 0],
    ['raspberry-pi-1', 'Raspberry_Pi_1_illustration.svg', /<rect x="([\d.]+)" y="([\d.]+)" width="7\.2" height="7\.2" fill="#90814e"\/>/g, 3.6],
    ['raspberry-pi-2', 'Raspberry_Pi_2_illustration.svg', /<rect x="([\d.]+)" y="([\d.]+)" width="7\.2" height="7\.2" fill="#90814e"\/>/g, 3.6],
  ] as const)('%s: every pin tip sits on a drawn pad', (kind, file, padRe, half) => {
    const svg = readFileSync(resolve(__dirname, '../assets', file), 'utf8');
    const vbW = Number(/viewBox="0 0 ([\d.]+) [\d.]+"/.exec(svg)![1]);
    const { pins, w } = drawn.get(kind)!;
    const s = w / vbW;
    const pads = [...svg.matchAll(padRe)].map((m) => ({ x: (Number(m[1]) + half) * s, y: (Number(m[2]) + half) * s }));
    expect(pads).toHaveLength(40);
    for (const p of pins) {
      const d = Math.min(...pads.map((q) => Math.hypot(q.x - p.x, q.y - p.y)));
      expect(d, `${kind} ${p.name} at (${p.x.toFixed(1)}, ${p.y.toFixed(1)})`).toBeLessThan(0.5);
    }
  });

  // Bitmap / third-party art: pad centres of the first and last column and of
  // the two rows, measured on the art rendered in Chromium (CSS px of the
  // drawn board), so a pin tip has to land within 1 px of its pad.
  it.each([
    ['raspberry-pi-3', { x1: 35.8, x20: 204.8, edge: 6.35, inner: 15.23 }],
    ['raspberry-pi-4', { x1: 107.45 * (330 / 925), x20: 596.86 * (330 / 925), edge: 25.89 * (330 / 925), inner: 50.5 * (330 / 925) }],
    ['raspberry-pi-5', { x1: 97.75 * (330 / 1024), x20: 659.9 * (330 / 1024), edge: 28.83 * (330 / 1024), inner: 58.26 * (330 / 1024) }],
  ] as const)('%s: every pin tip sits on its pad in the art', (kind, m) => {
    const { pins } = drawn.get(kind)!;
    const { xs, ys } = grid(pins);
    const pitch = (m.x20 - m.x1) / 19;
    xs.forEach((x, col) => expect(Math.abs(x - (m.x1 + col * pitch)), `${kind} column ${col + 1}`).toBeLessThan(1));
    expect(Math.abs(ys[0] - m.edge)).toBeLessThan(1);
    expect(Math.abs(ys[1] - m.inner)).toBeLessThan(1);
  });
});
