/**
 * A compiled chip is current for its source AND for the SDK it was compiled
 * against (the server's headers, compiler and flags, reported as
 * sdk_version). ensureChipWasm used to key the stored module on the source
 * alone, so a project saved before a header fix kept running the module the
 * old header built (chip-sdk plan, G7).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const compileChip = vi.fn();
const chipSdkVersion = vi.fn();
vi.mock('../services/chipCompileService', () => ({
  compileChip: (...a: unknown[]) => compileChip(...a),
  chipSdkVersion: () => chipSdkVersion(),
}));

import { useEditorStore, chipFileGroupId } from '../store/useEditorStore';
import { useSimulatorStore } from '../store/useSimulatorStore';
import {
  ensureChipWasm,
  chipSourceHash,
  seedChipFileGroups,
  syncChipFilesOnce,
  CHIP_SOURCE_FILE,
  __resetChipFileSyncForTests,
} from '../services/chipFiles';

const CHIP_ID = 'chip-sdk-1';
const SRC = '#include "velxio-chip.h"\nvoid chip_setup(void) {} /* v1 */\n';
const SRC2 = '#include "velxio-chip.h"\nvoid chip_setup(void) {} /* v2 */\n';
const HASH = chipSourceHash(SRC);

function seed(extra: Record<string, unknown>) {
  useSimulatorStore.setState({
    components: [
      {
        id: CHIP_ID,
        metadataId: 'custom-chip',
        x: 0,
        y: 0,
        properties: {
          chipName: 'SDK Chip',
          sourceC: SRC,
          chipJson: '{"name":"SDK Chip","pins":["A"]}',
          ...extra,
        },
      } as never,
    ],
  } as never);
}

function props() {
  return useSimulatorStore.getState().components[0].properties as Record<string, unknown>;
}

function compiled(wasm: string, sdk?: string | null) {
  return { success: true, wasm_base64: wasm, stdout: '', stderr: '', error: null, byte_size: wasm.length, ...(sdk === undefined ? {} : { sdk_version: sdk }) };
}

function failed(error: string) {
  return { success: false, wasm_base64: null, stdout: '', stderr: '', error, byte_size: 0 };
}

function collect() {
  const lines: string[] = [];
  return { lines, log: (type: string, message: string) => lines.push(`${type}: ${message}`) };
}

beforeEach(() => {
  vi.clearAllMocks();
  compileChip.mockReset();
  chipSdkVersion.mockReset();
  __resetChipFileSyncForTests();
  useEditorStore.getState().deleteFileGroup(chipFileGroupId(CHIP_ID));
});

describe('ensureChipWasm keys a compiled chip on its source and its SDK', () => {
  it('reuses a module built from this source with this SDK', async () => {
    chipSdkVersion.mockResolvedValue('sdk-b');
    seed({ wasmBase64: 'STORED', sourceHash: HASH, sdkVersion: 'sdk-b' });
    expect(await ensureChipWasm(CHIP_ID)).toEqual({ ok: true });
    expect(compileChip).not.toHaveBeenCalled();
  });

  it('compiles again when the SDK changed, and stamps the new one', async () => {
    chipSdkVersion.mockResolvedValue('sdk-b');
    seed({ wasmBase64: 'STORED', sourceHash: HASH, sdkVersion: 'sdk-a' });
    compileChip.mockResolvedValue(compiled('REBUILT', 'sdk-b'));
    const { lines, log } = collect();
    expect(await ensureChipWasm(CHIP_ID, log)).toEqual({ ok: true });
    expect(compileChip).toHaveBeenCalledTimes(1);
    expect((compileChip.mock.calls[0] as unknown[])[0]).toBe(SRC);
    expect(props()).toMatchObject({ wasmBase64: 'REBUILT', sourceHash: HASH, sdkVersion: 'sdk-b' });
    expect(lines[0]).toBe('info: Compiling chip "SDK Chip" to WASM again: the chip SDK changed since its last build...');
    expect(lines.at(-1)).toMatch(/^success: /);
  });

  it('compiles a chip stored before versions existed, once', async () => {
    chipSdkVersion.mockResolvedValue('sdk-b');
    seed({ wasmBase64: 'STORED', sourceHash: HASH });
    compileChip.mockResolvedValue(compiled('REBUILT', 'sdk-b'));
    await ensureChipWasm(CHIP_ID);
    await ensureChipWasm(CHIP_ID);
    expect(compileChip).toHaveBeenCalledTimes(1);
    expect(props().sdkVersion).toBe('sdk-b');
  });

  it('leaves the source to decide when the server does not say, as before', async () => {
    chipSdkVersion.mockResolvedValue(null);
    seed({ wasmBase64: 'STORED', sourceHash: HASH, sdkVersion: 'sdk-a' });
    expect(await ensureChipWasm(CHIP_ID)).toEqual({ ok: true });
    expect(compileChip).not.toHaveBeenCalled();
  });

  it('a changed source compiles whatever the SDK says', async () => {
    chipSdkVersion.mockResolvedValue('sdk-b');
    seed({ wasmBase64: 'STORED', sourceHash: 'another-source', sdkVersion: 'sdk-b' });
    compileChip.mockResolvedValue(compiled('REBUILT', 'sdk-b'));
    const { lines, log } = collect();
    await ensureChipWasm(CHIP_ID, log);
    expect(compileChip).toHaveBeenCalledTimes(1);
    expect(lines[0]).toBe('info: Compiling chip "SDK Chip" to WASM...');
  });

  it('stamps the version the compile reports over the one asked before it', async () => {
    chipSdkVersion.mockResolvedValue('sdk-a');
    seed({ wasmBase64: '', sourceHash: '' });
    compileChip.mockResolvedValue(compiled('BUILT', 'sdk-c'));
    await ensureChipWasm(CHIP_ID);
    expect(props().sdkVersion).toBe('sdk-c');
  });

  it('stamps the asked version when the compile does not report one, and nothing when neither does', async () => {
    chipSdkVersion.mockResolvedValue('sdk-a');
    seed({ wasmBase64: '', sourceHash: '' });
    compileChip.mockResolvedValue(compiled('BUILT'));
    await ensureChipWasm(CHIP_ID);
    expect(props().sdkVersion).toBe('sdk-a');

    chipSdkVersion.mockResolvedValue(null);
    seed({ wasmBase64: '', sourceHash: '' });
    compileChip.mockResolvedValue(compiled('BUILT', null));
    await ensureChipWasm(CHIP_ID);
    expect(props().sdkVersion).toBe('');
  });
});

