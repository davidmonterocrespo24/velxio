// @vitest-environment jsdom
/**
 * What a custom chip says while it runs reaches the Output panel, under the
 * chip's own group (velxio-prod #506).
 *
 * A chip's vx_log and printf lines, a chip that did not start and an error in
 * one of its callbacks went only to the browser's developer console, which a
 * student does not open. They now go to the Output panel (useCompileLogsStore)
 * under the target the chip's compile lines use, from a chip in this tab and
 * from a chip in the ESP32 worker alike. The worker's side, the component_id
 * its events carry and the chip_error it sends for a chip that did not start,
 * is test/backend/unit/test_chip_output_events.py.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assembleWat } from './helpers/wat';
import { ChipInstance } from '../simulation/customChips/ChipRuntime';
import { PinManager } from '../simulation/PinManager';
import {
  CHIP_FAULT_EVENT,
  MAX_CHIP_ERRORS,
  MAX_CHIP_LINES,
  chipErrorText,
  chipRunErrorSentence,
  chipRunStarted,
  flushChipOutput,
  relayWorkerChipEvent,
  reportChipOutput,
  reportChipStartFailure,
  workerChipsStarted,
  type ChipFaultDetail,
} from '../simulation/customChips/chipOutput';
import { markChipFaults } from '../simulation/parts/CustomChipPart';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import '../simulation/parts';
import { Esp32Bridge } from '../simulation/Esp32Bridge';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useCompileLogsStore } from '../store/useCompileLogsStore';
import { compileErrorCount, type CompilationLog } from '../utils/compilationLogger';

/** The modules of fixtures/chip-traps, assembled from their .wat source
 *  (helpers/wat.ts) to the bytes wasmtime's wat2wasm writes for them: their
 *  hashes are in assembled-sha256.json, which the worker's test checks too. */
const TRAPS_DIR = join(__dirname, 'fixtures', 'chip-traps');
const ASSEMBLED = JSON.parse(readFileSync(join(TRAPS_DIR, 'assembled-sha256.json'), 'utf8')).sha256 as Record<
  string,
  string
>;
function fixture(name: string): Uint8Array<ArrayBuffer> {
  return assembleWat(readFileSync(join(TRAPS_DIR, `${name}.wat`), 'utf8'));
}

/** A chip whose setup logs "setup ran" and starts a 1 ms repeating timer whose
 *  callback traps (trap-chip.wat). */
const TRAP_CHIP = fixture('trap-chip');

/** One named function per kind of trap (traps.wat), and what wasmtime says for
 *  each, as the ESP32 worker sends it. */
const TRAPS_WASM = fixture('traps');
const WASMTIME_SAYS = JSON.parse(readFileSync(join(TRAPS_DIR, 'wasmtime-trap-texts.json'), 'utf8')).texts as Record<
  string,
  string
>;

/** A chip each of whose callbacks traps (callbacks.wat):
 *  a UART on_rx_byte (1) and on_tx_done (2), an I2C on_connect (3) and
 *  on_stop (7), an SPI on_exchange (4) and on_done (6), a pin watch (5), and
 *  a set_key export. */
const CALLBACKS_WASM = fixture('callbacks');

/** asserts.c as the app compiles it, in what the panel reads of it
 *  (asserts.wat): its module is named "chip.wasm", as every chip the app
 *  compiles is, and its timer callback check() fails an assert. */
const ASSERTS_WASM = fixture('asserts');

/** What the panel says for each trap. */
const UNREACHABLE =
  'it reached an unreachable instruction (a failed assert, abort(), or a function that ended without returning its value)';
const OUTSIDE_MEMORY = 'it read or wrote outside its memory (a bad pointer, or an index past the end of an array)';
const DIVIDE_BY_ZERO = 'it divided an integer by zero';
const DIVISION_OVERFLOW = 'an integer division overflowed (the most negative int divided by -1)';
const INTEGER_OVERFLOW =
  'an integer overflowed (the most negative int divided by -1, or a float too large for the integer it was converted to)';
const BAD_CONVERSION = 'it converted a float that is not a number, or too large, to an integer';
const OUT_OF_STACK = 'it ran out of stack (a recursion that does not end, or a very large local array)';
const BAD_POINTER = 'it called a function pointer that is not set, or not of its type';
const BAD_INDEX =
  'it read or wrote outside its memory, or called a function pointer that points to no function (a bad pointer, or an index past the end of an array)';
/** What the panel says for each trap of traps.wat, from V8 and from
 *  wasmtime: the same, but where wasmtime's words cover two traps. */
const PANEL_SAYS: Record<string, string | { v8: string; wasmtime: string }> = {
  unreachable: UNREACHABLE,
  oob: OUTSIDE_MEMORY,
  divzero: DIVIDE_BY_ZERO,
  remzero: DIVIDE_BY_ZERO,
  // wasmtime says "integer overflow" for both of these.
  overflow: { v8: DIVISION_OVERFLOW, wasmtime: INTEGER_OVERFLOW },
  conv: BAD_CONVERSION,
  convbig: { v8: BAD_CONVERSION, wasmtime: INTEGER_OVERFLOW },
  stack: OUT_OF_STACK,
  nullcall: BAD_POINTER,
  sigmismatch: BAD_POINTER,
  tableoob: BAD_POINTER,
};

/** A module with nothing in it: no chip_setup, so the chip cannot start. */
const EMPTY_MODULE = assembleWat('(module)');

const IDS = ['out-chip', 'other-chip', 'led-part', 'tab-chip', 'bad-chip', 'worker-chip'];

function addPart(id: string, metadataId: string, properties: Record<string, unknown> = {}): void {
  useSimulatorStore.setState(
    (s) =>
      ({
        components: [...s.components.filter((c) => c.id !== id), { id, metadataId, x: 0, y: 0, properties }],
      }) as never,
  );
}

function chipProps(name: string, wasm: Uint8Array): Record<string, unknown> {
  return {
    chipName: name,
    wasmBase64: Buffer.from(wasm).toString('base64'),
    chipJson: JSON.stringify({ name, pins: [] }),
  };
}

/** What the panel shows of one chip's run (its compile lines aside). */
function runLines(id: string): CompilationLog[] {
  return useCompileLogsStore.getState().logs.filter((l) => l.target?.id === id && l.run);
}

