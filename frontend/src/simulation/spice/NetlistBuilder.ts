/**
 * NetlistBuilder — turn a Velxio circuit (components + wires + board pin
 * state) into a complete ngspice netlist string.
 *
 * Algorithm (see plan phase_8_velxio_implementation §5):
 *   1. Union-Find on wires to identify nets.
 *   2. Canonicalize known-special nets: GND → "0", VCC/VDD/5V/3V3 → "vcc_rail"
 *      (a part's VCC pin only where no supply reaches its net),
 *      off-voltage board supply pins (VIN / 5V on a 3.3 V board, 3.3 V on a
 *      5 V board) → per-voltage "aux_rail_*" nets.
 *   3. Auto-name remaining nets "n0", "n1", ... deterministically.
 *   4. Detect floating nodes (no DC path to 0) → add auto pull-down 100 MΩ.
 *   5. Emit component cards via `componentToSpice`.
 *   6. Emit board GPIO source cards (digital or PWM quasi-static).
 *   7. Emit the Vcc rail source.
 *   8. Append `.model` / `.subckt` cards for every used device.
 *   9. Append analysis card (`.op` / `.tran` / `.ac`).
 *  10. `.end`.
 */
import { UnionFind } from './unionFind';
import { parseValueWithUnits } from './valueParser';
import {
  componentToSpice,
  isHandSwitch,
  logicGateLinks,
  mappedPartDrivesPins,
  OPEN_CONTACT_OHMS,
  saturatingOpampGain,
} from './componentToSpice';
import { auxRailNetName, isAuxRailNet, logicRailNetName } from './boardPinGroups';
import { hasInternalNets, breadboardGroupKey, isBreadboard } from '../../utils/breadboardNets';
import { isJunction } from '../../utils/junction';
import { MODULE_PULL_OHMS, modulePulls } from '../modulePulls';
import { isChipLikePad } from '../customChips/chipLikePads';
import { CUSTOM_CHIP_ID } from '../customChips/chipBackedParts';
import type {
  AnalysisMode,
  BuildNetlistInput,
  ComponentForSpice,
  BoardForSpice,
  WireForSpice,
  SwitchMemoryCell,
  NodeMemoryCell,
} from './types';
import { settledStepS, startUpSeconds } from './settleTime';
import { dacOutputCards } from './dacOutput';

/** True for any self-driven supply net: ground, the main rail, or an aux rail. */
export function isRailNet(net: string): boolean {
  return net === '0' || net === 'vcc_rail' || isAuxRailNet(net);
}

/**
 * Union the wired pins that a part shorts internally — a breadboard's 5-hole
 * columns and power rails, or the sockets a carrier board wires in parallel.
 * That connectivity is static, so it is modelled at the union-find level —
 * no SPICE cards needed — which makes it equally visible to buildNetlist,
 * the circuit verifier, and the overlay net maps (all of which run their own
 * bare union-find over wires).
 */
function unionBreadboardGroups(
  uf: UnionFind,
  components: ReadonlyArray<{ id: string; metadataId: string }>,
  wires: WireForSpice[],
  pinKey: (componentId: string, pinName: string) => string,
): void {
  for (const comp of components) {
    if (!hasInternalNets(comp.metadataId)) continue;
    const anchors = new Map<string, string>(); // groupKey → first pin key
    for (const pinName of pinsReferencedByWires(comp.id, wires)) {
      const group = breadboardGroupKey(comp.metadataId, pinName);
      if (!group) continue;
      const key = pinKey(comp.id, pinName);
      uf.add(key);
      const anchor = anchors.get(group);
      if (anchor) {
        uf.union(anchor, key);
      } else {
        anchors.set(group, key);
      }
    }
  }
}

// Matches GND, VSS, VEE, GROUND and any numbered ground pin in the common
// spellings boards actually emit: GND.1 / GND.2 (dotted), GND2 / GND3 (bare),
// GND_2 (underscore). Several dev-kit board elements label their extra ground
// pad "GND2" (no dot), which previously fell through and floated.
export const GROUND_PIN_RE = /^(gnd|vss|vee|ground)([._]?\d+)?$/i;
// Deliberately excludes "V+" / "V-" (which are probe terminals) and
// "VBB" (non-standard). VCC-like pins on boards are handled via the
// board.vccPinNames list, not this regex.
export const VCC_PIN_RE = /^(vcc|vdd|vcc_rail|5v|3v3|3\.3v)$/i;
/** The `vcc_rail` node named anywhere in a card: as a terminal or inside V(). */
const VCC_RAIL_TOKEN = /\bvcc_rail\b/;

/** What a board puts on one of its supply pads. */
export interface BoardSupply {
  volts: number;
  /**
   * The board takes its power in there and makes none (a bare chip's VCC, in
   * BoardForSpice.powerInputs): the volts are what it runs at where nothing
   * else feeds the pad.
   */
  takesIn: boolean;
}

/** The supply on a board's pad, or undefined for a pad that is no supply (a GPIO, a ground, a VIN on no rail). */
export function boardSupplyAt(board: BoardForSpice, pinName: string): BoardSupply | undefined {
  const aux = board.auxVolts !== undefined && !!board.auxPinNames?.includes(pinName);
  if (!aux && !board.vccPinNames?.includes(pinName) && !VCC_PIN_RE.test(pinName)) return undefined;
  return {
    volts: aux ? board.auxVolts! : board.vcc,
    takesIn: board.powerInputs?.[pinName] !== undefined,
  };
}

/**
 * Whether board supply `a` holds a net that `b` is on too. A pad that makes a
 * supply feeds one that takes it in, whatever their volts: an ATtiny85's VCC
 * on an ESP32's 3V3 is at 3.3 V. Of two that make one, the higher feeds the
 * other's regulator backwards: an Uno's 5V on a 3V3 pad is 5 V.
 */
export function outranksSupply(a: BoardSupply, b: BoardSupply | undefined): boolean {
  if (!b) return true;
  return a.takesIn === b.takesIn ? a.volts > b.volts : b.takesIn;
}

/** metadataId prefixes of components that must NOT be auto-canonicalized
 *  by the pin-name regex (their pins are just probe labels). */
function skipCanonicalization(metadataId: string): boolean {
  return metadataId.startsWith('instr-');
}

/**
 * Sanitize a component / board / pin id for use inside a SPICE identifier
 * (V-source name, etc.). ngspice's interactive `alter` command treats `-`
 * as an arithmetic / range operator and silently no-ops on hyphenated
 * source names — so even though the netlist *parser* tolerates hyphens
 * via the regex on line 206, mid-simulation MCU pin transitions stop
 * propagating after the first solve. Substituting `-` → `_` here keeps
 * the identifier ngspice-safe AND consistent with whatever the scheduler
 * passes to `alter`. Must be reused by MixedModeScheduler when building
 * the alter target name.
 */
export function sanitizeSpiceId(id: string): string {
  return id.replace(/-/g, '_');
}

/** What has a net: see BuildNetlistResult.netHold. */
export type NetHold = 'firm' | 'open' | 'pull';

export interface BuildNetlistResult {
  netlist: string;
  /** "boardId:pinName" → SPICE net name, from the same UF used to build the netlist. */
  pinNetMap: Map<string, string>;
  /**
   * Every SPICE net name in the circuit except canonical "0" (ground).
   * Includes `vcc_rail` plus all auto-named nets (n0, n1, ...).  Used
   * by CircuitSimulationService to ask the solver for every node
   * voltage in one shot (vectorsOfInterest).
   */
  nets: string[];
  /**
   * Every voltage source name in the circuit (without the leading
   * `V` prefix is NOT how ngspice names them — they include the V).
   * Examples: `V_VCC_RAIL`, `V_uno_9`, `V_led1_sense`. Used to
   * request branch currents (`i(v_<name>)`).
   */
  voltageSources: string[];
  /**
   * Nets that are backed by a real electrical source/element — a power rail
   * ('0' / 'vcc_rail'), a board GPIO V-source, a pull of a pin or a resistor
   * soldered on a board when no part is on its line, or any net a
   * componentToSpice mapper emitted a card for (resistor, button switch,
   * divider, etc.). Excludes purely-floating nets (which only get the step-7
   * auto-pull-down). `connectDigitalInputsToMcu` drives an MCU input pin
   * from the solve ONLY when its net is in here, so event-driven parts with no
   * SPICE model (rotary encoder, keypad, dialer, dip-switch, stepper) keep
   * driving their own pins via the part layer instead of being forced LOW by a
   * floating-net read.
   */
  sourcedNets: Set<string>;
  /**
   * How well each net but the rails is held, for the pads that read it.
   * 'firm': ground, a supply or a source has it through resistors a pad's own
   * pull cannot beat (FIRM_OHMS), so it reads the same with that pull on.
   * 'open': nothing has it. There are only open contacts, capacitors and
   * gates on it, and the 0 V it solves at are the pull-down of step 7, not a
   * level of the circuit. 'pull': nothing has it but the pulls of the pads that
   * are on it. Of any other net only a solve can tell, and it is left out: one
   * behind a junction, a relay's contact or a larger resistor, the pull of a
   * pad on another net among them.
   */
  netHold: Map<string, NetHold>;
  /**
   * The pull-downs of step 7, by card, each with the nets it is the reference
   * of: the ones that nothing ties to ground with the pins as they are.
   */
  autoPulls: Array<{ card: string; nets: readonly string[] }>;
  /**
   * Nets of wired board pins (rails excepted) that a part powers: net -> the
   * ids of those parts. A battery's or a bench supply's +, a generator's
   * output or a regulator's VOUT on the pin, directly or through connections
   * (an ammeter, a closed switch), with the part's return on ground
   * (poweredBy). Such a pin is an input the part drives: the pre-flight does
   * not force it HIGH (verifyFromStore), and a sketch that drives it anyway
   * fights the part (circuitVerifier, findPinDriveConflicts).
   */
  partPoweredNets: Map<string, string[]>;
  /**
   * Board pads (their V-source names, lower case) whose network holds no
   * capacitor or inductor: the nets the pad reaches through the parts wired
   * to it, not through a supply rail or ground. Such a load answers each
   * level at once, so a PWM pad there is exactly its two states weighted by
   * the duty (CircuitSimulationService). Behind a reactive part the PWM's
   * mean voltage is what the part integrates, and the pad stays at it.
   */
  staticPads: Set<string>;
  /**
   * The analysis the netlist's card runs: the input's, with a transient that
   * asked to `settle` given its start-up (`start`, TSTART), the end of the
   * run (`stop`) and, when the deck holds a diode, a finer `step`
   * (settledStepS). The solve must run this one, not the input's.
   */
  analysis: AnalysisMode;
  /**
   * The switches with memory in the deck (a relay's armature), with the state
   * each one starts in (BuildNetlistInput.memory). The circuit service reads
   * their control nodes after a solve to know where they ended.
   */
  memoryCells: SwitchMemoryCell[];
  /** The latch nets and the outputs of op-amps on positive feedback that the
   *  deck seeds (.nodeset), with their seeds. */
  nodeMemoryCells: NodeMemoryCell[];
  /**
   * The cards the hand-worked contacts emitted (isHandSwitch: a pushbutton,
   * a slide switch), by lower-case card name: all a press or a flip changes
   * in the deck. The circuit service tells a rebuild that changed only these
   * from any other one (velxio/velxio-prod#107).
   */
  handContacts: Set<string>;
}

