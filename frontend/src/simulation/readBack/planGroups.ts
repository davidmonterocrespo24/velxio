/**
 * Which pins of the boards feel each other through the circuit, and the deck
 * that says what a program reads on them.
 *
 * The deck of the canvas is built with every pin of the boards let go and
 * every chip silent, and falls apart where an ideal source holds a node
 * (spice/deckGroups). The pins of a board in one part of it are a group when
 * one of them can move another. That part, cut out, is the group's own deck.
 * Each pin has a source behind a resistor in it, and so has each output of a
 * chip, so one deck gives the operating point of every state the group can be
 * in, with an alteration of two values for each pin that changes.
 *
 * Left to the solve of the whole circuit, as ever:
 *  - a group that stores energy or moves by itself, since its operating point
 *    is not what a pin reads just after another one moved;
 *  - one that remembers: a relay's armature, a latch;
 *  - pins of two boards, which Interconnect and the buses join;
 *  - a pin that a chip may drive right on the pad, which is the digital net's
 *    (customChips/busNets);
 *  - every group, while a chip feeds a net that hangs from a supply rail when
 *    it does not: it is another circuit then.
 */
import { CUSTOM_CHIP_ID, chipBackedPart, chipPinPad } from '../customChips/chipBackedParts';
import { isChipLikePad, isChipOutputPad } from '../customChips/chipLikePads';
import { getChipDrivenPins } from '../customChips/chipPinDrives';
import { boardInputSwitch } from '../LogicFamilies';
import { boardPinGroupFor } from '../spice/boardPinGroups';
import { pinNameToArduinoPin } from '../spice/collectPinStates';
import { readDeck, type DeckGroup } from '../spice/deckGroups';
import { buildNetlist, isRailNet } from '../spice/NetlistBuilder';
import { HC_STANDARD_OUTPUT, outputStageOhms, type LogicOutputDrive } from '../spice/outputStage';
import type { Alteration } from '../spice/ports/SolverPort';
import { buildInputFromStore, type StoreSnapshot } from '../spice/storeAdapter';
import { deadPadsOf } from '../supplyCuts';
import type { PadLevels, PadUse } from './PadReadBack';

/** A pin that a chip can drive, by the chip's own name for it. */
interface ChipOutput {
  chipId: string;
  pin: string;
  /** Its output stage; none for one that holds its level as it is (componentToSpice, chipDriveEmission). */
  drive?: LogicOutputDrive;
}

export interface ReadableGroup {
  boardId: string;
  /** The pins and the chips' outputs it is made of: as long as these stay, it is the same group. */
  id: string;
  /** GPIO numbers. */
  pins: readonly number[];
  chips: readonly ChipOutput[];
  deck: string;
  /** The vector of each pin's net. */
  vectors: readonly string[];
  /** The builder's pull-downs of nets with nothing on them, by card, each with the pins and outputs that hold them. */
  autoPulls: ReadonlyArray<{ card: string; holders: readonly number[] }>;
  /** What a pin does to its net, as volts behind ohms. */
  uses: Readonly<Record<PadUse, readonly [volts: number, ohms: number]>>;
  /** Where an input of the board switches. */
  threshold: { rise: number; fall: number };
}

export interface GroupPlan {
  groups: ReadableGroup[];
  /** The chips' outputs on a supply rail: when one begins or ends to drive, the plan is another. */
  onRails: readonly ChipOutput[];
  /** The parts between the pins of the groups and what feeds them, also of those that are left out as they are now. */
  parts: ReadonlySet<string>;
}

type Canvas = Pick<StoreSnapshot, 'components' | 'wires'> & {
  boards: ReadonlyArray<Pick<StoreSnapshot['boards'][number], 'id' | 'boardKind'>>;
};

/** What a pin that is let go of still does to its net: nothing that a circuit feels. */
const OFF_OHMS = 1e18;
/** The builder's pull-down of a net that nothing holds. */
const AUTO_PULL_OHMS = 1e8;
/** A source with nothing in series, as the netlist has it: two of them on one net still have a solution. */
const IDEAL_OHMS = 1e-5;
/** The internal pull of a pin, as the netlist builder has it. */
const PULL_OHMS = 45_000;

