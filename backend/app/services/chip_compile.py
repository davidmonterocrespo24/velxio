"""Chip compilation service — turns user-supplied C source into a WASM binary
using clang from the WASI-SDK toolchain. Mirrors the patterns used by
`arduino_cli.py` (subprocess in a thread, tempdir, structured result dict).

Toolchain layout:
  - WASI-SDK installed in the Docker image at /opt/wasi-sdk (Apache-2.0).
  - velxio-chip.h shipped at /app/sdk/velxio-chip.h (or backend/sdk/ in dev).

The compile command mirrors the sandbox script verbatim:
  clang --target=wasm32-unknown-wasip1 -O2 -nostartfiles
        -Wl,--import-memory -Wl,--export-table -Wl,--no-entry
        -Wl,--export=chip_setup -Wl,--export=__stack_pointer
        -Wl,--allow-undefined
        -I <sdk> chip.c -o chip.wasm
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import os
import subprocess
import tempfile
from pathlib import Path

from app.services.chip_module_check import (
    MODULE_CHECK_VERSION,
    check_chip_module,
    declared_functions,
    explain_build_error,
)

# Upper bound on one clang run. A chip is one C file against one header;
# a real one compiles in well under a second.
COMPILE_TIMEOUT_S = 60

# Upper bound on the source the route accepts, in bytes. Every example chip
# is under 40 KB; this leaves room for a big lookup table without letting a
# client hand clang megabytes to chew on.
MAX_SOURCE_BYTES = 512 * 1024

# The flags every chip is compiled with (the include folder and the files are
# added per compile). sdk_version hashes them: a chip compiled with others is
# a different module.
COMPILE_FLAGS = (
    "--target=wasm32-unknown-wasip1",
    "-O2",
    "-nostartfiles",
    "-Wl,--import-memory",
    "-Wl,--export-table",
    "-Wl,--no-entry",
    "-Wl,--export=chip_setup",
    # The C stack pointer, for the simulator to put back after a call into
    # the chip fails: a trap unwinds the chip's wasm frames but not the C
    # stack they took (velxio-prod #511; wasm_chip_runtime.py and
    # ChipRuntime.ts _put_stack_back / _putStackBack).
    "-Wl,--export=__stack_pointer",
    "-Wl,--allow-undefined",
)


def sdk_version(sdk_include: Path | None, wasi_sdk: Path | None) -> str | None:
    """What a compiled chip is made of besides its own source, as a short hash:
    every file of the SDK folder (velxio-chip.h and whatever an image ships
    beside it, such as a compatibility header), the wasi-sdk's VERSION file,
    COMPILE_FLAGS and the rules the compile checks a module against
    (chip_module_check.MODULE_CHECK_VERSION). The browser keeps it on a
    compiled chip and compiles the chip again when the server's differs
    (chipFiles.ts ensureChipWasm), so a project saved before a header changed
    does not keep running the module the old header built. None without an
    SDK folder."""
    if sdk_include is None or not sdk_include.is_dir():
        return None
    h = hashlib.sha256()
    files = sorted(
        p for p in sdk_include.rglob("*")
        if p.is_file() and not any(part.startswith(".") or part == "__pycache__"
                                   for part in p.relative_to(sdk_include).parts)
    )
    for f in files:
        h.update(f.relative_to(sdk_include).as_posix().encode("utf-8") + b"\0")
        h.update(f.read_bytes() + b"\0")
    version = wasi_sdk / "VERSION" if wasi_sdk is not None else None
    if version is not None and version.is_file():
        h.update(b"wasi-sdk\0" + version.read_bytes() + b"\0")
    h.update("\0".join(COMPILE_FLAGS).encode("utf-8"))
    h.update(b"\0module-check\0" + str(MODULE_CHECK_VERSION).encode("ascii"))
    return h.hexdigest()[:16]


def _resolve_wasi_sdk() -> Path | None:
    """Find a wasi-sdk installation. Honours WASI_SDK env var first."""
    candidates: list[Path] = []
    env = os.environ.get("WASI_SDK")
    if env:
        candidates.append(Path(env))
    # Linux/macOS conventional installs (Docker image lands here)
    candidates.extend([
        Path("/opt/wasi-sdk"),
        Path("/usr/local/wasi-sdk"),
        Path.home() / "wasi-sdk",
    ])
    # Windows dev convenience (not used in production Docker)
    candidates.extend([Path("C:/wasi-sdk"), Path("C:/Program Files/wasi-sdk")])

    for c in candidates:
        clang = c / "bin" / ("clang.exe" if os.name == "nt" else "clang")
        if clang.is_file():
            return c
    return None


def _resolve_sdk_include() -> Path | None:
    """Locate the directory containing velxio-chip.h."""
    here = Path(__file__).resolve()
    # Production: backend/sdk/
    backend_sdk = here.parents[2] / "sdk"
    if (backend_sdk / "velxio-chip.h").is_file():
        return backend_sdk
    # In Docker the WORKDIR is /app, so /app/sdk:
    docker_sdk = Path("/app/sdk")
    if (docker_sdk / "velxio-chip.h").is_file():
        return docker_sdk
    # Dev fallback: the sandbox copy
    sandbox_sdk = here.parents[3] / "test" / "test_custom_chips" / "sdk" / "include"
    if (sandbox_sdk / "velxio-chip.h").is_file():
        return sandbox_sdk
    return None


class ChipCompileService:
    """Compiles a single Velxio custom-chip C source file to a WASM blob."""

    def __init__(self) -> None:
        self.wasi_sdk = _resolve_wasi_sdk()
        self.sdk_include = _resolve_sdk_include()
        self.available = self.wasi_sdk is not None and self.sdk_include is not None
        # Read once: the SDK folder and the compiler change with an image, not
        # while the server runs.
        self.sdk_version = sdk_version(self.sdk_include, self.wasi_sdk)
        # The host functions a chip may import (chip_module_check).
        self.env_functions = declared_functions(self.sdk_include)

    def status(self) -> dict:
        return {
            "available": self.available,
            "wasi_sdk": str(self.wasi_sdk) if self.wasi_sdk else None,
            "sdk_include": str(self.sdk_include) if self.sdk_include else None,
            "sdk_version": self.sdk_version,
        }

    async def compile(self, source: str) -> dict:
        """Compile a single .c source into a .wasm. Returns:
            { success, wasm_base64, stdout, stderr, error, byte_size,
              sdk_version }
        """
        result = await self._compile(source)
        result["sdk_version"] = self.sdk_version
        return result

    async def _compile(self, source: str) -> dict:
        if not self.available or self.wasi_sdk is None or self.sdk_include is None:
            return {
                "success": False,
                "wasm_base64": None,
                "stdout": "",
                "stderr": "",
                "error": (
                    "wasi-sdk not installed on this host. The backend Docker image "
                    "needs WASI-SDK 22+ at /opt/wasi-sdk."
                ),
                "byte_size": 0,
            }

        with tempfile.TemporaryDirectory() as temp_dir:
            tmp = Path(temp_dir)
            (tmp / "chip.c").write_text(source, encoding="utf-8")
            wasm_path = tmp / "chip.wasm"

            clang = self.wasi_sdk / "bin" / ("clang.exe" if os.name == "nt" else "clang")
            # chip.c by its own name (clang runs in the folder), so the
            # compiler's messages say "chip.c:12:5: error: ..." and the editor
            # can mark the line, and __FILE__ is the same on every build.
            cmd = [
                str(clang),
                *COMPILE_FLAGS,
                "-I",
                str(self.sdk_include),
                "chip.c",
                "-o",
                str(wasm_path),
            ]

            def _run() -> subprocess.CompletedProcess:
                return subprocess.run(
                    cmd, capture_output=True, text=True, cwd=str(tmp),
                    timeout=COMPILE_TIMEOUT_S,
                )

            try:
                result = await asyncio.to_thread(_run)
            except subprocess.TimeoutExpired:
                # The route is open to any client, so a source that keeps
                # clang busy (template-free C can still do it with enough
                # nesting) must not hold a worker thread forever.
                return {
                    "success": False,
                    "wasm_base64": None,
                    "stdout": "",
                    "stderr": "",
                    "error": f"clang did not finish within {COMPILE_TIMEOUT_S} s",
                    "byte_size": 0,
                }

            if result.returncode != 0 or not wasm_path.is_file():
                return {
                    "success": False,
                    "wasm_base64": None,
                    "stdout": result.stdout,
                    "stderr": result.stderr,
                    "error": explain_build_error(result.stderr) or (
                        "The chip did not compile: the compiler's messages give the line of each error."
                    ),
                    "byte_size": 0,
                }

            wasm_bytes = wasm_path.read_bytes()
            # Linked with --allow-undefined: a function nobody defines, or a
            # C library call no simulator provides, is an import a simulator
            # refuses when it starts the chip. Said here, in the chip's terms.
            problems = check_chip_module(wasm_bytes, self.env_functions)
            if problems:
                return {
                    "success": False,
                    "wasm_base64": None,
                    "stdout": result.stdout,
                    "stderr": result.stderr,
                    "error": "\n".join(problems),
                    "byte_size": 0,
                }
            return {
                "success": True,
                "wasm_base64": base64.b64encode(wasm_bytes).decode("ascii"),
                "stdout": result.stdout,
                "stderr": result.stderr,
                "error": None,
                "byte_size": len(wasm_bytes),
            }


chip_compile_service = ChipCompileService()