export function buildNetlist(input: BuildNetlistInput): BuildNetlistResult {
  const { components, wires, boards, analysis, extraCards = [], memory, chipsOff } = input;
  // The parts that are in the circuit only on a bench (BENCH_MAPPERS) ask.
  const boardless = input.boardless ?? boards.length === 0;

  // ── 1. Union-Find over wires ─────────────────────────────────────────────
  const uf = new UnionFind();
  const pinKey = (componentId: string, pinName: string) => `${componentId}:${pinName}`;

  // Seed every pin referenced by a wire (components pins are added on demand).
  // Phase 4: when a wire has `length_cm` set, its endpoints stay in separate
  // nets and a R_wire_<id> card is emitted later (step 7).
  const resistiveWires: typeof wires = [];
  for (const w of wires) {
    const a = pinKey(w.start.componentId, w.start.pinName);
    const b = pinKey(w.end.componentId, w.end.pinName);
    uf.add(a);
    uf.add(b);
    if (w.length_cm !== undefined && w.length_cm > 0) {
      resistiveWires.push(w);
    } else {
      uf.union(a, b);
    }
  }

  // Breadboards: join wired holes that share an internal strip/rail.
  unionBreadboardGroups(uf, components, wires, pinKey);

  // The pads a board brings one line out on are copper between them.
  // `lineOf`: each further pad of a line to its first.
  const lineOf = new Map<string, string>();
  for (const board of boards) {
    for (const [first, ...others] of board.samePads ?? []) {
      for (const pinName of others) {
        uf.union(pinKey(board.id, first!), pinKey(board.id, pinName));
        lineOf.set(pinKey(board.id, pinName), first!);
      }
    }
  }

  // The wired pads a chip model drives: every pin of a custom chip, and the
  // pads a part registered as chip-like (a chip-backed part's outputs). A
  // part that follows such a pad from its own logic asks whether one is on
  // its net (MapperContext.padDriven).
  const metadataOf = new Map(components.map((c) => [c.id, c.metadataId]));
  const padKeys: string[] = [];
  for (const w of wires) {
    for (const end of [w.start, w.end]) {
      const metadataId = metadataOf.get(end.componentId);
      if (metadataId === CUSTOM_CHIP_ID || isChipLikePad(metadataId, end.pinName)) {
        padKeys.push(pinKey(end.componentId, end.pinName));
      }
    }
  }

  // ── 2. Canonicalize ground / VCC / aux-rail pins ─────────────────────────
  // Aux rails actually referenced by this circuit: net name → volts. Used to
  // emit one ideal source per aux rail in step 6.
  const auxRailVolts = new Map<string, number>();
  // Aux rails above their board's logic rail: VIN / 5V / VBUS / VSYS of a
  // 3.3 V board, the side the board takes its power in on (step 6).
  const inputRails = new Set<string>();
  const supplyPads: Array<{ key: string; net: string; supply: BoardSupply }> = [];
  // The ones that give nothing are on no rail (BoardForSpice.deadPads).
  const deadKeys = boards.flatMap((board) => (board.deadPads ?? []).map((pin) => pinKey(board.id, pin)));
  for (const board of boards) {
    const auxNet = board.auxVolts !== undefined ? auxRailNetName(board.auxVolts) : null;
    const auxPins = new Set(auxNet ? (board.auxPinNames ?? []) : []);
    for (const pinName of board.groundPinNames ?? []) {
      uf.setCanonical(pinKey(board.id, pinName), '0');
    }
    const logicRail = logicRailNetName(board, boards[0]);
    if (logicRail !== 'vcc_rail') auxRailVolts.set(logicRail, board.vcc);
    const supplyPad = (pinName: string, net: string) => {
      const supply = boardSupplyAt(board, pinName);
      if (supply && !board.deadPads?.includes(pinName)) supplyPads.push({ key: pinKey(board.id, pinName), net, supply });
    };
    for (const pinName of board.vccPinNames ?? []) supplyPad(pinName, logicRail);
    if (auxNet) {
      auxRailVolts.set(auxNet, board.auxVolts!);
      if (board.auxVolts! > board.vcc) inputRails.add(auxNet);
      for (const pinName of auxPins) supplyPad(pinName, auxNet);
    }
    // Fallback: any board pin a wire references whose name looks like a
    // ground pin (GND, GND.1, GND.9, etc.) is canonicalized to "0" even if
    // it's not in `groundPinNames`. Boards with many GND pins (ESP32-C3
    // dev kits ship up to 10) often miss some in the per-board list, which
    // would leave wires connected to those pins floating instead of grounded.
    // Aux pins are exempt from the VCC fallback — a "5V" pin on a 3.3 V
    // board matches VCC_PIN_RE but must stay on its aux rail.
    for (const pinName of pinsReferencedByWires(board.id, wires)) {
      if (GROUND_PIN_RE.test(pinName)) {
        uf.setCanonical(pinKey(board.id, pinName), '0');
      } else if (!auxPins.has(pinName) && VCC_PIN_RE.test(pinName)) {
        supplyPad(pinName, logicRail);
      }
    }
  }
  // Supply pads wired together are on the net of the one that holds it.
  const holding = new Map<string, BoardSupply>();
  for (const { key, supply } of supplyPads) {
    if (outranksSupply(supply, holding.get(uf.root(key)))) holding.set(uf.root(key), supply);
  }
  for (const { key, net, supply } of supplyPads) {
    if (!outranksSupply(holding.get(uf.root(key))!, supply)) uf.setCanonical(key, net);
  }
  // A part's pin names hint at a rail too, but only on a net no board pin
  // names: a board's supply and ground pins are facts, a part's names are a
  // guess. A potentiometer wired with its power pins swapped (its GND on the
  // board's 3V3) turned the whole 3V3 net into ground (ground wins a clash),
  // no rail source was emitted, and everything on that rail solved at 0 V
  // (velxio/velxio-prod#21). Nets with only parts keep the hint.
  const boardNamed = new Set<string>();
  for (const board of boards) {
    for (const pinName of [
      ...(board.groundPinNames ?? []),
      ...(board.vccPinNames ?? []),
      ...(board.auxVolts !== undefined ? (board.auxPinNames ?? []) : []),
      ...pinsReferencedByWires(board.id, wires),
    ]) {
      const key = pinKey(board.id, pinName);
      if (uf.has(key) && isRailNet(uf.find(key))) boardNamed.add(uf.root(key));
    }
  }
  const dominantVcc = boards[0]?.vcc ?? 5;
  const hinted = (pinRe: RegExp, apply: (key: string) => void) => {
    for (const comp of components) {
      if (skipCanonicalization(comp.metadataId)) continue;
      for (const pinName of pinsReferencedByWires(comp.id, wires)) {
        const key = pinKey(comp.id, pinName);
        if (!boardNamed.has(uf.root(key)) && pinRe.test(pinName)) apply(key);
      }
    }
  };
  // A bench supply or a generator stacked on another source (two supplies in
  // series for +/-12 V: VN's + on VP's GND) has its own + on a net that is
  // ground already; its GND pin hinting ground too put both of its terminals
  // on node 0 and shorted it (an LM741 read +1.5 V with -12 V at its input,
  // velxio/velxio-prod#253). Its GND is then just its net, below ground. The
  // rule runs to a fixed point: dropping one hint can unground another
  // source's + net.
  const droppedGround = stackedSourceGrounds(uf, components, wires, pinKey);
  hinted(GROUND_PIN_RE, (key) => {
    if (!droppedGround.has(key)) uf.setCanonical(key, '0');
  });
  // A VCC pin is a guess as well, and a supply the user wired beats it. On a
  // net that a battery, a bench supply, a generator or a regulator holds, or
  // that one reaches through a switch, an ammeter or any series part, the
  // pin is powered by that source. Joined to the logic rail instead, it put
  // two ideal sources against each other: a pot on a 9 V battery read
  // 2.50 V, the battery pushed 2.67 A into the hidden rail and Run called it
  // a short; a generator or a 7805 on a pot's VCC left no solution at all
  // (velxio/velxio-prod#102). Nets no supply reaches keep the hint.
  //
  // A pin of a board beats it too. A sensor whose VCC is on a GPIO runs from
  // what the sketch puts there, and from nothing while that is nothing: on the
  // rail, it read the same with the pin LOW as with it HIGH
  // (velxio/velxio-prod#651).
  const gpioKeys = boards.flatMap((board) =>
    (board.gpioPads ?? []).map((pin) => pinKey(board.id, pin)),
  );
  const supplied = suppliedRoots(
    uf,
    components,
    resistiveWires,
    pinKey,
    dominantVcc,
    boardless,
    padKeys,
    gpioKeys,
    deadKeys,
    chipsOff,
  );
  hinted(VCC_PIN_RE, (key) => {
    if (!supplied.has(uf.root(key))) uf.setCanonical(key, 'vcc_rail');
  });

  // ── 3. Auto-name remaining nets deterministically ────────────────────────
  const netNames = assignDeterministicNetNames(uf);

  // Helper: pin → net name (null if pin isn't in any net)
  function netLookup(componentId: string, pinName: string): string | null {
    const key = pinKey(componentId, pinName);
    if (!uf.has(key)) return null;
    return netNames.get(uf.find(key)) ?? null;
  }

  const padNets = new Set<string>();
  for (const key of padKeys) {
    const net = netNames.get(uf.find(key));
    if (net) padNets.add(net);
  }
  const padDriven = (net: string): boolean => padNets.has(net);

  // ── 4. Emit component cards ───────────────────────────────────────────────
  const cards: string[] = [];
  const modelLines = new Set<string>();
  // Nets backed by a real source/element (see BuildNetlistResult.sourcedNets).
  // Rails are always sourced; component + GPIO-source + pull nets are added
  // below. Deliberately NOT populated from the step-7 auto-pull-down cards,
  // since those mark FLOATING nets.
  const sourcedNets = new Set<string>(['0', 'vcc_rail', ...auxRailVolts.keys()]);
  // Parts that declare nets they power, with their own cards (step 6), and
  // every part's cards, for what they join with no voltage or load of their
  // own (connectionPairs). Taken from the parts alone: a pin the sketch
  // drives LOW (step 5) is a 0 V source, and it is not a wire to ground for a
  // part that powers that pin (poweredBy). Read only when a part powers
  // something, which most canvases never ask.
  const powering: PoweringPart[] = [];
  const emitted: Array<{ id: string; cards: readonly string[] }> = [];
  let connectionsOfParts: PartConnections[] | null = null;
  const partConnections = (): PartConnections[] =>
    (connectionsOfParts ??= emitted
      .map(({ id, cards: own }) => ({ id, pairs: connectionPairs(own) }))
      .filter((c) => c.pairs.length > 0));
  // The non-rail nets each emitted part joins, and whether it stores energy
  // (a C or L card), for BuildNetlistResult.staticPads.
  const partNets: Array<{ nets: string[]; reactive: boolean }> = [];

  // Logic gates on a feedback loop (an SR latch): they drive their pins
  // through an output resistance and the deck seeds their nets (step 8), so
  // the latch settles in a state instead of on its unstable midpoint
  // (velxio/velxio-prod#147).
  const latch = findLatches(components, (id, pin) => netLookup(id, pin));
  const memoryCells: SwitchMemoryCell[] = [];
  const handContacts = new Set<string>();
  // Op-amps whose output stops at their rails, and the nets parts drive
  // with no V, B, E or H card of their own, for step 7.5.
  const opamps: SaturatingOpamp[] = [];
  const drivenNets: Array<{ id: string; nets: readonly string[] }> = [];
  for (const comp of components) {
    const localLookup = (pinName: string) => netLookup(comp.id, pinName);
    const operated = memory?.switches?.get(comp.id);
    const emission = componentToSpice(comp, localLookup, {
      vcc: dominantVcc,
      boardless,
      padDriven,
      chipsOff,
      operated,
      ...(latch.nets.size > 0 ? { latchNets: latch.nets, latchLoadNets: latch.holding } : {}),
    });
    if (!emission) continue;
    cards.push(...emission.cards);
    if (isHandSwitch(comp.metadataId)) {
      for (const card of emission.cards) handContacts.add(card.trim().split(/\s+/, 1)[0]!.toLowerCase());
    }
    if (emission.memory) memoryCells.push({ id: comp.id, ...emission.memory, seed: operated === true });
    if (emission.supplies?.length) powering.push({ id: comp.id, supplies: emission.supplies, cards: emission.cards });
    if (emission.drives?.length) drivenNets.push({ id: comp.id, nets: emission.drives });
    const gain = saturatingOpampGain(comp.metadataId);
    const [inp, inn, out] = [localLookup('IN+'), localLookup('IN-'), localLookup('OUT')];
    if (gain !== null && inp && inn && out) {
      opamps.push({
        id: comp.id,
        gain,
        inp,
        inn,
        out,
        vp: localLookup('V+'),
        vm: localLookup('V-'),
        cards: new Set(emission.cards),
      });
    }
    emitted.push({ id: comp.id, cards: emission.cards });
    for (const m of emission.modelsUsed) modelLines.add(m);
    // Every net this component connects to now has a real SPICE element on it.
    // A part whose cards leave some of its wired pins out puts an element on
    // the nets its cards name and on no other: a part mapped by only some of
    // its pins (registerMappedPartDrivesPins: a gear motor's winding is in
    // its cards, its encoder's lines are driven by its own code), or one
    // that says so of this emission (SpiceEmission.partial: a relay with
    // nothing on COM). The rest stay what they were with no model on them,
    // neither sourced nor joined to the others.
    const named =
      mappedPartDrivesPins(comp.metadataId) || emission.partial ? wordsOf(emission.cards) : null;
    const joined = new Set<string>();
    for (const pinName of pinsReferencedByWires(comp.id, wires)) {
      const n = netLookup(comp.id, pinName);
      if (!n) continue;
      if (named && !named.has(n)) continue;
      sourcedNets.add(n);
      if (!isRailNet(n)) joined.add(n);
    }
    partNets.push({
      nets: [...joined],
      // A part whose C and L a PWM's split states describe (a DC motor's
      // winding and shaft) leaves its pads static (SpiceEmission.pwmStatic).
      reactive: !emission.pwmStatic && emission.cards.some((c) => /^[CL]/i.test(c)),
    });
  }

  // ── 5. Board GPIO sources ─────────────────────────────────────────────────
  // Hyphens are kept in the V-source name (the regex of step 10 captures
  // `[_\w.-]*`), so ngspice itself can parse + load the source and
  // expose the branch current as `v_<board>-<pin>#branch` — visible in the
  // canvas voltmeters / branch-current map. BUT ngspice's *interactive*
  // `alter` command treats `-` as an operator and silently no-ops on
  // hyphenated source names — making MCU pin transitions stop propagating
  // after the very first solve. So MixedModeScheduler.onMcuPinChange must
  // build the same sanitized name we emit here. See sanitizeSpiceId().
  // The logic rails an internal pull-up is stamped to. No wired pin may
  // reference them: we must still emit their source (step 6) or the pull-up
  // would hang off a dead node and the input would read LOW anyway.
  const railsNeeded = new Set<string>();
  // Where a board's internal pull-ups go: its own supply, which for a bare
  // chip is whatever feeds its VCC.
  const pullUpRail = (board: BoardForSpice): string => {
    const input = board.vccPinNames?.find((pinName) => board.powerInputs?.[pinName]);
    return (input && netLookup(board.id, input)) || logicRailNetName(board, boards[0]);
  };
  // A line with no part of the canvas on it (a breadboard and a junction only
  // join wires) is, to every pad it reaches, at what the resistors of the
  // boards make of it: the pull a sketch turned on, the pull-up of a reset pin,
  // one soldered on a pad. The net of a part is sourced by the part's cards
  // (step 4), or stays unsourced: a part with no model (a rotary encoder, a
  // keypad) drives it, and the level of a pull must not go over its pulses.
  const parts = new Set(
    components.filter((c) => !isBreadboard(c.metadataId) && !isJunction(c.metadataId)).map((c) => c.id),
  );
  const netsOfParts = new Set(
    wires
      .flatMap(({ start, end }) => [start, end])
      .filter((end) => parts.has(end.componentId))
      .map((end) => netLookup(end.componentId, end.pinName)),
  );
  // The nodes between a pin's source and its output impedance.
  const padNodes = new Set<string>();
  // The pulls that the sketches turned on: each card, and the net it is on.
  const padPulls = new Map<string, string>();
  for (const board of boards) {
    // The lines that have their driver, and their pull: a line on two pads has one of each.
    const drivenLines = new Set<string>();
    const pulledLines = new Set<string>();
    for (const [pinName, state] of Object.entries(board.pins)) {
      const net = netLookup(board.id, pinName);
      const line = lineOf.get(pinKey(board.id, pinName)) ?? pinName;
      if (state.type === 'input') {
        // Internal pull-up / pull-down (INPUT_PULLUP / INPUT_PULLDOWN): a weak
        // resistor to the rail so the idle level is correct. 45 kΩ matches the
        // ESP32 internal pull and is weak enough that any real external driver
        // or pull (<= 10 kΩ) dominates. An input is never driven otherwise.
        if (state.pull && net && !isRailNet(net) && !pulledLines.has(line)) {
          pulledLines.add(line);
          const rail = state.pull === 1 ? pullUpRail(board) : '0';
          if (state.pull === 1) railsNeeded.add(rail);
          const card = `R_pull_${sanitizeSpiceId(board.id)}_${sanitizeSpiceId(pinName)} ${net} ${rail} 45000`;
          cards.push(card);
          padPulls.set(card, net);
          if (!netsOfParts.has(net)) sourcedNets.add(net);
        }
        continue;
      }
      if (!net) continue;
      const v = state.type === 'pwm' ? state.duty * board.vcc : state.v;
      const id = `${sanitizeSpiceId(board.id)}_${sanitizeSpiceId(pinName)}`;
      const source = `V_${id}`;
      const pad = `pad_${id}`;
      // What stands between the source and the net: a real output pin's
      // impedance (velxio/velxio-prod#140), or the output of a DAC.
      const output =
        state.type === 'analog'
          ? dacOutputCards(id, pad, net, board.vcc, board.dac, state.buffered)
          : board.pinOutputOhms
            ? [`R_${id}_out ${pad} ${net} ${board.pinOutputOhms}`]
            : [];
      if (output.length === 0 && isRailNet(net)) continue; // already served by a rail source
      if (drivenLines.has(line)) {
        // The line's driver is at another of its pads. This pad keeps a source
        // of its name, which its readers look up and its edges alter, on a
        // node of its own: it carries nothing.
        cards.push(`${source} ${pad} 0 DC ${v}`);
        padNodes.add(pad);
        continue;
      }
      drivenLines.add(line);
      if (output.length > 0) {
        // The source keeps its name, so the scheduler's alters and the branch
        // current, which is the pin's current, are those of a pin without an
        // output of its own; its own node sits between the two. A pin on a
        // rail gets its driver too: driven HIGH into GND it is the short it is
        // on hardware, which the run checks (verify/pinCurrent).
        cards.push(`${source} ${pad} 0 DC ${v}`, ...output);
        padNodes.add(pad);
        if (!isRailNet(net)) sourcedNets.add(net);
        continue;
      }
      cards.push(`${source} ${net} 0 DC ${v}`);
      sourcedNets.add(net); // board GPIO V-source drives this net (e.g. cross-board input)
    }
  }

  // The reset pin's pull-up (BoardForSpice.reset), on the pad a wire lands on:
  // without it an open reset button leaves the line at 0 V.
  for (const board of boards) {
    const { pins = [], pullUpOhms = 0 } = board.reset ?? {};
    const pinName = pins.find((p) => netLookup(board.id, p));
    const net = pinName && netLookup(board.id, pinName);
    if (!net || isRailNet(net)) continue;
    const rail = pullUpRail(board);
    railsNeeded.add(rail);
    cards.push(`R_pull_${sanitizeSpiceId(board.id)}_${sanitizeSpiceId(pinName)} ${net} ${rail} ${pullUpOhms}`);
    if (!netsOfParts.has(net)) sourcedNets.add(net);
  }

  // The board's own resistors on a wired line (BoardForSpice.padLoads): one to
  // its supply, one to ground, or for a level between the two the pair of them
  // that gives it.
  for (const board of boards) {
    for (const { pin, volts, ohms } of board.padLoads ?? []) {
      const net = netLookup(board.id, pin);
      if (!net || isRailNet(net)) continue;
      if (!netsOfParts.has(net)) sourcedNets.add(net);
      const name = `R_${sanitizeSpiceId(board.id)}_${sanitizeSpiceId(pin)}`;
      const up = volts / board.vcc;
      if (up > 0) {
        const rail = pullUpRail(board);
        railsNeeded.add(rail);
        cards.push(`${name}_up ${net} ${rail} ${ohms / up}`);
      }
      if (up < 1) cards.push(`${name}_down ${net} 0 ${ohms / (1 - up)}`);
    }
  }

  // The modules' own resistors (simulation/modulePulls), each to the supply or
  // the ground its module is wired to. The line has a source if that pad does.
  const modulePulled: Array<{ net: string; rail: string }> = [];
  for (const comp of input.modulePulls === false ? [] : components) {
    const pulls = modulePulls(comp);
    if (pulls.length === 0) continue;
    const wired = pinsReferencedByWires(comp.id, wires);
    const railPad = {
      up: wired.find((p) => /^v(cc|dd|in)$/i.test(p)) ?? wired.find((p) => VCC_PIN_RE.test(p)),
      down: wired.find((p) => GROUND_PIN_RE.test(p)),
    };
    for (const { pad, pull, ohms = MODULE_PULL_OHMS } of pulls) {
      const net = netLookup(comp.id, pad);
      const rail = railPad[pull] && netLookup(comp.id, railPad[pull]);
      if (!net || !rail || isRailNet(net) || net === rail) continue;
      cards.push(`R_${`${comp.id}_${pad}`.replace(/\W/g, '_')}_pull ${net} ${rail} ${ohms}`);
      modulePulled.push({ net, rail });
      partNets.push({ nets: [net, rail].filter((n) => !isRailNet(n)), reactive: false });
    }
  }

  // A pin that loads its net inside the chip (BoardForSpice.pinLoads): an
  // ATmega's AREF, the 32 kOhm input of its ADC reference. Only where a wire
  // lands on it; a rail is held by its own source.
  for (const board of boards) {
    for (const [pinName, ohms] of Object.entries(board.pinLoads ?? {})) {
      const net = netLookup(board.id, pinName);
      if (!net || isRailNet(net) || !(ohms > 0)) continue;
      cards.push(`R_${sanitizeSpiceId(board.id)}_${sanitizeSpiceId(pinName)}_load ${net} 0 ${ohms}`);
      sourcedNets.add(net);
    }
  }

  // ── 6. Vcc rail source (if any pin referenced it, or a card uses it) ─────
  // A card can name the rail without any wired pin on it: an internal
  // pull-up, or an LM358 whose V+ pin is unwired (its macro-model takes
  // `vcc_rail` as its supply). On a canvas with no board nothing else named
  // the rail, no source was emitted, and the op-amp's supply floated: every
  // op-amp example in the analog gallery solved to nonsense
  // (velxio/velxio-prod#126).
  //
  // A rail that only a chip taking its power in is on (BoardSupply.takesIn)
  // gets no source where a connection joins it to a supply that a board makes:
  // an ATtiny85's VCC behind an ammeter on an ESP32's 3V3 is at 3.3 V too. A
  // hand switch there counts open as well: open, it turns the chip off.
  const madeRails = new Set(supplyPads.filter((p) => !p.supply.takesIn).map((p) => p.net));
  const fedRails = new Set(supplyPads.map((p) => p.net).filter((net) => !madeRails.has(net)));
  if (fedRails.size > 0) {
    const joined = new UnionFind();
    const contacts = cards.map((c) => c.trim().split(/\s+/)).filter(([name]) => handContacts.has(name!.toLowerCase()));
    for (const [a, b] of [
      ...partConnections().flatMap((c) => c.pairs),
      ...contacts.map(([, a, b]) => [a!, b!] as const),
    ]) {
      if (a !== '0' && b !== '0') joined.union(a, b);
    }
    const supplied = new Set([...madeRails].map((net) => joined.find(net)));
    for (const net of fedRails) if (!supplied.has(joined.find(net))) fedRails.delete(net);
  }
  const vccRailEmitted =
    !fedRails.has('vcc_rail') &&
    (hasNet(netNames, 'vcc_rail') || railsNeeded.has('vcc_rail') || cards.some((c) => VCC_RAIL_TOKEN.test(c)));
  if (vccRailEmitted) {
    cards.unshift(`V_VCC_RAIL vcc_rail 0 DC ${dominantVcc}`);
  }
  // One ideal source per referenced aux rail, at ITS voltage — so a VIN/5V
  // pin on a 3.3 V board solves at 5 V instead of being clamped to the main
  // rail, and vice versa on 5 V Arduinos' 3.3 V pin.
  //
  // Except a board's power INPUT that a part powers. VIN / 5V of a 3.3 V
  // board is where the board takes power in: its USB 5 V arrives there
  // through a Schottky diode (the Pico's VBUS -> VSYS, a DevKit's VIN), and a
  // supply, a battery or a regulator wired there with its return on the
  // board's GND feeds the same pin. The higher of the two powers the board.
  // As an ideal 5 V source the rail fought the part instead: a 9 V supply on
  // an ESP32's VIN read 5 V and sat at its current limit, which blocked Run
  // whatever the limit (velxio/velxio-prod#96). So there the board's 5 V is
  // emitted behind that diode: a part above it powers the pin at its own
  // voltage, one below it is held off and back-driven, which the circuit
  // check names. The board's logic rail (3V3) and a 5 V board's 3.3 V pin are
  // its regulators' outputs and keep their ideal source, and so does an input
  // wired to one: an ESP32-CAM's 5V and an Uno's 5V on one breadboard rail
  // are a single net, and a 9 V battery there back-feeds the Uno's regulator.
  for (const board of boards) {
    const auxIsOutput = board.auxVolts !== undefined && board.auxVolts <= board.vcc;
    const auxPins = new Set(board.auxVolts !== undefined ? (board.auxPinNames ?? []) : []);
    const outputs = [
      ...(board.vccPinNames ?? []),
      ...(auxIsOutput ? auxPins : []),
      // The pins step 2 puts on the logic rail by their name.
      ...pinsReferencedByWires(board.id, wires).filter((p) => !auxPins.has(p) && VCC_PIN_RE.test(p)),
    ];
    for (const pin of outputs) {
      const key = pinKey(board.id, pin);
      if (uf.has(key)) inputRails.delete(uf.find(key));
    }
  }
  const powered = poweredBy(inputRails, powering, partConnections);
  for (const [auxNet, volts] of auxRailVolts) {
    if (fedRails.has(auxNet) || (!hasNet(netNames, auxNet) && !railsNeeded.has(auxNet))) continue;
    const name = `V_${auxNet.toUpperCase()}`;
    if (powered.has(auxNet)) {
      const own = `board_${auxNet}`;
      cards.unshift(`D_${auxNet.toUpperCase()} ${own} ${auxNet} ${BOARD_INPUT_DIODE}`);
      cards.unshift(`${name} ${own} 0 DC ${volts}`);
      modelLines.add(BOARD_INPUT_DIODE_MODEL);
    } else {
      cards.unshift(`${name} ${auxNet} 0 DC ${volts}`);
    }
  }

  // ── 6.5. Wire resistance (Phase 4) ───────────────────────────────────────
  // Wires marked with length_cm get a resistor between their endpoint nets.
  // R = 0.01 ohm/cm — order-of-magnitude correct for AWG 22 copper hookup
  // wire — enough to show voltage drop on long buses without dominating
  // ordinary circuit behaviour.  Emitted before pull-down detection so the
  // resistors count as DC paths between their endpoints.
  for (const w of resistiveWires) {
    const cm = w.length_cm ?? 0;
    if (cm <= 0) continue;
    const ohms = Math.max(0.01, 0.01 * cm);
    const a = netLookup(w.start.componentId, w.start.pinName);
    const b = netLookup(w.end.componentId, w.end.pinName);
    if (!a || !b) continue;
    cards.push(`R_wire_${w.id} ${a} ${b} ${ohms}`);
    sourcedNets.add(a);
    sourcedNets.add(b);
    partNets.push({ nets: [a, b].filter((n) => !isRailNet(n)), reactive: false });
  }
  for (const { net, rail } of modulePulled) if (sourcedNets.has(rail)) sourcedNets.add(net);

  // ── 6.6. Board pads that drive a static load ──────────────────────────────
  // A pad's network is every net it reaches through the parts wired to it. A
  // supply rail or ground is a fixed potential, not a path: a decoupling
  // capacitor across 5V/GND does not make an LED on a pad reactive. Coarse on
  // purpose — a part joins all its nets — so the doubt falls on the reactive
  // side, where the pad keeps today's mean-voltage model.
  const padGroup = new Map<string, string>();
  const groupOf = (n: string): string => {
    let r = n;
    while (padGroup.has(r) && padGroup.get(r) !== r) r = padGroup.get(r)!;
    padGroup.set(n, r);
    return r;
  };
  for (const { nets } of partNets) {
    for (let i = 1; i < nets.length; i++) {
      const a = groupOf(nets[0]!);
      const b = groupOf(nets[i]!);
      if (a !== b) padGroup.set(b, a);
    }
  }
  const reactiveGroups = new Set<string>();
  for (const { nets, reactive } of partNets) {
    if (reactive && nets.length > 0) reactiveGroups.add(groupOf(nets[0]!));
  }
  const staticPads = new Set<string>();
  for (const board of boards) {
    for (const [pinName, state] of Object.entries(board.pins)) {
      if (state.type === 'input') continue;
      const net = netLookup(board.id, pinName);
      if (!net || isRailNet(net)) continue;
      if (reactiveGroups.has(groupOf(net))) continue;
      staticPads.add(`v_${sanitizeSpiceId(board.id)}_${sanitizeSpiceId(pinName)}`.toLowerCase());
    }
  }

  // ── 7. Auto pull-downs for floating nets ─────────────────────────────────
  // One per group of nets joined by DC paths that nothing ties to ground,
  // not one per net: a circuit powered only by a battery got 100 MOhm to
  // ground at every node, and its current leaked through them (an open
  // branch read 42.7 nA instead of its contact's 9.0 nA, two ammeters in one
  // loop disagreed). With one reference per group no current can flow
  // through it. It goes on a battery's negative terminal when the group has
  // one, so the wire labels read from there, as on a bench
  // (velxio/velxio-prod#258).
  const floating = detectFloatingNets(netNames, cards, padNodes);
  const netHold = new Map<string, NetHold>();
  if (boards.length > 0) {
    const firm = reachedFromRails(cards, firmPathNodes);
    const maybe = reachedFromRails(cards, possiblePathNodes);
    for (const net of netNames.values()) {
      if (isRailNet(net)) continue;
      if (firm.has(net)) netHold.set(net, 'firm');
      else if (!maybe.has(net)) netHold.set(net, 'open');
    }
    if (padPulls.size > 0) {
      const circuit = cards.filter((card) => !padPulls.has(card));
      const held = reachedFromRails(circuit, possiblePathNodes);
      const pulled = new Set([...padPulls.values()].filter((net) => !held.has(net)));
      for (const nets of floatingGroups(pulled, circuit))
        if (nets.length === 1) netHold.set(nets[0]!, 'pull');
    }
  }
  const negatives = new Set<string>();
  for (const comp of components) {
    if (!/^battery/.test(comp.metadataId)) continue;
    const neg = netLookup(comp.id, '−') ?? netLookup(comp.id, '-') ?? netLookup(comp.id, 'GND');
    if (neg) negatives.add(neg);
  }
  const autoPulls = floatingGroups(floating, cards).map((nets) => {
    const ref = nets.find((n) => negatives.has(n)) ?? nets[0]!;
    return { card: `R_autopull_${ref}`, ref, nets };
  });
  for (const { card, ref } of autoPulls) cards.push(`${card} ${ref} 0 100Meg`);

  // ── 7.5. Op-amps on positive feedback ────────────────────────────────────
  // An op-amp whose resistors take its output back to IN+ more than to IN-
  // (a Schmitt trigger) has two stable states, one at each rail, and an
  // unstable one between them where IN+ meets IN-. An operating point has no
  // history and lands on that middle one: inside its band the book's trigger
  // read OUT = 27.5 - 10 * Vin, 2.47 V for 2.5 V in (velxio/velxio-prod#134).
  // The deck seeds it in step 8, as it does a latch's nets (#147).
  const bistable = findBistableOpamps(opamps, cards, drivenNets);

  // ── 8. Compose netlist ────────────────────────────────────────────────────
  const lines: string[] = [`* Velxio circuit @ ${new Date().toISOString()}`];
  lines.push(...cards);
  lines.push(...modelLines);
  // A coil a transistor switches integrates with Gear (BDF2) instead of the
  // trapezoidal rule. When the transistor opens, the coil's current runs into
  // the drain's avalanche clamp and rings with the device's capacitance at
  // tens of kHz; the trapezoidal rule, at a step sized to the source (0.5-1
  // ms), carried that ringing as an oscillation that never decays: 100 mH
  // switched by a 2N7000 read -555 mA in the coil after it opened, where it
  // falls to zero (-0.6 mA ringing, at 0.2 us), and the Run check called the
  // transistor's mean power negative. Gear damps what the step cannot
  // resolve and reads -0.75 mA at the same step, with fewer points
  // (velxio/velxio-prod#246). The adapters' start-up `option ... method=gear`
  // does not reach a circuit loaded after it, so the deck says it itself.
  if (cards.some((c) => /^L/i.test(c)) && cards.some((c) => /^[MQ]/i.test(c))) {
    lines.push('.options method=gear maxord=2');
  }
  // Latch seeds: where each latch net was at the last solve, or a power-up
  // state (the first gate of each loop low, the next high, ...).
  const nodeMemoryCells: NodeMemoryCell[] = latch.outputs.map((o) => {
    const remembered = memory?.nodes?.get(o.key);
    // A latch this deck has no memory of starts where the digital engine
    // left it, when that engine ran the circuit (#250); only then at power-up.
    const handedOff = remembered === undefined ? memory?.handoff?.(o.key) : undefined;
    const seed =
      remembered !== undefined && Number.isFinite(remembered)
        ? Math.round(remembered * 1000) / 1000
        : handedOff !== undefined
          ? handedOff * dominantVcc
          : o.powerUpHigh
            ? dominantVcc
            : 0;
    return { key: o.key, net: o.net, threshold: dominantVcc / 2, seed };
  });
  // Op-amp seeds: where OUT was at the last solve, or its low rail at power
  // up, where a real op-amp's output sits before its supply comes up. A
  // remembered state seeds IN+ with the same volts: IN+ lies between OUT and
  // what its resistors tie it to, so started at OUT's level it drives the
  // op-amp the way OUT is, and it is what moves a behavioural op-amp (LM741,
  // TL072), whose OUT an ideal source holds against .nodeset. At power-up
  // IN+ is left alone, and a behavioural op-amp starts on its low clamp as
  // it did unseeded: the low rail is a guess where V- is on a net no rail
  // names (a battery, a generator, a bench supply), and IN+ at that guess,
  // 0 V, on a dual-supply trigger with IN- on ground put the LM741 and the
  // TL072 on their middle point. A supply pin on a net no rail names counts
  // as 0 V (V-) or the logic rail (V+): either way the two states lie on
  // both sides of the threshold.
  const railVolts = (net: string): number | undefined =>
    net === '0' ? 0 : net === 'vcc_rail' ? dominantVcc : auxRailVolts.get(net);
  for (const op of bistable) {
    const low = railVolts(op.vm ?? '0') ?? 0;
    const high = railVolts(op.vp ?? 'vcc_rail') ?? dominantVcc;
    const key = `${op.id}:OUT`;
    const remembered = memory?.nodes?.get(key);
    const known = remembered !== undefined && Number.isFinite(remembered);
    const seed = known ? Math.round(remembered * 1000) / 1000 : low;
    nodeMemoryCells.push({
      key,
      net: op.out,
      threshold: (low + high) / 2,
      seed,
      ...(known && op.inp !== op.out ? { alsoSeeded: [op.inp] } : {}),
    });
  }
  if (nodeMemoryCells.length > 0) {
    const seeds = new Map<string, number>();
    for (const c of nodeMemoryCells) {
      for (const net of [c.net, ...(c.alsoSeeded ?? [])]) {
        if (!seeds.has(net)) seeds.set(net, c.seed);
      }
    }
    lines.push(`.nodeset ${[...seeds].map(([net, v]) => `V(${net})=${v}`).join(' ')}`);
  }
  lines.push(...extraCards);

  // A transient that asked to settle runs the circuit's start-up first,
  // computed but not stored (TSTART), sized from the deck's own cards, when
  // the meters would read that start-up in the window (settleTime.ts).
  let resolved: AnalysisMode = analysis;
  if (analysis.kind === 'tran' && analysis.settle) {
    const stepS = parseValueWithUnits(analysis.step);
    // The start-up's budget counts plain steps, however fine a resonant
    // deck integrates (budgetStep, velxio/velxio-prod#121).
    const budgetStepS = analysis.budgetStep ? parseValueWithUnits(analysis.budgetStep) : stepS;
    const windowS = parseValueWithUnits(analysis.stop);
    const startS = startUpSeconds(cards, budgetStepS, windowS, analysis.period);
    if (startS > 0 && windowS > 0) {
      // A diode's conduction pulses want a finer step than the window's.
      const runStepS = settledStepS(cards, stepS, budgetStepS);
      resolved = {
        ...analysis,
        ...(runStepS !== stepS ? { step: runStepS.toExponential(3) } : {}),
        start: startS.toExponential(6),
        stop: (startS + windowS).toExponential(6),
      };
    }
  }
  switch (resolved.kind) {
    case 'op':
      lines.push('.op');
      break;
    case 'tran':
      lines.push(
        resolved.start
          ? `.tran ${resolved.step} ${resolved.stop} ${resolved.start}`
          : `.tran ${resolved.step} ${resolved.stop}`,
      );
      break;
    case 'ac': {
      const kind = resolved.type ?? 'dec';
      const points = resolved.points ?? 20;
      const fstart = resolved.fstart ?? 1;
      const fstop = resolved.fstop ?? 1e6;
      lines.push(`.ac ${kind} ${points} ${fstart} ${fstop}`);
      break;
    }
  }
  lines.push('.end');

  // ── 9. Build (component|board) pin → net map from the same UF ────────────
  // Every wire endpoint is in the UF. Including component-pin entries (not
  // just board pins) lets the MixedModeScheduler bridge route SPICE voltages
  // to component subscribers downstream of active devices. Legacy ADC
  // injection still works — it only looks up board-prefixed keys.
  const pinNetMap = new Map<string, string>();
  for (const w of wires) {
    for (const endpoint of [w.start, w.end]) {
      const key = pinKey(endpoint.componentId, endpoint.pinName);
      if (!uf.has(key)) continue;
      const netName = netNames.get(uf.find(key));
      if (netName) pinNetMap.set(key, netName);
    }
  }

  // ── 10. Enumerate every net + voltage source for the solve options ───────
  // Distinct, non-ground nets — every node the solver should report. A rail
  // only a card names (step 6) is a node too.
  const nets = Array.from(new Set(netNames.values())).filter((n) => n !== '0');
  if (vccRailEmitted && !nets.includes('vcc_rail')) nets.push('vcc_rail');
  // Voltage sources are any card starting with `V` (uppercase) followed
  // by an underscore or digit.  ngspice's case-insensitive match means
  // both `Vname` and `vname` count.  We emit only uppercase prefixes
  // from componentToSpice + NetlistBuilder, so this regex is safe.
  //
  // The character class MUST include `-` (hyphen). Component ids in
  // examples and user-drawn circuits commonly contain hyphens
  // (`led-builtin`, `led-red`, auto-generated `led-1717…-abc`), and
  // SPICE itself happily parses identifiers with hyphens. If the regex
  // doesn't accept them it truncates the captured name at the first
  // hyphen ⇒ wrong voltageSources entry ⇒ CircuitSimulationService
  // asks ngspice for the WRONG branch-current vector ⇒ branchCurrents
  // lookup returns undefined ⇒ LED brightness stays at zero even though
  // the circuit conducts correctly. Single-character fix, but it
  // unblocks every hyphenated id across every existing project.
  //
  // And `.`: the second pad of a line is told from the first by a suffix
  // ('A4.2' beside AREF on an Uno, 'PA5.1' on a Nucleo), and a name that
  // stopped at the dot left the source of such a pad off the list. The
  // service then had no pad for it: each of its edges built the netlist
  // again, a quarter of a second late, where an edge alters a source.
  const voltageSources: string[] = [];
  for (const card of cards) {
    const m = card.match(/^([Vv][_\w.-]*)\s/);
    if (m) voltageSources.push(m[1]);
  }

  // ── 11. Board pins a part powers (BuildNetlistResult.partPoweredNets) ────
  const boardPinNets = new Set<string>();
  for (const board of boards) {
    for (const pinName of pinsReferencedByWires(board.id, wires)) {
      const net = netLookup(board.id, pinName);
      if (net && !isRailNet(net)) boardPinNets.add(net);
    }
  }

  return {
    netlist: lines.join('\n'),
    pinNetMap,
    nets,
    voltageSources,
    sourcedNets,
    netHold,
    autoPulls,
    partPoweredNets: poweredBy(boardPinNets, powering, partConnections),
    staticPads,
    analysis: resolved,
    memoryCells,
    nodeMemoryCells,
    handContacts,
  };
}

