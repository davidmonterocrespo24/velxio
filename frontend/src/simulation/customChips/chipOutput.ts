/**
 * What a custom chip says while it runs, in the Output panel (velxio-prod #506).
 *
 * A chip's vx_log and printf lines, a chip that did not start, and an error in
 * one of its callbacks went only to the browser's developer console, which a
 * student does not open: a chip that did nothing gave no reason, and the
 * printf added to find out never showed. They now go to the Output panel,
 * under the chip's own group (the target its compile lines use, so a chip's
 * build and its run read together), from a chip in this tab and from a chip
 * in the ESP32 worker alike. The browser console keeps its lines.
 *
 * Lines are gathered and written at most every FLUSH_MS, each chip's after
 * its own last line (the panel groups consecutive lines by target), and the
 * panel keeps the last MAX_CHIP_LINES lines of each chip, its errors aside: a
 * chip that prints in a fast timer cannot grow the panel without end. Each
 * error is written once per run of the chip, the first MAX_CHIP_ERRORS of
 * them.
 */
import { useCompileLogsStore } from '../../store/useCompileLogsStore';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import type { CompilationLog, CompileTarget } from '../../utils/compilationLogger';
import { CUSTOM_CHIP_ID } from './chipBackedParts';

/** The lines of one chip the panel keeps, errors aside. */
export const MAX_CHIP_LINES = 200;
/** The distinct errors of one chip the panel shows in a run (the worker sends
 *  no more than as many, wasm_chip_runtime._CHIP_ERRORS_PER_RUN). */
export const MAX_CHIP_ERRORS = 20;
const MORE_ERRORS = `The chip has more errors than these ${MAX_CHIP_ERRORS}; the rest are not shown until it runs again.`;
const FLUSH_MS = 100;

/** Fired on window when a chip did not start, so its part can mark it. */
export const CHIP_FAULT_EVENT = 'velxio-chip-fault';
export interface ChipFaultDetail {
  componentId: string;
  message: string;
}

export type ChipOutputKind = 'log' | 'warning' | 'error';

const pending: CompilationLog[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
/** The errors written for each chip in its current run. */
const written = new Map<string, Set<string>>();

/** The chip's group in the panel, or null for a part that is not a custom
 *  chip (a catalogue part runs a chip model too; its lines are not the
 *  student's). */
function chipTarget(componentId: string): CompileTarget | null {
  const c = useSimulatorStore.getState().components.find((x) => x.id === componentId);
  if (!c || c.metadataId !== CUSTOM_CHIP_ID) return null;
  const label = String(((c.properties ?? {}) as Record<string, unknown>).chipName ?? 'custom chip');
  return { id: componentId, label, kind: 'chip' };
}

/** Drops the oldest run lines of each chip past MAX_CHIP_LINES, errors aside. */
function trim(logs: CompilationLog[]): CompilationLog[] {
  const counted = new Map<string, number>();
  const kept: CompilationLog[] = [];
  let dropped = false;
  for (let i = logs.length - 1; i >= 0; i--) {
    const l = logs[i];
    if (l.run && l.type !== 'error' && l.target) {
      const n = (counted.get(l.target.id) ?? 0) + 1;
      counted.set(l.target.id, n);
      if (n > MAX_CHIP_LINES) {
        dropped = true;
        continue;
      }
    }
    kept.push(l);
  }
  return dropped ? kept.reverse() : logs;
}

/** Puts each chip's new lines after its own last line, so its build and its
 *  run read as one group: the panel groups consecutive lines by target, and
 *  two chips that print at once would cut each other's group into pieces. A
 *  chip with no line yet starts its group at the end. */
function place(prev: CompilationLog[], batch: CompilationLog[]): CompilationLog[] {
  const out = [...prev];
  const byChip = new Map<string, CompilationLog[]>();
  for (const l of batch) {
    const id = l.target?.id ?? '';
    const lines = byChip.get(id);
    if (lines) lines.push(l);
    else byChip.set(id, [l]);
  }
  for (const [id, lines] of byChip) {
    let last = out.length - 1;
    while (last >= 0 && out[last].target?.id !== id) last--;
    if (last < 0) out.push(...lines);
    else out.splice(last + 1, 0, ...lines);
  }
  return out;
}

/** Writes what has been gathered. Runs on its own every FLUSH_MS. */
export function flushChipOutput(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pending.length === 0) return;
  const batch = pending.splice(0);
  useCompileLogsStore.getState().setLogs((prev) => trim(place(prev, batch)));
}

