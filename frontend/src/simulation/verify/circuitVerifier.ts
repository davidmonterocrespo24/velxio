/**
 * circuitVerifier — pre-flight safety check run when the user presses Run.
 *
 * Runs a one-shot ngspice solve against the current canvas and inspects the
 * branch currents for real-world fault conditions:
 *
 *   - **Short circuit**: any voltage source delivering current well above what
 *     a sensible circuit needs (default threshold: 500 mA). Catches the
 *     classic "5 V tied straight to GND" bug.
 *   - **LED overcurrent**: forward current above the datasheet absolute max
 *     (20 mA for standard 5 mm LEDs). Catches missing or undersized series
 *     resistors.
 *   - **Resistor overpower**: I²·R > rated power (1/4 W default). Catches
 *     load resistors that would burn out in the real world.
 *   - **Starved or backwards LED**: an LED that conducts forward but far
 *     too little to light (megaohms in series), or one wired backwards. An
 *     LED the circuit simply holds off is not a fault and is not reported.
 *
 * Results are split into `errors` (severe enough to block the user with a
 * confirm dialog) and `warnings` (non-blocking — the simulation can proceed).
 *
 * The verifier never throws; if ngspice fails to converge it returns a
 * single solver-error warning and the rest of the rules are skipped.
 */
import { lineGaps } from '../line/requestLine';
import { tCatalogVerifier } from '../../i18n/catalog';
import {
  GROUND_PIN_RE,
  VCC_PIN_RE,
  boardSupplyAt,
  buildNetlist,
  connectionPairs,
  outranksSupply,
  sanitizeSpiceId,
  type BoardSupply,
} from '../spice/NetlistBuilder';
import { MIN_SUPPLY_LIMIT_A, RELAY_PULL_IN_FRACTION, isSpiceMapped, relayCoilOf } from '../spice/componentToSpice';
import { runNetlist as runSpice } from '../spice/runNetlist';
import { branchKey, senseBranchKey } from '../spice/branchKey';
import { UnionFind } from '../spice/unionFind';
import { outputStageNodes } from '../spice/outputStage';
import { BOARD_PIN_GROUPS, auxRailNetName, logicRailNetName, railVolts } from '../spice/boardPinGroups';
import { breadboardGroupKey, hasInternalNets, isBreadboard } from '../../utils/breadboardNets';
import type { BoardForSpice, BuildNetlistInput, ElectricalSolveResult } from '../spice/types';
import { formatFieldValue, readValueField, unreadableValues } from '../spice/valueFields';
import { formatQuantity } from '../spice/valueParser';
import { readSpan, spanStats, subtract } from '../spice/waveformStats';
import { boardRatingFor, COMPONENT_RATINGS, ratedSupplyPin } from './componentRatings';
import { chipBackedPart, chipBackedPinPads } from '../customChips/chipBackedParts';
import { hasChipLikePads } from '../customChips/chipLikePads';
import { LED_UNLIMITED_AMPS } from '../ledLimits';
import { isRatedResistor, resistorPowerRating } from '../parts/resistorRating';
import { RGB_LED_CHANNELS, rgbLedSenseKey, rgbLedSenseSource } from '../rgbLed';
import { SEVEN_SEGMENT_PINS, sevenSegmentDigits, sevenSegmentSenseKey, sevenSegmentWiredDigits } from '../benchParts';
import { gpioOverVoltages, wiredPinsByPart } from './gpioOverVoltage';
import { reversedSupplyWarnings, type PowerPinsLookup } from './reversedSupply';
import { readTransistor, transistorFindings, type RatingsLookup } from './transistorStress';
import { BOARD_KIND_LABELS } from '../../types/board';
import type { BoardKind } from '../../types/board';
import { flagProperty } from '../../utils/flagProperty';
import type { TimeWaveforms } from '../spice/types';

/**
 * The pads a chip-backed part takes its supply on, by name: VCC, VDD, VIN and
 * the rail names (5V, 3V3), numbered or not. Its ground pads are the ones
 * the netlist grounds (GROUND_PIN_RE).
 */
const CHIP_SUPPLY_PAD_RE = /^(vcc|vdd|vin|5v|3v3|3\.3v)([._]?\d+)?$/i;

export type WarningSeverity = 'error' | 'warning';
export type WarningCode =
  | 'solver-failed'
  | 'invalid-value'
  | 'source-conflict'
  | 'unstable-solve'
  | 'short-circuit'
  | 'source-overload'
  | 'supply-on-rail'
  | 'led-overcurrent'
  | 'over-voltage'
  | 'reverse-polarity'
  | 'missing-connection'
  | 'power-short'
  | 'shorted-component'
  | 'resistor-overpower'
  | 'led-no-current'
  | 'led-reverse-biased'
  | 'unsupported-sensor'
  | 'unpowered-net'
  | 'no-return-path'
  | 'voltage-mismatch'
  | 'bus-off-pins'
  | 'transistor-overvoltage'
  | 'transistor-overcurrent'
  | 'transistor-overpower';

export interface CircuitWarning {
  severity: WarningSeverity;
  code: WarningCode;
  /** Component this warning is attached to (when applicable). */
  componentId?: string;
  /** Human-readable message — already includes units and the actual value. */
  message: string;
  /** Extra diagnostic value (current in A, power in W, …). */
  metric?: number;
}

export interface VerificationResult {
  errors: CircuitWarning[];
  warnings: CircuitWarning[];
  /** Number of components inspected — useful for "nothing to check" UI. */
  componentsChecked: number;
  /** The full solve result, surfaced so callers can do extra checks. */
  solve?: ElectricalSolveResult;
}

// ── Rule thresholds (overridable per call) ────────────────────────────────

export interface VerifierConfig {
  /** Source current above this is flagged as a probable short circuit (A). */
  shortCircuitAmps: number;
  /** LED forward current above this is flagged as overcurrent (A). */
  ledMaxAmps: number;
  /** Default resistor power rating, W. Used when no property override. */
  resistorMaxWatts: number;
  /** Below this the LED is "wired but dark" — surface a hint. */
  ledMinAmps: number;
  /**
   * Below this forward current an LED is simply off, as the circuit asks:
   * junction leakage behind a comparator's low output or an off transistor
   * (picoamperes), or an open contact's 1 GOhm (a few nA at the voltages
   * circuits use). Between this and ledMinAmps it conducts but is starved by
   * a resistance of megaohms in series (velxio/velxio-prod#134).
   */
  ledOffAmps: number;
  /**
   * `${boardId}:${pinName}` of the board sources the PRE-FLIGHT invented
   * (every wired GPIO assumed HIGH). Only set by verifyCircuitFromStore; the
   * live solver never synthesizes. Used to word a conflict honestly.
   */
  synthesizedPins?: ReadonlySet<string>;
  /**
   * A part's datasheet ratings, from its metadata (PartRatings): the
   * transistors Rule 7 holds to them. verifyCircuitFromStore reads the
   * component registry; without it, the rule is skipped.
   */
  ratingsOf?: RatingsLookup;
  /**
   * Whether pad `pinName` of part `componentId` has a board's pad on it
   * through a socket (a carrier a board is plugged into): one net with no
   * wire drawn, which the wires alone cannot show. verifyCircuitFromStore
   * answers it from the canvas (PinTrace boardSeatedOnSocketPad); without
   * it, a socket pad joins nothing but its wires.
   */
  socketSeatedPad?: (componentId: string, pinName: string) => boolean;
  /** The supply and ground pins of a part (partPowerPins); absent, how a part is fed is not checked. */
  powerPinsOf?: PowerPinsLookup;
}


export const DEFAULT_CONFIG: VerifierConfig = {
  shortCircuitAmps: 0.5,
  ledMaxAmps: 0.02,
  resistorMaxWatts: 0.25,
  ledMinAmps: 1e-6,
  ledOffAmps: 1e-7,
};

/**
 * An LED backwards by more than this is reported as wired backwards: past
 * any leakage a forward circuit leaves across a dark LED (an LM358's low
 * output sits a few millivolts from ground).
 */
const LED_REVERSE_HINT_VOLTS = 0.5;
/** The reverse voltage most LEDs are rated to withstand (5 mm LED datasheets: VR = 5 V). */
const LED_REVERSE_RATED_VOLTS = 5;

// ── What joins a supply pin to ground (power-short) ──────────────────────

/** A breadboard group key as a person finds it on the canvas. */
function stripLabel(componentId: string, metadataId: string, key: string): string {
  if (isBreadboard(metadataId)) {
    const col = /^col(\d+)([tb])$/.exec(key);
    if (col) {
      return tCatalogVerifier(
        'stripBreadboardCol',
        'strip {{col}}{{side}} of breadboard {{id}} (column {{col}}, holes {{holes}})',
        { col: col[1], side: col[2], id: componentId, holes: col[2] === 't' ? 'a-e' : 'f-j' },
      );
    }
    const rail = /^rail([tb])([pn])$/.exec(key);
    if (rail) {
      const pos =
        rail[1] === 't'
          ? tCatalogVerifier('railTop', 'top')
          : tCatalogVerifier('railBottom', 'bottom');
      return tCatalogVerifier(
        'stripBreadboardRail',
        'the {{pos}} {{sign}} rail of breadboard {{id}}',
        { pos, sign: rail[2] === 'p' ? '+' : '−', id: componentId },
      );
    }
  }
  return tCatalogVerifier(
    'stripInternalPins',
    'the internally joined pins {{key}} of {{id}}',
    { key, id: componentId },
  );
}

/** "lcd1's GND, VCC, SDA and SCL pins", grouped per part in the order met. */
function pinList(pins: Array<[string, string]>): string {
  const byPart = new Map<string, string[]>();
  for (const [comp, pin] of pins) {
    const list = byPart.get(comp) ?? [];
    if (!list.includes(pin)) list.push(pin);
    byPart.set(comp, list);
  }
  const and = (xs: string[]): string =>
    xs.length <= 1
      ? (xs[0] ?? '')
      : tCatalogVerifier('listAnd', '{{head}} and {{last}}', {
          head: xs.slice(0, -1).join(', '),
          last: xs[xs.length - 1],
        });
  return and(
    Array.from(byPart, ([comp, names]) =>
      names.length > 1
        ? tCatalogVerifier('pinListPlural', "{{comp}}'s {{pins}} pins", { comp, pins: and(names) })
        : tCatalogVerifier('pinListSingle', "{{comp}}'s {{pins}} pin", { comp, pins: and(names) }),
    ),
  );
}

/**
 * The power-short message for `pin` of `boardId`, whose net is ground: what
 * joins it to a ground pin on the shortest path through the wires, and when
 * that path runs through a breadboard strip (or a part that joins some of its
 * own pins), the strip and every part pin it holds. A header pushed down one
 * strip shorts all its pins, and "the 3V3 pin is wired to ground" alone
 * named nothing the user could find (velxio/velxio-prod#21).
 */
function powerShortMessage(input: BuildNetlistInput, boardId: string, pin: string): string {
  const fallback = tCatalogVerifier('powerShort', 'Power is shorted to ground — the {{pin}} supply pin of {{boardId}} is wired to ground (GND). Remove that connection; it would dump the full supply current through the wire.', { pin, boardId });
  const meta = new Map<string, string>();
  for (const c of input.components) meta.set(c.id, c.metadataId);
  const boardGround = new Map<string, Set<string>>();
  for (const b of input.boards) boardGround.set(b.id, new Set(b.groundPinNames ?? []));
  const adj = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    (adj.get(a) ?? adj.set(a, []).get(a)!).push(b);
    (adj.get(b) ?? adj.set(b, []).get(b)!).push(a);
  };
  // `group|<comp>|<key>` stands for a strip: every hole of it a wire touches.
  const groupOf = (comp: string, pinName: string): string | null => {
    const m = meta.get(comp);
    if (!m || !hasInternalNets(m)) return null;
    const key = breadboardGroupKey(m, pinName);
    return key ? `group|${comp}|${key}` : null;
  };
  const holders = new Map<string, Array<[string, string]>>();
  for (const wire of input.wires) {
    const a = `${wire.start.componentId}:${wire.start.pinName}`;
    const b = `${wire.end.componentId}:${wire.end.pinName}`;
    link(a, b);
    for (const [end, other] of [
      [wire.start, wire.end],
      [wire.end, wire.start],
    ] as const) {
      const g = groupOf(end.componentId, end.pinName);
      if (!g) continue;
      link(`${end.componentId}:${end.pinName}`, g);
      if (other.componentId !== end.componentId) {
        (holders.get(g) ?? holders.set(g, []).get(g)!).push([other.componentId, other.pinName]);
      }
    }
  }
  const isGround = (key: string): boolean => {
    if (key.startsWith('group|')) return false;
    const i = key.indexOf(':');
    const comp = key.slice(0, i);
    const name = key.slice(i + 1);
    const m = meta.get(comp);
    if (m && (hasInternalNets(m) || m.startsWith('instr-'))) return false;
    return boardGround.get(comp)?.has(name) === true || GROUND_PIN_RE.test(name);
  };
  const start = `${boardId}:${pin}`;
  const parent = new Map<string, string | null>([[start, null]]);
  const queue = [start];
  let hit: string | null = null;
  while (queue.length && !hit) {
    const at = queue.shift()!;
    for (const next of adj.get(at) ?? []) {
      if (parent.has(next)) continue;
      parent.set(next, at);
      if (isGround(next)) {
        hit = next;
        break;
      }
      queue.push(next);
    }
  }
  if (!hit) return fallback;
  const strips: string[] = [];
  for (let at: string | null = hit; at; at = parent.get(at) ?? null) {
    if (at.startsWith('group|')) strips.unshift(at);
  }
  const i = hit.indexOf(':');
  const ground = tCatalogVerifier('pinOf', "{{comp}}'s {{pin}} pin", {
    comp: hit.slice(0, i),
    pin: hit.slice(i + 1),
  });
  if (strips.length === 0) {
    return tCatalogVerifier(
      'powerShortDirect',
      'Power is shorted to ground — the {{pin}} supply pin of {{boardId}} is wired to ground ({{ground}}). Remove that connection; it would dump the full supply current through the wire.',
      { pin, boardId, ground },
    );
  }
  const label = (g: string): string => {
    const [, comp, key] = g.split('|');
    return stripLabel(comp, meta.get(comp) ?? '', key);
  };
  // Every strip the path crosses, in order: a wire from one strip to another
  // carries the short on, and naming only the first one (with the supply pin
  // as all it "joins") pointed at nothing wrong.
  const last = strips[strips.length - 1];
  const held = holders.get(last) ?? [];
  // One pin on the last strip that is the ground pin itself is said already.
  const where =
    held.length > 1
      ? tCatalogVerifier('powerShortWhereJoins', ', which joins {{pins}}', { pins: pinList(held) })
      : held.length === 1 && `${held[0][0]}:${held[0][1]}` !== hit
        ? tCatalogVerifier('powerShortWhereSingle', ', where {{pins}} is', { pins: pinList(held) })
        : '';
  const [, comp] = last.split('|');
  const onBreadboard = strips.every((g) => isBreadboard(meta.get(g.split('|')[1]) ?? ''));
  const advice =
    strips.length > 1
      ? tCatalogVerifier(
          'powerShortAdviceMultiStrip',
          'A wire between two strips joins them into one connection: remove the wire that carries the supply across, or move those pins apart.',
        )
      : onBreadboard
        ? tCatalogVerifier(
            'powerShortAdviceBreadboard',
            'All the holes of a breadboard strip or rail are one connection: put those pins in separate strips, or remove the wire that joins them.',
          )
        : tCatalogVerifier(
            'powerShortAdviceComponent',
            '{{comp}} joins those pins itself: remove the wire that brings the supply to them.',
            { comp },
          );
  const joiner = tCatalogVerifier('powerShortStripJoin', ', then a wire to ');
  return tCatalogVerifier(
    'powerShortViaStrip',
    'Power is shorted to ground — the {{pin}} supply pin of {{boardId}} reaches ground ({{ground}}) through {{strips}}{{where}}. {{advice}}',
    { pin, boardId, ground, strips: strips.map(label).join(joiner), where, advice },
  );
}

// ── Public API ───────────────────────────────────────────────────────────

