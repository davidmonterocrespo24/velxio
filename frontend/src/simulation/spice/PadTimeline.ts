/**
 * PadTimeline — the levels every MCU pad of the deck held, in order and in
 * time, between two publishes of the circuit solve.
 *
 * The solver answers one state of the pads at a time and costs milliseconds
 * per answer; the pads change state at MCU speed. What a person sees on the
 * canvas, and what a meter or a coil integrates, is not the state at the
 * instant a solve happened to land but the time-weighted mix of every state
 * the circuit went through. So the service no longer chases edges: it
 * records each one here with the time it happened, closes a window every
 * few tens of milliseconds, and publishes the states of that window with
 * the share of the window each one held. A 50 ms pulse is a state worth
 * 50 ms, whatever the solver was doing when it started; a software PWM at
 * 30 % is a state worth 30 % of every window; a multiplexed display is its
 * handful of states, each a quarter of the time.
 *
 * Time. Every engine is paced to the wall clock, and an edge's arrival time
 * is a fair proxy for when the guest made it, except inside one burst of
 * execution: the AVR runs a frame's worth of guest time in one synchronous
 * call, so a burst's edges all arrive within a few milliseconds of wall time
 * while spanning sixteen of guest time. An edge may therefore carry the
 * guest clock of its board as well (`guestMs`, from the engine's own
 * cycle counter), and `close` places the edges of one burst by their guest
 * distances, anchored on the burst's last edge. The edges of one batch
 * (edgeBatch.ts) are one burst however long the page took over them. Engines
 * without a guest clock degrade to arrival time, which is exact to a frame.
 *
 * Bound. A pad toggled by a bit-banged bus can make tens of thousands of
 * edges per window; past MAX_EDGES_PER_WINDOW the timeline keeps only the
 * latest level per pad (last state wins for the rest of the window), which
 * is what the whole layer did for every edge before this file existed.
 *
 * An analog output (a DAC) has not two levels but any number of them: a sine
 * at 44.1 kHz is 1455 states of a window, each a moment long, and the few
 * that get solved would say nothing of the rest. So the levels of a pad that
 * had more than ANALOG_LEVELS of them in a window are sorted into that many
 * bands of voltage, and each is taken at the mean of its band: the window's
 * mean is then the output's, and an LED on it, which takes current only above
 * its forward voltage, gets that of the bands above it. The state the window
 * ends on is the pads as they are, for what samples the circuit, as the ADC
 * of another board does.
 *
 * Such a window also goes by the board's own clock where it has one. Between
 * two bursts, and from the last one to the close, the guest has not run, and
 * the sample it happened to stop at would take that time from all the others.
 * For the same reason all of a burst counts there that arrives just after the
 * window began.
 */

export interface PadEdge {
  /** Index of the pad in the deck's pad source list. */
  index: number;
  volts: number;
  /** performance.now() when the edge reached the service. */
  wallMs: number;
  /** The board's own clock at the edge, when the engine has one. */
  guestMs: number | null;
  board: string;
  /** The pad is an analog output: `volts` is any voltage, and there may be no end of them. */
  analog?: boolean;
  /** The batch that brought it, with its board's clock (edgeBatch.ts); 0 or absent: it came by itself. */
  batch?: number;
}

export interface WindowState {
  key: string;
  levels: number[];
  /** How long the pads held this state inside the window. */
  ms: number;
}

export interface WindowResult {
  startMs: number;
  endMs: number;
  /** Every state that held for a positive time, plus `latest`. */
  states: WindowState[];
  /** The state the pads hold at `endMs`. Also listed in `states`. */
  latest: WindowState;
  /** True when more edges arrived than the timeline keeps; see the header. */
  overflowed: boolean;
  edges: number;
}

export const MAX_EDGES_PER_WINDOW = 4096;

/** The levels of an analog pad that a window tells apart. */
export const ANALOG_LEVELS = 4;

/** How fine the mean of a band is, in parts of what the pad moved over: a wave that goes on gives the same few states. */
const BAND_STEPS = 256;

/** An edge with its time on the window's axis. */
interface PlacedEdge {
  edge: PadEdge;
  t: number;
}

/** Two edges of one board closer than this in wall time belong to one burst. */
const BURST_GAP_MS = 6;

const sameBatch = (a: PadEdge, b: PadEdge): boolean => !!b.batch && b.batch === a.batch;

export function stateKey(levels: readonly number[]): string {
  return levels.join(',');
}

export class PadTimeline {
  private readonly levels: number[];
  private startLevels: number[];
  private startMs: number;
  private edges: PadEdge[] = [];
  private overflow = false;
  /** The last edge before this window: where its board's clock was. */
  private before: PadEdge | null = null;

