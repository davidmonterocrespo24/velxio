/**
 * Wire auto-routing: find an orthogonal route from pin to pin that avoids
 * crossing other components AND avoids riding on top of existing wires.
 *
 * This runs only for SYSTEM-owned wire shapes (`autoRouted` wires): first
 * pin-to-pin creation, agent-created wires, and the post-move re-route
 * pass. Manual edits are never re-routed — dragging a segment clears the
 * flag and the wire goes exactly where the user puts it.
 *
 * Algorithm: A* over the compressed orthogonal grid spanned by the pin
 * coordinates, the inflated obstacle edges, and "corridor" lines offset
 * SEPARATION px to each side of existing wire segments (so the router has
 * lanes to run BESIDE a wire instead of on it). Costs are soft where the
 * physics is soft:
 *
 *   - component bodies       -> hard blocked (never cross)
 *   - parallel run over a wire -> heavy cost per px (the ugly case)
 *   - perpendicular crossing  -> small fixed cost (often unavoidable)
 *   - each 90-degree bend     -> medium cost (straighter routes win)
 *
 * A crossing must stay possible: dense boards would otherwise become
 * unroutable and everything degrades to the default elbow. Wires that
 * share an endpoint with the route are exempt from wire costs entirely —
 * two wires meeting on one pin necessarily touch there.
 */

import { expandOrthogonalPoints, previewElbow, simplifyOrthogonalPath } from './wireUtils';

export interface ObstacleRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Point {
  x: number;
  y: number;
}

/** An axis-aligned piece of an existing wire's rendered polyline. */
export interface WireSegment {
  a: Point;
  b: Point;
}

/** Clearance kept between a routed wire and component bounding boxes. */
export const ROUTE_MARGIN = 8;

/** Extra path cost per 90-degree bend, in world px. */
const BEND_PENALTY = 40;

/** Lane spacing beside existing wires — also the distance under which a
 * parallel run counts as "riding on" a wire. Slightly wider than the
 * rendered stroke + outline (~6px) so side-by-side wires stay legible. */
export const WIRE_SEPARATION = 8;

/** Cost per px of running parallel on top of / hugging an existing wire.
 * Calibrated against BEND_PENALTY: dodging sideways costs 2 bends (~80)
 * plus ~2*SEPARATION of extra length, so any overlap longer than ~50px
 * prefers the detour. */
const OVERLAP_PENALTY_PER_PX = 2;

/** Fixed cost for crossing an existing wire perpendicularly. Small on
 * purpose: crossings are often unavoidable and are visually fine. */
const CROSS_PENALTY = 12;

/** Only wires within this margin of the route's bounding box participate,
 * both as costs and as corridor coordinates — keeps the grid tiny on
 * wire-dense canvases. */
const WIRE_WINDOW_MARGIN = 120;

/** Hard cap on grid size, beyond which routing silently degrades to the
 * direct elbow. Far above any realistic canvas. */
const MAX_COORDS_PER_AXIS = 256;

/** Hard cap on A* work per wire (heap pops). A wire whose pin is walled in
 * has no route at all, and A* then visits every state of the grid (up to
 * 256 x 256 x 3), each step pricing every nearby wire: seconds per wire,
 * minutes on a dense canvas, with the tab frozen. A real route on a busy
 * canvas needs a few thousand pops; past the cap the wire takes the direct
 * elbow, exactly as when the grid is too large. */
const MAX_EXPANSIONS = 50_000;

/** A* work across every try one wire makes (escape directions, then the
 *  parts at its ends dropped): a walled-in try ends within a few hundred
 *  pops, and the worst wire stays bounded. */
const MAX_EXPANSIONS_PER_WIRE = 3 * MAX_EXPANSIONS;

/** Half the side of the box kept clear around another pin of a part at the
 *  wire's ends: the wire keeps off the pin and the label beside it
 *  (velxio/velxio-prod#292). Small enough that a wire leaving a header pin
 *  passes between its neighbours at 2.54 mm. */
const PIN_KEEPOUT = 5;

/** Cost per px a route runs inside the drawing of a part a pin of it is
 *  in, beyond the shortest way out of it, when the router compares ways out
 *  of the pins: a corridor is free to A*, so the cheapest way to a far pin
 *  was straight through the part (velxio/velxio-prod#293). */
