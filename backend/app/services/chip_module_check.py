"""What a compiled chip asks of the simulator, checked before a host runs it.

A chip is linked with --allow-undefined, so a function the chip calls and
nobody defines does not fail the build: it becomes an import of the module,
and the chip failed later, when a simulator tried to start it, with a message
about WebAssembly imports a student cannot act on. A C library call the
simulators do not provide ends the same way (usleep needs WASI's
poll_oneoff, fopen its path_open). check_chip_module() reads the module's
imports and exports and says, in a sentence, what to change in the source;
explain_build_error() does the same for the build errors whose cause clang
names in its own terms: a chip without chip_setup, and a chip written for
Wokwi on a server that does not ship the Wokwi API.

The functions a chip may import are the ones the SDK headers declare extern:
the browser runtime (ChipRuntime.ts) and the worker's (wasm_chip_runtime.py)
define exactly those, which test_chip_compile_messages.py checks.
"""
from __future__ import annotations

import re
from pathlib import Path

WASI_MODULES = ("wasi_snapshot_preview1", "wasi_unstable")

# What the compile refuses changes what a compiled chip is: a module built
# before a rule existed may break it. Part of the SDK version
# (chip_compile.sdk_version), so a chip saved with such a module is compiled
# again, and refused with the rule's sentence. Raise it when check_chip_module
# refuses something it accepted before; a reworded sentence does not need it.
MODULE_CHECK_VERSION = 1

# The WASI calls both simulators give a chip (WasiShim.ts in the browser,
# WasmChipRuntime._define_wasi in the worker): what printf, malloc, rand and
# time() need.
HOST_WASI = frozenset({
    "fd_write", "proc_exit", "clock_time_get", "environ_sizes_get", "environ_get",
    "args_sizes_get", "args_get", "random_get", "fd_close", "fd_seek", "fd_read",
    "fd_fdstat_get", "fd_prestat_get", "fd_prestat_dir_name",
})

_SLEEP = ("sleep(), usleep() or nanosleep(), which a chip cannot use: a chip never waits. "
          "Start a timer (vx_timer_start, or timer_start in a chip written for Wokwi) "
          "and do the work in its callback.")
_FILES = ("fopen() or another file function, which a chip cannot use: a chip has no files. "
          "Keep the data in an array in the source, or in the chip's ROM (vx_rom_read) "
          "or storage (vx_blob_read).")
_FILE_CALLS = frozenset({
    "fd_advise", "fd_allocate", "fd_datasync", "fd_fdstat_set_flags",
    "fd_fdstat_set_rights", "fd_filestat_get", "fd_filestat_set_size",
    "fd_filestat_set_times", "fd_pread", "fd_pwrite", "fd_readdir", "fd_renumber",
    "fd_sync", "fd_tell",
})


def _wasi_advice(name: str) -> str:
    """What in a chip's source needs WASI's `name`, and what to do instead."""
    if name == "poll_oneoff":
        what = _SLEEP
    elif name.startswith("path_") or name in _FILE_CALLS:
        what = _FILES
    elif name.startswith("sock_"):
        what = ("a network socket function, which a chip cannot use: a chip talks to the "
                "board over its pins, I2C, SPI or UART.")
    elif name == "sched_yield":
        what = "sched_yield() or threads, which a chip cannot use: a chip runs in callbacks."
    elif name == "proc_raise":
        what = "raise(), which a chip cannot use."
    elif name == "clock_res_get":
        what = "clock_getres(), which a chip cannot use; vx_sim_now_nanos() gives the simulated time."
    else:
        what = "a C library function that a chip cannot use."
    return what


NO_CHIP_SETUP = (
    "The chip has no chip_setup function, so the simulator cannot start it. "
    "A Velxio chip defines void chip_setup(void); a chip written for Wokwi includes "
    "wokwi-api.h and defines void chip_init(void). In C++ the function goes inside "
    'extern "C" { }.'
)

TWO_CHIP_SETUPS = (
    "The chip exports two functions named chip_setup, so no simulator can load it. "
    "In a chip written for Wokwi (it includes wokwi-api.h) the entry point is chip_init: "
    'remove export_name("chip_setup") from it. A Velxio chip defines chip_setup once.'
)

NO_CHIP_INIT = (
    "The chip has no chip_init function. A chip written for Wokwi (it includes "
    "wokwi-api.h) defines void chip_init(void), and the simulator calls it to start "
    'the chip. In C++ it goes inside extern "C" { }.'
)

# The open-source server's SDK is velxio-chip.h alone: the Wokwi API layer is
# not part of it, so clang stops at the #include with "file not found".
NO_WOKWI_API = (
    "This server's chip SDK has no wokwi-api.h (the Wokwi chip API), so a chip "
    "written for Wokwi does not compile here. Write the chip with velxio-chip.h: it "
    "defines void chip_setup(void), and the Custom Chips C API Reference "
    "(docs/wiki/custom-chips-api-reference.md) lists every call."
)


def declared_functions(sdk_include: Path | None) -> frozenset[str]:
    """The host functions the SDK headers declare extern: the only ones a
    chip may import from `env`. Empty without an SDK folder."""
    if sdk_include is None or not sdk_include.is_dir():
        return frozenset()
    names: set[str] = set()
    for header in sorted(sdk_include.rglob("*.h")):
        text = header.read_text(encoding="utf-8", errors="replace")
        names.update(re.findall(r"^\s*extern\b[^;(]*?\b([A-Za-z_]\w*)\s*\(", text, re.M))
    return frozenset(names)


