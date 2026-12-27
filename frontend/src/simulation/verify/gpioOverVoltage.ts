/**
 * A GPIO that the circuit takes above what its pad takes: an ESP32's
 * (velxio/velxio-prod#175), and any other board's whose pin data says what
 * its pads take (velxio/velxio-prod#225).
 *
 * An ESP32 input takes at most VDD + 0.3 V (ESP32 datasheet v5.3, Table 5-3,
 * VIH max; the ESP32-S3 and ESP32-C3 datasheets give the same), 3.6 V on a
 * 3.3 V board. Other boards declare their limit (boardPinGroups, gpioMax):
 * VCC + 0.5 V on an ATmega or the ATtiny85, IOVDD + 0.5 V on the RP2040. A
 * board that declares none is not checked: an STM32's 5 V-tolerant (FT) pads
 * sit beside pads that are not, which takes per-pin data.
 *
 * The pre-flight's own solve cannot show what reaches a GPIO: it forces every
 * wired GPIO HIGH at the board's own level (the worst case for an LED), so a
 * 5 V supply through 1 kOhm into an ESP32's GPIO4 solves at 3.3 V there. This
 * check reads the canvas twice over:
 *
 *  - the WIRING: a supply pin above the limit on the pad's own wire group (another
 *    board's 5V, the ESP32's own VIN / 5V, a battery's or a bench supply's +),
 *    or a GPIO of a board whose logic is above the limit (an Uno's pin, which puts
 *    5 V there whenever it drives HIGH, the pre-flight's own worst case);
 *  - a SOLVE of the canvas with no board pad driven at all, so only the supplies
 *    and the parts set each net: a 5 V supply behind a resistor, a pot or a
 *    divider across VIN, a 5 V-powered part's output.
 *
 * A pad on a level shifter's channel is left alone. The netlist joins the two
 * sides (breadboardNets, shiftsLevel), and read as one line the part that
 * keeps the 5 V off the pad would be what puts it there. So is a line that only
 * a module's own pull-up takes there (simulation/modulePulls): the pad's
 * clamp has a fraction of a milliamp of it, which is how every LCD fed at 5 V
 * runs on an ESP32.
 */
import type { BuildNetlistInput } from '../spice/types';
import { boardSupplyAt, buildNetlist, outranksSupply, type BoardSupply } from '../spice/NetlistBuilder';
import { pinNameToArduinoPin } from '../spice/collectPinStates';
import { UnionFind } from '../spice/unionFind';
import { breadboardGroupKey, hasInternalNets, shiftsLevel } from '../../utils/breadboardNets';
import { esp32ChipOf } from '../../types/boardOptions';
import { isInputOnlyPad } from '../../utils/boardPinMapping';
import { boardPinGroupFor } from '../spice/boardPinGroups';
import { modulePulls } from '../modulePulls';
import type { BoardKind } from '../../types/board';

type Board = BuildNetlistInput['boards'][number];
type Component = BuildNetlistInput['components'][number];

/** One finding, in the verifier's terms (circuitVerifier.CircuitWarning). */
export interface GpioOverVoltage {
  boardId: string;
  pinName: string;
  /** The voltage that reaches (or would reach) the pad. */
  volts: number;
  message: string;
}

const CHIP_LABEL: Record<string, string> = {
  esp32: 'ESP32',
  'esp32-s3': 'ESP32-S3',
  'esp32-s31': 'ESP32-S31',
  'esp32-c3': 'ESP32-C3',
  'esp32-c6': 'ESP32-C6',
  'esp32-c5': 'ESP32-C5',
  'esp32-p4': 'ESP32-P4',
};

/** What a board's GPIO takes at most, and the chip and datasheet rule a message names. */
export interface GpioInputLimit {
  volts: number;
  label: string;
  rule: string;
}

/**
 * Above this a GPIO of the board is past its rating; null for a board not
 * checked this way. An Espressif chip takes VDD + 0.3 V (to the millivolt, so
 * 3.6 V on a 3.3 V board is not over); any other board what its pin data
 * declares (boardPinGroups: gpioMax, or an overlay board's power.gpioMax).
 */