/**
 * The logic gates on a feedback loop: a gate whose output reaches one of its
 * own inputs through other gates (an SR latch is two). Returns the nets those
 * outputs drive and, in component order, each output pin with the net and
 * its power-up state: alternately low and high around each loop, so a
 * two-gate latch powers up with its first gate's output low. `holding` are
 * the nets of the loops that can hold a state: every way round such a loop
 * inverts an even number of times (two NANDs, two NORs). A loop with an odd
 * way round (a ring of three inverters), or with a gate that inverts or not
 * by its other input (an XOR), can oscillate instead.
 */
function findLatches(
  components: ReadonlyArray<ComponentForSpice>,
  netOf: (componentId: string, pinName: string) => string | null,
): { nets: Set<string>; holding: Set<string>; outputs: Array<{ key: string; net: string; powerUpHigh: boolean }> } {
  const edges = new Map<string, Set<string>>();
  /** `${input net} ${output net}` -> the ways a gate takes one to the other: inverting, not, or either (null). */
  const parity = new Map<string, Set<boolean | null>>();
  const drivers: Array<{ key: string; net: string }> = [];
  for (const comp of components) {
    for (const gate of logicGateLinks(comp.metadataId) ?? []) {
      const out = netOf(comp.id, gate.output);
      if (!out || isRailNet(out)) continue;
      drivers.push({ key: `${comp.id}:${gate.output}`, net: out });
      for (const pin of gate.inputs) {
        const inp = netOf(comp.id, pin);
        if (!inp || isRailNet(inp)) continue;
        if (!edges.has(inp)) edges.set(inp, new Set());
        edges.get(inp)!.add(out);
        const way = `${inp} ${out}`;
        if (!parity.has(way)) parity.set(way, new Set());
        parity.get(way)!.add(gate.inverts ?? null);
      }
    }
  }
  if (drivers.length === 0) return { nets: new Set(), holding: new Set(), outputs: [] };
  // Strongly connected components (Tarjan): a net is on a loop when its
  // component has more than one net, or it feeds itself.
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccOf = new Map<string, number>();
  let counter = 0;
  let sccCount = 0;
  const strong = (v: string): void => {
    index.set(v, counter);
    low.set(v, counter);
    counter++;
    stack.push(v);
    onStack.add(v);
    for (const w of edges.get(v) ?? []) {
      if (!index.has(w)) {
        strong(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, index.get(w)!));
      }
    }
    if (low.get(v) === index.get(v)) {
      let w: string;
      do {
        w = stack.pop()!;
        onStack.delete(w);
        sccOf.set(w, sccCount);
      } while (w !== v);
      sccCount++;
    }
  };
  for (const v of edges.keys()) if (!index.has(v)) strong(v);
  const size = new Map<number, number>();
  for (const c of sccOf.values()) size.set(c, (size.get(c) ?? 0) + 1);
  const onLoop = (net: string): boolean => {
    const c = sccOf.get(net);
    if (c === undefined) return false;
    return (size.get(c) ?? 0) > 1 || (edges.get(net)?.has(net) ?? false);
  };
  // A loop holds a state when its nets can be given a polarity that every
  // gate between two of them agrees with.
  const oscillating = new Set<number>();
  const polarity = new Map<string, boolean>();
  for (const start of edges.keys()) {
    if (!onLoop(start) || polarity.has(start)) continue;
    const c = sccOf.get(start)!;
    polarity.set(start, false);
    const queue = [start];
    while (queue.length > 0) {
      const v = queue.pop()!;
      for (const w of edges.get(v) ?? []) {
        if (sccOf.get(w) !== c) continue;
        for (const inverts of parity.get(`${v} ${w}`) ?? []) {
          if (inverts === null) {
            oscillating.add(c);
            continue;
          }
          const want = polarity.get(v)! !== inverts;
          if (!polarity.has(w)) {
            polarity.set(w, want);
            queue.push(w);
          } else if (polarity.get(w) !== want) oscillating.add(c);
        }
      }
    }
  }
  const nets = new Set<string>();
  const holding = new Set<string>();
  const outputs: Array<{ key: string; net: string; powerUpHigh: boolean }> = [];
  const seen = new Map<number, number>();
  const seenNets = new Set<string>();
  for (const d of drivers) {
    if (!onLoop(d.net) || seenNets.has(d.net)) continue;
    seenNets.add(d.net);
    nets.add(d.net);
    const c = sccOf.get(d.net)!;
    if (!oscillating.has(c)) holding.add(d.net);
    const k = seen.get(c) ?? 0;
    seen.set(c, k + 1);
    outputs.push({ key: d.key, net: d.net, powerUpHigh: k % 2 === 1 });
  }
  return { nets, holding, outputs };
}

