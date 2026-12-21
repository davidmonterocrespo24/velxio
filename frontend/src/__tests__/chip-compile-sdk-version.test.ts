/**
 * chipSdkVersion() asks the server which SDK it compiles chips with
 * (GET /api/compile-chip/status, sdk_version) once per page, and a compile
 * that reports another one replaces it: the server was updated since.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  chipSdkVersion,
  compileChip,
  __resetChipSdkVersionForTests,
} from '../services/chipCompileService';

const fetchMock = vi.fn();

function json(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body) };
}

beforeEach(() => {
  __resetChipSdkVersionForTests();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('chipSdkVersion', () => {
  it('asks the status route once and remembers the answer', async () => {
    fetchMock.mockResolvedValue(json({ available: true, wasi_sdk: '/opt/wasi-sdk', sdk_include: '/app/sdk', sdk_version: '0123456789abcdef' }));
    expect(await chipSdkVersion()).toBe('0123456789abcdef');
    expect(await chipSdkVersion()).toBe('0123456789abcdef');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe('/api/compile-chip/status');
  });

  it('is null for a server older than the field', async () => {
    fetchMock.mockResolvedValue(json({ available: true, wasi_sdk: null, sdk_include: null }));
    expect(await chipSdkVersion()).toBeNull();
  });

  it('is null for a server that cannot be reached, and asks again next time', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(await chipSdkVersion()).toBeNull();
    fetchMock.mockResolvedValueOnce(json({ available: true, sdk_version: 'fedcba9876543210' }));
    expect(await chipSdkVersion()).toBe('fedcba9876543210');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('is null when the answer is not JSON (a shell that serves its index page)', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token '<'"); } });
    expect(await chipSdkVersion()).toBeNull();
  });

  it('takes the version a compile reports over the one asked before', async () => {
    fetchMock.mockResolvedValueOnce(json({ available: true, sdk_version: 'aaaaaaaaaaaaaaaa' }));
    expect(await chipSdkVersion()).toBe('aaaaaaaaaaaaaaaa');
    fetchMock.mockResolvedValueOnce(json({ success: true, wasm_base64: 'AA==', stdout: '', stderr: '', error: null, byte_size: 1, sdk_version: 'bbbbbbbbbbbbbbbb' }));
    const r = await compileChip('void chip_setup(void) {}\n');
    expect(r.sdk_version).toBe('bbbbbbbbbbbbbbbb');
    expect(await chipSdkVersion()).toBe('bbbbbbbbbbbbbbbb');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('a compile without a version leaves the asked one', async () => {
    fetchMock.mockResolvedValueOnce(json({ available: true, sdk_version: 'aaaaaaaaaaaaaaaa' }));
    await chipSdkVersion();
    fetchMock.mockResolvedValueOnce(json({ success: false, wasm_base64: null, stdout: '', stderr: 'x', error: "The chip did not compile: the compiler's messages give the line of each error.", byte_size: 0 }));
    await compileChip('nope');
    expect(await chipSdkVersion()).toBe('aaaaaaaaaaaaaaaa');
  });
});
