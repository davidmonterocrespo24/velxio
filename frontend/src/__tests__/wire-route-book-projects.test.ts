/**
 * Auto-routed wires on the book's projects, on the geometry the app draws
 * them with (part boxes and every pin, measured in the running app and kept
 * in fixtures/book-route-geometry.json). The test replays the store's
 * re-route pass: each wire is routed in order against the parts and the
 * wires routed before it, with the other pins of the parts at its ends kept
 * clear (endpointKeepOut, as the store passes them).
 *
 * - velxio/velxio-prod#297: when the escape corridors of the parts at a
 *   wire's ends walled its pin in, A* found no path and the wire fell back
 *   to the direct elbow, straight across other parts: a meter's face, an
 *   OLED, the inside of an op-amp over its V- pin.
 * - velxio/velxio-prod#292: a wire leaving a pin inside a part (a supply's
 *   GND under its SIG) left by the nearest edge, over the part's other pins
 *   and their labels.
 * - velxio/velxio-prod#293: a wire ran along the body of a part at its own
 *   end, or inside a meter's frame, beyond the way out of its pin.
 */
import { describe, it, expect } from 'vitest';
import geometry from './fixtures/book-route-geometry.json';
import {
  routeAroundObstacles,
  collectWireSegments,
  endpointKeepOut,
  type ObstacleRect,
} from '../utils/wireAutoRoute';
import { previewElbow, normalizeWireWaypoints, expandOrthogonalPoints } from '../utils/wireUtils';

interface Pt { x: number; y: number }
interface Rect extends ObstacleRect { id: string; pins: Array<Pt & { name: string }> }
interface End extends Pt { componentId: string; pinName: string }
interface Wire { id: string; autoRouted: boolean; start: End; end: End }
interface Project { rects: Rect[]; wires: Wire[] }

const projects = geometry as unknown as Record<string, Project>;

/** The store's pass: route each auto-routed wire in order. */
function routeAll(p: Project): Array<Wire & { pts: Pt[] }> {
  const rects = p.rects.map(({ x, y, w, h }) => ({ x, y, w, h }));
  const pinsOf = (id: string) => p.rects.find((r) => r.id === id)?.pins ?? [];
  const done: Array<Wire & { waypoints: Pt[] }> = [];
  for (const w of p.wires) {
    const routed = routeAroundObstacles(w.start, w.end, rects, collectWireSegments(done), {
      keepOut: endpointKeepOut([...pinsOf(w.start.componentId), ...pinsOf(w.end.componentId)], w.start, w.end),
      endParts: p.rects
        .map((r, i) => ({ r, rect: rects[i]! }))
        .filter(({ r }) => r.id === w.start.componentId || r.id === w.end.componentId)
        .map(({ rect }) => rect),
    });
    const elbow = routed === null ? previewElbow(w.start, w.end.x, w.end.y) : null;
    done.push({ ...w, waypoints: normalizeWireWaypoints(w.start, routed ?? (elbow ? [elbow] : []), w.end) });
  }
  return done.map((w) => ({ ...w, pts: expandOrthogonalPoints([w.start, ...w.waypoints, w.end]) }));
}

function segHitsBox(a: Pt, b: Pt, r: ObstacleRect): boolean {
  if (a.y === b.y) return a.y > r.y && a.y < r.y + r.h && Math.max(a.x, b.x) > r.x && Math.min(a.x, b.x) < r.x + r.w;
  if (a.x === b.x) return a.x > r.x && a.x < r.x + r.w && Math.max(a.y, b.y) > r.y && Math.min(a.y, b.y) < r.y + r.h;
  return false;
}

/** Length of the polyline inside a box. */
function lengthInside(pts: Pt[], r: ObstacleRect): number {
  let len = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    if (a.y === b.y && a.y > r.y && a.y < r.y + r.h) {
      len += Math.max(0, Math.min(Math.max(a.x, b.x), r.x + r.w) - Math.max(Math.min(a.x, b.x), r.x));
    } else if (a.x === b.x && a.x > r.x && a.x < r.x + r.w) {
      len += Math.max(0, Math.min(Math.max(a.y, b.y), r.y + r.h) - Math.max(Math.min(a.y, b.y), r.y));
    }
  }
  return len;
}