/** Build a netlist, solve, and return any safety warnings. */
export async function verifyCircuit(
  input: BuildNetlistInput,
  partialConfig: Partial<VerifierConfig> = {},
): Promise<VerificationResult> {
  const config = { ...DEFAULT_CONFIG, ...partialConfig };
  const errors: CircuitWarning[] = [];
  const warnings: CircuitWarning[] = [];

  // Branch-current vectors that the solver returned as NaN / Infinity.
  // A non-finite branch current is not "no current" — it means ngspice
  // could not find a stable operating point for that source (the classic
  // case: a forward-biased LED with no series resistor, or a dead short).
  // We must NOT silently treat these as 0 A; they get surfaced as a
  // blocking "cannot emulate" fault below.
  const nonFiniteBranches = new Set<string>();

  // ── Line-owning sensors the wired board cannot host (no solve) ────────
  // A DHT22 or an HC-SR04 asks the board it is wired to for the line
  // contract when it mounts (simulation/line/requestLine). A board that
  // cannot honour it refuses with a reason, and that reason is the only thing
  // standing between the user and a sensor that silently never answers: the
  // Pi family reads its pins over a serial link, the STM32 worker has no
  // single-wire handlers, a QEMU engine that does not exist for this chip.
  // Surfaced here, at Run, next to the electrical checks. Non-blocking: the
  // rest of the circuit may be fine.
  for (const gap of lineGaps()) {
    if (gap.componentId && !input.components.some((c) => c.id === gap.componentId)) continue;
    warnings.push({
      severity: 'warning',
      code: 'unsupported-sensor',
      componentId: gap.componentId,
      // A board with no analog input refuses a pot or a joystick the same
      // way, but "will not answer" is the wrong sentence for it: the part is
      // fine, the pin cannot measure. Its `why` already names the converter.
      // ...and an e-paper panel that refreshed blank is wired correctly and
      // did answer: what is wrong is where the driver sent the picture.
      message:
        gap.code === 'no-adc'
          ? `${gap.sensorType} on GPIO ${gap.pin}: ${gap.why}`
          : gap.code === 'epaper-old-plane-only'
            ? `e-paper panel: ${gap.why}`
            : `${gap.sensorType} on GPIO ${gap.pin} will not answer here: ${gap.why}`,
    });
  }

  // ── Fields whose text is not a value (no solve) ───────────────────────
  // A resistance, a capacitance, a supply voltage or a generator frequency
  // the value parser cannot read ("4,7k", "1 000", "5 V DC") is simulated
  // with the field's default, so the circuit on screen is not the one that
  // runs. Say which field and what it runs with. Before the shared parser
  // such a text became some other number ("4,7k" was 4k) or NaN, and one
  // NaN made ngspice reject the whole circuit with a bare "circuit not
  // parsed" (velxio/velxio-prod#105, #118). Blocking, with Run anyway.
  //
  // An EMPTY field says no number the default would contradict: the part
  // runs with the value a new one has, as it always did for a resistor, so
  // that is a warning, and the inspector keeps its note under the field. A
  // field the part's mode does not read (a DC supply's frequency) is never
  // reported at all (unreadableValues).
  for (const comp of input.components) {
    for (const bad of unreadableValues(comp)) {
      const fallback = formatFieldValue(bad.field.fallback, bad.field.unit);
      if (bad.empty) {
        warnings.push({
          severity: 'warning',
          code: 'invalid-value',
          componentId: comp.id,
          message:
            tCatalogVerifier('fieldEmpty', '{{part}} {{id}}: its {{field}} is empty, so it runs with {{fallback}}, the part\'s default. Type a value to set it.', { part: comp.metadataId, id: comp.id, field: bad.field.label, fallback }),
        });
        continue;
      }
      errors.push({
        severity: 'error',
        code: 'invalid-value',
        componentId: comp.id,
        message:
          tCatalogVerifier('fieldInvalid', '{{part}} {{id}}: its {{field}} "{{raw}}" is not a value the simulator can read ({{why}}). It runs with {{fallback}} until the field is fixed.', { part: comp.metadataId, id: comp.id, field: bad.field.label, raw: String(bad.raw), why: bad.why, fallback }),
      });
    }
  }

  // ── Buses a Raspberry Pi has only on fixed pins (no solve) ────────────
  // Same placement as the line gaps above, for the same reason: pure wiring,
  // reported even when the netlist cannot be built.
  warnings.push(...piBusPinWarnings(input));

  // ── Parts fed the wrong way round (no solve) ──────────────────────────
  warnings.push(...reversedSupplyWarnings(input, config.powerPinsOf));

  // Reported BEFORE the netlist is built, on purpose. This loop reads nothing
  // but input.components, and buildNetlist throws on a canvas the emitter
  // cannot express — verifyCircuitFromStore then returns null and the toolbar
  // treats null as "proceed, say nothing". Ordered after it, an unrelated
  // netlist failure elsewhere on the canvas swallowed the one warning telling
  // the user their sensor will never answer.
  // Run a forced .op solve so currents are scalar and deterministic.
  const opInput: BuildNetlistInput = { ...input, analysis: { kind: 'op' } };
  const { netlist, pinNetMap, nets, partPoweredNets } = buildNetlist(opInput);

  // ── Ideal sources fighting over one net (graph-based, no solve) ────────
  // Two ideal voltage sources on the same pair of nodes make the .op matrix
  // singular. ngspice then rejects the whole deck and the live solver publishes
  // no voltages at all: every meter reads 0 V, every LED goes dark, and until
  // 2026-09-05 nothing said why (a 7805's VOUT wired into a XIAO's 5V pin was
  // reported as "my 9 V battery reads 0 V"). Detected from the netlist itself
  // so both sides get named; blocking, because nothing on the canvas solves.
  const sourceConflicts = findSourceConflicts(netlist, input, config.synthesizedPins);
  errors.push(...sourceConflicts);
  // A board pin driven against a part that powers its net (a bench supply or
  // a battery behind its own resistance, so the solve has an answer): the
  // same fight, named the same way, and never as that part's current limit
  // or short circuit (Rule 1 leaves these parts alone).
  const pinDriveConflicts = findPinDriveConflicts(
    input,
    pinNetMap,
    partPoweredNets,
    config.synthesizedPins,
    new Set(sourceConflicts.map((c) => c.componentId ?? '')),
  );
  errors.push(...pinDriveConflicts);
  const fightingPins = new Set(pinDriveConflicts.map((c) => c.componentId ?? ''));


  // Every part's wired pins, by component id. The graph rules read them, and
  // so does a registered supply's reader (sourceOf): a converter whose input
  // is not wired is no source at all.
  const wiredPins = wiredPinsByPart(input);
  const sourceOf = (comp: BuildNetlistInput['components'][number]): SupplySourceInfo | null =>
    sourceInfo(comp, wiredPins.get(comp.id) ?? NO_PINS);

  // The boards' own supply that holds each net, and the pad it is on.
  const boardSupplyOn = new Map<string, { supply: BoardSupply; board: BoardForSpice; pin: string }>();
  for (const board of input.boards) {
    for (const pin of wiredPins.get(board.id) ?? []) {
      const net = pinNetMap.get(`${board.id}:${pin}`);
      const supply = boardSupplyAt(board, pin);
      if (net === undefined || net === '0' || !supply) continue;
      if (outranksSupply(supply, boardSupplyOn.get(net)?.supply)) boardSupplyOn.set(net, { supply, board, pin });
    }
  }

  // ── Board over-voltage (graph-based, no solve) ─────────────────────────
  // Runs BEFORE the solve so it still reports even when an external source on
  // a board's vcc rail makes the .op singular. A board's supply pins collapse
  // to self-driven rail nets (main pins → `vcc_rail`, off-voltage pins →
  // `aux_rail_*`), each held at its nominal voltage, so an over-voltage can't
  // be read from node voltages — instead check the wiring directly: a power
  // source wired to a board supply pin whose nominal voltage exceeds that
  // pin's rating. Non-blocking.
  const boardWarned = new Set<string>();
  for (const board of input.boards) {
    if (!board.boardKind) continue;
    const rating = boardRatingFor(board.boardKind);
    if (!rating) continue;
    for (const wire of input.wires) {
      if (boardWarned.has(board.id)) break;
      for (const [boardEnd, srcEnd] of [
        [wire.start, wire.end],
        [wire.end, wire.start],
      ] as const) {
        if (boardEnd.componentId !== board.id) continue;
        const sp = ratedSupplyPin(rating, boardEnd.pinName);
        if (!sp) continue;
        const src = input.components.find((c) => c.id === srcEnd.componentId);
        if (!src) continue;
        const info = sourceOf(src);
        if (!info || !info.posPins.includes(srcEnd.pinName)) continue;
        if (info.volts > sp.absMaxVoltage) {
          boardWarned.add(board.id);
          warnings.push({
            severity: 'warning',
            code: 'over-voltage',
            componentId: board.id,
            message: tCatalogVerifier('boardOverVoltage', '{{label}} {{boardId}} has {{volts}} wired to its {{pin}} pin — above its {{maxVolts}} maximum. Real hardware would likely be damaged. Use the correct supply voltage (a regulator or level shifter).', { label: rating.label, boardId: board.id, volts: formatVoltsAgainst(info.volts, sp.absMaxVoltage), pin: boardEnd.pinName, maxVolts: formatVoltsAgainst(sp.absMaxVoltage, sp.absMaxVoltage) }),
            metric: info.volts,
          });
          break;
        }
      }
    }
  }

  // ── A board supply pin on a higher one (graph-based, no solve) ─────────
  // Two boards' supplies joined, or one board's 5V and 3V3. A pad no rating
  // names (most boards have none yet) is held to the voltage it carries.
  for (const board of input.boards) {
    if (!board.boardKind || boardWarned.has(board.id)) continue;
    const rating = boardRatingFor(board.boardKind);
    for (const pin of wiredPins.get(board.id) ?? []) {
      const from = boardSupplyOn.get(pinNetMap.get(`${board.id}:${pin}`) ?? '0');
      if (!from) continue;
      const { volts } = from.supply;
      const max = rating && ratedSupplyPin(rating, pin)?.absMaxVoltage;
      const own = boardSupplyAt(board, pin)?.volts;
      const limit = max ?? (own === undefined ? undefined : own * 1.1);
      if (limit === undefined || volts <= limit) continue;
      const label = rating?.label ?? BOARD_KIND_LABELS[board.boardKind as BoardKind] ?? board.boardKind;
      const whose =
        from.board.id === board.id
          ? tCatalogVerifier('boardSupplyWhoseOwn', 'its own')
          : tCatalogVerifier('boardSupplyWhoseOther', "{{otherBoardId}}'s", {
              otherBoardId: from.board.id,
            });
      const against =
        max === undefined
          ? tCatalogVerifier('boardSupplyAgainstOwn', 'a {{own}} supply', { own: formatVolts(own!) })
          : tCatalogVerifier('boardSupplyAgainstMax', 'above its {{max}} maximum', {
              max: formatVolts(max),
            });
      warnings.push({
        severity: 'warning',
        code: 'over-voltage',
        componentId: board.id,
        message:
          tCatalogVerifier('boardSupplyConflict', '{{label}} {{boardId}} has {{whose}} {{fromPin}} pin ({{volts}}) wired to its {{pin}} pin, {{against}}. Real hardware would likely be damaged. Wire together only supply pins of the same voltage.', { label, boardId: board.id, whose, fromPin: from.pin, volts: formatVolts(volts), pin, against }),
        metric: volts,
      });
      break;
    }
  }

  // ── Wiring ERC (graph-based, no solve) ─────────────────────────────────
  // Bad-connection checks that don't need a solve, so they run even when the
  // circuit is too incomplete to solve. They read the per-component set of
  // wired pin names built above.
  const pinWired = (set: Set<string> | undefined, name: string): boolean => {
    if (!set) return false;
    if (set.has(name)) return true;
    // Tolerate ASCII '-' vs the Unicode minus on an electrolytic cap's "−" pin.
    if (name === '−' && set.has('-')) return true;
    if (name === '-' && set.has('−')) return true;
    return false;
  };

  // Missing power: a rated peripheral wired into the circuit but missing its
  // supply or ground connection won't work. (Boards live in input.boards, not
  // input.components, so they're correctly excluded — a board self-powers.)
  for (const comp of input.components) {
    const rating = COMPONENT_RATINGS[comp.metadataId];
    if (!rating) continue;
    const set = wiredPins.get(comp.id);
    if (!set || set.size === 0) continue; // not connected yet — not a mistake
    // A part the simulation feeds from the rail when its pins are left
    // unwired works on the canvas: say what it runs from, and that a real
    // one would not (velxio/velxio-prod#252).
    const railVolts = input.boards[0]?.vcc ?? 5;
    if (!rating.supplyPins.some((sp) => pinWired(set, sp.name))) {
      const pin = rating.supplyPins[0]?.name ?? 'VCC';
      warnings.push({
        severity: 'warning',
        code: 'missing-connection',
        componentId: comp.id,
        message: rating.railWhenUnwired
          ? tCatalogVerifier('missingVccRail', "{{label}} {{id}}'s {{pin}} pin isn't wired: the simulation runs it from the {{volts}} {{railKind}}, but a real one would have no supply. Wire {{pin}} to the supply it should run from.", { label: rating.label, id: comp.id, pin, volts: formatVolts(railVolts), railKind: input.boards.length > 0 ? 'board rail' : 'default rail' })
          : tCatalogVerifier('missingVcc', "{{label}} {{id}} is wired up but its power (VCC) pin isn't connected — connect it to a supply or it won't work.", { label: rating.label, id: comp.id }),
      });
    }
    if (!rating.gndPins.some((g) => pinWired(set, g))) {
      const pin = rating.gndPins[0] ?? 'GND';
      warnings.push({
        severity: 'warning',
        code: 'missing-connection',
        componentId: comp.id,
        message: rating.railWhenUnwired
          ? tCatalogVerifier('missingGndRail', "{{label}} {{id}}'s {{pin}} pin isn't wired: the simulation ties it to ground, but a real one would have no return. Wire {{pin}} to ground (or to the negative supply).", { label: rating.label, id: comp.id, pin })
          : tCatalogVerifier('missingGnd', "{{label}} {{id}} is wired up but its ground (GND) pin isn't connected — connect GND or it won't work.", { label: rating.label, id: comp.id }),
      });
    }
  }

  // Missing power on a chip-backed part: a catalog chip whose model runs on
  // the custom-chip host (registerChipBackedPart: the 74HC595, a decoder, a
  // counter). The host runs the model whether or not the chip's supply is
  // wired, so the simulation never shows this mistake, and the unpowered-net
  // rules below only judge the pins that ARE wired: a 74HC595 with VCC left
  // open passed with no finding at all. The real chip takes its power on
  // those pads and does nothing without them. Same rule as the rated parts
  // above, with the pads read from the part's own pin list (CHIP_SUPPLY_PAD_RE,
  // GROUND_PIN_RE), so a part registered from outside this module is covered
  // too. A pad counts as connected when it reaches another part or a board,
  // not merely a breadboard hole: a DIP chip seated in a breadboard has a
  // seat wire on every pin, its empty VCC column included. The user-programmed
  // custom chip stays out: it counts as self-powered (isActiveChip below), as
  // its chip.json need not list a supply at all.
  let strips: Map<string, string[]> | undefined;
  for (const comp of input.components) {
    if (COMPONENT_RATINGS[comp.metadataId]) continue; // the rule above covers it
    const spec = chipBackedPart(comp.metadataId);
    if (!spec) continue;
    const set = wiredPins.get(comp.id);
    if (!set || set.size === 0) continue; // not connected yet, not a mistake
    strips ??= wireStripGraph(input);
    const graph = strips;
    const connected = (pad: string): boolean =>
      pinWired(set, pad) && pinReachesAnotherPart(input, graph, comp.id, pad, config.socketSeatedPad);
    // Wired up = some pin reaches another part: a chip only seated in a
    // breadboard, nothing else wired yet, is not a mistake either.
    if (![...set].some(connected)) continue;
    const pads = chipBackedPinPads(spec).map(([, pad]) => pad);
    const supplyPads = pads.filter((pad) => CHIP_SUPPLY_PAD_RE.test(pad));
    const groundPads = pads.filter((pad) => GROUND_PIN_RE.test(pad));
    const missing: Array<[string[], string, string]> = [
      [
        supplyPads,
        tCatalogVerifier('chipMissingPower', 'power'),
        tCatalogVerifier('chipFixPower', "the supply its logic runs from, the board's 5V or 3V3 pin"),
      ],
      [
        groundPads,
        tCatalogVerifier('chipMissingGround', 'ground'),
        tCatalogVerifier('chipFixGround', "the board's GND"),
      ],
    ];
    for (const [group, what, fix] of missing) {
      if (group.length === 0 || group.some(connected)) continue;
      const pin = group.join(tCatalogVerifier('pinOr', ' or '));
      warnings.push({
        severity: 'warning',
        code: 'missing-connection',
        componentId: comp.id,
        message:
          tCatalogVerifier('chipPinUnwired', '{{part}} {{id}} is wired up but its {{pin}} pin connects to nothing (no wire, or a breadboard column with nothing else in it), so the chip has no {{what}}: a real one would do nothing, though the simulation runs it anyway. Wire {{pin}} to {{fix}}.', { part: comp.metadataId, id: comp.id, pin, what, fix }),
      });
    }
  }

  // Dangling two-terminal part: a resistor / LED / capacitor / diode connected
  // on only one side has no current path through it.
  for (const comp of input.components) {
    const pins = twoTerminalPins(comp.metadataId);
    if (!pins) continue;
    const set = wiredPins.get(comp.id);
    if (!set) continue;
    if (pinWired(set, pins[0]) !== pinWired(set, pins[1])) {
      warnings.push({
        severity: 'warning',
        code: 'missing-connection',
        componentId: comp.id,
        message: tCatalogVerifier('floatingTerminal', '{{part}} {{id}} is connected on only one side — its other terminal is floating, so no current can flow through it.', { part: comp.metadataId, id: comp.id }),
      });
    }
  }

  // Power rail tied to ground: a board supply pin (one the board declares as
  // its rail or aux rail, or a wired pin named like one) whose net is ground
  // shorts that supply. When a board drives the rail and no battery/signal-
  // generator source is present, the current-based short-circuit rule (which
  // only inspects those sources) misses it — so name it structurally here.
  // Judged on the nets, not on the pin names of a wire's two ends: those
  // flagged a potentiometer wired with its power pins swapped, whose 10 kOhm
  // track sits between the rails and shorts nothing (velxio/velxio-prod#21).
  // Blocking error.
  powerShort: for (const board of input.boards) {
    const supplyPins = new Set([
      ...(board.vccPinNames ?? []),
      ...(board.auxVolts !== undefined ? (board.auxPinNames ?? []) : []),
    ]);
    for (const wire of input.wires) {
      for (const end of [wire.start, wire.end]) {
        if (end.componentId === board.id && VCC_PIN_RE.test(end.pinName)) supplyPins.add(end.pinName);
      }
    }
    for (const pin of supplyPins) {
      if (pinNetMap.get(`${board.id}:${pin}`) !== '0') continue;
      errors.push({
        severity: 'error',
        code: 'power-short',
        message: powerShortMessage(input, board.id, pin),
      });
      break powerShort;
    }
  }

  // Two-terminal part shorted across itself: both terminals on the same net, so
  // it carries no voltage and has no effect on the circuit. Non-blocking hint.
  for (const comp of input.components) {
    const pins = twoTerminalPins(comp.metadataId);
    if (!pins) continue;
    const n0 = pinNetMap.get(`${comp.id}:${pins[0]}`) ?? (pins[0] === '−' ? pinNetMap.get(`${comp.id}:-`) : undefined);
    const n1 = pinNetMap.get(`${comp.id}:${pins[1]}`) ?? (pins[1] === '−' ? pinNetMap.get(`${comp.id}:-`) : undefined);
    if (n0 !== undefined && n1 !== undefined && n0 === n1) {
      warnings.push({
        severity: 'warning',
        code: 'shorted-component',
        componentId: comp.id,
        message: tCatalogVerifier('shortedAcrossSelf', '{{part}} {{id}} has both terminals on the same node — it is shorted out and has no effect on the circuit.', { part: comp.metadataId, id: comp.id }),
      });
    }
  }

  // ── Audit rules (2026-07): unpowered nets / missing return path / relay
  //    coil voltage mismatch ────────────────────────────────────────────────
  // Graph-based, no solve — they fire even on circuits ngspice cannot solve.
  // All three are non-blocking warnings: the goal is that the user (and the
  // agent's pre-flight) SEE the fault, not a hard stop. Motivated by real
  // audited circuits the verifier previously blessed with zero findings:
  // a battery with only one pole wired, a MOSFET switching a rail nothing
  // powers, a 12 V-coil relay fed from 5 V, and "power" nets with no source.
  {
    const boardIds = new Set(input.boards.map((b) => b.id));
    const compById = new Map(input.components.map((c) => [c.id, c] as const));
    // Board kinds double as component metadataIds in some flows (gallery
    // sweeps, tests pass boards inside `components`): treat those components
    // as self-powered boards. Keyed by kind → logic voltage.
    const boardVccByKind = new Map<string, number>(
      Object.entries(BOARD_PIN_GROUPS)
        .filter(([kind]) => kind !== 'default')
        .map(([kind, group]) => [kind, group.vcc] as const),
    );
    // Canvas element type of the esp32 board — appears as a component
    // metadataId in the gallery flows.
    if (!boardVccByKind.has('esp32-devkit-v1')) {
      boardVccByKind.set('esp32-devkit-v1', boardVccByKind.get('esp32') ?? 3.3);
    }
    // Programmable custom chips are active, self-powered parts (their pins
    // drive) — never report them or their nets as unpowered.
    const isActiveChip = (metadataId: string): boolean => metadataId === 'custom-chip';
    const dcSourceIds = new Set(
      input.components.filter((c) => sourceOf(c) !== null).map((c) => c.id),
    );

    const netOf = (entityId: string, pinName: string): string | undefined =>
      pinNetMap.get(`${entityId}:${pinName}`) ??
      (pinName === '−'
        ? pinNetMap.get(`${entityId}:-`)
        : pinName === '-'
          ? pinNetMap.get(`${entityId}:−`)
          : undefined);

    // Return-side nets: the canonical ground plus every net a discrete
    // source's negative terminal sits on. Everything in a circuit rides its
    // return net, so treating it as a conductor would merge unrelated
    // sub-circuits and mask dead branches — for POWER reachability these are
    // barriers, for RETURN reachability they are the highway.
    const NEG_PIN_NAMES = ['−', '-', 'GND'];
    const negPinsOf = (info: SupplySourceInfo): readonly string[] => info.negPins ?? NEG_PIN_NAMES;
    const returnNets = new Set<string>(['0']);
    for (const src of input.components) {
      const info = dcSourceIds.has(src.id) ? sourceOf(src) : null;
      if (!info) continue;
      for (const pinName of wiredPins.get(src.id) ?? []) {
        if (!negPinsOf(info).includes(pinName)) continue;
        const net = netOf(src.id, pinName);
        if (net) returnNets.add(net);
      }
    }

    // A part that only joins pads to each other: a breadboard, a terminal
    // block, a bus bar. Its connectivity is folded into the nets already and
    // it conducts nowhere else. A part can declare internal nets and be a
    // part like any other beside them: a motor driver module shorts a header
    // to its screws or joins its two grounds, and its supply reaches its
    // outputs all the same. Such a part drives loads off pads of its own
    // (hasChipLikePads) or is in the netlist. Left out of the regions as a
    // breadboard is, it cut what hangs on its outputs off every source: a
    // motor on the screws of such a driver was reported as "No power source
    // reaches" and its battery as having "no path back", in a circuit that
    // runs.
    const joinsPadsOnly = (metadataId: string): boolean =>
      hasInternalNets(metadataId) && !hasChipLikePads(metadataId) && !isSpiceMapped(metadataId);

    // Which pins of a part conduct to each other internally. Most parts join
    // all their wired pins (over-approximating conduction keeps false
    // positives down); transistors only conduct through their channel (a
    // MOSFET gate does not power its drain), and a relay's coil is
    // galvanically isolated from its contacts (each pole from the others).
    const conductionGroups = (metadataId: string, pins: string[]): string[][] => {
      if (/^mosfet-/.test(metadataId)) return [['D', 'S']];
      if (/^bjt-/.test(metadataId)) return [['C', 'E']];
      const relay = relayCoilOf(metadataId);
      if (relay) return [relay.coil, ...relay.contacts];
      return [pins];
    };

    // Region analysis: nets are nodes, entities join the nets their pins sit
    // on. `power: true` asks "which nets can a power source actually reach?"
    // (return nets don't bridge, sources don't conduct internally);
    // `power: false` asks "are these nets connected at all?" (everything
    // conducts — used for the return-path check).
    const buildRegions = (opts: { excludeId?: string; power: boolean }): UnionFind => {
      const uf2 = new UnionFind();
      const usable = (net: string | undefined): net is string =>
        net !== undefined && !(opts.power && returnNets.has(net));
      for (const [entityId, pins] of wiredPins) {
        if (entityId === opts.excludeId) continue;
        if (opts.power && dcSourceIds.has(entityId)) continue;
        const comp = compById.get(entityId);
        // A part that only shorts its own pins (breadboard, carrier board)
        // has that connectivity already folded into the nets.
        if (comp && joinsPadsOnly(comp.metadataId)) continue;
        // Channel-only conduction applies to POWER reachability (a MOSFET
        // gate cannot power the drain rail). For RETURN reachability every
        // pin joins: voltage-driven inputs (BJT base, MOSFET gate) are
        // legitimate signal sinks and must not read as broken loops.
        const groups = comp && opts.power
          ? conductionGroups(comp.metadataId, [...pins])
          : [[...pins]]; // boards and unknown entities conduct across all pins
        for (const group of groups) {
          let anchor: string | undefined;
          for (const pinName of group) {
            const net = netOf(entityId, pinName);
            if (!usable(net)) continue;
            uf2.add(net);
            if (anchor === undefined) anchor = net;
            else uf2.union(anchor, net);
          }
        }
      }
      // Wires join their endpoint nets (only length-modelled wires actually
      // split endpoints into two nets; for the rest this is a no-op union).
      for (const wire of input.wires) {
        const a = netOf(wire.start.componentId, wire.start.pinName);
        const b = netOf(wire.end.componentId, wire.end.pinName);
        if (usable(a) && usable(b)) {
          uf2.add(a);
          uf2.add(b);
          uf2.union(a, b);
        }
      }
      return uf2;
    };

    // Nets that genuinely inject power: discrete sources' positive terminals,
    // every non-ground board pin (GPIOs drive, supply pins supply), and the
    // shared VCC rail — but the rail only when a board actually defines it.
    // VCC-named component pins wired together WITHOUT any board form a
    // phantom rail that nothing powers (the audited "power net, no source").
    const positiveSourceNets = new Set<string>();
    const addEntitySourceNets = (entityId: string) => {
      for (const pinName of wiredPins.get(entityId) ?? []) {
        const net = netOf(entityId, pinName);
        if (net && !returnNets.has(net)) positiveSourceNets.add(net);
      }
    };
    for (const b of input.boards) addEntitySourceNets(b.id);
    for (const entityId of wiredPins.keys()) {
      // Endpoints belonging to no known component/board: be conservative and
      // treat them as power-capable rather than invent findings about them.
      if (!compById.has(entityId) && !boardIds.has(entityId)) addEntitySourceNets(entityId);
    }
    for (const c of input.components) {
      if (boardVccByKind.has(c.metadataId) || isActiveChip(c.metadataId)) {
        addEntitySourceNets(c.id);
      }
      const info = sourceOf(c);
      if (!info) continue;
      for (const pinName of wiredPins.get(c.id) ?? []) {
        if (!info.posPins.includes(pinName)) continue;
        const net = netOf(c.id, pinName);
        if (net && !returnNets.has(net)) positiveSourceNets.add(net);
      }
    }
    const railDriven =
      input.boards.length > 0 || input.components.some((c) => boardVccByKind.has(c.metadataId));
    if (railDriven) {
      positiveSourceNets.add('vcc_rail');
      // Aux rails (VIN / 5V on 3.3 V boards, 3V3 on 5 V boards) are board
      // -driven positive supplies too — Rule A1 must see them as sources.
      for (const b of input.boards) {
        positiveSourceNets.add(logicRailNetName(b, input.boards[0]));
        if (b.auxVolts !== undefined) positiveSourceNets.add(auxRailNetName(b.auxVolts));
      }
    }

    const skipForAudit = (c: BuildNetlistInput['components'][number]): boolean =>
      dcSourceIds.has(c.id) ||
      boardVccByKind.has(c.metadataId) ||
      isActiveChip(c.metadataId) ||
      joinsPadsOnly(c.metadataId) ||
      c.metadataId.startsWith('instr-');

    const powerRegions = buildRegions({ power: true });
    const poweredRoots = new Set<string>();
    for (const net of positiveSourceNets) poweredRoots.add(powerRegions.find(net));

    // ── Rule A1: a power-input pin on a net no source reaches ─────────────
    // The part's own body must not bridge power onto its supply pin (a
    // sensor's VCC is not powered by its SDA), so each part is checked
    // against a region map built WITHOUT itself.
    const POWER_INPUT_PIN_RE = /^(vcc\d*|vdd|vin|v\+|avcc|coil\+)$/i;
    const flaggedUnpowered = new Set<string>();
    for (const comp of input.components) {
      if (skipForAudit(comp)) continue;
      const rated = new Set(COMPONENT_RATINGS[comp.metadataId]?.supplyPins.map((p) => p.name) ?? []);
      const pins = wiredPins.get(comp.id);
      if (!pins) continue;
      for (const pinName of pins) {
        if (!rated.has(pinName) && !POWER_INPUT_PIN_RE.test(pinName)) continue;
        const net = netOf(comp.id, pinName);
        if (!net || returnNets.has(net)) continue;
        const solo = buildRegions({ excludeId: comp.id, power: true });
        const root = solo.find(net);
        if ([...positiveSourceNets].some((s) => solo.find(s) === root)) continue;
        flaggedUnpowered.add(comp.id);
        warnings.push({
          severity: 'warning',
          code: 'unpowered-net',
          componentId: comp.id,
          message: tCatalogVerifier('unpoweredPin', '{{part}} {{id}} has its {{pinName}} pin on a net with no power source — no battery, power supply, or board supply pin reaches that net, so the part stays unpowered. Wire the net to a real supply.', { part: comp.metadataId, id: comp.id, pinName }),
        });
        break; // one unpowered warning per part
      }
    }

    // ── Rule A2: whole sub-circuits no power source reaches ───────────────
    // Judged per conduction group so a relay whose contacts are fine still
    // reports its dead coil. One warning per stranded region, naming the
    // parts on it.
    const strandedByRoot = new Map<string, string[]>();
    for (const comp of input.components) {
      if (flaggedUnpowered.has(comp.id) || skipForAudit(comp)) continue;
      const pins = wiredPins.get(comp.id);
      if (!pins) continue;
      for (const group of conductionGroups(comp.metadataId, [...pins])) {
        const roots = new Set<string>();
        for (const pinName of group) {
          const net = netOf(comp.id, pinName);
          if (!net || returnNets.has(net)) continue; // ground pins don't count
          roots.add(powerRegions.find(net));
        }
        if (roots.size === 0) continue;
        if ([...roots].some((r) => poweredRoots.has(r))) continue;
        const anchor = [...roots][0]!;
        const list = strandedByRoot.get(anchor) ?? [];
        if (!list.includes(comp.id)) list.push(comp.id);
        strandedByRoot.set(anchor, list);
      }
    }
    for (const ids of strandedByRoot.values()) {
      const shown = ids
        .slice(0, 3)
        .map((id) => `${compById.get(id)?.metadataId ?? 'component'} ${id}`)
        .join(', ');
      const suffix = ids.length > 3 ? ` (+${ids.length - 3} more)` : '';
      warnings.push({
        severity: 'warning',
        code: 'unpowered-net',
        componentId: ids[0],
        message: tCatalogVerifier('unpoweredSubcircuit', 'No power source reaches {{shown}}{{suffix}} — that part of the circuit never connects to a battery, power supply, or board pin, so no current can flow through it.', { shown, suffix }),
      });
    }

    // ── Rule B: source without a return path ──────────────────────────────
    // Current needs a closed loop. A battery with a single pole wired, or a
    // source whose + side never reconnects to its − side, drives nothing —
    // the audited "floating battery" circuit ran with zero findings.
    for (const src of input.components) {
      const info = sourceOf(src);
      if (!info) continue;
      const set = wiredPins.get(src.id);
      if (!set || set.size === 0) continue; // fully unwired — not a mistake yet
      const posPin = [...set].find((p) => info.posPins.includes(p));
      const negPin = [...set].find((p) => negPinsOf(info).includes(p));
      if (!posPin !== !negPin) {
        const wired = posPin ? 'positive (+)' : 'negative (−)';
        const missing = posPin ? 'negative (−)' : 'positive (+)';
        warnings.push({
          severity: 'warning',
          code: 'no-return-path',
          componentId: src.id,
          message: tCatalogVerifier('sourceOneTerminal', '{{part}} {{id}} has only its {{wired}} terminal wired. Current needs a closed loop back into the {{missing}} terminal — with it floating, no current can flow anywhere in this circuit.', { part: src.metadataId, id: src.id, wired, missing }),
        });
        continue;
      }
      if (!posPin || !negPin) continue;
      const posNet = netOf(src.id, posPin);
      const negNet = netOf(src.id, negPin);
      if (!posNet || !negNet || posNet === negNet) continue; // short: other rules
      const returnRegions = buildRegions({ excludeId: src.id, power: false });
      if (returnRegions.find(posNet) !== returnRegions.find(negNet)) {
        warnings.push({
          severity: 'warning',
          code: 'no-return-path',
          componentId: src.id,
          message: tCatalogVerifier('sourceOpenLoop', "Current leaving {{part}} {{id}}'s {{posPin}} terminal has no path back to its {{negPin}} terminal — the loop never closes, so no current can flow. Check the return (GND) side of the circuit for a missing wire.", { part: src.metadataId, id: src.id, posPin, negPin }),
        });
      }
    }

    // ── Rule C: relay coil voltage vs the supply actually feeding it ──────
    // A relay pulls in at 75% of its nominal coil voltage
    // (RELAY_PULL_IN_FRACTION, the must-operate maximum of its datasheet, and
    // where the simulated contacts close). A coil fed below it never actuates:
    // a 12 V coil on a 5 V rail (audited case), and a 5 V coil on a 3.3 V rail
    // or a GPIO, which the old ~60% threshold let through
    // (velxio/velxio-prod#108). The reverse overdrives and burns the coil.
    // Compare the coil's nominal voltage against the nominal voltage of the
    // supply on the coil nets (falling back to the coil's power region for
    // coils fed through a switch or transistor).
    const dominantVcc =
      input.boards[0]?.vcc ??
      (() => {
        const bk = input.components.find((c) => boardVccByKind.has(c.metadataId));
        return bk ? boardVccByKind.get(bk.metadataId)! : 5;
      })();
    const nominalOnNets = (nets: ReadonlySet<string>): number | undefined => {
      let best: number | undefined;
      const consider = (v: number) => {
        if (Number.isFinite(v) && v > 0 && (best === undefined || v > best)) best = v;
      };
      if (nets.has('vcc_rail') && railDriven) consider(dominantVcc);
      // Aux rails carry their own nominal voltage (a relay coil fed from VIN
      // sees 5 V, not the board's 3.3 V logic rail).
      for (const b of input.boards) {
        if (nets.has(logicRailNetName(b, input.boards[0]))) consider(b.vcc);
        if (b.auxVolts !== undefined && nets.has(auxRailNetName(b.auxVolts))) {
          consider(b.auxVolts);
        }
      }
      for (const c of input.components) {
        const info = sourceOf(c);
        if (info) {
          for (const pinName of wiredPins.get(c.id) ?? []) {
            if (!info.posPins.includes(pinName)) continue;
            const net = netOf(c.id, pinName);
            if (net && !returnNets.has(net) && nets.has(net)) consider(info.volts);
          }
        }
        if (boardVccByKind.has(c.metadataId)) {
          for (const pinName of wiredPins.get(c.id) ?? []) {
            const net = netOf(c.id, pinName);
            if (net && !returnNets.has(net) && net !== 'vcc_rail' && nets.has(net)) {
              consider(boardVccByKind.get(c.metadataId)!);
            }
          }
        }
      }
      for (const b of input.boards) {
        for (const pinName of wiredPins.get(b.id) ?? []) {
          const net = netOf(b.id, pinName);
          if (!net || returnNets.has(net) || !nets.has(net)) continue;
          const state = b.pins[pinName];
          const driven = state?.type === 'digital' || state?.type === 'analog' ? state.v : b.vcc;
          consider(boardSupplyOn.get(net)?.supply.volts ?? driven);
        }
      }
      return best;
    };
    for (const comp of input.components) {
      const relay = relayCoilOf(comp.metadataId);
      if (!relay) continue;
      const coilV = relay.voltageField ? readValueField(comp, relay.voltageField) : relay.volts;
      if (!Number.isFinite(coilV) || coilV <= 0) continue;
      const coilNets = new Set<string>();
      for (const pinName of relay.coil) {
        const net = netOf(comp.id, pinName);
        if (net && !returnNets.has(net)) coilNets.add(net);
      }
      if (coilNets.size === 0) continue;
      let supplyV = nominalOnNets(coilNets);
      if (supplyV === undefined) {
        const roots = new Set([...coilNets].map((n) => powerRegions.find(n)));
        const reachable = new Set<string>();
        for (const net of new Set(pinNetMap.values())) {
          if (!returnNets.has(net) && roots.has(powerRegions.find(net))) reachable.add(net);
        }
        supplyV = nominalOnNets(reachable);
      }
      if (supplyV === undefined) continue; // unpowered coil — Rule A covers it
      // Where to change it, named as the inspector names it ("Coil voltage
      // (V)"), not by the stored property (velxio/velxio-prod#291).
      const coilField = relay.voltageField ? ' (its Coil voltage property)' : '';
      // The contacts close only ABOVE the pull-in voltage (SW: v > Vt + Vh).
      if (supplyV <= coilV * RELAY_PULL_IN_FRACTION) {
        const pct = Math.round(RELAY_PULL_IN_FRACTION * 100);
        const supplyText = formatVoltsAgainst(supplyV, coilV * RELAY_PULL_IN_FRACTION);
        warnings.push({
          severity: 'warning',
          code: 'voltage-mismatch',
          componentId: comp.id,
          metric: supplyV,
          message: tCatalogVerifier('relayUnderVoltage', 'Relay {{id}} has a {{coilVolts}} coil{{coilField}} but its coil is fed from a {{supplyText}} supply — at or under {{pct}}% of its rating ({{thresholdVolts}}), its must-operate voltage: a real relay is not guaranteed to pull in below it, and the simulated one does not. Use a relay with a {{supplyText}} coil, or feed the coil {{coilVolts}}.', { id: comp.id, coilVolts: formatVolts(coilV), coilField, supplyText, pct, thresholdVolts: formatQuantity(coilV * RELAY_PULL_IN_FRACTION, 'V') }),
        });
      } else if (supplyV > coilV * 1.5) {
        warnings.push({
          severity: 'warning',
          code: 'voltage-mismatch',
          componentId: comp.id,
          metric: supplyV,
          message: tCatalogVerifier('relayOverVoltage', 'Relay {{id}} has a {{coilVolts}} coil{{coilField}} but its coil is fed from {{supplyVolts}} — far above its rating. A real coil would overheat and burn out; use a {{supplyVolts}}-rated coil or the matching {{coilVolts}} supply.', { id: comp.id, coilVolts: formatVolts(coilV), coilField, supplyVolts: formatVolts(supplyV) }),
        });
      }
    }
  }

  let solve: ElectricalSolveResult | undefined;
  try {
    const cooked = await runSpice(netlist);
    // ngspice does not throw on a rejected deck: `source` returns 0, the
    // analysis runs on nothing and the plot is empty. A circuit with nets but
    // not one v(...) vector is that case — say so instead of waving it through
    // with zero warnings (which is what the 2026-09-05 report saw in `[verify]`).
    if (nets.length > 0 && !cooked.variableNames.some((n) => n.startsWith('v('))) {
      const reason = cooked.warnings[0] ?? 'ngspice returned no node voltages';
      errors.push({
        severity: 'error',
        code: 'solver-failed',
        message: tCatalogVerifier('solverRejected', 'The circuit solver rejected this circuit ({{reason}}). Nothing on the canvas will solve until it is fixed. Check for voltage sources wired against each other.', { reason: reason.trim() }),
      });
      return { errors, warnings, componentsChecked: 0, solve };
    }
    // Re-shape into the same flat dictionaries that the live store uses.
    const nodeVoltages: Record<string, number> = { '0': 0 };
    const branchCurrents: Record<string, number> = {};
    for (const name of cooked.variableNames) {
      if (name.startsWith('v(')) {
        const v = cooked.dcValue(name);
        if (Number.isFinite(v)) nodeVoltages[name.slice(2, -1)] = v;
      } else if (name.startsWith('i(')) {
        const v = cooked.dcValue(name);
        const key = name.slice(2, -1);
        if (Number.isFinite(v)) branchCurrents[key] = v;
        else nonFiniteBranches.add(key);
      }
    }
    solve = {
      nodeVoltages,
      branchCurrents,
      converged: true,
      error: null,
      solveMs: 0,
      submittedNetlist: netlist,
      pinNetMap: new Map(),
      analysisMode: 'op',
    };
  } catch (err) {
    warnings.push({
      severity: 'warning',
      code: 'solver-failed',
      message: tCatalogVerifier('solverNotConverged', 'Circuit solver could not converge ({{reason}}). Pre-flight checks were skipped.', { reason: err instanceof Error ? err.message : String(err) }),
    });
    return { errors, warnings, componentsChecked: 0, solve };
  }

  const branchCurrents = solve.branchCurrents;

  // A voltmeter's input (10 MΩ) is a path too: across an open switch it feeds
  // the LED behind it ~0.6 µA, which reads as starved although the LED is off
  // on purpose (velxio/velxio-prod#286). When an LED looks starved and the
  // circuit has a voltmeter, the circuit is solved once more with the
  // voltmeters' inputs opened (1 TΩ, so no net is left floating); a current
  // that then falls under ledOffAmps came through the instrument.
  const voltmeterInput = /^(R_\S+_vmR \S+ \S+) 10Meg$/gm;
  let solvedWithoutInstruments: Promise<Record<string, number> | null> | undefined;
  const fedByAnInstrument = async (key: string): Promise<boolean> => {
    if (!/^R_\S+_vmR \S+ \S+ 10Meg$/m.test(netlist)) return false;
    solvedWithoutInstruments ??= runSpice(netlist.replace(voltmeterInput, '$1 1T')).then(
      (cooked) => {
        const currents: Record<string, number> = {};
        for (const name of cooked.variableNames) {
          if (!name.startsWith('i(')) continue;
          const v = cooked.dcValue(name);
          if (Number.isFinite(v)) currents[name.slice(2, -1)] = v;
        }
        return currents;
      },
      () => null,
    );
    const without = (await solvedWithoutInstruments)?.[key];
    return without !== undefined && Math.abs(without) < config.ledOffAmps;
  };

  // ── What a moving source does over its window ─────────────────────────
  // The checks below read an operating point: the circuit at t = 0, where a
  // sine with no offset is 0 V and a square wave sits at its low level. A
  // 12 V-peak sine across 100 ohm, 0.72 W on average and 2.9x a 1/4 W
  // rating, passed as 0 W, and an AC supply's current limit was never met
  // (velxio/velxio-prod#117). A circuit whose source moves on its own is
  // also solved over the transient window the live simulation runs, and the
  // source, resistor and capacitor checks take what it does there.
  const moving = await transientReadings(
    input,
    // Rule 7 reads the whole window when the circuit has a rated part.
    !!config.ratingsOf && input.components.some((c) => config.ratingsOf!(c.metadataId) !== undefined),
  );

  // ── Rule 1: short circuit / power source overload ──────────────────────
  // Every voltage source (battery / signal-generator / power-supply, and a
  // part registered with registerSupplySource, whose mapper names its source
  // V_<id> as a battery's does) emits a branch current `i(v_<id>)`. A
  // registered pack shorted is a short circuit as a 9 V battery is; before,
  // only the three built-in kinds were read. SPICE convention: V-source's
  // current is measured + → − INTERNALLY, so external current draw is the
  // absolute value.
  //
  // power-supply components carry a per-instance `currentLimit` property
  // that overrides the global short-circuit threshold. The supply's model
  // (componentToSpice) holds its voltage up to that limit and then holds the
  // current, so a supply asked for more sits AT the limit: the reading is
  // the limit plus a hair (setpoint / gain), or a hair under it from the
  // solver's tolerance. Flag it from 0.1 % under the limit (#96).
  //
  // A supply wired straight onto a board pin that the board's own ideal
  // source holds (its 3V3 regulator output, a 5 V board's 3.3 V pin) is at
  // its limit for another reason: the two sources fight over the pin, and
  // the limit says nothing about the load. That one is named as what it is,
  // a warning, not an overload (supplyOnRailWarning). A supply wired into a
  // 3.3 V board's VIN / 5V powers the board and meets no rail there
  // (NetlistBuilder, poweredInputRails).
  const rails = boardRailsOf(netlist);
  const sourceComponents = input.components.filter((c) => isSupplySourceId(c.metadataId));
  for (const src of sourceComponents) {
    // Fighting a pin the sketch drives: named above as that conflict, and its
    // current is the fight's, not a load's.
    if (fightingPins.has(src.id)) continue;
    // A non-finite source current means ngspice could not find a stable
    // operating point — treat it as a blocking "cannot emulate" fault
    // rather than waving the circuit through as 0 A.
    if (nonFiniteBranches.has(branchKey(`v_${src.id}`))) {
      errors.push({
        severity: 'error',
        code: 'unstable-solve',
        componentId: src.id,
        message: tCatalogVerifier('sourceUnstable', 'Could not solve a stable current for {{part}} {{id}} — the circuit has no stable operating point. This usually means a short circuit, or a part driven with no current limit (for example an LED with no series resistor). Check the wiring or add a series resistor.', { part: src.metadataId, id: src.id }),
      });
      continue;
    }
    const isPsu = src.metadataId === 'power-supply';
    let i = Math.abs(branchCurrents[branchKey(`v_${src.id}`)] ?? 0);
    // Over the window of a moving source: a supply's limiter acts on the
    // current at each instant, so the peak meets it; a short circuit is what
    // flows, its RMS.
    const wave = moving?.sourceAmps.get(src.id);
    const fromWave = wave !== undefined && (isPsu ? wave.peak : wave.rms) > i;
    if (fromWave) i = isPsu ? wave.peak : wave.rms;
    // The limit the netlist was built with (valueFields): "500m" is 0.5 A,
    // and never under the floor the model applies. A registered source with a
    // rated current (SupplySourceInfo.limitAmps) is held to that instead of
    // the short-circuit threshold, and above it is overloaded, as the bench
    // supply is at its limit (its model does not clamp, so strictly above).
    const ratedLimit = isPsu ? undefined : sourceOf(src)?.limitAmps;
    const threshold = isPsu
      ? Math.max(MIN_SUPPLY_LIMIT_A, readValueField(src, 'currentLimit'))
      : ratedLimit ?? config.shortCircuitAmps;
    const over = isPsu
      ? i >= threshold * (1 - 1e-3)
      : ratedLimit !== undefined
        ? i > ratedLimit
        : i >= threshold;
    if (over) {
      // A supply on a board's rail is at its limit because the two fight,
      // whichever reading put it there: an AC supply's peak over the window
      // comes out a hair above its operating point, and it is the same fight.
      // The rail check gives way off the rails and for a supply that powers a
      // board through its input, so a load that clips the supply still blocks.
      const onRail = isPsu
        ? supplyOnRailWarning(src, threshold, branchCurrents[branchKey(`v_${src.id}`)] ?? 0, rails, pinNetMap, input)
        : null;
      if (onRail) {
        warnings.push(onRail);
        continue;
      }
      if (ratedLimit !== undefined) {
        errors.push({
          severity: 'error',
          code: 'source-overload',
          componentId: src.id,
          message:
            tCatalogVerifier('sourceOverRated', '{{part}} {{id}} is delivering {{current}}{{rms}}, above the {{ratedLimit}} it is rated for: the load asks for more than it is made to deliver. Reduce the load, check for power tied to GND, or use a source rated for more current.', { part: src.metadataId, id: src.id, current: formatAmps(i), rms: fromWave ? ' RMS' : '', ratedLimit: formatAmps(ratedLimit) }),
          metric: i,
        });
        continue;
      }
      errors.push({
        severity: 'error',
        code: isPsu ? 'source-overload' : 'short-circuit',
        componentId: src.id,
        message: isPsu
          ? fromWave
            ? tCatalogVerifier('psuPeakLimit', 'Power supply {{id}} reaches its {{threshold}} current limit at the peaks of its waveform: the load asks for more, so the supply holds the current there and its output is clipped (constant current). Raise the currentLimit or add more series resistance to the load.', { id: src.id, threshold: formatAmps(threshold) })
            : tCatalogVerifier('psuCurrentLimit', 'Power supply {{id}} is at its {{threshold}} current limit: the load asks for more, so the supply holds {{current}} and lets its voltage drop (constant current). Raise the currentLimit or add more series resistance to the load.', { id: src.id, threshold: formatAmps(threshold), current: formatAmps(i) })
          : tCatalogVerifier('possibleShort', 'Possible short circuit — {{part}} {{id}} is delivering {{current}}{{rms}} (threshold {{threshold}}). Check for power tied directly to GND.', { part: src.metadataId, id: src.id, current: formatAmps(i), rms: fromWave ? ' RMS' : '', threshold: formatAmps(threshold) }),
        metric: i,
      });
    }
  }

  // ── Rule 2: LED forward current above absolute max ─────────────────────
  // Every LED emits a 0V sense source: `V_<id>_sense`. The branch current of
  // that source is the LED forward current.
  const leds = input.components.filter((c) => c.metadataId === 'led');
  for (const led of leds) {
    if (nonFiniteBranches.has(senseBranchKey(led.id))) {
      errors.push({
        severity: 'error',
        code: 'unstable-solve',
        componentId: led.id,
        message: tCatalogVerifier('ledUnstable', 'LED {{id}} could not be solved — its forward current has no stable value. This almost always means the LED is wired with no series resistor (a near-short across the supply). Add a series resistor between the supply and the LED.', { id: led.id }),
      });
      continue;
    }
    const forward = branchCurrents[senseBranchKey(led.id)] ?? 0;
    const i = Math.abs(forward);
    if (i > config.ledMaxAmps) {
      errors.push({
        severity: 'error',
        code: 'led-overcurrent',
        componentId: led.id,
        // Past LED_UNLIMITED_AMPS the figure means nothing: an ideal source
        // (the pre-flight's GPIO, a bench supply) across a bare LED solves at
        // trillions of amperes (velxio/velxio-prod#21).
        message:
          i > LED_UNLIMITED_AMPS
            ? tCatalogVerifier('ledUnlimited', 'LED {{id}} has nothing limiting its current (no series resistor) — a real LED would burn out at once. Add a series resistor.', { id: led.id })
            : tCatalogVerifier('ledOverCurrent', 'LED {{id}} is carrying {{current}} — above the 20 mA absolute maximum. Add or increase the series resistor.', { id: led.id, current: formatAmps(i) }),
        metric: i,
      });
    } else if (i < config.ledMinAmps) {
      // Too little to see, for one of three reasons (velxio/velxio-prod#134).
      // An LED held off on purpose (a comparator's low output, an off
      // transistor, an active-low LED whose pin the check drives HIGH, an
      // open switch or relay contact) conducts leakage only, picoamperes to
      // a few nanoamperes: that is the circuit working, and a warning there
      // read as a wiring fault. One wired backwards conducts leakage too, but
      // its cathode sits above its anode. One starved by megaohms in series
      // conducts forward, a tenth of a microampere and up.
      const pinV = (pin: string): number | undefined => {
        const net = pinNetMap.get(`${led.id}:${pin}`);
        if (net === undefined) return undefined;
        const v = net === '0' ? 0 : solve.nodeVoltages[net];
        return Number.isFinite(v) ? v : undefined;
      };
      const anode = pinV('A');
      const cathode = pinV('C');
      const bias = anode !== undefined && cathode !== undefined ? anode - cathode : undefined;
      if (bias !== undefined && bias < -LED_REVERSE_HINT_VOLTS) {
        warnings.push({
          severity: 'warning',
          code: 'led-reverse-biased',
          componentId: led.id,
          message:
            tCatalogVerifier('ledReverseBiased', 'LED {{id}} is reverse-biased by {{volts}}: its cathode (C) is above its anode (A), so it stays dark. If it should light, it is wired backwards; swap its pins.{{extra}}', { id: led.id, volts: formatVolts(-bias), extra: -bias > LED_REVERSE_RATED_VOLTS ? tCatalogVerifier('ledReverseRatedExtra', ' That is also more than the {{maxVolts}} V most LEDs withstand backwards.', { maxVolts: LED_REVERSE_RATED_VOLTS }) : '' }),
          metric: bias,
        });
      } else if (forward >= config.ledOffAmps && !(await fedByAnInstrument(senseBranchKey(led.id)))) {
        warnings.push({
          severity: 'warning',
          code: 'led-no-current',
          componentId: led.id,
          message:
            tCatalogVerifier('ledLowCurrent', 'LED {{id}} carries only {{current}}: far too little to light visibly. Something in series with it limits the current; check the value of its series resistor.', { id: led.id, current: formatAmps(i) }),
          metric: i,
        });
      }
    }
  }
  // An RGB LED is three dies, one sense source each (`V_<id>_r_sense` ...):
  // the same rules, per colour (velxio/velxio-prod#174). A colour whose pin is
  // not wired has no source and is skipped.
  for (const rgb of input.components.filter((c) => c.metadataId === 'rgb-led')) {
    // A common anode (COM on the supply) lights a colour when its pin goes
    // LOW, and this check drives every wired pin HIGH: its colours are dark
    // here by construction, so "carrying almost no current" says nothing.
    const comNet = pinNetMap.get(`${rgb.id}:COM`);
    const commonAnode =
      comNet !== undefined &&
      RGB_LED_CHANNELS.some((c) => netlist.includes(`\n${rgbLedSenseSource(rgb.id, c.pin)} ${comNet} `));
    for (const ch of RGB_LED_CHANNELS) {
      const key = rgbLedSenseKey(rgb.id, ch.pin);
      const colour =
        ch.colour === 'red'
          ? tCatalogVerifier('rgbColourRed', 'red')
          : ch.colour === 'green'
            ? tCatalogVerifier('rgbColourGreen', 'green')
            : ch.colour === 'blue'
              ? tCatalogVerifier('rgbColourBlue', 'blue')
              : ch.colour;
      const what = tCatalogVerifier('rgbLedChannel', "RGB LED {{id}}'s {{colour}} channel", {
        id: rgb.id,
        colour,
      });
      if (nonFiniteBranches.has(key)) {
        errors.push({
          severity: 'error',
          code: 'unstable-solve',
          componentId: rgb.id,
          message: tCatalogVerifier('rgbLedUnstable', '{{what}} could not be solved — its forward current has no stable value. This almost always means that colour is wired with no series resistor. Add a series resistor to its pin.', { what }),
        });
        continue;
      }
      const raw = branchCurrents[key];
      if (raw === undefined) continue;
      const i = Math.abs(raw);
      if (i > config.ledMaxAmps) {
        errors.push({
          severity: 'error',
          code: 'led-overcurrent',
          componentId: rgb.id,
          message:
            i > LED_UNLIMITED_AMPS
              ? tCatalogVerifier('rgbLedUnlimited', '{{what}} has nothing limiting its current (no series resistor) — a real LED would burn out at once. Add a series resistor to its pin.', { what })
              : tCatalogVerifier('rgbLedOverCurrent', '{{what}} is carrying {{current}} — above its 20 mA absolute maximum. Add or increase its series resistor.', { what, current: formatAmps(i) }),
          metric: i,
        });
      } else if (
        !commonAnode &&
        i >= config.ledOffAmps &&
        i < config.ledMinAmps &&
        !(await fedByAnInstrument(key))
      ) {
        // As for a single LED (velxio/velxio-prod#134): below ledOffAmps the
        // colour is held off on purpose (an open contact, an off transistor)
        // and conducts leakage only; between the two it is starved.
        warnings.push({
          severity: 'warning',
          code: 'led-no-current',
          componentId: rgb.id,
          message:
            tCatalogVerifier('rgbLedLowCurrent', '{{what}} carries only {{current}}: far too little to light visibly. Something in series with it limits the current; check the value of its series resistor.', { what, current: formatAmps(i) }),
          metric: i,
        });
      }
    }
  }
  // A 7-segment display on a canvas with no board is one die per segment of
  // each digit, a sense source each (simulation/benchParts): the same limit,
  // said once per display for the segment that carries the most. A display
  // the netlist leaves out (with a board; with a chip's output on a pin) has
  // no such source and is skipped. A segment held off carries leakage, as
  // most segments of a display do at any moment: no finding for that.
  for (const display of input.components.filter((c) => c.metadataId === '7segment')) {
    const drawn = sevenSegmentDigits(display.properties.digits);
    let worst: { what: string; amps: number } | null = null;
    let unstable: string | null = null;
    for (let d = 0; d < sevenSegmentWiredDigits(drawn); d++) {
      for (const pin of SEVEN_SEGMENT_PINS) {
        const key = sevenSegmentSenseKey(display.id, d, pin);
        const what =
          drawn > 1
            ? tCatalogVerifier('sevenSegDigitSegment', 'segment {{pin}} of digit {{digit}}', {
                pin,
                digit: d + 1,
              })
            : tCatalogVerifier('sevenSegSegment', 'segment {{pin}}', { pin });
        if (nonFiniteBranches.has(key)) {
          unstable ??= what;
          continue;
        }
        const raw = branchCurrents[key];
        if (raw === undefined) continue;
        const amps = Math.abs(raw);
        if (amps > config.ledMaxAmps && (!worst || amps > worst.amps)) worst = { what, amps };
      }
    }
    if (unstable) {
      errors.push({
        severity: 'error',
        code: 'unstable-solve',
        componentId: display.id,
        message:
          tCatalogVerifier('sevenSegUnstable', '7-segment display {{id}} could not be solved: the current through its {{segment}} has no stable value. This almost always means the segment is wired with no series resistor. Add a series resistor to each segment pin.', { id: display.id, segment: unstable }),
      });
    } else if (worst) {
      errors.push({
        severity: 'error',
        code: 'led-overcurrent',
        componentId: display.id,
        message:
          worst.amps > LED_UNLIMITED_AMPS
            ? tCatalogVerifier('sevenSegUnlimited', '7-segment display {{id}} has nothing limiting the current through its {{segment}} (no series resistor): a real display would burn out at once. Add a series resistor to each segment pin.', { id: display.id, segment: worst.what })
            : tCatalogVerifier('sevenSegOverCurrent', '7-segment display {{id}} is carrying {{current}} through its {{segment}}, above the 20 mA absolute maximum of a segment. Add or increase the series resistor of each segment pin.', { id: display.id, current: formatAmps(worst.amps), segment: worst.what }),
        metric: worst.amps,
      });
    }
  }

  // ── Rule 3: resistor power above its rating ────────────────────────────
  // Resistors don't have a built-in sense source, so we recover their
  // current from the voltage drop across their two terminals and the
  // resistance value. Pin → net resolution piggy-backs on the netlist
  // text via a quick scan of the emitted R_<id> card. Every resistor part
  // is checked, the picker's presets too, against its power property as
  // the inspector stores it (text) or a project holds it (a number); 1/4 W
  // when it has none (#104).
  const resistorPattern = /^R_(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/gm;
  let m: RegExpExecArray | null;
  while ((m = resistorPattern.exec(netlist)) !== null) {
    const [, id, n1, n2, valStr] = m;
    // Skip the sense / internal helpers (e.g. R_<comp>_sense).
    if (id.endsWith('_sense') || id.endsWith('_load') || id.endsWith('_esr')) continue;
    const comp = input.components.find((c) => c.id === id);
    if (!comp || !isRatedResistor(comp.metadataId)) continue;
    const R = parseResistance(valStr);
    if (!Number.isFinite(R) || R <= 0) continue;
    const v1 = solve.nodeVoltages[n1] ?? 0;
    const v2 = solve.nodeVoltages[n2] ?? 0;
    // A moving source: the mean power over its window, what heats the part.
    const atOp = Math.pow(v1 - v2, 2) / R;
    const onAverage = moving?.resistorWatts.get(id);
    const averaged = onAverage !== undefined && onAverage > atOp;
    const power = averaged ? onAverage : atOp;
    const rating = resistorPowerRating(comp.properties, config.resistorMaxWatts);
    if (power > rating) {
      // Severity 'warning' (not 'error'): SPICE doesn't physically burn the
      // part out, and many teaching-circuit examples deliberately use a
      // small fixed load resistor across higher rails for clarity. We
      // surface it as a non-blocking hint so the user knows their physical
      // build needs a beefier resistor, but they can still click Run.
      warnings.push({
        severity: 'warning',
        code: 'resistor-overpower',
        componentId: id,
        message: tCatalogVerifier('resistorOverPower', 'Resistor {{id}} ({{resistance}}) is dissipating {{power}}{{averaged}} — above the {{rating}} rating. A real {{resistance}} resistor at this current would overheat; pick a higher power rating in its properties, or a larger resistance.', { id, resistance: formatResistance(R), power: formatPower(power), averaged: averaged ? ' on average' : '', rating: formatPower(rating) }),
        metric: power,
      });
    }
  }

  // ── Rule 4: over-voltage on a rated supply pin ─────────────────────────
  // Components with a rated input voltage (sensors, displays, NeoPixels, …)
  // warn when their supply pin carries more than the datasheet absolute
  // maximum — the "fed too much voltage" mistake (e.g. a 3.3 V module wired to
  // a 9 V battery). Non-blocking: the solve is still meaningful, but the real
  // part would be damaged, so we surface it and flag that this operating point
  // isn't emulated accurately. (Boards aren't checked yet — BoardForSpice
  // doesn't carry its boardKind; that's a follow-up.)
  for (const comp of input.components) {
    const rating = COMPONENT_RATINGS[comp.metadataId];
    if (!rating) continue;
    // Ground reference: first wired gnd pin, else circuit ground (0 V).
    let gndV = 0;
    for (const g of rating.gndPins) {
      const gnet = pinNetMap.get(`${comp.id}:${g}`);
      if (gnet !== undefined) {
        gndV = gnet === '0' ? 0 : (solve.nodeVoltages[gnet] ?? 0);
        break;
      }
    }
    for (const sp of rating.supplyPins) {
      const net = pinNetMap.get(`${comp.id}:${sp.name}`);
      if (net === undefined || net === '0') continue; // pin not wired / tied to GND
      const sv = solve.nodeVoltages[net];
      if (sv === undefined || !Number.isFinite(sv)) continue; // net floating / unsolved
      const v = Math.abs(sv - gndV);
      if (v > sp.absMaxVoltage) {
        warnings.push({
          severity: 'warning',
          code: 'over-voltage',
          componentId: comp.id,
          message: tCatalogVerifier('componentOverVoltage', '{{label}} {{id}} is seeing {{volts}} on its {{pin}} pin — above its {{maxVolts}} absolute maximum. Real hardware would likely be damaged; this voltage is not emulated accurately. Use a level shifter or the correct supply voltage.', { label: rating.label, id: comp.id, volts: formatVolts(v), pin: sp.name, maxVolts: formatVolts(sp.absMaxVoltage) }),
          metric: v,
        });
        break; // one over-voltage warning per part is enough
      }
    }
  }

  // ── 5 V on an ESP32 pin (velxio/velxio-prod#175) ──────────────────────
  // The solve above forces every wired GPIO to the board's 3.3 V, so it cannot
  // show what the circuit puts on one: gpioOverVoltage reads the wiring, and a
  // solve of its own with no pad driven. Non-blocking, like the other
  // over-voltage warnings; a failure there never takes the check down.
  try {
    const overs = await gpioOverVoltages(input, sourceOf, async (deck) => {
      const cooked = await runSpice(deck);
      const voltagesOf: Record<string, number> = {};
      for (const name of cooked.variableNames) {
        if (!name.startsWith('v(')) continue;
        const v = cooked.dcValue(name);
        if (Number.isFinite(v)) voltagesOf[name.slice(2, -1)] = v;
      }
      return voltagesOf;
    });
    for (const o of overs) {
      warnings.push({
        severity: 'warning',
        code: 'over-voltage',
        componentId: o.boardId,
        message: o.message,
        metric: o.volts,
      });
    }
  } catch {
    /* the rest of the check stands */
  }

  // ── Rule 6: electrolytic capacitor over-voltage / reverse polarity ─────
  // Electrolytic caps have a voltage rating (over it they vent / burst) and a
  // polarity (reverse-biasing destroys them). Their +/- pins are normal nets,
  // so the DC voltage across them is read straight from the solve.
  for (const c of input.components) {
    if (!isElectrolyticCap(c.metadataId)) continue;
    const posNet = pinNetMap.get(`${c.id}:+`);
    const negNet = pinNetMap.get(`${c.id}:−`) ?? pinNetMap.get(`${c.id}:-`);
    if (posNet === undefined || negNet === undefined) continue; // not fully wired
    const vPos = posNet === '0' ? 0 : solve.nodeVoltages[posNet];
    const vNeg = negNet === '0' ? 0 : solve.nodeVoltages[negNet];
    if (vPos === undefined || vNeg === undefined || !Number.isFinite(vPos) || !Number.isFinite(vNeg)) {
      continue; // a terminal net is floating / unsolved
    }
    // A moving source: the highest and the lowest voltage over its window.
    const wave = moving?.capVolts.get(c.id);
    const highest = Math.max(vPos - vNeg, wave?.max ?? -Infinity);
    const lowest = Math.min(vPos - vNeg, wave?.min ?? Infinity);
    const peakNote = wave && (wave.max > vPos - vNeg || wave.min < vPos - vNeg) ? ' at its peak' : '';
    const rating = parseVolts(c.properties.voltage) ?? 25;
    if (highest > rating) {
      warnings.push({
        severity: 'warning',
        code: 'over-voltage',
        componentId: c.id,
        message: tCatalogVerifier('capacitorOverVoltage', 'Electrolytic capacitor {{id}} has {{volts}} across it{{peakNote}} — above its {{rating}} rating. A real capacitor would vent or burst; use a higher-voltage part.', { id: c.id, volts: formatVolts(highest), peakNote, rating: formatVolts(rating) }),
        metric: highest,
      });
    } else if (lowest < -0.5) {
      warnings.push({
        severity: 'warning',
        code: 'reverse-polarity',
        componentId: c.id,
        message: tCatalogVerifier('capacitorReverseBiased', 'Electrolytic capacitor {{id}} is reverse-biased ({{volts}} backwards{{peakNote}}). Polarized capacitors are destroyed when connected backwards — swap its + and - terminals.', { id: c.id, volts: formatVolts(Math.abs(lowest)), peakNote }),
        metric: lowest,
      });
    }
  }

  // ── Rule 7: transistors held to their datasheet ratings (#138) ─────────
  // V_CEO / V_DSS, I_C / I_D and P_D from the part's metadata. The collector
  // or drain and a bipolar base carry 0 V sense sources (componentToSpice,
  // transistorSenseKeys), so the solve gives the currents too. On an
  // operating point this catches a supply above the part's rating, a load
  // that asks for more current than it takes, or a part left half on that
  // overheats; over the window of a moving source (a generator into a coil,
  // with no flyback diode), the kick at every edge. A pin's edges are the
  // runtime monitor's: this check drives every wired pin HIGH and holds it.
  // Non-blocking, like the resistor's power rule: the solve stands.
  if (config.ratingsOf) {
    for (const comp of input.components) {
      const part = config.ratingsOf(comp.metadataId);
      if (!part) continue;
      const reading = readTransistor(comp.id, part.ratings.kind, pinNetMap, {
        nodeVoltages: solve.nodeVoltages,
        branchCurrents,
        timeWaveforms: moving?.capture ?? undefined,
      });
      if (!reading) continue;
      for (const f of transistorFindings(comp.id, part, reading, flagProperty(comp.properties?.heatsink))) {
        warnings.push({
          severity: 'warning',
          code: `transistor-over${f.rule}` as WarningCode,
          componentId: comp.id,
          message: f.message,
          metric: f.value,
        });
      }
    }
  }

  return {
    errors,
    warnings,
    componentsChecked: input.components.length,
    solve,
  };
}

/** What a circuit with a moving source does over its window (transientReadings). */
interface TransientReadings {
  /** Rated resistor id -> time-weighted mean of (V1 - V2)^2 / R, W. */
  resistorWatts: Map<string, number>;
  /** Power source id (isSupplySourceId) -> its current's RMS and peak, A. */
  sourceAmps: Map<string, { rms: number; peak: number }>;
  /** Electrolytic capacitor id -> lowest and highest V(+) - V(-), V. */
  capVolts: Map<string, { min: number; max: number }>;
  /** The whole window: every net and every V source (the transistors' sense
   *  sources among them), for Rule 7; null when no part has ratings. */
  capture: TimeWaveforms | null;
}

/**
 * What a circuit whose source moves on its own (a generator's sine or
 * square, a supply in AC mode: the transient storeAdapter picks with
 * `timeVarying`) does over that window, on the span the meters read
 * (readSpan: whole periods after the start-up), weighted by time
 * (spanStats): each rated resistor's mean power, each source's RMS and peak
 * current, each electrolytic capacitor's voltage range. Null for any other
 * circuit, and when the transient cannot be built or solved: the
 * operating-point checks still run.
 */
async function transientReadings(input: BuildNetlistInput, withCapture = false): Promise<TransientReadings | null> {
  const analysis = input.analysis;
  if (analysis.kind !== 'tran' || !analysis.timeVarying) return null;
  let built: ReturnType<typeof buildNetlist>;
  let cooked: Awaited<ReturnType<typeof runSpice>>;
  try {
    built = buildNetlist(input);
    cooked = await runSpice(built.netlist);
  } catch {
    return null;
  }
  const read = (name: string): number[] | null => {
    try {
      const v = cooked.vec(name);
      return v.length > 0 && v.every((x) => typeof x === 'number') ? (v as number[]) : null;
    } catch {
      return null;
    }
  };
  const time = read('time');
  if (!time || time.length < 2) return null;
  const span = readSpan(time, analysis.period);
  if (!span) return null;
  const node = (net: string | undefined): number[] | null =>
    net === undefined ? null : net === '0' ? new Array<number>(time.length).fill(0) : read(`v(${net})`);
  const across = (a: string | undefined, b: string | undefined) => {
    const va = node(a);
    const vb = node(b);
    return va && vb ? spanStats(time, subtract(va, vb), span) : null;
  };
  let capture: TimeWaveforms | null = null;
  if (withCapture) {
    const nodes = new Map<string, number[]>();
    for (const net of built.nets) {
      const v = read(`v(${net})`);
      if (v) nodes.set(net, v);
    }
    const branches = new Map<string, number[]>();
    for (const m of built.netlist.matchAll(/^[ \t]*(V\S+)/gim)) {
      const name = m[1]!.toLowerCase();
      const i = read(`i(${name})`);
      if (i) branches.set(name, i);
    }
    capture = { time, nodes, branches, period: analysis.period };
  }
  const out: TransientReadings = { resistorWatts: new Map(), sourceAmps: new Map(), capVolts: new Map(), capture };
  // The resistors as Rule 3 finds them, from their cards.
  for (const m of built.netlist.matchAll(/^R_(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/gm)) {
    const [, id, n1, n2, valStr] = m;
    const comp = input.components.find((c) => c.id === id);
    if (!comp || !isRatedResistor(comp.metadataId)) continue;
    const R = parseResistance(valStr!);
    if (!(R > 0)) continue;
    const st = across(n1, n2);
    if (st) out.resistorWatts.set(id!, (st.rms * st.rms) / R);
  }
  for (const c of input.components) {
    if (isSupplySourceId(c.metadataId)) {
      const samples = read(`i(v_${c.id})`);
      const st = samples ? spanStats(time, samples, span) : null;
      if (st) out.sourceAmps.set(c.id, { rms: st.rms, peak: st.peak });
    } else if (isElectrolyticCap(c.metadataId)) {
      const pin = (p: string) => built.pinNetMap.get(`${c.id}:${p}`);
      const st = across(pin('+'), pin('−') ?? pin('-'));
      if (st) out.capVolts.set(c.id, { min: st.min, max: st.max });
    }
  }
  return out;
}

/** What the graph rules know of a power source: its positive pins and its
 *  nominal voltage on them. */
export interface SupplySourceInfo {
  posPins: string[];
  volts: number;
  /** Its return pins, when they are not named as a battery's (NEG_PIN_NAMES:
   *  '−', '-', 'GND'), such as a converter's OUT-. */
  negPins?: string[];
  /**
   * The most current the source is made to deliver, in amps: a converter's
   * current limit, a pack's rated discharge. Rule 1 (short circuit / source
   * overload) holds a registered source to it instead of the fixed
   * short-circuit threshold (VerifierConfig.shortCircuitAmps, 0.5 A): above
   * it the source is reported as overloaded, as the bench supply is at its
   * currentLimit, and a normal load of 1 or 2 A on a pack rated for more is
   * no "possible short circuit". Read from `i(v_<id>)`, so the mapper's
   * source named V_<id> must carry the current this limit is about (the
   * converter's output current, not its input). Absent, zero or not a finite
   * number: the fixed threshold, as for a battery.
   */
  limitAmps?: number;
}

/** What the circuit check tells a supply reader of the part's place on the
 *  canvas, beside the part itself. */
export interface SupplySourceContext {
  /** The part's pins that have a wire on them (its pad names). */
  wiredPins: ReadonlySet<string>;
}

/**
 * Reads a registered part as a power source, or null when it is none right
 * now. A reader that needs nothing but the part's properties (a cell) ignores
 * `ctx`. One whose output exists only while something feeds it (a converter,
 * a regulator module) answers null when `ctx.wiredPins` lacks its input pins:
 * an output with nothing on its input powers nothing, and the loads on it are
 * then reported as unpowered instead of passing as fed. The reader judges the
 * wiring only; whether the net on the input is itself powered is not known to
 * it.
 */
export type SupplySourceReader = (
  comp: BuildNetlistInput['components'][number],
  ctx: SupplySourceContext,
) => SupplySourceInfo | null;

// Overlay seam: a private build registers a part it ships outside the OSS tree
// as a power source (a battery whose voltage is a property, a converter's
// output), with a reader that takes its positive pins and nominal voltage from
// the part's properties (and, for a converter, whether its input is wired).
// The rules that use sourceInfo then treat it as they treat a battery: a board
// supply pin over its rating, a GPIO over its limit, an unpowered net, a
// missing return path, a relay coil against its supply. Rule 1 reads its
// branch current `i(v_<id>)` against `limitAmps` when the reader gives one (a
// source overload above it), and against the fixed 0.5 A short-circuit
// threshold when it does not. Empty in a pure OSS build, and consulted after
// the built-in sources so an OSS part keeps its own reading.
const registeredSupplies: Record<string, SupplySourceReader> = {};

/** Declare a part a private build ships as a power source (see the note
 *  above). Registering the same id again replaces its reader. */
export function registerSupplySource(metadataId: string, read: SupplySourceReader): void {
  registeredSupplies[metadataId] = read;
}

/** The power sources the simulator ships, by catalog id prefix. */
const BUILT_IN_SOURCE_RE = /^(battery|signal-generator|power-supply)/;

/**
 * True for a part that is a power source by its kind: a battery, the signal
 * generator, the bench supply, or a part a private build registered with
 * registerSupplySource. What the current rules ask (Rule 1: a short circuit,
 * a supply at its limit, also over the window of a moving circuit). A
 * registered part counts whatever its reader says of it right now: its
 * branch current is what flows, wired or not.
 */
export function isSupplySourceId(metadataId: string): boolean {
  return BUILT_IN_SOURCE_RE.test(metadataId) || Object.hasOwn(registeredSupplies, metadataId);
}

/** No pins: a part with no wire on it. */
const NO_PINS: ReadonlySet<string> = new Set();

/**
 * Nominal positive-output voltage + positive pin names of a power source.
 * `wired` is the part's wired pins, which a registered reader is given.
 */
function sourceInfo(
  comp: BuildNetlistInput['components'][number],
  wired: ReadonlySet<string>,
): SupplySourceInfo | null {
  const builtIn = builtInSourceInfo(comp);
  if (builtIn) return builtIn;
  const info = registeredSupplies[comp.metadataId]?.(comp, { wiredPins: wired }) ?? null;
  if (!info || !Number.isFinite(info.volts)) return null;
  const limit = info.limitAmps;
  return {
    posPins: [...info.posPins],
    volts: Math.abs(info.volts),
    ...(info.negPins ? { negPins: [...info.negPins] } : {}),
    ...(typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? { limitAmps: limit } : {}),
  };
}

function builtInSourceInfo(comp: BuildNetlistInput['components'][number]): SupplySourceInfo | null {
  const id = comp.metadataId;
  if (id === 'battery-9v') return { posPins: ['+'], volts: 9 };
  if (id === 'battery-aa') return { posPins: ['+'], volts: 1.5 };
  if (id === 'battery-coin-cell') return { posPins: ['+'], volts: 3 };
  // The numbers the netlist was built with (valueFields), so "12V" is 12.
  if (id === 'power-supply') {
    return { posPins: ['+', 'SIG', 'VCC'], volts: Math.abs(readValueField(comp, 'voltage')) };
  }
  if (id === 'signal-generator') {
    const off = readValueField(comp, 'offset');
    const amp = String(comp.properties.waveform ?? 'sine').toLowerCase() === 'dc'
      ? 0
      : readValueField(comp, 'amplitude');
    return { posPins: ['SIG', '+'], volts: Math.abs(off) + Math.abs(amp) };
  }
  return null;
}

function isElectrolyticCap(metadataId: string): boolean {
  return metadataId === 'capacitor-electrolytic' || metadataId.startsWith('cap-elec');
}

/** The two terminal pin names of a 2-terminal part, or null if not 2-terminal. */
function twoTerminalPins(id: string): [string, string] | null {
  if (id === 'capacitor-electrolytic' || id.startsWith('cap-elec')) return ['+', '−'];
  if (
    id === 'resistor' ||
    id.startsWith('resistor-') ||
    id === 'capacitor' ||
    (id.startsWith('cap-') && !id.startsWith('cap-elec')) ||
    id === 'inductor'
  ) {
    return ['1', '2'];
  }
  if (id === 'analog-resistor' || id === 'analog-capacitor' || id === 'analog-inductor') {
    return ['A', 'B'];
  }
  if (id === 'led' || id === 'diode' || id.startsWith('diode-') || id.startsWith('zener-')) {
    return ['A', 'C'];
  }
  return null;
}

/** Parse a voltage rating like '25', '25V', '6.3' → volts (null if unparseable). */
function parseVolts(raw: unknown): number | null {
  if (raw === undefined || raw === null) return null;
  const m = /^\s*([0-9]*\.?[0-9]+)/.exec(String(raw));
  return m ? parseFloat(m[1]!) : null;
}

// ── Formatting helpers ────────────────────────────────────────────────────

function formatAmps(a: number): string {
  if (a >= 1) return `${a.toFixed(2)} A`;
  if (a >= 1e-3) return `${(a * 1e3).toFixed(1)} mA`;
  if (a >= 1e-6) return `${(a * 1e6).toFixed(1)} µA`;
  if (a >= 1e-9) return `${(a * 1e9).toFixed(1)} nA`;
  return `${a.toExponential(2)} A`;
}

function formatVolts(v: number): string {
  if (v >= 1) return `${v.toFixed(1)} V`;
  if (v >= 1e-3) return `${(v * 1e3).toFixed(0)} mV`;
  return `${v.toExponential(2)} V`;
}

/** A voltage next to the limit it is compared with: two decimals when one
 *  would land on or across that limit, so 3.75 V against a 3.75 V limit does
 *  not read "3.8 V", as if it were above it (velxio/velxio-prod#279, like the
 *  GPIO check's #261). */
function formatVoltsAgainst(v: number, limit: number): string {
  if (v < 1) return formatVolts(v);
  const shown = Number(v.toFixed(1));
  const crosses = (v <= limit) !== (shown <= limit) || shown === Number(limit.toFixed(1));
  return crosses && v.toFixed(2) !== v.toFixed(1) + '0' ? `${v.toFixed(2)} V` : formatVolts(v);
}

function formatPower(w: number): string {
  if (w >= 1) return `${w.toFixed(2)} W`;
  return `${(w * 1e3).toFixed(0)} mW`;
}

function formatResistance(r: number): string {
  if (r >= 1e6) return `${(r / 1e6).toFixed(1)} MΩ`;
  if (r >= 1e3) return `${(r / 1e3).toFixed(1)} kΩ`;
  return `${r.toFixed(0)} Ω`;
}

/** Parse `'10k'`, `'2.2K'`, `'4.7M'`, `'470'` into ohms. */
function parseResistance(raw: string): number {
  const s = raw.trim();
  const m = /^([-+]?[0-9]*\.?[0-9]+)([kKmMgG]?)/.exec(s);
  if (!m) return NaN;
  const base = parseFloat(m[1]);
  const suffix = m[2];
  const mult =
    suffix === 'k' || suffix === 'K' ? 1e3 : suffix === 'M' ? 1e6 : suffix === 'g' || suffix === 'G' ? 1e9 : suffix === 'm' ? 1e-3 : 1;
  return base * mult;
}

/** Netlist source card: name plus its two nodes (V-sources and B-sources). */
interface SourceCard {
  name: string;
  a: string;
  b: string;
}

/**
 * The netlist's ideal sources, with 0 V sources folded away.
 *
 * A `V... DC 0` card fixes no voltage: it is a current sense in series (an
 * ammeter, an LED, a regulator's output). It behaves as a wire, so its two
 * nodes are merged and it is not itself a source. Without that, a regulator
 * (its B source on an internal node, then the sense to VOUT) wired into a
 * supply rail sat on a different node pair than the rail and the conflict
 * went unreported. A behavioural source written as a current (`B... I = ...`,
 * the light-sensor module's DO sink) holds no voltage, as NetlistBuilder
 * reads it too: another source on its nodes is no conflict, and a board pin
 * there is not taken.
 *
 * A logic output (a gate's, a chip's driven pad) is its level's source behind
 * an output stage (spice/outputStage): it is read as that source on its pin,
 * as it was before it had the stage. So the pre-flight still takes a board
 * pin a gate drives for an input (occupiedSourcePairs), and a gate output
 * wired to ground, to a rail or to another output is still a conflict.
 * Behind the stage's resistance the deck solves there; the wiring is the
 * fault it was.
 */
function parseSourceCards(netlist: string): SourceCard[] {
  const raw: SourceCard[] = [];
  const parent = new Map<string, string>();
  const find = (n: string): string => {
    let r = n;
    while (parent.has(r)) r = parent.get(r)!;
    return r;
  };
  for (const text of netlist.split('\n')) {
    const line = text.trim();
    if (!line || line.startsWith('*') || line.startsWith('.')) continue;
    const stage = outputStageNodes(line);
    if (stage) {
      const x = find(stage[0]);
      const y = find(stage[1]);
      if (x !== y) parent.set(x === '0' ? y : x, x === '0' ? x : y);
      continue;
    }
    const m = /^([VB]\S*)\s+(\S+)\s+(\S+)/.exec(line);
    if (!m) continue;
    if (/^B\S*\s+\S+\s+\S+\s+I\s*=/i.test(line)) continue;
    if (/^V\S*\s+\S+\s+\S+\s+DC\s+0\s*$/i.test(line)) {
      const x = find(m[2]!);
      const y = find(m[3]!);
      if (x !== y) parent.set(x === '0' ? y : x, x === '0' ? x : y);
      continue;
    }
    raw.push({ name: m[1]!, a: m[2]!, b: m[3]! });
  }
  return raw.map((c) => ({ name: c.name, a: find(c.a), b: find(c.b) }));
}

/** The board rails a netlist holds with a source of the board's own, by net. */
interface BoardRails {
  /** The net a node sits on once connections are taken as wires. */
  fold: (net: string) => string;
  /**
   * Folded net -> the rail's volts, and whether it is a power input the board
   * feeds through its USB diode (NetlistBuilder): a part above it powers the
   * pin, one below it is held off. Otherwise the rail is a regulator's output,
   * an ideal source either way.
   */
  rails: Map<string, { volts: number; input: boolean }>;
}

/**
 * The nets the board's own rail sources hold (V_VCC_RAIL, V_AUX_RAIL_*, the
 * latter behind its D_AUX_RAIL_* diode where a part powers that input), with
 * connections taken as wires (connectionPairs: sense sources, closed
 * switches, an ammeter's shunt), so a supply behind an ammeter on a rail is
 * on that rail.
 */
function boardRailsOf(netlist: string): BoardRails {
  const lines = netlist.split('\n').map((l) => l.trim());
  const uf = new UnionFind();
  for (const [a, b] of connectionPairs(lines)) uf.union(a, b);
  // The board side of a diode-fed input -> the pin it feeds.
  const through = new Map<string, string>();
  for (const line of lines) {
    const diode = /^D_AUX_RAIL_\S+\s+(\S+)\s+(\S+)\s/i.exec(line);
    if (diode) through.set(diode[1]!, diode[2]!);
  }
  const rails = new Map<string, { volts: number; input: boolean }>();
  for (const line of lines) {
    const rail = /^V_(?:VCC_RAIL|AUX_RAIL_\S+)\s+(\S+)\s+0\s+DC\s+(\S+)$/i.exec(line);
    if (!rail || !Number.isFinite(Number(rail[2]))) continue;
    const pin = through.get(rail[1]!);
    rails.set(uf.find(pin ?? rail[1]!), { volts: Number(rail[2]), input: pin !== undefined });
  }
  return { fold: (net) => uf.find(net), rails };
}

/** The most a board's pad takes, V, or undefined where no rating names it. */
function padMaximum(board: BuildNetlistInput['boards'][number], pinName: string): number | undefined {
  const rating = boardRatingFor(board.boardKind);
  return rating && ratedSupplyPin(rating, pinName)?.absMaxVoltage;
}

/**
 * Where to wire a supply of `volts` so that it powers the board, as the end
 * of a sentence that says what else to do with it, or '' where no pin takes
 * it: the pins the board declares (BoardForSpice.powerInputs), each with its
 * range, else the VIN / 5V side of a 3.3 V board, less the pins rated below
 * `volts`.
 */
function powerInputHint(board: BuildNetlistInput['boards'][number], volts: number): string {
  const v = (x: number) => formatQuantity(x, 'V');
  let pins = Object.entries(board.powerInputs ?? {}).map(([pin, r]) => `${pin} (${v(r.min)} to ${v(r.max)})`);
  if (pins.length === 0 && board.auxVolts !== undefined && board.auxVolts > board.vcc) {
    pins = (board.auxPinNames ?? []).filter(
      (p) => !/\.\d+$/.test(p) && volts <= (padMaximum(board, p) ?? Number.POSITIVE_INFINITY),
    );
  }
  return pins.length ? `, or wire it to ${board.id}'s ${pins.join(' or ')} pin, where it powers the board` : '';
}

/**
 * The warning for a power supply that sits at its limit because a board's own
 * rail holds the pin it is wired to, or null when no rail does, or when the
 * limit is a real overload. What the supply does there on hardware depends on
 * what the pin is, which the board's pin data says (BoardForSpice):
 * - a regulator's output (a board's 3V3, a 5 V board's 3.3 V pin): the higher
 *   of the two drives the pin. A supply above it back-feeds the regulator
 *   (and past the pin's rated maximum it would harm the board, which the
 *   message says), and one below it is held off and delivers nothing, since a
 *   bench supply cannot sink current. The netlist keeps the board's ideal
 *   rail, so the supply's own current is the fight, not a load.
 * - a 3.3 V board's VIN / 5V: a supply above the board's USB 5 V powers the
 *   board (NetlistBuilder feeds that 5 V through its diode), so at its limit
 *   its load really asks for more: an overload. One below it is held off by
 *   the USB 5 V, the same as above.
 * - a pin where the board or a bare chip takes its power in, with the range
 *   it runs from (BoardForSpice.powerInputs: an ATtiny85's VCC): a supply in that range powers it. The netlist still holds
 *   the pin on the rail the simulated MCU runs at, so the message says that,
 *   and whether the supply is outside the range.
 * (velxio/velxio-prod#96)
 */
function supplyOnRailWarning(
  src: BuildNetlistInput['components'][number],
  limit: number,
  current: number,
  rails: BoardRails,
  pinNetMap: ReadonlyMap<string, string>,
  input: BuildNetlistInput,
): CircuitWarning | null {
  const netOfPin = (...pins: string[]) => {
    for (const p of pins) {
      const n = pinNetMap.get(`${src.id}:${p}`);
      if (n !== undefined) return rails.fold(n);
    }
    return undefined;
  };
  const posPins = ['+', 'SIG', 'VCC'];
  const negPins = ['−', '-', 'GND'];
  const pos = netOfPin(...posPins);
  const neg = netOfPin(...negPins);
  const onPos = pos !== undefined && rails.rails.has(pos);
  const railNet = onPos ? pos : neg !== undefined && rails.rails.has(neg) ? neg : undefined;
  if (railNet === undefined) return null;
  const rail = rails.rails.get(railNet)!;
  const set = readValueField(src, 'voltage');
  const ac = String(src.properties.mode ?? 'dc').toLowerCase() === 'ac';
  // Delivering current in the direction of its own setting.
  const sourcing = current * (set < 0 ? -1 : 1) > 0;
  if (rail.input && sourcing) return null;
  const v = (x: number) => formatQuantity(x, 'V');
  const amps = formatQuantity(limit, 'A');

  // Which board pin the supply meets the rail at, as the person wired it: the
  // one its own terminal reaches over wires and breadboard strips, else the
  // first one on that rail.
  const onRail = (boardId: string, pinName: string) => {
    const net = pinNetMap.get(`${boardId}:${pinName}`);
    return net !== undefined && rails.fold(net) === railNet;
  };
  const at =
    nearestBoardPin(input, (onPos ? posPins : negPins).map((p) => `${src.id}:${p}`), onRail) ??
    firstBoardPin(input, onRail);
  const board = at ? input.boards.find((b) => b.id === at.boardId) : undefined;
  const pinName = at?.pinName;

  // A pin where the board takes its power in: the netlist holds it at the
  // rail the MCU runs from, which is not what a supply there does.
  const runsFrom = board && pinName !== undefined && !rail.input ? board.powerInputs?.[pinName] : undefined;
  if (board && pinName !== undefined && runsFrom) {
    const range = `${v(runsFrom.min)} to ${v(runsFrom.max)}`;
    const where = `the ${pinName} pin of ${board.id}, its power input (it runs from ${range})`;
    const held =
      `the simulation runs ${board.id} from its own ${v(rail.volts)} and holds that pin there, so the supply ` +
      `sits at its ${amps} current limit and its own current reading means nothing`;
    const absMax = padMaximum(board, pinName);
    const setIt = `Set it between ${v(runsFrom.min)} and ${v(runsFrom.max)}.`;
    let message: string;
    if (!onPos) {
      message = `Power supply ${src.id} has its − wired to ${where}; ${held}.`;
    } else if (ac) {
      message =
        `Power supply ${src.id} is in AC mode and wired to ${where}, which runs from DC; ${held}. ` +
        `Switch it to DC, between ${v(runsFrom.min)} and ${v(runsFrom.max)}.`;
    } else if (set > runsFrom.max) {
      const harm =
        absMax !== undefined && set > absMax ? `, and above its ${v(absMax)} maximum, which would likely damage it` : '';
      message =
        `Power supply ${src.id} is set to ${v(set)} and wired to ${where}: ${v(set)} is above that range${harm}; ` +
        `${held}. ${setIt}`;
    } else if (set < runsFrom.min) {
      message =
        `Power supply ${src.id} is set to ${v(set)} and wired to ${where}: ${v(set)} is below that range, so on ` +
        `hardware ${board.id} would not run from it; ${held}. ${setIt}`;
    } else {
      message =
        `Power supply ${src.id} is set to ${v(set)} and wired to ${where}: on hardware it powers ${board.id} at ` +
        `${v(set)}; ${held}.`;
    }
    return { severity: 'warning', code: 'supply-on-rail', componentId: src.id, message };
  }

  const holder = rail.input
    ? `where the board's own ${v(rail.volts)} arrives through its USB diode`
    : `which the board's own supply holds at ${v(rail.volts)}`;
  let where = `a supply rail the simulator holds at ${v(rail.volts)}`;
  let inputHint = '';
  let absMax: number | undefined;
  if (board && pinName !== undefined) {
    where = `the ${pinName} pin of ${board.id}, ${holder}`;
    absMax = padMaximum(board, pinName);
    // On an input rail the pin is where the board takes power in, unless the
    // board declares other pins for that.
    if (!rail.input || board.powerInputs) inputHint = powerInputHint(board, set);
  }

  const reading =
    `in the simulation the board's ${v(rail.volts)} holds the pin and the supply sits at its ` +
    `${amps} current limit, so its own current reading means nothing`;
  let message: string;
  if (ac || !onPos) {
    message = `Power supply ${src.id} is wired to ${where}: the two fight over that pin, and ${reading}.`;
  } else if (sourcing) {
    // The board over-voltage check sees only a supply wired straight to the
    // pin; through a breadboard rail this is the one place that says it.
    const harm =
      absMax !== undefined && Math.abs(set) > absMax
        ? `, above its ${v(absMax)} maximum, which would likely damage the board`
        : '';
    message =
      `Power supply ${src.id} is set to ${v(set)} and wired to ${where}. On hardware it would back-feed that ` +
      `rail and lift the pin to ${v(set)}${harm}; ${reading}. Set it to ${v(rail.volts)}${inputHint}.`;
  } else if (rail.input) {
    message =
      `Power supply ${src.id} is set to ${v(set)} and wired to ${where} and holds the pin above that. ` +
      `A bench supply cannot sink current, so on hardware it would deliver nothing while the board has ` +
      `USB power; ${reading}. ` +
      (inputHint ? `Remove it${inputHint}.` : `Set it above ${v(rail.volts)} to power the board from it, or remove it.`);
  } else {
    message =
      `Power supply ${src.id} is set to ${v(set)} and wired to ${where}, above its setting. A bench supply ` +
      `cannot sink current, so on hardware it would deliver nothing there; ${reading}. ` +
      `Set it to ${v(rail.volts)}, or remove it.`;
  }
  return { severity: 'warning', code: 'supply-on-rail', componentId: src.id, message };
}

/**
 * The first board pin, in wire order, that `accept` takes: how the supply
 * warnings named the pin a rail meets before nearestBoardPin.
 */
function firstBoardPin(
  input: BuildNetlistInput,
  accept: (boardId: string, pinName: string) => boolean,
): { boardId: string; pinName: string } | undefined {
  for (const board of input.boards) {
    for (const wire of input.wires) {
      for (const end of [wire.start, wire.end]) {
        if (end.componentId === board.id && accept(board.id, end.pinName)) {
          return { boardId: board.id, pinName: end.pinName };
        }
      }
    }
  }
  return undefined;
}

/**
 * The wires as a graph: a `<part>:<pin>` node per wire end, joined to the
 * other end, and to a `group|<part>|<key>` node for the strip it sits on when
 * the part joins some of its own pins (a breadboard's columns and rails, a
 * hub). A part's other pins are not joined: nothing crosses a part.
 */
function wireStripGraph(input: BuildNetlistInput): Map<string, string[]> {
  const meta = new Map(input.components.map((c) => [c.id, c.metadataId] as const));
  const adj = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    (adj.get(a) ?? adj.set(a, []).get(a)!).push(b);
    (adj.get(b) ?? adj.set(b, []).get(b)!).push(a);
  };
  for (const wire of input.wires) {
    link(
      `${wire.start.componentId}:${wire.start.pinName}`,
      `${wire.end.componentId}:${wire.end.pinName}`,
    );
    for (const end of [wire.start, wire.end]) {
      const m = meta.get(end.componentId);
      const key = m && hasInternalNets(m) ? breadboardGroupKey(m, end.pinName) : null;
      if (key) link(`${end.componentId}:${end.pinName}`, `group|${end.componentId}|${key}`);
    }
  }
  return adj;
}

/**
 * Whether pin `pinName` of part `compId` reaches a pin of another part or a
 * board over the wires and breadboard strips (`graph` from wireStripGraph).
 * A strip is crossed, not counted: a pin seated in a breadboard hole has a
 * seat wire to it, so a chip pushed into a breadboard has every pin wired
 * even where its column holds nothing else. Its own other pins do not count
 * either (an MR tied to its own VCC powers nothing). A pad a board is seated
 * on through a socket (`seated`, VerifierConfig.socketSeatedPad) is reached:
 * the board's pad is on it, though no wire says so, and a carrier that joins
 * some of its own pins was crossed like a strip, so a VCC wired to its 3V3
 * read as connected to nothing.
 */
function pinReachesAnotherPart(
  input: BuildNetlistInput,
  graph: Map<string, string[]>,
  compId: string,
  pinName: string,
  seated?: (componentId: string, pinName: string) => boolean,
): boolean {
  const meta = new Map(input.components.map((c) => [c.id, c.metadataId] as const));
  const start = `${compId}:${pinName}`;
  const seen = new Set<string>([start]);
  const queue = [start];
  while (queue.length) {
    const at = queue.shift()!;
    if (!at.startsWith('group|')) {
      const i = at.indexOf(':');
      const owner = at.slice(0, i);
      if (seated?.(owner, at.slice(i + 1))) return true;
      const m = meta.get(owner);
      if (at !== start && owner !== compId && !(m && hasInternalNets(m))) return true;
    }
    for (const next of graph.get(at) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return false;
}

/**
 * The board pin nearest to `from` (`<part>:<pin>` keys) over wires and the
 * strips of a breadboard, that `accept` takes. A part is not crossed: the pin
 * found is the one the person wired the part's terminal to. All of a board's
 * supply pins on one rail are one net in the netlist, so the net alone cannot
 * say whether a supply went to an STM32's 5V or its 3V3.
 */
function nearestBoardPin(
  input: BuildNetlistInput,
  from: readonly string[],
  accept: (boardId: string, pinName: string) => boolean,
): { boardId: string; pinName: string } | undefined {
  const boards = new Set(input.boards.map((b) => b.id));
  const adj = wireStripGraph(input);
  const seen = new Set<string>(from);
  const queue = [...from];
  while (queue.length) {
    const at = queue.shift()!;
    if (!at.startsWith('group|')) {
      const i = at.indexOf(':');
      const comp = at.slice(0, i);
      const pin = at.slice(i + 1);
      if (boards.has(comp) && accept(comp, pin)) return { boardId: comp, pinName: pin };
    }
    for (const next of adj.get(at) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return undefined;
}

/** The sorted node-pair key findSourceConflicts groups ideal sources by. */
export function sourcePairKey(a: string, b: string): string {
  return [a, b].sort().join('|');
}

/**
 * Every node pair an ideal source (V or B card) already sits across in this
 * netlist. The pre-flight consults it BEFORE inventing its worst-case board
 * sources: a wired GPIO whose pair is already held by a component source is
 * an input by construction (a sensor module driving its signal pad, a logic
 * gate's output into a pin the sketch reads), and stamping it HIGH would only
 * manufacture the very conflict this check exists to report.
 */
export function occupiedSourcePairs(netlist: string): Set<string> {
  const out = new Set<string>();
  for (const card of parseSourceCards(netlist)) out.add(sourcePairKey(card.a, card.b));
  return out;
}

/** Say which canvas item a netlist source card belongs to. */
function describeSourceCard(
  card: SourceCard,
  input: BuildNetlistInput,
  synthesizedPins?: ReadonlySet<string>,
): { text: string; componentId?: string } {
  const lower = card.name.toLowerCase();
  if (lower === 'v_vcc_rail') {
    return {
      text: tCatalogVerifier('sourceMainRail', "the board's main supply rail (5V / VCC / 3V3 pins)"),
    };
  }
  const aux = /^v_aux_rail_(.+)$/.exec(lower);
  if (aux) {
    return {
      text: tCatalogVerifier('sourceAuxRail', "the board's {{volts}} supply pin", {
        volts: railVolts(aux[1]!),
      }),
    };
  }
  for (const board of input.boards) {
    const prefix = `v_${sanitizeSpiceId(board.id)}_`.toLowerCase();
    if (lower.startsWith(prefix)) {
      const pin = Object.keys(board.pins ?? {}).find(
        (p) => `${prefix}${sanitizeSpiceId(p)}`.toLowerCase() === lower,
      );
      const pinName = pin ?? lower.slice(prefix.length);
      // A source the pre-flight itself invented is not "driven by the MCU":
      // nothing has run yet. Say what it is, so a residual conflict reads as
      // "the check assumed this pin is an output", which is the true cause.
      const invented = synthesizedPins?.has(`${board.id}:${pinName}`) ?? false;
      return {
        text: invented
          ? tCatalogVerifier(
              'sourceBoardPinAssumed',
              'board {{boardId}} pin {{pinName}} (assumed HIGH by the circuit check, as an output the sketch may drive)',
              { boardId: board.id, pinName },
            )
          : tCatalogVerifier(
              'sourceBoardPinMcu',
              'board {{boardId}} pin {{pinName}} (driven by the MCU)',
              { boardId: board.id, pinName },
            ),
        componentId: board.id,
      };
    }
  }
  const body = lower.slice(2); // drop "v_" / "b_"
  for (const comp of input.components) {
    const id = sanitizeSpiceId(comp.id).toLowerCase();
    if (body === id || body.startsWith(`${id}_`)) {
      const role = comp.metadataId.startsWith('reg-')
        ? tCatalogVerifier('sourceRoleVout', 'output (VOUT)')
        : comp.metadataId.startsWith('battery') || comp.metadataId === 'power-supply' || comp.metadataId === 'signal-generator'
          ? tCatalogVerifier('sourceRoleOutput', 'output')
          : comp.metadataId.startsWith('instr-')
            ? tCatalogVerifier('sourceRoleSense', 'sense terminal')
            : tCatalogVerifier('sourceRoleOutput', 'output');
      return { text: `${comp.metadataId} ${comp.id} ${role}`, componentId: comp.id };
    }
  }
  return { text: tCatalogVerifier('sourceCardFallback', 'source {{name}}', { name: card.name }) };
}

/**
 * Two ideal voltage sources across the same pair of nodes, or one source
 * between a node and itself: the .op matrix is singular and ngspice rejects
 * the deck. Exported for tests; `verifyCircuit` runs it before the solve.
 */
export function findSourceConflicts(
  netlist: string,
  input: BuildNetlistInput,
  synthesizedPins?: ReadonlySet<string>,
): CircuitWarning[] {
  const cards = parseSourceCards(netlist);
  const byPair = new Map<string, SourceCard[]>();
  const out: CircuitWarning[] = [];
  for (const card of cards) {
    if (card.a === card.b) {
      const who = describeSourceCard(card, input, synthesizedPins);
      out.push({
        severity: 'error',
        code: 'source-conflict',
        componentId: who.componentId,
        message: tCatalogVerifier('sourceShortedToSelf', '{{who}} is wired back onto its own reference (both terminals on net {{net}}), so the circuit has no solution. Remove the wire that shorts it.', { who: who.text, net: card.a }),
      });
      continue;
    }
    const key = sourcePairKey(card.a, card.b);
    const list = byPair.get(key) ?? [];
    list.push(card);
    byPair.set(key, list);
  }
  for (const [, list] of byPair) {
    if (list.length < 2) continue;
    const parts = list.map((c) => describeSourceCard(c, input, synthesizedPins));
    const names = parts.map((p) => p.text);
    const last = names.pop()!;
    out.push({
      severity: 'error',
      code: 'source-conflict',
      componentId: parts.find((p) => p.componentId)?.componentId,
      message: tCatalogVerifier('sourcesFighting', '{{names}} and {{last}} are both driving the same net, so the circuit has no solution: the simulator cannot solve any voltage on the canvas until one of them is removed. Typical cause: a regulator or battery output wired straight into a board supply pin.', { names: names.join(', '), last }),
    });
  }
  return out;
}

/** How a part that powers a net holds it, for findPinDriveConflicts.
 *  `wired` is the part's wired pins (sourceInfo). */
function heldLevel(part: BuildNetlistInput['components'][number], wired: ReadonlySet<string>): string {
  const v = (x: number) => formatQuantity(x, 'V');
  if (part.metadataId === 'power-supply') {
    const set = readValueField(part, 'voltage');
    return String(part.properties.mode ?? 'dc').toLowerCase() === 'ac'
      ? tCatalogVerifier('heldSine', 'drives that net with a {{volts}} sine', { volts: v(Math.abs(set)) })
      : tCatalogVerifier('heldAt', 'holds that net at {{volts}}', { volts: v(set) });
  }
  if (part.metadataId === 'signal-generator') {
    const waveform = String(part.properties.waveform ?? 'sine').toLowerCase();
    return waveform === 'dc'
      ? tCatalogVerifier('heldAt', 'holds that net at {{volts}}', { volts: v(readValueField(part, 'offset')) })
      : tCatalogVerifier('heldWave', 'drives that net with its {{waveform}} wave', { waveform });
  }
  const info = sourceInfo(part, wired);
  return info
    ? tCatalogVerifier('heldAt', 'holds that net at {{volts}}', { volts: v(info.volts) })
    : tCatalogVerifier('heldGeneric', 'holds that net');
}

/**
 * A board pin driven as an output on a net a part powers: a bench supply's or
 * a battery's +, a generator's output or a regulator's VOUT with its return
 * on ground (NetlistBuilder, partPoweredNets). Two drivers on one net: on
 * hardware the pin's output stage carries whatever current the part pushes
 * into it or draws from it. A bench supply holds its pin behind 10 mΩ and a
 * battery behind its ESR, so findSourceConflicts (ideal sources only) does
 * not see these, and the solve showed them as the supply at its current
 * limit ("Raise the currentLimit", which no limit fixes) or as a battery's
 * short circuit. Named here as the conflict it is, with the pin worded as
 * findSourceConflicts words it: driven by the MCU, or assumed HIGH by the
 * pre-flight. The pre-flight leaves a pin a part powers as an input
 * (verifyFromStore), so this is what a sketch's own output meets. A part in
 * `named` (one findSourceConflicts reported already) is left to it.
 * Exported for tests.
 */
export function findPinDriveConflicts(
  input: BuildNetlistInput,
  pinNetMap: ReadonlyMap<string, string>,
  partPoweredNets: ReadonlyMap<string, readonly string[]>,
  synthesizedPins?: ReadonlySet<string>,
  named: ReadonlySet<string> = new Set(),
): CircuitWarning[] {
  const out: CircuitWarning[] = [];
  if (partPoweredNets.size === 0) return out;
  const reported = new Set<string>();
  const wired = wiredPinsByPart(input);
  for (const board of input.boards) {
    for (const [pinName, state] of Object.entries(board.pins ?? {})) {
      if (state.type === 'input') continue;
      const net = pinNetMap.get(`${board.id}:${pinName}`);
      if (net === undefined) continue;
      for (const partId of partPoweredNets.get(net) ?? []) {
        if (named.has(partId) || reported.has(partId)) continue;
        const part = input.components.find((c) => c.id === partId);
        if (!part) continue;
        reported.add(partId);
        const pinCard: SourceCard = { name: `V_${sanitizeSpiceId(board.id)}_${sanitizeSpiceId(pinName)}`, a: net, b: '0' };
        const pin = describeSourceCard(pinCard, input, synthesizedPins).text;
        const who = `${part.metadataId} ${part.id}`;
        const own = `${who} ${
          part.metadataId.startsWith('reg-')
            ? tCatalogVerifier('sourceRoleVout', 'output (VOUT)')
            : tCatalogVerifier('sourceRoleOutput', 'output')
        }`;
        const holds = heldLevel(part, wired.get(part.id) ?? NO_PINS);
        const driven = synthesizedPins?.has(`${board.id}:${pinName}`)
          ? tCatalogVerifier(
              'pinDriveAssumed',
              'the check assumed the pin is an output the sketch may drive, while {{who}} {{holds}}',
              { who, holds },
            )
          : tCatalogVerifier(
              'pinDriveSketch',
              'the sketch drives the pin as an output while {{who}} {{holds}}',
              { who, holds },
            );
        out.push({
          severity: 'error',
          code: 'source-conflict',
          componentId: part.id,
          message:
            tCatalogVerifier('outputPinFighting', "{{own}} and {{pin}} are both driving the same net: {{driven}}. On hardware the two fight, and the pin's output stage carries whatever current {{who}} pushes into it or draws from it, which can damage it. To read {{who}}, leave the pin as an input (analogRead or digitalRead); to drive that net from the pin, remove {{who}}.", { own, pin, driven, who }),
        });
      }
    }
  }
  return out;
}


// ── Raspberry Pi header buses ─────────────────────────────────────────────

/** Header boards of the Pi family; the Pico and the UNIHIKER are not. */
const PI_HEADER_KIND = /^raspberry-pi-(zero|1|2|3|4|5)\b/;

/** 40-pin header position -> BCM GPIO, for wires that name the pin by number. */
const PI_HEADER_GPIO: Record<string, number> = {
  '3': 2, '5': 3, '7': 4, '8': 14, '10': 15, '11': 17, '12': 18, '13': 27, '15': 22,
  '16': 23, '18': 24, '19': 10, '21': 9, '22': 25, '23': 11, '24': 8, '26': 7, '27': 0,
  '28': 1, '29': 5, '31': 6, '32': 12, '33': 13, '35': 19, '36': 16, '37': 26, '38': 20,
  '40': 21,
};
const PI_ALIAS_GPIO: Record<string, number> = {
  SDA: 2, SDA1: 2, SCL: 3, SCL1: 3, MOSI: 10, MISO: 9, SCLK: 11, SCK: 11, CE0: 8, CE1: 7,
};

/** The BCM number a Pi pin name refers to, or null for power / ground. */
function piGpioOf(pinName: string): number | null {
  const m = /^GPIO(\d+)$/i.exec(pinName);
  if (m) return Number(m[1]);
  return PI_HEADER_GPIO[pinName] ?? PI_ALIAS_GPIO[pinName.toUpperCase()] ?? null;
}

interface BusRole {
  bus: 'I2C' | 'SPI';
  signal: string;
  gpio: number;
  header: number;
}

const I2C_ROLES: Record<string, BusRole> = {
  SDA: { bus: 'I2C', signal: 'SDA', gpio: 2, header: 3 },
  SCL: { bus: 'I2C', signal: 'SCL', gpio: 3, header: 5 },
};
const SPI_CLOCK = new Set(['SCK', 'SCLK', 'CLK']);
const SPI_MOSI = new Set(['MOSI', 'DIN', 'SDI']);
const SPI_MISO = new Set(['MISO', 'DOUT', 'SDO', 'SO']);
const SPI_ROLE: Record<'clock' | 'mosi' | 'miso', BusRole> = {
  clock: { bus: 'SPI', signal: 'SCLK', gpio: 11, header: 23 },
  mosi: { bus: 'SPI', signal: 'MOSI', gpio: 10, header: 19 },
  miso: { bus: 'SPI', signal: 'MISO', gpio: 9, header: 21 },
};

/**
 * A part on a Pi's I2C or SPI pins that is wired to the wrong GPIO looks
 * connected and never answers: smbus2 opens /dev/i2c-1 and spidev
 * /dev/spidev0.x, and those exist only on the header's hardware pins (I2C on
 * GPIO2/GPIO3, SPI0 on GPIO11/GPIO10/GPIO9). This says which pin the part
 * needs.
 *
 * Deliberately narrow, so it never cries wolf:
 *   - only wires between a PART pin and a Pi header pin (a Pi wired to
 *     another board goes through the Interconnect, not a bus);
 *   - SPI only for a part that looks like SPI, a clock plus a data pin: an
 *     HX711, a TM1637 or an encoder bit-banging CLK on any GPIO is legitimate;
 *   - chip selects and the 1-Wire data line are never checked: any GPIO can
 *     drive a CS by hand, and config.txt moves the w1 pin.
 */
export function piBusPinWarnings(input: Pick<BuildNetlistInput, 'boards' | 'components' | 'wires'>): CircuitWarning[] {
  const piBoards = new Set(
    input.boards.filter((b) => PI_HEADER_KIND.test(b.boardKind ?? '')).map((b) => b.id),
  );
  if (!piBoards.size) return [];
  const partIds = new Set(input.components.map((c) => c.id));

  // Every (part pin -> Pi GPIO) link, per part.
  const links = new Map<string, Array<{ pin: string; gpio: number }>>();
  for (const wire of input.wires) {
    for (const [a, b] of [
      [wire.start, wire.end],
      [wire.end, wire.start],
    ] as const) {
      if (!piBoards.has(a.componentId) || !partIds.has(b.componentId)) continue;
      const gpio = piGpioOf(a.pinName);
      if (gpio === null) continue;
      let list = links.get(b.componentId);
      if (!list) links.set(b.componentId, (list = []));
      list.push({ pin: b.pinName, gpio });
    }
  }

  const out: CircuitWarning[] = [];
  for (const [componentId, list] of links) {
    const names = new Set(list.map((l) => l.pin.toUpperCase()));
    const looksSpi =
      [...names].some((n) => SPI_CLOCK.has(n)) &&
      [...names].some((n) => SPI_MOSI.has(n) || SPI_MISO.has(n));
    const seen = new Set<string>();
    for (const { pin, gpio } of list) {
      const n = pin.toUpperCase();
      const role =
        I2C_ROLES[n] ??
        (looksSpi && SPI_CLOCK.has(n) ? SPI_ROLE.clock : undefined) ??
        (looksSpi && SPI_MOSI.has(n) ? SPI_ROLE.mosi : undefined) ??
        (looksSpi && SPI_MISO.has(n) ? SPI_ROLE.miso : undefined);
      if (!role || gpio === role.gpio || seen.has(n)) continue;
      seen.add(n);
      const lib = role.bus === 'I2C' ? 'smbus2 on /dev/i2c-1' : 'spidev on /dev/spidev0.x';
      out.push({
        severity: 'warning',
        code: 'bus-off-pins',
        componentId,
        message:
          `${componentId} ${pin} is on GPIO${gpio}, but the Raspberry Pi's ${role.bus} ${role.signal} is ` +
          `GPIO${role.gpio} (header pin ${role.header}). ${lib} only reaches that pin: move the wire there` +
          (role.bus === 'SPI' ? ', unless your script bit-bangs the bus on its own pins.' : '.'),
      });
    }
  }
  return out;
}