/** What the chip said: each line of `text` under its group, an error once
 *  per run. Nothing for a part that is not a custom chip. */
export function reportChipOutput(componentId: string, kind: ChipOutputKind, text: string): void {
  const target = chipTarget(componentId);
  if (!target) return;
  const lines = text.replace(/\r/g, '').split('\n').filter((l) => l.length > 0);
  if (lines.length === 0) return;
  let type: CompilationLog['type'] = kind === 'log' ? 'info' : kind;
  if (kind === 'error') {
    const message = lines.join(' ');
    const seen = written.get(componentId) ?? new Set<string>();
    written.set(componentId, seen);
    if (seen.has(message)) return;
    if (seen.size >= MAX_CHIP_ERRORS) {
      // Said once, after the last error shown.
      if (seen.has(MORE_ERRORS)) return;
      seen.add(MORE_ERRORS);
      lines.splice(0, lines.length, MORE_ERRORS);
      type = 'warning';
    } else {
      seen.add(message);
      lines.splice(0, lines.length, message);
    }
  }
  for (const message of lines) {
    pending.push({ timestamp: new Date(), type, message, target, run: true });
  }
  if (flushTimer === null) flushTimer = setTimeout(flushChipOutput, FLUSH_MS);
}

/** A new run of the chip: its errors are written again. */
export function chipRunStarted(componentId: string): void {
  written.delete(componentId);
}

/**
 * A WebAssembly trap in the chip's C terms, from the words of the engine that
 * ran it: V8's for a chip in this tab, wasmtime's for a chip in the ESP32
 * worker. Each pair is what the two engines say for the same trap (Node 22's
 * V8 and wasmtime-py, run on the same module), so a chip says the same thing
 * on every board.
 */
const TRAPS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /wasm `unreachable` instruction executed|^unreachable$/,
    'it reached an unreachable instruction (a failed assert, abort(), or a function that ended without returning its value)',
  ],
  [
    /out of bounds memory access|memory access out of bounds/,
    'it read or wrote outside its memory (a bad pointer, or an index past the end of an array)',
  ],
  [/integer divide by zero|^divide by zero$|^remainder by zero$/, 'it divided an integer by zero'],
  [
    /integer overflow|^divide result unrepresentable$/,
    'an integer division overflowed (the most negative int divided by -1)',
  ],
  [
    /invalid conversion to integer|^float unrepresentable in integer range$/,
    'it converted a float that is not a number, or too large, to an integer',
  ],
  [
    /call stack exhausted|^Maximum call stack size exceeded$/,
    'it ran out of stack (a recursion that does not end, or a very large local array)',
  ],
  [
    /uninitialized element|indirect call type mismatch|out of bounds table access|^null function or function signature mismatch$|^table index is out of bounds$/,
    'it called a function pointer that is not set, or not of its type',
  ],
];

/** The named WebAssembly frames of a trap, innermost first: V8's stack ("at
 *  tick (wasm://wasm/...)", up to the first frame that is not WebAssembly)
 *  or wasmtime's backtrace ("0: 0x38 - chip.wasm!tick"). A chip the app
 *  compiles keeps its function names; a frame without one is skipped. */
function trapFrames(stack: string): string[] {
  const lines = stack.split('\n').map((l) => l.trim());
  const names: string[] = [];
  const first = lines.findIndex((l) => l.startsWith('at '));
  if (first >= 0) {
    for (const l of lines.slice(first)) {
      if (!l.startsWith('at ') || !l.includes('wasm://wasm/')) break;
      const m = /^at (.+) \(wasm:\/\/wasm\/[^)]*\)$/.exec(l);
      if (m) names.push(m[1]);
    }
    return names;
  }
  const from = lines.findIndex((l) => l.endsWith('wasm backtrace:'));
  if (from < 0) return names;
  for (const l of lines.slice(from + 1)) {
    const m = /^\d+:\s+(?:0x[0-9a-f]+ - )?[^!]*!(.+)$/.exec(l);
    if (!m) break;
    if (!m[1].startsWith('<')) names.push(m[1]);
  }
  return names;
}