/** An op-amp whose output stops at its rails (saturatingOpampGain). */
interface SaturatingOpamp {
  id: string;
  /** Open-loop gain. */
  gain: number;
  inp: string;
  inn: string;
  out: string;
  /** Its V+ and V- nets, null where the pin is unwired. */
  vp: string | null;
  vm: string | null;
  /** Its own cards, which findBistableOpamps leaves out of the network. */
  cards: ReadonlySet<string>;
}

/** Nets beyond which findBistableOpamps does not solve an op-amp's network
 *  (a dense solve of n nets costs n^3 / 3). */
const MAX_FEEDBACK_NETS = 200;

/**
 * The op-amps on positive feedback (velxio/velxio-prod#134): the deck's
 * resistors take a change of OUT back to IN+ by a fraction beta+ and to IN-
 * by beta-, and the open-loop gain times (beta+ - beta-) is above 1, so a
 * nudge off the balance point runs away to a rail and the part has two
 * stable states, as a Schmitt trigger does. An amplifier (beta- larger) and
 * a comparator (no feedback) have one operating point.
 *
 * The fractions are those of the deck's resistors alone, every source held:
 * a V, B (V =), E or H card is a fixed voltage across its first two nodes,
 * an inductor a short, and a net another part says it drives (an LM358's
 * OUT) is held. A capacitor is open, and so is a semiconductor: feedback
 * through a diode or a transistor does not count. The op-amp's own cards are
 * left out; OUT is the 1 V the fractions are measured against.
 */
