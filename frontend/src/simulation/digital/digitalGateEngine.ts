/**
 * digitalGateEngine — evaluate a board-less DIGITAL circuit (logic gates +
 * switches + LEDs + power rails) on the event-driven settle kernel instead of
 * ngspice B-sources. Phase 1 of project/digital-gate-engine/.
 *
 * It reuses the multichip-bus substrate (customChips/{busLogic,busNets,
 * busKernel} + PinManager): every wire-connected set of pins becomes one bus
 * net key, each primitive contributes a driver (or, for gates, an event-driven
 * compute), and busKernel.settle() ripples the network to its fixed point. The
 * same kernel that boots a Z80 over a chip bus evaluates the gate network — so a
 * 4-bit ripple adder settles exactly, which the cascaded-B-source SPICE model
 * does not (00-problem-analysis.md).
 *
 * Digital abstraction of the analog scaffolding the examples use:
 *   - signal-generator SIG = its waveform against the gates' 2.5 V threshold
 *     (see generatorWave): a DC generator on 5 V (the examples' convention) is
 *     the 5 V rail, STRONG 1, and one on 0 V is ground; a square or sine that
 *     crosses 2.5 V is a clock the network steps through in time (advance).
 *     Its GND pin = node 0.
 *   - a resistor with one end on GND  = PULL 0 on the other net (pull-down).
 *   - a resistor with one end on rail = PULL 1 on the other net (pull-up).
 *   - a resistor between two signal nets = pass-through (the nets merge).
 *   - a slide-switch joins its common (pin 2) with the selected throw, both
 *     ways, like the wire it is (attachSwitch); its other throw is open.
 *   - a gate computes its boolean and drives Y STRONG.
 *   - an LED is a pure sink: it reads its anode net (lit iff the net is 1).
 *
 * A circuit with a flip-flop and no board may hold more than these (see
 * isBenchPart): a flip-flop exists on this engine alone, so such a circuit
 * must not leave it for a part that is the same scaffolding under another
 * catalogue id.
 *
 * `buildDigitalNetwork` returns a controller: drive switches, read LED/net
 * levels. It does not touch the DOM or the store — the app layer (Phase 2)
 * wires those in.
 */
import { PinManager } from '../PinManager';
import { resolveBusNetWithout, setBusDrive } from '../customChips/busNets';
import { HIGHZ_DRIVE, Strength, type Drive } from '../customChips/busLogic';
import { isJunction } from '../../utils/junction';
import { breadboardGroupKey, isBreadboard } from '../../utils/breadboardNets';
import { logicGateLinks, PASSIVE_PRESETS } from '../spice/componentToSpice';
import { parseValueWithUnits } from '../spice/valueParser';

const STRONG = (v: 0 | 1): Drive => ({ value: v, strength: Strength.STRONG });
const PULL = (v: 0 | 1): Drive => ({ value: v, strength: Strength.PULL });

export interface DigitalComponent {
  id: string;
  /** Raw example type (`velxio-logic-gate-and`, `wokwi-slide-switch`, …). */
  type?: string;
  /** Store-normalised id (`logic-gate-and`, `slide-switch`, …). */
  metadataId?: string;
  properties?: Record<string, unknown>;
}
export interface DigitalWire {
  start: { componentId: string; pinName: string };
  end: { componentId: string; pinName: string };
}

/**
 * Canonical kind for a component, tolerant of both shapes: the raw example data
 * carries `type: 'velxio-logic-gate-and'` / `'wokwi-led'`, the loaded store
 * carries `metadataId: 'logic-gate-and'` / `'led'`. Strip the vendor prefixes so
 * both resolve to the same kind.
 */
function kindOf(c: DigitalComponent): string {
  const raw = String(c.metadataId ?? c.type ?? '');
  return raw.replace(/^velxio-/, '').replace(/^wokwi-/, '');
}

// Boolean primitives (match parts/LogicGateParts.ts; XOR = parity).
const OPS: Record<string, (b: boolean[]) => boolean> = {
  and: (b) => b.every(Boolean),
  or: (b) => b.some(Boolean),
  nand: (b) => !b.every(Boolean),
  nor: (b) => !b.some(Boolean),
  xor: (b) => b.filter(Boolean).length % 2 === 1,
  xnor: (b) => b.filter(Boolean).length % 2 === 0,
  not: (b) => !b[0],
  buffer: (b) => !!b[0],
};

/** Parse a normalised gate kind `logic-gate-<base>(-<n>)?` into pins + fn. */
function parseGate(kind: string): { inputs: string[]; fn: (b: boolean[]) => boolean } | null {
  const m = /^logic-gate-([a-z]+)(?:-(\d))?$/.exec(kind);
  if (!m) return null;
  const base = m[1];
  const fn = OPS[base];
  if (!fn) return null;
  if (base === 'not' || base === 'buffer') return { inputs: ['A'], fn };
  const n = m[2] ? Number(m[2]) : 2;
  const inputs = ['A', 'B', 'C', 'D'].slice(0, n);
  return { inputs, fn };
}

