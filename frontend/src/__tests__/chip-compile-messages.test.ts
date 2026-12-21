/**
 * A chip that does not compile, or cannot start, says why where the student
 * looks (velxio-prod #500).
 *
 * A failed chip compile answered "clang exited with a non-zero status" and
 * the editor showed that line instead of clang's own messages, so a syntax
 * error in chip.c came with no line number; the file explorer's Compile
 * button only wrote to the devtools console. Now the server's sentences come
 * first, then clang's lines with the place each points to in the chip's
 * files (an editor marker), all in the compile console under the chip.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const compileChip = vi.fn();
vi.mock('../services/chipCompileService', () => ({
  compileChip: (...a: unknown[]) => compileChip(...a),
  chipSdkVersion: async () => null,
}));

import { useEditorStore, chipFileGroupId } from '../store/useEditorStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import { useCompileLogsStore } from '../store/useCompileLogsStore';
import {
  ensureChipWasm,
  chipCompilerLines,
  chipCompileLogger,
  seedChipFileGroups,
  __resetChipFileSyncForTests,
} from '../services/chipFiles';
import { ChipInstance, NO_CHIP_SETUP } from '../simulation/customChips/ChipRuntime';
import { PinManager } from '../simulation/PinManager';

const CHIP_ID = 'chip-msg-1';
const SRC = '#include "velxio-chip.h"\nvoid chip_setup(void) {\n  int x = 1\n}\n';

const CLANG = [
  "chip.c:3:12: error: expected ';' at end of declaration",
  '    3 |   int x = 1',
  '      |            ^',
  '      |            ;',
  "chip.c:2:6: warning: unused variable 'y' [-Wunused-variable]",
  'chip.c:1:1: note: in a note',
  '1 error generated.',
].join('\n');

function seed() {
  useSimulatorStore.setState({
    components: [
      {
        id: CHIP_ID,
        metadataId: 'custom-chip',
        x: 0,
        y: 0,
        properties: { chipName: 'Msg Chip', sourceC: SRC, chipJson: '{"name":"Msg Chip","pins":["A"]}', wasmBase64: '' },
      } as never,
    ],
  } as never);
  seedChipFileGroups();
}

beforeEach(() => {
  compileChip.mockReset();
  __resetChipFileSyncForTests();
  useEditorStore.getState().deleteFileGroup(chipFileGroupId(CHIP_ID));
  useCompileLogsStore.getState().clear();
  seed();
});

describe('chipCompilerLines', () => {
  it('makes clang errors and warnings point into chip.c, and the rest info', () => {
    const lines = chipCompilerLines(CLANG, CHIP_ID);
    expect(lines.map((l) => l.type)).toEqual(['error', 'info', 'info', 'info', 'warning', 'info', 'info']);
    expect(lines[0].location).toMatchObject({
      groupId: chipFileGroupId(CHIP_ID),
      name: 'chip.c',
      position: { lineNumber: 3, column: 12 },
      severity: 'error',
      message: "expected ';' at end of declaration",
    });
    expect(lines[4].location).toMatchObject({ position: { lineNumber: 2, column: 6 }, severity: 'warning' });
    expect(lines.filter((l) => l.location)).toHaveLength(2);
  });

  it('gives linker errors no location', () => {
    const lines = chipCompilerLines('wasm-ld: error: symbol exported via --export not found: chip_setup\n', CHIP_ID);
    expect(lines).toEqual([{ type: 'error', message: 'wasm-ld: error: symbol exported via --export not found: chip_setup' }]);
  });
});

describe('a chip compile that fails', () => {
  it("logs the server's sentence, then clang's lines with their places, and returns the first located error", async () => {
    compileChip.mockResolvedValue({
      success: false,
      wasm_base64: null,
      stdout: '',
      stderr: CLANG,
      error: "The chip did not compile: the compiler's messages give the line of each error.",
      byte_size: 0,
    });
    const logged: Array<[string, string, unknown]> = [];
    const r = await ensureChipWasm(CHIP_ID, (type, message, location) => logged.push([type, message, location]));
    expect(r).toEqual({ ok: false, error: "chip.c:3:12: error: expected ';' at end of declaration" });
    expect(logged[0][0]).toBe('info');
    expect(logged[1]).toEqual([
      'error',
      'Chip "Msg Chip" WASM compile failed: The chip did not compile: the compiler\'s messages give the line of each error.',
      undefined,
    ]);
    expect(logged[2][0]).toBe('error');
    expect(logged[2][1]).toBe("chip.c:3:12: error: expected ';' at end of declaration");
    expect(logged[2][2]).toMatchObject({ position: { lineNumber: 3, column: 12 } });
    expect(logged.slice(2).map((l) => l[0])).toEqual(['error', 'info', 'info', 'info', 'warning', 'info', 'info']);
  });

  it('logs every sentence of a module the simulators cannot start, one line each', async () => {
    compileChip.mockResolvedValue({
      success: false,
      wasm_base64: null,
      stdout: '',
      stderr: '',
      error: 'The chip calls sleep(), usleep() or nanosleep(), which a chip cannot use.\nThe chip calls helper(), which is defined neither in the chip nor in the chip API.',
      byte_size: 0,
    });
    const logged: Array<[string, string]> = [];
    const r = await ensureChipWasm(CHIP_ID, (type, message) => logged.push([type, message]));
    expect(r.error).toBe('The chip calls sleep(), usleep() or nanosleep(), which a chip cannot use.');
    expect(logged.slice(1)).toEqual([
      ['error', 'Chip "Msg Chip" WASM compile failed: The chip calls sleep(), usleep() or nanosleep(), which a chip cannot use.'],
      ['error', 'The chip calls helper(), which is defined neither in the chip nor in the chip API.'],
    ]);
  });

  it("heads the log with the compiler's first error when the server says nothing", async () => {
    compileChip.mockResolvedValue({ success: false, wasm_base64: null, stdout: '', stderr: CLANG, error: null, byte_size: 0 });
    const logged: string[] = [];
    const r = await ensureChipWasm(CHIP_ID, (_type, message) => logged.push(message));
    expect(r.error).toBe("chip.c:3:12: error: expected ';' at end of declaration");
    expect(logged[1]).toBe('Chip "Msg Chip" WASM compile failed: chip.c:3:12: error: expected \';\' at end of declaration');
  });

  it('returns an error that points nowhere when no error points into the chip', async () => {
    compileChip.mockResolvedValue({
      success: false,
      wasm_base64: null,
      stdout: '',
      stderr: 'wasm-ld: error: chip.o: undefined symbol: main\n',
      error: null,
      byte_size: 0,
    });
    const r = await ensureChipWasm(CHIP_ID, () => {});
    expect(r.error).toBe('wasm-ld: error: chip.o: undefined symbol: main');
  });
});

describe('chipCompileLogger', () => {
  it("writes under the chip's section and replaces only the chip's earlier lines", () => {
    useCompileLogsStore.getState().appendLogs([
      { timestamp: new Date(), type: 'error', message: 'old chip line', target: { id: CHIP_ID, label: 'Msg Chip', kind: 'chip' } },
      { timestamp: new Date(), type: 'error', message: 'a board line', target: { id: 'uno', label: 'Uno', kind: 'board' } },
    ]);
    const log = chipCompileLogger(CHIP_ID);
    expect(useCompileLogsStore.getState().logs.map((l) => l.message)).toEqual(['a board line']);
    const location = chipCompilerLines(CLANG, CHIP_ID)[0].location;
    log('error', 'new line', location);
    const logs = useCompileLogsStore.getState().logs;
    expect(logs.map((l) => l.message)).toEqual(['a board line', 'new line']);
    expect(logs[1]).toMatchObject({ type: 'error', target: { id: CHIP_ID, label: 'Msg Chip', kind: 'chip' }, location });
  });

  it('gives a compile with nothing to say its own clean slate', async () => {
    compileChip.mockResolvedValue({ success: true, wasm_base64: 'AAAA', stdout: '', stderr: '', error: null, byte_size: 3 });
    useCompileLogsStore.getState().appendLogs([
      { timestamp: new Date(), type: 'error', message: 'stale', target: { id: CHIP_ID, label: 'Msg Chip', kind: 'chip' } },
    ]);
    await ensureChipWasm(CHIP_ID, chipCompileLogger(CHIP_ID));
    const logs = useCompileLogsStore.getState().logs;
    expect(logs.some((l) => l.message === 'stale')).toBe(false);
    expect(logs.at(-1)).toMatchObject({ type: 'success' });
  });
});

describe('the browser runtime, for a module compiled before the compile checked it', () => {
  const make = (hex: string) =>
    ChipInstance.create({
      wasm: new Uint8Array(hex.match(/../g)!.map((b) => parseInt(b, 16))),
      componentId: 'old-chip',
      pinManager: new PinManager(),
      wires: new Map(),
      attrs: new Map(),
      strAttrs: new Map(),
      log: () => {},
    });

  it('says a module without chip_setup cannot start, and what to write', async () => {
    const chip = await make('0061736d01000000');
    expect(() => chip.start()).toThrow(NO_CHIP_SETUP);
    expect(NO_CHIP_SETUP).toContain('void chip_setup(void)');
    chip.dispose();
  });

  it('says "a function" for one import the simulator does not provide', async () => {
    // (import "env" "unknown_fn" (func))
    const hex = '0061736d01000000' + '010401600000' + '021201' + '03656e76' + '0a756e6b6e6f776e5f666e' + '0000';
    await expect(make(hex)).rejects.toThrow(
      'The chip needs a function the simulator does not provide (env.unknown_fn). ' +
        'Compile the chip again: the compile log says what in its source to change.',
    );
  });

  it('names the imports the simulator does not provide and says to compile again', async () => {
    // (import "env" "unknown_fn" (func)) and
    // (import "wasi_snapshot_preview1" "poll_oneoff" (func))
    const hex =
      '0061736d01000000' +
      '010401600000' +
      '023702' +
      '03656e76' + '0a756e6b6e6f776e5f666e' + '0000' +
      '16776173695f736e617073686f745f70726576696577310b706f6c6c5f6f6e656f6666' + '0000';
    await expect(make(hex)).rejects.toThrow(
      'The chip needs functions the simulator does not provide (env.unknown_fn, wasi_snapshot_preview1.poll_oneoff). ' +
        'Compile the chip again: the compile log says what in its source to change.',
    );
  });
});