describe('a rebuild for a new SDK that fails', () => {
  it('keeps the stored module and says why, when the server refuses the compile', async () => {
    chipSdkVersion.mockResolvedValue('sdk-b');
    seed({ wasmBase64: 'STORED', sourceHash: HASH, sdkVersion: 'sdk-a' });
    compileChip.mockResolvedValue(failed('login_required: sign in to compile custom chips.'));
    const { lines, log } = collect();
    expect(await ensureChipWasm(CHIP_ID, log)).toEqual({ ok: true });
    expect(props()).toMatchObject({ wasmBase64: 'STORED', sourceHash: HASH, sdkVersion: 'sdk-a' });
    expect(lines.at(-1)).toBe(
      'info: Chip "SDK Chip" did not compile with the current chip SDK, so it runs the module from its last build. ' +
        'login_required: sign in to compile custom chips.',
    );
    expect(lines.some((l) => l.startsWith('error: '))).toBe(false);
  });

  it('keeps the stored module when the request throws', async () => {
    chipSdkVersion.mockResolvedValue('sdk-b');
    seed({ wasmBase64: 'STORED', sourceHash: HASH, sdkVersion: 'sdk-a' });
    compileChip.mockRejectedValue(new Error('Failed to fetch'));
    const { lines, log } = collect();
    expect(await ensureChipWasm(CHIP_ID, log)).toEqual({ ok: true });
    expect(props().wasmBase64).toBe('STORED');
    expect(lines.at(-1)).toMatch(/runs the module from its last build\. Failed to fetch$/);
  });

  it('keeps no module that is not this source\'s: a changed source that fails, fails', async () => {
    chipSdkVersion.mockResolvedValue('sdk-b');
    seed({ wasmBase64: 'STORED', sourceHash: 'another-source', sdkVersion: 'sdk-a' });
    compileChip.mockResolvedValue(failed('chip.c:2: error: expected ;'));
    const { lines, log } = collect();
    expect(await ensureChipWasm(CHIP_ID, log)).toEqual({ ok: false, error: 'chip.c:2: error: expected ;' });
    expect(lines.at(-1)).toBe('error: Chip "SDK Chip" WASM compile failed: chip.c:2: error: expected ;');
  });

  it('does not bring back a module something else cleared during the rebuild', async () => {
    chipSdkVersion.mockResolvedValue('sdk-b');
    seed({ wasmBase64: 'STORED', sourceHash: HASH, sdkVersion: 'sdk-a' });
    let failFirst!: (v: unknown) => void;
    compileChip.mockImplementationOnce(() => new Promise((res) => { failFirst = res; }));
    const done = ensureChipWasm(CHIP_ID);
    await vi.waitFor(() => expect(compileChip).toHaveBeenCalledTimes(1));
    useSimulatorStore.getState().updateComponent(CHIP_ID, {
      properties: { ...props(), wasmBase64: '', sourceHash: '' },
    } as never);
    failFirst(failed('login_required: sign in to compile custom chips.'));
    expect(await done).toEqual({ ok: false, error: 'login_required: sign in to compile custom chips.' });
    expect(props().wasmBase64).toBe('');
  });

  it('compiles the new source when the source changed during the failed rebuild', async () => {
    chipSdkVersion.mockResolvedValue('sdk-b');
    seed({ wasmBase64: 'STORED', sourceHash: HASH, sdkVersion: 'sdk-a' });
    seedChipFileGroups();
    let failFirst!: (v: unknown) => void;
    compileChip
      .mockImplementationOnce(() => new Promise((res) => { failFirst = res; }))
      .mockResolvedValueOnce(compiled('V2', 'sdk-b'));
    const done = ensureChipWasm(CHIP_ID);
    await vi.waitFor(() => expect(compileChip).toHaveBeenCalledTimes(1));

    // The student edits chip.c while the rebuild runs: the sync clears the
    // stored module, which is no longer this source's.
    const gid = chipFileGroupId(CHIP_ID);
    const src = useEditorStore.getState().fileGroups[gid].find((f) => f.name === CHIP_SOURCE_FILE)!;
    useEditorStore.getState().updateGroupFile(gid, src.id, SRC2);
    syncChipFilesOnce();
    expect(props().wasmBase64).toBe('');

    failFirst(failed('login_required: sign in to compile custom chips.'));
    expect(await done).toEqual({ ok: true });
    expect(compileChip).toHaveBeenCalledTimes(2);
    expect((compileChip.mock.calls[1] as unknown[])[0]).toBe(SRC2);
    expect(props()).toMatchObject({ sourceC: SRC2, wasmBase64: 'V2', sourceHash: chipSourceHash(SRC2), sdkVersion: 'sdk-b' });
  });
});