// Edge-triggered flip-flops (match parts/LogicGateParts.ts edgeTriggeredFF):
// sample the data inputs on the rising edge of CLK, drive Q + Qbar. They hold
// state between edges and so break combinational loops (a counter / shift
// register feeds Q back without the settle kernel oscillating).
const FF: Record<string, { data: string[]; sample: (q: boolean, inputs: boolean[]) => boolean }> = {
  'flip-flop-d': { data: ['D'], sample: (_q, [d]) => d },
  'flip-flop-t': { data: ['T'], sample: (q, [t]) => (t ? !q : q) },
  'flip-flop-jk': { data: ['J', 'K'], sample: (q, [j, k]) => (j && k ? !q : j ? true : k ? false : q) },
};

const isGate = (t: string) => t.startsWith('logic-gate-');
const isFlipFlop = (t: string) => t in FF;
const isSwitch = (t: string) => t === 'slide-switch';
const isLed = (t: string) => t === 'led';
const isResistor = (t: string) => t === 'resistor';
const isPower = (t: string) => t === 'signal-generator';

// ── What a board-less circuit with a flip-flop may hold beside the primitives ─
//
// ngspice has no flip-flop (no edge at an operating point, no mapper), so a
// circuit that leaves this engine leaves its flip-flops dead: Q never moves.
// And small things made a circuit leave it: the bench supply as the rail in
// place of a DC generator, a "220 ohm" resistor of the catalogue in place of
// the plain one, a 74HC package in place of single gates, a breadboard under
// the parts. Each is the scaffolding of the header under another catalogue
// id, so a circuit with a flip-flop and no board keeps them here:
//   - a fixed-value resistor is the resistor;
//   - the bench supply set to DC is a rail (HIGH from the gates' threshold
//     up) and its return is ground, as a DC generator is;
//   - a 74HC gate package is its gates, powered as the netlist powers it: a
//     VCC pin that is unwired or on a net nothing holds is on the logic rail,
//     and one held LOW leaves every output LOW;
//   - a breadboard is the wires its strips are.
// A circuit with no flip-flop that holds one of these stays on ngspice, where
// its gates are modelled and it works as it did. So does any canvas with a
// board: there these parts are the board's circuit, ngspice is where the
// board's pins meet them, and this engine's network knows no board pin (a
// 74HC package beside an Arduino has no other model than its netlist one).

/** A fixed-value resistor of the catalogue: the plain resistor with its value set. */
const isPresetResistor = (t: string) => PASSIVE_PRESETS[t] === 'resistor' || t === 'resistor-us';
const isAnyResistor = (t: string) => isResistor(t) || isPresetResistor(t);

/** The 74HC gate packages, by the boolean their gates compute (OPS). */
const IC_OPS: Record<string, string> = {
  'ic-74hc00': 'nand',
  'ic-74hc02': 'nor',
  'ic-74hc04': 'not',
  'ic-74hc08': 'and',
  'ic-74hc14': 'not',
  'ic-74hc32': 'or',
  'ic-74hc86': 'xor',
};
const isGateIc = (t: string) => t in IC_OPS;

/** The pins the bench supply's element may carry, as its SPICE mapper reads them. */
const SUPPLY_POS = ['+', 'SIG', 'VCC'] as const;
const SUPPLY_NEG = ['\u2212', '-', 'GND'] as const;

/** The bench supply set to DC: a rail. Set to AC it is a waveform ngspice solves. */
function isDcSupply(c: DigitalComponent): boolean {
  return kindOf(c) === 'power-supply' && String(c.properties?.mode ?? 'dc').toLowerCase() !== 'ac';
}

/** The level the bench supply set to DC holds its positive pin at: HIGH from
 *  the gates' threshold up. */
export function dcSupplyLevel(properties: Record<string, unknown> | undefined): 0 | 1 {
  return parseValueWithUnits(properties?.voltage, 5) >= LOGIC_THRESHOLD_V ? 1 : 0;
}

/** A part a circuit with a flip-flop may hold beside the primitives (see above). */
function isBenchPart(c: DigitalComponent): boolean {
  const t = kindOf(c);
  return isPresetResistor(t) || isGateIc(t) || isDcSupply(c) || isBreadboard(t);
}

// ── Signal generators ───────────────────────────────────────────────────────

/**
 * The input threshold of the gates on a board-less deck: the SPICE gate
 * models switch at vcc / 2 (componentToSpice, logic gates), and a board-less
 * deck runs at 5 V.
 */
export const LOGIC_THRESHOLD_V = 2.5;

/**
 * What a signal generator's SIG is to the gates: a constant level, or a level
 * that changes at known instants. `edges` lists the changes of one period, at
 * times in (0, period], each with the level it leaves; the level at t = 0 is
 * `initial`.
 */
export type GeneratorWave =
  | { kind: 'constant'; level: 0 | 1 }
  | {
      kind: 'periodic';
      initial: 0 | 1;
      period: number;
      edges: ReadonlyArray<{ t: number; level: 0 | 1 }>;
    };