function findBistableOpamps(
  opamps: readonly SaturatingOpamp[],
  cards: readonly string[],
  drivenNets: ReadonlyArray<{ id: string; nets: readonly string[] }>,
): SaturatingOpamp[] {
  if (opamps.length === 0) return [];
  const parsed = cards.map((card) => ({ card, t: card.trim().split(/\s+/) }));
  const bistable: SaturatingOpamp[] = [];
  for (const op of opamps) {
    // Nets a held voltage joins; ground's set stands for "held".
    const uf = new UnionFind();
    const find = (net: string): string => uf.find(net);
    const resistors: Array<[string, string, number]> = [];
    for (const { card, t } of parsed) {
      if (op.cards.has(card) || t.length < 4) continue;
      const kind = t[0]!.charAt(0).toUpperCase();
      if (kind === 'V' || kind === 'L' || kind === 'E' || kind === 'H') uf.union(t[1]!, t[2]!);
      else if (kind === 'B' && /^v\s*=/i.test(t.slice(3).join(' '))) uf.union(t[1]!, t[2]!);
      else if (kind === 'R') {
        const ohms = parseValueWithUnits(t[3], NaN);
        if (Number.isFinite(ohms) && ohms > 0) resistors.push([t[1]!, t[2]!, 1 / ohms]);
      }
    }
    for (const d of drivenNets) if (d.id !== op.id) for (const n of d.nets) uf.union(n, '0');
    const held = find('0');
    const out = find(op.out);
    if (out === held) continue;
    const links = new Map<string, Array<[string, number]>>();
    for (const [a0, b0, g] of resistors) {
      const a = find(a0);
      const b = find(b0);
      if (a === b) continue;
      if (!links.has(a)) links.set(a, []);
      if (!links.has(b)) links.set(b, []);
      links.get(a)!.push([b, g]);
      links.get(b)!.push([a, g]);
    }
    // The nets OUT reaches through resistors without crossing a held one.
    const index = new Map<string, number>();
    const queue = [out];
    for (let i = 0; i < queue.length; i++) {
      for (const [m] of links.get(queue[i]!) ?? []) {
        if (m === held || m === out || index.has(m)) continue;
        index.set(m, index.size);
        queue.push(m);
      }
    }
    const inp = find(op.inp);
    if (inp !== out && !index.has(inp)) continue; // nothing feeds IN+ back
    if (index.size > MAX_FEEDBACK_NETS) continue;
    // Kirchhoff's current law at each reached net, OUT at 1 V, held at 0 V.
    const n = index.size;
    const g = Array.from({ length: n }, () => new Float64Array(n));
    const rhs = new Float64Array(n);
    for (const [net, i] of index) {
      const row = g[i];
      for (const [m, gm] of links.get(net) ?? []) {
        row[i] += gm;
        const j = index.get(m);
        if (m === out) rhs[i] += gm;
        else if (j !== undefined) row[j] -= gm;
      }
    }
    const v = solveDense(g, rhs);
    if (!v) continue;
    const fraction = (net: string): number => {
      const c = find(net);
      if (c === out) return 1;
      const i = index.get(c);
      return i === undefined ? 0 : v[i];
    };
    if (op.gain * (fraction(op.inp) - fraction(op.inn)) > 1) bistable.push(op);
  }
  return bistable;
}