const INSIDE_PENALTY_PER_PX = 4;

/** Options of routeAroundObstacles. */
export interface RouteOptions {
  /**
   * The other pins of the parts at the wire's two ends (endpointKeepOut):
   * the route keeps a small box around each clear, and leaves its pin by a
   * side that does not run over one of them (velxio/velxio-prod#292).
   */
  keepOut?: Point[];
  /**
   * The boxes of the parts at the wire's two ends, as given in `rawRects`.
   * A pin is carved out of its own part's box at the full margin; another
   * part that only takes the pin in with its margin, not its drawing, has
   * that margin cut to leave the pin outside. Carving that part's box as
   * well opened a corridor straight across its drawing
   * (velxio/velxio-prod#297).
   */
  endParts?: ObstacleRect[];
}

function inflate(r: ObstacleRect, m: number): ObstacleRect {
  return { x: r.x - m, y: r.y - m, w: r.w + 2 * m, h: r.h + 2 * m };
}

function rectContains(r: ObstacleRect, p: Point): boolean {
  return p.x > r.x && p.x < r.x + r.w && p.y > r.y && p.y < r.y + r.h;
}

/**
 * A rect that contains an endpoint cannot be blocked whole (the wire must
 * leave the pin) — but dropping it entirely let routes cross the WHOLE
 * body. Seen live: strips under a seated 4-digit display start inside its
 * inflated bbox, so the display stopped being an obstacle for every wire
 * leaving those strips and 15 wires ran straight across it.
 *
 * Instead, carve an ESCAPE CORRIDOR from the endpoint to the rect's edge
 * and keep the rest blocked: the far side of the body stays an obstacle,
 * and the route exits through the corridor like a real jumper leaving from
 * under a chip.
 */
type EscapeDir = 'left' | 'right' | 'up' | 'down';

/** A way out of the boxes a pin is in: its direction, and how far the pin
 *  runs before it clears them all. */
interface Escape {
  dir: EscapeDir;
  run: number;
}

/**
 * The ways out for a point inside ONE OR MORE overlapping rects, best
 * first: the ones that neither run over another pin of the parts at the
 * wire's ends nor end inside another part, then the shortest.
 *
 * Every containing rect carves its corridor in the SAME direction, as far
 * as the run that clears them all. Seated resistors overlap heavily (19px
 * pitch, ~66px inflated boxes), and when each rect picked its own nearest
 * edge the corridors pointed different ways and walled each other off —
 * A* found no exit, fell back to the direct elbow, and the wire crossed a
 * display.
 */
function unionEscapeDirs(rects: ObstacleRect[], p: Point, pinBoxes: ObstacleRect[] = []): Escape[] {
  const containing = rects.filter((r) => rectContains(r, p));
  if (containing.length === 0) return [{ dir: 'down', run: 0 }];
  const run: Record<EscapeDir, number> = {
    down: Math.max(...containing.map((r) => r.y + r.h - p.y)),
    up: Math.max(...containing.map((r) => p.y - r.y)),
    right: Math.max(...containing.map((r) => r.x + r.w - p.x)),
    left: Math.max(...containing.map((r) => p.x - r.x)),
  };
  // A way out that runs over another pin of the part, or into a part the
  // pin is not in, is tried after the clear ones: it either covers the pin
  // and its label (velxio/velxio-prod#292) or walls the pin in, and a wire
  // with no route left falls back to an elbow across whatever is in the
  // way (velxio/velxio-prod#297).
  const others = rects.filter((r) => !rectContains(r, p));
  const blocked = (d: EscapeDir): boolean => {
    const exit =
      d === 'down' ? { x: p.x, y: p.y + run.down + 1 }
      : d === 'up' ? { x: p.x, y: p.y - run.up - 1 }
      : d === 'right' ? { x: p.x + run.right + 1, y: p.y }
      : { x: p.x - run.left - 1, y: p.y };
    return [...pinBoxes, ...others].some((r) => segmentHitsRect(p, exit, r) || rectContains(r, exit));
  };
  const order: EscapeDir[] = ['down', 'up', 'right', 'left'];
  return order
    .map((d, i) => ({ d, i, blocked: blocked(d), run: run[d] }))
    .sort((a, b) => Number(a.blocked) - Number(b.blocked) || a.run - b.run || a.i - b.i)
    .map((e) => ({ dir: e.d, run: e.run }));
}