/**
 * A generator's waveform against LOGIC_THRESHOLD_V, read the way the SPICE
 * mapper reads it (componentToSpice, 'signal-generator': the same defaults,
 * values with units). A square is PULSE(offset - amplitude, offset +
 * amplitude) HIGH for the first half of each period; a sine is SIN(offset,
 * amplitude, frequency). Treating every generator as the 5 V rail meant a
 * counter clocked by a 1 Hz square never counted and a 0 V generator was a
 * logic 1 (velxio/velxio-prod#146).
 */
export function generatorWave(properties: Record<string, unknown> | undefined): GeneratorWave {
  const props = properties ?? {};
  const waveform = String(props.waveform ?? 'sine').toLowerCase();
  const freq = parseValueWithUnits(props.frequency, 1000);
  const amp = parseValueWithUnits(props.amplitude, 1);
  const off = parseValueWithUnits(props.offset, 0);
  const at = (v: number): 0 | 1 => (v >= LOGIC_THRESHOLD_V ? 1 : 0);
  if (waveform === 'dc' || !Number.isFinite(amp) || amp === 0) return { kind: 'constant', level: at(off) };
  if (!(freq > 0) || !Number.isFinite(freq)) {
    // No period: the level the source starts at, as a transient would see it.
    return { kind: 'constant', level: waveform === 'square' ? at(off + amp) : at(off) };
  }
  const period = 1 / freq;
  if (waveform === 'square') {
    const hi = at(off + amp);
    const lo = at(off - amp);
    if (hi === lo) return { kind: 'constant', level: hi };
    return { kind: 'periodic', initial: hi, period, edges: [{ t: period / 2, level: lo }, { t: period, level: hi }] };
  }
  // Sine: off + amp * sin(wt) crosses the threshold where sin(wt) = x.
  const x = (LOGIC_THRESHOLD_V - off) / amp;
  if (x >= 1 || x <= -1) {
    // Never crosses (a tangent touch is no crossing): the level of its offset.
    return { kind: 'constant', level: at(off) };
  }
  const w = 2 * Math.PI * freq;
  const a = Math.asin(x);
  const tOf = (theta: number): number => {
    const t = ((theta % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI) / w;
    return t > 0 ? t : period;
  };
  // At a the value is rising through the threshold when amp > 0; at pi - a
  // it falls (and the other way round for a negative amplitude).
  const up: 0 | 1 = amp > 0 ? 1 : 0;
  const edges = [
    { t: tOf(a), level: up },
    { t: tOf(Math.PI - a), level: (1 - up) as 0 | 1 },
  ].sort((p, q) => p.t - q.t);
  return { kind: 'periodic', initial: at(off), period, edges };
}

/** Components this engine understands. Anything else => analog => bail.
 *  A junction is pure connectivity (union-find handles the shared pin), so it
 *  must not push an otherwise all-digital circuit onto the analog path. */
function isDigitalPrimitive(t: string): boolean {
  return isGate(t) || isFlipFlop(t) || isSwitch(t) || isLed(t) || isResistor(t) || isPower(t)
    || isJunction(t);
}

/** The engine's switch, read like chipBusEnabled / mixedmode: `?digitalgates=`
 *  or localStorage `velxio.digitalgates` set to on / off. ON by default since
 *  4f4ee0bf (2026-06-05); `off` sends all-digital circuits back to ngspice. */
export function digitalGatesEnabled(): boolean {
  try {
    if (typeof window !== 'undefined' && window.location) {
      const q = new URLSearchParams(window.location.search).get('digitalgates');
      if (q === 'on' || q === '1' || q === 'true') return true;
      if (q === 'off' || q === '0' || q === 'false') return false;
    }
    if (typeof localStorage !== 'undefined') {
      const v = localStorage.getItem('velxio.digitalgates');
      if (v === 'on' || v === '1' || v === 'true') return true;
      if (v === 'off' || v === '0' || v === 'false') return false;
    }
  } catch {
    /* missing globals in tests / SecurityError — fall through */
  }
  // On by default: all-digital gate circuits are evaluated exactly + instantly by
  // the event-driven engine (the ngspice B-source path could not light a 4-bit
  // adder). Only pure all-digital-with-a-gate circuits take this path; mixed /
  // analog circuits stay on ngspice. Override with ?digitalgates=off.
  return true;
}

/**
 * True iff every component is a digital primitive AND at least one is a logic
 * gate. The gate requirement keeps the engine from claiming degenerate analog
 * circuits that happen to use only {source, resistor, LED} with no logic — those
 * stay on ngspice.
 *
 * `boardless` says the canvas holds no board. A canvas with no board and a
 * flip-flop may also hold the bench parts (isBenchPart): there the circuit
 * is this engine's or its flip-flops are dead. Left out (false), the answer
 * is the one for the primitives alone.
 */
export function isAllDigital(components: DigitalComponent[], boardless = false): boolean {
  if (components.length === 0) return false;
  const bench = boardless && components.some((c) => isFlipFlop(kindOf(c)));
  if (!components.every((c) => isDigitalPrimitive(kindOf(c)) || (bench && isBenchPart(c)))) return false;
  return components.some((c) => isGate(kindOf(c)) || isFlipFlop(kindOf(c)));
}

// Endpoint key. A printable separator (NOT a space — a lone space gets stored
// as a NUL byte by the edit tools, turning the source into a git-binary).
const epKey = (compId: string, pin: string) => `${compId}::${pin}`;

/**
 * A slide switch as the wire it is: pin 2, the common, joined to pin 1 at
 * value 0 or to pin 3 at value 1, both ways. Each side of the closed contact
 * is driven with what the other side resolves to without the switch, at that
 * strength, so a common on GND pulls the selected throw low and a common on a
 * gate input takes the level of the throw. The switch used to drive only its
 * common, with the throw's level: wired as the textbook SR-latch debouncer
 * (common to ground, the throws on the pulled-up S-bar and R-bar inputs) that
 * was two strong drivers fighting on the ground net (contention, resolved X)
 * while the throws never moved, so the latch never set (velxio/velxio-prod
 * #147). A throw that isn't wired leaves the common floating (any pull
 * resistor then decides), as the SPICE model omits an unwired leg; the throw
 * not selected is open.
 *
 * Returns `apply`, which re-drives both sides for the switch's current value;
 * it also runs on every level change of the three nets.
 */
function attachSwitch(
  pm: PinManager,
  c: DigitalComponent,
  netKey: (compId: string, pin: string) => number,
  wiredPins: ReadonlySet<string>,
  valueOf: () => 0 | 1,
): () => void {
  const common = netKey(c.id, '2');
  const throws = { '1': netKey(c.id, '1'), '3': netKey(c.id, '3') } as const;
  const asDrive = (r: ReturnType<typeof resolveBusNetWithout>): Drive =>
    r.v === 'Z' ? HIGHZ_DRIVE : { value: r.v === '1' ? 1 : 0, strength: r.strength };
  const apply = () => {
    const selected = valueOf() === 1 ? '3' : '1';
    for (const pin of ['1', '3'] as const) {
      if (pin !== selected && throws[pin] !== common) {
        setBusDrive(pm, throws[pin], `${c.id}::pass${pin}`, HIGHZ_DRIVE);
      }
    }
    const t = throws[selected];
    if (!wiredPins.has(epKey(c.id, selected)) || t === common) {
      setBusDrive(pm, common, `${c.id}::pass`, HIGHZ_DRIVE);
      return;
    }
    const fromCommon = asDrive(resolveBusNetWithout(common, `${c.id}::pass`));
    const fromThrow = asDrive(resolveBusNetWithout(t, `${c.id}::pass${selected}`));
    setBusDrive(pm, t, `${c.id}::pass${selected}`, fromCommon);
    setBusDrive(pm, common, `${c.id}::pass`, fromThrow);
  };
  for (const net of new Set([common, throws['1'], throws['3']])) pm.onPinChange(net, () => apply());
  return apply;
}

// ── Union-find over wire endpoints ──────────────────────────────────────────
class UnionFind {
  private parent = new Map<string, string>();
  find(x: string): string {
    let r = this.parent.get(x);
    if (r === undefined) {
      this.parent.set(x, x);
      return x;
    }
    while (r !== this.parent.get(r)) {
      const gp = this.parent.get(r)!;
      this.parent.set(r, this.parent.get(gp)!);
      r = gp;
    }
    return r;
  }
  union(a: string, b: string): void {
    const ra = this.find(a), rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
}

export interface DigitalNetwork {
  /** True if every component was a digital primitive or a bench part
   *  (isBenchPart); else nothing was built. */
  ok: boolean;
  pinManager: PinManager;
  /** Resolve a component pin to its bus-net key (or undefined). */
  netOf(componentId: string, pin: string): number | undefined;
  /** Read a net's resolved logic level. */
  readNet(net: number): 0 | 1;
  /** Read an LED's lit state (its anode net level). */
  readLed(ledId: string): 0 | 1;
  /** Set a slide-switch open/closed and re-settle. */
  setSwitch(switchId: string, value: 0 | 1): void;
  /** All LED ids in the network. */
  ledIds: string[];
  /** True when a generator's level changes in time (a square or a sine that
   *  crosses the threshold): the network then needs `advance` to run. */
  hasClocks: boolean;
  /** The network's own time, in seconds since it was built. */
  now(): number;
  /**
   * Run the clocks to `toSec`: every generator edge up to then, in time order,
   * each settled before the next. At most `maxEdges` edges per call; past
   * that the network stops at the last edge it applied (its time runs slower
   * than asked, and no edge is skipped). Returns the time reached.
   */
  advance(toSec: number, maxEdges?: number): number;
  /** The share of the last `advance` an LED's anode spent HIGH (its
   *  brightness under a clock); its level when no time has passed. */
  ledDuty(ledId: string): number;
}

/** Edges `advance` applies per call unless told otherwise. */
export const MAX_EDGES_PER_ADVANCE = 1000;

/**
 * Build the digital network. Returns `{ ok:false }` (and drives nothing) if any
 * component is neither a digital primitive nor a bench part (isBenchPart):
 * that circuit belongs to ngspice. Whether a canvas is this engine's at all is
 * isAllDigital's question, which also looks at the boards; this builds what
 * it is given.
 */
export function buildDigitalNetwork(
  components: DigitalComponent[],
  wires: DigitalWire[],
  pinManager?: PinManager,
): DigitalNetwork {
  const pm = pinManager ?? new PinManager();
  const noop: DigitalNetwork = {
    ok: false, pinManager: pm,
    netOf: () => undefined, readNet: () => 0, readLed: () => 0, setSwitch: () => {}, ledIds: [],
    hasClocks: false, now: () => 0, advance: () => 0, ledDuty: () => 0,
  };
  if (components.some((c) => !isDigitalPrimitive(kindOf(c)) && !isBenchPart(c))) return noop;

  const byId = new Map(components.map((c) => [c.id, c]));
  // A hole of a breadboard is its strip: every hole of one strip is one node.
  const padKey = (compId: string, pin: string): string => {
    const c = byId.get(compId);
    const t = c ? kindOf(c) : '';
    const strip = t && isBreadboard(t) ? breadboardGroupKey(t, pin) : null;
    return strip !== null ? epKey(compId, `strip:${strip}`) : epKey(compId, pin);
  };
  const uf = new UnionFind();
  const wiredPins = new Set<string>();
  for (const w of wires) {
    uf.union(padKey(w.start.componentId, w.start.pinName), padKey(w.end.componentId, w.end.pinName));
    wiredPins.add(epKey(w.start.componentId, w.start.pinName));
    wiredPins.add(epKey(w.end.componentId, w.end.pinName));
  }

  const pinNet = (compId: string, pin: string) => uf.find(padKey(compId, pin));

  // Each source's level in time and the two pins it sits on. A generator's
  // waveform (generatorWave) on SIG and GND; the bench supply set to DC, a
  // constant on the pins its element carries. A constant one is a rail: its
  // positive pin is the 5 V rail at 1 and ground at 0; one whose level moves
  // is a signal net like any gate output.
  const waves = new Map<string, GeneratorWave>();
  const terminals = new Map<string, { pos: string; neg: string }>();
  const wiredName = (id: string, names: readonly string[]): string =>
    names.find((n) => wiredPins.has(epKey(id, n))) ?? names[0]!;
  for (const c of components) {
    if (isPower(kindOf(c))) {
      waves.set(c.id, generatorWave(c.properties));
      terminals.set(c.id, { pos: 'SIG', neg: 'GND' });
    } else if (isDcSupply(c)) {
      waves.set(c.id, { kind: 'constant', level: dcSupplyLevel(c.properties) });
      terminals.set(c.id, { pos: wiredName(c.id, SUPPLY_POS), neg: wiredName(c.id, SUPPLY_NEG) });
    }
  }

  // Identify the GND and rail roots from the sources.
  const findRailGnd = (gnd: Set<string>, rail: Set<string>) => {
    gnd.clear(); rail.clear();
    for (const [id, wave] of waves) {
      const at = terminals.get(id)!;
      gnd.add(pinNet(id, at.neg));
      if (wave.kind === 'constant') (wave.level === 1 ? rail : gnd).add(pinNet(id, at.pos));
    }
  };
  const gndRoots = new Set<string>();
  const railRoots = new Set<string>();
  findRailGnd(gndRoots, railRoots);
  const isGnd = (root: string) => gndRoots.has(root);
  const isRail = (root: string) => railRoots.has(root);

  // Pass-through resistor merge (neither end on rail/gnd), then recompute roots.
  for (const c of components) {
    if (!isAnyResistor(kindOf(c))) continue;
    const r1 = pinNet(c.id, '1'), r2 = pinNet(c.id, '2');
    const special = (r: string) => isGnd(r) || isRail(r);
    if (!special(r1) && !special(r2)) uf.union(epKey(c.id, '1'), epKey(c.id, '2'));
  }
  findRailGnd(gndRoots, railRoots);

  // Assign an integer key per net root.
  const keyOf = new Map<string, number>();
  let nextKey = 1;
  const netKey = (compId: string, pin: string): number => {
    const root = pinNet(compId, pin);
    let k = keyOf.get(root);
    if (k === undefined) { k = nextKey++; keyOf.set(root, k); }
    return k;
  };
  const netOf = (compId: string, pin: string): number | undefined => {
    if (!byId.has(compId)) return undefined;
    return netKey(compId, pin);
  };

  // ── Static drivers: rail, gnd, pull resistors ──────────────────────────────
  // A generator's SIG starts at its level at t = 0; a clock's later edges come
  // from `advance`.
  for (const [id, wave] of waves) {
    const at = terminals.get(id)!;
    setBusDrive(pm, netKey(id, at.pos), `${id}::SIG`, STRONG(wave.kind === 'constant' ? wave.level : wave.initial));
    setBusDrive(pm, netKey(id, at.neg), `${id}::GND`, STRONG(0)); // node 0
  }
  for (const c of components) {
    if (!isAnyResistor(kindOf(c))) continue;
    const r1 = pinNet(c.id, '1'), r2 = pinNet(c.id, '2');
    if (isGnd(r1) && !isGnd(r2)) setBusDrive(pm, netKey(c.id, '2'), `${c.id}::pd`, PULL(0));
    else if (isGnd(r2) && !isGnd(r1)) setBusDrive(pm, netKey(c.id, '1'), `${c.id}::pd`, PULL(0));
    else if (isRail(r1) && !isRail(r2)) setBusDrive(pm, netKey(c.id, '2'), `${c.id}::pu`, PULL(1));
    else if (isRail(r2) && !isRail(r1)) setBusDrive(pm, netKey(c.id, '1'), `${c.id}::pu`, PULL(1));
    // else: pass-through (already merged) — contributes no driver.
  }

  // ── Switches: SPDT. Pin 2 is the common; it is joined both ways to pin 1 at
  // value=0 or pin 3 at value=1 (attachSwitch). A throw that isn't wired
  // leaves the common floating (any pull resistor then decides), mirroring
  // the SPICE model which omits an unwired leg.
  const switchState = new Map<string, 0 | 1>();
  const switches = new Map<string, () => void>();
  for (const c of components) {
    if (!isSwitch(kindOf(c))) continue;
    const valueOf = () => switchState.get(c.id) ?? (Number(c.properties?.value) === 1 ? 1 : 0);
    switches.set(c.id, attachSwitch(pm, c, netKey, wiredPins, valueOf));
  }
  const driveSwitch = (c: DigitalComponent) => switches.get(c.id)?.();
  for (const c of components) if (isSwitch(kindOf(c))) driveSwitch(c);

  // ── Gates: subscribe inputs, compute, drive Y (event-driven) ───────────────
  for (const c of components) {
    if (!isGate(kindOf(c))) continue;
    const spec = parseGate(kindOf(c));
    if (!spec) continue;
    const inNets = spec.inputs.map((p) => netKey(c.id, p));
    const outNet = netKey(c.id, 'Y');
    const st = inNets.map((n) => pm.getPinState(n));
    const update = () => setBusDrive(pm, outNet, `${c.id}::Y`, STRONG(spec.fn(st) ? 1 : 0));
    inNets.forEach((n, i) => pm.onPinChange(n, (_p, s) => { st[i] = s; update(); }));
    update();
  }

  // ── 74HC packages: each gate of the package, as the single gates above ─────
  for (const c of components) {
    const t = kindOf(c);
    const fn = OPS[IC_OPS[t] ?? ''];
    if (!fn) continue;
    // The package's supply, as the netlist takes it: a VCC pin left unwired,
    // or on a net nothing holds, is on the logic rail (NetlistBuilder's VCC
    // hint), so the package is powered. Held LOW (on ground, on a 0 V source)
    // it is off, and none of its outputs is HIGH.
    const vccNet = wiredPins.has(epKey(c.id, 'VCC')) ? netKey(c.id, 'VCC') : null;
    const powered = () => vccNet === null || resolveBusNetWithout(vccNet, '').v !== '0';
    const updates: Array<() => void> = [];
    for (const link of logicGateLinks(t) ?? []) {
      // A gate none of whose pins is wired is left out, as the netlist leaves
      // out a gate whose output goes nowhere.
      if (![...link.inputs, link.output].some((p) => wiredPins.has(epKey(c.id, p)))) continue;
      const inNets = link.inputs.map((p) => netKey(c.id, p));
      const outNet = netKey(c.id, link.output);
      const st = inNets.map((n) => pm.getPinState(n));
      const update = () => setBusDrive(pm, outNet, `${c.id}::${link.output}`, STRONG(powered() && fn(st) ? 1 : 0));
      inNets.forEach((n, i) => pm.onPinChange(n, (_p, s) => { st[i] = s; update(); }));
      updates.push(update);
      update();
    }
    if (vccNet !== null) {
      pm.onPinChange(vccNet, () => { for (const update of updates) update(); });
    }
  }

  // ── Flip-flops: sample data on the rising CLK edge, drive Q + Qbar ─────────
  // State is held between edges, so a Q->D feedback (counter / shift register)
  // does not oscillate the settle kernel — the clock edge is the only update.
  for (const c of components) {
    const spec = FF[kindOf(c)];
    if (!spec) continue;
    const clkNet = netKey(c.id, 'CLK');
    const dataNets = spec.data.map((p) => netKey(c.id, p));
    const qNet = netKey(c.id, 'Q');
    const qbarNet = netKey(c.id, 'Qbar');
    let prevClk = pm.getPinState(clkNet);
    let q = false;
    const dataSt = dataNets.map((n) => pm.getPinState(n));
    const emit = () => {
      setBusDrive(pm, qNet, `${c.id}::Q`, STRONG(q ? 1 : 0));
      setBusDrive(pm, qbarNet, `${c.id}::Qbar`, STRONG(q ? 0 : 1));
    };
    dataNets.forEach((n, i) => pm.onPinChange(n, (_p, s) => { dataSt[i] = s; }));
    pm.onPinChange(clkNet, (_p, s) => {
      if (!prevClk && s) { q = spec.sample(q, dataSt); emit(); }
      prevClk = s;
    });
    emit(); // drive initial Q / Qbar
  }

  // Re-drive switches now that rail levels have settled (a switch built before
  // its rail driver landed would have passed a stale 0).
  for (const c of components) if (isSwitch(kindOf(c))) driveSwitch(c);

  const ledIds = components.filter((c) => isLed(kindOf(c))).map((c) => c.id);

  // ── Time: the clocks and what the LEDs saw of them ─────────────────────────
  // Edge k of a clock with n edges per period is at floor(k / n) periods plus
  // the k % n-th edge time: integer indices, so no edge drifts or repeats
  // however long the network runs.
  let now = 0;
  const clocks: Array<{ id: string; net: number; wave: Extract<GeneratorWave, { kind: 'periodic' }>; next: number }> = [];
  for (const [id, wave] of waves) {
    if (wave.kind === 'periodic') clocks.push({ id, net: netKey(id, terminals.get(id)!.pos), wave, next: 0 });
  }
  const edgeTime = (ck: (typeof clocks)[number]): number => {
    const n = ck.wave.edges.length;
    return Math.floor(ck.next / n) * ck.wave.period + ck.wave.edges[ck.next % n]!.t;
  };
  // Per LED: its anode level, since when, and the HIGH time of the window
  // the current `advance` is filling.
  const leds = new Map<string, { level: boolean; since: number; high: number; duty: number }>();
  let windowStart = 0;
  for (const id of ledIds) {
    const net = netKey(id, 'A');
    const st = { level: pm.getPinState(net), since: 0, high: 0, duty: pm.getPinState(net) ? 1 : 0 };
    leds.set(id, st);
    pm.onPinChange(net, (_p, level) => {
      if (level === st.level) return;
      if (st.level) st.high += now - st.since;
      st.level = level;
      st.since = now;
    });
  }

  const advance = (toSec: number, maxEdges = MAX_EDGES_PER_ADVANCE): number => {
    windowStart = now;
    for (const st of leds.values()) {
      st.high = 0;
      st.since = now;
    }
    let applied = 0;
    let target = toSec;
    while (clocks.length > 0) {
      let first: (typeof clocks)[number] | null = null;
      let t = Infinity;
      for (const ck of clocks) {
        const te = edgeTime(ck);
        if (te < t) {
          t = te;
          first = ck;
        }
      }
      if (!first || t > target) break;
      if (applied >= maxEdges) {
        target = now; // out of budget: stop at the last edge applied
        break;
      }
      now = t;
      const edge = first.wave.edges[first.next % first.wave.edges.length]!;
      first.next++;
      setBusDrive(pm, first.net, `${first.id}::SIG`, STRONG(edge.level));
      applied++;
    }
    if (target > now) now = target;
    const span = now - windowStart;
    for (const st of leds.values()) {
      if (st.level) st.high += now - st.since;
      st.since = now;
      st.duty = span > 0 ? st.high / span : st.level ? 1 : 0;
    }
    return now;
  };

  return {
    ok: true,
    pinManager: pm,
    netOf,
    readNet: (net) => (pm.getPinState(net) ? 1 : 0),
    readLed: (ledId) => (pm.getPinState(netKey(ledId, 'A')) ? 1 : 0),
    setSwitch: (switchId, value) => {
      switchState.set(switchId, value);
      const c = byId.get(switchId);
      if (c) driveSwitch(c);
    },
    ledIds,
    hasClocks: clocks.length > 0,
    now: () => now,
    advance,
    ledDuty: (ledId) => leds.get(ledId)?.duty ?? 0,
  };
}

// ── Phase 3: mixed digital/analog boundary ──────────────────────────────────

export interface MixedNetwork {
  ok: boolean;
  pinManager: PinManager;
  netOf(componentId: string, pin: string): number | undefined;
  readNet(net: number): 0 | 1;
  setSwitch(switchId: string, value: 0 | 1): void;
  /** Nets that bridge a digital pin (gate/switch) and an analog pin. These are
   *  where the two motors hand off. */
  boundaryNets: number[];
  /** Digital-side level of a boundary net — what to drive into ngspice as a
   *  0 / Vcc voltage source on that node (digital -> analog). */
  readBoundary(net: number): 0 | 1;
  /** Push an analog-side level (ngspice's threshold-converted node voltage) onto
   *  a boundary net so the gates downstream re-evaluate (analog -> digital). */
  setBoundaryInput(net: number, level: 0 | 1): void;
}

/**
 * Build the digital half of a MIXED circuit and expose its boundary with the
 * analog (ngspice) domain. Unlike buildDigitalNetwork it does NOT bail on
 * non-primitive components — those are the analog side; their pins simply mark
 * the nets they touch as boundary. The caller (the ngspice coupler) reads the
 * digital-driven boundary nets to seed voltage sources, and pushes ngspice's
 * solved+thresholded boundary voltages back via setBoundaryInput, iterating to a
 * fixed point. Settle on the digital side is the same exact kernel as the
 * all-digital path.
 *
 * Phase 3 core: the boundary handoff + digital settle, verifiable headlessly
 * (the analog side is supplied by the test). Wiring it to the live ngspice
 * netlist is the follow-up (needs the browser solver; the node loader is broken
 * by a pre-existing path bug).
 */
export function buildMixedNetwork(
  components: DigitalComponent[],
  wires: DigitalWire[],
  pinManager?: PinManager,
): MixedNetwork {
  const pm = pinManager ?? new PinManager();
  const byId = new Map(components.map((c) => [c.id, c]));
  const uf = new UnionFind();
  for (const w of wires) uf.union(epKey(w.start.componentId, w.start.pinName), epKey(w.end.componentId, w.end.pinName));
  const pinNet = (id: string, pin: string) => uf.find(epKey(id, pin));

  const keyOf = new Map<string, number>();
  let nextKey = 1;
  const netKey = (id: string, pin: string): number => {
    const root = pinNet(id, pin);
    let k = keyOf.get(root);
    if (k === undefined) { k = nextKey++; keyOf.set(root, k); }
    return k;
  };
  const netOf = (id: string, pin: string): number | undefined => (byId.has(id) ? netKey(id, pin) : undefined);

  // Classify each net root by who touches it, walking wire endpoints.
  const hasDigital = new Set<string>();
  const hasAnalog = new Set<string>();
  const mark = (compId: string, pin: string) => {
    const c = byId.get(compId);
    if (!c) return;
    const k = kindOf(c);
    // Pure connectivity — a junction must never tip its net analog/boundary.
    if (isJunction(k)) return;
    const root = pinNet(compId, pin);
    if (isGate(k) || isSwitch(k) || isLed(k)) hasDigital.add(root);
    else if (!isPower(k) && !isResistor(k)) hasAnalog.add(root); // non-primitive = analog
  };
  for (const w of wires) { mark(w.start.componentId, w.start.pinName); mark(w.end.componentId, w.end.pinName); }

  // Static rail/gnd + switches + gates (same model as the all-digital path).
  for (const c of components) {
    if (isPower(kindOf(c))) {
      setBusDrive(pm, netKey(c.id, 'SIG'), `${c.id}::SIG`, STRONG(1));
      setBusDrive(pm, netKey(c.id, 'GND'), `${c.id}::GND`, STRONG(0));
    }
  }
  // SPDT (same model as the all-digital path, attachSwitch): pin 2 is the
  // common, joined both ways to pin 1 at value=0 or pin 3 at value=1; an
  // unwired throw leaves the common floating.
  const wiredPins = new Set<string>();
  for (const w of wires) {
    wiredPins.add(epKey(w.start.componentId, w.start.pinName));
    wiredPins.add(epKey(w.end.componentId, w.end.pinName));
  }
  const switchState = new Map<string, 0 | 1>();
  const switches = new Map<string, () => void>();
  for (const c of components) {
    if (!isSwitch(kindOf(c))) continue;
    const valueOf = () => switchState.get(c.id) ?? (Number(c.properties?.value) === 1 ? 1 : 0);
    switches.set(c.id, attachSwitch(pm, c, netKey, wiredPins, valueOf));
  }
  const driveSwitch = (c: DigitalComponent) => switches.get(c.id)?.();
  for (const c of components) if (isSwitch(kindOf(c))) driveSwitch(c);
  for (const c of components) {
    if (!isGate(kindOf(c))) continue;
    const spec = parseGate(kindOf(c));
    if (!spec) continue;
    const inNets = spec.inputs.map((p) => netKey(c.id, p));
    const outNet = netKey(c.id, 'Y');
    const st = inNets.map((n) => pm.getPinState(n));
    const update = () => setBusDrive(pm, outNet, `${c.id}::Y`, STRONG(spec.fn(st) ? 1 : 0));
    inNets.forEach((n, i) => pm.onPinChange(n, (_p, s) => { st[i] = s; update(); }));
    update();
  }
  for (const c of components) if (isSwitch(kindOf(c))) driveSwitch(c);

  const boundaryRoots = [...hasDigital].filter((r) => hasAnalog.has(r));
  const boundaryNets = boundaryRoots.map((root) => { const k = keyOf.get(root); return k ?? (keyOf.set(root, nextKey).get(root), nextKey++); });

  return {
    ok: true,
    pinManager: pm,
    netOf,
    readNet: (net) => (pm.getPinState(net) ? 1 : 0),
    setSwitch: (switchId, value) => { switchState.set(switchId, value); const c = byId.get(switchId); if (c) driveSwitch(c); },
    boundaryNets,
    readBoundary: (net) => (pm.getPinState(net) ? 1 : 0),
    setBoundaryInput: (net, level) => setBusDrive(pm, net, `analog::${net}`, STRONG(level)),
  };
}
