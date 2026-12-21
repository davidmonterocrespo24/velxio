"""
A chip that cannot run says why at compile time, in the chip's terms.

A chip is linked with --allow-undefined, so a function nobody defines, or a C
library call no simulator provides (usleep needs WASI's poll_oneoff, fopen
its path_open), did not fail the build: it became an import and the chip
failed when a simulator tried to start it, with "Chip WASM imports missing in
host ... Extend WasiShim or ChipRuntime" in the tab and a KeyError in the
worker. And a failed compile answered "clang exited with a non-zero status",
which the editor showed in place of clang's own messages (velxio-prod #500).

Run from the repo root:
    python -m pytest test/backend/unit/test_chip_compile_messages.py -v
"""
from __future__ import annotations

import asyncio
import re
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).parent.parent.parent.parent
sys.path.insert(0, str(ROOT / 'backend'))

from app.services import chip_compile  # noqa: E402
from app.services.chip_compile import ChipCompileService, sdk_version  # noqa: E402
from app.services.chip_module_check import (  # noqa: E402
    HOST_WASI,
    NO_CHIP_INIT,
    NO_CHIP_SETUP,
    NO_WOKWI_API,
    TWO_CHIP_SETUPS,
    check_chip_module,
    declared_functions,
    explain_build_error,
    missing_imports_sentence,
    module_interface,
)

wasmtime = pytest.importorskip('wasmtime')

SDK = ROOT / 'backend' / 'sdk'
API = declared_functions(SDK)


def chip(imports: str = '', exports: str = '(func (export "chip_setup"))') -> bytes:
    """A module with the given import and export lines."""
    return wasmtime.wat2wasm(f'(module {imports} {exports})')


def env(name: str) -> str:
    return f'(import "env" "{name}" (func))'


def wasi(name: str, ns: str = 'wasi_snapshot_preview1') -> str:
    return f'(import "{ns}" "{name}" (func))'


# ── Reading a module ─────────────────────────────────────────────────────────

def test_the_module_reader_sees_every_import_and_export():
    wasm = wasmtime.wat2wasm('''(module
      (import "env" "memory" (memory 2 16))
      (import "env" "vx_pin_read" (func (param i32) (result i32)))
      (import "env" "tbl" (table 1 funcref))
      (import "env" "g" (global i32))
      (import "wasi_snapshot_preview1" "fd_write" (func (param i32 i32 i32 i32) (result i32)))
      (func (export "chip_setup"))
      (memory (export "mem2") 1)
      (global (export "gl") i32 (i32.const 0)))''')
    imports, exports = module_interface(wasm)
    assert imports == [('env', 'memory', 2), ('env', 'vx_pin_read', 0), ('env', 'tbl', 1),
                       ('env', 'g', 3), ('wasi_snapshot_preview1', 'fd_write', 0)]
    assert exports == [('chip_setup', 0), ('mem2', 2), ('gl', 3)]


def test_bytes_that_are_not_a_module_get_a_sentence_not_a_traceback():
    assert check_chip_module(b'not wasm', API) == [
        'The compiler produced a module the simulator cannot read (not a WebAssembly module).'
    ]
    assert len(check_chip_module(b'\0asm\1\0\0\0\x07\x05', API)) == 1


# ── What a chip may import ───────────────────────────────────────────────────

def test_a_chip_that_imports_only_the_api_and_the_host_wasi_passes():
    imports = ('(import "env" "memory" (memory 2 16))' + env('vx_pin_register') + env('vx_timer_start')
               + ''.join(wasi(n) for n in sorted(HOST_WASI)) + wasi('fd_write', 'wasi_unstable'))
    assert check_chip_module(chip(imports), API) == []


def test_no_chip_setup():
    assert check_chip_module(chip(exports='(func (export "setup"))'), API) == [NO_CHIP_SETUP]


