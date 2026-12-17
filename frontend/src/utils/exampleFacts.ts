/**
 * What a gallery example is made of, in words: its board, its parts, how they
 * are wired and the code it runs. The example page (/examples/<id>) shows
 * these, and the same text is what a search engine reads there, so they are
 * taken from the example itself and never written by hand.
 *
 * Pure data, no DOM: the build renders these pages in Node
 * (scripts/prerender-seo.mjs).
 */
import type { ExampleProject } from '../data/examples';
import { BOARD_KIND_LABELS } from '../types/board';
import registry from '../services/ComponentRegistry';
import { exampleIsBoardless, isBoardComponentType, stripBrandPrefix } from './exampleToBuildNetlistInput';

/** The board kinds an example opens with, in order and without repeats; empty for a bare circuit. */
export function exampleBoardKinds(example: ExampleProject): string[] {
  if (example.boards?.length) return [...new Set(example.boards.map((b) => b.boardKind))];
  if (exampleIsBoardless(example)) return [];
  if (example.boardType) return [example.boardType];
  // The legacy form names its board only as a component of the canvas.
  for (const c of example.components ?? []) {
    if (!isBoardComponentType(c.type)) continue;
    const kind = stripBrandPrefix(c.type);
    if (kind in BOARD_KIND_LABELS) return [kind];
  }
  return ['arduino-uno'];
}

/** "xiao-rp2040" -> "Xiao rp2040": a name for a board or part nothing else names. */
function readable(id: string): string {
  const words = id.replace(/^(instr|chip|pro)-/, '').replace(/[-_]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function boardKindLabel(kind: string): string {
  return (BOARD_KIND_LABELS as Record<string, string>)[kind] ?? readable(kind);
}

/** The example's board in words ("Arduino Uno", "ESP32 DevKit V1 and Raspberry Pi 3B"), or '' for a bare circuit. */
export function exampleBoardLabel(example: ExampleProject): string {
  const names = [...new Set(exampleBoardKinds(example).map(boardKindLabel))];
  if (names.length < 2) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

type ExampleComponent = ExampleProject['components'][number];

/** A part's catalogue name; a custom chip goes by the name it was given. */
function partName(component: ExampleComponent): string {
  const id = stripBrandPrefix(component.type);
  const chipName = id === 'custom-chip' ? component.properties?.chipName : undefined;
  if (typeof chipName === 'string' && chipName.trim()) return chipName.trim();
  return registry.getById(component.type)?.name ?? readable(id);
}

const canvasParts = (example: ExampleProject): ExampleComponent[] =>
  (example.components ?? []).filter((c) => !isBoardComponentType(c.type));

export interface ExamplePart {
  name: string;
  count: number;
}

/** The parts on the canvas besides the board, each once with how many there are. */
export function exampleParts(example: ExampleProject): ExamplePart[] {
  const counts = new Map<string, number>();
  for (const c of canvasParts(example)) {
    const name = partName(c);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts].map(([name, count]) => ({ name, count }));
}

export interface ExampleWireEnd {
  part: string;
  pin: string;
}

export interface ExampleConnection {
  from: ExampleWireEnd;
  to: ExampleWireEnd;
}

/**
 * Every wire as "this pin to that pin", the parts by name and numbered when
 * there are several alike ("LED 2"), which is how a person wires it up.
 */
export function exampleConnections(example: ExampleProject): ExampleConnection[] {
  const names = new Map<string, string>();
  const parts = canvasParts(example);
  const totals = new Map<string, number>();
  for (const c of parts) totals.set(partName(c), (totals.get(partName(c)) ?? 0) + 1);
  const seen = new Map<string, number>();
  for (const c of parts) {
    const name = partName(c);
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    names.set(c.id, (totals.get(name) ?? 0) > 1 ? `${name} ${n}` : name);
  }
  // Board ids as the loader assigns them: the kind, then kind-2, kind-3.
  const kindCount = new Map<string, number>();
  for (const b of example.boards ?? []) {
    const n = (kindCount.get(b.boardKind) ?? 0) + 1;
    kindCount.set(b.boardKind, n);
    names.set(n === 1 ? b.boardKind : `${b.boardKind}-${n}`, boardKindLabel(b.boardKind) + (n === 1 ? '' : ` ${n}`));
  }
  const board = exampleBoardLabel(example);
  // A single-board example may call its board by any board id (the loader puts
  // the live one in its place), so an id that is no part is the board.
  const end = (e: { componentId: string; pinName: string }): ExampleWireEnd => ({
    part: names.get(e.componentId) ?? (board || readable(e.componentId)),
    pin: e.pinName,
  });
  return (example.wires ?? []).map((w) => ({ from: end(w.start), to: end(w.end) }));
}

export interface ExampleFile {
  name: string;
  content: string;
  /** The board it belongs to, named only when the example has more than one. */
  board?: string;
}

/** The example's source files as the editor opens them, the main one of each board first. */
export function exampleFiles(example: ExampleProject): ExampleFile[] {
  const named = (files: ExampleFile[]) => files.filter((f) => f.content.trim() !== '');
  if (example.boards?.length) {
    const several = example.boards.length > 1;
    return named(
      example.boards.flatMap((b) => {
        const board = several ? boardKindLabel(b.boardKind) : undefined;
        if (b.files?.length) return b.files.map((f) => ({ ...f, board }));
        if (b.vfsFiles) return Object.entries(b.vfsFiles).map(([name, content]) => ({ name, content, board }));
        return b.code ? [{ name: 'sketch.ino', content: b.code, board }] : [];
      }),
    );
  }
  if (example.files?.length) return named(example.files.map((f) => ({ ...f })));
  const name =
    example.languageMode === 'micropython' ? 'main.py' : example.languageMode === 'espidf' ? 'main.c' : 'sketch.ino';
  // A bare circuit carries a placeholder sketch that no board runs.
  return exampleIsBoardless(example) ? [] : named([{ name, content: example.code ?? '' }]);
}

/**
 * Where to go next from an example: up to `max` others, the ones on the same
 * board and about the same subject first, then the rest of that board, then
 * the subject on other boards. Taken in gallery order starting after this one
 * and going round, so the links spread instead of all pointing at the same
 * first ones; the next in the gallery is always there, so every example is
 * linked from at least one other.
 */
export function relatedExamples(example: ExampleProject, pool: ExampleProject[], max = 6): ExampleProject[] {
  const boardOf = (e: ExampleProject): string => exampleBoardKinds(e)[0] ?? '';
  const board = boardOf(example);
  const at = pool.findIndex((e) => e.id === example.id);
  const ring = [...pool.slice(at + 1), ...pool.slice(0, Math.max(at, 0))].filter((e) => e.id !== example.id);
  const sameBoard = ring.filter((e) => boardOf(e) === board);
  const ordered = [
    ...sameBoard.filter((e) => e.category === example.category),
    ...sameBoard.filter((e) => e.category !== example.category),
    ...ring.filter((e) => boardOf(e) !== board && e.category === example.category),
  ];
  const picked = ordered.slice(0, max);
  if (ring.length > 0 && !picked.includes(ring[0])) picked.splice(max - 1, 1, ring[0]);
  return picked;
}