/** The corridor a pin leaves by: 2 x ROUTE_MARGIN wide, from the pin out
 *  to where it clears the boxes it is in. */
function escapeBand(p: Point, e: Escape): ObstacleRect {
  const C = ROUTE_MARGIN;
  switch (e.dir) {
    case 'down':
      return { x: p.x - C, y: p.y, w: 2 * C, h: e.run };
    case 'up':
      return { x: p.x - C, y: p.y - e.run, w: 2 * C, h: e.run };
    case 'right':
      return { x: p.x, y: p.y - C, w: e.run, h: 2 * C };
    default:
      return { x: p.x - e.run, y: p.y - C, w: e.run, h: 2 * C };
  }
}

/**
 * `r` less a pin's corridor band: the blocks before and after it along the
 * corridor, and beside it. Carving the band out of every piece of a box
 * that holds the pin, rather than out of the piece the pin is in, keeps two
 * corridors in one box (both pins of a wire on one part's drawing, a meter
 * on a capacitor) from walling each other off (velxio/velxio-prod#293).
 */
function carveBand(r: ObstacleRect, band: ObstacleRect, dir: EscapeDir): ObstacleRect[] {
  const ix0 = Math.max(r.x, band.x);
  const ix1 = Math.min(r.x + r.w, band.x + band.w);
  const iy0 = Math.max(r.y, band.y);
  const iy1 = Math.min(r.y + r.h, band.y + band.h);
  if (ix1 <= ix0 || iy1 <= iy0) return [r];
  const out: ObstacleRect[] = [];
  const push = (x: number, y: number, w: number, h: number) => {
    if (w > 1 && h > 1) out.push({ x, y, w, h });
  };
  // Side blocks OVERLAP the endpoint's row/column by 1px: segment-vs-rect
  // hits are strict, so without the overlap the endpoint's row is a free
  // seam between the far block and the side bands and the route rides it
  // straight across the body.
  if (dir === 'down' || dir === 'up') {
    push(r.x, r.y, r.w, iy0 - r.y);
    push(r.x, iy1, r.w, r.y + r.h - iy1);
    const y0 = dir === 'down' ? Math.max(r.y, iy0 - 1) : iy0;
    const y1 = dir === 'up' ? Math.min(r.y + r.h, iy1 + 1) : iy1;
    push(r.x, y0, ix0 - r.x, y1 - y0);
    push(ix1, y0, r.x + r.w - ix1, y1 - y0);
  } else {
    push(r.x, r.y, ix0 - r.x, r.h);
    push(ix1, r.y, r.x + r.w - ix1, r.h);
    const x0 = dir === 'right' ? Math.max(r.x, ix0 - 1) : ix0;
    const x1 = dir === 'left' ? Math.min(r.x + r.w, ix1 + 1) : ix1;
    push(x0, r.y, x1 - x0, iy0 - r.y);
    push(x0, iy1, x1 - x0, r.y + r.h - iy1);
  }
  return out;
}

/**
 * Axis-aligned segment vs rect overlap. Touching an edge exactly does not
 * count as a hit, so routes may run along the inflated boundary.
 */
function segmentHitsRect(a: Point, b: Point, r: ObstacleRect): boolean {
  if (a.y === b.y) {
    // Horizontal
    if (!(a.y > r.y && a.y < r.y + r.h)) return false;
    return Math.max(a.x, b.x) > r.x && Math.min(a.x, b.x) < r.x + r.w;
  }
  if (a.x === b.x) {
    // Vertical
    if (!(a.x > r.x && a.x < r.x + r.w)) return false;
    return Math.max(a.y, b.y) > r.y && Math.min(a.y, b.y) < r.y + r.h;
  }
  // Non-orthogonal segments never occur in routed paths
  return false;
}

/** Length of an axis-aligned segment inside a box. */
function lengthInRect(a: Point, b: Point, r: ObstacleRect): number {
  if (a.y === b.y) {
    if (!(a.y > r.y && a.y < r.y + r.h)) return 0;
    return Math.max(0, Math.min(Math.max(a.x, b.x), r.x + r.w) - Math.max(Math.min(a.x, b.x), r.x));
  }
  if (a.x === b.x) {
    if (!(a.x > r.x && a.x < r.x + r.w)) return 0;
    return Math.max(0, Math.min(Math.max(a.y, b.y), r.y + r.h) - Math.max(Math.min(a.y, b.y), r.y));
  }
  return 0;
}

