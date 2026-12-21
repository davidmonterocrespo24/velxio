/**
 * Frontend wrapper for POST /api/compile-chip — compiles a Velxio custom-chip
 * C source to a base64-encoded WASM blob via the backend.
 */

export interface ChipCompileResult {
  success: boolean;
  wasm_base64: string | null;
  stdout: string;
  stderr: string;
  error: string | null;
  byte_size: number;
  /** The SDK the module was compiled against (ChipCompileStatus.sdk_version). */
  sdk_version?: string | null;
}

export interface ChipCompileStatus {
  available: boolean;
  wasi_sdk: string | null;
  sdk_include: string | null;
  /**
   * What a compiled chip is made of besides its source (the SDK headers, the
   * compiler, the flags), as a short hash. A server older than the field
   * leaves it out.
   */
  sdk_version?: string | null;
}

const BASE = '/api/compile-chip';

let sdkVersionAsked: Promise<string | null> | null = null;

export async function compileChip(source: string, chipJson?: string): Promise<ChipCompileResult> {
  const res = await fetch(`${BASE}/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ source, chip_json: chipJson ?? null }),
  });
  if (!res.ok) {
    const text = await res.text();
    return {
      success: false,
      wasm_base64: null,
      stdout: '',
      stderr: '',
      // Hosted deployments gate this route behind login (401) — surface a
      // human instruction instead of a raw status line.
      error: res.status === 401
        ? 'login_required: sign in to compile custom chips.'
        : `HTTP ${res.status}: ${text}`,
      byte_size: 0,
    };
  }
  const result = (await res.json()) as ChipCompileResult;
  // A compile says which SDK it used: newer than the asked one when the
  // server was updated since, so later checks compare against it.
  if (typeof result.sdk_version === 'string' && result.sdk_version) {
    sdkVersionAsked = Promise.resolve(result.sdk_version);
  }
  return result;
}

export async function chipCompileStatus(): Promise<ChipCompileStatus> {
  const res = await fetch(`${BASE}/status`, { credentials: 'include' });
  return (await res.json()) as ChipCompileStatus;
}

/**
 * The server's SDK version (ChipCompileStatus.sdk_version), asked once per
 * page. null when the server does not say (one older than the field) or
 * cannot be reached; an unreachable server is asked again next time.
 */
export function chipSdkVersion(): Promise<string | null> {
  if (!sdkVersionAsked) {
    const asked = chipCompileStatus().then(
      (s) => (typeof s?.sdk_version === 'string' && s.sdk_version ? s.sdk_version : null),
      () => {
        sdkVersionAsked = null;
        return null;
      },
    );
    sdkVersionAsked = asked;
  }
  return sdkVersionAsked;
}

/** Forget the asked version (tests). */
export function __resetChipSdkVersionForTests(): void {
  sdkVersionAsked = null;
}