const offs: Array<() => void> = [];

/** Lets V8 write its own stacks, as Chrome does, until the test ends: this
 *  test runner writes its own (a line and column for a WebAssembly frame,
 *  and no module name). */
function v8WritesItsOwnStacks(): void {
  const errorType = Error as { prepareStackTrace?: unknown };
  const formatter = errorType.prepareStackTrace;
  errorType.prepareStackTrace = undefined;
  offs.push(() => {
    errorType.prepareStackTrace = formatter;
  });
}
beforeEach(() => {
  useCompileLogsStore.getState().setLogs([]);
  for (const id of IDS) chipRunStarted(id);
});
afterEach(() => {
  while (offs.length) offs.pop()?.();
  flushChipOutput();
  useCompileLogsStore.getState().setLogs([]);
  useSimulatorStore.setState((s) => ({ components: s.components.filter((c) => !IDS.includes(c.id)) }) as never);
  vi.unstubAllGlobals();
});

describe('the Output panel, for what a chip says', () => {
  it("writes a chip's lines under its own group, the one its compile uses", () => {
    addPart('out-chip', 'custom-chip', { chipName: 'blinker' });
    reportChipOutput('out-chip', 'log', 'one\r\ntwo\n\n');
    expect(runLines('out-chip')).toEqual([]); // gathered, then written together
    flushChipOutput();
    const lines = runLines('out-chip');
    expect(lines.map((l) => [l.type, l.message])).toEqual([
      ['info', 'one'],
      ['info', 'two'],
    ]);
    expect(lines[0].target).toEqual({ id: 'out-chip', label: 'blinker', kind: 'chip' });
  });

  it('writes them on its own, without a flush', async () => {
    addPart('out-chip', 'custom-chip', { chipName: 'blinker' });
    reportChipOutput('out-chip', 'log', 'later');
    await vi.waitFor(() => expect(runLines('out-chip').map((l) => l.message)).toEqual(['later']), {
      timeout: 2000,
      interval: 10,
    });
  });

  it("adds a chip's lines to its own group, after its compile, apart from another chip's", () => {
    addPart('out-chip', 'custom-chip', { chipName: 'blinker' });
    addPart('other-chip', 'custom-chip', { chipName: 'counter' });
    const line = (id: string, label: string, message: string): CompilationLog => ({
      timestamp: new Date(),
      type: 'info',
      message,
      target: { id, label, kind: id === 'board' ? 'board' : 'chip' },
    });
    useCompileLogsStore
      .getState()
      .setLogs([line('out-chip', 'blinker', 'compiled blinker'), line('board', 'Uno', 'compiled the sketch')]);
    for (let i = 0; i < 3; i++) {
      reportChipOutput('out-chip', 'log', `a${i}`);
      reportChipOutput('other-chip', 'log', `b${i}`);
      flushChipOutput();
    }
    expect(useCompileLogsStore.getState().logs.map((l) => `${l.target?.id}:${l.message}`)).toEqual([
      'out-chip:compiled blinker',
      'out-chip:a0',
      'out-chip:a1',
      'out-chip:a2',
      'board:compiled the sketch',
      'other-chip:b0',
      'other-chip:b1',
      'other-chip:b2',
    ]);
  });

  it('names each place a chip can fail in a student\'s words', () => {
    const places: Record<string, string> = {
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
      some_new_place: 'some new place',
      '': 'its code',
    };
    for (const [where, place] of Object.entries(places)) {
      expect(chipRunErrorSentence(where, 'x'), where).toBe(
        `The chip failed in ${place}: x. It goes on running, so what it does next may be wrong.`,
      );
    }
  });

  it("ends a sentence once, whatever the error's own last character", () => {
    expect(chipRunErrorSentence('pin_write', 'the pin is not the chip’s.\n')).toBe(
      'The chip failed in vx_pin_write: the pin is not the chip’s. It goes on running, so what it does next may be wrong.',
    );
  });

  it('names a chip without a name "custom chip"', () => {
    addPart('out-chip', 'custom-chip', {});
    reportChipOutput('out-chip', 'log', 'x');
    flushChipOutput();
    expect(runLines('out-chip')[0].target?.label).toBe('custom chip');
  });

  it('says nothing for a part that is not a custom chip, or for no part', () => {
    addPart('led-part', 'led');
    reportChipOutput('led-part', 'log', 'x');
    reportChipOutput('nobody', 'error', 'x');
    reportChipStartFailure('led-part', 'x');
    flushChipOutput();
    expect(useCompileLogsStore.getState().logs).toEqual([]);
  });

  it('writes each error once while the panel shows it, and a new start begins with none', () => {
    addPart('out-chip', 'custom-chip', { chipName: 'blinker' });
    expect(reportChipOutput('out-chip', 'error', 'boom')).toBe(true);
    expect(reportChipOutput('out-chip', 'error', 'boom')).toBe(false);
    expect(reportChipOutput('out-chip', 'error', 'other')).toBe(true);
    flushChipOutput();
    expect(reportChipOutput('out-chip', 'error', 'boom')).toBe(false);
    expect(runLines('out-chip').map((l) => [l.type, l.message])).toEqual([
      ['error', 'boom'],
      ['error', 'other'],
    ]);
    chipRunStarted('out-chip');
    expect(runLines('out-chip')).toEqual([]);
    reportChipOutput('out-chip', 'error', 'boom');
    flushChipOutput();
    expect(runLines('out-chip').map((l) => l.message)).toEqual(['boom']);
  });

  it('writes an error again once the student has cleared the panel', () => {
    addPart('out-chip', 'custom-chip', { chipName: 'blinker' });
    reportChipOutput('out-chip', 'error', 'boom');
    flushChipOutput();
    useCompileLogsStore.getState().setLogs([]); // the panel's Clear
    expect(reportChipOutput('out-chip', 'error', 'boom')).toBe(true);
    flushChipOutput();
    expect(runLines('out-chip').map((l) => l.message)).toEqual(['boom']);
  });

  it("takes a chip's last run away when it starts again, keeps its build, and unmarks its part", () => {
    addPart('out-chip', 'custom-chip', { chipName: 'blinker' });
    addPart('other-chip', 'custom-chip', { chipName: 'counter' });
    const build: CompilationLog = {
      timestamp: new Date(),
      type: 'info',
      message: 'chip.c built',
      target: { id: 'out-chip', label: 'blinker', kind: 'chip' },
    };
    useCompileLogsStore.getState().setLogs([build]);
    reportChipOutput('out-chip', 'log', 'ready');
    reportChipOutput('out-chip', 'error', 'boom');
    reportChipOutput('other-chip', 'log', 'other ready');
    flushChipOutput();
    reportChipOutput('out-chip', 'log', 'not written yet');
    const faults: ChipFaultDetail[] = [];
    const onFault = (e: Event) => faults.push((e as CustomEvent<ChipFaultDetail>).detail);
    window.addEventListener(CHIP_FAULT_EVENT, onFault);
    offs.push(() => window.removeEventListener(CHIP_FAULT_EVENT, onFault));
    chipRunStarted('out-chip');
    flushChipOutput();
    expect(useCompileLogsStore.getState().logs.map((l) => l.message)).toEqual(['chip.c built', 'other ready']);
    expect(faults).toEqual([{ componentId: 'out-chip', message: null }]);
  });

  it('starts again each custom chip a worker run starts with, and nothing else', () => {
    addPart('out-chip', 'custom-chip', { chipName: 'blinker' });
    addPart('worker-chip', 'custom-chip', { chipName: 'sensor' });
    reportChipOutput('out-chip', 'log', 'tab chip');
    reportChipOutput('worker-chip', 'log', 'last run');
    flushChipOutput();
    workerChipsStarted([
      { sensor_type: 'custom-chip', pin: 200, component_id: 'worker-chip' },
      { sensor_type: 'dht22', pin: 4, component_id: 'out-chip' },
      { sensor_type: 'custom-chip', pin: 201 },
    ]);
    expect(useCompileLogsStore.getState().logs.map((l) => l.message)).toEqual(['tab chip']);
  });

  it('keeps a batch to what the panel would show, however fast the chip prints', () => {
    addPart('out-chip', 'custom-chip', { chipName: 'printer' });
    reportChipOutput('out-chip', 'log', 'first');
    reportChipOutput('out-chip', 'error', 'early fault');
    // More lines in one batch than a call can take as arguments.
    for (let i = 0; i < 150_000; i++) reportChipOutput('out-chip', 'log', `line ${i}`);
    expect(() => flushChipOutput()).not.toThrow();
    const said = runLines('out-chip');
    expect(said.filter((l) => l.type === 'error').map((l) => l.message)).toEqual(['early fault']);
    const lines = said.filter((l) => l.type !== 'error');
    expect(lines).toHaveLength(MAX_CHIP_LINES);
    expect(lines[lines.length - 1].message).toBe('line 149999');
  });

  it(`keeps the last ${MAX_CHIP_LINES} lines of each chip, every error, and the compile's lines`, () => {
    addPart('out-chip', 'custom-chip', { chipName: 'blinker' });
    addPart('other-chip', 'custom-chip', { chipName: 'counter' });
    const compileLine: CompilationLog = {
      timestamp: new Date(),
      type: 'error',
      message: 'chip.c:3: error: expected ;',
      target: { id: 'out-chip', label: 'blinker', kind: 'chip' },
    };
    useCompileLogsStore.getState().setLogs([compileLine]);
    reportChipOutput('out-chip', 'error', 'trapped early');
    reportChipOutput('other-chip', 'log', 'other says');
    for (let i = 0; i < MAX_CHIP_LINES + 50; i++) reportChipOutput('out-chip', 'log', `line ${i}`);
    flushChipOutput();
    const logs = useCompileLogsStore.getState().logs;
    expect(logs[0]).toBe(compileLine);
    const said = runLines('out-chip').filter((l) => l.type !== 'error');
    expect(said).toHaveLength(MAX_CHIP_LINES);
    expect(said[0].message).toBe('line 50');
    expect(said[said.length - 1].message).toBe(`line ${MAX_CHIP_LINES + 49}`);
    expect(runLines('out-chip').filter((l) => l.type === 'error').map((l) => l.message)).toEqual(['trapped early']);
    expect(runLines('other-chip').map((l) => l.message)).toEqual(['other says']);
  });

  it(`shows the first ${MAX_CHIP_ERRORS} distinct errors of a run, then says there are more, once`, () => {
    addPart('out-chip', 'custom-chip', { chipName: 'blinker' });
    for (let i = 0; i < MAX_CHIP_ERRORS + 5; i++) reportChipOutput('out-chip', 'error', `fault ${i}`);
    reportChipOutput('out-chip', 'error', 'fault 0');
    flushChipOutput();
    const lines = runLines('out-chip');
    expect(lines.filter((l) => l.type === 'error').map((l) => l.message)).toEqual(
      Array.from({ length: MAX_CHIP_ERRORS }, (_, i) => `fault ${i}`),
    );
    expect(lines.filter((l) => l.type === 'warning').map((l) => l.message)).toEqual([
      `The chip has more errors than these ${MAX_CHIP_ERRORS}; the rest are not shown until it runs again.`,
    ]);
    // The line that says there are more stays, however much the chip prints.
    for (let i = 0; i < MAX_CHIP_LINES + 10; i++) reportChipOutput('out-chip', 'log', `line ${i}`);
    flushChipOutput();
    expect(runLines('out-chip').filter((l) => l.type === 'warning')).toHaveLength(1);
    chipRunStarted('out-chip');
    reportChipOutput('out-chip', 'error', 'fault 99');
    flushChipOutput();
    expect(runLines('out-chip').map((l) => l.message)).toEqual(['fault 99']);
  });

  it("does not count a running chip's errors as the compile's", () => {
    addPart('out-chip', 'custom-chip', { chipName: 'blinker' });
    reportChipOutput('out-chip', 'error', 'trapped');
    flushChipOutput();
    expect(compileErrorCount(useCompileLogsStore.getState().logs)).toBe(0);
    useCompileLogsStore.getState().appendLogs([
      { timestamp: new Date(), type: 'error', message: 'x', target: { id: 'out-chip', label: 'blinker', kind: 'chip' } },
    ]);
    expect(compileErrorCount(useCompileLogsStore.getState().logs)).toBe(1);
  });

  it('says a chip that did not start, at once, and tells its part', () => {
    addPart('out-chip', 'custom-chip', { chipName: 'blinker' });
    const faults: ChipFaultDetail[] = [];
    const onFault = (e: Event) => faults.push((e as CustomEvent<ChipFaultDetail>).detail);
    window.addEventListener(CHIP_FAULT_EVENT, onFault);
    offs.push(() => window.removeEventListener(CHIP_FAULT_EVENT, onFault));
    reportChipStartFailure('out-chip', 'no memory\n');
    const message = 'The chip did not start: no memory';
    expect(runLines('out-chip').map((l) => [l.type, l.message])).toEqual([['error', message]]);
    expect(faults).toEqual([{ componentId: 'out-chip', message }]);
  });
});