function pathClear(pts: Point[], rects: ObstacleRect[]): boolean {
  for (let i = 1; i < pts.length; i++) {
    for (const r of rects) {
      if (segmentHitsRect(pts[i - 1], pts[i], r)) return false;
    }
  }
  return true;
}

/** 1D interval overlap length (0 when disjoint). */
function overlap1d(a1: number, a2: number, b1: number, b2: number): number {
  const lo = Math.max(Math.min(a1, a2), Math.min(b1, b2));
  const hi = Math.min(Math.max(a1, a2), Math.max(b1, b2));
  return Math.max(0, hi - lo);
}

/**
 * Soft cost of one candidate edge against the existing wire segments:
 * parallel proximity (< WIRE_SEPARATION) is charged per overlapping px,
 * perpendicular crossings a small fixed amount. Both endpoints of the
 * candidate edge are axis-aligned by construction.
 */
function wireCostOfEdge(a: Point, b: Point, segs: WireSegment[]): number {
  let cost = 0;
  const horizontal = a.y === b.y;
  for (const s of segs) {
    const sHorizontal = s.a.y === s.b.y;
    if (horizontal === sHorizontal) {
      // Parallel: charge when running inside the separation corridor.
      const gap = horizontal ? Math.abs(a.y - s.a.y) : Math.abs(a.x - s.a.x);
      if (gap < WIRE_SEPARATION) {
        const len = horizontal
          ? overlap1d(a.x, b.x, s.a.x, s.b.x)
          : overlap1d(a.y, b.y, s.a.y, s.b.y);
        cost += OVERLAP_PENALTY_PER_PX * len;
      }
    } else {
      // Perpendicular: charge each strict crossing.
      const h = horizontal ? { a, b } : { a: s.a, b: s.b };
      const v = horizontal ? { a: s.a, b: s.b } : { a, b };
      const crosses =
        v.a.x > Math.min(h.a.x, h.b.x) &&
        v.a.x < Math.max(h.a.x, h.b.x) &&
        h.a.y > Math.min(v.a.y, v.b.y) &&
        h.a.y < Math.max(v.a.y, v.b.y);
      if (crosses) cost += CROSS_PENALTY;
    }
  }
  return cost;
}

function pathWireCost(pts: Point[], segs: WireSegment[]): number {
  let cost = 0;
  for (let i = 1; i < pts.length; i++) cost += wireCostOfEdge(pts[i - 1], pts[i], segs);
  return cost;
}

/** Minimal binary min-heap keyed on `f`. */
class Heap {
  private a: { f: number; s: number }[] = [];
  get size() {
    return this.a.length;
  }
  push(f: number, s: number) {
    const a = this.a;
    a.push({ f, s });
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].f <= a[i].f) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop(): { f: number; s: number } {
    const a = this.a;
    const top = a[0];
    const last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l].f < a[m].f) m = l;
        if (r < a.length && a[r].f < a[m].f) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}

/**
 * Route from `start` to `end` avoiding `rawRects` (component bounding
 * boxes in world coordinates, uninflated).
 *
 * Returns the interior corner points of the route (ready to store as
 * waypoints), or null when the default direct elbow is already clear —
 * or when no clean route exists — so the caller falls back to the
 * existing preview-matching behavior.
 */