def _leb(data: bytes, pos: int) -> tuple[int, int]:
    result = shift = 0
    while True:
        if pos >= len(data):
            raise ValueError("truncated LEB128")
        b = data[pos]
        pos += 1
        result |= (b & 0x7F) << shift
        if b < 0x80:
            return result, pos
        shift += 7
        if shift > 35:
            raise ValueError("LEB128 too long")


def _name(data: bytes, pos: int) -> tuple[str, int]:
    n, pos = _leb(data, pos)
    if pos + n > len(data):
        raise ValueError("truncated name")
    return data[pos:pos + n].decode("utf-8", errors="replace"), pos + n


def _limits(data: bytes, pos: int) -> int:
    flags, pos = _leb(data, pos)
    _, pos = _leb(data, pos)
    if flags & 1:
        _, pos = _leb(data, pos)
    return pos


def module_interface(wasm: bytes) -> tuple[list[tuple[str, str, int]], list[tuple[str, int]]]:
    """(imports, exports) of a WebAssembly module: imports as (module, name,
    kind), exports as (name, kind); kind 0 is a function. ValueError when the
    bytes are not a module this reads."""
    if wasm[:4] != b"\0asm":
        raise ValueError("not a WebAssembly module")
    imports: list[tuple[str, str, int]] = []
    exports: list[tuple[str, int]] = []
    pos = 8
    while pos < len(wasm):
        section = wasm[pos]
        size, pos = _leb(wasm, pos + 1)
        end = pos + size
        if end > len(wasm):
            raise ValueError("truncated section")
        if section == 2:
            count, p = _leb(wasm, pos)
            for _ in range(count):
                module, p = _name(wasm, p)
                field, p = _name(wasm, p)
                kind = wasm[p]
                p += 1
                if kind == 0:        # function: a type index
                    _, p = _leb(wasm, p)
                elif kind == 1:      # table: element type + limits
                    p = _limits(wasm, p + 1)
                elif kind == 2:      # memory: limits
                    p = _limits(wasm, p)
                elif kind == 3:      # global: value type + mutability
                    p += 2
                elif kind == 4:      # tag: attribute + type index
                    _, p = _leb(wasm, p + 1)
                else:
                    raise ValueError(f"unknown import kind {kind}")
                imports.append((module, field, kind))
        elif section == 7:
            count, p = _leb(wasm, pos)
            for _ in range(count):
                field, p = _name(wasm, p)
                kind = wasm[p]
                _, p = _leb(wasm, p + 1)
                exports.append((field, kind))
        pos = end
    return imports, exports


def check_chip_module(wasm: bytes, env_functions: frozenset[str]) -> list[str]:
    """What stops a simulator from running this chip, one sentence each, in
    the order a student fixes them. Empty: nothing does."""
    try:
        imports, exports = module_interface(wasm)
    except ValueError as e:
        return [f"The compiler produced a module the simulator cannot read ({e})."]
    problems: list[str] = []
    if ("chip_setup", 0) not in exports:
        problems.append(NO_CHIP_SETUP)
    # wasm-ld links two exports of one name without a word (export_name on a
    # second function), and every runtime refuses the module.
    names = [name for name, _ in exports]
    for name in dict.fromkeys(n for n in names if names.count(n) > 1):
        problems.append(TWO_CHIP_SETUPS if name == "chip_setup" else (
            f"The chip exports two things named {name}, so no simulator can load it: "
            f'keep one export_name("{name}").'
        ))
    unknown_env: list[str] = []
    # One sentence per cause: usleep and nanosleep, or two file calls, share
    # the advice, and a module may import a call from both WASI namespaces.
    wasi: dict[str, list[str]] = {}
    for module, name, kind in imports:
        if module == "env":
            if name == "memory" and kind == 2:
                continue
            if kind == 0 and name in env_functions:
                continue
            if name == "chip_init":
                problems.append(NO_CHIP_INIT)
                continue
            unknown_env.append(name)
        elif module in WASI_MODULES:
            if name not in HOST_WASI:
                wasi.setdefault(_wasi_advice(name), []).append(name)
        else:
            problems.append(f"The chip imports {module}.{name}, which no simulator provides.")
    for advice, names in wasi.items():
        calls = ", ".join(dict.fromkeys(names))
        problems.append(
            f"The chip calls {advice} (It needs WASI's {calls}, which the simulator does not provide.)"
        )
    for name in sorted(set(unknown_env)):
        problems.append(
            f"The chip calls {name}(), which is defined neither in the chip nor in the chip API. "
            "Check its spelling, or write the function."
        )
    return list(dict.fromkeys(problems))


def missing_imports_sentence(names: list[str]) -> str:
    """What a simulator says about a module it cannot start because no host
    defines some of its imports ("env.helper"): a module compiled before the
    compile checked them. The browser runtime says the same
    (ChipRuntime.ts _checkImports)."""
    what = "a function" if len(names) == 1 else "functions"
    return (f"The chip needs {what} the simulator does not provide ({', '.join(names)}). "
            "Compile the chip again: the compile log says what in its source to change.")


def explain_build_error(stderr: str) -> str | None:
    """A sentence for the build errors whose cause clang names in its own
    terms, None for the others (clang's own messages say those)."""
    stderr = stderr or ""
    # clang: "chip.c:1:10: fatal error: 'wokwi-api.h' file not found", for
    # #include "wokwi-api.h" and <wokwi-api.h> alike.
    if re.search(r"fatal error: '(?:[^'\n]*/)?wokwi-api\.h' file not found", stderr):
        return NO_WOKWI_API
    if re.search(r"symbol exported via --export not found: chip_setup\b", stderr):
        return NO_CHIP_SETUP
    return None