describe('a bench that stands a window in', () => {
  it('that cannot dispatch still gets the line, and nothing throws', () => {
    addPart('out-chip', 'custom-chip', { chipName: 'blinker' });
    const el = document.createElement('div');
    vi.stubGlobal('window', {});
    try {
      expect(() => reportChipStartFailure('out-chip', 'x')).not.toThrow();
      expect(() => markChipFaults(el, 'out-chip')()).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(runLines('out-chip').map((l) => l.message)).toEqual(['The chip did not start: x']);
  });
});

describe('the ESP32 worker, for its chips', () => {
  it('has its lines, warnings and errors said as the tab says its own', () => {
    addPart('worker-chip', 'custom-chip', { chipName: 'sensor' });
    relayWorkerChipEvent('worker-chip', 'chip_log', { text: 'reading 42\n' });
    relayWorkerChipEvent('worker-chip', 'chip_warning', { text: 'slow bus' });
    relayWorkerChipEvent('worker-chip', 'chip_error', { where: 'timer', error: WASMTIME_SAYS.divzero });
    relayWorkerChipEvent('worker-chip', 'chip_error', { where: 'pin_write', error: 'bad pin' });
    relayWorkerChipEvent('worker-chip', 'something_else', { text: 'x' });
    flushChipOutput();
    const divided = 'it divided an integer by zero, in do_divzero()';
    expect(runLines('worker-chip').map((l) => [l.type, l.message])).toEqual([
      ['info', 'reading 42'],
      ['warning', 'slow bus'],
      ['error', chipRunErrorSentence('timer', divided)],
      ['error', chipRunErrorSentence('pin_write', 'bad pin')],
    ]);
    expect(chipRunErrorSentence('timer', divided)).toBe(
      'The chip failed in a timer callback: it divided an integer by zero, in do_divzero(). ' +
        'It goes on running, so what it does next may be wrong.',
    );
    expect(chipRunErrorSentence('pin_write', 'bad pin')).toContain('in vx_pin_write: bad pin');
  });

  it('has a chip that did not start in the worker said and marked', () => {
    addPart('worker-chip', 'custom-chip', { chipName: 'sensor' });
    const faults: ChipFaultDetail[] = [];
    const onFault = (e: Event) => faults.push((e as CustomEvent<ChipFaultDetail>).detail);
    window.addEventListener(CHIP_FAULT_EVENT, onFault);
    offs.push(() => window.removeEventListener(CHIP_FAULT_EVENT, onFault));
    relayWorkerChipEvent('worker-chip', 'chip_error', { where: 'load', error: 'no chip_setup' });
    expect(runLines('worker-chip').map((l) => l.message)).toEqual(['The chip did not start: no chip_setup']);
    expect(faults.map((f) => f.componentId)).toEqual(['worker-chip']);
  });

  it("is relayed by the bridge to the chip the event names, the board's console kept", () => {
    class MockWebSocket {
      static OPEN = 1;
      static CLOSED = 3;
      static last: MockWebSocket | null = null;
      readyState = MockWebSocket.OPEN;
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      url: string;
      constructor(url: string) {
        this.url = url;
        MockWebSocket.last = this;
      }
      send() {}
      close() {
        this.readyState = MockWebSocket.CLOSED;
      }
    }
    vi.stubGlobal('WebSocket', MockWebSocket);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    offs.push(() => {
      log.mockRestore();
      warn.mockRestore();
    });
    addPart('worker-chip', 'custom-chip', { chipName: 'sensor' });
    reportChipOutput('worker-chip', 'log', 'said in the last run');
    flushChipOutput();
    const bridge = new Esp32Bridge('relay-esp32', 'esp32');
    bridge.setSensors([{ sensor_type: 'custom-chip', pin: 300, component_id: 'worker-chip' }]);
    bridge.connect();
    offs.push(() => bridge.disconnect());
    const ws = MockWebSocket.last!;
    ws.onopen?.();
    // The worker's new run: the chip starts again.
    expect(runLines('worker-chip')).toEqual([]);
    const receive = (payload: unknown) => ws.onmessage?.({ data: JSON.stringify(payload) });
    receive({ type: 'chip_log', data: { text: 'hello\n', component_id: 'worker-chip' } });
    receive({ type: 'chip_error', data: { where: 'load', error: 'no chip_setup', component_id: 'worker-chip' } });
    // An event without the chip's name (an older worker) stays in the console.
    receive({ type: 'chip_log', data: { text: 'anonymous' } });
    flushChipOutput();
    expect(runLines('worker-chip').map((l) => l.message)).toEqual([
      'hello',
      'The chip did not start: no chip_setup',
    ]);
    expect(log).toHaveBeenCalledWith('[chip:worker-chip] hello');
    expect(log).toHaveBeenCalledWith('[chip:relay-esp32] anonymous');
  });
});

describe('a chip in the tab', () => {
  it('lets its host hear of a callback that trapped, and goes on running', async () => {
    const heard: Array<[string, unknown]> = [];
    const logged: string[] = [];
    const chip = await ChipInstance.create({
      wasm: TRAP_CHIP,
      componentId: 'trap',
      pinManager: new PinManager(),
      wires: new Map(),
      log: (s) => logged.push(s),
      onError: (where, e) => heard.push([where, e]),
    });
    offs.push(() => chip.dispose());
    chip.start();
    expect(logged.join('')).toContain('setup ran\n');
    chip.tickTimers(1_500_000);
    expect(heard).toHaveLength(1);
    expect(heard[0][0]).toBe('timer');
    expect(heard[0][1]).toBeInstanceOf(WebAssembly.RuntimeError);
    chip.tickTimers(2_500_000); // a repeating timer that trapped still fires
    expect(heard).toHaveLength(2);
  });

  it("names the chip's own function that asserted, in a chip as the app compiles it", async () => {
    const heard: unknown[] = [];
    const logged: string[] = [];
    const chip = await ChipInstance.create({
      wasm: ASSERTS_WASM,
      componentId: 'asserts',
      pinManager: new PinManager(),
      wires: new Map(),
      log: (s) => logged.push(s),
      onError: (_where, e) => heard.push(e),
    });
    offs.push(() => chip.dispose());
    v8WritesItsOwnStacks();
    chip.start();
    chip.tickTimers(1_000_500); // check()'s reading, which asserts
    expect(heard).toHaveLength(1);
    expect(logged.join('')).toContain('Assertion failed: readings < 2');
    // V8 writes the module's name before each of its functions' names.
    expect(String((heard[0] as Error).stack)).toContain('at chip.wasm.check (wasm://wasm/chip.wasm-');
    expect(chipErrorText(heard[0])).toBe(`${UNREACHABLE}, in check()`);
  });

  it('lets its host hear of a trap in each kind of callback, by its kind', async () => {
    const heard: string[] = [];
    const pinManager = new PinManager();
    const chip = await ChipInstance.create({
      wasm: CALLBACKS_WASM,
      componentId: 'callbacks',
      pinManager,
      wires: new Map(),
      log: () => {},
      onError: (where) => heard.push(where),
    });
    offs.push(() => chip.dispose());
    chip.start();
    chip.feedUart(0x41, 0);
    (chip.exports.send as () => void)();
    const inner = chip as unknown as {
      pins: Array<{ arduinoPin: number | null }>;
      spiDevices: Array<{ device: { transfer(mosi: number): number | null } }>;
      _pin_watch: (handle: number, edge: number, cbIdx: number, userData: number) => void;
      _spiExchange: (entry: { cfg: { on_exchange: number; user_data: number } }, mosi: number) => number | undefined;
    };
    const i2c = chip.i2cDevice(0x40)!;
    i2c.connect(0x40, false);
    i2c.stop();
    expect(inner._spiExchange({ cfg: { on_exchange: 4, user_data: 0 } }, 0x55)).toBe(0xff); // the idle level
    (chip.exports.spi_go as () => void)();
    inner.spiDevices[1].device.transfer(0x55); // the frame's last byte
    (chip.exports.spi_go as () => void)();
    (chip.exports.spi_halt as () => void)(); // ended where it stands
    // A pin of the chip on board pin 5, watched for a rising edge.
    inner.pins[0] = { arduinoPin: 5 };
    inner._pin_watch(0, 1, 5, 0);
    pinManager.triggerPinChange(5, true);
    chip.setKey(1, true);
    expect(heard).toEqual([
      'uart_rx',
      'uart_write_done',
      'i2c',
      'i2c',
      'spi_exchange',
      'spi_done',
      'spi_done',
      'pin_watch',
      'set_key',
    ]);
    // Each callback took 16 bytes of the C stack and failed: the stack is
    // back at its top (velxio-prod #511; chip-stack.test.ts).
    expect((chip.exports.__stack_pointer as WebAssembly.Global).value).toBe(65536);
  });

  it('is not stopped by a listener that throws', async () => {
    const chip = await ChipInstance.create({
      wasm: TRAP_CHIP,
      componentId: 'trap',
      pinManager: new PinManager(),
      wires: new Map(),
      log: () => {},
      onError: () => {
        throw new Error('listener bug');
      },
    });
    offs.push(() => chip.dispose());
    chip.start();
    expect(() => chip.tickTimers(1_500_000)).not.toThrow();
  });

  it('says its lines and its trap in the Output panel, the trap once', async () => {
    addPart('tab-chip', 'custom-chip', chipProps('trapper', TRAP_CHIP));
    const boards = useSimulatorStore.getState().boards;
    useSimulatorStore.setState({ boards: boards.map((b) => ({ ...b, running: true })) } as never);
    offs.push(() => useSimulatorStore.setState({ boards } as never));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    offs.push(() => vi.restoreAllMocks());
    const el = document.createElement('div');
    const off = PartSimulationRegistry.get('custom-chip')!.attachEvents!(
      el,
      { pinManager: new PinManager() } as never,
      () => null,
      'tab-chip',
    );
    if (off) offs.push(off);
    await vi.waitFor(
      () => {
        flushChipOutput();
        expect(runLines('tab-chip').some((l) => l.type === 'error')).toBe(true);
      },
      { timeout: 5000, interval: 20 },
    );
    // Several more frames, the timer trapping on each.
    await new Promise((r) => setTimeout(r, 120));
    flushChipOutput();
    const lines = runLines('tab-chip');
    expect(lines.filter((l) => l.type === 'info').map((l) => l.message)).toEqual(['setup ran']);
    const errors = lines.filter((l) => l.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(chipRunErrorSentence('timer', `${UNREACHABLE}, in boom()`));
    expect(errors[0].target).toEqual({ id: 'tab-chip', label: 'trapper', kind: 'chip' });
    expect(el.dataset.chipFault).toBeUndefined(); // a chip that runs is not marked
    // The console has the trap once too, not once per fire.
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('the chip failed in timer'))).toHaveLength(1);
  });

  it("whose host fails after its setup ran is said as the simulator's failure, not the chip's", async () => {
    addPart('tab-chip', 'custom-chip', chipProps('trapper', TRAP_CHIP));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    offs.push(() => vi.restoreAllMocks());
    vi.stubGlobal('requestAnimationFrame', () => {
      throw new Error('no frames here');
    });
    const el = document.createElement('div');
    const off = PartSimulationRegistry.get('custom-chip')!.attachEvents!(
      el,
      { pinManager: new PinManager() } as never,
      () => null,
      'tab-chip',
    );
    if (off) offs.push(off);
    await vi.waitFor(() => expect(runLines('tab-chip').some((l) => l.type === 'error')).toBe(true), {
      timeout: 5000,
      interval: 10,
    });
    flushChipOutput();
    const message = "The chip's setup ran, but the simulator could not finish connecting it: no frames here";
    expect(runLines('tab-chip').map((l) => l.message)).toEqual(['setup ran', message]);
    expect(el.dataset.chipFault).toBe(message);
  });

  it('says its trap again in its next run, the last run taken away first', async () => {
    addPart('tab-chip', 'custom-chip', chipProps('trapper', TRAP_CHIP));
    const boards = useSimulatorStore.getState().boards;
    useSimulatorStore.setState({ boards: boards.map((b) => ({ ...b, running: true })) } as never);
    offs.push(() => useSimulatorStore.setState({ boards } as never));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    offs.push(() => vi.restoreAllMocks());
    const errors = () => runLines('tab-chip').filter((l) => l.type === 'error').length;
    for (let start = 0; start < 2; start++) {
      const off = PartSimulationRegistry.get('custom-chip')!.attachEvents!(
        document.createElement('div'),
        { pinManager: new PinManager() } as never,
        () => null,
        'tab-chip',
      );
      expect(errors()).toBe(0);
      await vi.waitFor(
        () => {
          flushChipOutput();
          expect(errors()).toBe(1);
        },
        { timeout: 5000, interval: 20 },
      );
      off?.();
    }
  });

  it('that does not start is said, and its part is marked until it detaches', async () => {
    addPart('bad-chip', 'custom-chip', chipProps('broken', EMPTY_MODULE));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    offs.push(() => vi.restoreAllMocks());
    const el = document.createElement('div');
    el.setAttribute('title', 'broken');
    const off = PartSimulationRegistry.get('custom-chip')!.attachEvents!(
      el,
      { pinManager: new PinManager() } as never,
      () => null,
      'bad-chip',
    );
    await vi.waitFor(() => expect(runLines('bad-chip')).toHaveLength(1), { timeout: 5000, interval: 10 });
    const message = runLines('bad-chip')[0].message;
    expect(message).toMatch(/^The chip did not start: The chip has no chip_setup function/);
    expect(el.dataset.chipFault).toBe(message);
    expect(el.getAttribute('title')).toBe(message);
    expect(el.style.outline).not.toBe('');
    off?.();
    expect(el.dataset.chipFault).toBeUndefined();
    expect(el.getAttribute('title')).toBe('broken');
    expect(el.style.outline).toBe('');
  });
});