def exporting_twice(name: str) -> bytes:
    """One function exported twice under `name`: what wasm-ld writes for
    export_name("chip_setup") on chip_init beside the compat's chip_setup.
    wat2wasm refuses to build it, so it is written out by hand."""
    entry = bytes([len(name)]) + name.encode() + b'\x00\x00'
    exports = b'\x02' + entry * 2
    return (b'\0asm\1\0\0\0' + bytes.fromhex('010401600000') + bytes.fromhex('03020100')
            + b'\x07' + bytes([len(exports)]) + exports + bytes.fromhex('0a040102000b'))


def test_two_exports_named_chip_setup():
    assert module_interface(exporting_twice('chip_setup'))[1] == [('chip_setup', 0), ('chip_setup', 0)]
    assert check_chip_module(exporting_twice('chip_setup'), API) == [TWO_CHIP_SETUPS]


def test_two_exports_of_another_name():
    assert check_chip_module(exporting_twice('helper') + b'', API) == [
        NO_CHIP_SETUP,
        'The chip exports two things named helper, so no simulator can load it: keep one export_name("helper").',
    ]


def test_a_wokwi_chip_without_chip_init():
    assert check_chip_module(chip(env('chip_init')), API) == [NO_CHIP_INIT]


def test_a_function_nobody_defines_is_named():
    problems = check_chip_module(chip(env('read_sensor') + env('vx_pin_raed')), API)
    assert problems == [
        'The chip calls read_sensor(), which is defined neither in the chip nor in the chip API. '
        'Check its spelling, or write the function.',
        'The chip calls vx_pin_raed(), which is defined neither in the chip nor in the chip API. '
        'Check its spelling, or write the function.',
    ]


def test_sleeping_is_explained_with_what_to_do_instead():
    [problem] = check_chip_module(chip(wasi('poll_oneoff')), API)
    assert problem.startswith('The chip calls sleep(), usleep() or nanosleep(), which a chip cannot use')
    assert 'vx_timer_start' in problem and "WASI's poll_oneoff" in problem


def test_file_calls_share_one_sentence_and_name_every_call_once():
    [problem] = check_chip_module(chip(wasi('path_open') + wasi('fd_filestat_get') + wasi('path_open', 'wasi_unstable')), API)
    assert problem.startswith('The chip calls fopen() or another file function')
    assert problem.endswith("(It needs WASI's path_open, fd_filestat_get, which the simulator does not provide.)")


def test_sockets_threads_and_others():
    problems = check_chip_module(chip(wasi('sock_accept') + wasi('sched_yield') + wasi('proc_raise') + wasi('clock_res_get') + wasi('mystery_call')), API)
    starts = [
        'The chip calls a network socket function, ',
        'The chip calls sched_yield() or threads, ',
        'The chip calls raise(), ',
        'The chip calls clock_getres(), ',
        "The chip calls a C library function that a chip cannot use. (It needs WASI's mystery_call,",
    ]
    assert len(problems) == len(starts)
    for problem, start in zip(problems, starts):
        assert problem.startswith(start), problem


def test_a_module_from_elsewhere_is_named():
    assert check_chip_module(chip('(import "spectest" "print" (func))'), API) == [
        'The chip imports spectest.print, which no simulator provides.'
    ]


def test_every_problem_is_reported_in_one_go():
    problems = check_chip_module(chip(env('helper') + wasi('poll_oneoff'), exports=''), API)
    assert problems[0] == NO_CHIP_SETUP and len(problems) == 3


def test_a_link_without_chip_setup_is_explained():
    stderr = ('wasm-ld: error: symbol exported via --export not found: chip_setup\n'
              'clang: error: linker command failed with exit code 1 (use -v to see invocation)\n')
    assert explain_build_error(stderr) == NO_CHIP_SETUP
    assert explain_build_error('chip.c:3:1: error: expected identifier') is None
    assert explain_build_error('') is None


# What clang says for a chip written for Wokwi on a server whose SDK is
# velxio-chip.h alone (wasi-sdk 22 and 32 alike).
WOKWI_HEADER_MISSING = (
    "chip.c:1:10: fatal error: 'wokwi-api.h' file not found\n"
    '    1 | #include "wokwi-api.h"\n'
    "      |          ^~~~~~~~~~~~~\n"
    "1 error generated.\n"
)