export function routeAroundObstacles(
  start: Point,
  end: Point,
  rawRects: ObstacleRect[],
  wireSegments: WireSegment[] = [],
  options: RouteOptions = {},
): Point[] | null {
  // Rects that contain an endpoint can never be blocked whole (the wire
  // must leave the pin) — carve an escape corridor instead of dropping the
  // obstacle, so the rest of the body still repels the route. All rects
  // containing one endpoint carve in the SAME union-chosen direction, so
  // the corridors of overlapping rects chain into one continuous exit.
  const sameRect = (a: ObstacleRect, b: ObstacleRect) =>
    a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
  const endParts = options.endParts ?? [];
  const inflated = rawRects.map((r) => {
    if (endParts.some((e) => sameRect(e, r))) return inflate(r, ROUTE_MARGIN);
    let m = ROUTE_MARGIN;
    for (const p of [start, end]) {
      if (rectContains(r, p)) continue; // the pin is on the drawing: carved below
      const gap = Math.max(r.x - p.x, p.x - (r.x + r.w), r.y - p.y, p.y - (r.y + r.h));
      if (gap < m) m = Math.max(0, gap);
    }
    return inflate(r, m);
  });
  const pinBoxes = endpointKeepOut(options.keepOut ?? [], start, end).map((p) => ({
    x: p.x - PIN_KEEPOUT,
    y: p.y - PIN_KEEPOUT,
    w: 2 * PIN_KEEPOUT,
    h: 2 * PIN_KEEPOUT,
  }));
  const startDirs = unionEscapeDirs(inflated, start, pinBoxes);
  const endDirs = unionEscapeDirs(inflated, end, pinBoxes);
  const carved = (startEsc: Escape, endEsc: Escape): ObstacleRect[] => {
    const startBand = escapeBand(start, startEsc);
    const endBand = escapeBand(end, endEsc);
    return [
      ...inflated.flatMap((r) => {
        let pieces = [r];
        if (rectContains(r, start)) pieces = pieces.flatMap((q) => carveBand(q, startBand, startEsc.dir));
        if (rectContains(r, end)) pieces = pieces.flatMap((q) => carveBand(q, endBand, endEsc.dir));
        return pieces;
      }),
      ...pinBoxes,
    ];
  };
  const rects = carved(startDirs[0]!, endDirs[0]!);

  // Wires participate only inside a window around the route, and never
  // when they share an endpoint with it (wires meeting on one pin must
  // touch there — charging for that would just distort every route).
  const winX0 = Math.min(start.x, end.x) - WIRE_WINDOW_MARGIN;
  const winX1 = Math.max(start.x, end.x) + WIRE_WINDOW_MARGIN;
  const winY0 = Math.min(start.y, end.y) - WIRE_WINDOW_MARGIN;
  const winY1 = Math.max(start.y, end.y) + WIRE_WINDOW_MARGIN;
  const near = (p: Point, q: Point) => Math.abs(p.x - q.x) < 1 && Math.abs(p.y - q.y) < 1;
  const segs = wireSegments.filter((s) => {
    if (near(s.a, start) || near(s.b, start) || near(s.a, end) || near(s.b, end)) return false;
    const sx0 = Math.min(s.a.x, s.b.x);
    const sx1 = Math.max(s.a.x, s.b.x);
    const sy0 = Math.min(s.a.y, s.b.y);
    const sy1 = Math.max(s.a.y, s.b.y);
    return sx1 >= winX0 && sx0 <= winX1 && sy1 >= winY0 && sy0 <= winY1;
  });

  if (rects.length === 0 && segs.length === 0) return null;

  // Preferred direct route: the same elbow the live preview drew. Only
  // accepted early when it is BOTH obstacle-clear and wire-cost-free.
  const elbow = previewElbow(start, end.x, end.y);
  const direct = elbow ? [start, elbow, end] : [start, end];
  if (pathClear(direct, rects) && pathWireCost(direct, segs) === 0) return null;

  // The other elbow orientation costs nothing extra — try it before A*.
  if (elbow) {
    const alt = elbow.x === end.x ? { x: start.x, y: end.y } : { x: end.x, y: start.y };
    const altPath = [start, alt, end];
    if (pathClear(altPath, rects) && pathWireCost(altPath, segs) === 0) return [alt];
  }

  // A* with the two best ways out of each pin, keeping the cheapest route:
  // when the parts at the two ends overlap, the nearest way out of one pin
  // can lead the long way round the other part, and the second one meets
  // the other pin's corridor at once. When those wall a pin in (a
  // neighbour across the exit, two corridors that meet head on), the other
  // ways out, nearest first; then the parts at the wire's ends dropped, as
  // the router did before velxio/velxio-prod#268. Only with no route at all
  // does the wire take the elbow, across whatever is in its way
  // (velxio/velxio-prod#297).
  const budget = { left: MAX_EXPANSIONS_PER_WIRE };
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < startDirs.length; i++) {
    for (let j = 0; j < endDirs.length; j++) pairs.push([i, j]);
  }
  pairs.sort((x, y) => x[0] + x[1] - (y[0] + y[1]) || x[0] - y[0]);
  const blockedFor = ([i, j]: [number, number]) =>
    i === 0 && j === 0 ? rects : carved(startDirs[i]!, endDirs[j]!);
  const shortestOut = (r: ObstacleRect, p: Point) =>
    rectContains(r, p) ? Math.min(p.x - r.x, r.x + r.w - p.x, p.y - r.y, r.y + r.h - p.y) : 0;
  // The parts at the wire's ends (a pin is often a hair outside its own
  // drawing, at the tip of its leg), and any other part a pin is on.
  const holding = rawRects
    .filter(
      (r) => rectContains(r, start) || rectContains(r, end) || endParts.some((e) => sameRect(e, r)),
    )
    .map((r) => ({ r, allowed: shortestOut(r, start) + shortestOut(r, end) }));
  const insideCost = (route: Point[]): number => {
    const pts = expandOrthogonalPoints([start, ...route, end]);
    let excess = 0;
    for (const { r, allowed } of holding) {
      let len = 0;
      for (let k = 1; k < pts.length; k++) len += lengthInRect(pts[k - 1]!, pts[k]!, r);
      excess += Math.max(0, len - allowed);
    }
    return INSIDE_PENALTY_PER_PX * excess;
  };
  // The best pair first; the other three only when its route runs inside a
  // part further than it takes to leave it, which is the case they exist for.
  let best: { route: Point[]; cost: number } | null = null;
  for (const pair of pairs.filter(([i, j]) => i < 2 && j < 2)) {
    if (budget.left <= 0) break;
    const found = astar(start, end, blockedFor(pair), segs, budget);
    if (!found) continue;
    const inside = insideCost(found.route);
    const cost = found.cost + inside;
    if (!best || cost < best.cost) best = { route: found.route, cost };
    if (pair[0] === 0 && pair[1] === 0 && inside === 0) break;
  }
  if (best) return best.route;
  const rest: Array<() => ObstacleRect[]> = pairs
    .filter(([i, j]) => i >= 2 || j >= 2)
    .map((pair) => () => blockedFor(pair));
  rest.push(() => [
    ...inflated.filter((r) => !rectContains(r, start) && !rectContains(r, end)),
    ...pinBoxes,
  ]);
  for (const blocked of rest) {
    if (budget.left <= 0) return null;
    const found = astar(start, end, blocked(), segs, budget);
    if (found) return found.route;
  }
  return null;
}