export function gpioInputLimit(board: Board): GpioInputLimit | null {
  if (!board.boardKind) return null;
  const chip = esp32ChipOf(board.boardKind as BoardKind);
  if (chip) {
    return { volts: Math.round((board.vcc + 0.3) * 1000) / 1000, label: CHIP_LABEL[chip] ?? 'ESP32', rule: 'VDD + 0.3 V' };
  }
  const declared = boardPinGroupFor(board.boardKind).gpioMax;
  return declared ? { volts: declared.volts, label: declared.chip, rule: declared.rule } : null;
}

const volts = (v: number) => `${v.toFixed(1)} V`;
/** A reading next to its limit: one decimal, two when one decimal would print
 *  the limit itself ("at 3.61 V", not "at 3.6 V — above the 3.6 V";
 *  velxio/velxio-prod#261). */
const voltsAgainst = (v: number, limit: number) =>
  v.toFixed(1) === limit.toFixed(1) ? `${v.toFixed(2)} V` : volts(v);
/** An ESP32's pad by its GPIO number, any other board's by its pin name. */
const padName = (board: Board, pin: string) =>
  esp32ChipOf((board.boardKind ?? '') as BoardKind) ? (/^\d+$/.test(pin) ? `GPIO${pin}` : pin) : `pin ${pin}`;
const isGpio = (board: Board, pin: string) =>
  !!board.boardKind && pinNameToArduinoPin(pin, board.boardKind as BoardKind) >= 0;
/** A pad the pre-flight would drive HIGH: not one picked by its analog name (an
 *  Uno's A0, wired to read) and not one the chip can only read. */
const canDrive = (board: Board, pin: string) =>
  !/^A\d+$/.test(pin) && !isInputOnlyPad(board.boardKind ?? '', pin);

/** Everything a pin is joined to by wires and breadboard strips, never through a part. */
function wireGroups(input: BuildNetlistInput): (key: string) => string {
  const uf = new UnionFind();
  const meta = new Map(input.components.map((c) => [c.id, c.metadataId] as const));
  for (const wire of input.wires) {
    const a = `${wire.start.componentId}:${wire.start.pinName}`;
    const b = `${wire.end.componentId}:${wire.end.pinName}`;
    uf.union(a, b);
    for (const [key, end] of [
      [a, wire.start],
      [b, wire.end],
    ] as const) {
      const m = meta.get(end.componentId);
      const group = m && hasInternalNets(m) ? breadboardGroupKey(m, end.pinName) : null;
      if (group) uf.union(key, `group|${end.componentId}|${group}`);
    }
  }
  return (key) => uf.find(key);
}

/** The nets a level shifter's channel is on. */
function levelShiftedNets(
  components: ReadonlyArray<{ id: string; metadataId: string }>,
  pinNetMap: ReadonlyMap<string, string>,
): Set<string> {
  const metaOf = new Map(components.map((c) => [c.id, c.metadataId] as const));
  const nets = new Set<string>();
  for (const [key, net] of pinNetMap) {
    const at = key.indexOf(':');
    const metadataId = metaOf.get(key.slice(0, at));
    if (metadataId && shiftsLevel(metadataId, key.slice(at + 1))) nets.add(net);
  }
  return nets;
}

/** The nets the pull-up of a module's own board is on. */
function modulePulledNets(
  components: ReadonlyArray<{ id: string; metadataId: string }>,
  pinNetMap: ReadonlyMap<string, string>,
): Set<string | undefined> {
  return new Set(
    components.flatMap((c) =>
      modulePulls(c)
        .filter(({ pull }) => pull === 'up')
        .map(({ pad }) => pinNetMap.get(`${c.id}:${pad}`)),
    ),
  );
}

/** The pins wires reference, per component or board id. */
export function wiredPinsByPart(input: BuildNetlistInput): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const wire of input.wires) {
    for (const end of [wire.start, wire.end]) {
      let set = out.get(end.componentId);
      if (!set) out.set(end.componentId, (set = new Set()));
      set.add(end.pinName);
    }
  }
  return out;
}

interface Drive {
  volts: number;
  /** "5V of uno", "the + of psu" ... */
  what: string;
  /** A board's GPIO: it reaches the pad only while it drives HIGH. */
  link: boolean;
}