def test_a_chip_written_for_wokwi_on_a_server_without_its_api_is_explained():
    assert explain_build_error(WOKWI_HEADER_MISSING) == NO_WOKWI_API
    assert explain_build_error(WOKWI_HEADER_MISSING.replace("'wokwi-api.h'", "'wokwi/wokwi-api.h'")) == NO_WOKWI_API


def test_another_missing_header_keeps_clangs_own_message():
    for other in ('ow.h', 'my-wokwi-api.h', 'wokwi-api.hpp'):
        assert explain_build_error(WOKWI_HEADER_MISSING.replace('wokwi-api.h', other)) is None, other


# ── The API the check allows is the API both simulators define ──────────────

def test_the_header_declares_the_functions_both_simulators_define():
    tab = (ROOT / 'frontend' / 'src' / 'simulation' / 'customChips' / 'ChipRuntime.ts').read_text(encoding='utf-8')
    start = tab.index('private _buildVelxioImports(')
    tab_names = set(re.findall(r'^\s+(vx_[a-z0-9_]+)\s*:', tab[start:tab.index('\n  }\n', start)], re.M))
    worker = (ROOT / 'backend' / 'app' / 'services' / 'wasm_chip_runtime.py').read_text(encoding='utf-8')
    worker_names = set(re.findall(r'"(vx_[a-z0-9_]+)":\s*\(\s*wasmtime\.FuncType', worker))
    assert len(API) >= 30
    assert API == tab_names, (sorted(API - tab_names), sorted(tab_names - API))
    assert API == worker_names, (sorted(API - worker_names), sorted(worker_names - API))


def test_the_wasi_calls_allowed_are_the_ones_both_simulators_define():
    shim = (ROOT / 'frontend' / 'src' / 'simulation' / 'customChips' / 'WasiShim.ts').read_text(encoding='utf-8')
    start = shim.index('imports(')
    tab_names = set(re.findall(r'^\s+([a-z_]+):\s*this\.', shim[start:start + 2000], re.M))
    worker = (ROOT / 'backend' / 'app' / 'services' / 'wasm_chip_runtime.py').read_text(encoding='utf-8')
    worker_names = set(re.findall(r'define_func\(ns,\s*"([a-z_]+)"', worker))
    assert HOST_WASI == tab_names == worker_names


def test_declared_functions_reads_every_header_in_the_folder(tmp_path):
    (tmp_path / 'sub').mkdir()
    (tmp_path / 'a.h').write_text('extern int  vx_one(void);\nint not_extern(void);\n#define X(a) a\n', encoding='utf-8')
    (tmp_path / 'sub' / 'b.h').write_text('  extern const char *helper_two (int x);\n', encoding='utf-8')
    (tmp_path / 'c.txt').write_text('extern int ignored(void);\n', encoding='utf-8')
    assert declared_functions(tmp_path) == {'vx_one', 'helper_two'}
    assert declared_functions(None) == frozenset()


# ── The compile says it ─────────────────────────────────────────────────────

def service(tmp_path) -> ChipCompileService:
    svc = ChipCompileService()
    svc.wasi_sdk = tmp_path / 'wasi'
    svc.wasi_sdk.mkdir()
    svc.sdk_include = SDK
    svc.available = True
    svc.sdk_version = sdk_version(SDK, svc.wasi_sdk)
    svc.env_functions = declared_functions(SDK)
    return svc


def fake_clang(monkeypatch, wasm: bytes | None, returncode: int = 0, stderr: str = ''):
    seen = {}

    def run(cmd, **kw):
        seen['cmd'], seen['cwd'] = cmd, kw.get('cwd')
        if wasm is not None:
            Path(cmd[cmd.index('-o') + 1]).write_bytes(wasm)
        return subprocess.CompletedProcess(cmd, returncode, stdout='', stderr=stderr)

    monkeypatch.setattr(chip_compile.subprocess, 'run', run)
    return seen