function distToSeg(p: Pt, a: Pt, b: Pt): number {
  const cx = Math.max(Math.min(a.x, b.x), Math.min(Math.max(a.x, b.x), p.x));
  const cy = Math.max(Math.min(a.y, b.y), Math.min(Math.max(a.y, b.y), p.y));
  return Math.hypot(p.x - cx, p.y - cy);
}

/** How far a pin is from leaving a box, 0 when it is outside it. */
function wayOut(p: Pt, r: ObstacleRect): number {
  return Math.max(0, Math.min(p.x - r.x, r.x + r.w - p.x, p.y - r.y, r.y + r.h - p.y));
}

/** A wire may run inside a box a pin of it is in as far as it takes to leave
 *  it, twice over, and some slack for the corner it turns there. */
const insideAllowance = (out: number) => out * 2 + 24;

const routedProjects = Object.fromEntries(Object.entries(projects).map(([k, p]) => [k, routeAll(p)]));

describe('no wire crosses a part at neither of its ends (#297)', () => {
  for (const [name, p] of Object.entries(projects)) {
    it(name, () => {
      const bad: string[] = [];
      for (const w of routedProjects[name]!) {
        const ends = new Set([w.start.componentId, w.end.componentId]);
        for (const r of p.rects) {
          if (ends.has(r.id)) continue;
          // The book places some pins on another part's drawing (a meter's
          // terminal over a capacitor): the wire has to leave it, and only
          // that far is allowed.
          const outs = [w.start, w.end].filter((e) => wayOut(e, r) > 0).map((e) => wayOut(e, r));
          if (outs.length > 0) {
            const inside = lengthInside(w.pts, r);
            if (inside > outs.reduce((a, o) => a + insideAllowance(o), 0)) bad.push(`${w.id} runs ${Math.round(inside)} px inside ${r.id}`);
            continue;
          }
          for (let i = 1; i < w.pts.length; i++) {
            if (segHitsBox(w.pts[i - 1]!, w.pts[i]!, r)) {
              bad.push(`${w.id} over ${r.id}`);
              break;
            }
          }
        }
      }
      expect(bad).toEqual([]);
    });
  }
});

describe('no wire runs over another pin of the parts at its ends (#292)', () => {
  for (const [name, p] of Object.entries(projects)) {
    it(name, () => {
      const bad: string[] = [];
      for (const w of routedProjects[name]!) {
        for (const id of new Set([w.start.componentId, w.end.componentId])) {
          const part = p.rects.find((r) => r.id === id);
          for (const pin of part?.pins ?? []) {
            if (Math.hypot(pin.x - w.start.x, pin.y - w.start.y) < 1 || Math.hypot(pin.x - w.end.x, pin.y - w.end.y) < 1) continue;
            for (let i = 1; i < w.pts.length; i++) {
              if (distToSeg(pin, w.pts[i - 1]!, w.pts[i]!) < 4) {
                bad.push(`${w.id} over ${id}:${pin.name}`);
                break;
              }
            }
          }
        }
      }
      expect(bad).toEqual([]);
    });
  }
});

describe('a wire leaves the part at its end by the way out of its pin (#293)', () => {
  for (const [name, p] of Object.entries(projects)) {
    it(name, () => {
      const bad: string[] = [];
      for (const w of routedProjects[name]!) {
        for (const end of [w.start, w.end]) {
          const part = p.rects.find((r) => r.id === end.componentId);
          if (!part) continue;
          // The shortest way out of the box from this pin, and some slack for
          // a pin that sits on the box's edge.
          const out = Math.min(end.x - part.x, part.x + part.w - end.x, end.y - part.y, part.y + part.h - end.y);
          const other = end === w.start ? w.end : w.start;
          // A wire between two pins of the same part may cross it, and so
          // may one whose other pin is on this part's drawing too (the book
          // seats a resistor on a module's board).
          if (other.componentId === end.componentId || wayOut(other, part) > 0) continue;
          const inside = lengthInside(w.pts, part);
          if (inside > insideAllowance(Math.max(0, out))) bad.push(`${w.id} runs ${Math.round(inside)} px inside ${part.id} (way out ${Math.round(out)})`);
        }
      }
      expect(bad).toEqual([]);
    });
  }
});