/**
 * The checks. `sourceVolts` is the verifier's reading of a source part's
 * positive terminals and nominal voltage; `solve` runs a netlist and returns
 * its node voltages (null when it cannot).
 */
export async function gpioOverVoltages(
  input: BuildNetlistInput,
  sourceVolts: (comp: Component) => { posPins: string[]; volts: number } | null,
  solve: (netlist: string) => Promise<Record<string, number> | null>,
): Promise<GpioOverVoltage[]> {
  const limited = input.boards
    .map((board) => ({ board, limit: gpioInputLimit(board) }))
    .filter((x): x is { board: Board; limit: GpioInputLimit } => x.limit !== null);
  if (limited.length === 0) return [];

  const wired = wiredPinsByPart(input);
  const group = wireGroups(input);
  const found = new Map<string, GpioOverVoltage>();

  // What drives each wire group from a supply or another board's pin.
  const drives = new Map<string, Drive[]>();
  const addDrive = (key: string, d: Drive) => {
    const g = group(key);
    const list = drives.get(g);
    if (list) list.push(d);
    else drives.set(g, [d]);
  };
  // The boards' supply that holds each wire group, of the pads on it.
  const supplies = new Map<string, { supply: BoardSupply; key: string; what: string }>();
  for (const board of input.boards) {
    const pins = wired.get(board.id);
    if (!pins) continue;
    for (const pin of pins) {
      const key = `${board.id}:${pin}`;
      const supply = boardSupplyAt(board, pin);
      if (supply) {
        const g = group(key);
        if (outranksSupply(supply, supplies.get(g)?.supply)) supplies.set(g, { supply, key, what: `${pin} of ${board.id}` });
      } else if (isGpio(board, pin) && canDrive(board, pin)) {
        // Every board's: one checked itself still drives the others (an Uno's
        // pin on a Pico's), and its own level never passes what its own pads
        // take.
        addDrive(key, {
          volts: board.vcc,
          what: `pin ${pin} of ${board.id}, a ${volts(board.vcc)} board`,
          link: true,
        });
      }
    }
  }
  for (const { supply, key, what } of supplies.values()) addDrive(key, { volts: supply.volts, what, link: false });
  for (const comp of input.components) {
    const info = sourceVolts(comp);
    const pins = wired.get(comp.id);
    if (!info || !pins) continue;
    for (const pin of info.posPins) {
      if (pins.has(pin)) addDrive(`${comp.id}:${pin}`, { volts: info.volts, what: `the ${pin} of ${comp.id}`, link: false });
    }
  }

  // ── The wiring ──────────────────────────────────────────────────────────
  const shifted = new Set<string>();
  for (const comp of input.components) {
    for (const pin of wired.get(comp.id) ?? []) if (shiftsLevel(comp.metadataId, pin)) shifted.add(group(`${comp.id}:${pin}`));
  }
  for (const { board, limit } of limited) {
    for (const pin of wired.get(board.id) ?? []) {
      if (!isGpio(board, pin) || shifted.has(group(`${board.id}:${pin}`))) continue;
      const over = (drives.get(group(`${board.id}:${pin}`)) ?? []).filter((d) => d.volts > limit.volts);
      if (over.length === 0) continue;
      const worst = over.reduce((a, b) => (b.volts > a.volts || (b.volts === a.volts && a.link && !b.link) ? b : a));
      const pad = padName(board, pin);
      found.set(`${board.id}:${pin}`, {
        boardId: board.id,
        pinName: pin,
        volts: worst.volts,
        message: worst.link
          ? `${limit.label} ${board.id}'s ${pad} is wired to ${worst.what}: when that pin drives HIGH it puts ${voltsAgainst(worst.volts, limit.volts)} on ${pad}, above the ${volts(limit.volts)} an ${limit.label} pin takes (${limit.rule}). Put a level shifter or a divider (for example 1 kΩ over 2 kΩ) between them.`
          : `${limit.label} ${board.id}'s ${pad} is wired to ${worst.what} (${voltsAgainst(worst.volts, limit.volts)}) — above the ${volts(limit.volts)} an ${limit.label} pin takes (${limit.rule}). Real hardware would likely be damaged; this voltage is not emulated accurately. Use a level shifter or a voltage divider.`,
      });
    }
  }

  // ── A solve with no pad driven ──────────────────────────────────────────
  const lowest = Math.min(...limited.map((x) => x.limit.volts));
  const anyHighSupply = [...drives.values()].some((list) => list.some((d) => !d.link && d.volts > lowest));
  if (anyHighSupply) {
    const quiet: BuildNetlistInput = {
      ...input,
      boards: input.boards.map((b) => ({ ...b, pins: {} })),
      analysis: { kind: 'op' },
      modulePulls: false,
    };
    let nodeVoltages: Record<string, number> | null = null;
    let pinNetMap: Map<string, string> | null = null;
    try {
      const built = buildNetlist(quiet);
      pinNetMap = built.pinNetMap;
      nodeVoltages = await solve(built.netlist);
    } catch {
      nodeVoltages = null;
    }
    if (nodeVoltages && pinNetMap) {
      const shiftedNets = levelShiftedNets(input.components, pinNetMap);
      for (const { board, limit } of limited) {
        for (const pin of wired.get(board.id) ?? []) {
          const key = `${board.id}:${pin}`;
          if (found.has(key) || !isGpio(board, pin)) continue;
          const net = pinNetMap.get(key);
          if (net === undefined || net === '0' || shiftedNets.has(net)) continue;
          const v = nodeVoltages[net];
          if (v === undefined || !Number.isFinite(v) || v <= limit.volts + 0.01) continue;
          const pad = padName(board, pin);
          found.set(key, {
            boardId: board.id,
            pinName: pin,
            volts: v,
            message: `The circuit holds ${limit.label} ${board.id}'s ${pad} at ${voltsAgainst(v, limit.volts)} — above the ${volts(limit.volts)} an ${limit.label} pin takes (${limit.rule}). Real hardware would likely be damaged; this voltage is not emulated accurately. Use a level shifter or a voltage divider.`,
          });
        }
      }
    }
  }
  return [...found.values()];
}