def test_clang_compiles_chip_c_by_its_own_name_in_its_folder(tmp_path, monkeypatch):
    seen = fake_clang(monkeypatch, chip())
    r = asyncio.run(service(tmp_path).compile('void chip_setup(void) {}\n'))
    assert r['success'] is True
    assert 'chip.c' in seen['cmd'] and not any(a.endswith('/chip.c') or a.endswith('\\chip.c') for a in seen['cmd'])
    assert (Path(seen['cwd']) / 'chip.c').name == 'chip.c'


def test_a_module_the_simulators_cannot_start_is_a_failed_compile(tmp_path, monkeypatch):
    fake_clang(monkeypatch, chip(wasi('poll_oneoff') + env('helper')), stderr='chip.c:2:3: warning: x\n')
    r = asyncio.run(service(tmp_path).compile('...'))
    assert r['success'] is False and r['wasm_base64'] is None and r['byte_size'] == 0
    lines = r['error'].split('\n')
    assert lines[0].startswith('The chip calls sleep(), usleep() or nanosleep()')
    assert lines[1].startswith('The chip calls helper()')
    assert r['stderr'] == 'chip.c:2:3: warning: x\n'


def test_a_compile_error_says_the_compiler_gives_the_line(tmp_path, monkeypatch):
    fake_clang(monkeypatch, None, 1, "chip.c:4:9: error: expected ';' after expression\n1 error generated.\n")
    r = asyncio.run(service(tmp_path).compile('...'))
    assert r['error'] == "The chip did not compile: the compiler's messages give the line of each error."
    assert r['stderr'].startswith('chip.c:4:9: error:')


def test_a_link_without_chip_setup_says_so(tmp_path, monkeypatch):
    fake_clang(monkeypatch, None, 1, 'wasm-ld: error: symbol exported via --export not found: chip_setup\n')
    r = asyncio.run(service(tmp_path).compile('...'))
    assert r['error'] == NO_CHIP_SETUP


# ── A module compiled before the check, started by the worker ────────────────

def test_the_worker_starts_no_module_without_chip_setup_and_says_why():
    from app.services.wasm_chip_runtime import WasmChipRuntime
    rt = WasmChipRuntime(chip(exports=''), attrs={}, emit=lambda e: None)
    with pytest.raises(RuntimeError) as e:
        rt.run_chip_setup()
    assert str(e.value) == NO_CHIP_SETUP


def test_the_worker_names_every_import_no_one_defines():
    from app.services.wasm_chip_runtime import WasmChipRuntime
    wasm = chip(env('helper') + '(import "env" "vx_pin_read" (func (param i32) (result i32)))'
                + wasi('poll_oneoff') + wasi('fd_write', 'wasi_unstable'))
    with pytest.raises(RuntimeError) as e:
        WasmChipRuntime(wasm, attrs={}, emit=lambda e: None)
    assert str(e.value) == missing_imports_sentence(['env.helper', 'wasi_snapshot_preview1.poll_oneoff'])
    assert str(e.value) == (
        'The chip needs functions the simulator does not provide (env.helper, '
        'wasi_snapshot_preview1.poll_oneoff). Compile the chip again: the compile log says '
        'what in its source to change.'
    )
    assert missing_imports_sentence(['env.x']).startswith('The chip needs a function the simulator')


def test_a_module_the_worker_can_start_is_not_touched_by_the_check():
    from app.services.wasm_chip_runtime import WasmChipRuntime
    rt = WasmChipRuntime(chip('(import "env" "vx_pin_read" (func (param i32) (result i32)))'
                              '(import "wasi_snapshot_preview1" "fd_write" (func (param i32 i32 i32 i32) (result i32)))'),
                         attrs={}, emit=lambda e: None)
    rt.run_chip_setup()


def test_an_import_of_the_wrong_type_keeps_wasmtimes_own_message():
    # Defined, with another signature: not a missing function, and wasmtime
    # says which types differ.
    from app.services.wasm_chip_runtime import WasmChipRuntime
    with pytest.raises(wasmtime.WasmtimeError, match='incompatible import type'):
        WasmChipRuntime(chip(wasi('fd_write')), attrs={}, emit=lambda e: None)