describe('a chip in the ESP32 worker that cannot be sent', () => {
  it('is said under its group and marked', async () => {
    addPart('worker-chip', 'custom-chip', chipProps('sensor', TRAP_CHIP));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    offs.push(() => vi.restoreAllMocks());
    const el = document.createElement('div');
    const workerSim = {
      sendPinEvent: () => {},
      registerSensor: () => {
        throw new Error('the board is not running');
      },
      unregisterSensor: () => {},
      hostsCustomChips: () => true,
    };
    const off = PartSimulationRegistry.get('custom-chip')!.attachEvents!(el, workerSim as never, () => null, 'worker-chip');
    if (off) offs.push(off);
    await vi.waitFor(() => expect(runLines('worker-chip')).toHaveLength(1), { timeout: 5000, interval: 10 });
    expect(runLines('worker-chip')[0].message).toBe('The chip did not start: the board is not running');
    expect(el.dataset.chipFault).toBe('The chip did not start: the board is not running');
  });
});

describe("a trap, in the chip's C terms", () => {
  it("reads each trap from this tab's engine (V8) and from the worker's (wasmtime)", async () => {
    const { instance } = await WebAssembly.instantiate(TRAPS_WASM);
    expect(Object.keys(instance.exports).sort()).toEqual(Object.keys(PANEL_SAYS).sort()); // every trap has its sentence
    // V8's own stack, as Chrome writes it, and this test runner's.
    const errorType = Error as { prepareStackTrace?: unknown };
    const formatter = errorType.prepareStackTrace;
    offs.push(() => {
      errorType.prepareStackTrace = formatter;
    });
    for (const own of [true, false]) {
      errorType.prepareStackTrace = own ? undefined : formatter;
      for (const [kind, says] of Object.entries(PANEL_SAYS)) {
        const { v8, wasmtime } = typeof says === 'string' ? { v8: says, wasmtime: says } : says;
        let thrown: unknown = null;
        try {
          (instance.exports[kind] as () => void)();
        } catch (e) {
          thrown = e;
        }
        expect(thrown, kind).not.toBeNull();
        // A recursion's frames are all its own function.
        const place = kind === 'stack' ? 'in do_stack(), called from do_stack()' : `in do_${kind}()`;
        expect(chipErrorText(thrown), `V8${own ? '' : ', formatted by the test runner'}, ${kind}`).toBe(`${v8}, ${place}`);
        expect(chipErrorText(WASMTIME_SAYS[kind]), `wasmtime, ${kind}`).toBe(`${wasmtime}, ${place}`);
      }
    }
  });

  it("reads Firefox's and Safari's words for each trap, as their engines' source has them", () => {
    const said: Array<[string, string]> = [
      // SpiderMonkey (Firefox), js/public/friend/ErrorNumbers.msg.
      ['unreachable executed', UNREACHABLE],
      ['index out of bounds', BAD_INDEX], // a memory access, or a call past the table
      ['integer divide by zero', DIVIDE_BY_ZERO],
      ['integer overflow', INTEGER_OVERFLOW], // a division, or a float too large
      ['invalid conversion to integer', BAD_CONVERSION],
      ['too much recursion', OUT_OF_STACK],
      ['indirect call to null', BAD_POINTER],
      ['indirect call signature mismatch', BAD_POINTER],
      ['table index out of bounds', BAD_POINTER],
      // JavaScriptCore (Safari), Source/JavaScriptCore/wasm/WasmExceptionType.h,
      // which ends a message with the JavaScript that called the module.
      ["Unreachable code should not be executed (evaluating 'fire(userData)')", UNREACHABLE],
      ["Out of bounds memory access (near '...fire(userData)...')", OUTSIDE_MEMORY],
      ['Division by zero', DIVIDE_BY_ZERO],
      ['Integer overflow', DIVISION_OVERFLOW],
      ['Out of bounds Trunc operation', BAD_CONVERSION],
      ['Maximum call stack size exceeded.', OUT_OF_STACK],
      ['Out of bounds call_indirect', BAD_POINTER],
      ['Out of bounds table access', BAD_POINTER],
      ['call_indirect to a signature that does not match', BAD_POINTER],
      ['call_indirect to a null table entry', BAD_POINTER],
    ];
    for (const [words, sentence] of said) {
      const e = new WebAssembly.RuntimeError(words);
      e.stack = '';
      expect(chipErrorText(e), words).toBe(sentence);
    }
  });

  it('gives any other error its own first words', () => {
    expect(chipErrorText(new Error('the board is not running'))).toBe('the board is not running');
    expect(chipErrorText('\n  unknown import: `env::foo` has not been defined\nmore')).toBe(
      'unknown import: `env::foo` has not been defined',
    );
    // A trap it has no words for keeps wasmtime's, without the backtrace; a
    // frame without a name names no function.
    expect(
      chipErrorText(
        'error while executing at wasm backtrace:\n    0:     0x38 - <unknown>!<wasm function 3>\n\nCaused by:\n    wasm trap: interrupt\n',
      ),
    ).toBe('interrupt');
  });

  it("names no function for a frame that is not the chip's", () => {
    const e = new Error('unreachable');
    e.stack = 'RuntimeError: unreachable\n    at Object.vx_log (ChipRuntime.ts:10:5)\n    at tick (wasm://wasm/1:wasm-function[1]:0x1)';
    expect(chipErrorText(e)).toBe(UNREACHABLE);
    e.stack = 'RuntimeError: unreachable\n    at Chip::tick() (wasm://wasm/1:wasm-function[1]:0x1)';
    expect(chipErrorText(e)).toBe(`${UNREACHABLE}, in Chip::tick()`);
  });

  it("names the chip's function from each engine's stack, not abort(), the library or the module", () => {
    // check() asserts, called from sample(), in a chip the app compiled (its
    // module is "chip.wasm"): abort(), called from __assert_fail(), called
    // from check(). V8's and wasmtime's lines are as they wrote them for
    // fixtures/chip-traps/asserts.wasm; Firefox's and Safari's as their
    // engines' source writes them.
    const firefox = (name: string, index: number, at: string) =>
      `${name}@http://localhost:5173/src/simulation/customChips/ChipRuntime.ts line 472 > WebAssembly.compile:wasm-function[${index}]:${at}`;
    const js = '_fireTimer@http://localhost:5173/src/simulation/customChips/ChipRuntime.ts:650:17';
    const stacks: Array<[string, string, string[]]> = [
      [
        'V8',
        'unreachable',
        [
          'RuntimeError: unreachable',
          '    at chip.wasm.abort (wasm://wasm/chip.wasm-00012e6a:wasm-function[9]:0x22f)',
          '    at chip.wasm.__assert_fail (wasm://wasm/chip.wasm-00012e6a:wasm-function[10]:0x278)',
          '    at chip.wasm.check (wasm://wasm/chip.wasm-00012e6a:wasm-function[8]:0x224)',
          '    at chip.wasm.sample (wasm://wasm/chip.wasm-00012e6a:wasm-function[4]:0x240)',
          '    at ChipInstance._fireTimer (http://localhost:5173/src/simulation/customChips/ChipRuntime.ts:650:17)',
          '    at chip.wasm.tick (wasm://wasm/chip.wasm-00012e6a:wasm-function[5]:0x260)',
        ],
      ],
      [
        'Firefox',
        'unreachable executed',
        [
          firefox('chip.wasm.abort', 9, '0x22f'),
          firefox('chip.wasm.__assert_fail', 10, '0x278'),
          firefox('chip.wasm.check', 8, '0x224'),
          firefox('chip.wasm.sample', 4, '0x240'),
          js,
          firefox('chip.wasm.tick', 5, '0x260'),
        ],
      ],
      [
        'Safari 26.1',
        "Unreachable code should not be executed (evaluating 'fire(userData)')",
        [
          'chip.wasm.wasm-function[abort]@[wasm code]',
          'chip.wasm.wasm-function[__assert_fail]@[wasm code]',
          'chip.wasm.wasm-function[check]@[wasm code]',
          'chip.wasm.wasm-function[sample]@[wasm code]',
          'wasm-stub@[wasm code]',
          js,
        ],
      ],
      [
        'Safari 26.2',
        "Unreachable code should not be executed (evaluating 'fire(userData)')",
        [
          'abort@chip.wasm:wasm-function[9]',
          '__assert_fail@chip.wasm:wasm-function[10]',
          'check@chip.wasm:wasm-function[8]',
          'sample@chip.wasm:wasm-function[4]',
          js,
        ],
      ],
    ];
    for (const [engine, message, lines] of stacks) {
      const e = new WebAssembly.RuntimeError(message);
      e.stack = lines.join('\n');
      expect(chipErrorText(e), engine).toBe(`${UNREACHABLE}, in check(), called from sample()`);
    }
    const wasmtime =
      'error while executing at wasm backtrace:\n    0:    0x22f - chip.wasm!abort\n' +
      '    1:    0x278 - chip.wasm!__assert_fail\n    2:    0x224 - chip.wasm!check\n' +
      '    3:    0x240 - chip.wasm!sample\n\n' +
      'Caused by:\n    wasm trap: wasm `unreachable` instruction executed\n';
    expect(chipErrorText(wasmtime), 'wasmtime').toBe(`${UNREACHABLE}, in check(), called from sample()`);
  });

  it('names no function where the engine gives its frame no name, as it could be any', () => {
    const firefox = (name: string, index: number) =>
      `${name}@http://localhost:5173/src/simulation/customChips/ChipRuntime.ts line 472 > WebAssembly.compile:wasm-function[${index}]:0x38`;
    // A function without a name, called from sample(): as V8 and wasmtime
    // wrote it (fixtures recorded for velxio-prod #506), and as Firefox's and
    // Safari's source writes it, in a module with a name and in one without.
    const stacks: Array<[string, string, string[]]> = [
      ['V8', 'unreachable', ['RuntimeError: unreachable', '    at wasm://wasm/e63b2416:wasm-function[0]:0x2a', '    at named (wasm://wasm/e63b2416:wasm-function[1]:0x2e)']],
      ['V8, chip.wasm', 'unreachable', ['RuntimeError: unreachable', '    at chip.wasm (wasm://wasm/chip.wasm-105d1d62:wasm-function[1]:0x38)', '    at chip.wasm.sample (wasm://wasm/chip.wasm-105d1d62:wasm-function[2]:0x3c)']],
      ['Firefox', 'unreachable executed', [firefox('', 1), firefox('sample', 2)]],
      ['Firefox, chip.wasm', 'unreachable executed', [firefox('chip.wasm.', 1), firefox('chip.wasm.sample', 2)]],
      ['Safari 26.1', 'Unreachable code should not be executed', ['<?>.wasm-function[1]@[wasm code]', '<?>.wasm-function[sample]@[wasm code]']],
      ['Safari 26.1, chip.wasm', 'Unreachable code should not be executed', ['chip.wasm.wasm-function[]@[wasm code]', 'chip.wasm.wasm-function[sample]@[wasm code]']],
      ['Safari 26.2', 'Unreachable code should not be executed', ['1@wasm-function[1]', 'sample@wasm-function[2]']],
      ['Safari 26.2, chip.wasm', 'Unreachable code should not be executed', ['@chip.wasm:wasm-function[1]', 'sample@chip.wasm:wasm-function[2]']],
    ];
    for (const [engine, message, lines] of stacks) {
      const e = new WebAssembly.RuntimeError(message);
      e.stack = lines.join('\n');
      expect(chipErrorText(e), engine).toBe(UNREACHABLE);
    }
    const wasmtime =
      'error while executing at wasm backtrace:\n    0:     0x38 - chip.wasm!<wasm function 1>\n' +
      '    1:     0x3c - chip.wasm!sample\n\nCaused by:\n    wasm trap: wasm `unreachable` instruction executed\n';
    expect(chipErrorText(wasmtime), 'wasmtime').toBe(UNREACHABLE);
    // A function of the chip's own, called from one without a name: only its own.
    const e = new WebAssembly.RuntimeError('unreachable');
    e.stack = [
      'RuntimeError: unreachable',
      '    at chip.wasm.check (wasm://wasm/chip.wasm-105d1d62:wasm-function[0]:0x34)',
      '    at chip.wasm (wasm://wasm/chip.wasm-105d1d62:wasm-function[1]:0x38)',
    ].join('\n');
    expect(chipErrorText(e)).toBe(`${UNREACHABLE}, in check()`);
    // Safari's own step between JavaScript and the module is none of the chip's.
    e.stack = ['check@chip.wasm:wasm-function[0]', 'wasm-stub@chip.wasm:wasm-function[1]', 'sample@chip.wasm:wasm-function[2]'].join('\n');
    expect(chipErrorText(e)).toBe(`${UNREACHABLE}, in check()`);
  });
});