/**
 * A* over the compressed orthogonal grid, from `start` to `end`, around
 * `rects`, pricing `segs`. Returns the interior corners of the route and
 * its cost, or null when there is none, the grid is too large, or the
 * budget ran out.
 */
function astar(
  start: Point,
  end: Point,
  rects: ObstacleRect[],
  segs: WireSegment[],
  budget: { left: number },
): { route: Point[]; cost: number } | null {
  const xsSet = new Set<number>([start.x, end.x]);
  const ysSet = new Set<number>([start.y, end.y]);
  for (const r of rects) {
    xsSet.add(r.x);
    xsSet.add(r.x + r.w);
    ysSet.add(r.y);
    ysSet.add(r.y + r.h);
  }
  // Corridor lanes beside each wire segment, so the router can run NEXT TO
  // a wire instead of on it. Without these coordinates the compressed grid
  // simply has no lane there to choose.
  for (const s of segs) {
    if (s.a.y === s.b.y) {
      ysSet.add(s.a.y - WIRE_SEPARATION);
      ysSet.add(s.a.y + WIRE_SEPARATION);
    } else {
      xsSet.add(s.a.x - WIRE_SEPARATION);
      xsSet.add(s.a.x + WIRE_SEPARATION);
    }
  }
  const xs = [...xsSet].sort((a, b) => a - b);
  const ys = [...ysSet].sort((a, b) => a - b);
  if (xs.length > MAX_COORDS_PER_AXIS || ys.length > MAX_COORDS_PER_AXIS) return null;

  const cols = xs.length;
  const rows = ys.length;
  const xi = new Map(xs.map((v, i) => [v, i]));
  const yi = new Map(ys.map((v, i) => [v, i]));

  // State = (grid node, incoming direction). Directions: 0 none, 1 horizontal, 2 vertical.
  const nodeId = (cx: number, cy: number, dir: number) => (cy * cols + cx) * 3 + dir;
  const startCx = xi.get(start.x)!;
  const startCy = yi.get(start.y)!;
  const endCx = xi.get(end.x)!;
  const endCy = yi.get(end.y)!;

  const dist = new Map<number, number>();
  const prev = new Map<number, number>();
  const h = (cx: number, cy: number) =>
    Math.abs(xs[cx] - end.x) + Math.abs(ys[cy] - end.y);

  const heap = new Heap();
  const s0 = nodeId(startCx, startCy, 0);
  dist.set(s0, 0);
  heap.push(h(startCx, startCy), s0);

  // The price of each grid edge, worked out once: an edge is reached from
  // up to three directions of travel, and pricing it walks every rect and
  // every nearby wire segment. NaN: not worked out yet; Infinity: blocked.
  const edgeCost = new Float64Array(cols * rows * 4).fill(Number.NaN);
  const priceEdge = (cx: number, cy: number, k: number, nx: number, ny: number): number => {
    const key = (cy * cols + cx) * 4 + k;
    let c = edgeCost[key]!;
    if (Number.isNaN(c)) {
      const a = { x: xs[cx], y: ys[cy] };
      const b = { x: xs[nx], y: ys[ny] };
      c = rects.every((r) => !segmentHitsRect(a, b, r))
        ? Math.abs(b.x - a.x) + Math.abs(b.y - a.y) + wireCostOfEdge(a, b, segs)
        : Infinity;
      edgeCost[key] = c;
    }
    return c;
  };

  let goal = -1;
  while (heap.size) {
    if (--budget.left < 0) return null;
    const { s } = heap.pop();
    const dir = s % 3;
    const node = (s - dir) / 3;
    const cx = node % cols;
    const cy = (node - cx) / cols;
    const d = dist.get(s)!;
    if (cx === endCx && cy === endCy) {
      goal = s;
      break;
    }
    const neighbors: Array<[number, number, number]> = [
      [cx - 1, cy, 1],
      [cx + 1, cy, 1],
      [cx, cy - 1, 2],
      [cx, cy + 1, 2],
    ];
    for (let k = 0; k < 4; k++) {
      const [nx, ny, ndir] = neighbors[k]!;
      if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
      const step = priceEdge(cx, cy, k, nx, ny);
      if (step === Infinity) continue;
      const bend = dir !== 0 && dir !== ndir ? BEND_PENALTY : 0;
      const nd = d + step + bend;
      const ns = nodeId(nx, ny, ndir);
      if (nd < (dist.get(ns) ?? Infinity)) {
        dist.set(ns, nd);
        prev.set(ns, s);
        heap.push(nd + h(nx, ny), ns);
      }
    }
  }
  if (goal < 0) return null;

  // Reconstruct, simplify, return interior corners only.
  const pts: Point[] = [];
  for (let s: number | undefined = goal; s !== undefined; s = prev.get(s)) {
    const dir = s % 3;
    const node = (s - dir) / 3;
    const cx = node % cols;
    pts.push({ x: xs[cx], y: ys[(node - cx) / cols] });
  }
  pts.reverse();
  const simplified = simplifyOrthogonalPath(pts);
  return { route: simplified.slice(1, -1), cost: dist.get(goal)! };
}