/** Solve a * x = b (Gaussian elimination, partial pivoting); null if singular.
 *  Overwrites `a` and `b`. */
function solveDense(a: Float64Array[], b: Float64Array): Float64Array | null {
  const n = b.length;
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(a[r][col]) > Math.abs(a[pivot][col])) pivot = r;
    if (!(Math.abs(a[pivot][col]) > 0)) return null;
    if (pivot !== col) {
      [a[pivot], a[col]] = [a[col], a[pivot]];
      [b[pivot], b[col]] = [b[col], b[pivot]];
    }
    const top = a[col];
    for (let r = col + 1; r < n; r++) {
      const row = a[r];
      const f = row[col] / top[col];
      if (f === 0) continue;
      for (let k = col; k < n; k++) row[k] -= f * top[k];
      b[r] -= f * b[col];
    }
  }
  const x = new Float64Array(n);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < n; k++) s -= a[r][k] * x[k];
    x[r] = s / a[r][r];
  }
  return x;
}

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Every word of `cards`: among them, the names of the nets they are on, as a
 * terminal or inside a B source's V(...). Words end at blanks and at the
 * marks of an expression, not at a hyphen: an element's name carries its
 * part's id, and an id like `m-n3-a` must not yield a net called n3.
 */
function wordsOf(cards: readonly string[]): Set<string> {
  const words = new Set<string>();
  for (const card of cards) {
    for (const word of card.split(/[\s(),=*+/]+/)) if (word) words.add(word);
  }
  return words;
}

function pinsReferencedByWires(componentId: string, wires: WireForSpice[]): string[] {
  const pins = new Set<string>();
  for (const w of wires) {
    if (w.start.componentId === componentId) pins.add(w.start.pinName);
    if (w.end.componentId === componentId) pins.add(w.end.pinName);
  }
  return [...pins];
}

function assignDeterministicNetNames(uf: UnionFind): Map<string, string> {
  const reps = [...uf.nets()].sort();
  const out = new Map<string, string>();
  let counter = 0;
  for (const rep of reps) {
    if (isRailNet(rep)) {
      out.set(rep, rep);
    } else {
      // Strip characters ngspice doesn't like from auto-names
      out.set(rep, `n${counter++}`);
    }
  }
  return out;
}

/** Card letters whose first two nodes conduct DC between them. */
const SERIES_CARD = /^[RLDVSBEH]/i;

/** A V card's value says it holds no voltage: a series sense source. */
const ZERO_VOLTS = /^(dc\s+)?0+(\.0*)?$/i;

/**
 * The union-find roots of the nets an explicit supply reaches, where a part's
 * VCC pin is powered by what is wired to it and must not join the logic rail.
 *
 * Supplies reach through series parts: a board rail, or a net a part
 * declares it powers (a battery's or a bench supply's positive terminal, a
 * generator's output, a regulator's VOUT), and every net those reach through
 * the parts' own cards (resistors, switches, diodes, sense sources, a
 * transistor's channel), stopping at ground. Other outputs (an op-amp's OUT,
 * a logic gate's Y, a custom chip's pin: a V, B, E or H card, or a declared
 * `drives` net) count only on their own net: through its feedback resistors
 * an op-amp output reached the pot that sets its input, and the pot lost the
 * rail it runs from.
 *
 * A pin of a board counts on its own net as well, driven or not, and past an
 * ammeter in the wire. Not past a contact: a button from a module's VCC to a
 * pin is a button to be read, on a canvas that lacks the wire to 5V. A supply
 * pad that gives nothing (`deadKeys`) counts as it does while it gives.
 *
 * The parts are emitted once with provisional net names for this. A part
 * that supplies or drives a net never conducts here (a battery would
 * otherwise carry its positive net through itself onto its negative side),
 * and neither does a subcircuit (an LM358 would join its inputs to its
 * supply pins).
 */