/**
 * The GPIOs a published solve holds above what their pads take, while the
 * simulation runs (velxio/velxio-prod#261). The check before Run sees the
 * canvas as it stands; a potentiometer turned up during the run, or a supply
 * raised, reached the pad unwarned. The run's monitor (parts/runtimeBurnout)
 * feeds it each solve, as it does pinCurrentFindings. A pad the sketch drives
 * sits at its own level in that solve, so only what the circuit forces on an
 * input shows. That solve has the modules' pull-ups, and cannot tell a line
 * they hold from one a supply does: theirs are left to the check before Run.
 */
export function solvedGpioOverVoltages(
  boards: ReadonlyArray<{ id: string; boardKind: string }>,
  nodeVoltages: Readonly<Record<string, number>>,
  pinNetMap: ReadonlyMap<string, string>,
  components: ReadonlyArray<{ id: string; metadataId: string }> = [],
): GpioOverVoltage[] {
  const out: GpioOverVoltage[] = [];
  const shiftedNets = levelShiftedNets(components, pinNetMap);
  let pulled: Set<string | undefined> | undefined;
  for (const b of boards) {
    const board = { id: b.id, boardKind: b.boardKind, vcc: boardPinGroupFor(b.boardKind).vcc, pins: {} } as Board;
    const limit = gpioInputLimit(board);
    if (!limit) continue;
    const prefix = `${board.id}:`;
    for (const [key, net] of pinNetMap) {
      if (!key.startsWith(prefix) || net === '0' || shiftedNets.has(net)) continue;
      const pin = key.slice(prefix.length);
      if (!isGpio(board, pin)) continue;
      const v = nodeVoltages[net];
      if (v === undefined || !Number.isFinite(v) || v <= limit.volts + 0.01) continue;
      if ((pulled ??= modulePulledNets(components, pinNetMap)).has(net)) continue;
      const pad = padName(board, pin);
      out.push({
        boardId: board.id,
        pinName: pin,
        volts: v,
        message: `The circuit holds ${limit.label} ${board.id}'s ${pad} at ${voltsAgainst(v, limit.volts)} — above the ${volts(limit.volts)} an ${limit.label} pin takes (${limit.rule}). Real hardware would likely be damaged; this voltage is not emulated accurately. Use a level shifter or a voltage divider.`,
      });
    }
  }
  return out;
}