  constructor(levels: readonly number[], startMs: number) {
    this.levels = levels.slice();
    this.startLevels = levels.slice();
    this.startMs = startMs;
  }

  /** The levels the pads hold now, after every recorded edge. */
  current(): number[] {
    return this.levels.slice();
  }

  currentKey(): string {
    return stateKey(this.levels);
  }

  /** Edges recorded since the last close. */
  pending(): number {
    return this.edges.length;
  }

  record(edge: PadEdge): void {
    this.levels[edge.index] = edge.volts;
    if (this.edges.length >= MAX_EDGES_PER_WINDOW) {
      this.overflow = true;
      return;
    }
    this.edges.push(edge);
  }

  /**
   * Start the open window at `startMs` instead of the last close. For the
   * first edge after a window that closed on one state: since that close the
   * pads held that state, the canvas shows it on its own, and that time
   * belongs to no window. Counted, it made the window the edge opens mostly
   * the state before the edge (a second of it after a Blink's delay(1000)):
   * every LED and meter fell back to its old reading for one window after
   * each toggle (velxio/velxio-prod#152). A no-op once the window holds an
   * edge, or for a time before the window's start.
   */
  restartAt(startMs: number): void {
    if (this.edges.length > 0 || this.overflow || !(startMs > this.startMs)) return;
    this.startMs = startMs;
  }

  /**
   * Integrate the window that ends now and start the next one.
   */
  close(endMs: number): WindowResult {
    const startMs = this.startMs;
    const waves = analogWaves(this.edges, this.startLevels);
    const placed = placeEdges(this.edges, waves.size > 0 ? -Infinity : startMs, endMs);
    const held = heldFor(placed, startMs, endMs, waves.size > 0, this.before);
    const bands = waves.size > 0 ? analogBands(placed, held, this.startLevels, waves) : null;
    const shown = (index: number, volts: number): number => bands?.get(index)?.(volts) ?? volts;
    const states = new Map<string, WindowState>();
    const levels = this.startLevels.map((volts, index) => shown(index, volts));
    const now = this.current();
    let key = stateKey(levels);
    const add = (ms: number) => {
      if (ms <= 0) return;
      const s = states.get(key);
      if (s) s.ms += ms;
      else states.set(key, { key, levels: levels.slice(), ms });
    };
    placed.forEach(({ edge }, i) => {
      add(held[i]!);
      const volts = shown(edge.index, edge.volts);
      if (levels[edge.index] !== volts) {
        levels[edge.index] = volts;
        key = stateKey(levels);
      }
    });
    if (this.overflow) {
      // What came after the kept edges is unknown; the time left in the
      // window goes to the level the pads hold now.
      for (let i = 0; i < levels.length; i++) levels[i] = now[i]!;
      key = stateKey(levels);
    }
    add(held[placed.length]!);
    const latestKey = stateKey(now);
    let latest = states.get(latestKey);
    if (!latest) {
      latest = { key: latestKey, levels: now, ms: 0 };
      states.set(latestKey, latest);
    }
    const result: WindowResult = {
      startMs,
      endMs,
      states: Array.from(states.values()),
      latest,
      overflowed: this.overflow,
      edges: this.edges.length,
    };
    this.startMs = endMs;
    this.startLevels = this.levels.slice();
    this.before = this.edges[this.edges.length - 1] ?? this.before;
    this.edges = [];
    this.overflow = false;
    return result;
  }
}

/** The analog pads that had more than ANALOG_LEVELS levels in the window. */
function analogWaves(edges: readonly PadEdge[], startLevels: readonly number[]): Set<number> {
  const levels = new Map<number, Set<number>>();
  for (const edge of edges) {
    if (!edge.analog) continue;
    let seen = levels.get(edge.index);
    if (!seen) levels.set(edge.index, (seen = new Set([startLevels[edge.index]!])));
    if (seen.size <= ANALOG_LEVELS) seen.add(edge.volts);
  }
  const waves = new Set<number>();
  for (const [index, seen] of levels) if (seen.size > ANALOG_LEVELS) waves.add(index);
  return waves;
}

/**
 * How long the pads were as they were before each placed edge, and, last, after
 * all of them. In a window with a wave the time a board's clock stood still is
 * nobody's, and the rest makes up the window.
 */