function suppliedRoots(
  uf: UnionFind,
  components: ReadonlyArray<ComponentForSpice>,
  resistiveWires: ReadonlyArray<WireForSpice>,
  pinKey: (componentId: string, pinName: string) => string,
  vcc: number,
  boardless: boolean,
  padKeys: ReadonlyArray<string>,
  gpioKeys: ReadonlyArray<string>,
  deadKeys: ReadonlyArray<string>,
  chipsOff: boolean | undefined,
): Set<string> {
  // Provisional names: the rails and ground keep theirs, every other net a
  // token no mapper can mistake for anything else.
  const tokenOfRoot = new Map<string, string>();
  const token = (key: string): string => {
    const name = uf.find(key);
    if (isRailNet(name)) return name;
    const root = uf.root(key);
    let t = tokenOfRoot.get(root);
    if (!t) tokenOfRoot.set(root, (t = `__net${tokenOfRoot.size}`));
    return t;
  };
  // Nodes outside any one part: wired nets, and ground as cards write it.
  const external = new Set<string>(['0']);
  const adj = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    if (a === b) return;
    if (!adj.has(a)) adj.set(a, new Set());
    if (!adj.has(b)) adj.set(b, new Set());
    adj.get(a)!.add(b);
    adj.get(b)!.add(a);
  };
  const supplies = new Set<string>();
  const driven = new Set<string>();
  // Nets that are one wire but for an instrument in it, or its own length.
  const oneWire = new UnionFind();
  const joinWire = (a: string, b: string) => {
    if (!isRailNet(a) && !isRailNet(b)) oneWire.union(a, b);
  };
  // The same parts are in this pass as in the deck: one that stays out of it
  // for a chip's pad on its net stays out here too.
  const padTokens = new Set(padKeys.filter((key) => uf.has(key)).map(token));
  const padDriven = (net: string): boolean => padTokens.has(net);

  for (const comp of components) {
    const emission = componentToSpice(
      comp,
      (pinName) => {
        const key = pinKey(comp.id, pinName);
        if (!uf.has(key)) return null;
        const t = token(key);
        external.add(t);
        return t;
      },
      { vcc, boardless, padDriven, chipsOff },
    );
    if (!emission) continue;
    const own = new Set([...(emission.supplies ?? []), ...(emission.drives ?? [])]);
    for (const n of emission.supplies ?? []) supplies.add(n);
    const pairs: Array<[string, string]> = [];
    for (const card of emission.cards) {
      const t = card.trim().split(/\s+/);
      const kind = (t[0] ?? '').charAt(0).toUpperCase();
      if (kind === 'Q') {
        pairs.push([t[1]!, t[3]!], [t[2]!, t[3]!]); // C-E channel, B-E junction
        continue;
      }
      if (kind === 'M') {
        pairs.push([t[1]!, t[3]!]); // the D-S channel; the gate is insulated
        continue;
      }
      if (!SERIES_CARD.test(kind) || t.length < 3) continue;
      const value = t.slice(3).join(' ');
      // A behavioural source written as a current (I = ...) holds no voltage.
      if (kind === 'B' && !/^v\s*=/i.test(value)) continue;
      pairs.push([t[1]!, t[2]!]);
      // A V card holds a voltage unless it is a 0 V sense source in series
      // with the part (one end inside the part); a 0 V source between two
      // wired nets (a generator turned to 0 V) still pins them together.
      const holds =
        kind === 'V'
          ? !ZERO_VOLTS.test(value) || (external.has(t[1]!) && external.has(t[2]!))
          : kind === 'B' || kind === 'E' || kind === 'H';
      if (holds && external.has(t[1]!)) own.add(t[1]!);
    }
    if (comp.metadataId.startsWith('instr-')) {
      for (const [a, b] of connectionPairs(emission.cards)) joinWire(a, b);
    }
    if (own.size > 0) {
      for (const n of own) driven.add(n);
    } else {
      for (const [a, b] of pairs) link(a, b);
    }
  }
  for (const w of resistiveWires) {
    const a = pinKey(w.start.componentId, w.start.pinName);
    const b = pinKey(w.end.componentId, w.end.pinName);
    if (!uf.has(a) || !uf.has(b)) continue;
    link(token(a), token(b));
    joinWire(token(a), token(b));
  }

  // Board rails supply what they reach, as a source's output does.
  for (const name of uf.nets()) if (isRailNet(name) && name !== '0') supplies.add(name);
  for (const key of deadKeys) if (uf.has(key)) supplies.add(token(key));
  const reached = new Set<string>([...driven].filter((n) => n !== '0'));
  const queue = [...supplies];
  const spread = new Set<string>();
  while (queue.length) {
    const n = queue.shift()!;
    if (n === '0' || spread.has(n)) continue;
    spread.add(n);
    reached.add(n);
    for (const m of adj.get(n) ?? []) if (!spread.has(m)) queue.push(m);
  }
  const onPad = new Set(
    gpioKeys.filter((key) => uf.has(key)).map((key) => oneWire.find(token(key))),
  );
  const out = new Set<string>();
  for (const [root, t] of tokenOfRoot) {
    if (reached.has(t) || onPad.has(oneWire.find(t))) out.add(root);
  }
  return out;
}

/** Card letters that tie their first two nodes together, for poweredBy. */
const HOLDING_CARD = /^[RLVBEH]$/;

/**
 * The diode a board's USB 5 V reaches its VIN / 5V pin through, when a part
 * powers that pin too: a 1 A Schottky of the kind dev boards fit (SS14,
 * B5819W, MBR120), 0.32 V at 0.1 A and 0.48 V at 1 A, 1 µA backwards.
 */
const BOARD_INPUT_DIODE = 'D_BOARD_INPUT';
const BOARD_INPUT_DIODE_MODEL = `.model ${BOARD_INPUT_DIODE} D(Is=1e-6 N=1.05 Rs=0.1)`;

/**
 * A series resistance this small is a connection, not a load: the netlist's
 * own closed switch contacts and button legs are 10 mΩ, an ammeter's shunt
 * 1 mΩ. Under 10 mV at 1 A, less than a bench supply's own output resistance.
 */
const CONNECTION_OHMS = 0.01;

/**
 * Node pairs a netlist joins with no voltage or load of its own: a 0 V sense
 * source (an ammeter's, an LED's, a regulator's), or a resistance of at most
 * CONNECTION_OHMS (a closed switch, an ammeter's shunt, a 1 cm wire). Takes
 * card lines; anything else (comments, models, directives) is skipped.
 */
export function connectionPairs(lines: readonly string[]): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const line of lines) {
    const t = line.trim().split(/\s+/);
    if (t.length < 4) continue;
    const kind = (t[0] ?? '').charAt(0).toUpperCase();
    const value = t.slice(3).join(' ');
    if (kind === 'V' && ZERO_VOLTS.test(value)) out.push([t[1]!, t[2]!]);
    else if (kind === 'R' && t.length === 4 && Math.abs(parseValueWithUnits(t[3], Infinity)) <= CONNECTION_OHMS) {
      out.push([t[1]!, t[2]!]);
    }
  }
  return out;
}

/** A part that declares the nets it powers, with its own cards (step 4). */
interface PoweringPart {
  id: string;
  supplies: readonly string[];
  cards: readonly string[];
}

/** The connections (connectionPairs) of one part's own cards. */
interface PartConnections {
  id: string;
  pairs: ReadonlyArray<[string, string]>;
}

/**
 * Which of `nets` a part powers, and which parts: net -> their ids. A part
 * powers a net when it declares one it supplies (a battery's or a bench
 * supply's +, a generator's output, a regulator's VOUT) that is that net or
 * is joined to it by other parts' connections (connectionPairs: an ammeter,
 * a closed switch), and its own cards hold that supply net against ground
 * through the same kind of connections. A part whose return does not reach
 * ground that way, through a resistor say, holds the net against nothing;
 * nor does one behind an open switch.
 *
 * One rule for two questions: whether a part powers a 3.3 V board's VIN / 5V
 * input (step 6, where the board's own 5 V then sits behind its USB diode),
 * and whether a part drives a board pin, which is then the input it is
 * (BuildNetlistResult.partPoweredNets). The connections are the parts' own
 * (step 4), so a pin the sketch drives LOW is not a wire to ground; and a
 * part's own cards never say where its output sits, so a generator set to
 * DC 0 V (a 0 V card, which reads as a wire) still drives its pin.
 */
function poweredBy(
  nets: Iterable<string>,
  powering: readonly PoweringPart[],
  partConnections: () => readonly PartConnections[],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const candidates = [...nets];
  if (candidates.length === 0 || powering.length === 0) return out;
  const fields = (card: string) => card.trim().split(/\s+/);
  const connections = partConnections();
  for (const part of powering) {
    // `joined`: the nets as the other parts' connections join them.
    // `held`: the same with this part's own cards, which hold its output.
    const joined = new UnionFind();
    const held = new UnionFind();
    for (const { id, pairs } of connections) {
      for (const [a, b] of pairs) {
        held.union(a, b);
        if (id !== part.id) joined.union(a, b);
      }
    }
    for (const card of part.cards) {
      const t = fields(card);
      const kind = (t[0] ?? '').charAt(0).toUpperCase();
      if (!HOLDING_CARD.test(kind) || t.length < 3) continue;
      // A behavioural source written as a current (I = ...) holds no voltage.
      if (kind === 'B' && !/^v\s*=/i.test(t.slice(3).join(' '))) continue;
      held.union(t[1]!, t[2]!);
    }
    const ground = held.find('0');
    const outputs = new Set<string>();
    for (const net of part.supplies) {
      if (joined.find(net) !== joined.find('0') && held.find(net) === ground) outputs.add(joined.find(net));
    }
    if (outputs.size === 0) continue;
    for (const net of candidates) {
      if (!outputs.has(joined.find(net))) continue;
      const ids = out.get(net) ?? [];
      if (!ids.includes(part.id)) ids.push(part.id);
      out.set(net, ids);
    }
  }
  return out;
}

function hasNet(netNames: Map<string, string>, name: string): boolean {
  for (const v of netNames.values()) if (v === name) return true;
  return false;
}

/** Index of a card's last token that is not a `param=value`: a device's model or a subcircuit's name. */
function lastNameIndex(t: readonly string[]): number {
  for (let i = t.length - 1; i > 0; i--) if (!t[i]!.includes('=')) return i;
  return -1;
}

/**
 * The nodes a netlist card joins by a DC path, read by the syntax of its
 * element letter, whatever the nodes are called. A part's internal node (a
 * supply's or a battery's `<id>_int`, an ammeter's `amm_<id>_mid`, an LED's
 * `<id>_sense_mid`) is a node like any other: the walk used to read a card's
 * nodes only while they were canvas nets, so one of those ended the card,
 * and every net reached only through such a part got a pull-down it did not
 * need. Two ammeters in one loop then disagreed and a MOSFET gate drew
 * 100 nA through its 100 MOhm (velxio/velxio-prod#99).
 *
 *   - R, L, V, I, B, F, H, W: their two nodes. A current source (I, F, a B
 *     written as I = ...) holds no voltage; it has always counted as a path.
 *     A resistor of OPEN_CONTACT_OHMS or more is a contact that may be open
 *     (a button not pressed, a slide switch's other leg) and joins nothing
 *     (velxio/velxio-prod#192).
 *   - E, G: their two output nodes; their control nodes are only sensed.
 *   - S: its control pair only. Its switch pair is a relay's contact, open or
 *     closed as the solve decides (#192); the control pair is the coil's,
 *     which conducts.
 *   - D: anode and cathode. Q: collector, base and emitter. J, Z: drain,
 *     gate and source. SPICE stamps GMIN across every pn junction, so a node
 *     reached only through a junction is never singular and needs no
 *     pull-down: an LED held off by a transistor carried 35 nA through one.
 *   - M: drain and source (the channel, and a VDMOS's body diode), with the
 *     bulk when the card has one (its junctions). The gate is insulated.
 *   - X: every node before the subcircuit's name (optimistic: a subcircuit
 *     is taken to join its pins).
 *   - C and anything else: none. A capacitor is open at DC.
 */
