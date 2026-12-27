/**
 * PinTrace — "which board pin is this component pin wired to?"
 *
 * The wire graph is not a chain of point-to-point links: a NET is every pin
 * the wires transitively join, and a component pin can carry more than one
 * wire. This walk answers, for one (component, pin), the board GPIO that owns
 * its net — tracing through 2-terminal passives (a resistor in series is
 * electrically transparent to the digital layer), through breadboard strips,
 * and through a socket a board is seated on.
 *
 * It used to live inside components/DynamicComponent.tsx. It moved here so the
 * store can use the SAME answer when it pre-registers backend sensors: two
 * copies of "find the board pin" that disagreed is exactly how an HC-SR04
 * behind a level-shifting divider ended up with an echo pin nobody had wired
 * (see the sensor pre-registration in useSimulatorStore.startBoard).
 *
 * Dependency-light on purpose (no React, no store VALUE import) so both the
 * renderer and the store can import it.
 */
import type { useSimulatorStore } from '../store/useSimulatorStore';
import { isBoardComponent, boardPinToNumber } from '../utils/boardPinMapping';
import { isBoardSeated } from '../utils/socketSnap';
import { isActiveDevice } from './PinResolver';
import { breadboardGroupKey } from '../utils/breadboardNets';
import { isJunction } from '../utils/junction';
import { syntheticChipPin, SYNTHETIC_CHIP_PIN_BASE } from './customChips/syntheticPins';
import { resolveChipNetKey } from './customChips/chipNets';
import { isChipLikePad } from './customChips/chipLikePads';

// Map metadataId → [pinA, pinB] for 2-terminal passives.
// "Tracing through" means: if the caller arrived on pinA, continue from pinB
// (and vice-versa).
//
// NOTE: diodes / transistors / op-amps are NOT traced through as passives —
// they have polarity / Vf / non-linear behaviour that the digital layer
// cannot interpret as "same pin". BJTs are an explicit shortcut for the
// canonical "Arduino digital pin controls a load via transistor" pattern so
// 7-segment multiplex circuits with BJT digit drivers still resolve.
const PASSIVE_PIN_PAIRS_BASE: Record<string, [string, string]> = {
  resistor: ['1', '2'],
  'resistor-us': ['1', '2'],
  capacitor: ['1', '2'],
  'capacitor-electrolytic': ['+', '−'],
  inductor: ['1', '2'],
  'analog-resistor': ['A', 'B'],
  'analog-capacitor': ['A', 'B'],
  'analog-inductor': ['A', 'B'],
  'bjt-2n2222': ['C', 'B'],
  'bjt-bc547': ['C', 'B'],
  'bjt-2n3055': ['C', 'B'],
  'bjt-2n3906': ['C', 'B'],
  'bjt-bc557': ['C', 'B'],
};
// Preset variants of the generic passives share their parent's tag and pin
// layout. Mirrors the PASSIVE_PRESETS map in spice/componentToSpice.ts.
const PRESET_TO_BASE: Record<string, string> = {
  'resistor-220': 'resistor',
  'resistor-330': 'resistor',
  'resistor-470': 'resistor',
  'resistor-1k': 'resistor',
  'resistor-2k2': 'resistor',
  'resistor-4k7': 'resistor',
  'resistor-10k': 'resistor',
  'resistor-22k': 'resistor',
  'resistor-47k': 'resistor',
  'resistor-100k': 'resistor',
  'resistor-1m': 'resistor',
  'cap-10p': 'capacitor',
  'cap-22p': 'capacitor',
  'cap-100p': 'capacitor',
  'cap-1n': 'capacitor',
  'cap-10n': 'capacitor',
  'cap-100n': 'capacitor',
  'cap-1u': 'capacitor',
  'cap-elec-1u': 'capacitor-electrolytic',
  'cap-elec-10u': 'capacitor-electrolytic',
  'cap-elec-47u': 'capacitor-electrolytic',
  'cap-elec-100u': 'capacitor-electrolytic',
  'cap-elec-470u': 'capacitor-electrolytic',
  'cap-elec-1000u': 'capacitor-electrolytic',
  'ind-100u': 'inductor',
  'ind-1m': 'inductor',
  'ind-10m': 'inductor',
};
export const PASSIVE_PIN_PAIRS: Record<string, [string, string]> = {
  ...PASSIVE_PIN_PAIRS_BASE,
};
for (const [preset, base] of Object.entries(PRESET_TO_BASE)) {
  PASSIVE_PIN_PAIRS[preset] = PASSIVE_PIN_PAIRS_BASE[base];
}