export function planGroups({ components, wires, boards }: Canvas): GroupPlan {
  const none: GroupPlan = { groups: [], onRails: [], parts: new Set() };
  if (boards.length === 0) return none;
  const input = buildInputFromStore({
    components,
    wires,
    boards: boards.map((b) => ({ id: b.id, boardKind: b.boardKind, pinStates: {}, deadPads: deadPadsOf(b.id) })),
  });
  const { netlist, pinNetMap, memoryCells, nodeMemoryCells, autoPulls } = buildNetlist({
    ...input,
    analysis: { kind: 'op' },
    chipsOff: true,
  });
  const deck = readDeck(netlist);
  if (!deck) return none;

  /** What of the outside world is on the nets of each part of the deck. */
  interface Ends {
    /** Net of each pin, by board and GPIO number. */
    pins: Map<string, Map<number, string>>;
    chips: Array<ChipOutput & { net: string }>;
    /** Something on it that no deck of its own can speak for. */
    barred: boolean;
  }
  const ends = new Map<DeckGroup, Ends>();
  const endsAt = (net: string): Ends | undefined => {
    const group = deck.groupOf(net);
    if (!group) return undefined;
    let own = ends.get(group);
    if (!own) ends.set(group, (own = { pins: new Map(), chips: [], barred: !group.steady }));
    return own;
  };

  for (const cell of memoryCells) {
    const own = endsAt(cell.control);
    if (own) own.barred = true;
  }
  for (const cell of nodeMemoryCells) {
    const own = endsAt(cell.net);
    if (own) own.barred = true;
  }

  const pinNets = new Set<string>();
  for (const { id, boardKind } of boards) {
    for (const [key, net] of pinNetMap) {
      if (!key.startsWith(`${id}:`)) continue;
      const pin = pinNameToArduinoPin(key.slice(id.length + 1), boardKind);
      if (pin < 0) continue;
      pinNets.add(net);
      const own = endsAt(net);
      if (!own) continue;
      if (!own.pins.has(id)) own.pins.set(id, new Map());
      own.pins.get(id)!.set(pin, net);
    }
  }

  const onRails: ChipOutput[] = [];
  const metadataOf = new Map(components.map((c) => [c.id, c.metadataId]));
  for (const [key, net] of pinNetMap) {
    const chipId = key.slice(0, key.indexOf(':'));
    const pad = key.slice(chipId.length + 1);
    const metadataId = metadataOf.get(chipId);
    if (metadataId !== CUSTOM_CHIP_ID && !isChipLikePad(metadataId, pad)) continue;
    // A relay's contact is in the deck, and never drives a net by itself.
    const drives = metadataId === CUSTOM_CHIP_ID || isChipOutputPad(metadataId, pad);
    const spec = chipBackedPart(metadataId);
    const output: ChipOutput = {
      chipId,
      pin: spec?.pins.find((pin) => chipPinPad(spec, pin) === pad) ?? pad,
      ...(spec && { drive: spec.outputDrive?.(pad) ?? HC_STANDARD_OUTPUT }),
    };
    if (isRailNet(net)) {
      if (drives && net !== '0') onRails.push(output);
      continue;
    }
    const own = endsAt(net);
    if (!own) continue;
    if (pinNets.has(net)) own.barred = true;
    else if (drives) own.chips.push({ ...output, net });
  }
  if (outputsOf(onRails).some((out) => out)) return { ...none, onRails };

  /** Can another pin or a chip move this one? */
  const isMoved = (pin: number, nets: Map<number, string>, chips: Ends['chips']): boolean =>
    [...nets].some(([other, net]) => other !== pin && deck.moves(net, nets.get(pin)!)) ||
    chips.some(({ net }) => deck.moves(net, nets.get(pin)!));

  const groups: ReadableGroup[] = [];
  const cards = new Map<DeckGroup, string[]>();
  for (const [group, own] of ends) {
    if (own.pins.size !== 1) continue;
    const [[boardId, nets]] = own.pins as unknown as [[string, Map<number, string>]];
    if (![...nets.keys()].some((pin) => isMoved(pin, nets, own.chips))) continue;
    const cut = deck.cut(group);
    cards.set(group, cut);
    if (own.barred) continue;
    const { boardKind } = boards.find((b) => b.id === boardId)!;
    const { vcc, vcc_pins, powerInputs, pinDrive } = boardPinGroupFor(boardKind);
    // The pull-ups of a bare chip go to whatever feeds it.
    const supplyPin = vcc_pins.find((pin) => powerInputs?.[pin]);
    const supplyNet = supplyPin && pinNetMap.get(`${boardId}:${supplyPin}`);
    const supply = supplyNet ? deck.heldAt(supplyNet) : vcc;
    if (supply === undefined) continue;

    const pins = [...nets.keys()].sort((a, b) => a - b);
    const byName = (c: ChipOutput) => `${c.chipId} ${c.pin}`;
    const chips = own.chips.sort((a, b) => (byName(a) < byName(b) ? -1 : 1));
    const drivers = [...pins.map((pin) => nets.get(pin)!), ...chips.map((c) => c.net)];
    const ohms = pinDrive?.ohms ?? IDEAL_OHMS;
    groups.push({
      boardId,
      id: [pins.join(), ...chips.map(byName)].join('|'),
      pins,
      chips: chips.map(({ net: _net, ...output }) => output),
      deck: [
        '* pins read back',
        ...cut,
        ...drivers.flatMap((net, i) => [
          `V_readback_${i} readback_${i} 0 DC 0`,
          `R_readback_${i} readback_${i} ${net} ${OFF_OHMS}`,
        ]),
        '.op',
        '.end',
      ].join('\n'),
      vectors: pins.map((pin) => `v(${nets.get(pin)!})`),
      autoPulls: autoPulls
        .filter(({ nets: floating }) => floating.some((net) => group.nodes.has(net)))
        .map(({ card, nets: floating }) => ({
          card,
          holders: drivers.flatMap((net, i) => (floating.includes(net) ? [i] : [])),
        })),
      uses: {
        l: [0, ohms],
        h: [vcc, ohms],
        z: [0, OFF_OHMS],
        u: [supply, PULL_OHMS],
        d: [0, PULL_OHMS],
      },
      threshold: boardInputSwitch(boardKind),
    });
  }
  // A part names its cards after itself, and one that has none now has a pin there.
  const named = [...cards.values()].flat().join('\n').toLowerCase();
  const parts = new Set(
    components.map((c) => c.id).filter((id) => named.includes(`_${id.toLowerCase()}`)),
  );
  for (const [key, net] of cards.size > 0 ? pinNetMap : []) {
    const group = deck.groupOf(net);
    if (group && cards.has(group)) parts.add(key.slice(0, key.indexOf(':')));
  }
  return { groups, onRails, parts };
}