/** Where in the chip's code a trap stopped: its first frame that is the
 *  chip's own, and the one that called it. abort() and the names C reserves
 *  for the library (a leading "__", C11 7.1.3) are never the chip's: a
 *  failed assert stops in abort(), called from __assert_fail(), called from
 *  the function that asserted. */
function trapPlace(stack: string): string | null {
  const own = trapFrames(stack).filter((n) => n !== 'abort' && !n.startsWith('__'));
  if (own.length === 0) return null;
  const call = (n: string) => (n.includes('(') ? n : `${n}()`);
  return own.length > 1 ? `in ${call(own[0])}, called from ${call(own[1])}` : `in ${call(own[0])}`;
}

/**
 * What went wrong, for the panel: a trap in the chip's C terms, with where in
 * its code it stopped, or the error's own words (wasmtime's trap cause
 * without its backtrace, or the first line).
 */
export function chipErrorText(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  const stack = e instanceof Error ? (e.stack ?? '') : message;
  const meaning = TRAPS.find(([words]) => words.test(message.trim()))?.[1];
  let what = meaning;
  if (!what) {
    const cause = /wasm trap: ([^\n]+)/.exec(message);
    what = cause
      ? cause[1].trim()
      : (message.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? message);
  }
  const place = trapPlace(stack);
  return place ? `${what}, ${place}` : what;
}

/** The sentence for a chip that did not start. */
export function chipStartFailureSentence(reason: string): string {
  return `The chip did not start: ${reason.replace(/\s+$/, '')}`;
}

/** The chip did not start: said under its group, and its part is marked.
 *  It runs in the host's own error path, so it never throws: a test bench
 *  may stand a window in that cannot dispatch. */
export function reportChipStartFailure(componentId: string, reason: string): void {
  if (!chipTarget(componentId)) return;
  const message = chipStartFailureSentence(reason);
  reportChipOutput(componentId, 'error', message);
  flushChipOutput();
  const w = typeof window === 'undefined' ? undefined : window;
  if (typeof w?.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return;
  w.dispatchEvent(new CustomEvent<ChipFaultDetail>(CHIP_FAULT_EVENT, { detail: { componentId, message } }));
}

/** Where a chip's code ran when it failed, in a student's words. The tab's
 *  callback kinds and the worker's call sites (wasm_chip_runtime.py). */
const WHERE: Record<string, string> = {
  timer: 'a timer callback',
  pin_watch: 'a pin watch callback',
  i2c: 'an I2C callback',
  uart_rx: 'its UART receive callback',
  uart_write_done: 'its UART write-done callback',
  spi_done: 'its SPI done callback',
  spi_exchange: 'its SPI byte callback (on_exchange)',
  set_key: 'its set_key export',
  indirect_call: 'one of its callbacks',
  pin_register_init: 'vx_pin_register',
  pin_write: 'vx_pin_write',
  net_write: 'vx_pin_write on a chip-to-chip net',
  pin_release: 'releasing a pin',
  uart_write: 'vx_uart_write',
  timer_start: 'vx_timer_start',
  spi_start: 'vx_spi_start',
};

/** The sentence for an error in a chip's code while it runs. The chip goes
 *  on, as it did before this was said. */
export function chipRunErrorSentence(where: string, error: string): string {
  const place = WHERE[where] ?? (where ? where.replace(/_/g, ' ') : 'its code');
  return `The chip failed in ${place}: ${error.replace(/[\s.]+$/, '')}. It goes on running, so what it does next may be wrong.`;
}

/** An event the ESP32 worker sent about one of its chips (chip_log,
 *  chip_warning, chip_error), as the tab's own chips say it. */
export function relayWorkerChipEvent(componentId: string, type: string, data: Record<string, unknown>): void {
  if (type === 'chip_log') {
    reportChipOutput(componentId, 'log', String(data.text ?? ''));
  } else if (type === 'chip_warning') {
    reportChipOutput(componentId, 'warning', String(data.text ?? data.error ?? ''));
  } else if (type === 'chip_error') {
    const error = chipErrorText(String(data.error ?? data.text ?? ''));
    if (data.where === 'load') reportChipStartFailure(componentId, error);
    else reportChipOutput(componentId, 'error', chipRunErrorSentence(String(data.where ?? ''), error));
  }
}