/**
 * The passives above that store energy: a capacitor holds its voltage and an
 * inductor its current, so a node one of them sits on, or the far side of
 * one, does not follow a pin's edges the way a resistor's far side does.
 */
const REACTIVE_BASE = new Set([
  'capacitor',
  'capacitor-electrolytic',
  'inductor',
  'analog-capacitor',
  'analog-inductor',
]);

/** True for a capacitor or an inductor, preset variants included. */
export function isReactivePassive(metadataId: string | undefined): boolean {
  if (!metadataId) return false;
  return REACTIVE_BASE.has(PRESET_TO_BASE[metadataId] ?? metadataId);
}

/** A result's path flags; crossedReactive only when set, so the results of
 *  every walk that meets no capacitor keep their shape. */
function flags(active: boolean, reactive: boolean): Pick<TraceResult, 'crossedActiveDevice' | 'crossedReactive'> {
  return reactive ? { crossedActiveDevice: active, crossedReactive: true } : { crossedActiveDevice: active };
}

export type TraceState = ReturnType<typeof useSimulatorStore.getState>;

export interface TraceResult {
  /** >=0 board pin (or a synthetic chip pin), -1 supply/GND pad, null unreached. */
  arduinoPin: number | null;
  /** True iff the trace passed through a BJT/MOSFET/op-amp/diode. */
  crossedActiveDevice: boolean;
  /**
   * True when the walk to the pin crossed a capacitor or an inductor, or left
   * a node one of them sits on (the start node included): what arrives here
   * is the pin's level filtered, not its edges. The pin's own node does not
   * count, since the pin drives it. Absent means false.
   */
  crossedReactive?: boolean;
  /** Id of the board the pin belongs to, when one was reached. */
  boardId?: string;
  /** For a supply / GND pad (arduinoPin -1): the pad's name ('GND', '3V3'...),
   *  so a caller can tell ground from a supply. */
  railName?: string;
  /** For a synthetic key: a chip that has a pin on that net. */
  chipId?: string;
}

/** boardPinToNumber's answer for a supply / GND / reset pad. */
const RAIL = -1;

/** How many COMPONENTS the walk may cross. Same-node hops are free: they do
 *  not leave the net, so a long strip cannot exhaust the budget. */
const MAX_HOPS = 6;

/** A REAL board pin. A synthetic chip pin is also >= 0 but is a much weaker
 *  answer — treating the two alike is how a chip one hop away used to end the
 *  search before a GPIO on the same net was ever looked at. */
function isBoardPin(pin: number | null): pin is number {
  return pin !== null && pin >= 0 && pin < SYNTHETIC_CHIP_PIN_BASE;
}

const pinKey = (componentId: string, pinName: string) => `${componentId}\u0000${pinName}`;

type WireLike = TraceState['wires'][number];
type WireEnd = WireLike['start'];
type ComponentLike = TraceState['components'][number];

/**
 * Wires indexed by the pin they land on, built once per wires array.
 *
 * The walk asks this question once per pin per frame, and it now walks the
 * WHOLE node rather than a single chain, so the old `state.wires.filter(...)`
 * per frame turned a ground plane into an O(n^2) sweep — on a canvas where
 * every part traces every pin on every re-render. The index is keyed by the
 * array identity, so it is rebuilt exactly when the wires actually change.
 */
const wireIndexCache = new WeakMap<object, Map<string, WireLike[]>>();

/** Components by id, rebuilt only when the components array changes. The walk
 *  asks for a component on every pin of a node, and `Array.find` over a canvas
 *  full of parts is what turned a shared ground rail into a hot loop. */
const componentIndexCache = new WeakMap<object, Map<string, ComponentLike>>();

function componentById(
  components: TraceState['components'],
  id: string,
): ComponentLike | undefined {
  let index = componentIndexCache.get(components as unknown as object);
  if (!index) {
    index = new Map();
    for (const c of components) index.set(c.id, c);
    componentIndexCache.set(components as unknown as object, index);
  }
  return index.get(id);
}

/**
 * True when (metadataId, pinName) may act as rule 5's pin source: every pin of
 * a custom chip, plus a pad a part registered as chip-like. The two are the
 * same case — a pin the part drives that no wire joins to a board GPIO — so
 * the walk mints one synthetic number for either.
 */
function isChipPinSource(metadataId: string | undefined, pinName: string): boolean {
  return metadataId === 'custom-chip' || isChipLikePad(metadataId, pinName);
}

/**
 * Wired holes per breadboard group, so continuing along a strip does not
 * re-scan every wire on the canvas for every hole it passes through.
 * Keyed by the wires array and invalidated when the components array changes
 * too, since the group key depends on each component's metadataId.
 */
