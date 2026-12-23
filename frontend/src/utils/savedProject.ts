/**
 * Reads a saved project that is not written our way.
 *
 * The editor is not the only one that saves: any program can, through the API,
 * and some wrote their parts the way a Wokwi diagram has them, with a `type`
 * where ours have a `metadataId` and the board among the parts. One such part
 * took the whole page with it (velxio/velxio-prod#630). Here they become what
 * the Wokwi import makes of them, in the place they were saved.
 */
import { CHIP_GROUP_PREFIX } from '../store/useEditorStore';
import type { BoardInstance, BoardKind } from '../types/board';
import type { Wire, WireEndpoint } from '../types/wire';
import {
  colorToHex,
  normalizePinName,
  resolveBoardPin,
  translatePart,
  wokwiTypeToBoardKind,
  wokwiTypeToMetadataId,
  type VelxioComponent,
} from './wokwiZip';

interface SavedProject {
  boards: BoardInstance[];
  components: VelxioComponent[];
  wires: Wire[];
  fileGroups: Record<string, { name: string; content: string }[]>;
}

/** A part as a save may hold it: ours, Wokwi's, or neither. */
type SavedPart = Partial<VelxioComponent> & {
  type?: string;
  left?: number;
  top?: number;
  rotate?: number;
  attrs?: Record<string, unknown>;
};

/** A wire as a save may hold it: ours, or `{ s: ['uno', '13'], e: ['led1', 'A'], c: 'red', wp: [] }`. */
type SavedEnd = WireEndpoint | [string, string] | undefined;
type SavedWire = Partial<Wire> & { s?: SavedEnd; e?: SavedEnd; c?: string; wp?: Wire['waypoints'] };

const isName = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isOurEnd = (e: SavedEnd): e is WireEndpoint =>
  typeof e === 'object' && e !== null && 'componentId' in e;

const isOurBoard = (b: BoardInstance | null): boolean => isName(b?.boardKind);
const isOurPart = (p: SavedPart | null): p is VelxioComponent =>
  isName(p?.metadataId) && typeof p.properties === 'object' && p.properties !== null;
const isOurWire = (w: SavedWire | null): w is Wire => isOurEnd(w?.start) && isOurEnd(w?.end);

/**
 * The project in our format. One that already is comes back as it was handed
 * in, the same object: opening it must not change a byte of what is saved.
 *
 * A board among the parts goes to the boards when the project has none of that
 * kind, and is dropped when it has; its wires follow it either way. A part
 * with no name at all, ours or Wokwi's, is left out with its wires: it would
 * be on the canvas, drawn as nothing, and in every save after. A name we do
 * not know is kept, as the import keeps it: a part can still be on its way
 * from an overlay when a project opens. So is a wire that names a part or a
 * board that is not there: it attaches when that board is added.
 */
export function toOurFormat<T extends SavedProject>(saved: T): T {
  if (
    saved.boards.every(isOurBoard) &&
    saved.components.every(isOurPart) &&
    saved.wires.every(isOurWire)
  ) {
    return saved;
  }

  const boards = saved.boards.filter(isOurBoard);
  let { fileGroups } = saved;
  const components: VelxioComponent[] = [];
  /** By the id its wires name it with: its id on the canvas and the names of its pins. Null: left out. */
  const ends = new Map<string, { id: string; pin: (name: string) => string } | null>();

  (saved.components as Array<SavedPart | null>).forEach((p, i) => {
    if (isOurPart(p)) {
      components.push(p);
      return;
    }
    const ours = isName(p?.metadataId) ? p.metadataId : '';
    const type = !ours && isName(p?.type) ? p.type : '';
    // Wokwi's own first: what passed through a tool of ours may have x and y as well, at 0.
    const x = Number(p?.left ?? p?.x) || 0;
    const y = Number(p?.top ?? p?.y) || 0;

    const kind = wokwiTypeToBoardKind(type);
    if (kind) {
      let board = boards.find((b) => b.boardKind === kind);
      if (!board) {
        // With no board, the sketch was saved under another name than this one's.
        const group = `group-${kind}`;
        const sketch = Object.keys(fileGroups).find((g) => !g.startsWith(CHIP_GROUP_PREFIX));
        if (boards.length === 0 && sketch && !fileGroups[group]) {
          fileGroups = { ...fileGroups, [group]: fileGroups[sketch] };
        }
        board = { id: kind, boardKind: kind as BoardKind, x, y } as BoardInstance;
        boards.push(board);
      }
      ends.set(String(p?.id), { id: board.id, pin: (name) => resolveBoardPin(kind, name) });
      return;
    }

    const attrs: Record<string, unknown> = { ...p?.properties, ...p?.attrs };
    const translated = type ? translatePart(type, attrs) : null;
    const metadataId = ours || translated?.metadataId || wokwiTypeToMetadataId(type);
    if (!metadataId) {
      ends.set(String(p?.id), null);
      return;
    }
    const id = String(p?.id ?? `${metadataId}-${i + 1}`);
    const rotation = Number(p?.rotate ?? attrs.rotation) || 0;
    components.push({
      id,
      metadataId,
      x,
      y,
      properties: { ...(translated?.properties ?? attrs), ...(rotation ? { rotation } : {}) },
    });
    ends.set(id, { id, pin: translated?.pin ?? ((name) => normalizePinName(metadataId, name)) });
  });

  /** An end of a wire as the canvas has it, or null: it says nothing, or names a part that was left out. */
  const readEnd = (e: SavedEnd): WireEndpoint | null => {
    const at = Array.isArray(e)
      ? { componentId: String(e[0]), pinName: String(e[1]), x: 0, y: 0 }
      : e;
    if (!isOurEnd(at)) return null;
    const part = ends.get(String(at.componentId));
    if (part === null) return null;
    return part ? { ...at, componentId: part.id, pinName: part.pin(at.pinName) } : at;
  };
  const wires = (saved.wires as Array<SavedWire | null>).flatMap((w, i): Wire[] => {
    const start = readEnd(w?.start ?? w?.s);
    const end = readEnd(w?.end ?? w?.e);
    if (!w || !start || !end) return [];
    if (isOurWire(w)) return [{ ...w, start, end }];
    // Wokwi has directions here ("v10"), not points.
    const points = Array.isArray(w.wp) ? w.wp.filter((q) => isFinite(q?.x) && isFinite(q?.y)) : [];
    const color = colorToHex(String(w.c ?? w.color ?? ''));
    return [{ id: w.id ?? `wire-${i + 1}`, start, end, waypoints: points, color }];
  });

  return { ...saved, boards, components, wires, fileGroups };
}