def test_the_browser_runtime_says_the_same_sentence_for_a_chip_without_chip_setup():
    # The missing-imports sentence is pinned word for word in both hosts'
    # tests (here and chip-compile-messages.test.ts); this one is a constant.
    tab = (ROOT / 'frontend' / 'src' / 'simulation' / 'customChips' / 'ChipRuntime.ts').read_text(encoding='utf-8')
    # The constant runs from its name to the first quote-semicolon: the
    # sentence's own semicolon follows a parenthesis, never a quote.
    start = tab.index('export const NO_CHIP_SETUP =')
    block = tab[start:tab.index("';", start) + 1]
    assert ''.join(re.findall(r"'((?:[^'\\]|\\.)*)'", block)) == NO_CHIP_SETUP


# ── The real compiler, where the machine has it ──────────────────────────────

REAL = ChipCompileService()
needs_clang = pytest.mark.skipif(not REAL.available, reason='wasi-sdk not installed')


@needs_clang
def test_real_a_chip_that_sleeps():
    r = asyncio.run(REAL.compile('#include "velxio-chip.h"\n#include <unistd.h>\n'
                                 'void chip_setup(void) { usleep(10); }\n'))
    assert r['success'] is False
    assert r['error'].startswith('The chip calls sleep(), usleep() or nanosleep()')


@needs_clang
def test_real_a_chip_without_chip_setup():
    r = asyncio.run(REAL.compile('#include "velxio-chip.h"\nvoid setup(void) {}\n'))
    assert r['success'] is False and r['error'] == NO_CHIP_SETUP


@needs_clang
def test_real_a_syntax_error_points_at_chip_c():
    r = asyncio.run(REAL.compile('#include "velxio-chip.h"\nvoid chip_setup(void) { int x = 1 }\n'))
    assert r['success'] is False
    assert re.search(r'^chip\.c:2:\d+: error:', r['stderr'], re.M), r['stderr']


@needs_clang
def test_real_a_function_declared_and_never_written():
    r = asyncio.run(REAL.compile('#include "velxio-chip.h"\nint helper(int);\n'
                                 'void chip_setup(void) { vx_log(helper(1) ? "a" : "b"); }\n'))
    assert r['success'] is False
    assert r['error'].startswith('The chip calls helper(), which is defined neither')


@needs_clang
@pytest.mark.parametrize('include', ['"wokwi-api.h"', '<wokwi-api.h>'])
def test_real_a_chip_written_for_wokwi_on_a_server_without_its_api(include):
    if (REAL.sdk_include / 'wokwi-api.h').is_file():
        pytest.skip('this SDK folder ships the Wokwi API')
    r = asyncio.run(REAL.compile(f'#include {include}\nvoid chip_init(void) {{}}\n'))
    assert r['success'] is False and r['error'] == NO_WOKWI_API, r
    # clang's own line follows the sentence, and names the place in chip.c.
    assert re.search(r"^chip\.c:1:10: fatal error: 'wokwi-api\.h' file not found", r['stderr'], re.M), r['stderr']


@needs_clang
def test_real_a_second_function_exported_as_chip_setup():
    r = asyncio.run(REAL.compile('#include "velxio-chip.h"\n'
                                 '__attribute__((export_name("chip_setup"))) void start(void) {}\n'
                                 'void chip_setup(void) {}\n'))
    # wasm-ld (wasi-sdk 22 and 32) links the two exports without a word.
    assert r['success'] is False and r['error'] == TWO_CHIP_SETUPS, r


@needs_clang
def test_real_a_good_chip_compiles():
    r = asyncio.run(REAL.compile('#include "velxio-chip.h"\n#include <stdio.h>\n'
                                 'void chip_setup(void) { printf("hi %d\\n", 1); vx_pin_register("A", VX_INPUT); }\n'))
    assert r['success'] is True, r