const groupIndexCache = new WeakMap<
  object,
  { components: object; groups: Map<string, string[]> }
>();

function groupHoles(
  state: TraceState,
  componentId: string,
  metadataId: string,
  groupKey: string,
): string[] {
  const wiresRef = state.wires as unknown as object;
  const compsRef = state.components as unknown as object;
  let entry = groupIndexCache.get(wiresRef);
  if (!entry || entry.components !== compsRef) {
    const groups = new Map<string, string[]>();
    for (const w of state.wires) {
      for (const ep of [w.start, w.end]) {
        const comp = componentById(state.components, ep.componentId);
        if (!comp) continue;
        const g = breadboardGroupKey(comp.metadataId, ep.pinName);
        if (!g) continue;
        const k = `${ep.componentId}\u0000${g}`;
        const list = groups.get(k);
        if (!list) groups.set(k, [ep.pinName]);
        else if (!list.includes(ep.pinName)) list.push(ep.pinName);
      }
    }
    entry = { components: compsRef, groups };
    groupIndexCache.set(wiresRef, entry);
  }
  return entry.groups.get(`${componentId}\u0000${groupKey}`) ?? [];
}

function wiresAtPin(wires: TraceState['wires'], componentId: string, pinName: string): WireLike[] {
  let index = wireIndexCache.get(wires as unknown as object);
  if (!index) {
    index = new Map();
    for (const w of wires) {
      for (const ep of [w.start, w.end]) {
        const k = `${ep.componentId}\u0000${ep.pinName}`;
        const list = index.get(k);
        if (list) list.push(w);
        else index.set(k, [w]);
      }
    }
    wireIndexCache.set(wires as unknown as object, index);
  }
  return index.get(`${componentId}\u0000${pinName}`) ?? [];
}

/**
 * Resolve a component pad through a SEATED board rather than a wire.
 *
 * Sockets are a real electrical connection with nothing to draw: the board's
 * pads sit on the component's pads. `boardSocket` (read off the element, the
 * rule-6a way) says the component is a socket; isBoardSeated says a board is
 * actually in it; and the shared pad NAME is the contract that makes the two
 * grids one net — which is exactly why a socket's pinInfo uses the board's own
 * names. Returns null for anything that is not a seated socket pad.
 *
 * Seated on THIS component: with two sockets on the canvas, a board in one is
 * not in the other. Asked of every component, a XIAO plugged into a Round
 * Display also joined every pad of a reSpeaker Lite wired beside it.
 */
function traceThroughSocket(
  state: TraceState,
  componentId: string,
  pinName: string,
): { pin: number; boardId: string } | null {
  for (const b of boardsSeatedOn(state, componentId)) {
    const pin = boardPinToNumber(b.boardKind, pinName);
    if (pin !== null) return { pin, boardId: b.id };
  }
  return null;
}

/** The boards seated on component `componentId`, when it is a socket. */
function boardsSeatedOn(
  state: Pick<TraceState, 'components' | 'boards'>,
  componentId: string,
): Array<TraceState['boards'][number]> {
  if (typeof document === 'undefined') return [];
  const el = document.getElementById(componentId) as
    | (HTMLElement & { boardSocket?: { anchorPin: string; accepts: string[] } })
    | null;
  const sock = el?.boardSocket;
  if (!sock || !Array.isArray(sock.accepts)) return [];
  const self = state.components.filter((c) => c.id === componentId);
  return state.boards.filter(
    (b) =>
      sock.accepts.some((prefix) => b.boardKind.startsWith(prefix)) &&
      isBoardSeated(b.id, b.boardKind, b.x, b.y, self),
  );
}

/**
 * The id of a board seated on socket `componentId` with a pad named `pinName`
 * there, or null: the board's pad sits on the socket's, so the two are one
 * net with no wire drawn. A pad counts when the board's element lists it
 * (pinInfo) or its pin map knows it, a supply or ground pad included (where
 * traceThroughSocket, which looks for the pin a part reads, also answers but
 * as a rail). The circuit check asks this to know a socket pad is not left
 * open (circuitVerifier, pinReachesAnotherPart).
 */
export function boardSeatedOnSocketPad(
  state: Pick<TraceState, 'components' | 'boards'>,
  componentId: string,
  pinName: string,
): string | null {
  for (const b of boardsSeatedOn(state, componentId)) {
    const pads = (document.getElementById(b.id) as (HTMLElement & { pinInfo?: Array<{ name: string }> }) | null)
      ?.pinInfo;
    if (pads?.some((p) => p.name === pinName) || boardPinToNumber(b.boardKind, pinName) !== null) return b.id;
  }
  return null;
}