describe('markChipFaults', () => {
  it('marks only its own chip, and leaves an element it never marked alone', () => {
    const el = document.createElement('div');
    el.setAttribute('title', 'mine');
    el.style.outline = '1px dotted blue';
    const off = markChipFaults(el, 'out-chip');
    window.dispatchEvent(
      new CustomEvent<ChipFaultDetail>(CHIP_FAULT_EVENT, { detail: { componentId: 'other-chip', message: 'no' } }),
    );
    expect(el.dataset.chipFault).toBeUndefined();
    off();
    expect(el.getAttribute('title')).toBe('mine');
    expect(el.style.outline).toBe('1px dotted blue');
  });

  it('takes its mark away when the chip starts again, and marks it again after', () => {
    const el = document.createElement('div');
    el.setAttribute('title', 'mine');
    offs.push(markChipFaults(el, 'out-chip'));
    const send = (message: string | null) =>
      window.dispatchEvent(
        new CustomEvent<ChipFaultDetail>(CHIP_FAULT_EVENT, { detail: { componentId: 'out-chip', message } }),
      );
    send('The chip did not start: x');
    expect(el.dataset.chipFault).toBe('The chip did not start: x');
    send(null);
    expect(el.dataset.chipFault).toBeUndefined();
    expect(el.getAttribute('title')).toBe('mine');
    expect(el.style.outline).toBe('');
    send('The chip did not start: y');
    expect(el.getAttribute('title')).toBe('The chip did not start: y');
  });

  it('does nothing on an element that is not one', () => {
    const off = markChipFaults({ id: 'x' } as unknown as Element, 'out-chip');
    expect(() => off()).not.toThrow();
  });
});

