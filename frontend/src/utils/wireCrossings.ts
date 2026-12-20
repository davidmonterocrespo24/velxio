/**
 * Where a wire passes under another one. The layer draws the wires in order, so
 * of two that cross the later one is on top; the one below leaves a gap there,
 * as in a schematic, and nobody takes the crossing for a joint.
 *
 * The gap is in the wire's own dashes. Painting over it in the canvas's colour
 * would leave a mark on the board or breadboard under it, and erase a third
 * wire that runs close by.
 *
 * Only where one wire passes alone over plain line. Under a bundle the gaps
 * would run together and the wire below vanish for its whole width: there, as
 * beside a bend, the border of the wires on top tells them apart. And a wire
 * that ends on another (both on one pin, a tee) is whole, for they do meet.
 */
import type { Wire } from '../types/wire';
import { bendRadius, drawnPoints } from './wireUtils';

/** Half the gap, measured from the middle of the wire on top (5 px wide). */
const HALF_GAP = 4.5;
/** Plain line a gap needs on each side, past the bend, on the wire below. */
const PLAIN = 4;
/** Two crossings closer than this on one wire are a bundle. */
const APART = 24;
/** A wire that reaches no further than this past the other one ends on it. */
const PAST = 5;
/** Length of a bend of radius 1: a quadratic curve between two unit legs at a right angle. */
const BEND = (Math.SQRT2 + Math.asinh(1)) / Math.SQRT2;

/** A straight piece of a wire between two corners. */
interface Run {
  wire: number;
  /** The fixed coordinate: y of a horizontal run, x of a vertical one. */
  at: number;
  from: number;
  to: number;
  /** Distance along the drawn wire at a coordinate of this run. */
  along: (v: number) => number;
  /** Whether a gap at that coordinate stays clear of the ends and the bends. */
  plain: (v: number) => boolean;
}

/** A crossing, on the wire below. */
interface Place {
  at: number;
  plain: boolean;
}

/** By wire id, the `stroke-dasharray` of each wire that passes under others.
 *  `skip` is a wire being dragged: its path on screen is not the stored one. */
export function wireGaps(wires: Wire[], skip?: string): Map<string, string> {
  const across: Run[] = [];
  const down: Run[] = [];
  const total: number[] = [];
  wires.forEach((wire, i) => {
    if (wire.bb || wire.id === skip) return;
    const p = drawnPoints(wire.start, wire.waypoints, wire.end);
    let done = 0;
    for (let j = 1; j < p.length; j++) {
      const [a, b] = [p[j - 1], p[j]];
      const flat = a.y === b.y;
      if (!flat && a.x !== b.x) {
        // An old wire can be drawn with a slanted piece, which these sums do
        // not measure: it is whole, though it still passes over others.
        done = NaN;
        continue;
      }
      const [from, to] = flat ? [a.x, b.x] : [a.y, b.y];
      // Each bend takes its radius from the two runs it joins.
      const before = j > 1 ? bendRadius(p[j - 2], a, b) : 0;
      const after = j < p.length - 1 ? bendRadius(a, b, p[j + 1]) : 0;
      const start = done;
      (flat ? across : down).push({
        wire: i,
        at: flat ? a.y : a.x,
        from: Math.min(from, to),
        to: Math.max(from, to),
        along: (v) => start + Math.abs(v - from) - before,
        plain: (v) =>
          Math.abs(v - from) - before >= HALF_GAP + PLAIN &&
          Math.abs(to - v) - after >= HALF_GAP + PLAIN,
      });
      done += Math.abs(to - from) - before - after + after * BEND;
    }
    total[i] = done;
  });

  // Sorted, so that each horizontal run looks only at the vertical ones within
  // its width: this runs again at every step of a drag.
  down.sort((a, b) => a.at - b.at);
  const under = new Map<number, Place[]>();
  for (const h of across) {
    for (let k = firstAfter(down, h.from); k < down.length && down[k].at < h.to; k++) {
      const v = down[k];
      // Asked as what must hold, so that a wire with no place yet (NaN) crosses nothing.
      if (!(h.at > v.from && h.at < v.to) || h.wire === v.wire) continue;
      const hBelow = h.wire < v.wire;
      const below = hBelow ? h : v;
      const top = hBelow ? v : h;
      const there = below.at;
      if (Number.isNaN(total[below.wire])) continue;
      if (!(there - top.from >= PAST && top.to - there >= PAST)) continue;
      const place = { at: below.along(top.at), plain: below.plain(top.at) };
      const list = under.get(below.wire);
      if (list) list.push(place);
      else under.set(below.wire, [place]);
    }
  }
  const gaps = new Map<string, string>();
  for (const [i, places] of under) {
    const alone = places
      .sort((a, b) => a.at - b.at)
      .filter(
        (p, j) =>
          p.plain &&
          (j === 0 || p.at - places[j - 1].at >= APART) &&
          (j === places.length - 1 || places[j + 1].at - p.at >= APART),
      );
    if (alone.length)
      gaps.set(
        wires[i].id,
        dashes(
          alone.map((p) => p.at),
          total[i],
        ),
      );
  }
  return gaps;
}

/** The first of the sorted runs that lies past `v`. */
function firstAfter(runs: Run[], v: number): number {
  let lo = 0;
  let hi = runs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (runs[mid].at > v) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Line and gap lengths in turn. An even count, since an odd one would be
 *  repeated with lines and gaps swapped. */
function dashes(places: number[], total: number): string {
  const out: number[] = [];
  let at = 0;
  for (const place of places) {
    out.push(place - HALF_GAP - at, 2 * HALF_GAP);
    at = place + HALF_GAP;
  }
  out.push(total - at + 1, 0);
  return out.map((v) => Math.round(v * 100) / 100).join(' ');
}