/**
 * A NET is a set of pins, not a path through them.
 *
 * That sentence is the whole fix. The walk used to follow one chain of wires
 * and answer with the first thing it bumped into, so the answer depended on
 * which wire the user drew first, and a pin one wire away from the MCU was
 * invisible if some other branch reached a rail sooner. What a net is:
 *
 *   NODE   — every pin joined without crossing a component: the wires between
 *            them, and the holes of one breadboard strip. Same electrical
 *            point, so the walk collects the whole set before judging it.
 *   HOP    — crossing a 2-terminal passive to its far pin lands on a DIFFERENT
 *            node, one step further from the start, and costs one of MAX_HOPS.
 *
 * With the node in hand the answer is a property of the set, in this order:
 *
 *   1. a driven board pin ON this node — a real GPIO, wins outright;
 *   2. a supply/GND pad on this node: the node IS the rail, and the walk stops
 *      there. It must never continue out the far side, or a cathode on the
 *      ground plane would resolve to whatever GPIO a button's pull-down hangs
 *      off — the plane joins them, the signal does not;
 *   3. a driven pin one or more HOPS away — this is what makes a level-shifted
 *      sensor work: the walk crosses the divider's top resistor and finds the
 *      MCU on the tap;
 *   4. a rail one or more hops away (a pull-up, the divider's low leg) — real,
 *      but weaker than any driven pin anywhere;
 *   5. a custom-chip pin: the net-canonical key when several chips share the
 *      net (the chip bus), else the neighbour's own synthetic pin. A pad a
 *      part registered as CHIP-LIKE (a relay contact, a driver's screw
 *      terminal — see customChips/chipLikePads) counts as one of these: the
 *      part drives it without any wire joining it to a board pin, so it is a
 *      pin source in the same sense a chip's output pin is.
 *
 * `crossedActiveDevice` reports whether a hop went through a BJT / MOSFET /
 * op-amp / diode, which is what makes the resolver pick its SPICE-resolved
 * flavour over the digital fast path.
 */
export function traceDetailed(
  state: TraceState,
  fromId: string,
  fromPin: string,
  depth = 0,
  activeSeen = false,
): TraceResult {
  return walk(state, fromId, fromPin, depth, activeSeen, new Map(), true, undefined);
}

/**
 * The recursion behind traceDetailed / traceBoardGpio.
 *
 *  - `seen` records each visit WITH its depth: a node first reached deep,
 *    where the hop budget cut its continuations short, must still be walkable
 *    when a shorter route arrives later.
 *  - `isRoot` marks the outermost frame, the only one allowed to mint a
 *    chip-net / own-chip-pin fallback (rule 5) — `depth === 0` used to say
 *    that, and cannot now that a node is collected rather than walked.
 *  - `preferBoard` breaks a tie between driven pads of DIFFERENT boards on one
 *    node, so a caller asking about a specific board gets that board's pad
 *    when the net reaches both (a sensor shared by two MCUs).
 */
