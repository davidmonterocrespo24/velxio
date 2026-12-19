/**
 * The digital gate engine replayed over a dump of canvases.
 *
 * A change to the engine is measured on circuits that exist, not only on the
 * ones a test draws. This reads a dump (a JSON list of
 * `{ id, boards, components, wires }`, each of the three a list or its JSON
 * text), builds every canvas the engine takes the way the controller builds
 * it, works its switches and contacts one after the other, and writes what
 * every wired pin, LED and display shows after each move.
 *
 * Run it on the tree before a change and on the tree after, and compare the
 * two files (a canvas that changes hands shows as `owner`):
 *
 *   ENGINE_REPLAY_IN=<dump.json> ENGINE_REPLAY_OUT=<out.json> \
 *     npx vitest run src/__tests__/engine-replay.test.ts
 *
 * Without ENGINE_REPLAY_IN it does nothing. The dump stays where it is: this
 * writes levels by part id, never a project's content.
 */
import { it, expect, vi } from 'vitest';
import fs from 'node:fs';
import { resetBusNets } from '../simulation/customChips/busNets';
import * as engine from '../simulation/digital/digitalGateEngine';

type End = { componentId: string; pinName: string };
type Part = { id: string; metadataId: string; properties?: Record<string, unknown> };
type Wire = { start: End; end: End };

/** A network of either tree: the newer members are asked for, not assumed. */
type Net = engine.DigitalNetwork & {
  setContacts?: (id: string, closed: readonly boolean[]) => void;
  sevenSegmentIds?: string[];
  readSevenSegment?: (id: string) => number[];
  segmentDuty?: (id: string) => number[];
};

const list = <T,>(v: unknown): T[] => {
  let x = v;
  if (typeof x === 'string') {
    try {
      x = JSON.parse(x);
    } catch {
      return [];
    }
  }
  return Array.isArray(x) ? (x.filter((e) => e && typeof e === 'object') as T[]) : [];
};
const kind = (c: Part): string => String(c.metadataId ?? '').replace(/^(velxio|wokwi)-/, '');
const flag = (v: unknown): boolean => v === true || v === 1 || v === '1' || v === 'true';

const IN = process.env.ENGINE_REPLAY_IN;