/** What each of some outputs drives now, if it does, as volts behind ohms. */
function outputsOf(
  outputs: readonly ChipOutput[],
): Array<readonly [volts: number, ohms: number] | undefined> {
  const driven = new Map<string, ReturnType<typeof getChipDrivenPins>>();
  return outputs.map(({ chipId, pin, drive }) => {
    if (!driven.has(chipId)) driven.set(chipId, getChipDrivenPins(chipId));
    const out = driven.get(chipId)!.find((d) => d.pin === pin);
    if (!out) return undefined;
    return [
      out.voltage,
      drive && out.supply !== undefined ? outputStageOhms(drive, out.supply) : IDEAL_OHMS,
    ];
  });
}

/** What the chips of a group put out now, as the part of its state that is theirs ('' when none drives). */
export function chipsState({ chips }: Pick<ReadableGroup, 'chips'>): string {
  const outputs = outputsOf(chips);
  return outputs.some((out) => out)
    ? outputs.map((out) => `|${out?.join('/') ?? 'z'}`).join('')
    : '';
}

/** What takes a group's deck to one of its states. */
export function alterationsFor(
  { pins, chips, uses, autoPulls }: ReadableGroup,
  state: string,
): Alteration[] {
  const [pads, ...outs] = state.split('|');
  const drivers = [
    ...pins.map((_, i) => uses[pads![i] as PadUse]),
    ...chips.map((_, i) => {
      const [volts, ohms] = (outs[i] ?? 'z').split('/').map(Number);
      return ohms === undefined ? uses.z : ([volts!, ohms] as const);
    }),
  ];
  return [
    ...drivers.flatMap(([volts, ohms], i) => [
      { source: `v_readback_${i}`, volts },
      { resistor: `r_readback_${i}`, ohms },
    ]),
    ...autoPulls.map(({ card, holders }) => ({
      resistor: card.toLowerCase(),
      ohms: holders.some((i) => drivers[i]![1] < OFF_OHMS) ? OFF_OHMS : AUTO_PULL_OHMS,
    })),
  ];
}

/** What the board's inputs make of the volts of a solve; null when it gave none. */
export function levelsOf(
  { threshold }: ReadableGroup,
  volts: ReadonlyArray<number | undefined>,
): PadLevels | null {
  if (!volts.every((v): v is number => Number.isFinite(v))) return null;
  return {
    volts,
    levels: volts.map((v) => (v >= threshold.rise ? true : v <= threshold.fall ? false : null)),
  };
}