describe('the test modules, assembled from their source', () => {
  it('are the bytes wasmtime assembles from the same files', () => {
    const files = readdirSync(TRAPS_DIR)
      .filter((f) => f.endsWith('.wat'))
      .sort();
    expect(Object.keys(ASSEMBLED).sort()).toEqual(files);
    for (const f of files) {
      const digest = createHash('sha256')
        .update(fixture(f.replace(/\.wat$/, '')))
        .digest('hex');
      expect(digest, `${f}: this test's assembler and wat2wasm differ`).toBe(ASSEMBLED[f]);
    }
  });

  it('refuses a form it does not cover, rather than build another module', () => {
    expect(() => assembleWat('(module (func (drop (i32.mul (i32.const 1) (i32.const 2)))))')).toThrow(
      'not covered: i32.mul',
    );
    expect(() => assembleWat('(module (func $f) (start $f))')).toThrow('not covered: start');
    expect(() => assembleWat('(module (func (param $x i32)))')).toThrow('named params are not');
    expect(() => assembleWat('(module (func (local $x i32)))')).toThrow('named locals are not');
    expect(() => assembleWat('(module (func (local i32) (drop (local.get $x))))')).toThrow('a named local');
    expect(() => assembleWat('(module (global (mut i32 i32) (i32.const 0)))')).toThrow('a global type not covered');
    expect(() => assembleWat('(module (global v128 (i32.const 0)))')).toThrow('a global type not covered');
  });
});