it.skipIf(!IN)('replays the engine over the dump', { timeout: 3_600_000 }, () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const saved = JSON.parse(fs.readFileSync(IN!, 'utf8')) as Array<Record<string, unknown>>;
  const out: Array<Record<string, unknown>> = [];

  for (const p of saved) {
    const components = list<Part>(p.components).map((c) => ({ ...c, properties: c.properties ?? {} }));
    const wires = list<Wire>(p.wires).filter((w) => w.start?.componentId && w.end?.componentId);
    const boards = list<{ id: string }>(p.boards);
    const boardless = boards.length === 0;
    const rec: Record<string, unknown> = { id: p.id, board: !boardless, parts: components.length };
    let takes = false;
    try {
      takes = engine.digitalGatesEnabled() && engine.isAllDigital(components as never[], boardless);
    } catch (e) {
      rec.error = `isAllDigital: ${String(e).slice(0, 160)}`;
    }
    rec.owner = takes ? 'engine' : 'solve';
    if (!takes) {
      out.push(rec);
      continue;
    }

    warn.mockClear();
    resetBusNets();
    let net: Net;
    try {
      // As the controller builds it: with a board on the canvas the newer
      // engine is told so (the older one takes no fourth argument).
      net = (engine.buildDigitalNetwork as (...a: unknown[]) => Net)(components, wires, undefined, {
        ledsByAnodeAlone: !boardless,
      });
    } catch (e) {
      rec.error = `build: ${String(e).slice(0, 200)}`;
      out.push(rec);
      continue;
    }
    rec.ok = net.ok;
    if (!net.ok) {
      out.push(rec);
      continue;
    }

    // Every pin a wire ends on, once.
    const pins = new Map<string, End>();
    const here = new Set(components.map((c) => c.id));
    for (const w of wires) {
      for (const e of [w.start, w.end]) {
        if (here.has(e.componentId)) pins.set(`${e.componentId}:${e.pinName}`, e);
      }
    }
    const pinKeys = [...pins.keys()].sort();
    const displays = net.sevenSegmentIds ?? [];
    const moves: string[] = [];
    const levels: Record<string, string> = Object.fromEntries(pinKeys.map((k) => [k, '']));
    const leds: Record<string, string[]> = Object.fromEntries(net.ledIds.map((id) => [id, []]));
    const segs: Record<string, string[]> = Object.fromEntries(displays.map((id) => [id, []]));
    let clock = 0;
    const look = (move: string) => {
      moves.push(move);
      if (net.hasClocks) {
        // A quarter of a second of the clocks after each move.
        clock += 0.25;
        net.advance(clock);
      }
      for (const k of pinKeys) {
        const e = pins.get(k)!;
        const n = net.netOf(e.componentId, e.pinName);
        levels[k] += n === undefined ? '-' : String(net.readNet(n));
      }
      for (const id of net.ledIds) {
        leds[id]!.push(net.hasClocks ? net.ledDuty(id).toFixed(3) : String(net.readLed(id)));
      }
      for (const id of displays) {
        const now = net.hasClocks && net.segmentDuty ? net.segmentDuty(id).map((d) => d.toFixed(2)) : net.readSevenSegment!(id);
        segs[id]!.push(now.join(net.hasClocks ? ',' : ''));
      }
    };

    try {
      look('power-up');
      const switches = components.filter((c) => kind(c) === 'slide-switch').sort((a, b) => a.id.localeCompare(b.id));
      const at = new Map(switches.map((c) => [c.id, Number(c.properties?.value) === 1 ? 1 : 0] as [string, 0 | 1]));
      // Every switch thrown over, one after the other, then back in the same order.
      for (let pass = 0; pass < 2; pass++) {
        for (const c of switches) {
          const next = at.get(c.id) === 1 ? 0 : 1;
          at.set(c.id, next);
          net.setSwitch(c.id, next);
          look(`${c.id}=${next}`);
        }
      }
      if (net.setContacts) {
        const buttons = components
          .filter((c) => kind(c) === 'pushbutton' || kind(c) === 'pushbutton-6mm')
          .sort((a, b) => a.id.localeCompare(b.id));
        for (const c of buttons) {
          const was = flag(c.properties?.pressed);
          net.setContacts(c.id, [!was]);
          look(`${c.id} ${was ? 'released' : 'pressed'}`);
          net.setContacts(c.id, [was]);
          look(`${c.id} ${was ? 'pressed' : 'released'}`);
        }
        const dips = components.filter((c) => kind(c) === 'dip-switch-8').sort((a, b) => a.id.localeCompare(b.id));
        for (const c of dips) {
          const raw = c.properties?.values;
          const start = Array.from({ length: 8 }, (_, i) =>
            Array.isArray(raw) ? flag(raw[i]) : typeof raw === 'string' ? flag(raw.split(/[,\s]+/)[i]) : false,
          );
          const now = [...start];
          for (let pass = 0; pass < 2; pass++) {
            for (let i = 0; i < 8; i++) {
              now[i] = !now[i];
              net.setContacts(c.id, now);
              look(`${c.id}.${i + 1}=${now[i] ? 1 : 0}`);
            }
          }
        }
      }
    } catch (e) {
      rec.error = `moves: ${String(e).slice(0, 200)}`;
    }
    rec.clocks = net.hasClocks;
    rec.moves = moves;
    rec.levels = levels;
    rec.leds = Object.fromEntries(Object.entries(leds).map(([id, v]) => [id, v.join(net.hasClocks ? ' ' : '')]));
    rec.segs = segs;
    rec.warnings = warn.mock.calls.length;
    out.push(rec);
  }

  fs.writeFileSync(process.env.ENGINE_REPLAY_OUT ?? 'engine-replay.json', JSON.stringify(out));
  expect(out.length).toBe(saved.length);
});