function heldFor(
  placed: readonly PlacedEdge[],
  startMs: number,
  endMs: number,
  wave: boolean,
  before: PadEdge | null,
): number[] {
  const held: number[] = [];
  let cursor = Math.min(startMs, placed[0]?.t ?? startMs);
  let last = before;
  for (const { edge, t } of placed) {
    let ms = t - cursor;
    if (
      wave &&
      last &&
      last.board === edge.board &&
      last.guestMs !== null &&
      edge.guestMs !== null
    ) {
      ms = Math.min(ms, Math.max(0, edge.guestMs - last.guestMs));
    }
    held.push(ms);
    cursor = t;
    last = edge;
  }
  const ran = wave ? held.reduce((sum, ms) => sum + ms, 0) : 0;
  if (ran > 0) {
    const scale = (endMs - startMs) / ran;
    for (let i = 0; i < held.length; i++) held[i]! *= scale;
  }
  held.push(ran > 0 ? 0 : endMs - cursor);
  return held;
}

/** What each of the `waves` shows for one of its levels: the mean of the band that level is in. */
function analogBands(
  placed: readonly PlacedEdge[],
  held: readonly number[],
  startLevels: readonly number[],
  waves: ReadonlySet<number>,
): Map<number, (volts: number) => number> {
  const shown = new Map<number, (volts: number) => number>();
  for (const index of waves) {
    /** How long the pad was at each of its levels. */
    const spent = new Map<number, number>();
    let volts = startLevels[index]!;
    let ms = 0;
    const leave = () => spent.set(volts, (spent.get(volts) ?? 0) + ms);
    placed.forEach(({ edge }, i) => {
      ms += held[i]!;
      if (edge.index !== index) return;
      leave();
      volts = edge.volts;
      ms = 0;
    });
    ms += held[placed.length]!;
    leave();

    let lo = Infinity;
    let hi = -Infinity;
    for (const level of spent.keys()) {
      lo = Math.min(lo, level);
      hi = Math.max(hi, level);
    }
    const bandOf = (level: number): number =>
      Math.max(
        0,
        Math.min(ANALOG_LEVELS - 1, Math.floor(((level - lo) / (hi - lo)) * ANALOG_LEVELS)),
      );
    const bandMs = new Array<number>(ANALOG_LEVELS).fill(0);
    const bandVoltMs = new Array<number>(ANALOG_LEVELS).fill(0);
    for (const [level, levelMs] of spent) {
      bandMs[bandOf(level)]! += levelMs;
      bandVoltMs[bandOf(level)]! += level * levelMs;
    }
    // On a grid the next window of the same wave has too, so that its states
    // are ones already solved.
    const grid = 2 ** Math.ceil(Math.log2((hi - lo) / BAND_STEPS));
    const means = bandMs.map((total, band) => {
      const mean =
        total > 0 ? bandVoltMs[band]! / total : lo + ((band + 0.5) / ANALOG_LEVELS) * (hi - lo);
      return Math.round(mean / grid) * grid;
    });
    shown.set(index, (level) => means[bandOf(level)]!);
  }
  return shown;
}

/**
 * Give every edge a time on the window's axis. Edges of one board that
 * arrived within BURST_GAP_MS of each other, or in one batch, and all carry a
 * guest clock are one burst: they are placed by their guest distance from the
 * burst's last edge, which is taken to have happened when it arrived.
 * Everything else is placed when it arrived. No time is before `fromMs` or
 * after `toMs`.
 */
function placeEdges(edges: readonly PadEdge[], fromMs: number, toMs: number): PlacedEdge[] {
  const out: PlacedEdge[] = [];
  let i = 0;
  while (i < edges.length) {
    // Collect one burst: same board, consecutive, close in wall time.
    let j = i + 1;
    const board = edges[i]!.board;
    while (
      j < edges.length &&
      edges[j]!.board === board &&
      (sameBatch(edges[j - 1]!, edges[j]!) || edges[j]!.wallMs - edges[j - 1]!.wallMs < BURST_GAP_MS)
    ) j++;
    const burst = edges.slice(i, j);
    const guestKnown = burst.every((e) => e.guestMs !== null && Number.isFinite(e.guestMs));
    if (guestKnown && burst.length > 1) {
      const last = burst[burst.length - 1]!;
      for (const edge of burst) {
        const back = last.guestMs! - edge.guestMs!;
        out.push({ edge, t: last.wallMs - (back > 0 ? back : 0) });
      }
    } else {
      for (const edge of burst) out.push({ edge, t: edge.wallMs });
    }
    i = j;
  }
  for (const p of out) p.t = Math.min(toMs, Math.max(fromMs, p.t));
  // Stable by time: a burst's back-dated edges keep their order.
  return out.map((p, n) => ({ ...p, n })).sort((a, b) => a.t - b.t || a.n - b.n);
}
