/**
 * What a custom chip says while it runs, in the Output panel (velxio-prod #506).
 *
 * A chip's vx_log and printf lines, a chip that did not start, and an error in
 * one of its callbacks went only to the browser's developer console, which a
 * student does not open: a chip that did nothing gave no reason, and the
 * printf added to find out never showed. They now go to the Output panel,
 * under the chip's own group (the target its compile lines use, so a chip's
 * build and its run read together), from a chip in this tab and from a chip
 * in a board's worker (ESP32, STM32) alike. The browser console keeps its
 * lines.
 *
 * Lines are gathered and written at most every FLUSH_MS, each chip's after
 * its own last line (the panel groups consecutive lines by target), and the
 * panel keeps the last MAX_CHIP_LINES lines of each chip, its errors aside: a
 * chip that prints in a fast timer cannot grow the panel without end. An
 * error is written when the panel does not show it already, up to
 * MAX_CHIP_ERRORS of them: one the student cleared comes back the next time
 * the chip says it. A chip that starts again (attached again, or its worker
 * starts a new run) leaves its earlier lines behind; its build stays.
 */
import { useCompileLogsStore } from '../../store/useCompileLogsStore';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import type { CompilationLog, CompileTarget } from '../../utils/compilationLogger';
import { CUSTOM_CHIP_ID } from './chipBackedParts';

/** The lines of one chip the panel keeps, errors aside. */
export const MAX_CHIP_LINES = 200;
/** The distinct errors of one chip the panel shows in a run. The worker sends
 *  one more (wasm_chip_runtime._CHIP_ERRORS_PER_RUN), so the panel can say
 *  there are more. */
export const MAX_CHIP_ERRORS = 20;
const MORE_ERRORS = `The chip has more errors than these ${MAX_CHIP_ERRORS}; the rest are not shown until it runs again.`;
const FLUSH_MS = 100;

/** Fired on window when a chip did not start, so its part can mark it, and
 *  with no message when the chip starts again, so the mark goes. */
export const CHIP_FAULT_EVENT = 'velxio-chip-fault';
export interface ChipFaultDetail {
  componentId: string;
  message: string | null;
}

export type ChipOutputKind = 'log' | 'warning' | 'error';

/** Each chip's lines on their way to the panel, in order. */
const pending = new Map<string, CompilationLog[]>();
/** The errors among them (and the more-errors line), by chip. */
const pendingErrors = new Map<string, Set<string>>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

/** The panel's lines the index below was read from, and the errors of each
 *  chip's run that the panel shows in them. */
let indexedLogs: readonly CompilationLog[] | null = null;
let panelIndex = new Map<string, Set<string>>();

/** The chip's group in the panel, or null for a part that is not a custom
 *  chip (a catalogue part runs a chip model too; its lines are not the
 *  student's). */
function chipTarget(componentId: string): CompileTarget | null {
  const c = useSimulatorStore.getState().components.find((x) => x.id === componentId);
  if (!c || c.metadataId !== CUSTOM_CHIP_ID) return null;
  const label = String(((c.properties ?? {}) as Record<string, unknown>).chipName ?? 'custom chip');
  return { id: componentId, label, kind: 'chip' };
}

/** One of the errors of a chip's run, or the line that says there are more. */
function isRunError(l: CompilationLog): boolean {
  return !!l.run && (l.type === 'error' || l.message === MORE_ERRORS);
}

/** The errors of this chip's run that the panel shows, read again whenever
 *  its lines have changed: one the student cleared, or that a compile or a
 *  new start of the chip took away, is no longer shown, and the chip's next
 *  report of it writes it again. */
function panelErrors(componentId: string): ReadonlySet<string> | undefined {
  const logs = useCompileLogsStore.getState().logs;
  if (logs !== indexedLogs) {
    panelIndex = new Map();
    for (const l of logs) {
      if (!l.target || !isRunError(l)) continue;
      const shown = panelIndex.get(l.target.id);
      if (shown) shown.add(l.message);
      else panelIndex.set(l.target.id, new Set([l.message]));
    }
    indexedLogs = logs;
  }
  return panelIndex.get(componentId);
}

/** Whether the panel shows this error of the chip, or is about to. */
function errorShown(componentId: string, message: string): boolean {
  return !!panelErrors(componentId)?.has(message) || !!pendingErrors.get(componentId)?.has(message);
}