function walk(
  state: TraceState,
  fromId: string,
  fromPin: string,
  depth: number,
  activeSeen: boolean,
  seen: Map<string, number>,
  isRoot: boolean,
  preferBoard: string | undefined,
  reactiveSeen = false,
): TraceResult {
  const selfKey = pinKey(fromId, fromPin);
  const seenAt = seen.get(selfKey);
  if (seenAt !== undefined && seenAt <= depth) {
    return { arduinoPin: null, ...flags(activeSeen, reactiveSeen) };
  }
  if (depth > MAX_HOPS) return { arduinoPin: null, ...flags(activeSeen, reactiveSeen) };

  const node = collectNode(state, fromId, fromPin, seen, depth, preferBoard);

  // ── Rules 1 and 2: the pads on this node ─────────────────────────────────
  if (node.drivenHit) return { ...node.drivenHit, ...flags(activeSeen, reactiveSeen) };
  if (node.boardHits.length) {
    return { ...node.boardHits[0], ...flags(activeSeen, reactiveSeen) };
  }

  // ── Rules 3 and 4: across the passives sitting on this node ──────────────
  // A capacitor or an inductor on this node holds it: whatever is found past
  // a hop from here reaches this node filtered (crossedReactive).
  const nodeReactive = reactiveSeen || node.pins.some((p) => isReactivePassive(p.comp?.metadataId));
  let crossedRail: TraceResult | null = null;
  let chipHit: TraceResult | null = null;
  for (const p of node.pins) {
    const pair = p.comp && PASSIVE_PIN_PAIRS[p.comp.metadataId];
    if (!pair || !p.comp) continue;
    const farPin = p.pinName === pair[0] ? pair[1] : pair[0];
    const nowActive = activeSeen || isActiveDevice(p.comp.metadataId);
    const nowReactive = nodeReactive || isReactivePassive(p.comp.metadataId);
    const across = walk(state, p.comp.id, farPin, depth + 1, nowActive, seen, false, preferBoard, nowReactive);
    if (isBoardPin(across.arduinoPin)) return across;
    if (across.arduinoPin === RAIL) crossedRail ??= across;
    else if (across.arduinoPin !== null) chipHit ??= across;
  }
  if (crossedRail) return crossedRail;

  // ── Rule 5: chips ────────────────────────────────────────────────────────
  // Multi-chip digital bus (chipbus flag, Phase 0 of project/multichip-bus/):
  // when this net has two or more chip endpoints and no board pin, collapse
  // every endpoint onto ONE net-canonical synthetic key so a write on one chip
  // is visible to another through the synchronous PinManager fan-out (fixes
  // root cause A: per-endpoint keys never matching). resolveChipNetKey returns
  // null when the flag is off, when a board owns the net, or when there is a
  // single chip endpoint. It must be asked BEFORE the per-endpoint fallback
  // below, and only at the root: a nested frame answering with its own
  // neighbour's key is exactly how the two chips stopped sharing one key.
  if (isRoot) {
    const netKey = resolveChipNetKey(state, fromId, fromPin);
    if (netKey !== null) {
      return { arduinoPin: netKey, chipId: node.chipPin?.id ?? fromId, ...flags(activeSeen, reactiveSeen) };
    }
  }
  if (node.chipPin) {
    return {
      arduinoPin: syntheticChipPin(node.chipPin.id, node.chipPin.pin),
      chipId: node.chipPin.id,
      ...flags(activeSeen, reactiveSeen),
    };
  }
  if (chipHit) return chipHit;
  if (isRoot && isChipPinSource(componentById(state.components, fromId)?.metadataId, fromPin)) {
    return { arduinoPin: syntheticChipPin(fromId, fromPin), chipId: fromId, ...flags(activeSeen, reactiveSeen) };
  }
  return { arduinoPin: null, ...flags(activeSeen, reactiveSeen) };
}

/** Every pin joined to (fromId, fromPin) without crossing a component. */
interface NodeInfo {
  /** Component pins on the node, with their component when it is one. */
  pins: Array<{ componentId: string; pinName: string; comp: ComponentLike | undefined }>;
  /** The first DRIVEN pad found. Collection stops there: rule 1 wins outright,
   *  so the rest of the node cannot change the answer. */
  drivenHit: TraceResult | null;
  /** Board pads the node lands on, driven or rail, in no particular order. */
  boardHits: TraceResult[];
  /** A custom-chip pin (or a registered chip-like pad) on the node, if any —
   *  rule 5's per-endpoint fallback. */
  chipPin: { id: string; pin: string } | null;
  /** Every driven pad met, in the order met; the whole node's only when
   *  collected with `collectAll` (otherwise collection may stop early). */
  drivenAll: TraceResult[];
}

