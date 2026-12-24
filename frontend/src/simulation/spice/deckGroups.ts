/**
 * A deck read card by card: which of its nodes feel each other.
 *
 * Cards that share a node belong together, except over ground and over a node
 * that an ideal source holds against ground (a supply rail): whatever hangs
 * from such a node, it stays where it is, so nothing passes through it. What
 * is left falls apart into groups whose equations have no unknown in common.
 * The operating point of a group cut out of the deck is the one it has in the
 * deck, whatever the others do.
 *
 * Every node a card names counts, those it only senses too: the gate of a
 * MOSFET, the control pair of a switch, the V(x) of a B source, the two ends
 * of a source whose current another card reads. A contact that may be open
 * joins its two sides like any other card, so a press moves no node from one
 * group to another.
 *
 * Pure text in, text out: no store, no solver.
 */
import { isGateLoadCard } from './gateLoad';
import { UnionFind } from './unionFind';

/** Where a card's words name nodes. */
interface Layout {
  /** The nodes that current goes through. */
  nodesAt: number[];
  /** Those it only looks at. */
  controlsAt?: number[];
  /** Where the name of a source is whose current it reads (F, H, W), if anywhere. */
  sourceAt?: number;
  /** An expression from here on may name nodes and sources: V(a), V(a,b), I(Vx). */
  probesFrom?: number;
}

/** A card: its words, its nodes, how many of them come first that current goes through, and the sources whose current it reads, in lower case. */
interface Card {
  words: string[];
  nodes: string[];
  ends: number;
  senses: string[];
}

export interface DeckGroup {
  /** Its nodes, in lower case: nets of the canvas and the parts' own. */
  nodes: ReadonlySet<string>;
  /**
   * Whether its operating point is all there is to it: nothing in it stores
   * energy or moves by itself. (That it remembers nothing is not in its
   * cards: BuildNetlistResult.memoryCells and nodeMemoryCells.)
   */
  steady: boolean;
}

export interface Deck {
  groups: readonly DeckGroup[];
  /** The group a node is in; none for ground and for a node a source holds. */
  groupOf(node: string): DeckGroup | undefined;
  /**
   * Whether what happens at one node of a group can move another: over
   * everything that conducts, and from what a card looks at to what it does
   * with it, but not back. The inputs of a motor driver move its outputs, and
   * not each other.
   */
  moves(from: string, to: string): boolean;
  /** The volts of a node an ideal source of the deck holds against ground. */
  heldAt(node: string): number | undefined;
  /**
   * The lines of a deck of its own for a group: its cards, the sources of the
   * held nodes they touch, and the models they use.
   */
  cut(group: DeckGroup): string[];
}

const PROBE_RE = /\b([vi])\s*\(\s*([^(),\s]+)\s*(?:,\s*([^(),\s]+)\s*)?\)/gi;

/** Index of the last word that is not `param=value`: a device's model, a subcircuit's name. */
function lastName(words: readonly string[]): number {
  let i = words.length - 1;
  while (i > 0 && words[i]!.includes('=')) i--;
  return i;
}