/** How many of the chip's errors the panel shows, or is about to. */
function errorsShown(componentId: string): number {
  let n = 0;
  for (const shown of [panelErrors(componentId), pendingErrors.get(componentId)]) {
    for (const m of shown ?? []) if (m !== MORE_ERRORS) n++;
  }
  return n;
}

/** Drops the oldest run lines of each chip past MAX_CHIP_LINES, its errors
 *  aside. */
function trim(logs: CompilationLog[]): CompilationLog[] {
  const counted = new Map<string, number>();
  const kept: CompilationLog[] = [];
  let dropped = false;
  for (let i = logs.length - 1; i >= 0; i--) {
    const l = logs[i];
    if (l.run && l.target && !isRunError(l)) {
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

/** The errors of a chip's batch and its last MAX_CHIP_LINES other lines, in
 *  order: what the panel would keep of them. */
function keepLast(lines: CompilationLog[]): CompilationLog[] {
  const kept: CompilationLog[] = [];
  let others = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (isRunError(l)) kept.push(l);
    else if (others < MAX_CHIP_LINES) {
      others++;
      kept.push(l);
    }
  }
  return kept.reverse();
}

/** Puts each chip's new lines after its own last line, so its build and its
 *  run read as one group: the panel groups consecutive lines by target, and
 *  two chips that print at once would cut each other's group into pieces. A
 *  chip with no line yet starts its group at the end. */
function place(
  prev: CompilationLog[],
  batch: ReadonlyArray<readonly [string, CompilationLog[]]>,
): CompilationLog[] {
  const out = [...prev];
  for (const [id, lines] of batch) {
    let last = out.length - 1;
    while (last >= 0 && out[last].target?.id !== id) last--;
    if (last < 0) out.push(...lines);
    else out.splice(last + 1, 0, ...lines);
  }
  return out;
}

/** Adds a line to the chip's batch. A chip that prints faster than the panel
 *  is written keeps only what the panel would (keepLast), so a print loop in
 *  chip_setup cannot make a batch too large to write. */
function queue(componentId: string, line: CompilationLog): void {
  let lines = pending.get(componentId);
  if (!lines) pending.set(componentId, (lines = []));
  lines.push(line);
  if (lines.length > 2 * MAX_CHIP_LINES) pending.set(componentId, keepLast(lines));
  if (flushTimer === null) flushTimer = setTimeout(flushChipOutput, FLUSH_MS);
}

/** Writes what has been gathered. Runs on its own every FLUSH_MS. */
export function flushChipOutput(): void {
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (pending.size === 0) return;
  const batch = [...pending];
  pending.clear();
  pendingErrors.clear();
  useCompileLogsStore.getState().setLogs((prev) => trim(place(prev, batch)));
}

/** What the chip said: each line of `text` under its group. An error is
 *  written when the panel does not show it already and shows fewer than
 *  MAX_CHIP_ERRORS of the chip's; past that, one line says there are more.
 *  Nothing for a part that is not a custom chip. Answers whether it wrote a
 *  line. */
export function reportChipOutput(componentId: string, kind: ChipOutputKind, text: string): boolean {
  const target = chipTarget(componentId);
  if (!target) return false;
  const lines = text.replace(/\r/g, '').split('\n').filter((l) => l.length > 0);
  if (lines.length === 0) return false;
  if (kind !== 'error') {
    const type: CompilationLog['type'] = kind === 'log' ? 'info' : kind;
    for (const message of lines) queue(componentId, { timestamp: new Date(), type, message, target, run: true });
    return true;
  }
  let message = lines.join(' ');
  let type: CompilationLog['type'] = 'error';
  if (errorShown(componentId, message)) return false;
  if (errorsShown(componentId) >= MAX_CHIP_ERRORS) {
    // Said once, after the last error shown.
    if (errorShown(componentId, MORE_ERRORS)) return false;
    message = MORE_ERRORS;
    type = 'warning';
  }
  let shown = pendingErrors.get(componentId);
  if (!shown) pendingErrors.set(componentId, (shown = new Set()));
  shown.add(message);
  queue(componentId, { timestamp: new Date(), type, message, target, run: true });
  return true;
}

/** The chip starts again: attached again (a new hex, a wire of its own moved,
 *  a new build of it), or its worker starts a new run. What it said before
 *  leaves the panel, its build stays, and its part is no longer marked. */
export function chipRunStarted(componentId: string): void {
  pending.delete(componentId);
  pendingErrors.delete(componentId);
  const said = (l: CompilationLog) => !!l.run && l.target?.id === componentId;
  const { logs, setLogs } = useCompileLogsStore.getState();
  if (logs.some(said)) setLogs((prev) => prev.filter((l) => !said(l)));
  dispatchChipFault({ componentId, message: null });
}

/** A worker run starts with these sensor records (the start_esp32 or
 *  start_stm32 a bridge sends): each custom chip among them starts again. */
export function workerChipsStarted(records: ReadonlyArray<Record<string, unknown>>): void {
  for (const r of records) {
    const id = r.component_id;
    if (r.sensor_type === CUSTOM_CHIP_ID && typeof id === 'string' && id) chipRunStarted(id);
  }
}

/** What the panel says for each trap, in the chip's C terms. */
const UNREACHABLE =
  'it reached an unreachable instruction (a failed assert, abort(), or a function that ended without returning its value)';
const OUTSIDE_MEMORY = 'it read or wrote outside its memory (a bad pointer, or an index past the end of an array)';
const DIVIDE_BY_ZERO = 'it divided an integer by zero';
const DIVISION_OVERFLOW = 'an integer division overflowed (the most negative int divided by -1)';
const INTEGER_OVERFLOW =
  'an integer overflowed (the most negative int divided by -1, or a float too large for the integer it was converted to)';
const BAD_CONVERSION = 'it converted a float that is not a number, or too large, to an integer';
const OUT_OF_STACK = 'it ran out of stack (a recursion that does not end, or a very large local array)';
const BAD_FUNCTION_POINTER = 'it called a function pointer that is not set, or not of its type';
const BAD_INDEX =
  'it read or wrote outside its memory, or called a function pointer that points to no function (a bad pointer, or an index past the end of an array)';

/**
 * A WebAssembly trap in the chip's C terms, by the words of the engine that
 * ran it: a chip in this tab runs in the browser's engine, a chip in the
 * ESP32 worker in wasmtime. Every engine words every trap its own way, and
 * each of its words reads as the same sentence; where one engine's words
 * cover two traps, its sentence names both (wasmtime's and Firefox's
 * "integer overflow" is a division or a float conversion, Firefox's "index
 * out of bounds" is a memory access or a function pointer).
 *
 * V8's and wasmtime's words were recorded running fixtures/chip-traps/traps.wat
 * (Node 22; wasmtime-py 44, 47 and 51). SpiderMonkey's and JavaScriptCore's
 * were read from their source: js/public/friend/ErrorNumbers.msg (Firefox,
 * the same since 2018) and Source/JavaScriptCore/wasm/WasmExceptionType.h
 * (WebKit, 2026-12).
 */
const TRAPS: ReadonlyMap<string, string> = new Map([
  // V8: Chrome and Edge, and this tab's tests under Node.
  ['unreachable', UNREACHABLE],
  ['memory access out of bounds', OUTSIDE_MEMORY],
  ['divide by zero', DIVIDE_BY_ZERO],
  ['remainder by zero', DIVIDE_BY_ZERO],
  ['divide result unrepresentable', DIVISION_OVERFLOW],
  ['float unrepresentable in integer range', BAD_CONVERSION],
  ['Maximum call stack size exceeded', OUT_OF_STACK],
  ['null function or function signature mismatch', BAD_FUNCTION_POINTER],
  ['table index is out of bounds', BAD_FUNCTION_POINTER],
  // wasmtime, the ESP32 worker: the cause after "wasm trap: ".
  ['wasm `unreachable` instruction executed', UNREACHABLE],
  ['out of bounds memory access', OUTSIDE_MEMORY],
  ['integer divide by zero', DIVIDE_BY_ZERO], // and SpiderMonkey's
  ['integer overflow', INTEGER_OVERFLOW], // and SpiderMonkey's
  ['invalid conversion to integer', BAD_CONVERSION], // and SpiderMonkey's: a float that is not a number
  ['call stack exhausted', OUT_OF_STACK],
  ['uninitialized element', BAD_FUNCTION_POINTER],
  ['indirect call type mismatch', BAD_FUNCTION_POINTER],
  ['undefined element: out of bounds table access', BAD_FUNCTION_POINTER],
  // SpiderMonkey: Firefox.
  ['unreachable executed', UNREACHABLE],
  ['index out of bounds', BAD_INDEX],
  ['too much recursion', OUT_OF_STACK],
  ['indirect call to null', BAD_FUNCTION_POINTER],
  ['indirect call signature mismatch', BAD_FUNCTION_POINTER],
  ['table index out of bounds', BAD_FUNCTION_POINTER],
  // JavaScriptCore: Safari.
  ['Unreachable code should not be executed', UNREACHABLE],
  ['Out of bounds memory access', OUTSIDE_MEMORY],
  ['Division by zero', DIVIDE_BY_ZERO],
  ['Integer overflow', DIVISION_OVERFLOW],
  ['Out of bounds Trunc operation', BAD_CONVERSION],
  ['Maximum call stack size exceeded.', OUT_OF_STACK],
  ['Out of bounds call_indirect', BAD_FUNCTION_POINTER],
  ['Out of bounds table access', BAD_FUNCTION_POINTER],
  ['call_indirect to a signature that does not match', BAD_FUNCTION_POINTER],
  ['call_indirect to a null table entry', BAD_FUNCTION_POINTER], // before WebKit 2025-09
]);

/** JavaScriptCore ends a trap's message with the JavaScript that called the
 *  module: " (evaluating 'fn(...args)')", or " (near '...code...')". */
const JSC_CALLER = / \((?:evaluating '[\s\S]*'|near '\.\.\.[\s\S]*\.\.\.')\)$/;

/** A WebAssembly frame of V8's stack: "at chip.wasm.tick
 *  (wasm://wasm/chip.wasm-5e1f8a2c:wasm-function[3]:0x22f)". A module with a
 *  name (the app's chips are "chip.wasm") has it in the location and before
 *  each function's name; a function without a name has the module's name
 *  alone, or no name and no parentheses. A stack formatter of the page's
 *  own (a test runner's) may write the location as a line and column, and
 *  the function's name alone. */
const V8_FRAME = /^at (?:(.+) \()?wasm:\/\/wasm\/(?:([^:]*)-)?[0-9a-f]+:[^()]*\)?$/;
/** SpiderMonkey's (Firefox): "chip.wasm.tick@<script> line 85 >
 *  WebAssembly.compile:wasm-function[3]:0x22f", the module's name and a dot
 *  before the function's, and "chip.wasm.@" for a function without a name.
 *  Its location does not have the module's name: a name ending in ".wasm"
 *  (wasm-ld names a module after the file it links) is taken off. */
const SPIDERMONKEY_FRAME = /^(.*?)@.*:wasm-function\[\d+\]:0x[0-9a-f]+$/;
const SPIDERMONKEY_MODULE = /^.*?\.wasm(?:\.|$)/;
/** JavaScriptCore's (Safari): up to Safari 26.1,
 *  "chip.wasm.wasm-function[tick]@[wasm code]", and from 26.2,
 *  "tick@chip.wasm:wasm-function[3]"; for a function without a name,
 *  nothing, or its index. "wasm-stub" is the engine's own step between
 *  JavaScript and the module. */
const JSC_FRAMES = [/^.*?\.wasm-function\[(.*)\]@\[wasm code\]$/, /^(.*)@(?:[^@]*:)?wasm-function\[\d+\]$/];
/** One frame of wasmtime's backtrace: "0:   0x5c - chip.wasm!tick", and
 *  "<wasm function 3>" for a function that has no name. */
const WASMTIME_FRAME = /^\d+:\s+(?:0x[0-9a-f]+ - )?[^!]*!(.+)$/;

/** The function a line of a browser's stack names: its name, null for a
 *  frame of the module without one (an index is not a name: C names never
 *  start with a digit), or undefined for a line that is not the module's. */
function browserFrame(line: string): string | null | undefined {
  let name: string | undefined;
  const v8 = V8_FRAME.exec(line);
  const spiderMonkey = v8 ? null : SPIDERMONKEY_FRAME.exec(line);
  if (v8) {
    const [, fn = '', module] = v8;
    name = module && (fn === module || fn.startsWith(`${module}.`)) ? fn.slice(module.length + 1) : fn;
  } else if (spiderMonkey) {
    name = spiderMonkey[1].replace(SPIDERMONKEY_MODULE, '');
  } else {
    name = JSC_FRAMES.map((frame) => frame.exec(line)).find((m) => m !== null)?.[1];
    if (name === 'wasm-stub') return undefined;
  }
  if (name === undefined) return undefined;
  return name === '' || /^\d+$/.test(name) ? null : name;
}

/** The WebAssembly frames of a trap, innermost first: each its function's
 *  name, or null where the engine gives none. wasmtime's backtrace has only
 *  WebAssembly frames; a browser's stack runs to its first frame that is
 *  not WebAssembly (V8's begins after the error's own line). */
function trapFrames(stack: string): Array<string | null> {
  const lines = stack.split('\n').map((l) => l.trim());
  const names: Array<string | null> = [];
  const backtrace = lines.findIndex((l) => l.endsWith('wasm backtrace:'));
  if (backtrace >= 0) {
    for (const l of lines.slice(backtrace + 1)) {
      const m = WASMTIME_FRAME.exec(l);
      if (!m) break;
      names.push(m[1].startsWith('<') ? null : m[1]);
    }
    return names;
  }
  const v8 = lines.findIndex((l) => l.startsWith('at '));
  for (const l of lines.slice(Math.max(v8, 0))) {
    const name = browserFrame(l);
    if (name === undefined) break;
    names.push(name);
  }
  return names;
}

/** Where in the chip's code a trap stopped: its first frame that is the
 *  chip's own, and the one that called it. abort() and the names C reserves
 *  for the library (a leading "__", C11 7.1.3) are never the chip's: a
 *  failed assert stops in abort(), called from __assert_fail(), called from
 *  the function that asserted. A frame without a name ends it, as it could
 *  be any function (Safari leaves some names out). */
function trapPlace(stack: string): string | null {
  const own = trapFrames(stack).filter((n) => n === null || (n !== 'abort' && !n.startsWith('__')));
  const [inner, caller] = own;
  if (!inner) return null;
  const call = (n: string) => (n.includes('(') ? n : `${n}()`);
  return caller ? `in ${call(inner)}, called from ${call(caller)}` : `in ${call(inner)}`;
}

/**
 * What went wrong, for the panel: a trap in the chip's C terms, with where in
 * its code it stopped, or the error's own words (wasmtime's trap cause
 * without its backtrace, or the first line).
 */
export function chipErrorText(e: unknown): string {
  const message = e instanceof Error ? e.message : String(e);
  const stack = e instanceof Error ? (e.stack ?? '') : message;
  const cause = /wasm trap: ([^\n]+)/.exec(message)?.[1].trim();
  const words = cause ?? message.trim().replace(JSC_CALLER, '');
  const what =
    TRAPS.get(words) ?? words.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? words;
  const place = trapPlace(stack);
  return place ? `${what}, ${place}` : what;
}

/** The sentence for a chip that did not start. */
export function chipStartFailureSentence(reason: string): string {
  return `The chip did not start: ${reason.replace(/\s+$/, '')}`;
}

/** The sentence for a chip whose setup ran, and that the simulator then
 *  could not finish connecting: the simulator's error, not the chip's. */
export function chipConnectFailureSentence(reason: string): string {
  return `The chip's setup ran, but the simulator could not finish connecting it: ${reason.replace(/\s+$/, '')}`;
}

/** Tells the chip's part it is marked, or no longer. A test bench may stand
 *  a window in that cannot dispatch: then nobody is told. */
function dispatchChipFault(detail: ChipFaultDetail): void {
  const w = typeof window === 'undefined' ? undefined : window;
  if (typeof w?.dispatchEvent !== 'function' || typeof CustomEvent !== 'function') return;
  w.dispatchEvent(new CustomEvent<ChipFaultDetail>(CHIP_FAULT_EVENT, { detail }));
}

/** Said under the chip's group at once, and its part is marked. It runs in
 *  the host's own error path, so it never throws. */
function reportChipFault(componentId: string, message: string): void {
  if (!chipTarget(componentId)) return;
  reportChipOutput(componentId, 'error', message);
  flushChipOutput();
  dispatchChipFault({ componentId, message });
}

/** The chip did not start: its module did not load, or its setup failed. */
export function reportChipStartFailure(componentId: string, reason: string): void {
  reportChipFault(componentId, chipStartFailureSentence(reason));
}

/** The chip's setup ran, and the simulator could not finish connecting it. */
export function reportChipConnectFailure(componentId: string, reason: string): void {
  reportChipFault(componentId, chipConnectFailureSentence(reason));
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

/** An event a board's worker (ESP32, STM32) sent about one of its chips
 *  (chip_log, chip_warning, chip_error), as the tab's own chips say it. */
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