function collectNode(
  state: TraceState,
  fromId: string,
  fromPin: string,
  seen: Map<string, number>,
  depth: number,
  preferBoard: string | undefined,
  collectAll = false,
): NodeInfo {
  const pins: NodeInfo['pins'] = [];
  const boardHits: TraceResult[] = [];
  const drivenAll: TraceResult[] = [];
  // A driven pad of the preferred board ends collection at once; one of any
  // other board is kept and only wins if the preferred board never shows up.
  // `collectAll` walks the whole node whatever it meets.
  let drivenHit: TraceResult | null = null;
  let chipPin: NodeInfo['chipPin'] = null;
  const takeDriven = (hit: TraceResult): boolean => {
    drivenAll.push(hit);
    if (collectAll) {
      drivenHit ??= hit;
      return false;
    }
    if (preferBoard === undefined || hit.boardId === preferBoard) {
      drivenHit = hit;
      return true;
    }
    drivenHit ??= hit;
    return false;
  };
  const local = new Set<string>();
  const queue: Array<{ componentId: string; pinName: string }> = [
    { componentId: fromId, pinName: fromPin },
  ];

  while (queue.length) {
    const cur = queue.pop()!;
    const key = pinKey(cur.componentId, cur.pinName);
    if (local.has(key)) continue;
    local.add(key);
    // The whole node is now "visited at this depth": a later branch arriving
    // from further away has nothing new to learn here, while a SHORTER route
    // still may (see the depth compare in traceDetailed).
    const prev = seen.get(key);
    if (prev === undefined || prev > depth) seen.set(key, depth);

    const comp = componentById(state.components, cur.componentId);
    pins.push({ ...cur, comp });

    // A board SEATED on a socket component is connected without any wire —
    // that is what seating means, and it is how the hardware ships: a XIAO
    // pushed into a shield's header, a Pi HAT dropped onto the 40-pin. The
    // shared pad NAME is the contract, which is why a socket's pinInfo uses
    // the board's own names.
    const socket = traceThroughSocket(state, cur.componentId, cur.pinName);
    if (socket) {
      const hit: TraceResult = {
        arduinoPin: socket.pin,
        crossedActiveDevice: false,
        boardId: socket.boardId,
        ...(isBoardPin(socket.pin) ? {} : { railName: cur.pinName }),
      };
      if (isBoardPin(socket.pin)) {
        if (takeDriven(hit)) return { pins, boardHits, drivenHit, chipPin, drivenAll };
      } else {
        boardHits.push(hit);
      }
    }

    // Breadboards join N holes per internal group (5-hole strip / power rail):
    // one node, no component in between. Continue from every OTHER wired hole
    // of the same group — including the arrival hole itself, since two wires
    // may legitimately share one hole (a seated pin plus a jumper landing in
    // that same hole, which is how the agent bridges strips).
    const group = comp && breadboardGroupKey(comp.metadataId, cur.pinName);
    if (group && comp) {
      for (const hole of groupHoles(state, comp.id, comp.metadataId, group)) {
        if (!local.has(pinKey(comp.id, hole))) {
          queue.push({ componentId: comp.id, pinName: hole });
        }
      }
    }

    for (const w of wiresAtPin(state.wires, cur.componentId, cur.pinName)) {
      const selfEp =
        w.start.componentId === cur.componentId && w.start.pinName === cur.pinName
          ? w.start
          : w.end;
      const otherEp = selfEp === w.start ? w.end : w.start;
      // A board endpoint is recognised by the LIVE boards list first.
      // `isBoardComponent` matches static id prefixes ('arduino-uno', …), which
      // only covers the default board — every board added at runtime (the agent
      // mints UUID ids) failed the check, so tracing treated it as an unknown
      // component and returned null. Symptom: an ESP32 clock whose QEMU was
      // emitting hundreds of GPIO edges/second at a display that stayed dark,
      // because no resolver ever attached.
      const boardEp = state.boards.find((b) => b.id === otherEp.componentId);
      if (boardEp || isBoardComponent(otherEp.componentId)) {
        const boardKind = boardEp?.boardKind ?? otherEp.componentId;
        const pin = boardPinToNumber(boardKind, otherEp.pinName);
        // The board id travels with the pin: a QEMU-Linux board has no MCU
        // simulator, so an input part needs to know WHICH board's bridge to
        // push the level into (see the pi-aware simulator in DynamicComponent).
        if (pin !== null) {
          const hit: TraceResult = {
            arduinoPin: pin,
            crossedActiveDevice: false,
            boardId: boardEp?.id ?? otherEp.componentId,
            ...(isBoardPin(pin) ? {} : { railName: otherEp.pinName }),
          };
          // A driven pad ends the search for this node — and, on a big shared
          // rail, ends a walk of every leg hanging off it.
          if (isBoardPin(pin)) {
            if (takeDriven(hit)) return { pins, boardHits, drivenHit, chipPin, drivenAll };
          } else {
            boardHits.push(hit);
          }
        }
        continue;
      }
      const otherComp = componentById(state.components, otherEp.componentId);
      if (!chipPin && isChipPinSource(otherComp?.metadataId, otherEp.pinName)) {
        chipPin = { id: otherEp.componentId, pin: otherEp.pinName };
      }
      if (!local.has(pinKey(otherEp.componentId, otherEp.pinName))) {
        queue.push({ componentId: otherEp.componentId, pinName: otherEp.pinName });
      }
    }
  }
  return { pins, boardHits, drivenHit, chipPin, drivenAll };
}

/** Capacitors among the passives: they block a DC level (see conductsDc). */
const CAPACITOR_BASE = new Set(['capacitor', 'capacitor-electrolytic', 'analog-capacitor']);

/**
 * A two-pin part a logic level passes through at DC: a resistor or an
 * inductor. Not a capacitor, which blocks it, and not a transistor's C-B pair,
 * which PASSIVE_PIN_PAIRS lists for another purpose.
 */
function conductsDc(metadataId: string): boolean {
  if (!PASSIVE_PIN_PAIRS[metadataId] || isActiveDevice(metadataId)) return false;
  return !CAPACITOR_BASE.has(PRESET_TO_BASE[metadataId] ?? metadataId);
}

/**
 * A part pin a level passes by without anything else holding it: wiring (a
 * breadboard hole, a junction) or a two-terminal passive.
 */