/**
 * Bounding boxes of every component except the wire's own endpoints,
 * measured from the rendered DOM (store coordinates + element size).
 * Boards are deliberately NOT obstacles: pins live on both board edges
 * and detouring around a board produces absurd routes. Returns [] in
 * non-DOM environments (tests) and for unmounted components.
 */
export function collectComponentObstacles(
  components: Array<{ id: string; x: number; y: number }>,
  excludeIds: Array<string | undefined>,
): ObstacleRect[] {
  const skip = new Set(excludeIds.filter(Boolean));
  return collectComponentRects(components)
    .filter((r) => !skip.has(r.id))
    .map((r) => r.rect);
}

/**
 * Same measurement as collectComponentObstacles but keeping the component
 * id, so a caller routing MANY wires can measure the DOM once and filter
 * each wire's endpoint components in memory instead of re-querying.
 *
 * A part's box is what it draws (drawnRect), not its wrapper: the wrapper
 * also holds the part's name under it, shown only on hover, and is as wide
 * as that name. A resistor drawn 11 px tall was a 50 px obstacle, and a
 * BMP280 board 80 px wide a 179 px one; parts placed close together
 * overlapped in those boxes, walled each other's pins in, and the wires
 * left their pins across the part or fell back to an elbow across another
 * (velxio/velxio-prod#293, #297).
 */