/** Which words of a card are nodes; null for an element this reader does not know. */
function layoutOf(words: readonly string[]): Layout | null {
  const upTo = (end: number) => Array.from({ length: Math.max(0, end - 1) }, (_, i) => i + 1);
  switch (words[0]!.charAt(0).toLowerCase()) {
    case 'r':
    case 'c':
    case 'l':
    case 'v':
    case 'i':
    case 'd':
    case 'b':
      return { nodesAt: [1, 2], probesFrom: 3 };
    case 'e':
    case 'g':
      // Its control pair, or an expression in place of it.
      return /^(value|vol|cur|poly|table|laplace)\b|[={(]/i.test(words[3] ?? '')
        ? { nodesAt: [1, 2], probesFrom: 3 }
        : { nodesAt: [1, 2], controlsAt: [3, 4] };
    case 'f':
    case 'h':
    case 'w':
      return { nodesAt: [1, 2], sourceAt: 3 };
    case 's':
      return { nodesAt: [1, 2], controlsAt: [3, 4] };
    case 'm':
      // Its gate is the second.
      return { nodesAt: upTo(lastName(words)).filter((i) => i !== 2), controlsAt: [2] };
    case 'q':
    case 'j':
    case 'z':
    case 'x':
      return { nodesAt: upTo(lastName(words)) };
    default:
      return null;
  }
}

function readCard(text: string): Card | null {
  const words = text.trim().split(/\s+/);
  const layout = layoutOf(words);
  if (!layout) return null;
  const at = [...layout.nodesAt, ...(layout.controlsAt ?? [])];
  if (at.some((i) => words[i] === undefined)) return null;
  const nodes = at.map((i) => words[i]!.toLowerCase());
  const senses = layout.sourceAt === undefined ? [] : [words[layout.sourceAt]!.toLowerCase()];
  if (layout.probesFrom !== undefined && words.length > layout.probesFrom + 1) {
    for (const [, kind, a, b] of words.slice(layout.probesFrom).join(' ').matchAll(PROBE_RE)) {
      if (/i/i.test(kind!)) senses.push(a!.toLowerCase());
      else nodes.push(a!.toLowerCase(), ...(b ? [b.toLowerCase()] : []));
    }
  }
  return { words, nodes, ends: layout.nodesAt.length, senses };
}

/** The volts of a source that is a plain number; undefined for SIN(), PULSE() or an expression. */
function dcOf(card: Card): number | undefined {
  const value = card.words.slice(3).filter((w) => w.toLowerCase() !== 'dc');
  const volts = value.length === 1 ? Number(value[0]) : NaN;
  return Number.isFinite(volts) ? volts : undefined;
}

function isSteady(card: Card): boolean {
  switch (card.words[0]!.charAt(0).toLowerCase()) {
    case 'l':
      return false;
    case 'c':
      return isGateLoadCard(card.words[0]!);
    case 'v':
    case 'i':
      return dcOf(card) !== undefined;
    case 'b':
    case 'e':
    case 'g':
      return !card.words.some((w) => /\b(time|ddt|sdt|idt)\b/i.test(w));
    default:
      return true;
  }
}

/**
 * Read a deck as the netlist builder writes it. Null when a card is of an
 * element this reader does not know: it cannot tell what that joins.
 */
export function readDeck(netlist: string): Deck | null {
  const cards: Card[] = [];
  const models = new Map<string, { text: string; words: ReadonlySet<string> }>();
  const define = (text: string) => {
    const words = text.toLowerCase().split(/[\s()=]+/);
    models.set(words[1]!, { text, words: new Set(words) });
  };
  let block: string[] | null = null;
  for (const line of netlist.split('\n')) {
    const start = line.trimStart().slice(0, 7).toLowerCase();
    if (block) {
      block.push(line);
      if (!start.startsWith('.ends')) continue;
      define(block.join('\n'));
      block = null;
    } else if (start === '.subckt') block = [line];
    else if (start.startsWith('.model')) define(line);
    else if (start !== '' && !/^[*.]/.test(start)) {
      const card = readCard(line);
      if (!card) return null;
      cards.push(card);
    }
  }

  // The held nodes. A source whose current another card reads feels what is on
  // its node, so it cuts nothing.
  const sources = new Map<string, Card>();
  for (const card of cards)
    if (/^v/i.test(card.words[0]!)) sources.set(card.words[0]!.toLowerCase(), card);
  const sensed = new Set(cards.flatMap((c) => c.senses));
  const holders = new Map<string, { card: Card; volts: number }>();
  for (const [name, card] of sources) {
    const volts = dcOf(card);
    if (volts === undefined || sensed.has(name)) continue;
    const [plus, minus] = card.nodes;
    if (minus === '0' && plus !== '0') holders.set(plus!, { card, volts });
    else if (plus === '0' && minus !== '0') holders.set(minus!, { card, volts: -volts });
  }

  const joined = new UnionFind();
  /** A free node of each card, which says what group it is in; null for one between held nodes. */
  const homes = cards.map((card) => {
    let home: string | null = null;
    for (const node of [
      ...card.nodes,
      ...card.senses.flatMap((s) => sources.get(s)?.nodes ?? []),
    ]) {
      if (node === '0' || holders.has(node)) continue;
      home ??= node;
      joined.union(home, node);
    }
    return home;
  });

  /** What conducts to what, each part by one of its nodes, and the parts that look at each. */
  const solid = new UnionFind();
  const free = (nodes: readonly string[]) => nodes.filter((n) => n !== '0' && !holders.has(n));
  for (const { nodes, ends } of cards) {
    const own = free(nodes.slice(0, ends));
    for (const node of own) solid.union(own[0]!, node);
  }
  const lookers = new Map<string, Set<string>>();
  for (const { nodes, ends, senses } of cards) {
    const [own] = free(nodes.slice(0, ends));
    if (own === undefined) continue;
    const seen = [...nodes.slice(ends), ...senses.flatMap((s) => sources.get(s)?.nodes ?? [])];
    for (const node of free(seen)) {
      const from = solid.find(node);
      if (!lookers.has(from)) lookers.set(from, new Set());
      lookers.get(from)!.add(solid.find(own));
    }
  }

  interface Members extends DeckGroup {
    nodes: Set<string>;
    steady: boolean;
    cards: Card[];
  }
  const groups = new Map<string, Members>();
  for (const [node, root] of joined.entries()) {
    const own = groups.get(root);
    if (own) own.nodes.add(node);
    else groups.set(root, { nodes: new Set([node]), steady: true, cards: [] });
  }
  cards.forEach((card, i) => {
    const home = homes[i];
    if (home === null) return;
    const group = groups.get(joined.find(home!))!;
    group.cards.push(card);
    if (!isSteady(card)) group.steady = false;
  });

  return {
    groups: [...groups.values()],
    groupOf: (node) => {
      const n = node.toLowerCase();
      return joined.has(n) ? groups.get(joined.find(n)) : undefined;
    },
    moves: (from, to) => {
      const end = solid.find(to.toLowerCase());
      const reached = new Set([solid.find(from.toLowerCase())]);
      for (const part of reached) {
        if (part === end) return true;
        for (const next of lookers.get(part) ?? []) reached.add(next);
      }
      return false;
    },
    heldAt: (node) => (node === '0' ? 0 : holders.get(node.toLowerCase())?.volts),
    cut: (group) => {
      const own = (group as Members).cards;
      const rails = new Set<Card>();
      const used = new Map<string, string>();
      const take = (word: string): void => {
        const model = models.get(word);
        if (!model || used.has(word)) return;
        used.set(word, model.text);
        for (const other of model.words) take(other);
      };
      for (const card of own) {
        for (const node of card.nodes) {
          const holder = holders.get(node);
          if (holder) rails.add(holder.card);
        }
        for (const word of card.words) take(word.toLowerCase());
      }
      return [...[...rails, ...own].map((card) => card.words.join(' ')), ...used.values()];
    },
  };
}