function isPassThroughPin(p: NodeInfo['pins'][number]): boolean {
  const comp = p.comp;
  if (!comp) return false;
  if (isJunction(comp.metadataId) || breadboardGroupKey(comp.metadataId, p.pinName) !== null) return true;
  return PASSIVE_PIN_PAIRS[comp.metadataId] !== undefined && !isActiveDevice(comp.metadataId);
}

/**
 * Every board GPIO pad a logic level on (componentId, pinName) reaches at DC:
 * the pads on its node, and on the nodes past each resistor or inductor on
 * the way, never past a capacitor or an active part. The walk leaves only a
 * node of wiring, passives and GPIO pads: not one a supply or ground pad sits
 * on (a pull-up or a divider's low leg ends there), nor one any other part
 * holds (a battery's terminal, a chip's pin), so two lines pulled up to one
 * supply are not one line. Up to MAX_HOPS parts deep.
 *
 * The walk above answers ONE pad per question, the nearest, which is right for
 * "which pin drives this part" and wrong for "which boards share this wire":
 * a 10k/20k divider from an Uno's 5 V TX into an ESP32's 3.3 V RX, the
 * textbook level shifter, answered the Uno's pad from the Uno's side of the
 * 10k and never crossed it, so the bus fabric linked nothing
 * (velxio/velxio-prod#189).
 *
 * `rails` are the names of the supply and ground pads the walk ends on, the
 * nearest first: what holds a line that no pin drives.
 */
export function boardPadsAcrossResistors(
  state: TraceState,
  componentId: string,
  pinName: string,
): { gpio: Array<{ boardId: string; pin: number; onNode: boolean }>; rails: string[] } {
  const gpio: Array<{ boardId: string; pin: number; onNode: boolean }> = [];
  const rails: string[] = [];
  const have = new Set<string>();
  const visited = new Set<string>();
  const seen = new Map<string, number>();
  let frontier = [{ componentId, pinName }];
  for (let depth = 0; depth <= MAX_HOPS && frontier.length > 0; depth++) {
    const next: Array<{ componentId: string; pinName: string }> = [];
    for (const start of frontier) {
      if (visited.has(pinKey(start.componentId, start.pinName))) continue;
      const node = collectNode(state, start.componentId, start.pinName, seen, depth, undefined, true);
      for (const p of node.pins) visited.add(pinKey(p.componentId, p.pinName));
      for (const hit of node.drivenAll) {
        if (!hit.boardId || !isBoardPin(hit.arduinoPin)) continue;
        const k = `${hit.boardId}\u0000${hit.arduinoPin}`;
        if (have.has(k)) continue;
        have.add(k);
        gpio.push({ boardId: hit.boardId, pin: hit.arduinoPin, onNode: depth === 0 });
      }
      for (const hit of node.boardHits) if (hit.railName) rails.push(hit.railName);
      // A supply or ground node, or one another part holds: the level is
      // that node's, and stops here.
      if (node.boardHits.length > 0 || !node.pins.every(isPassThroughPin)) continue;
      for (const p of node.pins) {
        if (!p.comp || !conductsDc(p.comp.metadataId)) continue;
        const pair = PASSIVE_PIN_PAIRS[p.comp.metadataId]!;
        const far = p.pinName === pair[0] ? pair[1] : p.pinName === pair[1] ? pair[0] : null;
        if (far !== null && !visited.has(pinKey(p.comp.id, far))) next.push({ componentId: p.comp.id, pinName: far });
      }
    }
    frontier = next;
  }
  return { gpio, rails };
}

/**
 * The board GPIO owning this component pin, or null when the walk reached a
 * supply pad, a custom-chip net, or nothing at all. This is the shape a caller
 * that wants to talk to REAL hardware wants: a rail and a synthetic chip pin
 * are both "not a GPIO on this board".
 *
 * `boardId` is a PREFERENCE the walk honours on the node, not just a filter on
 * the way out: when one net reaches two boards' GPIOs (a sensor shared by two
 * MCUs) the caller asking about board A gets A's pad, and only a net that
 * truly never reaches A answers null for it.
 */
export function traceBoardGpio(
  state: TraceState,
  componentId: string,
  pinName: string,
  boardId?: string,
): number | null {
  return traceBoardPad(state, componentId, pinName, boardId)?.arduinoPin ?? null;
}

/** The same pad with what the walk crossed on its way to it. */
export function traceBoardPad(
  state: TraceState,
  componentId: string,
  pinName: string,
  boardId?: string,
): TraceResult | null {
  const hit = walk(state, componentId, pinName, 0, false, new Map(), true, boardId);
  if (!isBoardPin(hit.arduinoPin)) return null;
  if (boardId !== undefined && hit.boardId !== undefined && hit.boardId !== boardId) return null;
  return hit;
}