function dcPathNodes(card: string): string[] {
  const t = card.trim().split(/\s+/);
  if (t.length < 3) return [];
  switch (t[0]!.charAt(0).toUpperCase()) {
    case 'R':
      return parseValueWithUnits(t[3], 0) >= OPEN_CONTACT_OHMS ? [] : [t[1]!, t[2]!];
    case 'L':
    case 'V':
    case 'I':
    case 'B':
    case 'F':
    case 'H':
    case 'W':
    case 'E':
    case 'G':
    case 'D':
      return [t[1]!, t[2]!];
    case 'S':
      return t.length >= 5 ? [t[3]!, t[4]!] : [];
    case 'Q':
    case 'J':
    case 'Z':
      return t.length >= 5 ? [t[1]!, t[2]!, t[3]!] : [];
    case 'M': {
      const model = lastNameIndex(t);
      if (model < 4) return [];
      return model >= 5 ? [t[1]!, t[3]!, t[4]!] : [t[1]!, t[3]!];
    }
    case 'X': {
      const name = lastNameIndex(t);
      return name > 1 ? t.slice(1, name) : [];
    }
    default:
      return [];
  }
}

/** The most an external resistor may have for a pad's pull (step 4) to lose to it. */
const FIRM_OHMS = 10_000;

/** The two nodes of a card that holds one at the other's voltage plus its own, whatever a pad's pull draws. */
function firmPathNodes(card: string): string[] {
  const t = card.trim().split(/\s+/);
  const nodes = [t[1]!, t[2]!];
  switch (t[0]!.charAt(0).toUpperCase()) {
    case 'R':
      return parseValueWithUnits(t[3], Infinity) <= FIRM_OHMS ? nodes : [];
    case 'L':
    case 'V':
    case 'E':
    case 'H':
      return nodes;
    case 'B':
      return /^v/i.test(t[3] ?? '') ? nodes : [];
    default:
      return [];
  }
}

/** The DC paths of a card and the contact of a relay or a multiplexer (S), which the solve may have closed. */
function possiblePathNodes(card: string): string[] {
  return /^\s*s/i.test(card) ? card.trim().split(/\s+/).slice(1, 5) : dcPathNodes(card);
}

/**
 * Detect nets that lack a DC path to ground.
 *
 * Does a graph walk starting from node "0" and "vcc_rail" (both have a
 * hard-wired source in every circuit that references them), traversing the
 * DC paths of every card (dcPathNodes): resistors, inductors, sources,
 * junctions, a MOSFET's channel, subcircuits, a switch's control pair. A
 * part's internal nodes join the walk like any other node, but only canvas
 * nets are ever reported.
 *
 * Capacitors (C...) are intentionally NOT conductive in this walk — they are
 * OPEN at DC, so a net connected only via a C to another node is still
 * floating; and so is one reached only through a MOSFET's gate or the
 * control input of a controlled source.
 *
 * Neither is a contact that may be open: a resistor of OPEN_CONTACT_OHMS or
 * more (a button not pressed, a slide switch's other leg) or a relay's contact
 * (an S card's switch pair, open or closed as the solve decides). An input
 * that reaches nothing else floats on the bench, and here it gets the
 * pull-down every floating input gets: through the 1 GOhm alone a gate input
 * or an MCU pin wired to an open switch on 5 V sat at 5 V and read HIGH, a
 * voltmeter's 10 MOhm pulled it to 49.5 mV, and the digital gate engine,
 * where an open throw is Hi-Z, read the same input LOW
 * (velxio/velxio-prod#192). A closed contact beside the pull-down outweighs
 * it by ten orders of magnitude.
 *
 * An older version of this function used a "touched-by-R" heuristic: a net
 * was marked safe if ANY resistor terminal referenced it. That was wrong for
 * topologies like `V0-R1-n0-R2-n1-C-0` where n0 and n1 are chained through
 * R's but neither has a DC path to ground (shipping RC-low-pass example).
 * The graph walk fixes that — it only considers a net safe when a DC path
 * actually traces back to node "0".
 *
 * Returns the set of nets that should receive an auto 100 MΩ pull-down.
 */
/**
 * The floating nets in groups joined by DC paths (the same paths
 * detectFloatingNets follows), each group in the order the nets were found.
 * The walk goes through any node, a part's internal ones included (a
 * battery's cell behind its ESR, an ammeter's shunt): a floating net reaches
 * no ground by any path, so neither does anything the walk visits.
 */
function floatingGroups(floating: ReadonlySet<string>, cards: readonly string[]): string[][] {
  const adj = new Map<string, Set<string>>();
  const link = (a: string, b: string) => {
    if (a === b) return;
    if (!adj.has(a)) adj.set(a, new Set());
    if (!adj.has(b)) adj.set(b, new Set());
    adj.get(a)!.add(b);
    adj.get(b)!.add(a);
  };
  for (const line of cards) {
    const nodes = dcPathNodes(line);
    for (let i = 1; i < nodes.length; i++) link(nodes[0]!, nodes[i]!);
  }
  const seen = new Set<string>();
  const groups: string[][] = [];
  for (const start of floating) {
    if (seen.has(start)) continue;
    const group: string[] = [];
    const queue = [start];
    seen.add(start);
    while (queue.length) {
      const n = queue.shift()!;
      if (floating.has(n)) group.push(n);
      for (const m of adj.get(n) ?? []) {
        if (!seen.has(m)) {
          seen.add(m);
          queue.push(m);
        }
      }
    }
    groups.push(group);
  }
  return groups;
}

/**
 * The GND pins of sources stacked on another one, whose ground hint must be
 * dropped (see the call). A source is a bench supply or a generator: its +
 * pin (`+` / `SIG`) on a net that a board grounds, or that another kept GND
 * hint grounds, means its own GND sits below ground. Repeated until nothing
 * changes, in the components' order.
 */
function stackedSourceGrounds(
  uf: UnionFind,
  components: BuildNetlistInput['components'],
  wires: BuildNetlistInput['wires'],
  pinKey: (id: string, pin: string) => string,
): Set<string> {
  const wired = new Set<string>();
  for (const w of wires) {
    wired.add(pinKey(w.start.componentId, w.start.pinName));
    wired.add(pinKey(w.end.componentId, w.end.pinName));
  }
  const sources: Array<{ pos: string; gnd: string }> = [];
  const hints: string[] = [];
  for (const comp of components) {
    for (const pin of ['GND', 'gnd', 'VSS', 'VEE']) {
      const key = pinKey(comp.id, pin);
      if (wired.has(key) && GROUND_PIN_RE.test(pin)) hints.push(key);
    }
    if (comp.metadataId !== 'power-supply' && comp.metadataId !== 'signal-generator') continue;
    const gnd = pinKey(comp.id, 'GND');
    const pos = [pinKey(comp.id, '+'), pinKey(comp.id, 'SIG')].find((k) => wired.has(k));
    if (pos && wired.has(gnd)) sources.push({ pos, gnd });
  }
  const dropped = new Set<string>();
  for (let changed = true; changed; ) {
    changed = false;
    for (const s of sources) {
      if (dropped.has(s.gnd) || !uf.has(s.pos)) continue;
      const others = new Set(
        hints.filter((h) => h !== s.gnd && !dropped.has(h) && uf.has(h)).map((h) => uf.root(h)),
      );
      if (uf.find(s.pos) === '0' || others.has(uf.root(s.pos))) {
        dropped.add(s.gnd);
        changed = true;
      }
    }
  }
  return dropped;
}

function detectFloatingNets(
  netNames: Map<string, string>,
  cards: string[],
  internalNodes: ReadonlySet<string> = new Set(),
): Set<string> {
  // Internal nodes (a pin's driver behind its output impedance) are paths
  // like any net, so a load reached through one is not floating.
  const nets = new Set([...netNames.values(), ...internalNodes]);
  const reachable = reachedFromRails(cards, dcPathNodes);
  const floating = new Set<string>();
  for (const net of nets) {
    if (isRailNet(net)) continue;
    if (!reachable.has(net)) floating.add(net);
  }
  return floating;
}

/** The nodes `joined` ties to ground or to a supply, through any number of cards. */
function reachedFromRails(cards: readonly string[], joined: (card: string) => string[]): Set<string> {
  // An undirected adjacency list: the nodes a card joins are all connected to
  // one another.
  const adj = new Map<string, Set<string>>();
  function ensure(n: string) {
    if (!adj.has(n)) adj.set(n, new Set());
    return adj.get(n)!;
  }
  function link(a: string, b: string) {
    if (a === b) return;
    ensure(a).add(b);
    ensure(b).add(a);
  }

  for (const line of cards) {
    const nodes = joined(line);
    for (let i = 1; i < nodes.length; i++) link(nodes[0]!, nodes[i]!);
  }

  // BFS from node "0" plus every present rail ("vcc_rail" / "aux_rail_*" —
  // each has a V_..._RAIL → 0 source edge whenever it is referenced).
  const reachable = new Set<string>();
  const queue: string[] = ['0'];
  if (adj.has('vcc_rail')) queue.push('vcc_rail');
  for (const n of adj.keys()) {
    if (isAuxRailNet(n)) queue.push(n);
  }
  while (queue.length) {
    const n = queue.shift()!;
    if (reachable.has(n)) continue;
    reachable.add(n);
    const neigh = adj.get(n);
    if (!neigh) continue;
    for (const m of neigh) if (!reachable.has(m)) queue.push(m);
  }
  return reachable;
}

/**
 * Build a wireId → netName map: the net of each wire's start pin, exactly as
 * buildNetlist names it. Lightweight (no SPICE call) — suitable for the
 * overlay to look up voltages.
 *
 * This used to repeat buildNetlist's union-find and drifted from it more
 * than once (a wire with a length, a board GND pin missing from its list):
 * the n0/n1 names are positional, so any drift made a consumer read a
 * neighbouring node. The rails a part's VCC pin joins now depend on the
 * supplies wired to it (velxio/velxio-prod#102), so it asks buildNetlist.
 */
export function buildWireNetMap(
  input: Pick<BuildNetlistInput, 'components' | 'wires' | 'boards'>,
): Map<string, string> {
  const { pinNetMap } = buildNetlist({ ...input, analysis: { kind: 'op' } });
  const result = new Map<string, string>();
  for (const w of input.wires) {
    const netName = pinNetMap.get(`${w.start.componentId}:${w.start.pinName}`);
    if (netName) result.set(w.id, netName);
  }
  return result;
}


/** Re-export types for callers. */
export type { BuildNetlistInput, ComponentForSpice, BoardForSpice, WireForSpice } from './types';