export function collectComponentRects(
  components: Array<{ id: string; x: number; y: number }>,
): Array<{ id: string; rect: ObstacleRect }> {
  if (typeof document === 'undefined') return [];
  const out: Array<{ id: string; rect: ObstacleRect }> = [];
  for (const c of components) {
    const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(c.id) : c.id;
    const el = document.querySelector(
      `.dynamic-component-wrapper[data-component-id="${esc}"]`,
    ) as HTMLElement | null;
    if (!el) continue;
    const w = el.offsetWidth;
    const hh = el.offsetHeight;
    if (!w || !hh) continue;
    out.push({ id: c.id, rect: drawnRect(el, c, w, hh) ?? { x: c.x, y: c.y, w, h: hh } });
  }
  return out;
}

/**
 * The box a part draws, in canvas coordinates: its element and the SVG in
 * the element's shadow root, measured on screen and mapped back through the
 * wrapper (which turns about its centre when the part is rotated, so the
 * box of a rotated part comes out turned too). null where nothing is laid
 * out (no layout engine, an unmounted element): the caller keeps the
 * wrapper's box.
 */
function drawnRect(
  wrapper: HTMLElement,
  c: { id: string; x: number; y: number },
  w: number,
  h: number,
): ObstacleRect | null {
  const host = document.getElementById(c.id);
  if (!host) return null;
  const wr = wrapper.getBoundingClientRect();
  if (!(wr.width > 0 && wr.height > 0)) return null;
  const zoom = Math.sqrt((wr.width * wr.height) / (w * h));
  if (!(zoom > 0)) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const add = (r: DOMRect) => {
    if (!(r.width > 0 || r.height > 0)) return;
    x0 = Math.min(x0, r.left);
    y0 = Math.min(y0, r.top);
    x1 = Math.max(x1, r.right);
    y1 = Math.max(y1, r.bottom);
  };
  add(host.getBoundingClientRect());
  host.shadowRoot?.querySelectorAll('svg').forEach((svg) => add(svg.getBoundingClientRect()));
  if (!(x1 > x0 && y1 > y0)) return null;
  const cx = wr.left + wr.width / 2;
  const cy = wr.top + wr.height / 2;
  return {
    x: c.x + w / 2 + (x0 - cx) / zoom,
    y: c.y + h / 2 + (y0 - cy) / zoom,
    w: (x1 - x0) / zoom,
    h: (y1 - y0) / zoom,
  };
}

/**
 * Every rendered segment of the given wires, as axis-aligned obstacles for
 * the router. Skips invisible breadboard seating wires (`bb`) and the wire
 * being routed itself. Uses the same expansion the renderer uses, so the
 * costs see exactly what the user sees.
 */
export function collectWireSegments(
  wires: Array<{
    id: string;
    bb?: boolean;
    autoRouted?: boolean;
    start: Point;
    end: Point;
    waypoints?: Point[];
  }>,
  excludeWireId?: string,
): WireSegment[] {
  const segs: WireSegment[] = [];
  for (const w of wires) {
    if (w.bb || w.id === excludeWireId) continue;
    const pts = simplifyOrthogonalPath(
      expandOrthogonalPoints([
        { x: w.start.x, y: w.start.y },
        ...(w.waypoints ?? []),
        { x: w.end.x, y: w.end.y },
      ]),
      w.autoRouted === false,
    );
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1];
      const b = pts[i];
      if (a.x === b.x || a.y === b.y) segs.push({ a, b });
    }
  }
  return segs;
}

/**
 * The pins the route keeps clear: every pin of the parts at the wire's two
 * ends but the two it joins (velxio/velxio-prod#292).
 */
export function endpointKeepOut(pins: Point[], start: Point, end: Point): Point[] {
  const same = (p: Point, q: Point) => Math.abs(p.x - q.x) < 1 && Math.abs(p.y - q.y) < 1;
  return pins.filter((p) => !same(p, start) && !same(p, end)).map((p) => ({ x: p.x, y: p.y }));
}
