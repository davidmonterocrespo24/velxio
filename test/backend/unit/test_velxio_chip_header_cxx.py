"""
velxio-chip.h gives its API and chip_setup C linkage in C++.

A chip written in C++ that included velxio-chip.h got C++ linkage for every
declaration in it: its calls named mangled functions no host defines, and
its chip_setup became _Z10chip_setupv. Linked with the chip flags, the module
came out empty, with no chip_setup and no calls, and nothing said why (an
independent review of the Wokwi compat, item 9).

Two checks:
- Linkage, with any clang that targets wasm32 (wasi-sdk's, or the host's
  clang++ with a freestanding wasm32 target; the header's struct-size
  asserts are wasm32's, so a 64-bit target cannot compile it). Redeclaring a
  function with C linkage is an error when the header gave it C++ linkage.
- The symptom, where wasi-sdk is installed: a C++ chip linked with the chip
  flags exports chip_setup and imports the API by name.
Each is skipped where its compiler is missing.

Run from the repo root:
    python -m pytest test/backend/unit/test_velxio_chip_header_cxx.py -v
"""
from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path

import pytest

from app.services.chip_compile import _resolve_wasi_sdk

SDK = Path(__file__).resolve().parents[3] / "backend" / "sdk"

CHIP = """
#include "velxio-chip.h"

static vx_pin out;

void chip_setup(void) {
  out = vx_pin_register("OUT", VX_OUTPUT);
  vx_pin_write(out, 1);
}
"""

# The first function the header declares, one from the middle, the last
# extern, and the chip's entry point: an extern "C" block that opened late
# or closed early leaves one of them with C++ linkage.
REDECLARED_WITH_C_LINKAGE = """
#include "velxio-chip.h"

extern "C" vx_pin vx_pin_register(const char* name, vx_pin_mode mode);
extern "C" vx_timer vx_timer_create(void (*cb)(void* user_data), void* user_data);
extern "C" uint32_t vx_blob_write(const char* name, uint32_t offset, const uint8_t* src, uint32_t len);
extern "C" void chip_setup(void);
"""

# The chip compile's flags (chip_compile.py); C++ adds -fno-exceptions.
CHIP_FLAGS = ["--target=wasm32-unknown-wasip1", "-O2", "-nostartfiles",
              "-Wl,--import-memory", "-Wl,--export-table", "-Wl,--no-entry",
              "-Wl,--export=chip_setup", "-Wl,--allow-undefined"]


def _wasi_clangxx() -> str | None:
    sdk = _resolve_wasi_sdk()
    if sdk is None:
        return None
    exe = sdk / "bin" / ("clang++.exe" if os.name == "nt" else "clang++")
    return str(exe) if exe.is_file() else None


def _wasm32_clangxx() -> list[str] | None:
    """A clang driver that compiles for wasm32, with its target flags."""
    wasi = _wasi_clangxx()
    if wasi:
        return [wasi, "--target=wasm32-unknown-wasip1"]
    host = shutil.which("clang++")
    if host:
        return [host, "--target=wasm32-unknown-unknown", "-ffreestanding"]
    return None


@pytest.mark.parametrize("language, source", [
    ("c++", REDECLARED_WITH_C_LINKAGE),
    ("c", CHIP),
])
def test_the_header_gives_its_functions_c_linkage(language, source, tmp_path):
    clang = _wasm32_clangxx()
    if clang is None:
        pytest.skip("no clang that targets wasm32 on this machine")
    path = tmp_path / ("chip.cpp" if language == "c++" else "chip.c")
    path.write_text(source, encoding="utf-8")
    r = subprocess.run(clang + ["-x", language, "-fsyntax-only", "-I", str(SDK), str(path)],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr


def test_a_cxx_chip_links_into_a_module_that_starts(tmp_path):
    clang = _wasi_clangxx()
    if clang is None:
        pytest.skip("wasi-sdk not installed")
    wasmtime = pytest.importorskip("wasmtime")
    src = tmp_path / "chip.cpp"
    src.write_text(CHIP, encoding="utf-8")
    out = tmp_path / "chip.wasm"
    r = subprocess.run([clang] + CHIP_FLAGS + ["-fno-exceptions", "-I", str(SDK), str(src), "-o", str(out)],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    module = wasmtime.Module(wasmtime.Engine(), out.read_bytes())
    assert "chip_setup" in [e.name for e in module.exports]
    imports = {(i.module, i.name) for i in module.imports}
    assert {("env", "vx_pin_register"), ("env", "vx_pin_write")} <= imports