/**
 * The board pads on the node of (componentId, pinName) itself: the ones a
 * wire, a breadboard strip or a socket joins it to, without crossing any
 * part. `gpio` are board signal pins; `rails` are the other pads, supply,
 * ground or reset (arduinoPin -1, each with its railName).
 *
 * traceDetailed answers one pad and crosses resistors to find it, so there a
 * rail behind a pull-up and a rail on the wire look alike. A caller that
 * needs to know the level a supply holds this very node at asks this.
 */
export function boardPadsOnNode(
  state: TraceState,
  componentId: string,
  pinName: string,
): { gpio: TraceResult[]; rails: TraceResult[] } {
  const node = collectNode(state, componentId, pinName, new Map(), 0, undefined, true);
  return { gpio: node.drivenAll, rails: node.boardHits };
}

/**
 * The node of (componentId, pinName) itself, as boardPadsOnNode walks it: the
 * part pins on it (the pin itself included, `metadataId` undefined for an id
 * no component has) and whether a board pad is on it.
 */
export function partPinsOnNode(
  state: TraceState,
  componentId: string,
  pinName: string,
): { pins: Array<{ componentId: string; pinName: string; metadataId: string | undefined }>; boardPad: boolean } {
  const node = collectNode(state, componentId, pinName, new Map(), 0, undefined, true);
  return {
    pins: node.pins.map((p) => ({ componentId: p.componentId, pinName: p.pinName, metadataId: p.comp?.metadataId })),
    boardPad: node.drivenAll.length > 0 || node.boardHits.length > 0,
  };
}

/** A signal pad of a board, and what the first wire that ends on it calls it. */
export interface BoardPad {
  readonly boardId: string;
  readonly pin: number;
  /** Undefined for a pad no wire ends on: its board sits on a socket. */
  readonly pinName: string | undefined;
}

/**
 * The signal pads of boards that are one line on the bench, for each line that
 * has two of them or more: joined by wires, breadboard strips and sockets, and
 * by no part between them. `rails` are the names of the other pads on the line
 * (supply, ground, reset).
 *
 * A pad ends the walk of a node, and two nodes that share one are one line: a
 * board wired between two others.
 */
export function joinedBoardPads(state: TraceState): Array<{ pads: BoardPad[]; rails: string[] }> {
  interface Line {
    readonly pads: Map<string, BoardPad>;
    readonly rails: string[];
  }
  const names = new Map<string, string>();
  const padOf = (componentId: string, pinName: string): { boardId: string; pin: number } | null => {
    const kind = state.boards.find((b) => b.id === componentId)?.boardKind;
    const pin = kind === undefined ? null : boardPinToNumber(kind, pinName);
    return pin !== null && isBoardPin(pin) ? { boardId: componentId, pin } : null;
  };
  const keyOf = (pad: { boardId: string; pin: number }): string =>
    pinKey(pad.boardId, String(pad.pin));
  for (const w of state.wires) {
    for (const end of [w.start, w.end]) {
      const pad = padOf(end.componentId, end.pinName);
      if (pad && !names.has(keyOf(pad))) names.set(keyOf(pad), end.pinName);
    }
  }
  const lines = new Map<string, Line>();
  const visited = new Set<string>();
  for (const { start } of state.wires) {
    if (visited.has(pinKey(start.componentId, start.pinName))) continue;
    const node = collectNode(
      state,
      start.componentId,
      start.pinName,
      new Map(),
      0,
      undefined,
      true,
    );
    for (const p of node.pins) visited.add(pinKey(p.componentId, p.pinName));
    const own = padOf(start.componentId, start.pinName);
    const pads = node.drivenAll.map((hit) => ({ boardId: hit.boardId!, pin: hit.arduinoPin! }));
    const line: Line = { pads: new Map(), rails: node.boardHits.map((hit) => hit.railName ?? '') };
    for (const pad of own ? [own, ...pads] : pads) {
      const key = keyOf(pad);
      const had = lines.get(key);
      if (had && had !== line) {
        for (const [k, p] of had.pads) line.pads.set(k, p);
        line.rails.push(...had.rails);
      } else {
        line.pads.set(key, { ...pad, pinName: names.get(key) });
      }
      for (const k of line.pads.keys()) lines.set(k, line);
    }
  }
  return [...new Set(lines.values())]
    .filter((line) => line.pads.size > 1)
    .map((line) => ({ pads: [...line.pads.values()], rails: line.rails }));
}
