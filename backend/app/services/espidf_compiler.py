"""
ESP-IDF Compilation Service for ESP32 targets.

Replaces arduino-cli for ESP32/ESP32-C3 compilation.  User Arduino sketches
are compiled using ESP-IDF (with optional Arduino-as-component) to produce
firmware that boots reliably in the lcgamboa QEMU fork.

The key difference vs arduino-cli: ESP-IDF gives control over bootloader,
sdkconfig, and flash mapping — all of which must be QEMU-compatible.

Two compilation modes:
  1. Arduino-as-component: Full Arduino API (WiFi.h, WebServer.h, etc.)
     compiled through idf.py.  Requires ARDUINO_ESP32_PATH env var.
  2. Pure ESP-IDF: Translates common Arduino patterns to ESP-IDF C APIs.
     Fallback when Arduino component is not installed.
"""
import asyncio
import base64
import contextlib
import functools
import hashlib
import json
import logging
import os
import re
import shlex
import shutil
import string
import struct
import subprocess
import sys
import tempfile
import threading
import time
from collections import deque
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Callable, Optional

from app.core.hooks import materialize_library_scope, scope_retry_allowed
from app.services import espidf_messages
from app.services.partition_table import (
    USER_PARTITIONS_NAME,
    find_user_partition_csv,
    parse_user_partition_csv,
    render_partition_csv,
)

logger = logging.getLogger(__name__)

# Per-task timing of the LAST compile() call: how long it waited for its build
# dir, whether the configure was skipped, and how long cmake / ninja ran. The
# compile route reads it right after `await compile()` (same asyncio task, so
# the ContextVar is visible) and folds it into the usage metric. Kept out of
# the result dict on purpose: the result is what the client receives, and the
# wait behind another build is an operator number, not a user one.
build_timing: ContextVar[Optional[dict]] = ContextVar('espidf_build_timing', default=None)


def _timing_note(**fields) -> None:
    current = build_timing.get() or {}
    current.update(fields)
    build_timing.set(current)


# Set VELXIO_ESPIDF_ALWAYS_CONFIGURE=1 to run `cmake` before every ninja run
# (the pre-2026-09 behaviour) without rebuilding the image. The default lets a
# warm build dir go straight to ninja, which re-runs cmake by itself when a
# configure input changed (build.ninja's RERUN_CMAKE rule).
_ALWAYS_CONFIGURE = (
    os.environ.get('VELXIO_ESPIDF_ALWAYS_CONFIGURE', '')
    in ('1', 'true', 'True', 'yes')
)


def _write_if_changed(path: Path, text: str) -> bool:
    """Write `text` to `path` only when the bytes differ. Returns True if written.

    Every generated file that cmake lists as a configure dependency
    (partitions.csv, velxio_board.cmake, a component's CMakeLists.txt) must go
    through here: an unconditional write bumps the mtime, and ninja's
    RERUN_CMAKE rule then re-runs the whole configure for a file that did not
    change. That configure is 60% of a warm ESP32 build (measured 2026-09-04).
    """
    try:
        if path.exists() and path.read_text(encoding='utf-8') == text:
            return False
    except (OSError, UnicodeDecodeError):
        pass
    path.write_text(text, encoding='utf-8')
    return True


# Location of the ESP-IDF project template (relative to this file)
_TEMPLATE_DIR = Path(__file__).parent / 'esp-idf-template'

# Files this pipeline owns inside main/ in Arduino mode: the app_main() wrapper
# that calls setup()/loop() (main.cpp), the pure-C twin the template ships,
# the translated sketch, the compat header and the two configure inputs. A
# user file with one of these names used to be written straight over them.
# Measured 2026-09-15: a project carrying its own `main.cpp` (a helper, no
# app_main) shadowed the wrapper, left a main.cpp.obj without the symbol in
# the shared variant dir, and every Arduino build that landed there for the
# next nine hours failed with "undefined reference to app_main" (573 builds,
# 73 users). Compared case-insensitively: on a Windows or macOS host
# Main.cpp and main.cpp are the same file.
_MAIN_RESERVED_NAMES = frozenset(n.casefold() for n in (
    'main.cpp',
    'main.c',
    'sketch.ino.cpp',
    'sketch_translated.c',
    'velxio_compat.h',
    'CMakeLists.txt',
    'idf_component.yml',
))
_USER_FILE_PREFIX = 'user_'
# What the template's main/CMakeLists.txt globs into the main component.
_COMPILED_SUFFIXES = ('.c', '.cpp')


def _user_main_name(name: str) -> str | None:
    """File name inside main/ that a user file is written under in Arduino
    mode, or None when the name is unusable.

    Only the last path component is kept, the way the pure ESP-IDF branch
    already does it. main/ is flat: the template CMake globs its top level
    only (a source in a sub-directory never compiled) and the write never
    created the parent (it crashed instead). And a name with '..' or an
    absolute path must never leave main/: the process runs as root in a build
    dir other users share. A basename the template owns gets the `user_`
    prefix, so the user's code still compiles and the wrapper stays.
    """
    base = PurePosixPath(str(name or '').replace('\\', '/')).name
    if base in ('', '.', '..'):
        return None
    if base.casefold() in _MAIN_RESERVED_NAMES:
        return _USER_FILE_PREFIX + base
    return base


def _defines_app_main(code: str) -> bool:
    """True when real code (not a comment or a string) defines app_main()."""
    return bool(re.search(r'\bvoid\s+app_main\s*\(', _blank_noncode(code)))


def _missing_app_main(output: str) -> bool:
    """The link failed because nothing defined app_main()."""
    return "undefined reference to `app_main'" in output


def _write_arduino_user_files(
    main_dir: Path,
    files: list[dict],
    entry_file: dict | None,
    progress_callback: Optional[Callable[[str], None]] = None,
) -> str | None:
    """Write the non-.ino files of an Arduino-mode build into main/.

    Returns an error message for the user, or None.

    - `entry_file` is the file compile() used as the sketch because there is
      no .ino (files[0]). It already reaches the build as sketch.ino.cpp, so a
      .c/.cpp entry is not written again (it used to compile twice, once as
      C). A header entry is still written: other files include it.
    - Names go through _user_main_name: flattened, kept inside main/, and a
      name the template owns renamed to `user_<name>`.
    - Two files that would land on the same name are an error, not a silent
      overwrite.
    - A user source that defines its own app_main() replaces the template
      wrapper for this build. That is a custom entry point, and it used to
      work by overwriting main.cpp, so it has to keep working. The wrapper is
      deleted rather than shadowed; it comes back from the template on the
      next build and _advance_changed_inputs gives it a new mtime, so no
      object from this build can outlive it.
    """
    def note(text: str) -> None:
        logger.warning(f'[espidf] {text}')
        if progress_callback is not None:
            try:
                progress_callback(f'[velxio] {text}\n')
            except Exception:
                pass

    written: dict[str, str] = {}
    custom_entry: str | None = None
    for f in files:
        name = str(f.get('name') or '')
        if name.endswith('.ino'):
            continue
        if f is entry_file and name.endswith(_COMPILED_SUFFIXES):
            continue
        if name == USER_PARTITIONS_NAME:
            # The project's partition table belongs at the project root
            # (_partition_csv_for), not among the sources.
            continue
        target = _user_main_name(name)
        if target is None:
            note(f'skipped a file with an unusable name: {name!r}')
            continue
        if target in written:
            return (
                f'"{name}" and "{written[target]}" would both be compiled as '
                f'{target}. Rename one of them.'
            )
        written[target] = name
        if target != PurePosixPath(name.replace('\\', '/')).name:
            note(
                f'{name} is a name the build wrapper uses; your file is '
                f'compiled as {target}'
            )
        content = f.get('content', '')
        (main_dir / target).write_text(content, encoding='utf-8')
        if (
            custom_entry is None
            and target.endswith(_COMPILED_SUFFIXES)
            and _defines_app_main(content)
        ):
            custom_entry = target
    if custom_entry is not None:
        (main_dir / 'main.cpp').unlink(missing_ok=True)
        note(
            f'{custom_entry} defines app_main(); it replaces the Arduino '
            'setup()/loop() wrapper'
        )
    return None


# Per variant: what each tracked input held, and the mtime it was left with.
_INPUT_DIGESTS = '.velxio-input-digests.json'
# The per-build inputs this pipeline recreates (the rest of the project dir is
# either generated through _write_if_changed or owned by cmake/ninja).
_TRACKED_INPUT_DIRS = ('main', 'user_libs')


def _advance_changed_inputs(project_dir: Path) -> int:
    """Keep ninja's mtime test honest for every file this pipeline recreates.

    ninja rebuilds an object only when one of its inputs is NEWER than it.
    Everything under main/ and user_libs/ is recreated on every build, and
    copytree / copy2 hand each file the mtime of its SOURCE: the template's
    (months old) or the library cache's. A path whose content changes while
    its mtime stays in the past therefore keeps the object built from the old
    content, forever, in a build dir other users share. That is the 2026-09-15
    outage (a user main.cpp left a main.cpp.obj without app_main, the wrapper
    came back with its June mtime, and ninja never looked at it again), and a
    library version bump in the scan-all view has the same shape.

    The invariant: for a given path the mtime never goes backwards, and it
    moves forward whenever the content changes.
      - content differs from the last build, or the path is new: mtime = now
      - same content, but the copy moved the mtime into the past: the mtime it
        had after the last build is restored, so nothing rebuilds needlessly
      - same content, same or newer mtime: left alone (a warm build stays warm)
    A dir with no record yet treats every file as changed. That costs one
    rebuild of the main component and the user libraries (ccache hits), and it
    repairs a dir poisoned before this existed.

    Returns the number of files whose mtime was moved.
    """
    record_path = project_dir / _INPUT_DIGESTS
    try:
        previous = json.loads(record_path.read_text(encoding='utf-8'))
        if not isinstance(previous, dict):
            previous = {}
    except (OSError, ValueError):
        previous = {}
    now_ns = time.time_ns()
    current: dict[str, list] = {}
    moved = 0
    for root_name in _TRACKED_INPUT_DIRS:
        root = project_dir / root_name
        if not root.is_dir():
            continue
        for dirpath, _dirnames, filenames in os.walk(root):
            for fname in filenames:
                path = Path(dirpath) / fname
                if path.is_symlink() or not path.is_file():
                    continue
                rel = path.relative_to(project_dir).as_posix()
                try:
                    digest = hashlib.sha256(path.read_bytes()).hexdigest()
                    mtime_ns = path.stat().st_mtime_ns
                except OSError:
                    continue
                prev = previous.get(rel)
                target_ns = None
                if not (isinstance(prev, list) and len(prev) == 2 and prev[0] == digest):
                    target_ns = now_ns
                elif isinstance(prev[1], int) and mtime_ns < prev[1]:
                    target_ns = prev[1]
                if target_ns is not None:
                    try:
                        os.utime(path, ns=(target_ns, target_ns))
                        mtime_ns = target_ns
                        moved += 1
                    except OSError:
                        pass
                current[rel] = [digest, mtime_ns]
    try:
        tmp = project_dir / (_INPUT_DIGESTS + '.tmp')
        tmp.write_text(json.dumps(current), encoding='utf-8')
        os.replace(tmp, record_path)
    except OSError:
        pass
    return moved


# ── Persistent build dir ─────────────────────────────────────────────────────
# Cold ESP-IDF compiles rebuild ~1480 base objects (FreeRTOS, lwIP, esp_wifi,
# libsodium, …). The default tempfile.TemporaryDirectory flow gave each compile
# a fresh path under /tmp/espidf_<random>/, which baked into -I and
# -fmacro-prefix-map flags and made ccache 0% effective (different cwd → hash
# miss every time). With the persistent dir, /var/lib/velxio-build/<target>/
# is a stable anchor: ninja's incremental cache + ccache hits combine to bring
# warm compiles down to ~5-30s.
#
# Concurrent compiles in the SAME variant dir would corrupt it; they're
# serialised by _variant_lock below (one lock per variant, or per replica of a
# variant). Different variants of one target, and different targets, run in
# parallel up to the build queue's slot count.
#
# Set VELXIO_PERSISTENT_BUILD_DIR=0 to fall back to the legacy tempfile flow
# without rebuilding the image (escape hatch if the persistent dir misbehaves
# in production).
_BUILD_ROOT = Path(os.environ.get('VELXIO_BUILD_ROOT', '/var/lib/velxio-build'))
_USE_PERSISTENT_DIR = (
    os.environ.get('VELXIO_PERSISTENT_BUILD_DIR', '1')
    not in ('0', 'false', 'False', '')
)


# ── Per-library include roots (Arduino-faithful layout) ──────────────────────
# The merged `user_libs_all` component used to copy every library's files into
# ONE interleaved tree and then put EVERY directory that held a file on the
# component's public INCLUDE_DIRS. That is the root cause of the header-shadow
# bug class: a library's private internals — FastLED's host-test
# `src/platforms/stub/Arduino.h`, its `src/fl/stl/asio/http/http_parser.h`,
# LovyanGFX's `src/lgfx/internal/limits.h` — landed on the global -I and
# hijacked `#include`s issued by OTHER libraries, by the arduino-esp32 core and
# by ESP-IDF itself. Every fix was another name in `_SHADOW_STD_HEADERS`, i.e.
# chasing symptoms: the denylist grows with every library that ships a
# generically-named internal header.
#
# arduino-cli — the resolver every other Velxio board family already delegates
# to — shares one global -I list too, but adds exactly ONE directory per
# library: `<lib>/src` for the recursive layout, `<lib>` for the legacy flat
# one, never a subdirectory (its header index is non-recursive, so
# `src/sub/foo.h` is only ever reachable as `<sub/foo.h>`). `utility/` stays
# private to the library that owns it. arduino-esp32 does the same as an IDF
# component: one public include dir per bundled library.
#
# So: keep the single component — a component per library would trade this bug
# for REQUIRES-order shadowing (IDF exports component includes as plain -I,
# never -isystem) plus IDF-component name collisions — but give each library
# its own subtree and publish only its include root.
#
# Set VELXIO_PER_LIB_ROOTS=0 to fall back to the legacy interleaved layout
# without rebuilding the image (rollback hatch).
_PER_LIB_ROOTS = (
    os.environ.get('VELXIO_PER_LIB_ROOTS', '1')
    not in ('0', 'false', 'False', '')
)


# Directories a library ships that are never compiled: documentation and
# support material per the Arduino library spec. Headers found ONLY here do
# not get to add dependencies to the build (see the transitive scan below).
_SUPPORT_ONLY_DIRS = frozenset({
    'extras', 'examples', 'example', 'test', 'tests', 'docs', 'doc',
    'benchmark', 'benchmarks', 'fuzz', 'fuzzing', 'ci',
})

# A compiled source reaching into one of those dirs, e.g. FirebaseJson's
# `#include "extras/print/printf.h"` or FastLED's unity build.
_SUPPORT_INCLUDE_RE = re.compile(
    r'#\s*include\s*[<"][^">]*\b(?:%s)/' % '|'.join(sorted(_SUPPORT_ONLY_DIRS)),
    re.IGNORECASE,
)


def _sanitise_lib_dirname(name: str) -> str:
    """Component-relative directory name for a library.

    Cache folder names carry `@version-hash` suffixes (`fastled@3.10.5-017d…`)
    and user libs can be named anything; keep the characters that are safe in a
    path AND inside a quoted CMake string, fold the rest.
    """
    safe = re.sub(r'[^A-Za-z0-9_.@-]', '_', name).strip('.')
    return safe or 'lib'


# A library file or folder name is written into SRCS "..." / INCLUDE_DIRS
# "..." of the generated user_libs_all CMakeLists unescaped (see
# _resolve_library_components), so a character CMake reads as syntax there
# escapes the quoted argument: a double quote closes it, '$' expands
# (${...}/$ENV{...}), ';' is CMake's list separator, a backslash is an escape,
# and a control character or a Unicode line/paragraph separator breaks the
# line (velxio/velxio-prod#223). The hosted product refuses such a library
# before the build (its compile guard); this fails the build closed on a
# self-host that has no such guard. _sanitise_lib_dirname already folds the
# per-library prefix, and _PRECOMPILED_SAFE_NAME the archive names; this
# covers the library's own file and folder names in between.
_CMAKE_UNSAFE_NAME = re.compile(r'[\x00-\x1f\x7f";$\\\u0085\u2028\u2029]')


def _cmake_unsafe_name_part(rel_path: Path) -> str | None:
    """The first component of a library-relative path whose name CMake would
    read as syntax if written into a quoted argument, or None."""
    for part in rel_path.parts:
        if _CMAKE_UNSAFE_NAME.search(part):
            return part
    return None


def _idf_tree_version(root: str) -> str:
    """'6.1.1' from an ESP-IDF tree (tools/cmake/version.cmake), '' when it cannot be read."""
    try:
        text = Path(root, 'tools', 'cmake', 'version.cmake').read_text(encoding='utf-8')
    except OSError:
        return ''
    found = dict(re.findall(r'IDF_VERSION_(MAJOR|MINOR|PATCH)\s+(\d+)', text))
    return '.'.join(found[k] for k in ('MAJOR', 'MINOR', 'PATCH')) if len(found) == 3 else ''


def _core_tree_version(root: str) -> str:
    """'4.0.0' from an arduino-esp32 tree (package.json), '' when it cannot be read."""
    try:
        return str(json.loads(Path(root, 'package.json').read_text(encoding='utf-8')).get('version') or '')
    except (OSError, ValueError):
        return ''


def _tree_id(root: str, number: str) -> str:
    """version.txt when the image wrote one (`git describe`, so a commit after a
    release has a name of its own), else the release number the tree carries."""
    try:
        text = Path(root, 'version.txt').read_text(encoding='utf-8').strip()
    except OSError:
        text = ''
    return text or number


@functools.lru_cache(maxsize=None)
def _idf_version_signature() -> str:
    """What the installed toolchain says it is: 'idf-v6.1.1|core-4.0.1'.

    A build dir (its objects, its cmake cache) and a stored firmware belong to
    exactly one of these, so it is part of the key of both, and a chip's build
    dirs are wiped when it changes."""
    idf_root = os.environ.get('IDF_PATH') or '/opt/esp-idf'
    core_root = os.environ.get('ARDUINO_ESP32_PATH') or '/opt/arduino-esp32'
    idf = _tree_id(idf_root, _idf_tree_version(idf_root))
    core = _tree_id(core_root, _core_tree_version(core_root))
    return f"idf-{idf or 'unknown'}|core-{core or 'none'}"


# Type for live progress callback. Called from a worker thread for every
# stdout/stderr line as the build runs. Implementations should be cheap and
# thread-safe (callers commonly stash lines into a dict shared with the main
# event loop). Exceptions raised from the callback are swallowed so a faulty
# UI hook can never break the build.
ProgressCallback = Callable[[str], None]


@dataclass
class _RunResult:
    """Drop-in replacement for the fields we read off subprocess.CompletedProcess."""
    returncode: int
    stdout: str
    stderr: str


def _nice_preexec(nice: int | None):
    """preexec_fn that lowers the child's CPU priority. None = inherit.

    The API and the simulation WebSockets share the box with the compilers;
    a positive nice keeps them responsive under a full CPU, and a per-job
    value lets the overlay rank a paid build's processes above an anonymous
    one's (weights 1024 vs 110 between nice 0 and nice 10) without ever
    stopping or interrupting anyone.
    """
    if not nice or os.name == 'nt':
        return None

    def _apply() -> None:
        try:
            os.nice(int(nice))
        except OSError:
            pass
    return _apply


def _run_with_streaming(
    cmd: list[str],
    *,
    cwd: str,
    env: dict[str, str],
    timeout: float,
    progress_callback: Optional[ProgressCallback],
    nice: int | None = None,
) -> _RunResult:
    """Run `cmd` synchronously and stream stdout + stderr line-by-line.

    Behaves like subprocess.run(capture_output=True, text=True) but invokes
    `progress_callback(line)` for every line as it arrives. When
    progress_callback is None this falls back to a single subprocess.run call
    so we don't pay the threading cost on the unit-test path that doesn't
    care about live output.

    Raises subprocess.TimeoutExpired on timeout (matches the existing flow).
    """
    preexec = _nice_preexec(nice)
    if progress_callback is None:
        cp = subprocess.run(
            cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout,
            preexec_fn=preexec,
        )
        return _RunResult(returncode=cp.returncode, stdout=cp.stdout, stderr=cp.stderr)

    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,  # line-buffered
        preexec_fn=preexec,
    )
    stdout_lines: list[str] = []
    stderr_lines: list[str] = []

    def _drain(stream, sink: list[str]) -> None:
        try:
            for line in iter(stream.readline, ''):
                sink.append(line)
                try:
                    progress_callback(line)
                except Exception:
                    # A faulty progress sink must never break the build.
                    pass
        finally:
            try:
                stream.close()
            except Exception:
                pass

    t_out = threading.Thread(target=_drain, args=(proc.stdout, stdout_lines), daemon=True)
    t_err = threading.Thread(target=_drain, args=(proc.stderr, stderr_lines), daemon=True)
    t_out.start()
    t_err.start()

    try:
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        proc.kill()
        # Give drain threads a chance to flush before we raise.
        t_out.join(timeout=2)
        t_err.join(timeout=2)
        raise

    t_out.join(timeout=5)
    t_err.join(timeout=5)
    return _RunResult(
        returncode=proc.returncode,
        stdout=''.join(stdout_lines),
        stderr=''.join(stderr_lines),
    )


# How many distinct build variants to keep per target before LRU-evicting the
# coldest. Each variant is a full ESP-IDF build tree (~240 MB). Distinct
# variants = distinct (board options x resolved library set). The global ccache
# means an evicted-then-rebuilt variant warms up in seconds.
# Was 12. Each variant is a FULL ~1 GB build tree holding its own copies of
# the same ESP-IDF component objects, so 46 of them had grown to 25 GB while
# ccache - the cache that actually serves EVERY target and variant - sat
# capped at 8 GB, permanently full (99.97%, 153 evictions, 47% hit rate).
# Fewer trees, a bigger shared cache: a variant that gets evicted rebuilds
# quickly FROM ccache, but a ccache miss recompiles from source.
_MAX_BUILD_VARIANTS = 6


def _max_build_variants(idf_target: str) -> int:
    """Variant cap for one target: VELXIO_BUILD_VARIANTS_<TARGET> (e.g.
    VELXIO_BUILD_VARIANTS_ESP32), else VELXIO_BUILD_VARIANTS, else the module
    default. Per target because the hot target on velxio.dev rotates through
    10 distinct variants in half an hour while the others idle at two."""
    for name in (f'VELXIO_BUILD_VARIANTS_{idf_target.upper()}', 'VELXIO_BUILD_VARIANTS'):
        raw = os.environ.get(name, '').strip()
        if raw:
            try:
                return max(1, min(64, int(raw)))
            except ValueError:
                logger.warning(f'[espidf] {name}={raw!r} is not an integer; ignored')
    return _MAX_BUILD_VARIANTS


# ── Replicas of a hot variant ────────────────────────────────────────────────
# Two compiles that hash to the SAME variant serialise on its lock, and on
# velxio.dev the dominant configuration (the default esp32 blink, no
# libraries) is 78% of all ESP-IDF builds: the second heavy slot spent its time
# holding a slot while waiting for the first one's directory. A replica is a
# second full copy of the variant (`v_<hash>_r1`), configured on first use and
# then as warm as the original, with its own lock. A compile picks the first
# replica whose lock is free. Replicas are only CREATED after the variant has
# been found busy a few times in a short window, so a one-off library
# combination never earns a second 400 MB tree.
def _variant_replicas() -> int:
    raw = os.environ.get('VELXIO_BUILD_VARIANT_REPLICAS', '').strip()
    if not raw:
        return 1
    try:
        return max(1, min(8, int(raw)))
    except ValueError:
        logger.warning(f'[espidf] VELXIO_BUILD_VARIANT_REPLICAS={raw!r} is not an integer; using 1')
        return 1


_REPLICA_COLLISION_THRESHOLD = 3     # busy hits before a new replica is created
_REPLICA_COLLISION_WINDOW_S = 600.0  # ...within this many seconds
_VARIANT_COLLISIONS: dict[str, deque] = {}
#: Lock keys of replicas being built in the background right now. A replica
#: is warmed by a background compile of the SAME sources (so its configure
#: matches the variant) rather than by the user's job that hit the collision:
#: a cold build is 30-75 s and that job would rather wait a few seconds for
#: the original. While warming, the replica is neither picked nor re-created.
_WARMING_REPLICAS: set[str] = set()
_BACKGROUND_TASKS: set = set()


def _note_variant_collision(base_key: str) -> bool:
    """Record that every replica of `base_key` was busy. True when the streak
    is long enough to justify creating the next replica."""
    now = time.monotonic()
    hits = _VARIANT_COLLISIONS.setdefault(base_key, deque())
    hits.append(now)
    while hits and now - hits[0] > _REPLICA_COLLISION_WINDOW_S:
        hits.popleft()
    return len(hits) >= _REPLICA_COLLISION_THRESHOLD


def _variant_dir_name(variant_key: str, replica: int = 0) -> str:
    safe = ''.join(c for c in variant_key if c.isalnum() or c in '-_')[:40] or 'default'
    return 'v_' + safe + (f'_r{replica}' if replica else '')


def _variant_lock_key(idf_target: str, variant_key: str, replica: int = 0) -> str:
    base = f'{idf_target}/{variant_key}'
    return base if not replica else f'{base}/r{replica}'


_VARIANT_DIR_RE = re.compile(r'^v_(.+?)(?:_r(\d+))?$')


def _lock_key_for_variant_dir(idf_target: str, dirname: str) -> str | None:
    """Inverse of _variant_dir_name: the lock key a `v_*` directory is built
    under, so eviction can tell whether someone is compiling in it."""
    m = _VARIANT_DIR_RE.match(dirname)
    if not m:
        return None
    return _variant_lock_key(idf_target, m.group(1), int(m.group(2) or 0))


# One compile at a time per build variant. The build queue bounds how many
# compiles run at once, not WHERE they run: two requests that hash to the same
# variant (the deploy gate's smoke fired the S3 OLED example twice, 13 s
# apart) shared one project dir, and the second configure walked into the
# first one's half-copied managed component. The component manager then
# reported it "corrupted" on every later attempt, and that variant was dead
# until someone deleted it by hand (2026-09-03).
_VARIANT_LOCKS: dict[str, asyncio.Lock] = {}
_VARIANT_LOCKS_GUARD = threading.Lock()


def _variant_lock(key: str) -> asyncio.Lock:
    """The lock that serialises compiles inside one persistent build variant."""
    with _VARIANT_LOCKS_GUARD:
        lock = _VARIANT_LOCKS.get(key)
        if lock is None:
            lock = _VARIANT_LOCKS[key] = asyncio.Lock()
        return lock


_CORRUPT_COMPONENT_RE = re.compile(
    r'The downloaded component "([^"]+)"\s+is\s+corrupted', re.IGNORECASE
)
# The refusal of a copy whose hash file is missing or unreadable (component
# manager 3.x, dependency_pre_download_check), which build.cmake wraps too.
_HASHLESS_COMPONENT_RE = re.compile(
    r'File\s+\.component_hash\s+or\s+CHECKSUMS\.json\s+for\s+component\s+'
    r'"?([^"\s]+?)"?\s+in\s+the\s+managed\s+components\s+directory',
    re.IGNORECASE,
)


def _corrupt_managed_component(stderr: str | None) -> str | None:
    """Name of the managed component the IDF component manager refused as
    corrupted, or for its missing hash file (both messages wrap across lines),
    or None for any other cmake failure."""
    for pattern in (_CORRUPT_COMPONENT_RE, _HASHLESS_COMPONENT_RE):
        m = pattern.search(stderr or '')
        if m:
            return m.group(1)
    return None


def _heal_corrupt_managed_components(project_dir: Path, build_dir: Path) -> bool:
    """Drop the variant's managed_components/ (the component manager copies
    them back from its own intact cache on the next configure) and the cmake
    cache that recorded them. Returns True when there was something to drop."""
    removed = False
    managed = project_dir / 'managed_components'
    if managed.exists():
        shutil.rmtree(managed, ignore_errors=True)
        removed = True
    cache = build_dir / 'CMakeCache.txt'
    if cache.exists():
        cache.unlink(missing_ok=True)
        removed = True
    return removed


# ── The component manager's shared cache (velxio/velxio-prod#215) ────────────
# The first configure of a build variant has the IDF component manager fetch
# the project's managed components (esp-dsp, cjson, esp-dl, ...) into ITS cache
# and copy them into the variant's managed_components/. That cache is one
# directory for every build on the machine, and the manager does not lock it:
# a component it finds incomplete there is extracted again (rmtree, then
# unpack) while another build may be copying that very component out. Two NEW
# variants configured together on staging (2026-11-08, right after a deploy,
# when the cache starts empty): one copy died with shutil.Error and left
# esp-dsp in its variant with 156 of 497 files and no .component_hash, and the
# manager then refused that copy on every later compile of the variant. The
# variant locks above cannot help: those were two variants. So a configure
# that may fetch holds one lock per cache, a file lock in the cache directory,
# which also holds between processes (and between containers, should the
# cache ever be shared through a volume).
_COMPONENT_LOCK_NAME = '.velxio-configure.lock'
_COMPONENT_LOCK_POLL_S = 0.2
# A configure holds the lock for up to three cmake runs of at most 300 s each;
# past that a waiter configures without it rather than wait for ever.
_COMPONENT_LOCK_MAX_WAIT_S = 960.0
_COMPONENT_HASH_RE = re.compile(r'^[A-Fa-f0-9]{64}$')  # the manager's SHA256_RE

try:  # POSIX
    import fcntl as _fcntl
except ImportError:  # pragma: no cover - Windows
    _fcntl = None
try:  # Windows
    import msvcrt as _msvcrt
except ImportError:
    _msvcrt = None


def _component_cache_dir(env) -> Path:
    """The component manager's download cache for a build run with `env`:
    IDF_COMPONENT_CACHE_PATH, else the per-user cache dir the manager picks
    for itself (idf_component_tools.file_cache.system_cache_path)."""
    explicit = (env.get('IDF_COMPONENT_CACHE_PATH') or '').strip()
    if explicit:
        return Path(os.path.expanduser(explicit))
    home = (env.get('HOME') or '').strip() or os.path.expanduser('~')
    if sys.platform.startswith('win'):
        base = (env.get('LOCALAPPDATA') or '').strip() or os.path.join(home, 'AppData', 'Local')
        return Path(base) / 'Espressif' / 'ComponentManager' / 'Cache'
    if sys.platform == 'darwin':
        return Path(home) / 'Library' / 'Caches' / 'Espressif' / 'ComponentManager'
    base = (env.get('XDG_CACHE_HOME') or '').strip() or os.path.join(home, '.cache')
    return Path(base) / 'Espressif' / 'ComponentManager'


def _try_lock_fd(fd: int) -> bool:
    """An exclusive lock on `fd` without blocking: False while another holder
    (another open of the file, in this process or any other) has it."""
    if _fcntl is not None:
        try:
            _fcntl.flock(fd, _fcntl.LOCK_EX | _fcntl.LOCK_NB)
            return True
        except BlockingIOError:
            return False
    if _msvcrt is not None:
        try:
            os.lseek(fd, 0, os.SEEK_SET)
            _msvcrt.locking(fd, _msvcrt.LK_NBLCK, 1)
            return True
        except OSError:
            return False
    return True


def _unlock_fd(fd: int) -> None:
    try:
        if _fcntl is not None:
            _fcntl.flock(fd, _fcntl.LOCK_UN)
        elif _msvcrt is not None:
            os.lseek(fd, 0, os.SEEK_SET)
            _msvcrt.locking(fd, _msvcrt.LK_UNLCK, 1)
    except OSError:
        pass


@contextlib.asynccontextmanager
async def _component_manager_lock(cache_dir: Path, progress_callback=None):
    """Hold the component manager's cache for one configure.

    Polled (never a blocking flock in a worker thread): a cancelled compile
    must not leave a thread behind that takes the lock later and never gives
    it back. A holder that dies releases it with its file descriptor."""
    fd: int | None = None
    try:
        cache_dir.mkdir(parents=True, exist_ok=True)
        fd = os.open(str(cache_dir / _COMPONENT_LOCK_NAME), os.O_CREAT | os.O_RDWR, 0o644)
    except OSError as exc:
        logger.warning(
            f'[espidf] no component-manager lock in {cache_dir} ({exc}); configuring without it'
        )
    if fd is None:
        yield
        return
    locked = False
    try:
        t0 = time.monotonic()
        waiting = False
        while True:
            try:
                locked = _try_lock_fd(fd)
            except OSError as exc:
                logger.warning(f'[espidf] component-manager lock failed ({exc}); configuring without it')
                break
            if locked:
                break
            if not waiting:
                waiting = True
                logger.info('[espidf] another build is fetching ESP-IDF components; waiting for it')
                if progress_callback is not None:
                    try:
                        progress_callback(
                            '[velxio] waiting for another build to finish fetching ESP-IDF components\n'
                        )
                    except Exception:
                        pass
            if time.monotonic() - t0 > _COMPONENT_LOCK_MAX_WAIT_S:
                logger.warning(
                    f'[espidf] component-manager lock still held after '
                    f'{_COMPONENT_LOCK_MAX_WAIT_S:.0f}s; configuring without it'
                )
                break
            await asyncio.sleep(_COMPONENT_LOCK_POLL_S)
        if waiting:
            _timing_note(component_lock_wait_ms=int((time.monotonic() - t0) * 1000))
        yield
    finally:
        if locked:
            _unlock_fd(fd)
        os.close(fd)


def _broken_managed_components(project_dir: Path) -> list[Path]:
    """The variant's managed components that the component manager would
    refuse on every configure: a copy without a valid .component_hash, which
    the manager writes with the copy (an interrupted copy has none)."""
    try:
        entries = list((project_dir / 'managed_components').iterdir())
    except OSError:
        return []
    broken = []
    for entry in entries:
        if not entry.is_dir():
            continue
        try:
            digest = (entry / '.component_hash').read_text(encoding='utf-8').strip()
        except (OSError, UnicodeDecodeError):
            digest = ''
        if not _COMPONENT_HASH_RE.match(digest):
            broken.append(entry)
    return sorted(broken)


def _repair_managed_components(project_dir: Path) -> list[str]:
    """Remove the broken managed components (see _broken_managed_components):
    with the copy gone, the next configure has the manager copy it again from
    its cache instead of failing. Returns the names removed."""
    removed = []
    for entry in _broken_managed_components(project_dir):
        shutil.rmtree(entry, ignore_errors=True)
        removed.append(entry.name)
    return removed


_LOCK_DEPENDENCY_RE = re.compile(r'^  ([^\s:#][^:]*):\s*$')
_LOCK_SOURCE_TYPE_RE = re.compile(r'^      type:\s*(\S+)\s*$')


def _locked_managed_components(project_dir: Path) -> list[str]:
    """The managed_components/ entries the variant's dependencies.lock says
    the component manager copies there: each dependency resolved from the
    registry or from git, `namespace/name` as `namespace__name` (ESP-IDF
    itself and local components are not copied). Read line by line: the lock
    is the component manager's own two-space YAML, and this module needs no
    YAML parser for one list of names."""
    try:
        lines = (project_dir / 'dependencies.lock').read_text(encoding='utf-8').splitlines()
    except (OSError, UnicodeDecodeError):
        return []
    names: set[str] = set()
    in_deps = False
    current: str | None = None
    for line in lines:
        if line.startswith('dependencies:'):
            in_deps = True
            continue
        if line and not line.startswith(' '):
            in_deps = False
        if not in_deps:
            continue
        m = _LOCK_DEPENDENCY_RE.match(line)
        if m:
            current = m.group(1).strip().strip('\'"')
            continue
        m = _LOCK_SOURCE_TYPE_RE.match(line)
        if m and current and m.group(1) in ('service', 'git'):
            names.add(current.replace('/', '__'))
    return sorted(names)


def _configure_may_fetch(project_dir: Path, build_dir: Path, manifest_changed: bool) -> bool:
    """Whether a configure in this build dir may have the component manager
    fetch, and so needs _component_manager_lock: the dir's first configure (no
    configure ever completed there), a manifest that changed, managed
    components missing or broken. A copy is missing when its dependencies.lock
    lists it and managed_components/ does not hold it (#215: a copy gone
    altogether is fetched again just like one without its hash file). A warm
    dir whose copies are all in place only has their hash files read."""
    if manifest_changed or not (build_dir / 'build.ninja').is_file():
        return True
    managed = project_dir / 'managed_components'
    if not managed.is_dir():
        return True
    if any(not (managed / name).is_dir() for name in _locked_managed_components(project_dir)):
        return True
    return bool(_broken_managed_components(project_dir))


# ── What a precompiled library archive is (velxio/velxio-prod#214) ────────────
# Since #87 the build links the archives a precompiled library ships for the
# chip (_precompiled_link). An archive built for another generation of the
# core links against the wrong C library: micro_ros_arduino 3.0.0-iron's
# libmicroros.a was compiled by "GCC: (crosstool-NG esp-2021r2) 8.4.0", the
# ESP-IDF 4.x toolchain behind arduino-esp32 2.x, where time_t is 32 bits
# (ESP-IDF 5 made it 64), and it carries its own copies of the runtime's 64-bit
# atomics, which ESP-IDF 5's newlib also defines. The user saw four "multiple
# definition" linker lines after a full build, for an archive that would have
# kept time in whole seconds had it linked. The verdict comes from the archive
# itself: the toolchain each object records in .comment, and what it defines.
class PrecompiledLibraryError(Exception):
    """A library's precompiled archive cannot be part of this build. str() is
    the one-line summary; `details` says what the archive is and why."""

    def __init__(self, summary: str, details: str):
        super().__init__(summary)
        self.details = details


@dataclass(frozen=True)
class _ArchiveFacts:
    objects: int                       # ELF objects read
    compilers: tuple[str, ...]         # distinct "GCC: (...) x.y.z" records
    esp_gcc_majors: tuple[int, ...]    # GCC majors of Espressif toolchain records
    runtime_defs: tuple[str, ...]      # strong __atomic_* / __sync_* definitions


_ARCHIVE_FACTS: dict[tuple[str, int, int], _ArchiveFacts] = {}
_GCC_RECORD_RE = re.compile(rb'GCC: \(([^)\x00]*)\) (\d+)\.(\d+)(?:\.(\d+))?')
# The names GCC gives the helpers it calls for atomics it cannot inline. They
# belong to the toolchain's runtime (ESP-IDF 5: newlib's stdatomic.c), never to
# a library: a strong copy in an archive is a duplicate at link.
_RUNTIME_HELPER_PREFIXES = (b'__atomic_', b'__sync_')
# ESP-IDF 5.0 moved to the esp-2022r1 toolchain (GCC 11.2) and made time_t
# 64-bit; every ESP-IDF 4.x toolchain (esp-2019r2 .. esp-2021r2) is GCC 8.
_IDF5_FIRST_GCC_MAJOR = 11


def _ar_members(data: bytes):
    """(name, bytes) for each member of a GNU/BSD `ar` archive; stops quietly
    at anything it cannot read."""
    if not data.startswith(b'!<arch>\n'):
        return
    pos, longnames = 8, b''
    while pos + 60 <= len(data):
        header = data[pos:pos + 60]
        if header[58:60] != b'`\n':
            return
        try:
            size = int(header[48:58].decode('ascii').strip() or '0')
        except ValueError:
            return
        name = header[:16].decode('latin-1').rstrip()
        body = data[pos + 60:pos + 60 + size]
        pos += 60 + size + (size & 1)
        if name in ('/', '/SYM64/', '__.SYMDEF', '__.SYMDEF SORTED'):
            continue
        if name == '//':
            longnames = body
            continue
        if name.startswith('#1/'):  # BSD: the name leads the body
            try:
                n = int(name[3:])
            except ValueError:
                return
            name, body = body[:n].rstrip(b'\x00').decode('latin-1'), body[n:]
        elif name.startswith('/') and name[1:].isdigit():  # GNU long name
            off = int(name[1:])
            end = longnames.find(b'/\n', off)
            name = longnames[off:end if end >= 0 else None].decode('latin-1')
        else:
            name = name.rstrip('/')
        yield name, body


def _elf32_facts(obj: bytes) -> tuple[list[bytes], list[str]] | None:
    """(.comment strings, strong __atomic_*/__sync_* definitions) of a 32-bit
    little-endian ELF object (every ESP32 target), or None for anything else."""
    if len(obj) < 52 or obj[:4] != b'\x7fELF' or obj[4] != 1 or obj[5] != 1:
        return None
    try:
        (shoff,) = struct.unpack_from('<I', obj, 32)
        shentsize, shnum, shstrndx = struct.unpack_from('<HHH', obj, 46)
        if not shoff or shentsize < 40 or shoff + shnum * shentsize > len(obj):
            return None
        sections = [
            struct.unpack_from('<IIIIIIIIII', obj, shoff + i * shentsize) for i in range(shnum)
        ]

        def cstr(section: tuple, offset: int) -> bytes:
            start = section[4] + offset
            end = obj.find(b'\x00', start, section[4] + section[5])
            return obj[start:end if end >= 0 else section[4] + section[5]]

        names = sections[shstrndx] if shstrndx < shnum else None
        comments: list[bytes] = []
        runtime: list[str] = []
        for sh in sections:
            sh_name, sh_type, _f, _a, off, size, link = sh[:7]
            if names is not None and sh_type == 1 and cstr(names, sh_name) == b'.comment':
                comments += [s for s in obj[off:off + size].split(b'\x00') if s]
            elif sh_type == 2 and link < shnum:  # SHT_SYMTAB
                strtab = sections[link]
                for k in range(size // 16):
                    st_name, _v, _s, st_info, _o, st_shndx = struct.unpack_from(
                        '<IIIBBH', obj, off + 16 * k,
                    )
                    # Defined and GLOBAL: a WEAK copy yields to the runtime's.
                    if st_info >> 4 != 1 or st_shndx == 0:
                        continue
                    sym = cstr(strtab, st_name)
                    if sym.startswith(_RUNTIME_HELPER_PREFIXES):
                        runtime.append(sym.decode('latin-1'))
        return comments, runtime
    except struct.error:
        return None


def _is_real_archive(path: Path) -> bool:
    """`path` is a regular file holding an ar archive (velxio/velxio-prod#223).
    The build copies a precompiled library's archives (following a symbolic
    link to the file it names) and the linker reads whatever is there: a text
    file as a linker script, whose INPUT and INCLUDE commands read the files
    they name, and a thin archive (`!<thin>`) as the paths it lists."""
    if path.is_symlink():
        return False
    try:
        with open(path, 'rb') as fh:
            return fh.read(8) == b'!<arch>\n'
    except OSError:
        return False


def _archive_facts(path: Path) -> _ArchiveFacts | None:
    """What `path` (an `ar` archive of ELF objects) records about its build,
    or None when it holds no ELF object. Cached per file version."""
    try:
        st = path.stat()
    except OSError:
        return None
    key = (str(path.resolve()), st.st_size, st.st_mtime_ns)
    if key in _ARCHIVE_FACTS:
        return _ARCHIVE_FACTS[key]
    try:
        data = path.read_bytes()
    except OSError:
        return None
    objects = 0
    compilers: set[str] = set()
    majors: set[int] = set()
    runtime: set[str] = set()
    for _name, body in _ar_members(data):
        facts = _elf32_facts(body)
        if facts is None:
            continue
        objects += 1
        comments, defs = facts
        runtime.update(defs)
        for comment in comments:
            m = _GCC_RECORD_RE.search(comment)
            if not m:
                continue
            compilers.add(
                f'GCC {m.group(0).decode("latin-1").rsplit(" ", 1)[-1]} '
                f'({m.group(1).decode("latin-1")})'
            )
            if b'esp-' in m.group(1):
                majors.add(int(m.group(2)))
    result = None if not objects else _ArchiveFacts(
        objects, tuple(sorted(compilers)), tuple(sorted(majors)), tuple(sorted(runtime)),
    )
    if len(_ARCHIVE_FACTS) > 256:
        _ARCHIVE_FACTS.clear()
    _ARCHIVE_FACTS[key] = result
    return result


def _precompiled_archive_problem(facts: _ArchiveFacts | None, idf5: bool) -> tuple[str, list[str]] | None:
    """Why an archive with these facts cannot be linked into a build on ESP-IDF
    5 (`idf5`) or 4.x: (clause for the summary, lines of explanation), or None."""
    if facts is None:
        return None
    built_idf4 = any(m < _IDF5_FIRST_GCC_MAJOR for m in facts.esp_gcc_majors)
    lines: list[str] = []
    clause = ''
    if facts.compilers:
        lines.append(f'Compiled by: {", ".join(facts.compilers)}')
    if idf5 and built_idf4:
        clause = (
            'was built for ESP-IDF 4.x (arduino-esp32 2.x), and Velxio builds ESP32 '
            'sketches with arduino-esp32 3.x on ESP-IDF 5'
        )
        lines.append(
            'Why: that is the ESP-IDF 4.x toolchain. ESP-IDF 5 changed the C library '
            'the archive was compiled against (time_t became 64-bit, among others), so '
            'code built for 4.x reads and writes those structures with the old layout: '
            'even linked, it would not run correctly.'
        )
    # The other direction, an ESP-IDF 5 archive in a build on ESP-IDF 4.x (only
    # with VELXIO_ARDUINO_IDF5=0 or no ESP-IDF 5 installed), links as it did
    # before #214: no failure of it is known, and refusing it by toolchain alone
    # blocked real libraries (bsec2's ESP32-S3 and C3 archives).
    if idf5 and facts.runtime_defs:
        lines.append(
            f'It {"also " if clause else ""}defines {", ".join(facts.runtime_defs)}, '
            'which the toolchain runtime provides (on ESP-IDF 5, its C library), so '
            'the link fails with "multiple definition" errors.'
        )
        if not clause:
            clause = (
                "defines the compiler runtime's own atomic helpers, which ESP-IDF's "
                'C library also defines'
            )
    if not clause:
        return None
    return clause, lines


def _evict_cold_variants(target_dir: Path, keep: int, idf_target: str | None = None) -> None:
    """LRU-evict variant dirs (``v_*``) beyond ``keep``, coldest mtime first.

    Never evicts a variant whose lock is held: with two compiles of one target
    running at once (different variants, or replicas of one), the coldest
    sibling by mtime can be the one a long cold build is still writing into.
    Its mtime is stamped at prepare time and again when its build finishes
    (see _attempt), so a variant only looks cold once it has been idle.
    """
    try:
        variants = [
            d for d in target_dir.iterdir()
            if d.is_dir() and d.name.startswith('v_')
        ]
    except OSError:
        return
    if len(variants) <= keep:
        return
    target = idf_target or target_dir.name

    def _busy(d: Path) -> bool:
        key = _lock_key_for_variant_dir(target, d.name)
        if key is None:
            return False
        with _VARIANT_LOCKS_GUARD:
            lock = _VARIANT_LOCKS.get(key)
        return bool(lock is not None and lock.locked())

    variants.sort(key=lambda d: d.stat().st_mtime if d.exists() else 0.0)
    excess = len(variants) - keep
    for d in variants:
        if excess <= 0:
            break
        if _busy(d):
            logger.info(f'[espidf] not evicting {d.name}: a compile holds its lock')
            continue
        logger.info(f'[espidf] LRU-evicting cold build variant {d.name}')
        shutil.rmtree(d, ignore_errors=True)
        excess -= 1


def _ninja_parallelism_args() -> list[str]:
    """`-j N` / `-l L` for ninja from VELXIO_NINJA_JOBS / VELXIO_NINJA_LOAD_LIMIT.

    Unset (the OSS default) leaves ninja's own choice, nproc + 2. velxio.dev
    runs two heavy slots on 6 vCPU, where two such ninjas plus the light lane
    measured 34 runnable compiler threads at peak; the deployment caps them
    in docker-compose.yml. `-l` throttles on the 1-minute load average, so a
    build alone still gets the whole box.
    """
    args: list[str] = []
    raw_jobs = os.environ.get('VELXIO_NINJA_JOBS', '').strip()
    if raw_jobs:
        try:
            jobs = int(raw_jobs)
            if jobs > 0:
                args += ['-j', str(jobs)]
        except ValueError:
            logger.warning(f'[espidf] VELXIO_NINJA_JOBS={raw_jobs!r} is not an integer; ignored')
    raw_load = os.environ.get('VELXIO_NINJA_LOAD_LIMIT', '').strip()
    if raw_load:
        try:
            load = float(raw_load)
            if load > 0:
                args += ['-l', str(load)]
        except ValueError:
            logger.warning(f'[espidf] VELXIO_NINJA_LOAD_LIMIT={raw_load!r} is not a number; ignored')
    return args


_CONFIGURE_TROUBLE_MARKERS = (
    'CMake Error',
    'ninja: error',
    'missing and no known rule to make it',
    'error: loading \'build.ninja\'',
)


def _ninja_failure_wants_configure(result: _RunResult) -> bool:
    """True when a failed ninja run on a warm dir looks like a configure
    problem (cmake re-run failed, an input vanished, a manifest changed) rather
    than a compiler error in the user's code. The fast path falls back to the
    explicit configure exactly once on these."""
    text = (result.stdout or '') + '\n' + (result.stderr or '')
    if _corrupt_managed_component(text):
        return True
    return any(marker in text for marker in _CONFIGURE_TROUBLE_MARKERS)


def _ninja_log_step_count(build_dir: 'str | Path') -> int:
    """Number of completed build steps recorded in ``build_dir/.ninja_log``
    (0 when absent/unreadable). Diagnostics only — used to say how far a
    timed-out build got."""
    try:
        with open(Path(build_dir) / '.ninja_log', encoding='utf-8', errors='replace') as fh:
            return max(0, sum(1 for _ in fh) - 1)  # first line is the header
    except OSError:
        return 0


# ── .ino prototype generation ────────────────────────────────────────────────
# arduino-cli runs ctags over the sketch and injects forward declarations so
# the classic Arduino idiom — helpers defined AFTER setup()/loop() that use
# them — compiles. This pipeline writes sketch.ino.cpp itself and never did,
# so every such sketch died with "'foo' was not declared in this scope".
# This is a conservative ctags stand-in: it only emits prototypes for
# top-level, single-signature-line function definitions and skips anything
# ambiguous (templates, methods, default args, function-pointer params).

_INO_CTRL_KEYWORDS = frozenset((
    'if', 'else', 'for', 'while', 'switch', 'do', 'return', 'sizeof',
    'catch', 'case', 'new', 'delete', 'throw', 'goto',
))

_INO_FUNC_RE = re.compile(
    r'^[ \t]*([A-Za-z_][A-Za-z0-9_:<>,\*&\s]*?[\s\*&])'   # return type part
    r'([A-Za-z_]\w*)'                                      # function name
    r'[ \t]*\(([^;{}()]*)\)'                               # params (no nesting)
    r'[ \t\r\n]*\{',
    re.M,
)

# _ino_function_heads() yields what _INO_FUNC_RE.finditer() yields, reading
# the text once: the name, parameters and '{' of every match (_INO_HEAD_RE,
# each found once), then the line start the regex matches from, read off the
# run of return-type characters before the name. (The return type may run
# across lines, so finditer() itself tries every line start of such a run.)
_INO_HEAD_RE = re.compile(r'(?<=[\s*&])[A-Za-z_]\w*[ \t]*\([^;{}()]*\)[ \t\r\n]*\{')
_INO_TYPE_PUNCT = frozenset(string.ascii_letters + string.digits + '_:<>,*&')
_INO_TYPE_START = frozenset(string.ascii_letters + '_')


def _ino_function_heads(scan: str):
    """The matches of _INO_FUNC_RE.finditer(scan), in time linear in scan.

    A match ends with a head _INO_HEAD_RE finds (a name preceded by [\\s*&],
    its parameters and the '{'), and everything from the line start it
    begins at up to the name is return-type characters ([A-Za-z0-9_:<>,*&]
    or \\s): those are the run that ends right before the name, and no
    other head can be reached through it (a head's '(' ends every run). The
    regex tries line starts in order, so the match begins at the first line
    start of the run whose first character past spaces and tabs is a letter
    or '_' at least two characters before the name."""
    pos = 0
    for head in _INO_HEAD_RE.finditer(scan):
        name = head.start()
        run = name - 1
        while run > pos and (scan[run - 1] in _INO_TYPE_PUNCT or scan[run - 1].isspace()):
            run -= 1
        line = run if run == 0 or scan[run - 1] == '\n' else scan.find('\n', run, name - 1) + 1 or -1
        while 0 <= line <= name - 2:
            first = line
            while first < name and scan[first] in ' \t':
                first += 1
            if first <= name - 2 and scan[first] in _INO_TYPE_START:
                m = _INO_FUNC_RE.match(scan, line)
                if m is not None:
                    yield m
                    pos = m.end()
                break
            line = scan.find('\n', line, name - 1) + 1 or -1


# _blank_noncode's scanner: where a directive line starts (only spaces and
# tabs before its '#'), and where a string or char literal stops (its closing
# quote, or a backslash whose next character it skips).
_DIRECTIVE_START = re.compile(r'[ \t]*#')
_LITERAL_STOP = {'"': re.compile(r'["\\]'), "'": re.compile(r"['\\]")}
_NOT_NEWLINE = re.compile(r'[^\n]')
_SPACES = tuple(' ' * k for k in range(256))


def _blank_noncode(source: str) -> str:
    """Return a same-length copy with comments, string/char literals and
    preprocessor lines replaced by spaces (newlines preserved), so brace
    counting and signature matching never trip on their contents.

    One pass, linear in the source: the code between two delimiters is
    skipped with str.find (the next '/', quote and '#' are each found once and
    kept until the scan passes them), and each comment, literal or directive
    is blanked as one slice. A literal keeps its quotes; a backslash in it
    skips the character after it; a directive runs to the first newline no
    backslash escapes. The scan used to copy the rest of the source at every
    line start to see whether the line was a directive: quadratic, up to 20 s
    for a 2.5 MB project once the WiFi rewrite blanked every file of it, on
    the backend's event loop (velxio/velxio-prod#191). The copy is written as
    the scan goes, so no list of every blanked range is kept until the end
    (on text made of short string literals, that list held some 100 bytes
    per byte of source).
    """
    n = len(source)
    find = source.find
    out: list[str] = []                 # the copy so far, in pieces: source[:done], blanked
    done = 0

    def blank(start: int, end: int) -> None:
        """Add source[done:end] to the copy, with [start, end) blanked
        (newlines kept)."""
        nonlocal done
        if start == end:
            return
        out.append(source[done:start])
        if find('\n', start, end) >= 0:
            out.append(_NOT_NEWLINE.sub(' ', source[start:end]))
        elif end - start < len(_SPACES):
            out.append(_SPACES[end - start])
        else:
            out.append(' ' * (end - start))
        done = end

    i = 0                               # the scan is in code from here
    slash = dquote = squote = hash_ = -1  # next '/', '"', "'", '#' at or after i; n: none
    directive = 0 if _DIRECTIVE_START.match(source) else -1  # a directive line starts here
    while True:
        if directive >= 0:
            end = find('\n', directive)
            while end > 0 and source[end - 1] == '\\':
                end = find('\n', end + 1)
            if end < 0:
                blank(directive, n)
                break
            blank(directive, end)
            i = end + 1
            directive = i if _DIRECTIVE_START.match(source, i) else -1
            continue
        if slash < i:
            slash = find('/', i)
            if slash < 0:
                slash = n
        if dquote < i:
            dquote = find('"', i)
            if dquote < 0:
                dquote = n
        if squote < i:
            squote = find("'", i)
            if squote < 0:
                squote = n
        k = min(slash, dquote, squote)
        # A '#' in the code before k, with only spaces and tabs before it on
        # its line, starts a directive.
        if hash_ < i:
            hash_ = find('#', i)
            if hash_ < 0:
                hash_ = n
        while hash_ < k:
            j = hash_ - 1
            while j >= 0 and source[j] in ' \t':
                j -= 1
            if j < 0 or source[j] == '\n':
                directive = j + 1
                break
            hash_ = find('#', hash_ + 1)
            if hash_ < 0:
                hash_ = n
        if directive >= 0:
            continue
        if k == n:
            break
        if k == slash:
            after = source[k + 1:k + 2]
            if after == '/':          # a line comment, up to its newline
                end = find('\n', k + 2)
                i = n if end < 0 else end
                blank(k, i)
            elif after == '*':        # a block comment, through its */
                end = find('*/', k + 2)
                i = n if end < 0 else end + 2
                blank(k, i)
            else:
                i = k + 1
            continue
        stop = _LITERAL_STOP[source[k]].search   # a literal, up to its closing quote
        j = k + 1
        while True:
            m = stop(source, j)
            if m is None:
                blank(k + 1, n)
                i = n
                break
            j = m.start()
            if source[j] == '\\':
                j += 2
                continue
            blank(k + 1, j)
            i = j + 1
            break
    out.append(source[done:])
    return ''.join(out)


def _drop_block_comments(code: str) -> str:
    r"""`code` with every /* ... */ comment replaced by one space: what
    re.sub(r'/\*.*?\*/', ' ', code, flags=re.DOTALL) returns, reading the
    text once (once a '/*' has no '*/' after it, no later '/*' has one)."""
    out: list[str] = []
    pos = 0
    while True:
        start = code.find('/*', pos)
        if start < 0:
            break
        end = code.find('*/', start + 2)
        if end < 0:
            break
        out.append(code[pos:start])
        out.append(' ')
        pos = end + 2
    out.append(code[pos:])
    return ''.join(out)


_INCLUDE_HEAD = re.compile(r'#\s*include\s*(?=[<"])')


def _first_include(line: str) -> tuple[str, bool] | None:
    r"""(spec, quoted) of the first `#include <spec>` or `#include "spec"` in
    `line`: what re.search(r'#\s*include\s*(?:<([^>]+)>|"([^"]+)")', line)
    finds, reading the line once: the next '>' and '"' are found once and
    kept until passed."""
    after = {'>': -1, '"': -1}
    for m in _INCLUDE_HEAD.finditer(line):
        start = m.end() + 1
        close = '>' if line[m.end()] == '<' else '"'
        at = after[close]
        if at < start:
            at = line.find(close, start)
            after[close] = at = len(line) if at < 0 else at
        if start < at < len(line):
            return line[start:at], close == '"'
    return None


def generate_ino_prototypes(source: str) -> str:
    """Insert forward declarations for top-level function definitions right
    before the first one, followed by a #line directive so compiler error
    line numbers keep matching the un-inserted text. Returns the source
    unchanged when nothing safe to declare is found."""
    scan = _blank_noncode(source)

    # depth prefix: depth[i] = brace depth just before scan[i]
    depths = []
    d = 0
    for ch in scan:
        depths.append(d)
        if ch == '{':
            d += 1
        elif ch == '}':
            d = max(0, d - 1)

    protos: list[str] = []
    seen: set[str] = set()
    first_pos: int | None = None
    for m in _ino_function_heads(scan):
        sig_start = m.start()
        if depths[m.end() - 1] != 0:
            continue  # method body / nested — the '{' must open at depth 0
        rtype = ' '.join(m.group(1).split())
        name = m.group(2)
        params = ' '.join(m.group(3).split())
        if not rtype or name in _INO_CTRL_KEYWORDS:
            continue
        first_tok = rtype.split()[0] if rtype.split() else ''
        if first_tok in _INO_CTRL_KEYWORDS:
            continue
        if '::' in rtype or '::' in name or 'operator' in rtype:
            continue  # class methods / operators declare themselves
        if '<' in rtype or '>' in rtype or 'template' in rtype.split():
            continue  # templated heads/returns — never guess those
        if '=' in params or '{' in params:
            continue  # default args would be re-stated -> hard error
        # a `template<...>` head on a preceding line makes a bare prototype wrong
        lookback = scan[max(0, sig_start - 160):sig_start]
        if re.search(r'template\s*<[^<>]*>\s*$', lookback):
            continue
        proto = f'{rtype} {name}({params});'
        if proto not in seen:
            seen.add(proto)
            protos.append(proto)
        if first_pos is None:
            first_pos = sig_start

    if not protos or first_pos is None:
        return source

    insert_line = source.count('\n', 0, first_pos) + 1
    block = (
        '// Velxio: auto-generated forward declarations (.ino semantics)\n'
        + '\n'.join(protos)
        + f'\n#line {insert_line}\n'
    )
    return source[:first_pos] + block + source[first_pos:]


# The toolchain-change wipe below removes EVERY variant of a target. It used
# to be safe by construction (prepare ran on the event loop, so two compiles
# could not interleave in it); now that prepare runs in a worker thread, two
# first-after-restart compiles of one target must not both decide to wipe.
_TARGET_SENTINEL_GUARD = threading.Lock()

# Where prepare stashes the previous build's generated user_libs CMakeLists so
# the merge can hand the regenerated file its old mtime when the bytes are
# identical (it is a configure dependency; a fresh mtime re-runs cmake).
_USERLIBS_CMAKE_STASH = '.velxio-userlibs-cmake.prev'
# The two configure inputs under main/ get the same treatment: prepare wipes
# main/ and restores it from the template, so both come back with a fresh
# mtime every build even when their bytes are the previous build's.
_MAIN_CMAKE_STASH = '.velxio-main-cmake.prev'
_MANIFEST_STASH = '.velxio-manifest.prev'


def _stash_for_next_build(src: Path, stash: Path) -> None:
    """Keep a copy of a configure input (bytes AND mtime) before main/ is
    wiped, or drop the stale stash when the input did not exist this time."""
    try:
        if src.is_file():
            shutil.copy2(src, stash)  # copy2 keeps the mtime
        else:
            stash.unlink(missing_ok=True)
    except OSError:
        pass


_MAIN_INCLUDE_TOKEN = 'INCLUDE_DIRS "."'
_USER_LIBS_INCLUDE_DIR = '"../user_libs/user_libs_all"'


def main_cmake_with_user_libs(cmake_text: str) -> str:
    """main/CMakeLists.txt with the merged library headers on main's include path.

    INCLUDE_DIRS is the ONLY thing to add. main names no REQUIRES on purpose:
    ESP-IDF then makes it depend on every component in the build, user_libs_all
    included (project.cmake does that only "when user did not set
    REQUIRES/PRIV_REQUIRES manually"). This function used to append
    user_libs_all to a REQUIRES line; writing one back would shrink the IDF a
    sketch can reach down to the named closure again, which is issue #342.
    """
    if _USER_LIBS_INCLUDE_DIR in cmake_text:
        return cmake_text
    return cmake_text.replace(
        _MAIN_INCLUDE_TOKEN, f'{_MAIN_INCLUDE_TOKEN} {_USER_LIBS_INCLUDE_DIR}')


def _restore_mtime_if_unchanged(path: Path, stash: Path) -> bool:
    """Give a regenerated configure input its previous mtime when its bytes
    did not change, so ninja's RERUN_CMAKE rule does not see it as new.

    Returns True when the bytes DIFFER from the stashed copy (or there was no
    stash): the caller then knows the configure has to run.
    """
    try:
        if not stash.is_file():
            return True
        if stash.read_text(encoding='utf-8') != path.read_text(encoding='utf-8'):
            return True
        st = stash.stat()
        os.utime(path, (st.st_atime, st.st_mtime))
        return False
    except (OSError, UnicodeDecodeError):
        return True


def _prepare_persistent_project_dir(
    idf_target: str,
    variant_key: str = 'default',
    replica: int = 0,
) -> Path:
    """Return a persistent project dir for (idf_target, variant_key), created
    from the template on first use and with the per-compile parts (main/,
    user_libs/) reset each call so a previous sketch doesn't leak into the next.

    Each distinct ``variant_key`` gets its OWN dir with its OWN ``build/`` that
    is NEVER wiped/reconfigured for a different config. The caller folds the
    board options AND the resolved library set into the key, so two compiles
    that would produce a different ESP-IDF component graph never share a build/.
    Sharing one build/ across configs caused intermittent cmake-configure
    failures, stale-object false positives, and nested-build breakage (a wiped+
    reconfigured dir loses ESP-IDF managed-component temp files). Same variant
    -> same dir -> warm ninja incremental + ccache. Cold variant -> fresh build,
    fast via the global ccache. The variant set is LRU-bounded per target.
    """
    target_dir = _BUILD_ROOT / idf_target
    target_dir.mkdir(parents=True, exist_ok=True)

    # Wipe ALL variants for this target if the toolchain changed (cached .o
    # files are no longer ABI-compatible).
    with _TARGET_SENTINEL_GUARD:
        sentinel = target_dir / '.idf_version'
        current_signature = _idf_version_signature()
        if sentinel.exists() and sentinel.read_text(encoding='utf-8').strip() != current_signature:
            logger.info(f'[espidf] toolchain version changed; wiping {target_dir}')
            shutil.rmtree(target_dir, ignore_errors=True)
            target_dir.mkdir(parents=True, exist_ok=True)
        sentinel.write_text(current_signature, encoding='utf-8')

    # One-time cleanup of the pre-variant layout (target_dir/project) so it
    # doesn't orphan ~240 MB after the upgrade to per-variant dirs.
    legacy_project = target_dir / 'project'
    if legacy_project.exists():
        shutil.rmtree(legacy_project, ignore_errors=True)
        (target_dir / '.options_hash').unlink(missing_ok=True)

    variant_dir = target_dir / _variant_dir_name(variant_key, replica)
    project_dir = variant_dir / 'project'

    if not project_dir.exists():
        variant_dir.mkdir(parents=True, exist_ok=True)
        shutil.copytree(_TEMPLATE_DIR, project_dir)
    else:
        # Reset per-compile parts only; keep build/ (warm for this variant).
        # copytree preserves the template's mtimes, so main/CMakeLists.txt
        # does NOT look new to ninja after this. That is also true of the
        # template's main.cpp, which is why _compile_in_dir runs
        # _advance_changed_inputs before ninja: an mtime copied from the
        # template must never let an object built from other content survive.
        # The top-level CMakeLists.txt came from the template when the variant
        # was created; bring a changed template to warm variants too (the
        # mtime moves only when the bytes differ, and ninja reconfigures).
        try:
            _write_if_changed(
                project_dir / 'CMakeLists.txt',
                (_TEMPLATE_DIR / 'CMakeLists.txt').read_text(encoding='utf-8'),
            )
        except OSError:
            pass
        # Both configure inputs under main/ are regenerated per build (the
        # CMakeLists patched for user_libs_all / IDF components, the managed
        # components manifest written from the sketch's includes). Keep the
        # previous build's copies so _compile_in_dir can hand back the old
        # mtime when the bytes match - and force the configure when the
        # manifest changed, which ninja cannot see (see _sync_managed_components).
        _stash_for_next_build(
            project_dir / 'main' / 'CMakeLists.txt', project_dir / _MAIN_CMAKE_STASH,
        )
        _stash_for_next_build(
            project_dir / 'main' / 'idf_component.yml', project_dir / _MANIFEST_STASH,
        )
        shutil.rmtree(project_dir / 'main', ignore_errors=True)
        shutil.copytree(_TEMPLATE_DIR / 'main', project_dir / 'main')
        _stash_for_next_build(
            project_dir / 'user_libs' / 'user_libs_all' / 'CMakeLists.txt',
            project_dir / _USERLIBS_CMAKE_STASH,
        )
        shutil.rmtree(project_dir / 'user_libs', ignore_errors=True)

    # Mark this variant most-recently-used, then LRU-evict the coldest.
    try:
        os.utime(variant_dir, None)
    except OSError:
        pass
    _evict_cold_variants(target_dir, keep=_max_build_variants(idf_target), idf_target=idf_target)

    return project_dir

# Static IP that matches slirp DHCP range (first client = x.x.x.15)
_STATIC_IP = '192.168.4.15'
_GATEWAY_IP = '192.168.4.2'
_NETMASK = '255.255.255.0'

# The virtual networks every engine beacons (the QEMU fork's access_point_info
# and the js engines' ACCESS_POINTS), with their channels. A sketch that names
# one of these keeps it: the station then joins THAT network and WiFi.SSID()
# tells the truth. Any other SSID (the user's home network) is rewritten to
# _QEMU_WIFI_SSID so the sketch connects without an edit. Wokwi-GUEST is the
# guest SSID of sketches written against Wokwi; the QEMU fork does not beacon
# it, so it maps to the simulator's own guest network on both engines.
_VIRTUAL_WIFI_NETWORKS: dict[str, int] = {
    'Velxio-GUEST': 6,
    'PICSimLabWifi': 1,
    'Espressif': 5,
    'MasseyWifi': 10,
}
_WIFI_SSID_ALIASES: dict[str, str] = {'Wokwi-GUEST': 'Velxio-GUEST'}

# The network an unknown SSID becomes: the simulator's own guest network, the
# first one every radio beacons (the QEMU fork's esp32_wifi_ap.c and the js
# engines' DEFAULT_ACCESS_POINTS) and the one every text names: the IoT
# gateway's help, the gallery, the docs, and the MicroPython shim, which
# redirects an unknown SSID to EMULATED_WIFI_SSIDS[0] (frontend types/board.ts).
# It used to be "Espressif" on channel 5, so a C++ sketch written for a home
# network joined a network nothing told the user about (velxio/velxio-prod#177).
_QEMU_WIFI_SSID = 'Velxio-GUEST'
_QEMU_WIFI_CHANNEL = _VIRTUAL_WIFI_NETWORKS[_QEMU_WIFI_SSID]


def _virtual_ssid(ssid: str) -> tuple[str, int]:
    """The (SSID, channel) a sketch's SSID literal becomes in the simulator."""
    ssid = _WIFI_SSID_ALIASES.get(ssid, ssid)
    if ssid in _VIRTUAL_WIFI_NETWORKS:
        return ssid, _VIRTUAL_WIFI_NETWORKS[ssid]
    return _QEMU_WIFI_SSID, _QEMU_WIFI_CHANNEL


def _replacing_virtual_ssid(ssid: str, replaced: list[str] | None) -> tuple[str, int]:
    """_virtual_ssid, recording in `replaced` an SSID no radio beacons (one the
    default network takes the place of). An alias is not a replacement."""
    virtual = _virtual_ssid(ssid)
    if replaced is not None and _WIFI_SSID_ALIASES.get(ssid, ssid) not in _VIRTUAL_WIFI_NETWORKS:
        replaced.append(ssid)
    return virtual


def _wifi_rewrite_notes(replaced: list[str]) -> list[str]:
    """The compile-log lines for the SSIDs a build replaced, one per SSID.
    Worded like the MicroPython shim's serial note, so a C++ build and a
    MicroPython script tell the user the same thing."""
    return [
        f'[velxio] SSID "{ssid}" is not part of the emulated network; this build '
        f'connects to "{_QEMU_WIFI_SSID}" instead (open, no password)\n'
        for ssid in dict.fromkeys(replaced)
    ]


def _wifi_rewrite_summary(replaced: list[str]) -> Optional[str]:
    """The build's own record of an SSID rewrite, for its output and the build
    cache: that the code's network was swapped for the emulated one, WITHOUT
    the network's name. The result is stored in the cache, which is shared
    between users and kept on disk, and no result names the user's network
    (TestNothingNewTellsTheCredentials). The live log, which only the user
    who built it reads, names it (_wifi_rewrite_notes). None when nothing was
    replaced (velxio/velxio-prod#295)."""
    names = list(dict.fromkeys(replaced))
    if not names:
        return None
    what = 'The WiFi networks in the code are' if len(names) > 1 else 'The WiFi network in the code is'
    return (
        f'[velxio] {what} not part of the emulated network; this build connects to '
        f'"{_QEMU_WIFI_SSID}" instead (open, no password)'
    )


def _app_size_line(app_bytes: int, partition_csv: str) -> Optional[str]:
    """The flash line arduino-cli prints, for an ESP-IDF build: the app image
    against the smallest app partition, the limit check_sizes.py applies.
    ESP-IDF prints only check_sizes.py's own line, in hex ("binary size
    0x327a0 bytes ... 93% free"), so an ESP32 build said nothing a reader of
    an Uno build would recognise, and the build cache, which keeps
    arduino-cli's size lines, had nothing to keep (velxio/velxio-prod#288).
    None when the table has no app partition."""
    apps = [
        e['size'] for e in ESPIDFCompiler._parse_partition_csv(partition_csv)
        if e['type'] == 'app' and e['size'] > 0
    ]
    if not apps:
        return None
    limit = min(apps)
    return (
        f'Sketch uses {app_bytes} bytes ({app_bytes * 100 // limit}%) of program '
        f'storage space. Maximum is {limit} bytes.'
    )


def _success_stdout(
    stdout: str, app_bytes: int, partition_csv: str, wifi_replaced: list[str],
) -> str:
    """A successful build's output: the build log, then the notes that belong
    to the build rather than to the run, which the build cache keeps
    (compile.py, _artifact_store_sync): that the code's network was swapped
    for the emulated one, which went only to the live log before and so never
    reached a cached build (velxio/velxio-prod#295), and the flash line."""
    tail = []
    rewrite = _wifi_rewrite_summary(wifi_replaced)
    if rewrite:
        tail.append(rewrite)
    size = _app_size_line(app_bytes, partition_csv)
    if size:
        tail.append(size)
    if not tail:
        return stdout
    head = stdout if not stdout or stdout.endswith('\n') else stdout + '\n'
    return head + '\n'.join(tail) + '\n'


def _ino_sketch(files: list[dict]) -> tuple[str, dict | None]:
    """(the text compiled as the sketch, the file it is when there is no .ino).

    Arduino tab semantics: EVERY .ino is part of the sketch. The main file
    (literal sketch.ino, else the first .ino sent) comes first so its globals
    are visible to the other tabs, and the rest are concatenated after it in
    alphabetical order, exactly what arduino-cli/the IDE do. #line markers
    keep compiler diagnostics pointing at the real file/line of each tab.
    Without an .ino the first file is the sketch: its content already becomes
    sketch.ino.cpp (see _write_arduino_user_files).
    """
    ino_files = [f for f in files if f['name'].endswith('.ino')]
    if ino_files:
        main_ino = next((f for f in ino_files if f['name'] == 'sketch.ino'), ino_files[0])
        rest = sorted((f for f in ino_files if f is not main_ino), key=lambda f: f['name'])
        content = '\n'.join(
            f'#line 1 "{f["name"]}"\n{f["content"]}' for f in [main_ino] + rest
        )
        if content:
            return content, None
    if files:
        return files[0]['content'], files[0]
    return '', None


def _wifi_user_sources(files: list[dict]) -> list[dict]:
    """The files the WiFi normalization reads beside the .ino tabs: the headers
    and .c/.cpp files written next to the sketch."""
    return [
        f for f in files
        if not str(f.get('name') or '').endswith('.ino')
        and str(f.get('name') or '').lower().endswith(_WIFI_SOURCE_SUFFIXES)
    ]


# A line of source as GCC quotes it under a diagnostic, and the caret line
# below it: a gutter (`   12 | `, `      | `) and then the user's text.
_SOURCE_GUTTER = re.compile(r'\s*\d*\s*\|')
# R"delim( opens a raw string, which runs on to )delim" on any later line.
_RAW_STRING_OPEN = re.compile(r'R"([^()\\\s"]{0,16})\(')
_MASKED = '...'


def _without_user_text(text: str, continued: bool = False) -> str:
    """`text` (build output) without what the user's strings say, line by
    line, failing closed: a line is cut wherever it may hold a string's text.

    A build for a real board keeps the user's WiFi credentials in its
    sources, and a compiler diagnostic quotes the line it is about: this is
    what the server log gets of such a build's output.

    - a line GCC quotes from the source keeps its gutter only. It is shown
      alone, so nothing on it says whether it begins inside a string (the
      second line of a continued one has no opening quote at all);
    - any other line is cut from its first quote to its end. Pairing the
      quotes would turn inside out on a line with an odd number of them;
    - the line after one that ends in a backslash continues it, and the
      lines of an open raw string belong to it: both go whole.
    `continued` says the text begins on such a continuation.
    """
    out: list[str] = []
    raw_end: str | None = None
    for line in text.split('\n'):
        body = line.rstrip('\r')
        ends_spliced = body.endswith('\\')
        if raw_end is not None:
            if raw_end in body:
                raw_end = None
            out.append(_MASKED)
        elif continued:
            out.append(_MASKED)
        else:
            gutter = _SOURCE_GUTTER.match(body)
            if gutter:
                out.append(gutter.group(0) + ' ' + _MASKED)
            else:
                raw = _RAW_STRING_OPEN.search(body)
                if raw and f'){raw.group(1)}"' not in body[raw.end():]:
                    raw_end = f'){raw.group(1)}"'
                quote = body.find('"')
                out.append(body if quote < 0 else body[:quote] + '"' + _MASKED)
        continued = ends_spliced
    return '\n'.join(out)


def _log_tail(text: str, limit: int, user_text: bool = True) -> str:
    """The last `limit` characters of a build's output, for the server log.
    Without `user_text` they go through _without_user_text, and the line the
    cut landed in is dropped first: it may begin inside a string."""
    tail = text[-limit:]
    if user_text:
        return tail
    continued = False
    if len(text) > limit:
        cut_line, _, tail = tail.partition('\n')
        continued = cut_line.rstrip('\r').endswith('\\')
    return _without_user_text(tail, continued)


# What a build leaves in main/ that the next one needs as it is: the two
# configure inputs _prepare_persistent_project_dir stashes before it resets
# main/ (see there). Neither holds a line of the user's sources.
_MAIN_CONFIGURE_INPUTS = frozenset(('CMakeLists.txt', 'idf_component.yml'))
# The image and what it is linked from, under build/.
_SKETCH_OUTPUTS = (
    'velxio-sketch.elf', 'velxio-sketch.bin', 'velxio-sketch.map', 'merged_flash.bin',
)


# The template wrapper's switch for the one-tick sleep after every loop()
# (esp-idf-template/main/main.cpp): on for the simulator, off for a real board.
_LOOP_YIELD_SIM_LINE = '#define VELXIO_LOOP_YIELD 1\n'
_LOOP_YIELD_BOARD_LINE = '#define VELXIO_LOOP_YIELD 0\n'


def _wrapper_for_hardware(main_cpp: Path) -> bool:
    """Turn the template wrapper in main/ into the one for a real board.

    The simulator's wrapper sleeps one tick after every pass of loop(), so a
    sketch that polls in a tight loop lets the emulator idle; on a board that
    caps loop() at the tick rate (about 1000 passes a second) and the Arduino
    IDE does no such thing. A build for a real board gets loop() back to back.

    Returns whether the wrapper was rewritten: False when there is none (the
    sketch brings its own app_main()) or it no longer carries the line (a
    template edited without this; logged). Safe in the shared variant dir:
    the next simulator build restores the template's main.cpp, whose content
    differs from what this build compiled, and _advance_changed_inputs gives
    it a new mtime, so ninja compiles it again.
    """
    try:
        text = main_cpp.read_text(encoding='utf-8')
    except OSError:
        return False
    if _LOOP_YIELD_SIM_LINE not in text:
        logger.warning(f'[espidf] {main_cpp} has no {_LOOP_YIELD_SIM_LINE.strip()!r}; '
                       'the build for the board keeps the loop yield')
        return False
    main_cpp.write_text(text.replace(_LOOP_YIELD_SIM_LINE, _LOOP_YIELD_BOARD_LINE, 1), encoding='utf-8')
    return True


def _forget_hardware_build(project_dir: Path) -> None:
    """Remove from a shared variant dir what a build for a real board left
    there with the user's network in it: the sources in main/, the main
    component's objects and archive, the linked image and the merged one.

    Run under the variant lock, after the image was read. It costs the next
    build nothing it would not do anyway: main/ is reset from the template
    before every build, its sources are rewritten and compiled when they
    differ (they do, from a sketch with someone's password in it), and the
    image is linked again. The two configure inputs stay, so the next build
    still finds them unchanged and skips the configure; the libraries'
    objects stay, so the dir is as warm as it was. Dropping the main
    component's objects is what the app_main heal in _compile_in_dir does.

    Never raises: a file that would not go is one the next build overwrites.
    """
    main_dir = project_dir / 'main'
    forgotten: set[str] = set()
    try:
        entries = list(main_dir.iterdir())
    except OSError:
        entries = []
    for path in entries:
        if path.name in _MAIN_CONFIGURE_INPUTS:
            continue
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path, ignore_errors=True)
        else:
            try:
                path.unlink()
            except OSError:
                continue
        forgotten.add(path.name)
    build_dir = project_dir / 'build'
    main_build = build_dir / 'esp-idf' / 'main'
    shutil.rmtree(main_build / 'CMakeFiles' / '__idf_main.dir', ignore_errors=True)
    for path in [main_build / 'libmain.a'] + [build_dir / name for name in _SKETCH_OUTPUTS]:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass
    # The record of what each input held (a digest per file) forgets them
    # too; every other entry stays, or the next build would take the
    # libraries for changed and compile them again.
    record_path = project_dir / _INPUT_DIGESTS
    try:
        record = json.loads(record_path.read_text(encoding='utf-8'))
        kept = {
            rel: entry for rel, entry in record.items()
            if not (rel.startswith('main/') and rel.split('/')[1] in forgotten)
        }
        if len(kept) != len(record):
            tmp = project_dir / (_INPUT_DIGESTS + '.tmp')
            tmp.write_text(json.dumps(kept), encoding='utf-8')
            os.replace(tmp, record_path)
    except (OSError, ValueError, AttributeError):
        pass


def _matching_paren(code: str, open_idx: int) -> int:
    """Index of the ')' that closes the '(' at open_idx, or -1. Skips strings."""
    depth = 0
    quote: str | None = None
    i = open_idx
    while i < len(code):
        c = code[i]
        if quote:
            if c == '\\':
                i += 1
            elif c == quote:
                quote = None
        elif c in '"\'':
            quote = c
        elif c == '(':
            depth += 1
        elif c == ')':
            depth -= 1
            if depth == 0:
                return i
        i += 1
    return -1


def _split_call_args(args: str) -> list[str]:
    """Top-level comma split of a C argument list; nested calls and strings stay whole."""
    parts: list[str] = []
    depth = 0
    quote: str | None = None
    start = 0
    i = 0
    while i < len(args):
        c = args[i]
        if quote:
            if c == '\\':
                i += 1
            elif c == quote:
                quote = None
        elif c in '"\'':
            quote = c
        elif c in '([{':
            depth += 1
        elif c in ')]}':
            depth -= 1
        elif c == ',' and depth == 0:
            parts.append(args[start:i].strip())
            start = i + 1
        i += 1
    parts.append(args[start:].strip())
    return parts


def _rewrite_calls(code: str, name_pattern: str, rewrite) -> str:
    """Replace every `name(args)` call with rewrite(args) (None keeps the call)."""
    out: list[str] = []
    pos = 0
    for m in re.finditer(name_pattern + r'\s*\(', code):
        if m.start() < pos:
            continue
        close = _matching_paren(code, m.end() - 1)
        if close < 0:
            break
        replacement = rewrite(code[m.end():close])
        if replacement is None:
            continue
        out.append(code[pos:m.start()])
        out.append(replacement)
        pos = close + 1
    out.append(code[pos:])
    return ''.join(out)


def _rewrite_call_args(code: str, name_pattern: str, rewrite) -> str:
    """Replace the arguments of every `name(args)` call with rewrite(args)
    (None keeps them). The callee stays as written: `wifiMulti.addAP(`.
    Calls are read the way _call_args reads them: a call inside another's
    arguments is not read again, whether the outer one was rewritten or
    kept."""
    out: list[str] = []
    pos = 0
    read = 0
    for m in re.finditer(name_pattern + r'\s*\(', code):
        if m.start() < read:
            continue
        close = _matching_paren(code, m.end() - 1)
        if close < 0:
            break
        read = close + 1
        replacement = rewrite(code[m.end():close])
        if replacement is None:
            continue
        out.append(code[pos:m.end()])
        out.append(replacement)
        pos = close
    out.append(code[pos:])
    return ''.join(out)


def _call_args(code: str, name_pattern: str) -> list[str]:
    """The argument text of every `name(args)` call in `code`, read the way
    _rewrite_calls reads them: a call inside another's arguments is not
    scanned again, and the first call that never closes ends the search.
    Scanning from every match made a crafted sketch quadratic on the event
    loop (48 KB of unclosed `WiFi.begin(` took 17 s)."""
    found: list[str] = []
    pos = 0
    for m in re.finditer(name_pattern + r'\s*\(', code):
        if m.start() < pos:
            continue
        close = _matching_paren(code, m.end() - 1)
        if close < 0:
            break
        found.append(code[m.end():close])
        pos = close + 1
    return found


# The SSID argument of WiFi.begin() or WiFiMulti's addAP() when it is a name:
# `ssid`, `SECRET_SSID`, or a String passed as `net.c_str()`.
_SSID_ARG_NAME = re.compile(r'([A-Za-z_]\w*)(?:\s*\.\s*c_str\s*\(\s*\))?')

# The C/C++ files of an Arduino project the SSID rewrite reads, besides the
# .ino tabs: where a sketch keeps its credentials (secrets.h) and joins the
# network (a .cpp of its own).
_WIFI_SOURCE_SUFFIXES = ('.h', '.hh', '.hpp', '.hxx', '.c', '.cc', '.cpp', '.cxx', '.inc', '.ipp', '.tpp')


# A string literal, and another name (what `char ssid[] = SECRET_SSID;` or
# `#define WIFI_SSID SECRET_SSID` defines a name from).
_SSID_LITERAL_VALUE = r'"([^"\n]*)"'
_SSID_NAME_VALUE = r'([A-Za-z_]\w*)(?:\s*\.\s*c_str\s*\(\s*\))?(?=[ \t]*(?:;|,|\)|//|/\*|$))'

# The two forms rewritten wherever they are, as before velxio/velxio-prod#191:
# a char variable named `ssid` and a #define with SSID in its name, in any
# case. The first begins with [cC], the two forms re.IGNORECASE gives a 'c',
# and only the rest ignores case: with a set of first characters the regex
# engine skips to the next c instead of trying every position of every file,
# five times faster. The blanks around the optional `*`, `[` and `]` are read
# by one \s* on each side of them (`\s*(?:\*\s*)?`, not `\s*\*?\s*`), so a
# run of blanks is read one way only. The same matches and groups.
_SSID_CHAR_VARIABLE = re.compile(
    r'([cC](?:(?i:onst)\s+[cC])?(?i:har)\s*(?:\*\s*)?((?i:ssid))\s*(?:\[\]?\s*|\]\s*)?=\s*)"([^"]*)"',
)
# The #define's name is read once: the lookahead checks that it holds SSID,
# then \w+ takes it whole. The same matches and groups as \w*SSID\w*.
_SSID_DEFINE = re.compile(r'(#define\s+(?=\w*SSID)(\w+)\s+)"([^"]*)"', re.IGNORECASE)

# What follows a name a value is assigned to: `NAME =`, `NAME[32] =`,
# `NAME[] PROGMEM =`. Not a comparison (`NAME == ...`), and the whole name
# (`ssid2 =` assigns no `ssid`). The subscript stops at a '[' as it does at
# a ']', so the text after one `NAME[` is read once. A subscript holding a
# '[' no longer counts: a nested one never did (its first ']' ended it), so
# only unbalanced code and a '[' in a literal (`NAME['['] =`) read otherwise.
_ASSIGNED_TO = r'(?!\w)\s*(?:\[[^\[\]\n]*\]\s*)?(?:PROGMEM\s*)?=(?!=)'


def _definition_patterns(value: str) -> tuple[re.Pattern[str], re.Pattern[str]]:
    """Where a name is given `value` (a regex with one group): a #define, and a
    declaration or assignment (`const char* NAME =`, `char NAME[32] =`,
    `static constexpr char NAME[] =`, `String NAME =`, `NAME =`), not to a
    member of something else (`cfg.NAME =`). _Definitions matches them where
    a name starts, so they need not search. Group 1 is everything before the
    value, group 2 the name, group 3 the value's group."""
    return (
        re.compile(r'(^[ \t]*#[ \t]*define[ \t]+([A-Za-z_]\w*)[ \t]+)' + value, re.MULTILINE),
        re.compile(r'((?<![\w.])(?<!->)([A-Za-z_]\w*)' + _ASSIGNED_TO + r'\s*)' + value),
    )


_NAME_DEFINITIONS = _definition_patterns(_SSID_NAME_VALUE)
_LITERAL_DEFINITIONS = _definition_patterns(_SSID_LITERAL_VALUE)

# A #define and the name it defines; a directive only with nothing but spaces
# and tabs before the '#' on its line (_Definitions checks).
_DEFINE_NAME = re.compile(r'#[ \t]*define[ \t]+([A-Za-z_]\w*)[ \t]')
# A word that can be a name (what _Definitions.words() collects).
_WORD = re.compile(r'[A-Za-z_]\w*')
# Any whole name a value is assigned to, not inside another word, not after
# `.` or `->`. The pattern starts with the name's first letter, so the regex
# engine skips to the next letter instead of trying every position.
_ASSIGNED_NAME = re.compile(r'[A-Za-z_](?<![\w.].)(?<!->.)\w*(?=' + _ASSIGNED_TO + r')')


class _Definitions:
    """Where one source gives names a value, for the names the SSID rewrite
    follows: each #define is found once, by one scan for '#', and each
    assignment once, by one scan for every assigned name (_ASSIGNED_NAME).
    A followed name is looked up in what those scans found, never searched
    for by its own text, which would cost the name's length at every place
    that text starts. The source is blanked (_blank_noncode) once, and only
    when a name the rewrite follows is assigned in it. The rewrite's cost is
    linear in the project's size, for any number of names and any name: it
    used to blank and search every source again for every name it followed
    (velxio/velxio-prod#191).
    """

    def __init__(self, source: str):
        self.source = source
        self._defines: dict[str, list[int]] | None = None
        self._assigned: dict[str, list[int]] | None = None
        self._blank: str | None = None
        self._words: set[str] | None = None

    def words(self) -> set[str]:
        """Every word of the source a name can be: no name outside it is
        defined or assigned here, so the rewrite asks only for these."""
        if self._words is None:
            self._words = set(_WORD.findall(self.source))
        return self._words

    def _define_lines(self, name: str) -> list[int]:
        """The starts of the lines that #define `name`."""
        if self._defines is None:
            self._defines = {}
            source = self.source
            for m in _DEFINE_NAME.finditer(source):
                j = m.start() - 1
                while j >= 0 and source[j] in ' \t':
                    j -= 1
                if j < 0 or source[j] == '\n':
                    self._defines.setdefault(m.group(1), []).append(j + 1)
        return self._defines.get(name, [])

    def _assignments(self, name: str) -> list[int]:
        """Where `name` starts with a value assigned to it, in order."""
        if self._assigned is None:
            self._assigned = {}
            for m in _ASSIGNED_NAME.finditer(self.source):
                self._assigned.setdefault(m.group(), []).append(m.start())
        return self._assigned.get(name, [])

    def _is_code(self, start: int, name: str) -> bool:
        """The name at `start` is code, not text in a string literal or a
        comment ("Joining ssid = " + ssid)."""
        if self._blank is None:
            self._blank = _blank_noncode(self.source)
        return self._blank.startswith(name, start)

    def of(self, name: str, patterns: tuple[re.Pattern[str], re.Pattern[str]]) -> list[re.Match[str]]:
        """The places `name` is given a value _definition_patterns match, in
        this order: its #defines, then its assignments, each past the end of
        the one before. An assignment counts where the name is code; text in
        a string (`Serial.println("ssid = "); ssid = "MyHome";`) neither
        counts nor hides the assignment after it, as its match used to."""
        define_re, assign_re = patterns
        found: list[re.Match[str]] = []
        for start in self._define_lines(name):
            m = define_re.match(self.source, start)
            if m is not None:
                found.append(m)
        end = 0
        for start in self._assignments(name):
            if start < end:
                continue
            m = assign_re.match(self.source, start)
            if m is not None and self._is_code(start, name):
                found.append(m)
                end = m.end()
        return found


def _with_edits(code: str, edits: list[tuple[int, int, str]]) -> str:
    """`code` with each [start, end) of `edits` replaced by its text."""
    out: list[str] = []
    pos = 0
    for start, end, text in sorted(edits):
        out.append(code[pos:start])
        out.append(text)
        pos = end
    out.append(code[pos:])
    return ''.join(out)


def _names_leading_to(
    networks_of_name: dict[str, set[str]], defined_from: dict[str, set[str]]
) -> dict[str, set[str]]:
    """For each network, the names that lead to it: the names carrying it
    (networks_of_name) and, followed backwards, every name defined from one
    of those (defined_from maps a name to the names it is defined from). A
    name names a network exactly when following its definitions forwards
    reaches a name carrying it. One walk per network, and the networks are
    the simulated ones, a handful, however many calls ask about a name."""
    defines: dict[str, set[str]] = {}
    for name, froms in defined_from.items():
        for f in froms:
            defines.setdefault(f, set()).add(name)
    leading: dict[str, set[str]] = {}
    for name, networks in networks_of_name.items():
        for net in networks:
            leading.setdefault(net, set()).add(name)
    for names in leading.values():
        todo = list(names)
        while todo:
            for user in defines.get(todo.pop(), ()):
                if user not in names:
                    names.add(user)
                    todo.append(user)
    return leading


def effective_scope(allowed: set[str] | None, scope: tuple | None) -> set[str] | None:
    """The allow-list the merge filters by, given the manifest and what the
    overlay materialised for it.

    - No manifest (None): scan-all, as always.
    - A manifest with a materialised scope dir: the dir IS the allow-list, so
      the manifest names plus the transitive closure the overlay reported
      (third tuple element, `closure_names`) are all admitted. Before
      2026-09-11 only the bare names were, every depends= entry was "not
      found", and only the scan-all retry rescued the build.
    - An EMPTY manifest with no scope dir (the overlay did not materialise
      one): scan-all, exactly as an empty manifest behaved before it could
      be told apart from a missing one. Closing the scope for `[]` is the
      overlay's decision, expressed by materialising an empty dir.
    """
    if allowed is None:
        return None
    scope_dir = scope[0] if scope else None
    if scope_dir is None:
        return allowed if allowed else None
    stats = scope[2] if len(scope) > 2 and isinstance(scope[2], dict) else None
    closure = set(stats.get('closure_names') or []) if stats else set()
    return allowed | closure


class ESPIDFCompiler:
    """Compile Arduino sketches using ESP-IDF for QEMU-compatible output."""

    # Instance attributes resolved in __init__ (declared here so type
    # checkers see them without inferring through the discovery logic).
    idf_path: str          # pinned ESP-IDF v4.4.7 tree (Arduino fallback)
    idf5_path: str         # ESP-IDF v5.x tree (family default + only C6)
    arduino_path: str      # arduino-esp32 2.x core (IDF 4.4-based)
    arduino5_path: str     # arduino-esp32 3.x core (IDF 5.x-based)
    has_arduino: bool      # a usable 2.x core was found
    has_arduino5: bool     # a usable 3.x core was found

    def __init__(self):
        self.idf_path = os.environ.get('IDF_PATH', '')
        self.arduino_path = os.environ.get('ARDUINO_ESP32_PATH', '')
        self.has_arduino = bool(self.arduino_path) and os.path.isdir(self.arduino_path)

        # Try common locations on Windows dev machines
        if not self.idf_path:
            for candidate in [
                r'C:\Espressif\frameworks\esp-idf-v4.4.7',
                r'C:\esp\esp-idf',
                '/opt/esp-idf',
            ]:
                if os.path.isdir(candidate):
                    self.idf_path = candidate
                    break

        # Auto-detect the 2.x Arduino core (IDF 4.4-based) if not explicitly
        # set. This is the core used for Arduino sketches on the v4.4.7
        # fallback path (esp32/s2/s3/c3).
        if self.idf_path and not self.has_arduino:
            for candidate in [
                r'C:\Espressif\components\arduino-esp32',
                os.path.join(self.idf_path, '..', 'components', 'arduino-esp32'),
                '/opt/arduino-esp32',
            ]:
                if os.path.isdir(candidate):
                    self.arduino_path = os.path.abspath(candidate)
                    self.has_arduino = True
                    break

        # ── ESP-IDF v5.x root (IDF5-only targets: ESP32-C6) ─────────────
        # The pinned v4.4.7 tree has no esp32c6 target, so C6 builds resolve
        # a separate IDF v5.x install. Kept independent of self.idf_path so
        # the classic targets keep building against the known-good 4.4 tree.
        self.idf5_path = os.environ.get('IDF5_PATH', '')
        if not self.idf5_path:
            candidates5: list[str] = []
            win55 = Path(r'C:\Espressif5.5\frameworks')
            if win55.is_dir():
                # Newest first when several v5 frameworks are installed.
                candidates5 += sorted(
                    (str(p) for p in win55.glob('esp-idf-v5*')), reverse=True
                )
            candidates5.append('/opt/esp-idf-v5')
            for candidate in candidates5:
                if os.path.isdir(candidate):
                    self.idf5_path = candidate
                    break

        # One toolchain: an image carries one ESP-IDF, in /opt/esp-idf. When no
        # second tree is named, that one builds every chip.
        if not self.idf5_path and self.idf_path and int((_idf_tree_version(self.idf_path) or '0').split('.')[0]) >= 5:
            self.idf5_path = self.idf_path

        if self.idf_path:
            logger.info(f'[espidf] IDF_PATH={self.idf_path}')
            if self.has_arduino:
                logger.info(f'[espidf] Arduino component: yes ({self.arduino_path})')
            else:
                logger.info('[espidf] Arduino component: no (pure ESP-IDF fallback)')
        else:
            logger.warning('[espidf] IDF_PATH not set — ESP-IDF compilation unavailable')
        if self.idf5_path:
            logger.info(f'[espidf] IDF v5.x (esp32c6): {self.idf5_path}')
        else:
            logger.info('[espidf] IDF v5.x not found — esp32c6 compilation unavailable')

        # ── arduino-esp32 3.x core (IDF 5.x-based) ──────────────────────
        # A separate install used for Arduino sketches on the v5.x path —
        # the ONLY core that can build esp32c6 .ino sketches. Discovered
        # under the v5 install's components/ (or ARDUINO_ESP32_5_PATH).
        # Kept independent of the 2.x core so both remain available and the
        # pipeline picks per build.
        self.arduino5_path = os.environ.get('ARDUINO_ESP32_5_PATH', '')
        if not self.arduino5_path:
            for candidate in [
                r'C:\Espressif5.5\components\arduino-esp32',
                (os.path.join(os.path.dirname(self.idf5_path), '..',
                              'components', 'arduino-esp32')
                 if self.idf5_path else ''),
                '/opt/arduino-esp32-3',
            ]:
                if candidate and os.path.isdir(candidate):
                    self.arduino5_path = os.path.abspath(candidate)
                    break
        # The same for the core: one tree, in /opt/arduino-esp32.
        if not self.arduino5_path and self.has_arduino and int((_core_tree_version(self.arduino_path) or '0').split('.')[0]) >= 3:
            self.arduino5_path = self.arduino_path
        self.has_arduino5 = (
            bool(self.arduino5_path) and os.path.isdir(self.arduino5_path)
        )
        if self.has_arduino5:
            logger.info(f'[espidf] arduino-esp32 3.x core (IDF5): {self.arduino5_path}')
        else:
            logger.info('[espidf] arduino-esp32 3.x core: no (C6 .ino unavailable)')

    @property
    def available(self) -> bool:
        """Whether ESP-IDF toolchain is available."""
        return bool(self.idf_path) and os.path.isdir(self.idf_path)

    # Targets that only exist in ESP-IDF v5.x — the pinned v4.4.7 tree
    # predates them, so they build against idf5_path instead of idf_path.
    _IDF5_TARGETS: frozenset[str] = frozenset({'esp32c6', 'esp32p4', 'esp32c5', 'esp32s31'})

    # Flash offset where each chip's boot ROM expects the 2nd-stage
    # bootloader. ESP32 / ESP32-S2 use 0x1000; every newer chip (S3, C2,
    # C3, C6, H2) boots from 0x0, so that is the default for unlisted
    # targets. (A future P4/C5 entry would be 0x2000.)
    _BOOTLOADER_OFFSETS: dict[str, int] = {
        'esp32': 0x1000,
        'esp32s2': 0x1000,
        'esp32p4': 0x2000,
        'esp32c5': 0x2000,
        'esp32s31': 0x2000,
    }

    # Chips whose builds carry TinyUSB, so that a board's `Serial` can be the
    # USB OTG port as its definition says. Only the chip whose engine has that
    # port: the others keep Hardware CDC whatever the board says.
    _USB_OTG_SERIAL_TARGETS: frozenset[str] = frozenset({'esp32s31'})

    # Chips with a RISC-V CPU: riscv32-esp-elf builds them, xtensa-esp-elf the others.
    _RISCV_TARGETS: frozenset[str] = frozenset({'esp32c3', 'esp32c5', 'esp32c6', 'esp32p4', 'esp32s31'})
    # CPU speeds that Kconfig offers per chip (components/esp_system/port/soc/<chip>/Kconfig.cpu),
    # the default first. The P4 renders none: its choices (360/400) are left to ESP-IDF.
    _CPU_MHZ: dict[str, tuple[int, ...]] = {
        'esp32': (240, 160, 80),
        'esp32s3': (240, 160, 80),
        'esp32c3': (160, 80),
        'esp32c6': (160, 120, 80),
        'esp32c5': (240, 160, 80),
        'esp32p4': (),
        'esp32s31': (320, 240),
    }

    # The esp-hosted-mcu sync-RPC race, fixed at source.
    #
    # Upstream 2.12.12 mints RPC uids and claims sync-response table slots
    # with no locking. Two tasks issuing sync RPCs in the same instant
    # cross-wire: the losing waiter re-reads a slot the winner already
    # cleared and asserts inside hosted_destroy_semaphore(NULL), which
    # panics the core the Arduino event task runs on -- so a P4 sketch
    # associates, gets a DHCP lease, and never sees WL_CONNECTED. Real
    # boards dodge it by jitter; the deterministic engine hits it every
    # run (project/espressif-devkits-2026-08/STATUS.md, 2026-08-26, and
    # patches/esp-hosted-2.12.12-sync-rpc-race.patch in that directory).
    #
    # Managed components are hash-checked and self-restoring, so the patch
    # cannot live in managed_components/. The component manager's own
    # documented escape hatch is a project-local copy in components/,
    # which overrides the managed one. This runs after the configure that
    # fetches dependencies; when it creates the override, the caller must
    # re-run configure so the build system picks the new component dir up.
    _ESP_HOSTED_RACE_FIXES: list[tuple[str, str]] = [
        (
            'static int set_async_resp_callback(ctrl_cmd_t *app_req,'
            ' rpc_rsp_cb_t resp_cb, void *timer_hdl);',
            'static int set_async_resp_callback(ctrl_cmd_t *app_req,'
            ' rpc_rsp_cb_t resp_cb, void *timer_hdl);\n'
            'static portMUX_TYPE velxio_sync_slot_mux ='
            ' portMUX_INITIALIZER_UNLOCKED;',
        ),
        (
            '\tuid++;\n'
            '\t// handle rollover in uid value\n'
            '\tif (!uid)\n'
            '\t\tuid++;\n'
            '\tapp_req->uid = uid;',
            '\tportENTER_CRITICAL(&velxio_sync_slot_mux);'
            ' /* Velxio: atomic uid mint */\n'
            '\tuid++;\n'
            '\t// handle rollover in uid value\n'
            '\tif (!uid)\n'
            '\t\tuid++;\n'
            '\tapp_req->uid = uid;\n'
            '\tportEXIT_CRITICAL(&velxio_sync_slot_mux);',
        ),
        (
            '\t\tfor (i = 0; i < MAX_SYNC_RPC_TRANSACTIONS; i++) {\n'
            '\t\t\tif (!sync_rsp_table[i].uid) {\n'
            '\t\t\t\tESP_LOGD(TAG, "Register sync sem %p for uid %ld",'
            ' app_req->rx_sem, app_req->uid);\n'
            '\t\t\t\tsync_rsp_table[i].uid = app_req->uid;\n'
            '\t\t\t\tsync_rsp_table[i].sem = app_req->rx_sem;\n'
            '\t\t\t\treturn CALLBACK_SET_SUCCESS;\n'
            '\t\t\t}\n'
            '\t\t}',
            '\t\t/* Velxio: claim the slot under the mux */\n'
            '\t\tportENTER_CRITICAL(&velxio_sync_slot_mux);\n'
            '\t\tfor (i = 0; i < MAX_SYNC_RPC_TRANSACTIONS; i++) {\n'
            '\t\t\tif (!sync_rsp_table[i].uid) {\n'
            '\t\t\t\tsync_rsp_table[i].uid = app_req->uid;\n'
            '\t\t\t\tsync_rsp_table[i].sem = app_req->rx_sem;\n'
            '\t\t\t\tportEXIT_CRITICAL(&velxio_sync_slot_mux);\n'
            '\t\t\t\tESP_LOGD(TAG, "Register sync sem %p for uid %ld",'
            ' app_req->rx_sem, app_req->uid);\n'
            '\t\t\t\treturn CALLBACK_SET_SUCCESS;\n'
            '\t\t\t}\n'
            '\t\t}\n'
            '\t\tportEXIT_CRITICAL(&velxio_sync_slot_mux);',
        ),
        (
            '\tfor (i = 0; i < MAX_SYNC_RPC_TRANSACTIONS; i++) {\n'
            '\t\tif (sync_rsp_table[i].uid == app_req->uid) {\n'
            '\t\t\tret = g_h.funcs->_h_get_semaphore(sync_rsp_table[i].sem,'
            ' SEC_TO_MILLISEC(timeout_sec));\n'
            '\t\t\tif (g_h.funcs->_h_destroy_semaphore(sync_rsp_table[i].sem)) {\n'
            '\t\t\t\tESP_LOGE(TAG, "read sem rx for resp[0x%x] destroy failed",'
            ' exp_resp_msg_id);\n'
            '\t\t\t}\n'
            '\t\t\t// clear table entry\n'
            '\t\t\tsync_rsp_table[i].uid = 0;\n'
            '\t\t\tsync_rsp_table[i].sem = NULL;\n'
            '\t\t\treturn ret;\n'
            '\t\t}\n'
            '\t}',
            '\t{\n'
            '\t\t/* Velxio: read under the mux, wait on a LOCAL copy,'
            ' clear before destroy */\n'
            '\t\tvoid *velxio_my_sem = NULL;\n'
            '\t\tportENTER_CRITICAL(&velxio_sync_slot_mux);\n'
            '\t\tfor (i = 0; i < MAX_SYNC_RPC_TRANSACTIONS; i++) {\n'
            '\t\t\tif (sync_rsp_table[i].uid == app_req->uid) {\n'
            '\t\t\t\tvelxio_my_sem = sync_rsp_table[i].sem;\n'
            '\t\t\t\tbreak;\n'
            '\t\t\t}\n'
            '\t\t}\n'
            '\t\tportEXIT_CRITICAL(&velxio_sync_slot_mux);\n'
            '\t\tif (velxio_my_sem) {\n'
            '\t\t\tret = g_h.funcs->_h_get_semaphore(velxio_my_sem,'
            ' SEC_TO_MILLISEC(timeout_sec));\n'
            '\t\t\tportENTER_CRITICAL(&velxio_sync_slot_mux);\n'
            '\t\t\tif (sync_rsp_table[i].uid == app_req->uid) {\n'
            '\t\t\t\tsync_rsp_table[i].uid = 0;\n'
            '\t\t\t\tsync_rsp_table[i].sem = NULL;\n'
            '\t\t\t}\n'
            '\t\t\tportEXIT_CRITICAL(&velxio_sync_slot_mux);\n'
            '\t\t\tif (g_h.funcs->_h_destroy_semaphore(velxio_my_sem)) {\n'
            '\t\t\t\tESP_LOGE(TAG, "read sem rx for resp[0x%x] destroy failed",'
            ' exp_resp_msg_id);\n'
            '\t\t\t}\n'
            '\t\t\treturn ret;\n'
            '\t\t}\n'
            '\t}',
        ),
        (
            '\tfor (i = 0; i < MAX_SYNC_RPC_TRANSACTIONS; i++) {\n'
            '\t\tif (sync_rsp_table[i].uid == app_resp->uid) {\n'
            '\t\t\treturn g_h.funcs->_h_post_semaphore(sync_rsp_table[i].sem);\n'
            '\t\t}\n'
            '\t}',
            '\t/* Velxio: post inside the mux so the waiter cannot'
            ' clear-and-destroy meanwhile */\n'
            '\tportENTER_CRITICAL(&velxio_sync_slot_mux);\n'
            '\tfor (i = 0; i < MAX_SYNC_RPC_TRANSACTIONS; i++) {\n'
            '\t\tif (sync_rsp_table[i].uid == app_resp->uid &&'
            ' sync_rsp_table[i].sem) {\n'
            '\t\t\tint velxio_post_ret ='
            ' g_h.funcs->_h_post_semaphore(sync_rsp_table[i].sem);\n'
            '\t\t\tportEXIT_CRITICAL(&velxio_sync_slot_mux);\n'
            '\t\t\treturn velxio_post_ret;\n'
            '\t\t}\n'
            '\t}\n'
            '\tportEXIT_CRITICAL(&velxio_sync_slot_mux);',
        ),
    ]

    def _override_esp_hosted_with_race_fix(self, project_dir: Path) -> bool:
        """Create the patched components/ override for esp_hosted.

        Returns True when the override was CREATED this call (the caller
        must re-run cmake configure so the new component dir is picked up);
        False when it already exists or there is nothing to patch.
        """
        managed = project_dir / 'managed_components' / 'espressif__esp_hosted'
        override = project_dir / 'components' / 'espressif__esp_hosted'
        if override.exists():
            return False
        if not managed.exists():
            return False

        rpc_core = (
            managed / 'host' / 'drivers' / 'rpc' / 'core' / 'rpc_core.c'
        )
        try:
            source = rpc_core.read_text(encoding='utf-8')
        except OSError:
            logger.warning('[espidf] esp_hosted override: rpc_core.c unreadable')
            return False

        for old, _new in self._ESP_HOSTED_RACE_FIXES:
            if old not in source:
                # A different esp_hosted version: the anchors moved. Do NOT
                # guess -- build unpatched and say so, loudly, so the pin
                # bump gets a deliberate re-port instead of a silent no-op.
                logger.warning(
                    '[espidf] esp_hosted race patch anchors not found — '
                    'component version changed? building UNPATCHED'
                )
                return False

        override.parent.mkdir(exist_ok=True)
        shutil.copytree(managed, override)
        for old, new in self._ESP_HOSTED_RACE_FIXES:
            source = source.replace(old, new, 1)
        (override / 'host' / 'drivers' / 'rpc' / 'core' / 'rpc_core.c').write_text(
            source, encoding='utf-8'
        )
        # The hash file belongs to the managed copy's lifecycle, not ours.
        (override / '.component_hash').unlink(missing_ok=True)
        logger.info('[espidf] esp_hosted sync-RPC race patch applied (components/ override)')
        return True

    def _is_esp32c3(self, board_fqbn: str) -> bool:
        """Return True if FQBN targets ESP32-C3 (RISC-V).

        Lowercased like every sibling below, and for a reason this one learned
        the hard way: `esp32:esp32:XIAO_ESP32C3` is spelled in capitals, so the
        case-sensitive test missed it, the target fell through to 'esp32', and
        a RISC-V board was handed the Xtensa toolchain. It failed loudly here
        (a missing HWCDCSerial), but the class of bug is the silent one.
        """
        f = board_fqbn.lower()
        return 'esp32c3' in f or 'esp32-c3' in f

    def _is_esp32c6(self, board_fqbn: str) -> bool:
        """Return True if FQBN targets ESP32-C6 (RISC-V, IDF v5.x only)."""
        f = board_fqbn.lower()
        return 'esp32c6' in f or 'esp32-c6' in f

    def _is_esp32p4(self, board_fqbn: str) -> bool:
        """Return True if FQBN targets ESP32-P4 (RISC-V, IDF v5.x only)."""
        f = board_fqbn.lower()
        return 'esp32p4' in f or 'esp32-p4' in f

    def _is_esp32c5(self, board_fqbn: str) -> bool:
        """Return True if FQBN targets ESP32-C5 (RISC-V, IDF v5.x only)."""
        f = board_fqbn.lower()
        return 'esp32c5' in f or 'esp32-c5' in f

    def _tinyusb_component(self, idf_target: str) -> str:
        """The folder of the component `arduino_tinyusb` for an Arduino build
        of this chip, '' when the chip's builds carry none or the image has
        none."""
        if idf_target not in self._USB_OTG_SERIAL_TARGETS:
            return ''
        path = os.environ.get('ARDUINO_TINYUSB_PATH') or '/opt/arduino-tinyusb/arduino_tinyusb'
        return path if os.path.isfile(os.path.join(path, 'CMakeLists.txt')) else ''

    def _idf_root(self, use_idf5: bool) -> str:
        """The ESP-IDF tree a compile builds against."""
        return self.idf5_path if use_idf5 else self.idf_path

    def _use_idf5(self, idf_target: str, arduino_mode: bool) -> bool:
        """Decide which IDF major this compile builds against.

        Policy: IDF v5.x is THE toolchain for the whole ESP32 family
        (esp32 / s2 / s3 / c3 / c6); the pinned v4.4.7 tree is legacy.

        - esp32c6 only exists in v5.x → always v5.
        - Arduino-as-component builds are tied to the core's IDF. When an
          arduino-esp32 3.x core (IDF 5.x based — 3.3.x pairs with IDF
          5.5) is installed, Arduino sketches build on v5 with it. Without
          a 3.x core they FALL BACK to v4.4.7 + the 2.x core (which is IDF
          4.4-based). Escape hatches: VELXIO_ARDUINO_IDF5=0 forces the
          v4.4 path even when a 3.x core exists; =1 forces v5.
        - Pure-IDF builds (user code defines app_main) use v5 whenever the
          v5 install exists, and fall back to v4.4 when it doesn't (OSS
          self-host without the v5 install).
        """
        if idf_target in self._IDF5_TARGETS:
            return True
        has_idf5 = bool(self.idf5_path) and os.path.isdir(self.idf5_path)
        if arduino_mode:
            override = os.environ.get('VELXIO_ARDUINO_IDF5', '')
            if override in ('1', 'true', 'True'):
                return has_idf5
            if override in ('0', 'false', 'False'):
                return False
            # Auto: prefer v5 + the 3.x core when both are present.
            return has_idf5 and self.has_arduino5
        return has_idf5

    def _arduino_path_for(self, use_idf5: bool) -> str:
        """The arduino-esp32 core a build uses: the 3.x core on v5, the
        2.x core on v4.4 — falling back to whichever exists if the
        preferred one is absent."""
        if use_idf5:
            return self.arduino5_path or self.arduino_path
        return self.arduino_path or self.arduino5_path

    def _arduino_supports_target(self, idf_target: str) -> bool:
        """True when SOME installed arduino-esp32 core can build this IDF
        target as Arduino-as-component.

        IDF5-only targets (esp32c6) need an arduino-esp32 3.x core (IDF
        5.x based) — the 2.x core has no such target. Classic targets
        (esp32/s2/s3/c3) build with either core. When no usable core
        exists for the target the sketch is refused with a structured
        error rather than being pattern-translated into something it
        isn't.
        """
        if idf_target in self._IDF5_TARGETS:
            return self.has_arduino5
        return self.has_arduino or self.has_arduino5

    def _arduino_core_version(self, arduino_path: Optional[str] = None) -> Optional[str]:
        """Best-effort version of an arduino-esp32 core (package.json
        ``version``), for user-facing messages. Defaults to the 2.x core."""
        path = arduino_path or self.arduino_path
        if not path:
            return None
        try:
            with open(
                os.path.join(path, 'package.json'), encoding='utf-8'
            ) as fh:
                return json.load(fh).get('version')
        except (OSError, ValueError):
            return None

    @staticmethod
    def _contains_app_main(code: str) -> bool:
        """True when the code defines its own ESP-IDF entry point
        (``void app_main(void)``) — i.e. it is a plain ESP-IDF program
        rather than an Arduino setup()/loop() sketch."""
        return bool(re.search(r'\bvoid\s+app_main\s*\(', code))

    def _is_esp32s3(self, board_fqbn: str) -> bool:
        """Return True if FQBN targets ESP32-S3 (Xtensa LX7).

        Most S3 FQBNs contain 'esp32s3' (esp32s3, XIAO_ESP32S3 uppercase — the
        lowercased substring test still matches), but a few S3 boards use a
        variant name that doesn't: Arduino Nano ESP32 = nano_nora, M5 Cardputer/
        StampS3 = m5stack_cardputer / m5stack_stamps3, so those are matched
        explicitly. Without this every S3 board compiled for the 'esp32' (LX6)
        target and could not boot the esp32s3 QEMU machine.
        """
        f = board_fqbn.lower()
        if 'esp32s31' in f or 'esp32-s31' in f:
            return False  # another chip, whose name starts the same way
        if 'esp32s3' in f:
            return True
        if any(v in f for v in ('nano_nora', 'm5stack_cardputer', 'm5stack_stamps3', 'm5stamp_s3')):
            return True
        # Any other board of the core: boards.txt says which chip it carries
        # (lolin_s3_mini, lilygo_t_display_s3, um_feathers3 name no chip).
        return self._boards_txt_mcu(board_fqbn) == 'esp32s3'

    # (board id, core root) -> build.mcu; boards.txt never changes at runtime.
    _mcu_cache: dict = {}

    def _boards_txt_mcu(self, board_fqbn: str) -> str | None:
        """``<board>.build.mcu`` from arduino-esp32's boards.txt, or None when no
        installed core defines the board."""
        board_id, _ = self._fqbn_board_id_and_options(board_fqbn)
        if not board_id:
            return None
        needle = f'{board_id}.build.mcu='
        for root in (
            os.environ.get('ARDUINO_ESP32_V3_PATH', '/opt/arduino-esp32-3'),
            os.environ.get('ARDUINO_ESP32_PATH', '/opt/arduino-esp32'),
        ):
            if not root:
                continue
            key = (board_id, root)
            if key not in self._mcu_cache:
                try:
                    text = (Path(root) / 'boards.txt').read_text(encoding='utf-8', errors='ignore')
                except OSError:
                    # Not cached: a core that is not there yet may be later.
                    continue
                self._mcu_cache[key] = next(
                    (ln.split('=', 1)[1].strip() for ln in text.splitlines() if ln.startswith(needle)),
                    None,
                )
            if self._mcu_cache[key]:
                return self._mcu_cache[key]
        return None

    def _unknown_board(self, board_fqbn: str) -> str | None:
        """The board id of an `esp32:esp32:<id>` name that the installed core
        does not define and whose name tells no chip either; None otherwise.

        Such a name used to be built as a classic ESP32, whatever chip the
        board has. Without a readable boards.txt nothing is refused."""
        parts = board_fqbn.split(':')
        if len(parts) < 3 or parts[0] != 'esp32' or parts[1] != 'esp32':
            return None
        board_id = parts[2]
        if not board_id or self._boards_txt_mcu(board_fqbn):
            return None
        f = board_id.lower()
        if re.search(r'esp32-?(s31|s3|s2|c3|c5|c6|p4)', f) or f in ('esp32', 'esp32dev', 'esp32cam'):
            return None
        roots = (
            os.environ.get('ARDUINO_ESP32_V3_PATH', '/opt/arduino-esp32-3'),
            os.environ.get('ARDUINO_ESP32_PATH', '/opt/arduino-esp32'),
        )
        if not any(r and (Path(r) / 'boards.txt').is_file() for r in roots):
            return None
        return board_id

    # Cache: boards.txt is a few hundred KB and never changes at runtime.
    _variant_cache: dict = {}

    @staticmethod
    def _fqbn_board_id_and_options(board_fqbn: str) -> tuple[str, dict]:
        """Split an arduino FQBN into (board_id, menu-option dict).

        arduino-cli syntax: ``vendor:arch:board_id[:Menu1=val1,Menu2=val2]``.
        The espidf lane must understand the 4-part option-suffix form too,
        not just plain 3-part FQBNs — the C3-LCDkit board def pins
        ``CDCOnBoot=cdc`` this way (the real kit has no UART bridge; its only
        console is the USB Serial/JTAG port). Menu keys a caller does not
        recognise are simply ignored.
        """
        parts = board_fqbn.split(':')
        opts: dict = {}
        if len(parts) >= 4 and parts[3]:
            for kv in parts[3].split(','):
                if '=' in kv:
                    k, v = kv.split('=', 1)
                    opts[k.strip()] = v.strip()
            board_id = parts[2]
        else:
            board_id = parts[-1]
        return board_id.split('?')[0].strip(), opts

    def _arduino_variant(self, board_fqbn: str, idf_target: str) -> str:
        """The Arduino VARIANT for this FQBN, from arduino-esp32's boards.txt.

        Without this every board builds against ``variants/<chip>/``, i.e. as a
        generic dev-kit, and the board's own pin names never exist: a XIAO
        sketch dies on ``D1``, an M5 sketch on its silk names. Since those are
        exactly the sketches people copy from vendor wikis, the emulator has to
        get this right to be believable.

        boards.txt is the authority (``<board>.build.variant=<variant>``), so it
        is read rather than guessed; anything not found falls back to the chip,
        which is the previous behaviour.
        """
        board_id, _ = self._fqbn_board_id_and_options(board_fqbn)
        if not board_id:
            return idf_target
        key = (board_id, idf_target)
        if key in self._variant_cache:
            return self._variant_cache[key]

        variant = idf_target
        # The 3.x core first: it is the one the IDF5 targets build against.
        roots = [
            r
            for r in (
                os.environ.get('ARDUINO_ESP32_V3_PATH', '/opt/arduino-esp32-3'),
                os.environ.get('ARDUINO_ESP32_PATH', '/opt/arduino-esp32'),
            )
            if r
        ]
        for root in roots:
            boards_txt = Path(root) / 'boards.txt'
            if not boards_txt.is_file():
                continue
            try:
                text = boards_txt.read_text(encoding='utf-8', errors='ignore')
            except OSError:
                continue
            needle = f'{board_id}.build.variant='
            for line in text.splitlines():
                if line.startswith(needle):
                    found = line.split('=', 1)[1].strip()
                    if found:
                        variant = found
                    break
            if variant != idf_target:
                break

        if variant == idf_target and board_id != idf_target:
            logger.info(
                f'[espidf] no build.variant for {board_id} in boards.txt; '
                f'falling back to {idf_target}'
            )
        self._variant_cache[key] = variant
        return variant

    _board_flags_cache: dict = {}

    def _arduino_board_flags(self, board_fqbn: str) -> dict:
        """USB/identity flags for this FQBN from arduino-esp32's boards.txt.

        Returns {'board': str|None, 'cdc_on_boot': bool}:
        - ``board``: the ``<id>.build.board`` name — arduino-cli defines
          ``ARDUINO_<board>`` from it and vendor sketches #ifdef on it.
        - ``cdc_on_boot``: ``<id>.build.cdc_on_boot=1`` — on real hardware
          ``Serial`` is then the USB CDC, not UART0. Boards like the XIAO
          ESP32S3 expose UART0's default RX pin (GPIO44) as a plain Dx pin,
          so building them with Serial on UART0 is not just unfaithful: a
          pinMode() on that pin tears the UART driver down mid-sketch.

        A ``CDCOnBoot`` menu option in the FQBN suffix overrides the board's
        boards.txt default, mirroring arduino-cli
        (``<id>.menu.CDCOnBoot.cdc.build.cdc_on_boot=1``): the C3-LCDkit pins
        ``esp32:esp32:esp32c3:CDCOnBoot=cdc`` so its console matches the real
        kit, which only exposes the USB Serial/JTAG port.
        """
        board_id, menu_opts = self._fqbn_board_id_and_options(board_fqbn)
        if board_id in self._board_flags_cache:
            return self._apply_menu_overrides(self._board_flags_cache[board_id], menu_opts)
        flags = {'board': None, 'cdc_on_boot': False}
        roots = [
            r
            for r in (
                os.environ.get('ARDUINO_ESP32_V3_PATH', '/opt/arduino-esp32-3'),
                os.environ.get('ARDUINO_ESP32_PATH', '/opt/arduino-esp32'),
            )
            if r
        ]
        for root in roots:
            boards_txt = Path(root) / 'boards.txt'
            if not boards_txt.is_file():
                continue
            try:
                text = boards_txt.read_text(encoding='utf-8', errors='ignore')
            except OSError:
                continue
            for line in text.splitlines():
                if line.startswith(f'{board_id}.build.board='):
                    flags['board'] = line.split('=', 1)[1].strip() or None
                elif line.startswith(f'{board_id}.build.cdc_on_boot='):
                    flags['cdc_on_boot'] = line.split('=', 1)[1].strip() == '1'
                elif line.startswith(f'{board_id}.menu.CDCOnBoot.') and '.build.cdc_on_boot=' in line:
                    choice, value = line.split('.menu.CDCOnBoot.', 1)[1].split('.build.cdc_on_boot=', 1)
                    flags.setdefault('cdc_menu', {})[choice] = value.strip() == '1'
                elif line.startswith(f'{board_id}.build.usb_mode='):
                    flags['usb_mode'] = line.split('=', 1)[1].strip()
                elif line.startswith(f'{board_id}.menu.USBMode.') and '.build.usb_mode=' in line:
                    choice, value = line.split('.menu.USBMode.', 1)[1].split('.build.usb_mode=', 1)
                    flags.setdefault('usb_menu', {})[choice] = value.strip()
            if flags['board'] is not None:
                break
        self._board_flags_cache[board_id] = flags
        return self._apply_menu_overrides(flags, menu_opts)

    @staticmethod
    def _apply_menu_overrides(flags: dict, menu_opts: dict) -> dict:
        """Overlay FQBN menu options on the boards.txt base flags.

        Only ``CDCOnBoot`` is understood today. What a choice means is the
        board's own menu in boards.txt: on most boards ``cdc`` turns the USB
        port on and ``default`` leaves it off, but on the boards whose
        ``Serial`` is the USB port by default (the ESP32-P4 and the
        ESP-Mosaico of core 4) ``default`` is the choice that turns it off,
        and reading ``cdc`` alone could never ask for that. A choice the menu
        does not have keeps the old reading: ``cdc`` is on, anything else is
        the board's value. Returns a copy so the per-board cache never holds
        an override.
        """
        usb = menu_opts.get('USBMode')
        if usb is not None and usb in (flags.get('usb_menu') or {}):
            flags = {**flags, 'usb_mode': flags['usb_menu'][usb]}
        cdc = menu_opts.get('CDCOnBoot')
        if cdc is None:
            return flags
        known = flags.get('cdc_menu') or {}
        if cdc in known:
            return {**flags, 'cdc_on_boot': known[cdc]}
        if cdc == 'cdc':
            return {**flags, 'cdc_on_boot': True}
        return flags

    def _idf_target(self, board_fqbn: str) -> str:
        """Map FQBN to IDF_TARGET.

        boards.txt says which chip a board carries (`<board>.build.mcu`). The
        name is read only for a board the installed core does not define, and
        'esp32s31' is asked before the others because it contains 'esp32s3'.
        """
        mcu = self._boards_txt_mcu(board_fqbn)
        if mcu:
            return mcu
        f = board_fqbn.lower()
        if 'esp32s31' in f or 'esp32-s31' in f:
            return 'esp32s31'
        if self._is_esp32c3(board_fqbn):
            return 'esp32c3'
        if self._is_esp32c6(board_fqbn):
            return 'esp32c6'
        if self._is_esp32s3(board_fqbn):
            return 'esp32s3'
        if self._is_esp32p4(board_fqbn):
            return 'esp32p4'
        if self._is_esp32c5(board_fqbn):
            return 'esp32c5'
        # Default to esp32 (Xtensa LX6) for the original ESP32 / ESP32-S2
        return 'esp32'

    def _sync_managed_components(self, project_dir: Path, deps: dict) -> bool:
        """Declare extra ESP-IDF managed components for the `main` component.

        The template ships no idf_component.yml, so every managed component the
        build sees today arrives transitively through arduino-esp32's own
        manifest. Anything it does not depend on has to be asked for explicitly;
        the component manager then fetches it into managed_components/ during the
        cmake configure and caches it in the build dir for later runs.

        Returns True when the manifest differs from the previous build's in
        this dir (created, removed, or other components). The caller MUST then
        run the configure explicitly: the component manager only fetches during
        a configure, and ninja's RERUN_CMAKE rule lists the manifests that
        existed at the LAST configure - a manifest created after it is not an
        input ninja knows about, so a warm dir would go straight to compiling
        and die on "esp_camera.h: No such file or directory" with the
        dependency declared right there in the log (2026-09-05, XIAO ESP32S3).
        When the bytes match, the manifest gets its previous mtime back so a
        warm camera variant skips the configure like a bare one does.
        """
        manifest = project_dir / 'main' / 'idf_component.yml'
        stash = project_dir / _MANIFEST_STASH
        if not deps:
            # prepare restored main/ from the template, which ships no
            # manifest; one present here is the user's own (pure-IDF mode
            # writes their files into main/ by name). Report whether the
            # previous build's manifest differs from this one, or existed.
            if manifest.is_file():
                return _restore_mtime_if_unchanged(manifest, stash)
            return stash.is_file()
        lines = ['# Auto-generated by Velxio — components the sketch needs that the',
                 '# Arduino core does not pull in by itself.',
                 'dependencies:']
        for name in sorted(deps):
            lines.append(f'  {name}: "{deps[name]}"')
        manifest.write_text('\n'.join(lines) + '\n', encoding='utf-8')
        changed = _restore_mtime_if_unchanged(manifest, stash)
        logger.info(
            '[espidf] Declared managed components: %s%s',
            ', '.join(sorted(deps)),
            ' (new for this build dir; configure required)' if changed else '',
        )
        return changed

    def _component_graph_token(self, code: str) -> str:
        """Components the sketch pulls into the ESP-IDF graph by #include:
        registry (managed) components and IDF-tree components main must
        REQUIRE. Folded into the build-dir identity so a camera sketch never
        shares a configured build/ with a bare one; '' when there are none,
        which keeps every existing variant's hash as it was."""
        managed = sorted(self._detect_managed_components(code))
        idf_comps = sorted(self._detect_idf_components(code))
        if not managed and not idf_comps:
            return ''
        return 'mc:' + ','.join(managed) + '|ic:' + ','.join(idf_comps)

    # include -> managed component (name, version). Each of these headers
    # ships in a registry component that neither the template nor
    # arduino-esp32's own manifest depends on, so a sketch using it dies
    # with "No such file or directory" unless the dependency is declared
    # (the esp_camera.h lesson, generalized for the Espressif devkit
    # boards' display/touch stacks).
    # Every row names one exact version. A range ("*", "^2.0.4") took whatever
    # was newest on the day a build folder was first configured, so the same
    # sketch could give another program after a deploy, and one bad release
    # of a component stopped every build that used it.
    _MANAGED_COMPONENT_INCLUDES: tuple[tuple[str, str, str], ...] = (
        (r'esp_camera\.h', 'espressif/esp32-camera', '==2.2.0'),
        (r'esp_lcd_st77916\.h', 'espressif/esp_lcd_st77916', '==2.0.2'),
        (r'esp_lcd_touch_cst816s\.h', 'espressif/esp_lcd_touch_cst816s', '==1.1.2'),
        (r'esp_lcd_gc9a01\.h', 'espressif/esp_lcd_gc9a01', '==2.0.4'),
        (r'esp_lcd_ek79007\.h', 'espressif/esp_lcd_ek79007', '==2.0.2~1'),
        # The building blocks Espressif's OWN board demos are made of — the
        # C3-LCDkit knob_panel drives its WS2812 through led_strip and its
        # EC11 through knob+button, the P4 devkit's panel is a GT911, and
        # every audio demo on the VoCat/P4 goes through esp_codec_dev. A
        # visitor pasting official example code hit "No such file or
        # directory" on all four.
        (r'led_strip\.h', 'espressif/led_strip', '==3.1.1'),
        (r'iot_button\.h', 'espressif/button', '==4.2.3'),
        (r'iot_knob\.h', 'espressif/knob', '==1.1.0'),
        (r'esp_lcd_touch_gt911\.h', 'espressif/esp_lcd_touch_gt911', '==1.2.2'),
        (r'esp_codec_dev\.h', 'espressif/esp_codec_dev', '==1.6.2'),
        # LVGL and its BSP glue: every official board demo's UI is built on
        # them, so without these a visitor cannot paste a single screen of
        # esp-dev-kits code. The dependency is only declared when the source
        # includes the header, so nothing else pays for the bigger build.
        (r'lvgl\.h', 'lvgl/lvgl', '==9.6.1'),
        (r'esp_lvgl_port\.h', 'espressif/esp_lvgl_port', '==2.9.3'),
        # What ESP-IDF 6 moved out of its tree into the registry. A user of
        # idf.py adds the dependency by hand; here nobody can, so the header
        # asks for it. In an Arduino build the core brings cJSON itself, and
        # MQTT only through RainMaker, which it leaves out on the ESP32-P4.
        # The versions are those of the official core package.
        (r'cJSON\.h', 'espressif/cjson', '==1.7.19~2'),
        (r'cJSON_Utils\.h', 'espressif/cjson', '==1.7.19~2'),
        (r'mqtt_client\.h', 'espressif/mqtt', '==1.2.0'),
        (r'mqtt5_client\.h', 'espressif/mqtt', '==1.2.0'),
        (r'network_provisioning/[a-z_]+\.h', 'espressif/network_provisioning', '==1.5.0'),
        (r'usb/usb_host\.h', 'espressif/usb', '==1.7.0'),
        # The ESP-Mosaico's panel (CO5300, QSPI) and its touch controller: the
        # core has the board's pins and no driver for either.
        (r'esp_lcd_co5300\.h', 'espressif/esp_lcd_co5300', '==2.2.0'),
        (r'esp_lcd_touch_cst9220\.h', 'espressif/esp_lcd_touch_cst9220', '==0.1.2'),
    )


    def _strip_comments(self, code: str) -> str:
        """A commented-out #include is not an include (same rule the library
        scanner applies); without this a `// #include "esp_camera.h"` left in
        a sketch fetched the camera component and, now, cost the sketch its
        own build variant."""
        code = _drop_block_comments(code)
        return self._PP_COMMENT_LINE_RE.sub(' ', code)

    # The ESP32-P4 has no radio: its Wi-Fi is a second chip, reached through
    # these two components. The Arduino core brings them; a plain ESP-IDF
    # project has to name them, as on a real board, and here nobody can. The
    # versions are those of the official core package (the engine's second
    # chip answers as esp_hosted 2.13).
    _P4_RADIO_COMPONENTS: dict[str, str] = {
        'espressif/esp_hosted': '==2.13.1',
        'espressif/esp_wifi_remote': '==1.6.5',
    }

    def _detect_managed_components(self, code: str, idf_target: str | None = None, plain_idf: bool = False) -> dict:
        """Managed components the source explicitly #includes. `plain_idf`: the
        build has no Arduino core (an ESP-IDF project, or a sketch with its own
        app_main)."""
        code = self._strip_comments(code)
        deps: dict[str, str] = {}
        for pattern, name, version in self._MANAGED_COMPONENT_INCLUDES:
            if re.search(r'#include\s*[<"]' + pattern + r'[">]', code):
                deps[name] = version
        if plain_idf and idf_target == 'esp32p4' and re.search(r'#include\s*[<"]esp_wifi\.h[">]', code):
            deps.update(self._P4_RADIO_COMPONENTS)
        return deps

    @staticmethod
    def _without_merged_duplicates(deps: dict, merged_libs: dict | None) -> dict:
        """One library, one copy.

        A registry component and an Arduino library can be the same project:
        `lvgl/lvgl` and the LVGL a user installs from the Library Manager are.
        Declaring both puts two copies of it in the build, each with its own
        include root, and then `#include <lvgl.h>` in the sketch resolves to
        whichever path comes first while the project's `lv_conf.h` configures
        the other one — the sketch and the library compiled against different
        configurations, which is exactly as broken as it sounds (issue #352).

        The installed Arduino library wins. It is the one the user chose, the
        one their config header is written for, and the one arduino-cli would
        have used. The registry copy is only there to cover headers nobody
        installed.
        """
        if not deps or not merged_libs:
            return deps
        norm = lambda n: n.lower().replace('-', '_').replace(' ', '_')
        have = {norm(name) for name in merged_libs.values()}
        kept: dict = {}
        for dep, version in deps.items():
            if norm(dep.split('/')[-1]) in have:
                logger.info(
                    '[espidf] %s is installed as an Arduino library — not also '
                    'fetching the registry component', dep
                )
                continue
            kept[dep] = version
        return kept

    # IDF components that ship INSIDE the IDF tree (not the registry) and are
    # NOT on an Arduino sketch's include path by default. arduino-esp32 3.x
    # keeps most of its requires PRIVATE, so a sketch that includes one of
    # these dies with "No such file or directory" while the very same header
    # resolves fine from a user library (whose merged component requires it).
    # Hit while writing the ESP32-S3-EYE camera example: esp_lcd_panel_io.h
    # compiled only when an unrelated Adafruit library happened to be present.
    _IDF_COMPONENT_INCLUDES: tuple[tuple[str, str], ...] = (
        (r'esp_lcd_panel_io\.h', 'esp_lcd'),
        (r'esp_lcd_panel_ops\.h', 'esp_lcd'),
        (r'esp_lcd_panel_vendor\.h', 'esp_lcd'),
        (r'esp_lcd_types\.h', 'esp_lcd'),
        (r'esp_lcd_mipi_dsi\.h', 'esp_lcd'),
        (r'esp_cache\.h', 'esp_mm'),
        (r'esp_ldo_regulator\.h', 'esp_hw_support'),
        (r'esp_psram\.h', 'esp_psram'),
    )

    def _detect_idf_components(self, code: str) -> list[str]:
        """IDF-tree components the source #includes, that exist in this IDF."""
        code = self._strip_comments(code)
        wanted: list[str] = []
        for pattern, comp in self._IDF_COMPONENT_INCLUDES:
            if comp in wanted:
                continue
            if not re.search(r'#include\s*[<"]' + pattern + r'[">]', code):
                continue
            if self.idf_path and os.path.isdir(
                os.path.join(self.idf_path, 'components', comp)
            ):
                wanted.append(comp)
        return wanted

    def _detect_camera_usage(self, code: str) -> bool:
        """Does the sketch use the ESP32 camera driver?

        `esp_camera.h` does NOT ship with the Arduino core: it lives in the
        `espressif/esp32-camera` managed component, which arduino-esp32's own
        idf_component.yml does not depend on. So a camera sketch compiles fine
        everywhere else and dies here with "esp_camera.h: No such file or
        directory" — which is exactly what both ESP32-CAM examples did.
        """
        return bool(re.search(r'#include\s*[<"]esp_camera\.h[">]', code))

    def _detect_wifi_usage(self, code: str) -> bool:
        """Check if sketch uses WiFi. WiFiMulti.h includes WiFi.h: a sketch
        that joins through WiFiMulti alone is a WiFi sketch too."""
        return bool(re.search(r'#include\s*[<"]WiFi(?:Multi)?\.h[">]|WiFi\.begin\(', code))

    def _detect_idf_wifi_usage(self, code: str) -> bool:
        """Pure ESP-IDF mode: does the project use the esp_wifi stack?"""
        return bool(re.search(r'#include\s*[<"]esp_wifi\.h[">]|esp_wifi_init\s*\(', code))

    def _normalize_wifi_for_qemu_idf(self, code: str, replaced: list[str] | None = None) -> str:
        """
        Pure ESP-IDF variant of _normalize_wifi_for_qemu. IDF projects set
        credentials via `#define WIFI_SSID "..."` or wifi_config_t designated
        initializers (`.ssid = "..."`, `.password = "..."`). Rewrite the
        common literal forms so the firmware associates with an open network
        the radios broadcast (_QEMU_WIFI_SSID for an unknown one); anything
        more dynamic (strcpy into the struct at runtime) is left alone and
        simply won't connect. `replaced` collects the SSIDs that were
        swapped for the default network.
        """
        # Each #define's name is read once, as _SSID_DEFINE reads it: the
        # lookahead checks what it holds, then \w+ takes it whole.
        code = re.sub(
            r'(#define\s+(?=\w*SSID)\w+\s+)"([^"]*)"',
            lambda m: f'{m.group(1)}"{_replacing_virtual_ssid(m.group(2), replaced)[0]}"',
            code,
            flags=re.IGNORECASE,
        )
        code = re.sub(
            r'(#define\s+(?=\w*(?:PASS|PASSWORD|PSK))\w+\s+)"[^"]*"',
            r'\1""',
            code,
            flags=re.IGNORECASE,
        )
        code = re.sub(
            r'(\.ssid\s*=\s*)"([^"]*)"',
            lambda m: f'{m.group(1)}"{_replacing_virtual_ssid(m.group(2), replaced)[0]}"',
            code,
        )
        code = re.sub(r'(\.password\s*=\s*)"[^"]*"', r'\1""', code)
        return code

    def _detect_webserver_usage(self, code: str) -> bool:
        """Check if sketch uses WebServer."""
        return bool(re.search(
            r'#include\s*[<"]WebServer\.h[">]|#include\s*[<"]ESP8266WebServer\.h[">]|WebServer\s+\w+',
            code
        ))

    def _normalize_wifi_for_qemu(self, code: str, replaced: list[str] | None = None) -> str:
        """_normalize_wifi_sources for a project of one source."""
        return self._normalize_wifi_sources([code], replaced)[0]

    def _normalize_wifi_sources(self, sources: list[str], replaced: list[str] | None = None) -> list[str]:
        """
        Normalize WiFi SSID/password/channel in an Arduino project for the
        simulator, every source at once (the .ino tabs, headers, .c/.cpp files).

        The simulated radios (the QEMU fork and the in-browser engines) beacon
        the open networks in _VIRTUAL_WIFI_NETWORKS. The project is rewritten
        so that:
          - An SSID literal naming one of them is kept (WiFi.SSID() stays true)
          - Any other SSID literal → _QEMU_WIFI_SSID
          - Password → "" (open auth)
          - Channel → the network's channel when the SSID is known here
        The SSID literal is found through the name the station is given it
        by: WiFi.begin(NAME, ...) and WiFiMulti's addAP(NAME, ...), where NAME
        is defined in any file of the project, directly or through other names:
        `#define SECRET_SSID "MyHome"` in secrets.h, `char ssid[] =
        SECRET_SSID;`, `const char* WIFI_SSID = "MyHome";`, `char ssid[32] =
        ...`, `String net = "MyHome";` passed as net.c_str(), `net = "MyHome";`.
        A char variable named `ssid` and a #define with SSID in its name are
        rewritten wherever they are, as before, unless they name the access
        point the board itself creates (WiFi.softAP()).

        Until velxio/velxio-prod#191 only the .ino tabs were read, and only
        those last two forms: the secrets header the book recommends, and
        Arduino's own examples use, reached the build with the home SSID, and
        the board hunted for a network no radio beacons.

        The user's editor still shows their original code; only the compiled
        binary is modified. `replaced` collects the SSIDs that were swapped
        for the default network, for the compile log.
        """
        joined = '\n'.join(sources)
        if not self._detect_wifi_usage(joined):
            return list(sources)
        # WiFiMulti's addAP(ssid, pass) is a WiFi.begin() the library makes
        # later, for the strongest network of the list. Its pattern begins with
        # any word (the WiFiMulti object), which the regex engine tries at
        # every letter: a source that never says addAP is not searched for it.
        station_calls = [r'WiFi\.begin']
        if re.search(r'#include\s*[<"]WiFiMulti\.h[">]', joined):
            station_calls.append(r'\b\w+\s*\.\s*addAP')

        def _station_calls(src: str) -> list[str]:
            return station_calls if 'addAP' in src else station_calls[:1]

        def _arg_name(args: str) -> str | None:
            """The name a call's first argument is, or None."""
            m = _SSID_ARG_NAME.fullmatch(_split_call_args(args)[0])
            return m.group(1) if m else None

        # 1) The names the station is given its SSID by, and the names each
        #    of those is defined from, followed back a few steps.
        names: set[str] = set()
        for src in sources:
            for call in _station_calls(src):
                for args in _call_args(src, call):
                    name = _arg_name(args)
                    if name is not None:
                        names.add(name)
        definitions = [_Definitions(src) for src in sources]
        defined_from: dict[str, set[str]] = {}
        frontier = set(names)
        for _ in range(4):
            found: set[str] = set()
            # Each source is asked only for the followed names it holds.
            for defs in definitions:
                for name in frontier & defs.words():
                    for m in defs.of(name, _NAME_DEFINITIONS):
                        defined_from.setdefault(name, set()).add(m.group(3))
                        found.add(m.group(3))
            frontier = found - names
            if not frontier:
                break
            names |= frontier
        # The access point the board creates is named by WiFi.softAP(NAME, ...):
        # its name is the sketch's to choose, not a network to join.
        ap_names: set[str] = set()
        for src in sources:
            for args in _call_args(src, r'WiFi\.softAP'):
                name = _arg_name(args)
                if name is not None:
                    ap_names.add(name)
        ap_only = ap_names - names

        # 2) Rewrite the SSID literals those names are defined with, and the
        #    two forms always rewritten. The networks each name now carries,
        #    so WiFi.begin(name, ...) can hint the channel of its network.
        networks_of_name: dict[str, set[str]] = {}

        def _ssid_literal(m: re.Match) -> str | None:
            """The literal that replaces m's value (group 3), or None to keep
            it: the name of the board's own access point."""
            if m.group(2) in ap_only:
                return None
            ssid, _ = _replacing_virtual_ssid(m.group(3), replaced)
            networks_of_name.setdefault(m.group(2), set()).add(ssid)
            return f'"{ssid}"'

        def _rewritten(m: re.Match) -> str:
            literal = _ssid_literal(m)
            return m.group(0) if literal is None else m.group(1) + literal

        def _definitions(code: str, defs: _Definitions) -> str:
            code = _SSID_CHAR_VARIABLE.sub(_rewritten, code)
            code = _SSID_DEFINE.sub(_rewritten, code)
            if code != defs.source:
                defs = _Definitions(code)
            # Each name's #defines, then its assignments, name after name,
            # every match made in the same text: a rewrite only changes the
            # literal it matched.
            edits: list[tuple[int, int, str]] = []
            for name in sorted(names & defs.words()):
                for m in defs.of(name, _LITERAL_DEFINITIONS):
                    literal = _ssid_literal(m)
                    if literal is not None:
                        edits.append((m.end(1), m.end(), literal))
            return _with_edits(code, edits)

        sources = [_definitions(src, defs) for src, defs in zip(sources, definitions)]
        names_of_network = _names_leading_to(networks_of_name, defined_from)

        def _network_of(name: str) -> str | None:
            """The one network `name` names, followed through the names it is
            defined from; None when there is none or more than one (a wrong
            channel hint would hide the network from the scan)."""
            networks = [net for net, names in names_of_network.items() if name in names]
            return networks[0] if len(networks) == 1 else None

        # 3) Normalize the calls:
        #    WiFi.begin("X")           → WiFi.begin(_QEMU_WIFI_SSID, "", _QEMU_WIFI_CHANNEL)
        #    WiFi.begin("X", "pass")   → WiFi.begin(_QEMU_WIFI_SSID, "", _QEMU_WIFI_CHANNEL)
        #    WiFi.begin(ssid, pass, N) → WiFi.begin(ssid, "", <ssid's channel>)
        #    WiFi.begin(ssid)          → WiFi.begin(ssid, "", <ssid's channel>)
        #    multi.addAP("X", "pass")  → multi.addAP(_QEMU_WIFI_SSID, "")

        def _rewrite_wifi_begin(args: str) -> str | None:
            if not args.strip():
                return None  # WiFi.begin(): reconnect with stored credentials
            ssid_arg = _split_call_args(args)[0]
            # A string literal becomes the virtual network it names (or the
            # default one), with that network's channel as the scan hint. A
            # name whose definition was rewritten above hints the same way; any
            # other expression (a struct field, a function's parameter) keeps
            # its value and gets no hint: the station finds the channel by
            # scanning, as on real hardware.
            if ssid_arg.startswith('"') and ssid_arg.endswith('"'):
                ssid, channel = _replacing_virtual_ssid(ssid_arg[1:-1], replaced)
                return f'WiFi.begin("{ssid}", "", {channel})'
            name = _arg_name(args)
            ssid = _network_of(name) if name is not None else None
            if ssid is not None:
                return f'WiFi.begin({ssid_arg}, "", {_VIRTUAL_WIFI_NETWORKS[ssid]})'
            return f'WiFi.begin({ssid_arg}, "")'

        def _rewrite_add_ap(args: str) -> str | None:
            parts = _split_call_args(args)
            if not parts[0]:
                return None
            ssid_arg = parts[0]
            if ssid_arg.startswith('"') and ssid_arg.endswith('"'):
                ssid_arg = f'"{_replacing_virtual_ssid(ssid_arg[1:-1], replaced)[0]}"'
            return f'{ssid_arg}, ""'

        out = []
        for src in sources:
            src = _rewrite_calls(src, r'WiFi\.begin', _rewrite_wifi_begin)
            for call in _station_calls(src)[1:]:
                src = _rewrite_call_args(src, call, _rewrite_add_ap)
            out.append(src)

        logger.info('[espidf] WiFi normalized: unknown SSIDs→%s (channel %d), virtual ones kept, open auth', _QEMU_WIFI_SSID, _QEMU_WIFI_CHANNEL)
        return out

    def _translate_sketch_to_espidf(self, sketch_code: str) -> str:
        """
        Translate an Arduino WiFi+WebServer sketch to pure ESP-IDF C code.

        This handles the common pattern:
          - WiFi.begin("ssid", "pass") → esp_wifi_start() with static IP
          - WebServer server(80) + server.on("/", handler) → esp_http_server
          - digitalWrite/pinMode → gpio_set_level/gpio_set_direction

        Returns C source code for sketch_translated.c
        """
        uses_wifi = self._detect_wifi_usage(sketch_code)
        uses_webserver = self._detect_webserver_usage(sketch_code)

        # Extract route handlers from server.on() calls
        routes = []
        handler_bodies = {}
        if uses_webserver:
            # Match: server.on("/path", handler_func)
            # or:    server.on("/path", HTTP_GET, handler_func)
            for m in re.finditer(
                r'server\.on\(\s*"([^"]+)"\s*,\s*(?:HTTP_\w+\s*,\s*)?(\w+)\s*\)',
                sketch_code
            ):
                routes.append((m.group(1), m.group(2)))

            # Extract handler function bodies
            # Match: void handler_name() { ... server.send(...) ... }
            # A body runs to the first '}' (what the nested form this replaced
            # matched too), and nothing after the last '}' can be a body.
            handler_bodies = {}
            for m in re.finditer(
                r'void\s+(\w+)\s*\(\s*\)\s*\{([^}]*)\}',
                sketch_code[:sketch_code.rfind('}') + 1],
                re.DOTALL
            ):
                fname = m.group(1)
                body = m.group(2)
                # Extract server.send() content
                send_match = re.search(
                    r'server\.send\s*\(\s*(\d+)\s*,\s*"([^"]+)"\s*,\s*"([^"]*)"',
                    body
                )
                if not send_match:
                    # Try multi-line string or variable
                    send_match = re.search(
                        r'server\.send\s*\(\s*(\d+)\s*,\s*"([^"]+)"\s*,\s*(\w+)',
                        body
                    )
                if send_match:
                    handler_bodies[fname] = {
                        'status': send_match.group(1),
                        'content_type': send_match.group(2),
                        'content': send_match.group(3),
                    }

        # Build the translated C source
        lines = []
        lines.append('/* Auto-translated from Arduino sketch to ESP-IDF */')
        lines.append('')

        if uses_wifi:
            lines.append(f'#define WIFI_SSID "{_QEMU_WIFI_SSID}"')
            lines.append('#define WIFI_PASS ""')
            lines.append(f'#define STATIC_IP "{_STATIC_IP}"')
            lines.append(f'#define GATEWAY_IP "{_GATEWAY_IP}"')
            lines.append(f'#define NETMASK "{_NETMASK}"')
            lines.append('')

        # Generate HTML content variables from handler bodies
        for fname, info in handler_bodies.items():
            content = info['content']
            if content.startswith('"') or content.startswith("'"):
                content = content.strip('"').strip("'")
            lines.append(f'static const char *{fname}_html = "{content}";')
        lines.append('')

        # Generate ESP-IDF HTTP handlers
        if uses_webserver:
            for path, handler_name in routes:
                info = handler_bodies.get(handler_name, {})
                ct = info.get('content_type', 'text/html')
                lines.append(f'static esp_err_t {handler_name}_handler(httpd_req_t *req) {{')
                lines.append(f'    httpd_resp_set_type(req, "{ct}");')
                if handler_name in handler_bodies:
                    lines.append(f'    return httpd_resp_send(req, {handler_name}_html, HTTPD_RESP_USE_STRLEN);')
                else:
                    lines.append(f'    return httpd_resp_send(req, "OK", 2);')
                lines.append('}')
                lines.append('')

        # Generate webserver start function
        if uses_webserver:
            lines.append('static void start_webserver(void) {')
            lines.append('    httpd_config_t config = HTTPD_DEFAULT_CONFIG();')
            lines.append('    httpd_handle_t server = NULL;')
            lines.append('    if (httpd_start(&server, &config) == ESP_OK) {')
            for path, handler_name in routes:
                uri_var = handler_name + '_uri'
                lines.append(f'        httpd_uri_t {uri_var} = {{')
                lines.append(f'            .uri = "{path}",')
                lines.append(f'            .method = HTTP_GET,')
                lines.append(f'            .handler = {handler_name}_handler')
                lines.append(f'        }};')
                lines.append(f'        httpd_register_uri_handler(server, &{uri_var});')
            lines.append('    }')
            lines.append('}')
            lines.append('')

        # WiFi event handler + init
        if uses_wifi:
            lines.append('static EventGroupHandle_t s_wifi_event_group;')
            lines.append('#define WIFI_CONNECTED_BIT BIT0')
            lines.append('')
            lines.append('static void wifi_event_handler(void *arg, esp_event_base_t base,')
            lines.append('                               int32_t id, void *data) {')
            lines.append('    if (base == WIFI_EVENT && id == WIFI_EVENT_STA_START)')
            lines.append('        esp_wifi_connect();')
            lines.append('    else if (base == WIFI_EVENT && id == WIFI_EVENT_STA_DISCONNECTED)')
            lines.append('        esp_wifi_connect();')
            lines.append('    else if (base == IP_EVENT && id == IP_EVENT_STA_GOT_IP)')
            lines.append('        xEventGroupSetBits(s_wifi_event_group, WIFI_CONNECTED_BIT);')
            lines.append('}')
            lines.append('')
            lines.append('static void wifi_init_sta(void) {')
            lines.append('    s_wifi_event_group = xEventGroupCreate();')
            lines.append('    esp_netif_init();')
            lines.append('    esp_event_loop_create_default();')
            lines.append('    esp_netif_t *sta = esp_netif_create_default_wifi_sta();')
            lines.append('    esp_netif_dhcpc_stop(sta);')
            lines.append('    esp_netif_ip_info_t ip_info;')
            lines.append('    ip_info.ip.addr = ipaddr_addr(STATIC_IP);')
            lines.append('    ip_info.gw.addr = ipaddr_addr(GATEWAY_IP);')
            lines.append('    ip_info.netmask.addr = ipaddr_addr(NETMASK);')
            lines.append('    esp_netif_set_ip_info(sta, &ip_info);')
            lines.append('    wifi_init_config_t cfg = WIFI_INIT_CONFIG_DEFAULT();')
            lines.append('    esp_wifi_init(&cfg);')
            lines.append('    esp_event_handler_instance_register(WIFI_EVENT, ESP_EVENT_ANY_ID,')
            lines.append('        &wifi_event_handler, NULL, NULL);')
            lines.append('    esp_event_handler_instance_register(IP_EVENT, IP_EVENT_STA_GOT_IP,')
            lines.append('        &wifi_event_handler, NULL, NULL);')
            lines.append('    wifi_config_t wifi_config = {')
            lines.append('        .sta = {')
            lines.append('            .ssid = WIFI_SSID,')
            lines.append('            .password = WIFI_PASS,')
            lines.append('            .threshold.authmode = WIFI_AUTH_OPEN,')
            lines.append('        },')
            lines.append('    };')
            lines.append('    esp_wifi_set_mode(WIFI_MODE_STA);')
            lines.append('    esp_wifi_set_config(WIFI_IF_STA, &wifi_config);')
            lines.append('    esp_wifi_start();')
            lines.append('}')
            lines.append('')

        # app_main
        lines.append('void app_main(void) {')
        if uses_wifi:
            lines.append('    esp_err_t ret = nvs_flash_init();')
            lines.append('    if (ret == ESP_ERR_NVS_NO_FREE_PAGES || ret == ESP_ERR_NVS_NEW_VERSION_FOUND) {')
            lines.append('        nvs_flash_erase();')
            lines.append('        nvs_flash_init();')
            lines.append('    }')
            lines.append('    wifi_init_sta();')
            lines.append('    vTaskDelay(pdMS_TO_TICKS(3000));')
        if uses_webserver:
            lines.append('    start_webserver();')
        lines.append('    while (1) {')
        lines.append('        vTaskDelay(pdMS_TO_TICKS(1000));')
        lines.append('    }')
        lines.append('}')

        return '\n'.join(lines) + '\n'

    def _find_arduino_libraries_dir(self) -> Path | None:
        """Find the Arduino global user-libraries directory (installed via arduino-cli).

        P2.1h: when the pro overlay sets VELXIO_FALLBACK_LIBRARIES_DIR (the
        content-addressed cache root, itself a valid libraries dir whose children
        are library folders), prefer it — so the no-manifest scan + the scan-all
        retry resolve from the cache instead of the shared global volume, letting
        the global volume be retired. Unset (OSS self-host) -> legacy global.
        """
        candidates: list[Path] = []
        _fb = os.environ.get('VELXIO_FALLBACK_LIBRARIES_DIR')
        if _fb:
            candidates.append(Path(_fb))
        candidates += [
            Path.home() / 'Arduino' / 'libraries',
            Path.home() / 'Documents' / 'Arduino' / 'libraries',
            Path('/root/Arduino/libraries'),              # Docker / CI as root
            Path('/home/user/Arduino/libraries'),
            Path('/Arduino/libraries'),
        ]
        # Also check arduino-cli's data directory
        for base in [
            Path.home() / '.arduino15',
            Path('/root/.arduino15'),
            Path('/home/user/.arduino15'),
        ]:
            candidates.append(base / 'libraries')

        for c in candidates:
            if c.is_dir():
                logger.info(f'[espidf] Arduino libraries dir: {c}')
                return c
        logger.warning('[espidf] Arduino libraries dir not found')
        return None

    # Headers that will NEVER appear in any Arduino library directory:
    #   - C/C++ standard library headers
    #   - Arduino core API types compiled directly into arduino-esp32 (not installable)
    #
    # Everything else (Wire.h, SPI.h, WiFi.h, Adafruit_GFX.h, …) is resolved
    # dynamically: user-installed libs → IDF component; arduino-esp32 bundled
    # libs → skip (already compiled in); not found → warning.
    _BUILTIN_HEADERS = frozenset({
        # C standard library
        'math.h', 'stdint.h', 'stdio.h', 'stdlib.h', 'string.h', 'stdarg.h',
        'stddef.h', 'stdbool.h', 'float.h', 'limits.h', 'assert.h',
        'ctype.h', 'errno.h', 'inttypes.h', 'locale.h', 'setjmp.h',
        'signal.h', 'time.h', 'wchar.h', 'wctype.h',
        # C++ standard library wrappers and STL.
        # MUST be marked built-in — otherwise the user_libs bundler resolves
        # them against /root/Arduino/libraries/ArduinoSTL (an AVR-only
        # uClibc++ port) and drags in complex.cpp / vector.cpp / …, none of
        # which compile against ESP-IDF's libstdc++.
        'cstdint', 'cstddef', 'cstdio', 'cstdlib', 'cstring', 'cmath',
        'cassert', 'cctype', 'cerrno', 'cfloat', 'climits', 'clocale',
        'csetjmp', 'csignal', 'cstdarg', 'ctime', 'cwchar', 'cwctype',
        'cinttypes',
        'algorithm', 'array', 'atomic', 'bitset', 'chrono', 'codecvt',
        'complex', 'condition_variable', 'deque', 'exception', 'fstream',
        'functional', 'future', 'initializer_list', 'iomanip', 'ios',
        'iosfwd', 'iostream', 'istream', 'iterator', 'limits', 'list',
        'locale', 'map', 'memory', 'mutex', 'new', 'numeric', 'optional',
        'ostream', 'queue', 'random', 'ratio', 'regex', 'set', 'sstream',
        'stack', 'stdexcept', 'streambuf', 'string', 'string_view',
        'system_error', 'thread', 'tuple', 'type_traits', 'typeindex',
        'typeinfo', 'unordered_map', 'unordered_set', 'utility', 'valarray',
        'variant', 'vector', 'any',
        # Arduino core types — part of arduino-esp32 source, not installable libraries
        'Arduino.h', 'HardwareSerial.h', 'Stream.h', 'Print.h', 'WString.h',
        'pgmspace.h', 'IPAddress.h',
    })

    # Core arduino-esp32 bundled libraries — already compiled into the IDF component,
    # must NOT be duplicated as separate user_libs components.
    _CORE_ESP32_LIBS: frozenset[str] = frozenset({
        'Wire', 'SPI', 'WiFi', 'EEPROM', 'SD', 'FS',
        'LittleFS', 'SPIFFS', 'WebServer', 'HTTPClient',
        'WiFiClientSecure', 'BluetoothSerial', 'BLE',
        'Preferences', 'Update', 'Ticker',
    })

    # Headers that ship inside the arduino-esp32 core but don't live in a
    # standalone library dir (so _find_library_for_header can't resolve
    # them). They're already compiled into the core — pulled transitively
    # by WiFi/WebServer/etc. — so a "not found" warning for them is a
    # false positive. Treated as core-provided, not "may fail".
    _CORE_ESP32_HEADERS: frozenset[str] = frozenset({
        'Udp.h', 'IPAddress.h', 'Client.h', 'Server.h', 'Stream.h',
        'Print.h', 'Printable.h', 'WiFiUdp.h', 'WiFiClient.h',
        'WiFiServer.h', 'WiFiType.h', 'esp_wifi.h',
        # Platform headers that do NOT exist in the arduino-esp32 core, so
        # the core-tree scan can't discover them, yet carry names generic
        # enough that some random installed library owns a file by that
        # name. Resolving one drags that whole library into user_libs_all
        # and its sources then fail on THEIR own missing includes.
        #
        # Reported 2026-08-03 (nikas79): ESPAsyncWebServer includes <Hash.h>
        # (an ESP8266-core header, guarded for that platform) and the global
        # scan resolved it to `stemihexapod/src/Hash.h` — a hexapod-robot
        # library — whose Serial.cpp / Hash.cpp / Server.cpp /
        # BluetoothLowEnergy.cpp / ExpansionDriver.cpp then broke every
        # ESP32 build with errors naming libraries the user never installed.
        'Hash.h', 'Serial.h', 'HardwareSerial.h', 'WString.h',
        'WCharacter.h', 'binary.h', 'pins_arduino.h', 'Esp.h',
        # FreeRTOS kernel headers. ESP-IDF ships FreeRTOS and puts its
        # include dir on the path, so a library writing `#include <task.h>`
        # or `<FreeRTOS.h>` means IDF's. The qualified spelling
        # (freertos/FreeRTOS.h) is already dropped by the scan's slash rule;
        # the BARE one used to resolve against the shared cache, where the
        # only owners are an Arduino FreeRTOS port (wrong platform: ESP32
        # has its own) and, for FreeRTOS.h alone, ESP32 BLE Arduino. That is
        # how AsyncTCP's `#include <FreeRTOS.h>` pulled in esp32blearduino,
        # whose src/FreeRTOS.h then failed on 'ringbuf_type_t', breaking
        # every ESPAsyncWebServer build.
        'FreeRTOS.h', 'task.h', 'semphr.h', 'portmacro.h', 'projdefs.h',
        'event_groups.h', 'message_buffer.h', 'stream_buffer.h', 'timers.h',
        'portable.h', 'queue.h', 'croutine.h', 'mpu_wrappers.h',
        'StackMacros.h', 'stack_macros.h', 'deprecated_definitions.h',
    })

    # Config headers the PROJECT is meant to supply, never a library.
    #
    # LVGL's sources do `#include "lv_conf.h"` behind `#if !LV_CONF_SKIP`.
    # The include scan is textual and does not evaluate that guard, so the
    # header is queued even for a build that defines LV_CONF_SKIP=1 and will
    # never read it. Resolving it against the shared library dir then finds
    # whichever installed library vendors its own copy -- Adafruit LvGL Glue
    # ships one written for LVGL v7 -- and merges that ENTIRE library. Its
    # sources fail against the LVGL v8 that the sketch actually uses
    # ("lv_fs_drv_t has no member named 'user_data'", "'file_t' was not
    # declared"), so a sketch whose only LVGL include is <lvgl.h> dies with a
    # wall of errors naming a library the user never asked for. Same failure
    # shape as the Hash.h -> stemihexapod case above. Reported 2026-08-28.
    #
    # A project that DOES ship its own lv_conf.h is unaffected: sketch files
    # are copied into the build's own source dir and found there, not through
    # this library scan.
    _PROJECT_SUPPLIED_HEADERS: frozenset[str] = frozenset({
        'lv_conf.h', 'lv_drv_conf.h', 'user_config.h', 'user_setup.h',
        'sdkconfig.h', 'zconf.h',
    })

    # A library that finds an ESP-IDF Kconfig prefers it over the header the
    # project supplied — on a real IDF project that IS the right answer. Here
    # it is not: a library the user installed from the Arduino index is
    # configured the Arduino way, by a header next to the sketch, and it only
    # sees a Kconfig at all because we compile it inside an IDF component. So
    # when the project ships the header, the library is told to leave the
    # Kconfig alone. Each entry is the library's own documented escape hatch,
    # not a patch to its sources.
    _ARDUINO_CONFIG_WINS: dict[str, tuple[str, ...]] = {
        # LVGL includes lv_conf_kconfig.h unconditionally unless this is set,
        # and our sdkconfig carries its symbols half-filled: the build dies on
        # "LV_MEM_SIZE >= 2kB is required" with the user's lv_conf.h sitting
        # right there, unread (issue #352).
        'lv_conf.h': ('LV_KCONFIG_IGNORE',),
    }

    # ...and the general shape of one. Config headers are named by convention
    # across the whole Arduino ecosystem, and one live build showed SIX of
    # them being resolved against the shared library dir in a single compile
    # (sdkconfig.h, lv_conf.h, lv_conf_kconfig.h, lv_rt_thread_conf.h,
    # User_Config.h, zconf.h) — six chances to merge a library nobody asked
    # for.
    _CONFIG_HEADER_SUFFIXES: tuple[str, ...] = ('conf.h', 'config.h', '_setup.h')

    @classmethod
    def _is_project_config_header(cls, header: str) -> bool:
        """Is this a build-configuration header rather than a library API?

        Why skipping the library scan for these is SAFE rather than merely
        convenient: once a library is merged, its own headers are on the
        include path, so a config header shipped BY the library that asks for
        it resolves at compile time without any lookup. The lookup can
        therefore only ever pull in a DIFFERENT library — which for a config
        header is never what the project meant. If the header really is
        missing the compiler says so, naming it, instead of dying inside the
        sources of a library the sketch never mentioned.
        """
        name = Path(header).name.lower()
        return name in cls._PROJECT_SUPPLIED_HEADERS or name.endswith(
            cls._CONFIG_HEADER_SUFFIXES
        )

    # Basenames of C/C++ standard headers. A user library that ships a private
    # header with one of these names (e.g. LovyanGFX's src/lgfx/internal/
    # limits.h, algorithm.h, memory.h, alloca.h) must NOT put that directory on
    # the global -I path: doing so shadows the toolchain header for the WHOLE
    # build. Concretely, FreeRTOS/portmacro.h does `#include <limits.h>` inside
    # an `extern "C"` block (reached via Arduino.h), and if it resolves to
    # LovyanGFX's limits.h — which pulls the C++ <limits> — the compile dies
    # with "template specialization with C linkage". Libraries reach these
    # private headers through file-relative includes (`#include "../internal/
    # limits.h"`), so the directory is never needed on -I. See
    # `_generate_merged_component` where dirs holding these are excluded.
    _SHADOW_STD_HEADERS: frozenset[str] = frozenset({
        'limits.h', 'stdio.h', 'stdlib.h', 'string.h', 'math.h', 'assert.h',
        'ctype.h', 'errno.h', 'time.h', 'stddef.h', 'stdint.h', 'setjmp.h',
        'signal.h', 'locale.h', 'wchar.h', 'stdbool.h', 'stdarg.h', 'float.h',
        'algorithm.h', 'memory.h', 'alloca.h', 'new.h',
        # Not a C standard header, but the same shadowing mechanism: FastLED
        # ships a host-test stub `src/platforms/stub/Arduino.h`. With that dir
        # on the global -I, any OTHER merged library's `#include <Arduino.h>`
        # (e.g. U8g2lib.cpp) resolves to the stub instead of the arduino-esp32
        # core — 'yield' undeclared, and fl::string pollutes String overload
        # resolution inside the core's WString.h. FastLED itself only reaches
        # the stub via the file-relative "platforms/stub/Arduino.h", which
        # still resolves with the directory off -I.
        'arduino.h',
        # Same story with an IDF component header: IDF's esp_http_server.h
        # does #include <http_parser.h> (the http_parser component's enum
        # with HTTP_GET/HTTP_POST/...). FastLED ships its own
        # fl/stl/asio/http/http_parser.h and references it path-qualified
        # only, so keep its directory off -I or the IDF include resolves to
        # FastLED's file and every httpd_method_t use fails to compile.
        'http_parser.h',
    })

    # arduino-esp32 uses a single library architecture id ("esp32") across
    # every chip variant (esp32 / esp32c3 / esp32s3 ...). A library whose
    # library.properties declares architectures= without "esp32" or "*" is
    # built for another platform and must not be pulled into an ESP32 build.
    _ESP32_LIB_ARCH = 'esp32'

    def _core_provided_headers(self) -> frozenset[str]:
        """Header filenames provided by the arduino-esp32 core itself
        (its `cores/` tree plus every bundled library under `libraries/`).

        These are compiled into the arduino-esp32 IDF component, so a user
        library must NEVER shadow them — even when a lib installed in
        ~/Arduino/libraries happens to ship a file by the same name. The
        canonical break this guards against: `WiFiEspAT/src/WiFi.h` (an
        ESP8266 AT-modem library) shadowing the core `WiFi.h`, which drags
        `EspAtDrv.cpp` into the build where its `const char OK[]` /
        `const char STATUS[]` collide with ESP-IDF's
        `enum STATUS { ...OK... }` in rom/ets_sys.h and the compile fails.

        Computed once from the core tree and cached. Always unions the
        static `_CORE_ESP32_HEADERS` fallback so the guard still holds even
        when the core path is unknown (e.g. translation-only mode).
        """
        cached = getattr(self, '_core_headers_cache', None)
        if cached is not None:
            return cached
        headers: set[str] = set(self._CORE_ESP32_HEADERS)
        # Union both installed cores (2.x and 3.x) so the guard holds
        # whichever one a given build selects.
        for core_path in {self.arduino_path, getattr(self, 'arduino5_path', '')}:
            root = Path(core_path) if core_path else None
            if not (root and root.is_dir()):
                continue
            for sub in ('cores', 'libraries'):
                base = root / sub
                if not base.is_dir():
                    continue
                for pattern in ('*.h', '*.hpp'):
                    for f in base.rglob(pattern):
                        headers.add(f.name)
        result = frozenset(headers)
        self._core_headers_cache = result
        logger.info('[espidf] core-provided header set: %d headers', len(result))
        return result

    @staticmethod
    def _parse_library_properties(lib_root: Path) -> dict[str, str]:
        """Best-effort parse of an Arduino library.properties into a dict."""
        props: dict[str, str] = {}
        try:
            text = (lib_root / 'library.properties').read_text(
                encoding='utf-8', errors='ignore'
            )
        except OSError:
            return props
        for line in text.splitlines():
            line = line.strip()
            if not line or line.startswith('#') or '=' not in line:
                continue
            key, _, value = line.partition('=')
            props[key.strip().lower()] = value.strip()
        return props

    # What an archive's file name may hold to be written into the generated
    # CMakeLists, and the ldflags tokens that are kept. Both come from the
    # library's own files; a quote, a parenthesis or a `$` would end or
    # expand the CMake argument they sit in. An ldflags token must name a
    # library (-l<name>) or group archives: any other option makes the build
    # read or run what it names (a response file, -wrapper, -specs=, a linker
    # script, another search folder). Anything else is dropped with a warning.
    _PRECOMPILED_SAFE_NAME = re.compile(r'[A-Za-z0-9_.+-]+')
    _PRECOMPILED_SAFE_FLAG = re.compile(
        r'-l[A-Za-z0-9_.+-]+|-Wl,--(?:no-)?whole-archive|-Wl,--start-group|-Wl,--end-group'
    )

    def _precompiled_link(
        self, lib_root: Path, has_src_layout: bool, idf_target: str | None,
        idf5: bool = True,
    ) -> dict | None:
        """What arduino-cli links for a precompiled library on this chip.

        The library specification's `precompiled` field: `true` is a mixed
        library (the archive is linked and the sources always compile), `full`
        replaces the sources with the archive when there is one for the board
        (and falls back to the sources when there is not). The archives live
        in the library's source dir under the board's build.mcu: `src/<mcu>/`
        for the recursive layout, `<lib>/<mcu>/` for the flat one.
        arduino-esp32's build.mcu is the chip name on every board, so it is
        the IDF target this build compiles for. (arduino-cli tries
        `<mcu>/<fpu>-<float-abi>` first when the compile flags carry -mfpu and
        -mfloat-abi; no ESP32 target's flags do.)

        From that folder arduino-cli links every lib*.a (`-L<folder> -l<name>`)
        and every other .a as an object, and adds the library's `ldflags`.
        Shared objects (.so) cannot go into a firmware image and are skipped.

        Returns None when there is nothing to link here (not precompiled, no
        target, or no folder for it: arduino-cli then builds the sources as it
        would any library's), else a dict with `archives` (Paths, sorted),
        `ldflags` (tokens) and `skip_sources`.

        Raises PrecompiledLibraryError for an archive built for the other
        generation of the core than this build's (`idf5`: ESP-IDF 5 with
        arduino-esp32 3.x, else 4.x with 2.x), or one carrying its own copies
        of the toolchain runtime's atomics: see _precompiled_archive_problem.
        """
        if not idf_target:
            return None
        props = self._parse_library_properties(lib_root)
        mode = props.get('precompiled', '')
        if mode not in ('true', 'full'):
            return None
        name = props.get('name') or lib_root.name
        folder = (lib_root / 'src' if has_src_layout else lib_root) / idf_target
        logger.info(f'[espidf] library "{name}" has been declared precompiled ({mode})')
        if not folder.is_dir():
            logger.info(
                f'[espidf] precompiled library in "{folder}" not found — '
                f'building "{name}" from its sources'
            )
            return None
        logger.info(f'[espidf] using precompiled library in "{folder}"')

        archives: list[Path] = []
        for entry in sorted(folder.iterdir()):
            if not entry.is_file() or entry.suffix not in ('.a', '.so'):
                continue
            if entry.suffix == '.so':
                logger.warning(
                    f'[espidf] "{name}": {entry.name} is a shared object — '
                    f'a firmware image links statically; skipped'
                )
                continue
            if not self._PRECOMPILED_SAFE_NAME.fullmatch(entry.name):
                logger.warning(
                    f'[espidf] "{name}": archive name {entry.name!r} cannot be '
                    f'written into the build files; skipped'
                )
                continue
            if not _is_real_archive(entry):
                label = ' '.join(p for p in (name, props.get('version', '')) if p)
                rel = entry.relative_to(lib_root).as_posix()
                summary = (
                    f'{label} cannot be used on {idf_target}: its precompiled archive {rel} '
                    f'is not a static library archive'
                )
                details = '\n'.join([
                    summary + '.',
                    '',
                    f'Library: {label} (precompiled={mode})',
                    f'Archive: {rel}',
                    'Why: the build links every archive of this folder, and the linker reads '
                    'whatever file is there. This one is a symbolic link, a thin archive or '
                    'not an archive at all (a text file is read as a linker script).',
                    'What to do: use a release of the library that ships real .a archives '
                    '(made by ar), or one that builds from its sources.',
                ])
                logger.warning(f'[espidf] {summary}')
                raise PrecompiledLibraryError(summary, details)
            archives.append(entry)

        for archive in archives:
            problem = _precompiled_archive_problem(_archive_facts(archive), idf5)
            if problem is None:
                continue
            clause, why = problem
            label = ' '.join(p for p in (name, props.get('version', '')) if p)
            rel = archive.relative_to(lib_root).as_posix()
            summary = f'{label} cannot be used on {idf_target}: its precompiled archive {rel} {clause}'
            details = '\n'.join([
                summary + '.',
                '',
                f'Library: {label} (precompiled={mode})',
                f'Archive: {rel}',
                *why,
                'What to do: use a release of the library built for this core '
                '(arduino-esp32 3.x on ESP-IDF 5), or one that builds from its sources.',
            ])
            logger.warning(f'[espidf] {summary}')
            raise PrecompiledLibraryError(summary, details)

        raw = props.get('ldflags', '')
        try:
            tokens = shlex.split(raw)
        except ValueError:
            tokens = raw.split()
        ldflags: list[str] = []
        for token in tokens:
            if self._PRECOMPILED_SAFE_FLAG.fullmatch(token):
                ldflags.append(token)
            else:
                logger.warning(
                    f'[espidf] "{name}": ldflags token {token!r} is not a plain '
                    f'linker flag; dropped'
                )
        return {
            'archives': archives,
            'ldflags': ldflags,
            'skip_sources': mode == 'full',
        }

    def _library_supports_esp32(self, lib_root: Path) -> bool:
        """True if the library may be used on the ESP32 platform.

        A missing/empty `architectures` field means "all architectures"
        (the Arduino default), so we allow it. Only libraries that
        explicitly enumerate architectures WITHOUT esp32/* are rejected —
        those are written for another platform and would not compile.

        "Does not exclude esp32" is not the same as "builds on esp32", though.
        A library that leaves architectures open (or says `*`) but includes an
        AVR libc header with no condition around it cannot compile here — the
        header does not exist in this toolchain. `evive` is one: its evive.h
        pulls <util/delay.h> unconditionally, and a same-named header dragged
        its whole tree into a user's ESP32 build (issue #352). A library that
        explicitly names esp32 is trusted as written.
        """
        arch = self._parse_library_properties(lib_root).get('architectures', '').strip()
        arches = {a.strip().lower() for a in arch.split(',') if a.strip()}
        if self._ESP32_LIB_ARCH in arches:
            return True
        # 'all' is a common non-spec synonym for '*' (e.g. LiquidCrystal_I2C
        # 2.0.0 declares architectures=all) — treating it as unknown skipped
        # the most popular I2C LCD library on every ESP32 build (issue #257).
        if arches and not ('*' in arches or 'all' in arches):
            return False
        return self._foreign_platform_include(lib_root) is None

    # AVR libc header namespaces. Not a list of headers to refuse: a header in
    # these is refused only if THIS toolchain cannot find it (see below).
    _FOREIGN_INCLUDE_PREFIXES: tuple[str, ...] = ('avr/', 'util/')
    _foreign_include_cache: dict = {}

    def _foreign_platform_include(self, lib_root: Path) -> str | None:
        """The first platform header this library includes UNCONDITIONALLY
        that the ESP32 build cannot provide — or None.

        Conditional includes are fine and common: `#ifdef __AVR__ #include
        <avr/pgmspace.h> #endif` is how a portable library looks. What rules a
        library out is an include no preprocessor condition protects, because
        that line runs on every platform. An include guard does not count as a
        condition (it wraps the whole header on every platform), so an
        `#ifndef X` followed by `#define X` is not counted.

        Whether a header "cannot be provided" is asked of the real include
        roots — the Arduino cores and the IDF components — not of a list, so a
        core that grows an avr/ compatibility header is honoured the day it
        ships one.
        """
        key = str(lib_root)
        if key in self._foreign_include_cache:
            return self._foreign_include_cache[key]
        found: str | None = None
        cores = [r for r in (getattr(self, 'arduino_path', ''),
                             getattr(self, 'arduino5_path', '')) if r]
        idfs = [r for r in (getattr(self, 'idf_path', ''),
                            getattr(self, 'idf5_path', '')) if r]

        def provided(header: str) -> bool:
            # Where an Arduino sketch's <...> can land: the core itself, and
            # the IDF components' public include dirs. One wildcard level
            # each — a recursive walk of the IDF per header would cost
            # seconds, and nothing lives deeper than this.
            for c in cores:
                if next(Path(c).glob(f'cores/*/{header}'), None):
                    return True
            for i in idfs:
                if next(Path(i).glob(f'components/*/include/{header}'), None):
                    return True
                # The C library's own headers: esp_libc since ESP-IDF 6, newlib before.
                if any((Path(i) / 'components' / c / 'platform_include' / header).exists()
                       for c in ('esp_libc', 'newlib')):
                    return True
            return False
        include_re = re.compile(r'^\s*#\s*include\s*<([^>]+)>')
        cond_open = re.compile(r'^\s*#\s*(if|ifdef|ifndef)\b')
        cond_close = re.compile(r'^\s*#\s*endif\b')
        guard_open = re.compile(r'^\s*#\s*ifndef\s+(\w+)')
        guard_def = re.compile(r'^\s*#\s*define\s+(\w+)')
        scanned = 0
        for path in sorted(lib_root.rglob('*')):
            if found or scanned > 400:
                break
            if path.suffix.lower() not in ('.h', '.hpp', '.c', '.cpp') or not path.is_file():
                continue
            if any(part in ('examples', 'extras', 'test', 'tests') for part in path.parts):
                continue
            scanned += 1
            try:
                lines = path.read_text(encoding='utf-8', errors='ignore').splitlines()
            except OSError:
                continue
            depth = 0
            guards = 0  # depths opened by an include guard, not a condition
            for i, line in enumerate(lines):
                g = guard_open.match(line)
                if g and i + 1 < len(lines):
                    d = guard_def.match(lines[i + 1])
                    if d and d.group(1) == g.group(1):
                        depth += 1
                        guards += 1
                        continue
                if cond_open.match(line):
                    depth += 1
                    continue
                if cond_close.match(line):
                    depth = max(0, depth - 1)
                    guards = min(guards, depth)
                    continue
                if depth - guards > 0:
                    continue
                m = include_re.match(line)
                if not m:
                    continue
                header = m.group(1).strip()
                if not header.startswith(self._FOREIGN_INCLUDE_PREFIXES):
                    continue
                if (lib_root / header).exists() or provided(header):
                    continue
                found = header
                break
        self._foreign_include_cache[key] = found
        return found

    @staticmethod
    def _norm_lib_name(name: str) -> str:
        """Normalise a library name for manifest matching: lowercased, only
        alphanumerics. So "Adafruit GFX Library", "Adafruit_GFX_Library" and
        "adafruitgfxlibrary" all compare equal — the Library Manager display
        name and the on-disk folder name differ only by separators/case.

        A manifest entry may carry an install/pin suffix after '@'
        ("M5GFX@0.2.26-df5ac6900fe7", "Lib@wokwi:hash"); only the base name
        identifies the library on disk, so the suffix is stripped before
        normalising — otherwise a pinned entry never matches its own folder
        and the compiler treats the lib as undeclared."""
        return ''.join(ch for ch in (name or '').split('@', 1)[0].lower() if ch.isalnum())

    def _library_in_manifest(self, lib_root: Path, allowed_norm: set[str]) -> bool:
        """True if this library is in the project's declared manifest.
        Matches on the on-disk folder name OR the library.properties `name=`
        (the Library Manager display name), both normalised."""
        if self._norm_lib_name(lib_root.name) in allowed_norm:
            return True
        props_name = self._parse_library_properties(lib_root).get('name', '')
        return bool(props_name) and self._norm_lib_name(props_name) in allowed_norm

    def _find_manifest_library_for_header(
        self, header: str, libs_dir: Path, allowed_norm: set[str]
    ) -> Path | None:
        """Like _find_library_for_header, but returns the source root of the
        first library that provides `header` AND is in the project manifest.
        Returns None when no DECLARED library provides the header — so a stray
        same-named lib in the shared dir is never picked up."""
        for lib_dir in sorted(libs_dir.iterdir()):
            if not lib_dir.is_dir():
                continue
            for src_root in (lib_dir, lib_dir / 'src'):
                if (src_root / header).exists() and self._library_in_manifest(
                    lib_dir, allowed_norm
                ):
                    return src_root
        return None

    # More missing headers than one failed build reports: gcc stops a file at
    # its first missing header and ninja stops at the first failed file (with
    # -j jobs in flight).
    _MAX_MISSING_HEADERS = 32

    @staticmethod
    def _missing_library_headers(result: dict) -> list[str]:
        """Extract the header filenames a failed compile reported as missing
        (`fatal error: X.h: No such file or directory`). De-duped, basename
        only, at most _MAX_MISSING_HEADERS. Used to decide whether a
        manifest-scoped failure is a missing-dependency case worth retrying
        with scan-all."""
        text = '\n'.join(
            str(result.get(k) or '') for k in ('error', 'stderr', 'stdout')
        )
        headers: list[str] = []
        for m in re.finditer(
            r'fatal error:\s*([A-Za-z0-9_./+-]+\.h(?:pp)?)\s*:\s*No such file',
            text,
        ):
            h = m.group(1).split('/')[-1]
            if h not in headers:
                headers.append(h)
                if len(headers) == ESPIDFCompiler._MAX_MISSING_HEADERS:
                    break
        return headers

    @staticmethod
    def _is_transient_build_failure(result: dict) -> bool:
        """True if a failed compile looks like infrastructure flakiness (cmake
        configure, ESP-IDF nested bootloader / managed-components, a missing
        generated sdkconfig.h, a failed CORE esp-idf object) rather than the
        user's sketch. Such failures hit occasionally on a cold variant build
        and clear on a retry — and are NEVER caused by user code, so retrying
        is safe."""
        if result.get('success'):
            return False
        text = (
            str(result.get('error') or '') + '\n'
            + str(result.get('stderr') or '') + '\n'
            + str(result.get('stdout') or '')
        ).lower()
        markers = (
            'managed_components_list.temp.cmake',
            'cmake configure failed',
            'sdkconfig.h: no such file',
            'ninja: error',
            'cmake error',
        )
        if any(m in text for m in markers):
            return True
        # The nested bootloader sub-build failing, matched on ninja's FAILED
        # line. A bare 'esp-idf/bootloader' substring is also part of every
        # app link command (libbootloader_support.a), so it classified every
        # link error as transient and built it twice (587 retries on
        # 2026-09-15, none of which could help). The leading blanks are read
        # within the line ([^\S\n]): a match exists exactly when one did
        # with \s*, which is all the bool() below reads.
        return bool(re.search(r'^[^\S\n]*failed:[^\n]*bootloader', text, re.M))

    def _libraries_for_missing_headers(
        self, headers: list[str], allowed: set[str]
    ) -> tuple[set[str], dict[str, dict]]:
        """Which libraries to add to a scope that could not find `headers` —
        one per header, chosen by authority — and why the others were not.

        This is what a scoped compile's retry widens by, instead of re-running
        the whole include graph against every library on the server. On a
        shared cache that "scan-all" sees libraries OTHER users installed, and
        it resolves by file name, first match wins: a user declaring LovyanGFX,
        TJpg_Decoder, WiFiManager and lvgl had a same-named header pull in the
        entire tree of `evive`, an AVR library someone else had installed, and
        the build died inside it (issue #352; the same shape as Hash.h ->
        stemihexapod before it, which was patched by adding the name to a
        list — a list only covers the names someone has already reported).

        Per header, in order of authority:
          1. a library a DECLARED library lists in its `depends=` — the author
             said so;
          2. a library whose name is the header's (TJpg_Decoder.h ->
             TJpg_Decoder);
          3. the only candidate left, if there is exactly one.
        Every candidate must also be able to build for ESP32. A header two
        unrelated libraries both provide, with nothing to tell them apart, is
        a question for the user, not a guess for the resolver.
        """
        report: dict[str, dict] = {
            h: {'chosen': None, 'rejected': [], 'ambiguous': []} for h in headers
        }
        chosen: set[str] = set()
        libs_dir = self._find_arduino_libraries_dir()
        if not libs_dir or not libs_dir.is_dir():
            return chosen, report
        allowed_norm = {self._norm_lib_name(a) for a in allowed}
        lib_dirs = [d for d in sorted(libs_dir.iterdir()) if d.is_dir()]

        declared_depends: set[str] = set()
        for lib_dir in lib_dirs:
            if self._library_in_manifest(lib_dir, allowed_norm):
                for dep in self._parse_library_properties(lib_dir).get('depends', '').split(','):
                    name = dep.split('(')[0].strip()
                    if name:
                        declared_depends.add(self._norm_lib_name(name))

        def names(lib_dir: Path) -> set[str]:
            props = self._parse_library_properties(lib_dir).get('name', '')
            return {self._norm_lib_name(lib_dir.name)} | (
                {self._norm_lib_name(props)} if props else set()
            )

        for h in headers:
            ok: list[tuple[str, Path]] = []
            for lib_dir in lib_dirs:
                if not any((root / h).exists() for root in (lib_dir, lib_dir / 'src')):
                    continue
                display = self._parse_library_properties(lib_dir).get('name') or lib_dir.name
                if self._library_supports_esp32(lib_dir):
                    ok.append((display, lib_dir))
                else:
                    bad = self._foreign_platform_include(lib_dir)
                    report[h]['rejected'].append((
                        display,
                        f'it includes <{bad}>, which does not exist for ESP32'
                        if bad else 'its library.properties excludes esp32',
                    ))
            stem = self._norm_lib_name(Path(h).stem)
            by_dep = [c for c in ok if names(c[1]) & declared_depends]
            by_name = [c for c in ok if stem in names(c[1])]
            pick = (by_dep[0] if len(by_dep) == 1 else
                    by_name[0] if len(by_name) == 1 else
                    ok[0] if len(ok) == 1 else None)
            if pick:
                report[h]['chosen'] = pick[0]
                chosen.add(pick[0])
            else:
                report[h]['ambiguous'] = [c[0] for c in ok]
        return chosen, report

    @staticmethod
    def _explain_missing_headers(result: dict, missing: list[str], why: dict) -> dict:
        """Put the real reason at the top of a failed scoped compile.

        The compiler's own line — `fatal error: Button.h: No such file` — is
        true but not actionable, and the alternative it used to show was worse:
        an error from inside a library the user never named. Say which header
        nothing in the project provides, and what the server has that almost
        does.
        """
        lines: list[str] = []
        text = str(result.get('stderr') or '')
        # A header written with a folder (<driver/mcpwm.h>) that no library
        # has is a header of ESP-IDF or of the core that this version does not
        # have, not a library to install: ESP-IDF's own hint, when it has one
        # (the build put it into stderr), says what took its place.
        hints = [l.strip() for l in text.splitlines() if l.startswith('HINT: ')]
        in_folder = {
            m.group(1).split('/')[-1]: m.group(1)
            for m in re.finditer(r'fatal error:\s*([A-Za-z0-9_.+-]+/[A-Za-z0-9_./+-]+\.h(?:pp)?)\s*:\s*No such file', text)
        }
        for h in missing:
            w = why.get(h) or {}
            if w.get('chosen'):
                continue  # it was added; whatever failed below is the story
            if h in in_folder and not w.get('rejected') and not w.get('ambiguous'):
                lines.append(
                    f'<{in_folder[h]}> does not exist in this version of ESP-IDF and the Arduino core'
                    + (', and no library of this project has it.' if not hints else ':')
                )
                continue
            line = f'<{h}>: none of the libraries in this project provides it.'
            if w.get('rejected'):
                line += ' Installed libraries that have one but cannot build for ESP32: ' + '; '.join(
                    f'{n} ({r})' for n, r in w['rejected']) + '.'
            if w.get('ambiguous'):
                line += ' Several libraries provide it (' + ', '.join(w['ambiguous']) + \
                        ') — add the one you mean to the project.'
            if not w.get('rejected') and not w.get('ambiguous'):
                line += ' No installed library provides it — install the one it belongs to.'
            lines.append(line)
        if lines:
            if in_folder and hints:
                lines += hints
            result['error'] = '\n'.join(lines) + '\n\n' + str(result.get('error') or '')
            result['missing_headers'] = list(missing)
        return result

    def _suggest_libraries_for_headers(self, headers: list[str]) -> dict:
        """For each missing header, the installed libraries that provide it
        (by Library Manager display name, else folder name). Returns
        {header: [candidate names]} so a manifest can be completed."""
        arduino_libs = self._find_arduino_libraries_dir()
        out: dict[str, list[str]] = {}
        if not arduino_libs or not arduino_libs.is_dir():
            return out
        for h in headers:
            cands: list[str] = []
            for lib_dir in sorted(arduino_libs.iterdir()):
                if not lib_dir.is_dir():
                    continue
                for src_root in (lib_dir, lib_dir / 'src'):
                    if (src_root / h).exists():
                        name = self._parse_library_properties(lib_dir).get('name') or lib_dir.name
                        if name not in cands:
                            cands.append(name)
                        break
            if cands:
                out[h] = cands
        return out

    def _resolve_library_components(
        self,
        ext_headers: list[str],
        arduino_libs: Path | None,
        esp32_libs: Path | None,
        arduino_comp_name: str,
        user_libs_dir: Path,
        allowed_libraries: set[str] | None = None,
        merged_libs: dict[str, str] | None = None,
        denied: set[str] | None = None,
        speculative_out: set[str] | None = None,
        idf_target: str | None = None,
        idf5: bool = True,
    ) -> tuple[list[str], dict[str, str]]:
        """
        BFS over ext_headers (and transitive includes) to discover all external
        Arduino libraries and merge them into a single 'user_libs_all' IDF component.

        `idf_target` (the chip this build is for) lets a precompiled library
        link the archive it ships for that chip, as arduino-cli does (see
        _precompiled_link). None links no archive. `idf5` says which core the
        build uses (ESP-IDF 5 + arduino-esp32 3.x, else 4.x + 2.x): an archive
        built for the other one raises PrecompiledLibraryError.

        `allowed_libraries` (P2 — project library manifest / scope): when not
        None, a USER-installed library (from arduino_libs) is merged only if its
        name is in this set. This makes the project's declared manifest the
        resolution SCOPE — the compiler never picks up an unrelated library from
        the shared dir (another user's install, or a same-named clash). When
        None (no manifest supplied) the behaviour is the legacy scan-all, so
        existing callers and un-migrated projects are unaffected. Core
        arduino-esp32 libs and bundled esp32_libs are always allowed (they are
        platform-provided, not user installs).

        Layout (see the _PER_LIB_ROOTS note at module scope): every library is
        copied into its OWN subtree of the component and exports exactly ONE
        include root — `<lib>/src`, or `<lib>` for the flat legacy layout, with
        `utility/` kept PRIVATE. That is arduino-cli's model, and the reason a
        library's private internals can no longer hijack another library's (or
        the core's, or ESP-IDF's) `#include`s. One component is deliberate: a
        component per library would swap this failure mode for REQUIRES-order
        shadowing plus IDF component-name collisions, and buys no caching that
        ccache does not already provide.

        Search priority per header:
          1. arduino_libs (user-installed via Library Manager) → merge into component
          2. esp32_libs   (bundled with arduino-esp32) → skip core libs (Wire, SPI, …);
             merge non-core libs (e.g. Adafruit libs shipped with arduino-esp32)
          3. not found → warning only

        Returns:
            component_names  — ['user_libs_all'] if any lib found, else []
            header_to_comp   — every resolved header → 'user_libs_all'
        """
        logger.info(f'[espidf] ext_headers detected: {ext_headers}')
        logger.info(f'[espidf] arduino_libs: {arduino_libs}')
        logger.info(f'[espidf] esp32_libs: {esp32_libs}')

        # P2 manifest scope: normalise the allowed set once (None = scan-all).
        # A manifest entry may carry a pin ("Lib@1.2.3", "Lib@wokwi:<hash>");
        # the name filter compares library names, so split the pin off here.
        allowed_norm: set[str] | None = (
            {self._norm_lib_name(a.split('@', 1)[0]) for a in allowed_libraries}
            if allowed_libraries is not None else None
        )
        if allowed_norm is not None:
            # `or set()` only narrows the Optional for type checkers —
            # allowed_norm being non-None implies allowed_libraries is too.
            logger.info(
                f'[espidf] library manifest scope active: '
                f'{sorted(allowed_libraries or set())}'
            )

        comp_dir = user_libs_dir / 'user_libs_all'
        comp_dir.mkdir(exist_ok=True)

        cpp_files: list[str] = []
        seen_names: set[str] = set()
        header_to_comp: dict[str, str] = {}
        found_any = False

        # Per-library bookkeeping for the Arduino-faithful layout
        # (see _PER_LIB_ROOTS):
        #   lib_include_roots — ONE component-relative include root per library,
        #                       in resolution order (arduino-cli's -I order).
        #   lib_priv_roots    — legacy-layout `utility/` dirs. PRIVATE so they
        #                       reach the library sources that need them without
        #                       entering the sketch's namespace, exactly as
        #                       arduino-cli scopes them to that library's units.
        #   root_header_owner — root header basename -> first library that
        #                       published it, for collision reporting.
        #   lib_prefix_by_name— library dir name -> unique sanitised subdir.
        lib_include_roots: list[str] = []
        lib_priv_roots: list[str] = []
        root_header_owner: dict[str, str] = {}
        lib_prefix_by_name: dict[str, str] = {}
        used_prefixes: set[str] = set()
        # Precompiled libraries (velxio/velxio-prod#87): what each one links
        # on this target (None = nothing, see _precompiled_link), and the
        # archives copied into the component for the CMakeLists, in
        # resolution order.
        precompiled_by_lib: dict[str, dict | None] = {}
        precompiled_links: list[dict] = []
        precompiled_dirs: set[str] = set()

        headers_to_resolve: list[str] = list(ext_headers)
        # Headers the SKETCH itself included. The config-header guard below
        # applies only to transitively-discovered ones: a direct include is an
        # explicit statement of intent and stays resolvable.
        direct_headers: set[str] = set(ext_headers)
        # Headers the SKETCH itself includes (vs transitive pulls found by
        # re-scanning copied library headers). The architecture guard is
        # advisory for these: the user explicitly asked for the library, and
        # many AVR-declared libs are pure Wire/SPI code that compiles fine on
        # ESP32 — skipping them produced a bare "No such file or directory"
        # (issue #257). Transitive pulls keep the HARD guard: that is the
        # path that dragged SAMD-only Adafruit_ZeroDMA into ESP32 builds.
        direct_headers: set[str] = set(ext_headers)
        resolved_headers: set[str] = set()

        while headers_to_resolve:
            header = headers_to_resolve.pop(0)
            if header in resolved_headers:
                continue
            resolved_headers.add(header)

            # Core-first. arduino-esp32 core headers (WiFi.h, Wire.h, SPI.h,
            # WebServer.h, HTTPClient.h, ...) are compiled into the
            # arduino-esp32 component. They must NEVER resolve to a user
            # library, even when an installed lib ships a same-named file
            # (e.g. WiFiEspAT/src/WiFi.h). Resolving to it would merge that
            # foreign library and break the build. Skip resolution entirely
            # and let the core provide the header.
            if header in self._core_provided_headers():
                logger.info(
                    f'[espidf] <{header}> is provided by the arduino-esp32 core '
                    f'— never resolving against user libraries'
                )
                continue

            # Build-configuration headers pulled in TRANSITIVELY. See
            # _is_project_config_header: resolving these against the shared
            # library dir drags in whatever unrelated library happens to
            # vendor a copy, and that library's sources then fail on their own
            # API in a build that never asked for them.
            if header not in direct_headers and self._is_project_config_header(header):
                logger.info(
                    f'[espidf] <{header}> is a build-config header pulled in '
                    f'transitively — not resolving it against user libraries'
                )
                continue

            # P2 manifest scope. When a manifest is supplied, resolve the header
            # to the DECLARED library that provides it — not the first-
            # alphabetical lib in the shared dir. Several installed libs may
            # ship the same header name (e.g. DHT118266, DHT_sensor_library,
            # servodht11 all have DHT.h); the legacy first-match would pick a
            # stray. The manifest both picks the right lib AND excludes
            # undeclared ones (another user's install, a clash). No manifest =
            # legacy first-match (unchanged).
            if not (arduino_libs and arduino_libs.is_dir()):
                src_root = None
            elif allowed_norm is not None:
                src_root = self._find_manifest_library_for_header(
                    header, arduino_libs, allowed_norm
                )
            else:
                src_root = self._find_library_for_header(header, arduino_libs)

            # Architecture guard. A user lib that resolves the header but
            # whose library.properties declares architectures= without
            # esp32/* is written for a different platform (AVR-only AT-modem
            # shims, etc.) and would not compile against ESP-IDF. Drop it.
            if src_root is not None:
                _lib_root = src_root.parent if src_root.name == 'src' else src_root
                if not self._library_supports_esp32(_lib_root):
                    if header in direct_headers:
                        logger.warning(
                            f'[espidf] <{header}> resolved to "{_lib_root.name}" whose '
                            f'library.properties architectures exclude esp32 — merging '
                            f'anyway because the sketch includes it directly (a real '
                            f'compile error beats "No such file")'
                        )
                    else:
                        logger.warning(
                            f'[espidf] <{header}> resolved to "{_lib_root.name}" but its '
                            f'library.properties architectures exclude esp32 — skipping '
                            f'(transitive pull, not included by the sketch)'
                        )
                        src_root = None

            # Tracks the "resolved to a core lib that's already compiled into
            # the arduino-esp32 component" case, so we don't fall through to
            # the scary "not found — build may fail" warning below for a
            # header that WAS found (just not as a mergeable user lib).
            is_core_provided = False

            if src_root is None and esp32_libs and esp32_libs.is_dir():
                esp32_root = self._find_library_for_header(header, esp32_libs)
                if esp32_root:
                    lib_name = esp32_root.parent.name if esp32_root.name == 'src' else esp32_root.name
                    if lib_name in self._CORE_ESP32_LIBS:
                        is_core_provided = True
                        logger.info(
                            f'[espidf] <{header}> provided by arduino-esp32 core '
                            f'("{lib_name}") — already compiled in, not merging'
                        )
                    else:
                        logger.info(f'[espidf] <{header}> found in esp32_libs as "{lib_name}", merging')
                        src_root = esp32_root

            if src_root:
                lib_dir_name = src_root.parent.name if src_root.name == 'src' else src_root.name
                if denied and lib_dir_name in denied:
                    # Quarantined by a previous attempt: this library's own
                    # sources are what failed the build, and nothing the sketch
                    # named asked for it. See _quarantine_from_error.
                    logger.warning(
                        f'[espidf] <{header}> resolves to quarantined '
                        f'"{lib_dir_name}" — not merging'
                    )
                    continue
                if speculative_out is not None and header not in direct_headers:
                    # Merged for a header the SKETCH never wrote. If the build
                    # dies inside such a library, dropping it is safe: no line
                    # of the user's code asked for it.
                    speculative_out.add(lib_dir_name)
                logger.info(f'[espidf] Merging "{lib_dir_name}" into user_libs_all for <{header}>')
                found_any = True
                header_to_comp[header] = 'user_libs_all'
                if merged_libs is not None:
                    # Report the DISPLAY name (library.properties name=, the
                    # one the Library Manager shows) so the frontend can
                    # auto-declare it in the project manifest. Cache folder
                    # names carry a @version-hash suffix — strip it.
                    _lib_root = src_root.parent if src_root.name == 'src' else src_root
                    _props_name = self._parse_library_properties(_lib_root).get('name', '')
                    merged_libs[header] = _props_name or lib_dir_name.split('@', 1)[0]

                # Preserve directory structure while merging libraries.
                # Skip non-buildable directories like examples, tests, docs.
                lib_root = src_root.parent if src_root.name == 'src' else src_root
                has_src_layout = (lib_root / 'src').is_dir()
                text_included = self._text_included_sources(lib_root)

                excluded_dirs = {
                    '.git', '.github', '.vscode', '__pycache__',
                    'docs', 'doc', 'example', 'examples', 'test', 'tests',
                    'ci', 'fuzz', 'fuzzing', 'benchmark', 'benchmarks',
                }
                # `extras/` is header-only in the merge: FastLED's unity build
                # (src/fl/build/extras+.cpp) does #include
                # "extras/_build.cpp.hpp", so dropping the whole dir breaks the
                # build with "No such file". Its opt-in shims are all
                # .cpp.hpp/.h fragments; copy those, but never compile a
                # .c/.cpp that happens to live there (extras/ traditionally
                # holds repo-only content).
                header_only_dirs = {'extras'}

                def _should_include(rel_path: Path) -> bool:
                    parts = rel_path.parts
                    # A dir named test/examples/docs/... at the REPO level is
                    # repo-only content: fully excluded. The same name NESTED
                    # inside src/ is library code — FastLED has src/fl/test/
                    # whose _build.cpp.hpp the unity build #includes — so
                    # nested matches are demoted to header-only (fragments
                    # copied, sources never compiled) instead of dropped.
                    if parts[0].lower() in excluded_dirs and len(parts) > 1:
                        return False
                    nested_junk = any(
                        p.lower() in excluded_dirs for p in parts[1:-1]
                    )
                    if not has_src_layout and nested_junk:
                        return False
                    if (rel_path.suffix.lower() in ('.c', '.cpp')
                            and (nested_junk
                                 or any(p.lower() in header_only_dirs
                                        for p in parts[:-1]))):
                        return False
                    # Copy compiled sources (.c/.cpp) AND every flavour of header
                    # or text-included fragment. `.inl`/`.inc`/`.ipp`/`.tcc` are
                    # `#include`d verbatim from a sibling source (e.g. M5Unified's
                    # `#include "BMI270_config.inl"`), so dropping them breaks the
                    # build with "No such file or directory" even though the file
                    # ships with the library.
                    if rel_path.suffix.lower() not in (
                        '.h', '.hpp', '.hh', '.hxx', '.c', '.cpp',
                        '.inl', '.inc', '.ipp', '.tcc',
                    ):
                        return False
                    if has_src_layout:
                        # A src/-layout library (Arduino 1.5+ recursive) compiles
                        # src/** and nothing else. Root-level HEADERS are still
                        # copied — harmless, and the root is not on -I anyway —
                        # but a root-level .c/.cpp is not part of the library.
                        # arduino-cli never builds it; we did, and FastLED ships
                        # a developer scratch file there (test_rmt.cpp) that pokes
                        # the ESP32-classic RMT register layout and does not
                        # compile on an S3. That single stray file failed the
                        # build even with FastLED as the ONLY merged library.
                        # Cache-wide this is 3 of 1232 libraries and all three
                        # are junk: fastled/test_rmt.cpp, onewirehub/main.cpp
                        # (a desktop smoke file), seeedarduinombedtls/mbedtls.c
                        # (whose entire content is "// Empty file").
                        if len(parts) == 1 and rel_path.suffix.lower() in ('.c', '.cpp'):
                            return False
                        return parts[0] == 'src' or len(parts) == 1
                    # Non-src-layout libs (Adafruit_GFX, etc.) keep auxiliary
                    # headers in subdirs like Fonts/ or gfxfont/. Anything not
                    # already excluded (docs/examples/tests handled above) is
                    # presumed to be buildable source.
                    return True

                # Destination subtree. Per-library roots keep each library in
                # its OWN directory, so two libraries shipping the same
                # relative path can no longer collapse into a single
                # silently-picked copy; legacy mode interleaves them under the
                # component root (first-resolved wins).
                first_copy = lib_dir_name not in lib_prefix_by_name
                if lib_dir_name not in precompiled_by_lib:
                    precompiled_by_lib[lib_dir_name] = self._precompiled_link(
                        lib_root, has_src_layout, idf_target, idf5=idf5,
                    )
                precompiled = precompiled_by_lib[lib_dir_name]
                # precompiled=full with an archive for this chip: arduino-cli
                # links the archive INSTEAD of compiling the sources.
                skip_sources = bool(precompiled and precompiled['skip_sources'])
                if _PER_LIB_ROOTS:
                    if first_copy:
                        _prefix = _sanitise_lib_dirname(lib_dir_name)
                        if _prefix in used_prefixes:
                            _n = 2
                            while f'{_prefix}_{_n}' in used_prefixes:
                                _n += 1
                            _prefix = f'{_prefix}_{_n}'
                        used_prefixes.add(_prefix)
                        lib_prefix_by_name[lib_dir_name] = _prefix
                    lib_prefix = lib_prefix_by_name[lib_dir_name]
                    dest_root = comp_dir / lib_prefix
                else:
                    lib_prefix = ''
                    lib_prefix_by_name.setdefault(lib_dir_name, '')
                    dest_root = comp_dir

                for f in lib_root.rglob('*'):
                    if not f.is_file():
                        continue
                    rel_path = f.relative_to(lib_root)
                    if not _should_include(rel_path):
                        continue
                    # velxio/velxio-prod#223 (defense in depth): this name and
                    # its folders are written into SRCS "..." / INCLUDE_DIRS
                    # "..." of the generated CMakeLists unescaped. Fail the
                    # build closed before a '"', '$', ';', backslash or control
                    # character becomes CMake syntax. The hosted product refuses
                    # such a library earlier; this protects a self-host.
                    _unsafe = _cmake_unsafe_name_part(rel_path)
                    if _unsafe is not None:
                        summary = (
                            f'"{lib_dir_name}" cannot be built: the file name '
                            f'{_unsafe!r} contains a character the build system reads as code'
                        )
                        raise PrecompiledLibraryError(summary, '\n'.join([
                            summary + '.',
                            '',
                            f'Library: {lib_dir_name}',
                            f'File: {rel_path.as_posix()}',
                            'A library file or folder name may use letters, digits, spaces, '
                            'dots, dashes, underscores and parentheses — not a quote, a '
                            'backslash, a dollar sign, a semicolon or a control character.',
                        ]))
                    # Track file by its COMPONENT-relative path: it preserves
                    # structure, and in legacy mode it is also the cross-library
                    # dedup key.
                    rel_key = str(rel_path).replace('\\', '/')
                    file_key = f'{lib_prefix}/{rel_key}' if lib_prefix else rel_key
                    if file_key not in seen_names:
                        dest = dest_root / rel_path
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy2(f, dest)
                        seen_names.add(file_key)
                    if f.suffix in ('.cpp', '.c') and file_key not in cpp_files:
                        if skip_sources:
                            continue
                        # A source the library #includes as text is a fragment,
                        # not a translation unit. Copy it (the includer needs
                        # the file on disk) but never hand it to the compiler.
                        rel_l = rel_key.lower()
                        if any(
                            rel_l == t or rel_l.endswith('/' + t)
                            for t in text_included
                        ):
                            logger.debug(
                                f'[espidf] "{lib_dir_name}": {rel_key} is text-included '
                                f'— copied, not compiled'
                            )
                            continue
                        cpp_files.append(file_key)

                if precompiled is not None and first_copy:
                    # The archives for this chip, copied next to the sources
                    # under a stable component-relative path (the CMakeLists
                    # must not change from one compile to the next, or a warm
                    # build dir reconfigures), one directory per library.
                    _pc_dir = '.precompiled/' + (
                        lib_prefix or _sanitise_lib_dirname(lib_dir_name)
                    )
                    if _pc_dir in precompiled_dirs:
                        _n = 2
                        while f'{_pc_dir}_{_n}' in precompiled_dirs:
                            _n += 1
                        _pc_dir = f'{_pc_dir}_{_n}'
                    precompiled_dirs.add(_pc_dir)
                    (comp_dir / _pc_dir).mkdir(parents=True, exist_ok=True)
                    for _archive in precompiled['archives']:
                        shutil.copy2(_archive, comp_dir / _pc_dir / _archive.name)
                    precompiled_links.append({
                        'lib': lib_dir_name,
                        'dir': _pc_dir,
                        'archives': [a.name for a in precompiled['archives']],
                        'ldflags': precompiled['ldflags'],
                    })

                if _PER_LIB_ROOTS and first_copy:
                    # arduino-cli's `SourceDir`: `<lib>/src` for the recursive
                    # layout, `<lib>` for the flat legacy one. Nothing else.
                    lib_include_roots.append(
                        f'{lib_prefix}/src' if has_src_layout else lib_prefix
                    )
                    if not has_src_layout and (lib_root / 'utility').is_dir():
                        lib_priv_roots.append(f'{lib_prefix}/utility')
                    # With one include root per library these root-level headers
                    # are the ONLY ones that can still shadow anything, so they
                    # must not be silent — the Arduino IDE reports the same
                    # thing as "Multiple libraries were found for X.h".
                    _src_dir = (lib_root / 'src') if has_src_layout else lib_root
                    try:
                        for _entry in sorted(_src_dir.iterdir()):
                            if not _entry.is_file():
                                continue
                            if _entry.suffix.lower() not in ('.h', '.hpp', '.hh', '.hxx'):
                                continue
                            _owner = root_header_owner.setdefault(_entry.name, lib_dir_name)
                            if _owner != lib_dir_name:
                                logger.warning(
                                    f'[espidf] header collision: <{_entry.name}> is '
                                    f'published by both "{_owner}" and '
                                    f'"{lib_dir_name}" — "{_owner}" wins (its '
                                    f'include root comes first)'
                                )
                            if _entry.name.lower() in self._SHADOW_STD_HEADERS:
                                logger.warning(
                                    f'[espidf] "{lib_dir_name}" publishes '
                                    f'{_entry.name} at its include root — that '
                                    f'shadows the toolchain/core header for every '
                                    f'library in this build'
                                )
                    except OSError:
                        pass

                # Scan newly copied headers for transitive includes.
                # Use rglob so libs with `src/` layout (e.g. GxEPD2, ArduinoJson)
                # are scanned recursively — otherwise their headers live under
                # `src/`/subdirs and we'd miss every transitive include. Scan
                # ALL header extensions (.h/.hpp/.hh/.hxx/.inc): C++ libs like
                # M5Unified put the transitive `#include <M5GFX.h>` in a .hpp,
                # so a `*.h`-only scan silently drops that dependency.
                # Per-library roots let this scan the library that was JUST
                # copied instead of re-walking every library merged so far —
                # same result (resolved_headers dedups), a fraction of the I/O.
                #
                # Support dirs (extras/, examples/, test/, docs/) are NOT part
                # of the compilation unit — their sources are already excluded
                # above (header_only_dirs / excluded_dirs). Their HEADERS were
                # still scanned, and that is how a build could acquire a
                # dependency nothing in it asked for: Adafruit_GC9A01A ships
                # extras/Adafruit_Arcada_FeatherM4.h, that file includes
                # <arcadatype.h>, and a plain ESP32-S3 sketch with two includes
                # ended up merging 26 libraries and failing inside Adafruit
                # Arcada, a SAMD-only library it never mentioned (2026-09).
                #
                # A handful of libraries DO reach into extras/ for real
                # (FirebaseJson's src/json/FirebaseJson.h, FastLED's unity
                # build), so support headers are held back rather than dropped
                # and released only when a compiled source actually includes a
                # path under one of those dirs.
                if self._SCAN_REACHABLE:
                    # Walk the library's include graph from its entry points.
                    # Resolve against the ORIGINAL tree (lib_root), not the
                    # copy: the copy is a filtered subset, and under the
                    # VELXIO_PER_LIB_ROOTS=0 hatch comp_dir interleaves every
                    # merged library, so "the file next to this one" would
                    # mean another library's file.
                    walked = self._walk_library_includes(
                        lib_root, has_src_layout, _should_include
                    )
                    new_ext = [h for h in walked if h not in resolved_headers]
                    headers_to_resolve.extend(new_ext)
                    logger.info(
                        f'[espidf] "{lib_dir_name}": include walk -> '
                        f'{len(walked)} external header(s), {len(new_ext)} new'
                    )
                    continue

                scan_root = dest_root if _PER_LIB_ROOTS else comp_dir
                deferred_support: list[str] = []
                for lib_file in scan_root.rglob('*'):
                    if lib_file.suffix.lower() not in ('.h', '.hpp', '.hh', '.hxx', '.inc'):
                        continue
                    try:
                        rel_parts = lib_file.relative_to(scan_root).parts[:-1]
                    except ValueError:
                        rel_parts = ()
                    in_support = any(
                        p.lower() in _SUPPORT_ONLY_DIRS for p in rel_parts
                    )
                    sink = deferred_support if in_support else headers_to_resolve
                    try:
                        lib_content = lib_file.read_text(encoding='utf-8', errors='ignore')
                        for th in self._detect_external_includes(lib_content):
                            if th not in resolved_headers:
                                sink.append(th)
                    except OSError:
                        pass
                if deferred_support:
                    if self._support_dirs_are_reachable(scan_root):
                        headers_to_resolve.extend(deferred_support)
                    else:
                        logger.info(
                            f'[espidf] "{lib_dir_name}": held back '
                            f'{len(deferred_support)} transitive include(s) found '
                            f'only under support dirs (extras/, examples/, ...) — '
                            f'no compiled source in the library reaches into them'
                        )
            elif is_core_provided or header in self._CORE_ESP32_HEADERS:
                # Resolved to an arduino-esp32 core lib, or a known core
                # header that lives inside the core (not a standalone lib
                # dir). Already compiled in — not a "build may fail" case.
                if header in self._CORE_ESP32_HEADERS:
                    logger.info(
                        f'[espidf] <{header}> is an arduino-esp32 core header — '
                        f'already compiled in, not merging'
                    )
            else:
                logger.warning(f'[espidf] Library for <{header}> not found — build may fail')

        if not found_any:
            return [], {}

        srcs_line = 'SRCS ' + ' '.join(f'"{f}"' for f in sorted(cpp_files)) if cpp_files else ''

        # Generate INCLUDE_DIRS from the directory structure of copied files.
        # Use PurePosixPath so paths stay forward-slashed on Windows — CMake
        # parses backslashes as string escapes (e.g. "src\bitmaps" → invalid \b).
        # Directories that ship a header shadowing a C/C++ standard header must
        # be kept OFF the global -I path (see `_SHADOW_STD_HEADERS`) — otherwise
        # a stray `#include <limits.h>` deep in FreeRTOS resolves to the
        # library's copy and breaks the build. The files stay copied so the
        # owning library's file-relative includes still resolve.
        priv_include_dirs_line = ''
        if _PER_LIB_ROOTS:
            # ONE include root per library, in resolution order. This is the
            # whole fix: a library's internals stay reachable by its own sources
            # through file-relative includes, and by nobody else. No denylist
            # needed for subdirectories because no subdirectory is ever exported.
            include_dirs_line = 'INCLUDE_DIRS ' + ' '.join(
                f'"{d}"' for d in ['.'] + lib_include_roots
            )
            if lib_priv_roots:
                priv_include_dirs_line = 'PRIV_INCLUDE_DIRS ' + ' '.join(
                    f'"{d}"' for d in lib_priv_roots
                )
            logger.info(
                f'[espidf] include roots ({len(lib_include_roots)} librar'
                f'{"y" if len(lib_include_roots) == 1 else "ies"}): '
                f'{lib_include_roots}'
                + (f' | private: {lib_priv_roots}' if lib_priv_roots else '')
            )
        else:
            # Legacy interleaved layout: every directory holding a copied file
            # is exported, minus the hand-maintained shadow denylist.
            shadow_dirs: set[str] = set()
            for file_key in seen_names:
                if PurePosixPath(file_key).name.lower() in self._SHADOW_STD_HEADERS:
                    parent = str(PurePosixPath(file_key).parent)
                    if parent and parent != '.':
                        shadow_dirs.add(parent)

            include_dirs: set[str] = {'.'}
            for file_key in seen_names:
                parent = str(PurePosixPath(file_key).parent)
                if parent and parent != '.' and parent not in shadow_dirs:
                    include_dirs.add(parent)

            if shadow_dirs:
                logger.info(
                    f'[espidf] kept {len(shadow_dirs)} dir(s) off -I to avoid '
                    f'shadowing standard headers: {sorted(shadow_dirs)}'
                )

            include_dirs_line = 'INCLUDE_DIRS ' + ' '.join(
                f'"{d}"' for d in sorted(include_dirs)
            )

        # LovyanGFX's Bus_EPD.cpp (e-paper bus, compiled unconditionally as part
        # of the M5GFX merge) includes <esp_lcd_panel_io.h>, which is provided by
        # the IDF `esp_lcd` component. Add it to REQUIRES so its headers land on
        # the include path. Guard on the component existing so builds on an IDF
        # without it (esp_lcd landed in IDF 4.4) are unaffected.
        extra_requires = ''
        if self.idf_path and os.path.isdir(
            os.path.join(self.idf_path, 'components', 'esp_lcd')
        ):
            extra_requires = ' esp_lcd'
        # Arduino libraries include IDF headers directly (<nvs.h>,
        # <esp_efuse.h>, <driver/...>, ...). Under IDF 4.4 those arrived
        # transitively through the arduino component's PUBLIC requires; the
        # arduino-esp32 3.x / IDF v5 pairing keeps most of its requires
        # PRIVATE, so the merged user-libs component died one missing header
        # at a time (nvs.h, then esp_efuse.h, ... — M5GFX/M5Unified touch
        # several). Require the standard set Arduino-facing libraries lean
        # on, guarded on existence so both IDF generations stay happy.
        # The tail of the list covers headers Arduino IDE exposes through the
        # core's global include path but a merged IDF component must REQUIRE
        # explicitly — FastLED 3.10 alone pulls <esp_http_server.h> (fl/net),
        # <esp_cache.h> (esp_mm), <esp_heap_caps.h> (heap), <esp_ota_ops.h>
        # (app_update), <esp_bt.h> (bt), <esp_psram.h>, and esp_hw_support /
        # esp_rom / log / esp_system headers from its RMT/I2S drivers. All
        # entries stay guarded on the component existing in the IDF tree.
        for _comp in ('nvs_flash', 'efuse', 'esp_timer', 'driver',
                      'spi_flash', 'esp_adc', 'esp_wifi', 'esp_event',
                      'esp_netif', 'esp_partition', 'esp_http_server',
                      'http_parser', 'esp_mm', 'esp_hw_support', 'heap',
                      'esp_system', 'esp_rom', 'log', 'app_update', 'bt',
                      'esp_psram', 'esp_pm',
                      # In ESP-IDF 6 `driver` holds the legacy I2C, touch and
                      # TWAI drivers only and passes none of the new ones on.
                      # Most still arrive through the core; these do not, and a
                      # library reached them until now (driver/pulse_cnt.h,
                      # driver/mcpwm_prelude.h, driver/sdmmc_host.h, ...).
                      'esp_driver_pcnt', 'esp_driver_mcpwm', 'esp_driver_sdmmc',
                      'esp_driver_sdspi', 'esp_driver_twai', 'esp_driver_ana_cmpr'):
            for _root in filter(None, (self.idf5_path, self.idf_path)):
                if os.path.isdir(os.path.join(_root, 'components', _comp)):
                    extra_requires += f' {_comp}'
                    break

        # LovyanGFX (the engine inside M5GFX) uses alloca()/memcpy_P/memcmp_P
        # without a prior declaration — its C utility files (lgfx_pngle.c, qoi …)
        # call the PROGMEM aliases but never include pgmspace.h, so the flat
        # IDF-component merge trips over an implicit declaration. Map them to
        # always-available equivalents (identical to pgmspace.h, so redefinition
        # is benign) so C++ graphics libs compile as a merged component.
        #
        # ONLY when this component actually compiles something. With no SRCS,
        # idf_component_register() builds an INTERFACE library, and PRIVATE (or
        # PUBLIC) on an INTERFACE target is a hard CMake error:
        #   target_compile_definitions may only set INTERFACE properties on
        #   INTERFACE targets
        # which killed the whole configure step before a single file was
        # compiled. That is the state a HEADER-ONLY library leaves us in —
        # ArduinoJson is the common one — and it is why installing it made every
        # ESP32 build fail while a library with its own .cpp (LiquidCrystal_I2C)
        # was fine. The definitions exist for this component's own C sources, so
        # with no sources there is nothing to define.
        defs_block = ''
        if cpp_files:
            defs_block = (
                '# PROGMEM aliases for library C sources that use them undeclared.\n'
                'target_compile_definitions(${COMPONENT_LIB} PRIVATE'
                ' alloca=__builtin_alloca memcpy_P=memcpy memcmp_P=memcmp)\n'
            )
            # ...and the "this project configures you the Arduino way" switches,
            # one per config header the sketch actually ships.
            _main_dir = Path(user_libs_dir).parent / 'main'
            _cfg_defs = [
                macro
                for header, macros in self._ARDUINO_CONFIG_WINS.items()
                for macro in macros
                if (_main_dir / header).is_file()
            ]
            if _cfg_defs:
                logger.info(
                    f'[espidf] project config headers present -> {_cfg_defs}'
                )
                defs_block += (
                    '# The project ships the library\'s own config header, so the\n'
                    '# library must read THAT and not the IDF Kconfig it can see\n'
                    '# from inside this component.\n'
                    'target_compile_definitions(${COMPONENT_LIB} PRIVATE '
                    + ' '.join(_cfg_defs)
                    + ')\n'
                )

        # The -Werror relaxations the main component gets, for the same reason
        # but stronger: these are LIBRARY sources the user cannot even edit.
        # M5Stack's own MahonyAHRS.cpp (the fast inverse square root reading a
        # float through a long*) fails under -Werror=uninitialized, which made
        # installing the vendor's library kill every build that used it. Same
        # INTERFACE-library caveat as defs_block: no sources, no options.
        warns_block = ''
        if cpp_files:
            warns_block = (
                '# User libraries must compile as they do in the Arduino IDE.\n'
                'target_compile_options(${COMPONENT_LIB} PRIVATE\n'
                '    -Wno-error=comment -Wno-error=parentheses -Wno-error=sign-compare\n'
                '    -Wno-error=narrowing -Wno-error=write-strings\n'
                '    -Wno-error=missing-field-initializers -Wno-error=reorder\n'
                '    -Wno-error=unused-variable -Wno-error=unused-but-set-variable\n'
                '    -Wno-error=format -Wno-error=format-overflow\n'
                '    -Wno-error=format-truncation -Wno-error=maybe-uninitialized\n'
                '    -Wno-error=misleading-indentation -Wno-error=unused-function\n'
                '    -Wno-error=char-subscripts -Wno-error=array-bounds\n'
                '    -Wno-error=uninitialized)\n'
            )

        # The sketch's own folder, PRIVATE to these sources.
        #
        # This is the rule that makes a user-configurable library work at all.
        # arduino-cli puts the sketch directory on the include path of every
        # translation unit it compiles, libraries included, and a whole class
        # of libraries is built on that: LVGL looks for the project's
        # `lv_conf.h`, TFT_eSPI for `User_Setup.h`, NimBLE for `nimconfig.h`.
        # The header lives next to the .ino and the LIBRARY includes it — and
        # the library's sources compile in HERE, not in main, so exporting only
        # each library's own root left them with no way to find it. LVGL then
        # fell down its fallback chain to the Kconfig defaults and died on
        # "LV_MEM_SIZE >= 2kB is required" (issue #352).
        #
        # Private, so the sketch folder reaches the library sources that ask
        # for it without entering the include path of the core or of anything
        # that merely depends on this component. Only when there is something
        # to compile: with no SRCS this registers an INTERFACE library, where
        # a PRIVATE include is a CMake error.
        if cpp_files:
            _sketch_dir = '"../../main"'
            priv_include_dirs_line = (
                f'{priv_include_dirs_line} {_sketch_dir}'
                if priv_include_dirs_line
                else f'PRIV_INCLUDE_DIRS {_sketch_dir}'
            )
        _priv_cmake_line = (
            f'    {priv_include_dirs_line}\n' if priv_include_dirs_line else ''
        )

        # Precompiled archives (velxio/velxio-prod#87), linked the way IDF
        # links its own blobs (esp_wifi, esp_phy): an imported library per
        # archive that REQUIRES what this component requires, so the core and
        # the IDF components the archive calls come after it on the link
        # line. With sources, it requires this component too, so a callback
        # one of the library's own sources defines resolves whatever the link
        # order. arduino-cli does not need that: it links inside
        # --start-group. Without sources, idf_component_register() made an
        # INTERFACE library, where only INTERFACE is accepted (and there is
        # nothing to call back into).
        precompiled_block = ''
        if precompiled_links:
            _link_kw = 'PUBLIC' if cpp_files else 'INTERFACE'
            _reqs = ' '.join(
                (['${COMPONENT_NAME}'] if cpp_files else [])
                + [arduino_comp_name] + extra_requires.split()
            )
            _lines = [
                '# Precompiled libraries (library.properties precompiled=true|full):',
                '# what each ships for this chip in src/<build.mcu>/, and its',
                '# ldflags, linked as arduino-cli links them.',
            ]
            _n = 0
            for _link in precompiled_links:
                for _name in _link['archives']:
                    _n += 1
                    _tgt = f'velxio_precompiled_{_n}'
                    _lines.append(
                        f'add_prebuilt_library({_tgt} '
                        f'"${{CMAKE_CURRENT_LIST_DIR}}/{_link["dir"]}/{_name}"'
                    )
                    _lines.append(f'    REQUIRES {_reqs})')
                    _lines.append(
                        f'target_link_libraries(${{COMPONENT_LIB}} {_link_kw} {_tgt})'
                    )
                if _link['ldflags']:
                    # arduino-cli passes -L<folder> with them, so an
                    # `ldflags=-l<name>` naming the library's archive resolves.
                    _lines.append(
                        'target_link_directories(${COMPONENT_LIB} INTERFACE '
                        f'"${{CMAKE_CURRENT_LIST_DIR}}/{_link["dir"]}")'
                    )
                    _lines.append(
                        'target_link_libraries(${COMPONENT_LIB} INTERFACE '
                        + ' '.join(f'"{_t}"' for _t in _link['ldflags'])
                        + ')'
                    )
            precompiled_block = '\n'.join(_lines) + '\n'
            logger.info(
                f'[espidf] precompiled archives linked for {idf_target}: '
                + ', '.join(
                    f'{_l["lib"]} -> {_l["archives"]}'
                    + (f' ldflags {_l["ldflags"]}' if _l['ldflags'] else '')
                    for _l in precompiled_links
                )
            )
        cmake_content = (
            '# Auto-generated by Velxio — user libraries as one IDF component.\n'
            '# Each library keeps its own subtree and exports exactly ONE include\n'
            '# root (<lib>/src, or <lib> for the flat legacy layout), matching\n'
            "# arduino-cli's resolution semantics. Library internals stay\n"
            '# reachable through file-relative includes and never enter another\n'
            "# library's — or the core's — include path.\n"
            'idf_component_register(\n'
            f'    {srcs_line}\n'
            f'    {include_dirs_line}\n'
            f'{_priv_cmake_line}'
            f'    REQUIRES {arduino_comp_name}{extra_requires}\n'
            ')\n'
            f'{defs_block}'
            f'{warns_block}'
            f'{precompiled_block}'
        )
        cmake_path = comp_dir / 'CMakeLists.txt'
        cmake_path.write_text(cmake_content, encoding='utf-8')
        # The component's CMakeLists.txt is a configure dependency. The tree
        # was wiped at prepare (a scan-all variant may resolve a different
        # library set per sketch, so stale files must never survive), but the
        # library files themselves come back through copy2 with their cache
        # mtimes, and this file is the only one ninja would see as new. Give
        # it back its previous mtime when the bytes did not change, so a warm
        # variant with libraries skips the configure like a bare one does.
        _restore_mtime_if_unchanged(
            cmake_path, comp_dir.parent.parent / _USERLIBS_CMAKE_STASH,
        )
        logger.info(
            f'[espidf] user_libs_all: {len(cpp_files)} source files, '
            f'{len(header_to_comp)} resolved headers'
        )
        return ['user_libs_all'], header_to_comp

    # Platform macros we can decide with certainty when scanning a source
    # for #include directives. Everything NOT listed here is unknown, and an
    # expression mentioning an unknown identifier is treated as LIVE — the
    # scanner must never hide a header the compiler will really need.
    _PP_TRUE = frozenset({
        'ESP32', 'ESP_PLATFORM', 'ARDUINO_ARCH_ESP32',
    })
    _PP_FALSE = frozenset({
        'ESP8266', 'ARDUINO_ARCH_ESP8266', '__AVR__', 'ARDUINO_ARCH_AVR',
        'ARDUINO_ARCH_SAMD', 'ARDUINO_ARCH_SAM', 'ARDUINO_ARCH_STM32',
        'ARDUINO_ARCH_RENESAS', 'ARDUINO_ARCH_RP2040', 'ARDUINO_ARCH_MBED',
        'TARGET_RP2040', 'TARGET_RP2350', 'PICO_RP2040', 'PICO_RP2350',
        'CORE_TEENSY', '__MBED__', '__SAMD51__', '__SAM3X8E__',
        'ARDUINO_ARCH_NRF52', 'NRF52', 'TARGET_ESP8266',
        # arduino-esp32 defines USE_TINYUSB only for the TinyUSB CDC mode
        # (ARDUINO_USB_MODE=0). We hardcode ARDUINO_USB_MODE=1 (hardware CDC)
        # on every board, so it is never defined here. Adafruit_NeoPixel.h
        # guards `#include <Adafruit_TinyUSB.h>` on it, which is how a plain
        # NeoPixel sketch merged a library that cannot build in this image.
        'USE_TINYUSB',
    })
    # A has_include INVOCATION is a library-availability PROBE, not a
    # dependency: `#if __has_include(<X.h>)` asks "did the user install X?".
    # Answering "yes" by merging X makes the probe true for the real
    # compiler — we manufacture our own premise, and drag in the library and
    # every one of its sources. During the scan the answer is 0.
    #
    # The open paren is REQUIRED. `#if defined __has_include` (GxEPD2) and
    # `#ifdef __has_include` (lvgl) test whether the compiler SUPPORTS the
    # operator; those must stay live. 27 cached libraries use that form.
    # The `\w*` prefix catches vendor wrappers spelled differently, such as
    # FastLED's `FL_HAS_INCLUDE(x)` -> `__has_include(x)`.
    _PP_HAS_INCLUDE_RE = re.compile(r'\b\w*has_include\s*\(', re.IGNORECASE)
    _PP_IDENT_RE = re.compile(r'[A-Za-z_][A-Za-z_0-9]*')
    # Block comments are dropped by _drop_block_comments, in one reading.
    _PP_COMMENT_LINE_RE = re.compile(r'//[^\n]*')

    @classmethod
    def _pp_strip_has_include(cls, expr: str) -> str:
        """Replace every `has_include(...)` invocation with the literal 0.

        Substitution, NOT "the condition mentions has_include so it is dead":
        ESPAsyncWebServer.h:9 is
        `#if !defined(HOST) || __has_include(<lwip/tcpbase.h>)`, and killing
        that branch kills the whole header. Substituting gives
        `!defined(HOST) || 0`, which stays live. Correct either way.
        """
        out: list[str] = []
        i = 0
        while True:
            m = cls._PP_HAS_INCLUDE_RE.search(expr, i)
            if not m:
                out.append(expr[i:])
                break
            out.append(expr[i:m.start()])
            depth = 1
            j = m.end()
            while j < len(expr) and depth:
                if expr[j] == '(':
                    depth += 1
                elif expr[j] == ')':
                    depth -= 1
                j += 1
            if depth:           # unbalanced — leave the text alone
                out.append(expr[m.start():])
                break
            out.append('0')
            i = j
        return ''.join(out)

    def _pp_branch_is_live(self, expr: str) -> bool:
        """Best-effort evaluation of a #if / #elif condition.

        Returns False ONLY when every identifier in the expression is a
        platform macro we know is undefined on ESP32 (so the branch is
        provably dead here). Anything else — unknown macros, arithmetic,
        version checks — is reported LIVE. Being wrong in the LIVE
        direction only costs us the old behaviour; being wrong the other
        way would hide a genuinely needed library.
        """
        expr = self._pp_strip_has_include(expr)
        # Read the condition as a top-level OR of AND-terms; it is dead only
        # when EVERY term is false. This split is what lets
        # `!defined(HOST) || 0` stay live (one live term is enough) while
        # `FL_HAS_INCLUDE(<X>) && defined(ESP32)` dies (one false conjunct
        # sinks the term, whatever else it says).
        for term in expr.split('||'):
            # A conjunct that is EXACTLY the substituted 0 makes the term
            # false. Compared literally after stripping parens so `!0` — a
            # negated probe, which is TRUE — never matches.
            if any(c.strip().strip('()').strip() == '0' for c in term.split('&&')):
                continue
            idents = [
                i for i in self._PP_IDENT_RE.findall(term)
                if i not in ('defined', 'ifdef', 'ifndef')
            ]
            if not idents:
                return True                   # arithmetic/unknown -> live
            if any(i in self._PP_TRUE for i in idents):
                return True
            if not all(i in self._PP_FALSE for i in idents):
                return True                   # something unrecognised -> live
        return False

    def _pp_branch_is_provably_true(self, expr: str) -> bool:
        """True only when EVERY identifier is a macro known-true on ESP32 —
        the only case where the #elif/#else siblings are provably dead.

        This must stay distinct from _pp_branch_is_live: an UNKNOWN condition
        is treated as live for scanning, but it must NOT mark the branch
        chain as taken. GxEPD2 guards its GFX base class as
        `#if ENABLE_GxEPD2_GFX ... #elif ... #else #include <Adafruit_GFX.h>`
        with ENABLE_GxEPD2_GFX defaulting to 0 — treating the unknown #if as
        taken pruned the #else, silently dropped the Adafruit_GFX dependency
        and broke every GxEPD2 e-paper example (found by the gallery compile
        smoke, 2026-08-15).

        A has_include probe is never provably true either, which is what keeps
        FastLED's `#else` fallback (clockless_fake.hpp) scanned."""
        expr = self._pp_strip_has_include(expr)
        idents = [
            i for i in self._PP_IDENT_RE.findall(expr)
            if i not in ('defined', 'ifdef', 'ifndef')
        ]
        return bool(idents) and all(i in self._PP_TRUE for i in idents)

    @staticmethod
    def _support_dirs_are_reachable(scan_root: Path) -> bool:
        """True when a COMPILED file in this library includes a path under a
        support dir (extras/, examples/, ...).

        Only then may headers that live exclusively in those dirs contribute
        transitive dependencies to the build. Rare: 33 of the 1232 cached
        libraries ship headers there at all, and only a few of those (the
        Firebase family, FastLED) actually reach into them.
        """
        for f in scan_root.rglob('*'):
            if f.suffix.lower() not in ('.h', '.hpp', '.hh', '.hxx', '.inc', '.c', '.cpp'):
                continue
            try:
                parts = f.relative_to(scan_root).parts[:-1]
            except ValueError:
                parts = ()
            if any(p.lower() in _SUPPORT_ONLY_DIRS for p in parts):
                continue
            try:
                if _SUPPORT_INCLUDE_RE.search(f.read_text(encoding='utf-8', errors='ignore')):
                    return True
            except OSError:
                continue
        return False

    # A wrong guess can cascade: dropping one speculative library reveals the
    # next. Bounded because each round costs a build — though only on a build
    # that is red without it, and ccache makes the rebuilds incremental.
    _MAX_QUARANTINE_ROUNDS = int(os.environ.get('VELXIO_MAX_QUARANTINE_ROUNDS', '3'))

    # Rollback hatch, mirroring _PER_LIB_ROOTS. Off = the legacy scan that
    # reads every header in the library in isolation.
    _SCAN_REACHABLE = os.environ.get('VELXIO_LIB_SCAN_REACHABLE', '1') not in (
        '0', 'false', 'False', ''
    )

    def _walk_library_includes(
        self, lib_root: Path, has_src_layout: bool, is_source: 'Callable[[Path], bool]'
    ) -> list[str]:
        """External headers a library really needs, by walking its include graph.

        The old scan rglob'd every header in the library and read each one in
        ISOLATION. That charges the build for dependencies of files the
        compiler never opens, and — worse — it cannot see a guard that lives
        one file up. FastLED is the case that forced this:

            src/platforms/adafruit/clockless.cpp.hpp:7
                #if FL_HAS_INCLUDE(<Adafruit_NeoPixel.h>)
                #include "platforms/adafruit/clockless_real.hpp"
            src/platforms/adafruit/clockless_real.hpp:10
                #include <Adafruit_NeoPixel.h>          <- no guard here

        clockless_real.hpp is only reachable from inside that probe, but read
        standalone it looks like an unconditional dependency. An eight-LED
        blink merged fifteen libraries and died inside Adafruit TinyUSB.

        ENTRY POINTS are the compiled sources UNION every header directly at
        the library's include root. The header half is load-bearing, not
        decoration: entering only from sources reaches nothing at all in a
        header-only library (ArduinoJson has no .cpp) and loses
        <Adafruit_GFX.h> from GxEPD2, which is precisely the regression this
        file records for 2026-08-15.

        INTERNAL RESOLUTION mirrors what GCC does under the one-root-per-
        library -I layout (_PER_LIB_ROOTS):
          1. quoted form only: the includer's own directory, which always
             wins for "..." whatever -I says;
          2. either form: the library's single exported include root;
          3. flat layout only: utility/, the other root such libraries get.
        A spec that resolves inside the library contributes NOTHING external:
        it is the library's own file, not a dependency. That is the
        generalised form of "a library's own header is not external", which
        is how FastLED's `#include "lib8tion.h"` used to resolve to UncleRus
        (an unrelated sensor bundle scoring higher on architectures=esp32).
        """
        include_root = lib_root / 'src' if has_src_layout else lib_root
        extra_roots = [] if has_src_layout else [lib_root / 'utility']

        def resolve_internal(from_file: Path, spec: str, quoted: bool) -> Path | None:
            cands = []
            if quoted:
                cands.append(from_file.parent / spec)
            cands.append(include_root / spec)
            cands.extend(r / spec for r in extra_roots)
            for c in cands:
                try:
                    # lvgl writes `../../../../src/...` chains that, unnormalised,
                    # grow until the OS refuses the name (ENAMETOOLONG).
                    real = Path(os.path.normpath(str(c)))
                    real.relative_to(lib_root)      # never escape the library
                    if real.is_file():
                        return real
                except (ValueError, OSError):
                    continue
            return None

        entries: list[Path] = []
        for f in lib_root.rglob('*'):
            if not f.is_file():
                continue
            try:
                rel = f.relative_to(lib_root)
            except ValueError:
                continue
            if not is_source(rel):
                continue
            if f.suffix.lower() in ('.c', '.cpp'):
                entries.append(f)
        if include_root.is_dir():
            for f in include_root.iterdir():
                if f.is_file() and f.suffix.lower() in (
                    '.h', '.hpp', '.hh', '.hxx', '.inc', '.inl', '.ipp', '.tcc'
                ):
                    entries.append(f)

        external: list[str] = []
        seen_ext: set[str] = set()
        visited: set[Path] = set()
        queue = list(dict.fromkeys(entries))
        while queue:
            cur = queue.pop()
            if cur in visited:
                continue
            visited.add(cur)
            try:
                code = cur.read_text(encoding='utf-8', errors='ignore')
            except OSError:
                continue
            for spec, quoted in self._iter_live_includes(code):
                target = resolve_internal(cur, spec, quoted)
                if target is not None:
                    if target not in visited:
                        queue.append(target)
                    continue
                name = self._external_header_name(spec)
                if name and name not in seen_ext:
                    seen_ext.add(name)
                    external.append(name)
        return external

    @staticmethod
    def _quarantine_from_error(result: dict, speculative: set[str]) -> list[str]:
        """Speculatively-merged libraries the build actually died inside.

        Reads only DIAGNOSTIC lines — `...: error:` / `fatal error:` — for a
        path under `user_libs/user_libs_all/<libdir>/`. Scanning the whole
        output would be wrong: the failing compiler command line is echoed
        into it, and every merged library appears there as a `-I` flag, so a
        blob-wide match would quarantine the entire build including the
        library the sketch actually asked for.

        Returns the ones that were resolver guesses (merged for a header the
        sketch never wrote). An error in the sketch, in the core, or in a
        library the user named yields an empty list — those are real errors
        and must surface untouched.
        """
        if not speculative:
            return []
        blob = '\n'.join(
            str(result.get(k) or '') for k in ('error', 'stderr', 'stdout')
        )
        if not blob.strip():
            return []
        found: list[str] = []
        for line in blob.splitlines():
            if 'error:' not in line:
                continue
            for m in re.finditer(r'user_libs_all/([^/\s:]+)/', line):
                name = m.group(1)
                if name in speculative and name not in found:
                    found.append(name)
        return found

    _TEXT_INCLUDED_SRC_RE = re.compile(
        r'#\s*include\s*[<"]([^">]+\.(?:c|cpp))[">]', re.IGNORECASE
    )

    @classmethod
    def _text_included_sources(cls, lib_root: Path) -> set[str]:
        """Source files this library #includes as TEXT, as lowercase suffixes
        of their path ("extensions/smooth_font.cpp", "smooth_font.cpp").

        Such a file is NOT a translation unit and must never be compiled on
        its own. TFT_eSPI.cpp ends with `#include "Extensions/Smooth_font.cpp"`
        and that file opens with `void TFT_eSPI::loadFont(...)` — no includes,
        no class declaration. Compiled standalone it dies with
        "'TFT_eSPI' has not been declared", which is how the most popular
        display library on the site was red on the S3.

        Evidence-based rather than a layout rule: MySensors keeps REAL sources
        in core/ and text-includes them too, so "only the root and utility/"
        would have been both too blunt and, for MySensors, accidentally right
        for the wrong reason. 41 of the 1232 cached libraries do this, over
        407 references.
        """
        out: set[str] = set()
        for f in lib_root.rglob('*'):
            if not f.is_file() or f.suffix.lower() not in (
                '.h', '.hpp', '.hh', '.hxx', '.c', '.cpp', '.inc', '.inl'
            ):
                continue
            try:
                text = f.read_text(encoding='utf-8', errors='ignore')
            except OSError:
                continue
            for m in cls._TEXT_INCLUDED_SRC_RE.finditer(text):
                out.add(m.group(1).replace('\\', '/').lower())
        return out

    def _pp_chain_has_true_arm(self, lines: list[str]) -> dict[int, bool]:
        """Map each chain (keyed by the line index of its `#if`) to whether any
        of its arms is provably true for this target. See the call site."""
        result: dict[int, bool] = {}
        pending: list[list] = []          # [if_line, has_true]
        for idx, raw in enumerate(lines):
            if '#' not in raw:
                continue  # not a directive (the common line, skipped cheaply)
            line = raw.strip()
            if not line.startswith('#'):
                continue
            dtv = line[1:].lstrip()
            if dtv.startswith(('ifdef', 'ifndef', 'if ', 'if(')):
                if dtv.startswith('ifdef'):
                    t = self._pp_branch_is_provably_true(dtv[5:])
                elif dtv.startswith('ifndef'):
                    ids = self._PP_IDENT_RE.findall(dtv[6:])
                    t = bool(ids) and all(i in self._PP_FALSE for i in ids)
                else:
                    t = self._pp_branch_is_provably_true(dtv[2:])
                pending.append([idx, t])
            elif dtv.startswith('elif'):
                if pending:
                    pending[-1][1] = (
                        pending[-1][1] or self._pp_branch_is_provably_true(dtv[4:])
                    )
            elif dtv.startswith('endif'):
                if pending:
                    rec = pending.pop()
                    result[rec[0]] = rec[1]
        for rec in pending:               # unterminated chain (truncated file)
            result[rec[0]] = rec[1]
        return result

    def _iter_live_includes(self, code: str) -> list[tuple[str, bool]]:
        """Every `#include` in a branch that is not provably dead on ESP32,
        as (spec, quoted). Verbatim spec: slashes kept, nothing filtered.

        Split out of _detect_external_includes so the reachability walk can
        FOLLOW internal edges. That scanner drops any spec containing '/'
        (they are esp-idf internals as far as it cares), but a library's own
        `#include "platforms/adafruit/clockless_real.hpp"` is exactly how the
        walk gets from one of its files to the next.
        """
        return self._detect_external_includes(code, _raw=True)  # type: ignore[return-value]

    def _detect_external_includes(
        self, code: str, own_files: set[str] | None = None, _raw: bool = False
    ) -> list[str]:
        """Library header names an ESP32 build could really need.

        BOTH include forms count. Arduino treats `#include "Lib.h"` and
        `#include <Lib.h>` alike for libraries, and vendors' own examples lean
        on the quoted form — M5Stack ships `#include "M5Cardputer.h"` in theirs.
        Only scanning the angled form meant such a sketch never reached the
        library resolver at all and died on `fatal error: M5Cardputer.h: No
        such file`, while the very same sketch with angle brackets built fine.
        `own_files` are the sketch's own file names; a quoted include naming one
        of them is a project-local header, not a library.

        Preprocessor-aware: includes that only exist inside a branch which
        is provably dead on ESP32 are skipped. Without this, the scanner
        reported headers the compiler never sees, and each one was resolved
        against the ~1000 installed libraries — dragging an unrelated
        library (and ALL of its sources) into user_libs_all.

        The canonical break, reported 2026-08-03: ESPAsyncWebServer has
        `#if defined(ESP8266) ... #include <Hash.h> ... #endif`. Hash.h was
        resolved to stemi-hexapod's src/Hash.h (a hexapod-robot library),
        whose Serial.cpp / Server.cpp / BluetoothLowEnergy.cpp then failed
        on their own missing includes, breaking every ESP32 build in that
        project with errors naming libraries the user never installed.
        """
        # Comments first: a commented-out include is not an include.
        code = _drop_block_comments(code)
        code = self._PP_COMMENT_LINE_RE.sub(' ', code)

        lines = code.splitlines()
        # PRE-PASS: for each #if/#elif/#else chain, does ANY arm evaluate
        # provably true for this target? Platform dispatch is written as one
        # long chain and the arm we take is rarely the first:
        #
        #   #if defined(FL_IS_ARM_LPC)      <- unknown, scanned live today
        #   #elif defined(NRF51)            <- unknown, scanned live today
        #   ... eight more foreign platforms ...
        #   #elif defined(ESP32)            <- PROVABLY TRUE: the one we take
        #
        # A single forward pass can only prune arms AFTER a taken one, so
        # FastLED's whole ARM tree was walked and `<FreeRTOS.h>` (an ARM RTOS
        # port header) resolved to esp32blearduino, whose src/FreeRTOS.h then
        # failed to compile. Knowing the chain has a true arm lets the arms
        # BEFORE it be pruned too — exactly one arm of a chain is ever taken,
        # and we know which.
        chain_true = self._pp_chain_has_true_arm(lines)

        headers: list[str] = []
        own = own_files or set()
        # (this_branch_live, any_branch_taken_yet, chain id = line of its #if)
        stack: list[tuple[bool, bool, int]] = []
        # How many entries of `stack` are dead branches: a line is skipped
        # while any is (kept as a count, not read off the stack for every line).
        dead = 0
        for _ln, raw in enumerate(lines):
            if '#' not in raw:
                continue  # neither a directive nor an #include
            line = raw.strip()
            if line.startswith('#'):
                dtv = line[1:].lstrip()
                if dtv.startswith(('ifdef', 'ifndef', 'if ', 'if(')):
                    # `taken` gates whether LATER #elif/#else arms are dead.
                    # It must be set only by PROVABLY-true conditions: an
                    # unknown #if is scanned as live, but its #else must stay
                    # live too — the real compiler may well take it (the
                    # GxEPD2 ENABLE_GxEPD2_GFX default-0 pattern).
                    if dtv.startswith('ifdef'):
                        live = self._pp_branch_is_live(dtv[5:])
                        taken = self._pp_branch_is_provably_true(dtv[5:])
                    elif dtv.startswith('ifndef'):
                        # #ifndef X is live unless X is known-defined here,
                        # and provably TRUE when X is known-undefined.
                        idents = self._PP_IDENT_RE.findall(dtv[6:])
                        live = not any(i in self._PP_TRUE for i in idents)
                        taken = bool(idents) and all(i in self._PP_FALSE for i in idents)
                    else:
                        live = self._pp_branch_is_live(dtv[2:])
                        taken = self._pp_branch_is_provably_true(dtv[2:])
                    # Some LATER arm of this chain is the one we take.
                    if chain_true.get(_ln) and not taken:
                        live = False
                    stack.append((live, taken, _ln))
                    dead += not live
                    continue
                if dtv.startswith('elif'):
                    if stack:
                        _cur, taken, cid = stack[-1]
                        arm_true = self._pp_branch_is_provably_true(dtv[4:])
                        live = (not taken) and self._pp_branch_is_live(dtv[4:])
                        if chain_true.get(cid) and not arm_true:
                            live = False
                        dead += (not live) - (not _cur)
                        stack[-1] = (live, taken or arm_true, cid)
                    continue
                if dtv.startswith('else'):
                    if stack:
                        _cur, taken, cid = stack[-1]
                        # A chain with a provably-true arm never reaches its
                        # #else, whether or not that arm came first.
                        live = (not taken) and not chain_true.get(cid)
                        dead += (not live) - (not _cur)
                        stack[-1] = (live, True, cid)
                    continue
                if dtv.startswith('endif'):
                    if stack:
                        dead -= not stack.pop()[0]
                    continue
            if dead:
                continue  # inside a branch that is dead on ESP32
            found = _first_include(line)
            if not found:
                continue
            h, quoted = found
            if _raw:
                # The walk wants the spec exactly as written, plus its form.
                headers.append((h, quoted))
                continue
            if h in own:
                continue
            if h in self._BUILTIN_HEADERS:
                continue
            # Skip paths with / (esp-idf internal headers like freertos/FreeRTOS.h)
            if '/' in h:
                continue
            # Skip headers that look like esp-idf internal (prefix pattern)
            if re.match(r'^(esp_|driver/|soc/|hal/|nvs|rom/)', h):
                continue
            headers.append(h)
        return headers

    def _external_header_name(self, spec: str) -> str | None:
        """The library header a spec names, or None when it is not one.

        The same filters _detect_external_includes applies at the end of its
        scan, factored out so the walk can apply them only to the specs that
        did NOT resolve inside the library.
        """
        if spec in self._BUILTIN_HEADERS:
            return None
        if '/' in spec:
            return None
        if re.match(r'^(esp_|driver/|soc/|hal/|nvs|rom/)', spec):
            return None
        return spec

    def _find_library_for_header(self, header: str, libs_dir: Path) -> Path | None:
        """
        Search libs_dir for a library that provides `header`, preferring the
        best-named candidate instead of the first alphabetical one.

        First-alphabetical was how <Servo.h> (6 providers in the live cache)
        could resolve to a random lib that merely ships a same-named file,
        and how generic headers landed on unrelated libraries. Scoring:

          +100  normalized library name == normalized header stem
                ("Servo.h" -> the lib actually named Servo/ESP32Servo...)
           +40  library.properties architectures lists esp32 explicitly
                (purpose-built beats a wildcard/absent declaration)
           +20  library name CONTAINS the header stem, minus a length
                penalty so "servo" outranks "simpleservoesp32"

        Alphabetical remains the final tie-break so resolution stays
        deterministic. Libraries with score 0 still resolve (legacy
        behaviour) — this only changes WHICH provider wins when several
        exist.
        """
        stem = self._norm_lib_name(Path(header).stem)
        best: tuple[float, str, Path] | None = None
        for lib_dir in sorted(libs_dir.iterdir()):
            if not lib_dir.is_dir():
                continue
            src_root = None
            for cand in (lib_dir, lib_dir / 'src'):
                if (cand / header).exists():
                    src_root = cand
                    break
            if src_root is None:
                continue
            # Folder names in the shared cache look like "esp32servo@3.2.1-<hash>"
            # — strip the version suffix before comparing.
            folder = lib_dir.name.split('@', 1)[0]
            props = self._parse_library_properties(lib_dir)
            names = {self._norm_lib_name(folder)}
            if props.get('name'):
                names.add(self._norm_lib_name(props['name']))
            score = 0.0
            if stem and stem in names:
                score += 100
            arch = {a.strip().lower() for a in props.get('architectures', '').split(',') if a.strip()}
            if self._ESP32_LIB_ARCH in arch:
                score += 40
            if stem and score < 100 and any(stem in n for n in names if n):
                shortest = min((len(n) for n in names if stem in n), default=0)
                score += max(5.0, 20.0 - (shortest - len(stem)) * 0.5)
            if best is None or score > best[0]:
                best = (score, lib_dir.name, src_root)
        return best[2] if best else None

    def _create_idf_component(
        self,
        header: str,
        src_root: Path,
        user_libs_dir: Path,
        arduino_comp_name: str,
    ) -> str:
        """
        Create a proper ESP-IDF component for a library in user_libs_dir.

        Each library becomes user_libs/<comp_name>/ with its own CMakeLists.txt
        that calls idf_component_register(). This is the correct ESP-IDF way to
        include third-party code and properly handles include paths so that
        internal library includes like #include "utility/xyz.h" work correctly.

        Returns the component directory name (used in REQUIRES of main).
        """
        # Sanitise name: use the library directory name, not the header name
        # src_root may be the library root OR lib/src/ — handle both cases
        lib_dir_name = src_root.parent.name if src_root.name == 'src' else src_root.name
        safe_name = re.sub(r'[^A-Za-z0-9_]', '_', lib_dir_name)
        comp_dir = user_libs_dir / safe_name
        comp_dir.mkdir(parents=True, exist_ok=True)

        # Preserve the original library layout for actual buildable library code
        # while skipping repo-only content such as examples, tests, and CI files.
        lib_root = src_root.parent if src_root.name == 'src' else src_root
        include_dirs: set[str] = {'.'}
        cpp_files: set[str] = set()
        copied_any = False

        has_src_layout = (lib_root / 'src').is_dir()
        excluded_dirs = {
            '.git',
            '.github',
            '.vscode',
            '__pycache__',
            'docs',
            'doc',
            'example',
            'examples',
            'test',
            'tests',
            'ci',
            'fuzz',
            'fuzzing',
            'benchmark',
            'benchmarks',
        }
        # Same header-only treatment of extras/ as _generate_merged_component:
        # unity builds may #include "extras/..." fragments.
        header_only_dirs = {'extras'}

        def should_include(relative_path: Path) -> bool:
            parts = relative_path.parts
            if any(part.lower() in excluded_dirs for part in parts[:-1]):
                return False
            if (relative_path.suffix.lower() in ('.c', '.cpp')
                    and any(p.lower() in header_only_dirs
                            for p in parts[:-1])):
                return False
            if relative_path.suffix not in ('.h', '.hpp', '.c', '.cpp'):
                return False

            if has_src_layout:
                # Same rule as _should_include: src/** is the library, a
                # root-level .c/.cpp is not (see the note there).
                if len(parts) == 1 and relative_path.suffix.lower() in ('.c', '.cpp'):
                    return False
                return parts[0] == 'src' or len(parts) == 1

            return len(parts) == 1 or parts[0].lower() == 'utility'

        for f in lib_root.rglob('*'):
            if not f.is_file():
                continue
            rel_path = f.relative_to(lib_root)
            if not should_include(rel_path):
                continue
            dest = comp_dir / rel_path
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(f, dest)
            copied_any = True
            include_dirs.add(str(rel_path.parent).replace('\\', '/'))
            if f.suffix in ('.cpp', '.c'):
                cpp_files.add(str(rel_path).replace('\\', '/'))

        if not copied_any:
            raise ValueError(f'No buildable source files found in library {lib_dir_name}')

        # Generate CMakeLists.txt for this component
        include_dirs.discard('.')
        ordered_include_dirs = ['.'] + sorted(d for d in include_dirs if d and d != '.')

        if cpp_files:
            srcs_line = 'SRCS ' + ' '.join(f'"{f}"' for f in sorted(cpp_files))
        else:
            srcs_line = '# header-only library'

        include_dirs_line = 'INCLUDE_DIRS ' + ' '.join(
            f'"{include_dir}"' for include_dir in ordered_include_dirs
        )

        cmake_content = (
            f'# Auto-generated by Velxio for library: {lib_dir_name}\n'
            f'idf_component_register(\n'
            f'    {srcs_line}\n'
            f'    {include_dirs_line}\n'
            f'    REQUIRES {arduino_comp_name}\n'
            f')\n'
        )
        (comp_dir / 'CMakeLists.txt').write_text(cmake_content, encoding='utf-8')

        logger.info(
            f'[espidf] Created IDF component "{safe_name}" for <{header}>'
            f' ({len(cpp_files)} source file(s))'
        )
        return safe_name

    def _discover_espressif_win(
        self, idf_path: Optional[str] = None
    ) -> tuple[str | None, str | None]:
        """Locate the Espressif install (tools root + registered Python venv).

        The official Windows offline installer writes ``esp_idf.json`` at the
        install root recording ``idfToolsPath`` and the exact python venv for
        each installed IDF version. Parsing it lets a backend launched from ANY
        shell (no ``export.ps1``) still find the cross-compilers and the
        confgen venv. Returns ``(tools_root, python_env_dir)``; either may be
        ``None`` if it can't be resolved. Windows only.

        ``idf_path`` selects WHICH install to discover (each IDF root ships
        its own ``esp_idf.json`` two levels up); defaults to the pinned 4.4
        tree for backwards compatibility.
        """
        idf_path = idf_path or self.idf_path
        candidate_roots: list[str] = []
        if idf_path:
            # Installer layout: <root>/frameworks/esp-idf-vX  →  <root>
            candidate_roots.append(
                os.path.abspath(os.path.join(idf_path, '..', '..'))
            )
        candidate_roots.append(r'C:\Espressif')

        for root in candidate_roots:
            cfg = os.path.join(root, 'esp_idf.json')
            if not os.path.isfile(cfg):
                continue
            try:
                with open(cfg, 'r', encoding='utf-8') as fh:
                    data = json.load(fh)
            except Exception as e:  # noqa: BLE001 — best-effort discovery
                logger.warning(f'[espidf] could not parse {cfg}: {e}')
                continue
            tools_root = data.get('idfToolsPath') or root
            py_env: str | None = None
            installed = data.get('idfInstalled') or {}
            want = os.path.normcase(os.path.abspath(idf_path)) if idf_path else None
            for info in installed.values():
                ipath = (info.get('path') or '').rstrip('/\\')
                pexe = info.get('python') or ''
                if not pexe:
                    continue
                # python.exe lives at <env>/Scripts/python.exe → <env>
                env_dir = os.path.dirname(os.path.dirname(pexe))
                if want and ipath and os.path.normcase(os.path.abspath(ipath)) == want:
                    py_env = env_dir  # exact IDF match wins
                    break
                if py_env is None:
                    py_env = env_dir  # first registered as fallback
            return tools_root, py_env

        # No metadata found: derive the root from IDF_PATH.
        if idf_path:
            return os.path.abspath(os.path.join(idf_path, '..', '..')), None
        return r'C:\Espressif', None

    def _build_env(
        self,
        idf_target: str,
        use_idf5: Optional[bool] = None,
        arduino_mode: Optional[bool] = None,
        pure_idf: bool = False,
    ) -> dict:
        """Build environment dict for ESP-IDF subprocess.

        Per-compile IDF selection (see _use_idf5): pure-IDF builds default
        to the v5.x install for the whole family; Arduino-as-component
        builds fall back to the pinned v4.4.7 install their 2.x core is
        built for. Everything derived from the IDF root — tools root,
        python venv, toolchain PATH — follows that choice.

        ``pure_idf`` is the user's LANGUAGE mode (issue #139), a different
        axis from ``arduino_mode``: it raises VELXIO_PURE_SKETCH so
        main/CMakeLists.txt compiles the user's own app_main() sources
        instead of the Arduino sketch wrapper. Both drop
        ARDUINO_ESP32_PATH, but a target that merely lacks an arduino-esp32
        core (arduino_mode False) still hands a SKETCH to the legacy
        translator — it must not take the pure glob.
        """
        # A pure-IDF build is never Arduino-as-component, whatever the target
        # supports: the template CMake pulls the arduino-esp32 component in as
        # soon as ARDUINO_ESP32_PATH exists, so leaving it set would compile
        # the Arduino core into a build that has no sketch at all.
        if pure_idf:
            arduino_mode = False
        if arduino_mode is None:
            arduino_mode = self._arduino_supports_target(idf_target)
        if use_idf5 is None:
            use_idf5 = self._use_idf5(idf_target, arduino_mode)
        env = os.environ.copy()
        idf_path = self._idf_root(use_idf5) or self.idf_path
        is_idf5 = use_idf5
        env['IDF_PATH'] = idf_path
        env['IDF_TARGET'] = idf_target
        # Espressif's export.sh sets ESP_IDF_VERSION, and Kconfig files of
        # registry components read it: without it no Arduino build for the
        # ESP32-P4 configures (esp_hosted, "macro expanded to blank string").
        # The service does not depend on who started it.
        if tree_version := _idf_tree_version(idf_path):
            env['ESP_IDF_VERSION'] = '.'.join(tree_version.split('.')[:2])
        # ESP-IDF 6 prints notes about its own Kconfig files at every
        # configure; errors still come through.
        env.setdefault('KCONFIG_REPORT_VERBOSITY', 'quiet')

        if arduino_mode:
            # Pick the core matching the chosen IDF major: 3.x on v5,
            # 2.x on v4.4.
            env['ARDUINO_ESP32_PATH'] = self._arduino_path_for(use_idf5)
            # arduino-esp32 3.x refuses to configure unless the IDF version
            # is within its supported window; the 3.3.x/IDF-5.5.4 pair is,
            # but keep this defensive so a future minor bump doesn't hard-
            # fail the configure before we notice.
            env['ARDUINO_SKIP_IDF_VERSION_CHECK'] = '1'
            # The component `arduino_tinyusb` (Espressif's library builder), which
            # the core links when it is in the build. The template adds it.
            tinyusb = self._tinyusb_component(idf_target)
            if tinyusb:
                env['ARDUINO_TINYUSB_PATH'] = tinyusb
            else:
                env.pop('ARDUINO_TINYUSB_PATH', None)
        else:
            # The project template switches to Arduino-as-component whenever
            # ARDUINO_ESP32_PATH is defined — make sure an ambient value
            # can't drag a pure-IDF build (or an unsupported target such as
            # esp32c6 with no 3.x core) into that mode.
            env.pop('ARDUINO_ESP32_PATH', None)
            env.pop('ARDUINO_TINYUSB_PATH', None)
        if pure_idf:
            # Only the explicit language mode takes the pure glob; see the
            # docstring for why arduino_mode alone must not.
            env['VELXIO_PURE_SKETCH'] = '1'

        # On Windows, ESP-IDF uses its own Python venv and out-of-PATH tools.
        # We self-configure so a backend launched from a plain shell (no
        # export.ps1) still compiles. The tricky part on multi-install boxes:
        # ambient IDF_TOOLS_PATH / IDF_PYTHON_ENV_PATH can point at a DIFFERENT
        # IDF version than IDF_PATH (e.g. IDF_TOOLS_PATH=C:\Espressif5.5 while we
        # build with the 4.4 install under C:\Espressif). So we trust the
        # per-install metadata (esp_idf.json) and VALIDATE every candidate root
        # actually contains a matching xtensa toolchain before using it.
        # os.name goes through str() ONLY so type checkers pinned to a
        # single platform (typeshed types os.name as Literal['nt'] under
        # Windows analysis) keep the Linux/Docker branch below reachable —
        # this backend deploys on both. Runtime behaviour is identical.
        if str(os.name) == 'nt':
            # A backend launched from Git Bash inherits MSYSTEM, and ESP-IDF
            # 5.x's idf_tools.py fatals on its mere presence ("MSys/Mingw is
            # not supported") during cmake's python-dependency check. The
            # build subprocess is a plain Windows process either way — scrub
            # the variable so the launching shell can't poison the build.
            env.pop('MSYSTEM', None)

            discovered_root, registered_py = self._discover_espressif_win(idf_path)

            # ── Python venv (confgen / kconfiglib) ──
            # The installer-registered venv is version-matched and authoritative;
            # prefer it over an ambient IDF_PYTHON_ENV_PATH that may be stale
            # (this box's env var points at the broken py3.10). Only fall back to
            # the override / derived paths when no registered venv exists.
            if is_idf5:
                # Known-good recipe for the v5.x install: it ships NO
                # python_env of its own (idfInstalled is empty in its
                # esp_idf.json), and the 4.4 py3.10 venv on this layout has
                # the v5.x core requirements pip-installed into it. Ambient
                # IDF_PYTHON_ENV_PATH is not trusted here — it points at
                # whatever the 4.4 flow last used.
                py_candidates: tuple[str | None, ...] = (
                    os.environ.get('IDF5_PYTHON_ENV_PATH'),
                    registered_py,
                    r'C:\Espressif\python_env\idf4.4_py3.10_env',
                )
            else:
                py_candidates = (
                    registered_py,
                    os.environ.get('IDF_PYTHON_ENV_PATH'),
                    os.path.join(os.path.dirname(idf_path), '..',
                                 'python_env', 'idf4.4_py3.10_env'),
                    r'C:\Espressif\python_env\idf4.4_py3.10_env',
                )
            for cand in py_candidates:
                if cand and os.path.isdir(cand):
                    py_venv = cand
                    break
            else:
                py_venv = None
            if py_venv:
                env['PATH'] = os.path.join(py_venv, 'Scripts') + os.pathsep + env.get('PATH', '')
                env['VIRTUAL_ENV'] = py_venv
                if is_idf5:
                    # IDF 5.x cmake honours IDF_PYTHON_ENV_PATH when picking
                    # its interpreter — pin it so an ambient 4.4-era value
                    # can't win over the resolved venv.
                    env['IDF_PYTHON_ENV_PATH'] = py_venv

            # ── Cross-compilers + build tools ──
            # Pick the first candidate root that actually holds the toolchain
            # THIS target compiles with (validates against version mismatch);
            # if none does, take the first existing dir so at least host tools
            # resolve. The old xtensa-only glob wrongly rejected RISC-V-only
            # roots such as the v5.x install used for esp32c6.
            xtensa_glob = 'tools/xtensa-esp32-elf/*/xtensa-esp32-elf/bin'
            if idf_target in self._RISCV_TARGETS:
                required_globs: tuple[str, ...] = (
                    'tools/riscv32-esp-elf/*/riscv32-esp-elf/bin',
                )
            else:
                # IDF 4.4 ships per-chip xtensa toolchains; 5.x unifies them
                # under xtensa-esp-elf.
                required_globs = (
                    xtensa_glob,
                    'tools/xtensa-esp-elf/*/xtensa-esp-elf/bin',
                )
            if is_idf5:
                # v5.x targets must resolve against the v5.x root only:
                # ambient IDF_TOOLS_PATH / C:\Espressif hold 4.4-era
                # toolchains that would pass the riscv glob but cannot
                # build IDF 5.x sources.
                root_candidates = [
                    discovered_root,
                    os.path.abspath(os.path.join(idf_path, '..', '..')) if idf_path else None,
                ]
            else:
                root_candidates = [
                    discovered_root,
                    os.environ.get('IDF_TOOLS_PATH'),
                    os.path.abspath(os.path.join(idf_path, '..', '..')) if idf_path else None,
                    r'C:\Espressif',
                    os.path.expanduser(r'~\.espressif'),
                ]
            tools_path = None
            first_existing = None
            for cand in root_candidates:
                if not cand or not os.path.isdir(cand):
                    continue
                if first_existing is None:
                    first_existing = cand
                if any(any(Path(cand).glob(g)) for g in required_globs):
                    tools_path = cand
                    break
            tools_path = tools_path or first_existing

            if tools_path:
                env['IDF_TOOLS_PATH'] = tools_path
                # Note: ninja and ccache live directly under tools/<name>/<ver>/
                # (no bin/ subdir), so the generic tools/*/*/bin glob misses
                # them — enumerate them explicitly. Order: put toolchains first.
                prepend: list[str] = []
                for pattern in (
                    xtensa_glob,
                    'tools/xtensa-esp-elf/*/xtensa-esp-elf/bin',
                    'tools/riscv32-esp-elf/*/riscv32-esp-elf/bin',
                    'tools/cmake/*/bin',
                    'tools/ninja/*',
                    'tools/ccache/*',
                    'tools/ccache/*/*',  # windows: ccache/<ver>/ccache-<ver>-windows-64/
                    'tools/*/*/bin',
                ):
                    for d in Path(tools_path).glob(pattern):
                        if d.is_dir() and (any(d.glob('*.exe')) or pattern != 'tools/ccache/*/*'):
                            prepend.append(str(d))
                # De-duplicate while preserving order.
                seen: set[str] = set()
                ordered = [d for d in prepend if not (d in seen or seen.add(d))]
                if ordered:
                    env['PATH'] = os.pathsep.join(ordered) + os.pathsep + env['PATH']
        else:
            # Linux/Docker: explicitly add toolchain bin dirs to PATH so cmake
            # can find the cross-compilers even when the process wasn't started
            # with export.sh (e.g. after a uvicorn restart or in tests).
            tools_path = os.environ.get('IDF_TOOLS_PATH', os.path.expanduser('~/.espressif'))
            env['IDF_TOOLS_PATH'] = tools_path
            if os.path.isdir(tools_path):
                # export.sh names the folder of the ROM ELF files, and ESP-IDF's
                # gen_gdbinit.py stops a build without it. The folder carries
                # the date of the release, so a fixed name in the compose file
                # went stale with every ESP-IDF: take the one that is there.
                if not os.path.isdir(env.get('ESP_ROM_ELF_DIR') or ''):
                    rom_dirs = sorted(p for p in Path(tools_path).glob('tools/esp-rom-elfs/*') if p.is_dir())
                    if rom_dirs:
                        env['ESP_ROM_ELF_DIR'] = str(rom_dirs[-1]) + os.sep
                # Pin the IDF Python venv. Without IDF_PYTHON_ENV_PATH, IDF's
                # cmake derives the venv dir name from the SYSTEM python
                # version — which in the docker image can differ from the
                # python the venv was built with (the image ships
                # idf5.5_py3.10_env; a py3.12 system python makes cmake look
                # for idf5.5_py3.12_env and fail with "python doesn't
                # exist"). Glob the env matching the chosen IDF major
                # instead of trusting the name derivation.
                # Named after the tree: idf6.1_py3.12_env for ESP-IDF 6.1.
                ver_prefix = ('idf' + '.'.join(tree_version.split('.')[:2]) + '_py') if tree_version else 'idf'
                # Newest first: when several envs exist (e.g. a stale one
                # from an older base image beside the freshly created one),
                # the highest python version is the one the image can run.
                for venv in sorted(Path(tools_path).glob(f'python_env/{ver_prefix}*_env'),
                                   reverse=True):
                    if (venv / 'bin' / 'python').exists():
                        env['IDF_PYTHON_ENV_PATH'] = str(venv)
                        # We invoke cmake DIRECTLY (not through idf.py), and
                        # IDF's cmake resolves its PYTHON property as the bare
                        # `python` from PATH — IDF_PYTHON_ENV_PATH alone is
                        # ignored in that flow. Prepend the venv's bin so the
                        # bare name resolves to the venv interpreter (this is
                        # what made "interface_version: invalid choice" persist:
                        # the SYSTEM python's ancient idf-component-manager was
                        # answering instead of the venv's).
                        env['PATH'] = (str(venv / 'bin') + os.pathsep
                                       + env.get('PATH', ''))
                        env['VIRTUAL_ENV'] = str(venv)
                        break
                extra_paths: list[str] = []
                # Xtensa toolchain: ESP32/S2 -> xtensa-esp32-elf,
                # ESP32-S3 -> xtensa-esp32s3-elf (IDF 4.4), unified on 5.x.
                for tc_dir in Path(tools_path).glob('tools/xtensa-esp32-elf/*/xtensa-esp32-elf/bin'):
                    extra_paths.append(str(tc_dir))
                for tc_dir in Path(tools_path).glob('tools/xtensa-esp32s3-elf/*/xtensa-esp32s3-elf/bin'):
                    extra_paths.append(str(tc_dir))
                for tc_dir in Path(tools_path).glob('tools/xtensa-esp-elf/*/xtensa-esp-elf/bin'):
                    extra_paths.append(str(tc_dir))
                # RISC-V toolchain (ESP32-C3)
                for tc_dir in Path(tools_path).glob('tools/riscv32-esp-elf/*/riscv32-esp-elf/bin'):
                    extra_paths.append(str(tc_dir))
                # cmake / ninja / ccache — ninja and ccache have no bin/ subdir,
                # so the tools/*/*/bin glob below misses them; add explicitly.
                for tool_dir in Path(tools_path).glob('tools/cmake/*/bin'):
                    extra_paths.append(str(tool_dir))
                for tool_dir in Path(tools_path).glob('tools/ninja/*'):
                    if tool_dir.is_dir():
                        extra_paths.append(str(tool_dir))
                for tool_dir in Path(tools_path).glob('tools/ccache/*'):
                    if tool_dir.is_dir():
                        extra_paths.append(str(tool_dir))
                for tool_dir in Path(tools_path).glob('tools/ccache/*/*'):
                    if tool_dir.is_dir() and any(tool_dir.glob('ccache*')):
                        extra_paths.append(str(tool_dir))
                # ESP-IDF host tools (esptool, partition_table, etc.)
                for tool_dir in Path(tools_path).glob('tools/*/*/bin'):
                    extra_paths.append(str(tool_dir))
                # De-duplicate while preserving order.
                _seen: set[str] = set()
                extra_paths = [d for d in extra_paths if not (d in _seen or _seen.add(d))]
                # Both IDF generations install their toolchains under the SAME
                # tools root (riscv32-esp-elf/esp-2021r2... for 4.4 next to
                # esp-14.2.0... for 5.5). Whichever glob order put first won
                # the PATH race — the C6 build failed its tool-version check
                # against the 8.4 GCC, and classic builds died mid-compile on
                # newlib header mismatches. Order by the versions the CHOSEN
                # IDF tree declares in its tools.json instead.
                preferred_versions: set[str] = set()
                try:
                    with open(os.path.join(idf_path, 'tools', 'tools.json'),
                              encoding='utf-8') as fh:
                        for tool in json.load(fh).get('tools', []):
                            for v in tool.get('versions', []):
                                if v.get('status') == 'recommended' and v.get('name'):
                                    preferred_versions.add(str(v['name']))
                except (OSError, ValueError):
                    pass
                if preferred_versions:
                    extra_paths.sort(
                        key=lambda p: 0 if any(v in p for v in preferred_versions) else 1)
                if extra_paths:
                    env['PATH'] = os.pathsep.join(extra_paths) + os.pathsep + env.get('PATH', '')

        return env

    # ── Board options → sdkconfig / partition translation ───────────────
    # Per-board ESP32 build options arrive as a loose dict from the
    # frontend. _normalize_options validates the known keys and fills in
    # defaults; _render_sdkconfig and _render_partition_csv then turn the
    # normalised dict into the two files cmake reads at configure time.

    # Schemes available in the UI. Each CSV is a verbatim copy of the
    # arduino-esp32 partition table layout for that name. Keys must match
    # ESP32PartitionScheme on the frontend.
    _PARTITION_CSVS: dict[str, str] = {
        # Velxio's historical default: single huge factory app, no OTA.
        # Picking this as the fallback keeps pre-feature projects byte-for-byte
        # compatible (compiled apps stayed under 3 MB).
        'huge_app': (
            '# Name,   Type, SubType, Offset,  Size, Flags\n'
            'nvs,      data, nvs,     0x9000,  0x5000,\n'
            'otadata,  data, ota,     0xe000,  0x2000,\n'
            'app0,     app,  ota_0,   0x10000, 0x300000,\n'
            'spiffs,   data, spiffs,  0x310000,0xE0000,\n'
            'coredump, data, coredump,0x3F0000,0x10000,\n'
        ),
        'default': (
            '# Name,   Type, SubType, Offset,  Size, Flags\n'
            'nvs,      data, nvs,     0x9000,  0x5000,\n'
            'otadata,  data, ota,     0xe000,  0x2000,\n'
            'app0,     app,  ota_0,   0x10000, 0x140000,\n'
            'app1,     app,  ota_1,   0x150000,0x140000,\n'
            'spiffs,   data, spiffs,  0x290000,0x150000,\n'
            'coredump, data, coredump,0x3E0000,0x10000,\n'
        ),
        'defaults_ffat': (
            '# Name,   Type, SubType, Offset,  Size, Flags\n'
            'nvs,      data, nvs,     0x9000,  0x5000,\n'
            'otadata,  data, ota,     0xe000,  0x2000,\n'
            'app0,     app,  ota_0,   0x10000, 0x140000,\n'
            'app1,     app,  ota_1,   0x150000,0x140000,\n'
            'ffat,     data, fat,     0x290000,0x150000,\n'
            'coredump, data, coredump,0x3E0000,0x10000,\n'
        ),
        'min_spiffs': (
            '# Name,   Type, SubType, Offset,  Size, Flags\n'
            'nvs,      data, nvs,     0x9000,  0x5000,\n'
            'otadata,  data, ota,     0xe000,  0x2000,\n'
            'app0,     app,  ota_0,   0x10000, 0x1E0000,\n'
            'app1,     app,  ota_1,   0x1F0000,0x1E0000,\n'
            'spiffs,   data, spiffs,  0x3D0000,0x20000,\n'
            'coredump, data, coredump,0x3F0000,0x10000,\n'
        ),
        'min_ffat': (
            '# Name,   Type, SubType, Offset,  Size, Flags\n'
            'nvs,      data, nvs,     0x9000,  0x5000,\n'
            'otadata,  data, ota,     0xe000,  0x2000,\n'
            'app0,     app,  ota_0,   0x10000, 0x1E0000,\n'
            'app1,     app,  ota_1,   0x1F0000,0x1E0000,\n'
            'ffat,     data, fat,     0x3D0000,0x20000,\n'
            'coredump, data, coredump,0x3F0000,0x10000,\n'
        ),
        'no_ota': (
            '# Name,   Type, SubType, Offset,  Size, Flags\n'
            'nvs,      data, nvs,     0x9000,  0x5000,\n'
            'otadata,  data, ota,     0xe000,  0x2000,\n'
            'app0,     app,  ota_0,   0x10000, 0x200000,\n'
            'spiffs,   data, spiffs,  0x210000,0x1E0000,\n'
            'coredump, data, coredump,0x3F0000,0x10000,\n'
        ),
        'no_fs': (
            '# Name,   Type, SubType, Offset,  Size, Flags\n'
            'nvs,      data, nvs,     0x9000,  0x5000,\n'
            'otadata,  data, ota,     0xe000,  0x2000,\n'
            'app0,     app,  ota_0,   0x10000, 0x1F0000,\n'
            'app1,     app,  ota_1,   0x200000,0x1F0000,\n'
            'coredump, data, coredump,0x3F0000,0x10000,\n'
        ),
        'large_spiffs': (
            '# Name,   Type, SubType, Offset,  Size, Flags\n'
            'nvs,      data, nvs,     0x9000,  0x5000,\n'
            'otadata,  data, ota,     0xe000,  0x2000,\n'
            'app0,     app,  ota_0,   0x10000, 0x1E0000,\n'
            'spiffs,   data, spiffs,  0x1F0000,0x200000,\n'
            'coredump, data, coredump,0x3F0000,0x10000,\n'
        ),
        'rainmaker': (
            '# Name,   Type, SubType, Offset,  Size, Flags\n'
            'nvs,      data, nvs,     0x9000,  0x4000,\n'
            'otadata,  data, ota,     0xd000,  0x2000,\n'
            'phy_init, data, phy,     0xf000,  0x1000,\n'
            'app0,     app,  ota_0,   0x10000, 0x1E0000,\n'
            'app1,     app,  ota_1,   0x1F0000,0x1E0000,\n'
            'fctry,    data, nvs,     0x3D0000,0x6000,\n'
            'coredump, data, coredump,0x3F0000,0x10000,\n'
        ),
    }

    # Known option defaults — used to backfill missing keys so older clients
    # (or callers without the feature wired up) still get a build.
    _DEFAULT_OPTIONS: dict[str, str | int | bool] = {
        'partitionScheme': 'huge_app',  # historical Velxio default
        'cpuFreqMHz': 240,
        'flashMode': 'dio',
        'flashSize': '4MB',
        'flashFreqMHz': '40',
        'psram': 'disabled',
        'coreDebugLevel': 'error',
        'eraseFlashOnUpload': False,
        'eventsRunOnCore': 1,
        'arduinoRunsOnCore': 1,
    }

    _VALID_VALUES: dict[str, set] = {
        'partitionScheme': set(_PARTITION_CSVS.keys()),
        'cpuFreqMHz': {240, 160, 80, 40, 20, 10},
        'flashMode': {'qio', 'dio', 'qout', 'dout'},
        'flashSize': {'4MB', '8MB', '16MB'},
        'flashFreqMHz': {'80', '40'},
        'psram': {'disabled', 'enabled', 'opi'},
        'coreDebugLevel': {'off', 'none', 'error', 'warn', 'info', 'debug', 'verbose'},
        'eventsRunOnCore': {0, 1},
        'arduinoRunsOnCore': {0, 1},
    }

    # 'none' is what every project saved while the menu did nothing and every
    # build was Error: it is read as "not chosen". 'off' is the None of the menu.
    _DEBUG_LEVEL_NUMBER: dict[str, int] = {
        'off': 0,
        'none': 1,
        'error': 1,
        'warn': 2,
        'info': 3,
        'debug': 4,
        'verbose': 5,
    }

    _FLASH_SIZE_BYTES: dict[str, int] = {
        '4MB': 4 * 1024 * 1024,
        '8MB': 8 * 1024 * 1024,
        '16MB': 16 * 1024 * 1024,
    }

    def _normalize_options(
        self,
        opts: dict | None,
        idf_target: str,
        board_fqbn: str | None = None,
    ) -> dict:
        """Fill missing keys with defaults, validate enums, strip
        target-incompatible keys (e.g. PSRAM on C3).

        Raises ValueError on an unknown enum value — caller turns this into
        a user-visible compile error.
        """
        normalized: dict = {**self._DEFAULT_OPTIONS}
        if opts:
            for k, v in opts.items():
                if k not in self._DEFAULT_OPTIONS:
                    continue
                if k in self._VALID_VALUES and v not in self._VALID_VALUES[k]:
                    raise ValueError(
                        f"Invalid board option {k}={v!r}; "
                        f"expected one of {sorted(self._VALID_VALUES[k])}"
                    )
                normalized[k] = v

        # ESP32-C3 / ESP32-C6 have no external PSRAM controller — silently
        # disable so a stale field from an upgraded project doesn't trip up
        # the build. P4/C5 modules DO carry PSRAM, but the in-browser engines
        # run without it for now (the P4 engine models PSRAM as optional and
        # firmware built with SPIRAM would fail honestly on a board that does
        # not declare it) — keep it off until the engines validate it.
        if idf_target in ('esp32c3', 'esp32c6', 'esp32c5'):
            normalized['psram'] = 'disabled'

        # The P4-Function-EV module always carries 32 MB AP-hex PSRAM and
        # esp_lcd allocates DSI framebuffers from it unconditionally - the
        # board's flagship peripheral needs it. Default ON unless the
        # request explicitly says otherwise (the UI only sends the field
        # once the user opens the board-options modal).
        if idf_target == 'esp32p4' and 'psram' not in (opts or {}):
            normalized['psram'] = 'enabled'

        # ESP32-C3 / ESP32-C6 top out at 160 MHz — clamp the historical 240
        # default (and any stale higher value) instead of failing the build.
        # (On C3 the 240 choice was always an unknown kconfig symbol that
        # 4.4's kconfgen silently ignored, leaving the chip at its 160
        # default — the clamp makes that explicit and v5.x-clean.)
        if idf_target in ('esp32c3', 'esp32c6') and int(normalized['cpuFreqMHz']) > 160:
            normalized['cpuFreqMHz'] = 160

        # The ESP32-S31 as the core's boards have it, which show no menu for
        # any of this: 320 MHz, flash in DIO mode at 80 MHz, and the octal
        # PSRAM of the package on unless the request switches it off.
        if idf_target == 'esp32s31':
            normalized['cpuFreqMHz'] = 320
            normalized['flashMode'] = 'dio'
            normalized['flashFreqMHz'] = '80'
            normalized['psram'] = 'disabled' if (opts or {}).get('psram') == 'disabled' else 'opi'

        # Until now the Core Debug Level menu did nothing and every build was
        # Error, so a saved 'none' is not a choice anybody made.
        if normalized['coreDebugLevel'] == 'none':
            normalized['coreDebugLevel'] = 'error'

        # OPI PSRAM (octal) is a mode of the S3 and the S31. Downgrade to
        # 'enabled' elsewhere so users who switched boards mid-project don't
        # get a stuck build.
        if normalized['psram'] == 'opi' and idf_target not in ('esp32s3', 'esp32s31'):
            normalized['psram'] = 'enabled'

        # The Arduino VARIANT this board builds against (F7.6). Without it the
        # sdkconfig template falls back to the generic chip variant, and boards
        # like the XIAO ESP32S3 lose their identity: no Dx pin names, and
        # CDC_ON_BOOT stays off so `Serial` lands on UART0 — whose default RX
        # is GPIO44, the very pin the XIAO exposes as D7. A sketch doing
        # pinMode(D7, ...) then has the peripheral manager tear the UART0
        # driver down and every print after it is silently dropped (measured
        # on the Round Display clock example: setup prints out, loop mute).
        if board_fqbn:
            normalized['arduinoVariant'] = self._arduino_variant(board_fqbn, idf_target)

        return normalized

    # sdkconfig.defaults.in is written against IDF v4.4 + the 2.x Arduino
    # core. On a v5 PURE-IDF build the Arduino component options, the ARDUHAL
    # log level, and the Bluedroid stack (only ever needed by Arduino BLE
    # sketches) aren't wanted, and IDF 5.0 renamed ESP_TASK_WDT →
    # ESP_TASK_WDT_EN. Dropping them keeps kconfgen output clean instead of
    # spraying "unknown kconfig symbol" warnings into every build log. On a
    # v5 ARDUINO build (3.x core present) the Arduino/BT symbols ARE valid
    # (the 3.x component's Kconfig defines them) so only the WDT rename and
    # the target-specific drops apply.
    _IDF5_PUREIDF_DROP_PREFIXES: tuple[str, ...] = (
        'CONFIG_ARDUHAL_',
        'CONFIG_AUTOSTART_ARDUINO',
        'CONFIG_ARDUINO_',
        'CONFIG_BT_',
        'CONFIG_BTDM_',
        # An ESP-IDF project uses ESP-IDF's own C library, picolibc.
        'CONFIG_LIBC_NEWLIB',
    )

    def _idf5_drop_prefixes_for(
        self, idf_target: str, arduino_mode: bool = False
    ) -> tuple[str, ...]:
        """Prefixes to strip from the rendered defaults for a v5.x build.

        Pure-IDF builds drop the Arduino/Bluedroid options (invalid without
        the component). Per-target: C3/C6 have no PSRAM controller and top
        out at 160 MHz (single-core → the Arduino running-core options also
        don't exist); the 26 MHz flash-frequency choice only exists on
        classic ESP32.
        """
        drops: tuple[str, ...] = ()
        if not arduino_mode:
            drops += self._IDF5_PUREIDF_DROP_PREFIXES
        elif idf_target in ('esp32c3', 'esp32c6', 'esp32c5'):
            # Arduino v5 on a single-core RISC-V chip: the running-core
            # options are hidden by `depends on !FREERTOS_UNICORE`, so drop
            # just those two (keep the rest of the Arduino/BT symbols).
            drops += (
                'CONFIG_ARDUINO_RUNNING_CORE',
                'CONFIG_ARDUINO_EVENT_RUNNING_CORE',
                'CONFIG_ARDUINO_RUN_CORE',
                'CONFIG_ARDUINO_EVENT_RUN_CORE',
            )
        if idf_target in ('esp32c3', 'esp32c6', 'esp32c5'):
            drops += (
                'CONFIG_SPIRAM',
                'CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_240',
            )
        if idf_target == 'esp32s31' and arduino_mode:
            # NimBLE, as the official core builds this chip: our Bluedroid
            # lines go and _render_sdkconfig names the other stack.
            drops += ('CONFIG_BT_BLUEDROID_ENABLED', 'CONFIG_BT_BLE_')
        if idf_target == 'esp32p4':
            # The P4's CPU-frequency kconfig choices (360/400) do not overlap
            # the classic 240/160/80/40 set the template renders — drop the
            # whole group and let IDF's own default stand. SPIRAM renders
            # with the P4's own hex-mode symbols (see the PSRAM chunk).
            drops += (
                'CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ',
            )
        if idf_target != 'esp32':
            drops += ('CONFIG_ESPTOOLPY_FLASHFREQ_26M',)
        return drops

    def _fixup_sdkconfig_for_idf5(
        self, rendered: str, idf_target: str, arduino_mode: bool = False
    ) -> str:
        """Adapt the rendered v4.4-era defaults to an IDF v5.x build (see
        ``_idf5_drop_prefixes_for``)."""
        drops = self._idf5_drop_prefixes_for(idf_target, arduino_mode)
        lines: list[str] = []
        for line in rendered.splitlines():
            if line.startswith(drops):
                continue
            lines.append(line)
        return '\n'.join(lines) + '\n'

    def _render_sdkconfig(
        self,
        normalized: dict,
        template_dir: Path,
        idf_target: str = 'esp32',
        use_idf5: Optional[bool] = None,
        arduino_mode: bool = False,
    ) -> str:
        """Render sdkconfig.defaults from the .in template + normalised opts."""
        template_path = template_dir / 'sdkconfig.defaults.in'
        template_text = template_path.read_text(encoding='utf-8')

        # ── Flash mode (exactly one of QIO/DIO/QOUT/DOUT) ─────────────
        flash_mode = normalized['flashMode']
        flash_mode_lines = '\n'.join(
            f'CONFIG_ESPTOOLPY_FLASHMODE_{m.upper()}={"y" if m == flash_mode else "n"}'
            for m in ('qio', 'dio', 'qout', 'dout')
        )

        # ── Flash frequency ────────────────────────────────────────────
        flash_freq = normalized['flashFreqMHz']
        flash_freq_lines = '\n'.join(
            f'CONFIG_ESPTOOLPY_FLASHFREQ_{f}M={"y" if f == flash_freq else "n"}'
            for f in ('80', '40', '26', '20')
        )

        # ── Flash size ─────────────────────────────────────────────────
        flash_size = normalized['flashSize']
        flash_size_lines_list = [
            f'CONFIG_ESPTOOLPY_FLASHSIZE_{s}={"y" if s == flash_size else "n"}'
            for s in ('2MB', '4MB', '8MB', '16MB')
        ]
        flash_size_lines_list.append(f'CONFIG_ESPTOOLPY_FLASHSIZE="{flash_size}"')
        flash_size_lines = '\n'.join(flash_size_lines_list)

        # ── CPU frequency ──────────────────────────────────────────────
        cpu_freq = int(normalized['cpuFreqMHz'])
        cpu_lines = [
            f'CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_{f}='
            f'{"y" if f == cpu_freq else "n"}'
            for f in (self._CPU_MHZ.get(idf_target) or (240, 160, 80))
        ]
        cpu_lines.append(f'CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ={cpu_freq}')
        cpu_freq_lines = '\n'.join(cpu_lines)

        # ── PSRAM ──────────────────────────────────────────────────────
        psram_mode = normalized['psram']
        psram_chunks: list[str] = []
        if psram_mode == 'disabled':
            psram_chunks.append('CONFIG_SPIRAM=n')
        elif idf_target == 'esp32s31':
            # components/esp_psram/esp32s31/Kconfig.spiram: octal only, at
            # 250, 200, 100 or 40 MHz. The official core uses 250, goes on
            # without the chip if there is none, and runs no memory test.
            psram_chunks += [
                'CONFIG_SPIRAM=y', 'CONFIG_SPIRAM_USE_MALLOC=y', 'CONFIG_SPIRAM_MODE_OCT=y',
                'CONFIG_SPIRAM_SPEED_250M=y', 'CONFIG_SPIRAM_IGNORE_NOTFOUND=y', 'CONFIG_SPIRAM_MEMTEST=n',
            ]
        elif idf_target == 'esp32p4':
            # The P4 has its own Kconfig.spiram: 16-line AP hex is the only
            # line mode, and the classic speed/mode symbols (80M, QUAD/OCT)
            # do not exist — emitting them breaks kconfgen. 200M is the
            # tree's default and rev0-safe (250M needs rev >= 3).
            psram_chunks.append('CONFIG_SPIRAM=y')
            psram_chunks.append('CONFIG_SPIRAM_USE_MALLOC=y')
            psram_chunks.append('CONFIG_SPIRAM_MODE_HEX=y')
            psram_chunks.append('CONFIG_SPIRAM_SPEED_200M=y')
            # The boot-time memory test walks the WHOLE 32 MB before app_main;
            # on emulated silicon that is tens of millions of guest accesses of
            # pure startup latency ("Disable this for slightly faster startup",
            # Kconfig.spiram.common). The RAM is modelled, not physical - there
            # is nothing to find.
            psram_chunks.append('CONFIG_SPIRAM_MEMTEST=n')
        else:
            psram_chunks.append('CONFIG_SPIRAM=y')
            psram_chunks.append('CONFIG_SPIRAM_USE_MALLOC=y')
            psram_chunks.append('CONFIG_SPIRAM_SPEED_80M=y')
            psram_chunks.append('CONFIG_SPIRAM_MEMTEST=n')  # see the P4 note
            if arduino_mode:
                # As in the official core: the core starts the PSRAM itself,
                # and a board without the chip runs on with psramFound()
                # false. ESP-IDF's own start-up aborts there, so a sketch for
                # a classic ESP32 with the option on restarted for ever.
                psram_chunks.append('CONFIG_SPIRAM_BOOT_HW_INIT=n')
            if psram_mode == 'opi':
                psram_chunks.append('CONFIG_SPIRAM_MODE_OCT=y')
            else:
                psram_chunks.append('CONFIG_SPIRAM_MODE_QUAD=y')
        psram_lines = '\n'.join(psram_chunks)

        substitutions = {
            'FLASH_MODE_LINES': flash_mode_lines,
            'FLASH_FREQ_LINES': flash_freq_lines,
            'FLASH_SIZE_LINES': flash_size_lines,
            'CPU_FREQ_LINES': cpu_freq_lines,
            'PSRAM_LINES': psram_lines,
            # The name of the Kconfig choice: NONE, ERROR, WARN, INFO, DEBUG, VERBOSE.
            'ARDUHAL_LOG_LEVEL': {'off': 'NONE', 'none': 'ERROR'}.get(
                normalized['coreDebugLevel'], str(normalized['coreDebugLevel']).upper()
            ),
            'ARDUINO_VARIANT': normalized.get('arduinoVariant') or idf_target,
            'ARDUINO_RUNNING_CORE': str(normalized['arduinoRunsOnCore']),
            'ARDUINO_EVENT_RUNNING_CORE': str(normalized['eventsRunOnCore']),
        }

        rendered = string.Template(template_text).safe_substitute(substitutions)
        if use_idf5 is None:
            use_idf5 = idf_target in self._IDF5_TARGETS
        if use_idf5:
            rendered = self._fixup_sdkconfig_for_idf5(
                rendered, idf_target, arduino_mode
            )
        if idf_target == 'esp32s31' and arduino_mode:
            rendered += 'CONFIG_BT_NIMBLE_ENABLED=y\n'
        if arduino_mode and self._tinyusb_component(idf_target):
            # TinyUSB is on by itself where its component is in the build; the
            # one value of the official package that is not the default.
            rendered += 'CONFIG_TINYUSB_CDC_MAX_PORTS=2\n'
        if arduino_mode:
            # The official core's level. ESP-IDF projects keep ESP-IDF's (INFO).
            rendered += 'CONFIG_LOG_DEFAULT_LEVEL_ERROR=y\n'
        if idf_target == 'esp32p4':
            # The in-browser esp32p4js engine runs the ONLY published P4 mask
            # ROM (rev0), and from silicon v3.0 IDF switches ROM symbol tables
            # (esp32p4.rom.eco5.ld moves rom_spiflash_legacy_data) — firmware
            # built for v3 reads a flash descriptor the rev0 ROM never wrote
            # and rejects every partition. Pin the build to rev0 so images
            # boot on the engine (project/esp32p4-js-emulator/STATUS.md).
            rendered += (
                '\n# Velxio: esp32p4js runs the rev0 mask ROM\n'
                'CONFIG_ESP32P4_SELECTS_REV_LESS_V3=y\n'
                'CONFIG_ESP32P4_REV_MIN_0=y\n'
                # esp_hosted ships an interactive CLI (a REPL on the serial
                # console) enabled by default. On a cloud-compiled sketch it
                # is worse than useless: its "host>" prompt interleaves with
                # the user's own serial output, and its console task polls a
                # UART that in the emulator never blocks, pinning one HP core
                # at priority 23 and defeating the engine's idle fast-forward
                # (project/espressif-devkits-2026-08/STATUS.md, round
                # 2026-08-25/26).
                '# Velxio: no interactive REPL on a cloud-built sketch\n'
                'CONFIG_ESP_HOSTED_CLI_ENABLED=n\n'
            )
        return rendered

    def _render_partition_csv(self, scheme: str) -> str:
        """Return the partition table CSV for the given scheme name."""
        csv = self._PARTITION_CSVS.get(scheme)
        if csv is None:
            # Unknown scheme — should not happen because _normalize_options
            # validates, but fall back to the historical layout so the build
            # still succeeds rather than crashing.
            logger.warning(f'[espidf] Unknown partition scheme {scheme!r}, using huge_app')
            csv = self._PARTITION_CSVS['huge_app']
        return csv

    def _partition_csv_for(
        self,
        files: list[dict] | None,
        board_options: dict,
        progress_callback: Optional[Callable[[str], None]] = None,
    ) -> str:
        """The partition table this build uses (issue #437).

        A partitions.csv among the project files wins over the Partition
        Scheme option, as it does in the Arduino IDE, when it parses, holds
        an app partition and fits the selected flash size
        (partition_table.parse_user_partition_csv). It is written back in
        canonical form, never as the request sent it. A table that fails the
        check is not used: the build says why and takes the scheme's.
        """
        generated = self._render_partition_csv(board_options['partitionScheme'])
        user_csv = find_user_partition_csv(files)
        if user_csv is None:
            return generated

        def note(text: str) -> None:
            logger.info(f'[espidf] {text}')
            if progress_callback is not None:
                try:
                    progress_callback(f'[velxio] {text}\n')
                except Exception:
                    pass

        entries, reason = self._user_partition_entries(files, board_options)
        if entries is None:
            note(
                f'partitions.csv is not used ({reason}); building with the '
                f'{board_options["partitionScheme"]} partition scheme'
            )
            return generated
        note('using the partitions.csv of the project instead of the partition scheme')
        return render_partition_csv(entries)

    def _user_partition_entries(
        self, files: list[dict] | None, board_options: dict,
    ) -> tuple[list[dict] | None, str | None]:
        """The project's own partition table checked against the selected
        flash size: (entries, None) when the build uses it, (None, reason)
        when it does not, (None, None) when the project has none."""
        user_csv = find_user_partition_csv(files)
        if user_csv is None:
            return None, None
        flash_bytes = self._FLASH_SIZE_BYTES.get(
            board_options.get('flashSize'), 4 * 1024 * 1024,
        )
        return parse_user_partition_csv(user_csv, flash_bytes)

    def _user_partition_token(
        self, files: list[dict] | None, board_options: dict,
    ) -> str:
        """What a project's own partition table adds to the build-dir hash.

        partitions.csv is a configure input: writing another table into a
        shared variant dir re-runs cmake for that build and again for the
        next ordinary build there. A build with its own table therefore gets
        its own variant, named after the canonical table, so two projects
        with the same layout share it however their files are spelled.

        Empty when the build uses the scheme's table (no file, or one that
        is refused), on purpose: every existing variant keeps its hash.
        """
        entries, _ = self._user_partition_entries(files, board_options)
        if entries is None:
            return ''
        return hashlib.sha256(render_partition_csv(entries).encode()).hexdigest()[:12]

    @staticmethod
    def _parse_partition_csv(csv_text: str) -> list[dict]:
        """Parse a partition table CSV into a list of dicts. Handles the
        comma-separated arduino-esp32 format with arbitrary whitespace.
        """
        entries: list[dict] = []
        for line in csv_text.splitlines():
            line = line.strip()
            if not line or line.startswith('#'):
                continue
            cols = [c.strip() for c in line.split(',')]
            if len(cols) < 5:
                continue
            try:
                offset = int(cols[3], 16) if cols[3] else 0
                size = int(cols[4], 16) if cols[4] else 0
            except ValueError:
                continue
            entries.append({
                'name': cols[0],
                'type': cols[1],
                'subtype': cols[2],
                'offset': offset,
                'size': size,
            })
        return entries

    def _find_filesystem_partition(self, csv_text: str) -> Optional[dict]:
        """Return the SPIFFS or FATFS partition entry, or None."""
        for e in self._parse_partition_csv(csv_text):
            if e['type'] == 'data' and e['subtype'] in ('spiffs', 'fat'):
                return e
        return None

    def _locate_mkspiffs(self) -> Optional[str]:
        """Find the mkspiffs binary. Returns None when unavailable so the
        build can proceed (with an empty FS partition).

        Search order:
          1. $MKSPIFFS_PATH (explicit override)
          2. $IDF_TOOLS_PATH/tools/mkspiffs/*/mkspiffs/mkspiffs[.exe]
          3. shutil.which('mkspiffs')
        """
        override = os.environ.get('MKSPIFFS_PATH')
        if override and os.path.isfile(override):
            return override

        idf_tools = os.environ.get('IDF_TOOLS_PATH')
        if idf_tools:
            for sub in Path(idf_tools, 'tools', 'mkspiffs').glob('*/mkspiffs/mkspiffs*'):
                if sub.is_file():
                    return str(sub)

        found = shutil.which('mkspiffs')
        if found:
            return found

        return None

    def _build_spiffs_image(
        self,
        project_dir: Path,
        spiffs_files: list[dict],
        partition_size_bytes: int,
    ) -> Optional[Path]:
        """Materialise uploaded files into a SPIFFS partition image.

        Returns the path to spiffs.bin, or None if mkspiffs is unavailable
        / the file set is empty. The caller places the bin at the SPIFFS
        offset (looked up from partitions.csv) when merging the flash image.

        Raises ValueError when the inputs are oversized — the route layer
        turns this into a 4xx-shaped CompileResponse for the UI.
        """
        if not spiffs_files:
            return None
        if partition_size_bytes <= 0:
            raise ValueError(
                'Selected partition scheme has no SPIFFS/FATFS region — '
                'remove the uploaded files or pick a scheme with a filesystem.'
            )

        mkspiffs = self._locate_mkspiffs()
        if mkspiffs is None:
            logger.warning(
                '[espidf] mkspiffs not found — uploaded SPIFFS files will be '
                'ignored at flash time. Set MKSPIFFS_PATH or install mkspiffs '
                'into IDF_TOOLS_PATH.'
            )
            return None

        spiffs_data_dir = project_dir / 'spiffs_data'
        if spiffs_data_dir.exists():
            shutil.rmtree(spiffs_data_dir)
        spiffs_data_dir.mkdir(parents=True)

        total_bytes = 0
        for entry in spiffs_files:
            name = entry['name']
            data = base64.b64decode(entry['content_b64'])
            total_bytes += len(data)
            # mkspiffs uses the on-disk filename as the in-flash path so
            # write subdirs literally rather than smuggling slashes into
            # the name. Strip any leading slash to avoid escaping the dir.
            safe_path = name.lstrip('/').lstrip('\\')
            dest = spiffs_data_dir / safe_path
            # The name comes from the client: '..' must not leave spiffs_data/
            # (the build dir next to it is shared, and the process is root).
            data_root = spiffs_data_dir.resolve()
            resolved = dest.resolve()
            if resolved == data_root or not resolved.is_relative_to(data_root):
                raise ValueError(f'Invalid SPIFFS file name: {name!r}')
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(data)

        # Block size 4096, page size 256 — matches the arduino-esp32
        # defaults so the in-flash image is readable by SPIFFS.begin().
        spiffs_bin = project_dir / 'spiffs.bin'
        cmd = [
            mkspiffs,
            '-c', str(spiffs_data_dir),
            '-b', '4096',
            '-p', '256',
            '-s', str(partition_size_bytes),
            str(spiffs_bin),
        ]
        logger.info(
            f'[espidf] mkspiffs: {len(spiffs_files)} files, '
            f'{total_bytes} bytes payload, {partition_size_bytes} byte partition'
        )

        result = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
        if result.returncode != 0:
            raise ValueError(
                f'mkspiffs failed (rc={result.returncode}): '
                f'{result.stderr.strip() or result.stdout.strip()}'
            )

        return spiffs_bin

    def _merge_flash_image(
        self,
        build_dir: Path,
        idf_target: str,
        flash_size_bytes: int = 4 * 1024 * 1024,
        spiffs_bin: Optional[Path] = None,
        spiffs_offset: int = 0,
    ) -> Path:
        """Merge bootloader + partitions + app (+ optional SPIFFS) into a
        flash image sized to match the user's Flash Size option. The
        bootloader lands at the per-target ROM offset (0x1000 on classic
        ESP32/S2, 0x0 on S3/C3/C6 — see ``_BOOTLOADER_OFFSETS``)."""
        FLASH_SIZE = flash_size_bytes
        flash = bytearray(b'\xff' * FLASH_SIZE)

        bootloader_offset = self._BOOTLOADER_OFFSETS.get(idf_target, 0x0)

        # ESP-IDF build output paths
        bootloader = build_dir / 'bootloader' / 'bootloader.bin'
        partitions = build_dir / 'partition_table' / 'partition-table.bin'
        app = build_dir / 'velxio-sketch.bin'

        if not app.exists():
            # Try alternate names
            for pattern in ['*.bin']:
                candidates = [f for f in build_dir.glob(pattern)
                              if 'bootloader' not in f.name and 'partition' not in f.name]
                if candidates:
                    app = candidates[0]
                    break

        files_found = {
            'bootloader': bootloader.exists(),
            'partitions': partitions.exists(),
            'app': app.exists(),
        }
        logger.info(f'[espidf] Merge files: {files_found}')

        if not all(files_found.values()):
            missing = [k for k, v in files_found.items() if not v]
            raise FileNotFoundError(f'Missing binaries for merge: {missing}')

        last_used = 0
        placements: list[tuple[int, Path]] = [
            (bootloader_offset, bootloader),
            (0x8000, partitions),
            (0x10000, app),
        ]
        if spiffs_bin is not None and spiffs_offset > 0:
            placements.append((spiffs_offset, spiffs_bin))

        for offset, path in placements:
            data = path.read_bytes()
            if offset + len(data) > FLASH_SIZE:
                raise ValueError(
                    f'Partition {path.name} ({len(data)} bytes at 0x{offset:X}) '
                    f'overflows the selected flash size ({FLASH_SIZE} bytes). '
                    f'Pick a larger Flash Size or a partition scheme with a '
                    f'smaller app/data region.'
                )
            flash[offset:offset + len(data)] = data
            last_used = max(last_used, offset + len(data))
            logger.info(f'[espidf] Placed {path.name} at 0x{offset:04X} ({len(data)} bytes)')

        # Trim the trailing 0xFF padding before serializing.
        #
        # Keeping the full 4 MB flash image here gives a ~5.5 MB base64 JSON
        # response that nginx / Cloudflare can choke on (issue #101 — user
        # saw "No response from server"). The frontend stores the trimmed
        # bytes and the backend pads back to the QEMU flash size at the
        # bridge layer right before mtd attach. Lossless: bytes after
        # last_used are 0xFF by construction, so re-padding restores the
        # original image byte-for-byte.
        merged_path = build_dir / 'merged_flash.bin'
        merged_path.write_bytes(bytes(flash[:last_used]))
        logger.info(
            f'[espidf] Merged flash image (trimmed): {merged_path.stat().st_size} bytes '
            f'(would have been {FLASH_SIZE} bytes unpadded)'
        )
        return merged_path

    @staticmethod
    def _pick_replica(idf_target: str, eff_hash: str) -> tuple[int, int | None]:
        """(replica to build in, replica to warm in the background or None).

        The first replica whose lock is free wins (0 first: it always exists).
        When every existing copy is busy the compile queues on replica 0, and
        after a short streak of such collisions (so a rare variant never gets
        a second tree) the NEXT replica is created by a background build.
        """
        max_replicas = _variant_replicas()
        target_dir = _BUILD_ROOT / idf_target
        existing: list[int] = []
        for n in range(max_replicas):
            key = _variant_lock_key(idf_target, eff_hash, n)
            if n == 0 or (
                key not in _WARMING_REPLICAS
                and (target_dir / _variant_dir_name(eff_hash, n)).is_dir()
            ):
                existing.append(n)
        for n in existing:
            if not _variant_lock(_variant_lock_key(idf_target, eff_hash, n)).locked():
                return n, None
        base_key = _variant_lock_key(idf_target, eff_hash)
        nxt = len(existing)
        warm = None
        if (
            nxt < max_replicas
            and _variant_lock_key(idf_target, eff_hash, nxt) not in _WARMING_REPLICAS
            and _note_variant_collision(base_key)
        ):
            warm = nxt
        return 0, warm

    def _warm_replica_in_background(
        self, replica: int, idf_target: str, eff_hash: str,
        files: list[dict], board_fqbn: str, **compile_kwargs,
    ) -> None:
        """Build replica `replica` of this variant from the same sources, off
        to the side, at low CPU priority, so the next collision finds a warm
        copy. Nothing waits on it; a failure only means no replica."""
        key = _variant_lock_key(idf_target, eff_hash, replica)
        if key in _WARMING_REPLICAS:
            return
        _WARMING_REPLICAS.add(key)
        logger.info(f'[espidf] every replica of {idf_target}/{eff_hash} is busy; warming replica {replica} in the background')

        async def _warm() -> None:
            try:
                result = await self.compile(
                    files, board_fqbn, progress_callback=None,
                    cpu_nice=10, _force_replica=replica, **compile_kwargs,
                )
                logger.info(
                    f'[espidf] replica {replica} of {idf_target}/{eff_hash} warmed '
                    f'(success={result.get("success")})'
                )
            except Exception:
                logger.exception(f'[espidf] warming replica {replica} of {idf_target}/{eff_hash} failed')
            finally:
                _WARMING_REPLICAS.discard(key)

        task = asyncio.create_task(_warm())
        _BACKGROUND_TASKS.add(task)
        task.add_done_callback(_BACKGROUND_TASKS.discard)

    async def compile(
        self,
        files: list[dict],
        board_fqbn: str,
        progress_callback: Optional[ProgressCallback] = None,
        board_options: dict | None = None,
        spiffs_files: list[dict] | None = None,
        allowed_libraries: set[str] | None = None,
        owner_id: str | None = None,
        pure_idf: bool = False,
        custom_wifi_ssids: list[str] | None = None,
        cpu_nice: int | None = None,
        _force_replica: int | None = None,
        for_hardware: bool = False,
    ) -> dict:
        """
        Compile Arduino sketch using ESP-IDF.

        `custom_wifi_ssids` non-empty = the project carries its own access
        point parts: the WiFi normalization below stands down entirely (no
        SSID rewrite, no channel forcing) — the user's airspace is exactly
        what they typed, typos included, which is now the truthful outcome.

        `for_hardware` builds the firmware for a real board: the WiFi
        normalization stands down the same way, so the image joins the
        network the sketch names, with its password. Such an image never
        goes to an emulator (the caller keys its caches on it). The build
        dir is shared with the simulator's builds, which is safe because
        every build writes its own sources and links its own image; what
        this one wrote there with the password in it is removed before the
        dir is given to anyone else (_forget_hardware_build), it stores no
        object in ccache, and it warms no replica.

        Returns dict compatible with ArduinoCLIService.compile():
            success, binary_content (base64), binary_type, stdout, stderr, error

        Build dir layout:
        - With VELXIO_PERSISTENT_BUILD_DIR=1 (default): a per-target dir at
          /var/lib/velxio-build/<idf_target>/project/ is reused across compiles.
          ninja's incremental cache + ccache hits combine to bring warm
          compiles down to ~5-30s.
        - With VELXIO_PERSISTENT_BUILD_DIR=0: legacy tempfile.TemporaryDirectory
          flow. Every compile rebuilds from scratch.

        The caller (routes/compile.py:_compile_job) holds a per-target
        asyncio.Lock for the duration of this call, so the persistent dir
        is never accessed by two compiles at once.

        progress_callback (optional): if provided, called from a worker
        thread for every stdout/stderr line as cmake and ninja run. Used
        by the async compile path to expose live build output to clients
        polling /api/compile/status/{job_id}.

        board_options (optional): per-board ESP32 build options from the
        UI (Partition Scheme, CPU Frequency, Flash Mode, PSRAM, etc.).
        Missing keys fall back to historical defaults so AVR/RP2040 callers
        and pre-feature clients still get a working build. Note that
        SPIFFS files are NOT folded into the cache-invalidation hash —
        only sdkconfig-affecting options are — because the SPIFFS image is
        rebuilt on every compile anyway and folding it in would burn the
        C/C++ ninja cache on every file edit.

        pure_idf: pure ESP-IDF language mode (issue #139). The user's files
        ARE the IDF main component sources (they provide app_main()); the
        arduino-esp32 component is left out of the build entirely and
        Arduino library resolution is skipped. Gets its own persistent
        build-dir variant via the eff_hash fold below.
        """
        if not self.available:
            return {
                'success': False,
                'error': 'ESP-IDF toolchain not found. Set IDF_PATH environment variable.',
                'stdout': '',
                'stderr': '',
            }

        unknown_board = self._unknown_board(board_fqbn)
        if unknown_board:
            return {
                'success': False,
                'error': (
                    f"The board '{unknown_board}' is not a board of the installed Arduino core "
                    f"(arduino-esp32 {self._arduino_core_version(self.arduino5_path or self.arduino_path) or '?'}), "
                    'so the chip it carries is not known.'
                ),
                'stdout': '',
                'stderr': '',
            }
        idf_target = self._idf_target(board_fqbn)

        # IDF5-only targets (esp32c6) need their own toolchain install —
        # the pinned v4.4.7 tree that `available` checks has no such target.
        # (Other targets merely PREFER v5 and quietly fall back to v4.4 when
        # the v5 install is absent — see _use_idf5.)
        if idf_target in self._IDF5_TARGETS:
            idf5 = self.idf5_path
            if not idf5 or not os.path.isdir(idf5):
                return {
                    'success': False,
                    'error': (
                        f'{idf_target} requires ESP-IDF v5.x, which is not '
                        f'installed on this server (the pinned v4.4.7 '
                        f'toolchain has no {idf_target} target). Install an '
                        f'ESP-IDF v5.x and point IDF5_PATH at its root.'
                    ),
                    'stdout': '',
                    'stderr': '',
                }

        logger.info(f'[espidf] Compiling for {idf_target} (FQBN: {board_fqbn})')
        logger.info(f'[espidf] Files: {[f["name"] for f in files]}')

        try:
            normalized_opts = self._normalize_options(board_options, idf_target, board_fqbn)
        except ValueError as exc:
            return {
                'success': False,
                'error': str(exc),
                'stdout': '',
                'stderr': '',
            }

        options_hash = hashlib.sha256(
            json.dumps(normalized_opts, sort_keys=True).encode()
        ).hexdigest()[:12]

        # External-include set of the sketch — a stable proxy for "which
        # libraries this compile resolves". Folded into the per-attempt build
        # hash below so the persistent build/ is reset (via the tested
        # _prepare_persistent_project_dir wipe) whenever the library set
        # changes between compiles. Without this, the shared build/ caches a
        # cmake config + ninja graph + ccache objects for the PREVIOUS lib set,
        # which causes intermittent "cmake configure failed" and stale-object
        # false positives when a different project/manifest compiles next.
        _sketch_text = '\n'.join(f.get('content', '') for f in files)
        _own_names = {Path(str(f.get('name') or '')).name for f in files}
        _core_hdrs = self._core_provided_headers()
        _ext_inc_token = ','.join(sorted(
            h for h in set(self._detect_external_includes(_sketch_text, _own_names))
            if h not in _core_hdrs
        ))
        # esp_camera.h and friends never reach _ext_inc_token (the esp_ prefix
        # marks IDF-internal headers), yet they change the component graph:
        # the manifest they add pulls a registry component into the build.
        # Give those sketches their own variant, the same way a different
        # library set gets one. Empty for the common sketch, on purpose, so
        # every existing warm variant keeps its hash across this change.
        _components_token = self._component_graph_token('\n'.join(
            str(f.get('content', '')) for f in files
            if str(f.get('name', '')).endswith(('.ino', '.cpp', '.c', '.h', '.hpp'))
        ))
        # A project that brings its own partition table builds in its own
        # variant (see _user_partition_token). Empty for every other build.
        _partition_token = self._user_partition_token(files, normalized_opts)

        # Per-compile mode decision (see _use_idf5). Decided HERE — not in
        # _compile_in_dir — because it picks the IDF major, which everything
        # downstream depends on: build env, sdkconfig rendering, and the
        # build-dir identity (a v4.4 and a v5 build must never share a
        # configured build/).
        _primary_src = next(
            (f['content'] for f in files if f['name'].endswith('.ino')),
            files[0]['content'] if files else '',
        )
        arduino_mode = (
            self._arduino_supports_target(idf_target)
            and not self._contains_app_main(_primary_src)
            # The explicit ESP-IDF language mode (#139) is the user SAYING
            # their code is a pure IDF app; it outranks the app_main sniff.
            and not pure_idf
        )
        use_idf5 = self._use_idf5(idf_target, arduino_mode)
        logger.info(
            f'[espidf] mode={"arduino" if arduino_mode else "pure-idf"} '
            f'idf={"v5 (" + self.idf5_path + ")" if use_idf5 else "v4.4 (" + self.idf_path + ")"}'
        )

        core_version = _core_tree_version(self._arduino_path_for(use_idf5)) if arduino_mode else ''
        if arduino_mode and int((core_version or '0').split('.')[0]) >= 4:
            # A sketch for the Bluetooth library of core 3 is answered here,
            # before any build and before the search for missing libraries:
            # ArduinoBLE has a BLEDevice.h too, so that search would build the
            # sketch against a library its author never named and show him
            # that library's errors, after minutes of build.
            old_bluetooth = espidf_messages.old_bluetooth_headers(_sketch_text, _own_names)
            if old_bluetooth:
                message = espidf_messages.old_bluetooth_message(old_bluetooth, core_version)
                return {'success': False, 'error': message, 'stdout': '', 'stderr': message}
            if espidf_messages.https_without_trust(_sketch_text):
                logger.info('[espidf] note: https with HTTPClient and no certificate settings')
                if progress_callback is not None:
                    try:
                        progress_callback(f'[velxio] Note: {espidf_messages.HTTPS_NOTE}\n')
                    except Exception:
                        pass

        async def _attempt(
            allowed: set[str] | None,
            denied: set[str] | None = None,
            speculative: set[str] | None = None,
        ) -> dict:
            # P2.1e — materialize a per-compile library scope: the manifest's
            # libs symlinked from the content-addressed cache (with a legacy-dir
            # fallback for any not yet cached). A no-op overlay / scan-all
            # fallback (allowed=None) returns None -> the compiler uses the
            # single default libraries dir. The scope's content token is folded
            # into the build-dir hash so a content change (cache vs legacy, or a
            # cache update) gets its own clean build dir — and the throwaway
            # scope dir is removed after the attempt (its files were already
            # copied into the build's user_libs_all by _compile_in_dir).
            scope = materialize_library_scope(allowed, owner_id)
            scope_dir = scope[0] if scope else None
            scope_token = scope[1] if scope else ''
            # The materialiser walks depends= and symlinks the transitive
            # closure into the scope dir, and reports it as a third element.
            # Until 2026-09-11 the merge below still filtered by the bare
            # manifest names, so every closure entry was "not found" and only
            # the scan-all retry rescued the build. When a scope dir exists it
            # IS the allow-list (what the arduino-cli lane already does by
            # pointing the sketchbook at it); the build-variant token keeps
            # hashing the manifest so no variant moves.
            effective_allowed = effective_scope(allowed, scope)
            # Fold the effective library set + resolved content into the build-dir
            # hash. A different manifest, the scan-all fallback (allowed=None), or
            # changed lib CONTENT gets its own clean build dir — resetting at
            # _prepare time (before any cmake), the well-tested wipe path.
            _libs_token = (
                ('m:' + ','.join(sorted(allowed)) + ('|s:' + scope_token if scope_token else ''))
                if allowed is not None else 'scanall'
            )
            # Pure ESP-IDF mode gets its own build-dir variant: same bytes
            # compiled with vs without the arduino-esp32 component produce
            # entirely different cmake graphs + objects.
            _lang_token = '|lang:pure' if pure_idf else ''
            eff_hash = hashlib.sha256(
                (
                    options_hash + '|' + _libs_token + '|i:' + _ext_inc_token
                    # A v4.4 and a v5 build (or arduino vs pure-IDF) must
                    # never share a configured build/ — the cmake cache and
                    # every object file are tied to the IDF tree.
                    + f'|idf:{_idf_version_signature()}|ard:{int(arduino_mode)}'
                    # A component more in the build: a folder configured
                    # without it is not this build's.
                    + ('|tinyusb' if arduino_mode and self._tinyusb_component(idf_target) else '')
                    # The user-libs layout changes every object path and the
                    # component's include list, so the two modes must never
                    # share a configured build/ (stale objects + cmake cache).
                    + f'|libroots:{int(_PER_LIB_ROOTS)}'
                    + _lang_token
                    + (f'|c:{_components_token}' if _components_token else '')
                    + (f'|p:{_partition_token}' if _partition_token else '')
                ).encode()
            ).hexdigest()[:12]
            try:
                if _USE_PERSISTENT_DIR:
                    # Prepare AND build under the variant lock: prepare wipes main/ and
                    # user_libs, and the configure populates managed_components/ - neither
                    # survives a second compile landing in the same dir mid-way.
                    if _force_replica is not None:
                        replica = _force_replica
                    else:
                        replica, warm = self._pick_replica(idf_target, eff_hash)
                        # A replica is warmed with a build whose result is
                        # thrown away: never one with the user's password in
                        # it. The next simulator build that queues warms it.
                        if warm is not None and not for_hardware:
                            self._warm_replica_in_background(
                                warm, idf_target, eff_hash, files, board_fqbn,
                                board_options=board_options,
                                allowed_libraries=allowed, owner_id=owner_id,
                                pure_idf=pure_idf, custom_wifi_ssids=custom_wifi_ssids,
                            )
                    lock_key = _variant_lock_key(idf_target, eff_hash, replica)
                    wait_t0 = time.monotonic()
                    async with _variant_lock(lock_key):
                        waited = time.monotonic() - wait_t0
                        _timing_note(
                            variant_wait_ms=int(waited * 1000),
                            replica=replica,
                            variant=f'{idf_target}/{eff_hash}',
                        )
                        if waited > 0.5:
                            logger.info(
                                f'[espidf] waited {waited:.1f}s for build dir '
                                f'{lock_key} (replica {replica})'
                            )
                        # Prepare does rmtree + copytree on a 100-500 MB tree
                        # and the LRU eviction: off the event loop, or every
                        # WebSocket frame on the box stalls behind it.
                        project_dir = await asyncio.to_thread(
                            _prepare_persistent_project_dir, idf_target, eff_hash, replica,
                        )
                        logger.info(f'[espidf] Using persistent build dir: {project_dir}')
                        try:
                            return await self._compile_in_dir(
                                project_dir, files, idf_target,
                                progress_callback, normalized_opts, spiffs_files,
                                allowed_libraries=effective_allowed, libraries_dir=scope_dir,
                                arduino_mode=arduino_mode, use_idf5=use_idf5,
                                pure_idf=pure_idf, board_fqbn=board_fqbn,
                                custom_wifi_ssids=custom_wifi_ssids,
                                denied_libraries=denied, speculative_out=speculative,
                                cpu_nice=cpu_nice, for_hardware=for_hardware,
                            )
                        finally:
                            if for_hardware:
                                # Still under the lock: nobody builds here
                                # before the user's network is out of the dir.
                                await asyncio.to_thread(_forget_hardware_build, project_dir)
                            # Re-stamp at the END of the build too: eviction
                            # sorts by this, and a long build must not be the
                            # coldest sibling because it started long ago.
                            try:
                                os.utime(project_dir.parent, None)
                            except OSError:
                                pass
                with tempfile.TemporaryDirectory(prefix='espidf_') as temp_dir:
                    project_dir = Path(temp_dir) / 'project'
                    shutil.copytree(_TEMPLATE_DIR, project_dir)
                    logger.info(f'[espidf] Using ephemeral build dir: {project_dir}')
                    return await self._compile_in_dir(
                        project_dir, files, idf_target,
                        progress_callback, normalized_opts, spiffs_files,
                        allowed_libraries=effective_allowed, libraries_dir=scope_dir,
                        arduino_mode=arduino_mode, use_idf5=use_idf5,
                        pure_idf=pure_idf, board_fqbn=board_fqbn,
                        custom_wifi_ssids=custom_wifi_ssids,
                        cpu_nice=cpu_nice, for_hardware=for_hardware,
                    )
            finally:
                if scope_dir is not None:
                    # rmtree unlinks the symlinks, never their cache/legacy targets.
                    shutil.rmtree(scope_dir.parent, ignore_errors=True)

        async def _attempt_safe(
            allowed: set[str] | None,
            denied: set[str] | None = None,
            speculative: set[str] | None = None,
        ) -> dict:
            # Retry ONCE on a clearly-transient infrastructure failure (cmake /
            # nested bootloader / managed-components / sdkconfig) — never on a
            # user-code error. These hit occasionally on a cold variant build;
            # a retry resumes the now-warmer build dir and succeeds. Cheap via
            # ccache + ninja incremental.
            r = await _attempt(allowed, denied, speculative)
            if not r.get('success') and self._is_transient_build_failure(r):
                logger.warning('[espidf] transient build failure; retrying once')
                r2 = await _attempt(allowed, denied, speculative)
                if r2.get('success') or not self._is_transient_build_failure(r2):
                    return r2
            return r

        # Pure ESP-IDF mode never resolves Arduino libraries — force the
        # no-manifest path (the manifest names Arduino libs, which don't
        # exist in a pure IDF build).
        speculative_libs: set[str] = set()
        result = await _attempt_safe(
            None if pure_idf else allowed_libraries, speculative=speculative_libs
        )

        # Graceful fallback (P2). A manifest-scoped compile that fails because a
        # header isn't in the manifest (an undeclared / transitive dependency)
        # retries once with scan-all, so a project with an incomplete manifest
        # still compiles instead of regressing — and we report the gap so the
        # manifest can be auto-completed (P2.4) or the user prompted to add the
        # missing library. The caller holds the per-target lock for this whole
        # method, so the retry safely reuses the same build dir.
        if allowed_libraries is not None and not pure_idf and not result.get('success'):
            missing = self._missing_library_headers(result)
            if missing and not scope_retry_allowed.get():
                # The overlay closed this scope (an unmodified gallery compile
                # whose manifest is proven complete): a retry could only hide
                # a lock bug. Say what went missing instead.
                result['gallery_scope_miss'] = sorted(missing)
                logger.error(
                    f'[espidf] scoped compile missing {missing} and the scan-all retry '
                    f'is disabled for this compile (closed scope)'
                )
                missing = []
            if missing:
                # Widen the scope by exactly the libraries that provide what was
                # missing — never by "everything on the server". A scan-all
                # retry resolved the whole graph against libraries OTHER users
                # installed, by file name, and then reported ITS error as the
                # sketch's: a user who declared four libraries was shown a build
                # failure from inside a fifth, AVR-only, that they never named
                # (issue #352). See _libraries_for_missing_headers.
                # A stat of the header in every installed library, per header:
                # off the event loop, like the library resolution itself.
                extra, why = await asyncio.to_thread(
                    self._libraries_for_missing_headers, missing, set(allowed_libraries)
                )
                if extra:
                    logger.warning(
                        f'[espidf] scoped compile missing {missing} — retrying with '
                        f'{sorted(extra)} added to the scope'
                    )
                    retry = await _attempt_safe(set(allowed_libraries) | extra)
                    if retry.get('success'):
                        retry['manifest_incomplete'] = True
                        retry['manifest_suggested_libraries'] = {
                            h: [why[h]['chosen']] for h in missing if why[h]['chosen']
                        }
                        return retry
                    # The retry saw the project's own libraries plus ones picked
                    # for a header it asked for, so its error IS the project's.
                    if str(retry.get('error') or retry.get('stderr') or '').strip():
                        retry['scope_retry_failed'] = True
                        result = retry
                else:
                    logger.warning(
                        f'[espidf] scoped compile missing {missing}; no single '
                        f'library provides them — not guessing'
                    )
                result = self._explain_missing_headers(result, missing, why)
                suggested = {
                    h: ([why[h]['chosen']] if why[h]['chosen'] else why[h]['ambiguous'])
                    for h in missing
                    if why[h]['chosen'] or why[h]['ambiguous']
                }
                if suggested:
                    result['manifest_suggested_libraries'] = suggested

        # Quarantine (2026-09). A speculative merge that fails the build is
        # dropped and the build retried once. "Speculative" = merged for a
        # header the SKETCH never wrote, so no line of the user's code asked
        # for it, and it is a resolver guess. When the guess is wrong the user
        # gets an error from inside a library they never named:
        #   FastLED -> (a `__has_include` probe) -> Adafruit_NeoPixel
        #           -> (`#ifdef USE_TINYUSB`)     -> Adafruit TinyUSB
        #           -> "'CONFIG_TINYUSB_MSC_BUFSIZE' was not declared"
        # No static rule catches every such guess: three separate idioms
        # (has_include probes, opt-in feature macros, foreign-platform trees)
        # each needed their own fix, and the cascade found a fourth path every
        # time. This is the fail-soft that does not need to be clairvoyant.
        # Cost: one extra build, and only on a build that is red today.
        # The quarantine may only IMPROVE things. If dropping a speculative
        # library does not produce a green build, the original failure is the
        # honest one to report: the retry's error is an artifact of our own
        # drop. ESPAsyncWebServer is the case that proved it — AsyncTCP is a
        # real, required dependency, it was named in the first build's errors
        # alongside a genuine offender, and dropping it turned a compile error
        # into "fatal error: AsyncTCP.h: No such file", which hides the actual
        # problem behind one we caused.
        original = result
        quarantined: list[str] = []
        rounds = 0
        while (
            not result.get('success')
            and not pure_idf
            and rounds < self._MAX_QUARANTINE_ROUNDS
        ):
            offenders = [
                o for o in self._quarantine_from_error(result, speculative_libs)
                if o not in quarantined
            ]
            if not offenders:
                break
            quarantined.extend(offenders)
            rounds += 1
            logger.warning(
                f'[espidf] build failed inside speculatively-merged '
                f'{offenders} — dropping and rebuilding '
                f'(round {rounds}/{self._MAX_QUARANTINE_ROUNDS})'
            )
            attempt = await _attempt_safe(
                None if pure_idf else allowed_libraries,
                denied=set(quarantined),
            )
            if attempt.get('success'):
                attempt['quarantined_libraries'] = list(quarantined)
                return attempt
            if not str(attempt.get('error') or '').strip():
                break
            # Keep going (the next round reads THIS attempt's errors), but the
            # reported failure stays the original one.
            result = attempt
        return original

    async def _compile_in_dir(
        self,
        project_dir: Path,
        files: list[dict],
        idf_target: str,
        progress_callback: Optional[ProgressCallback] = None,
        board_options: dict | None = None,
        spiffs_files: list[dict] | None = None,
        allowed_libraries: set[str] | None = None,
        libraries_dir: Path | None = None,
        arduino_mode: Optional[bool] = None,
        use_idf5: Optional[bool] = None,
        pure_idf: bool = False,
        board_fqbn: str | None = None,
        custom_wifi_ssids: list[str] | None = None,
        denied_libraries: set[str] | None = None,
        speculative_out: set[str] | None = None,
        cpu_nice: int | None = None,
        for_hardware: bool = False,
    ) -> dict:
        """Inner compile body: writes sketch + libs into `project_dir`,
        runs cmake + ninja, merges binaries. Caller is responsible for
        creating `project_dir` (with the template tree already copied in)
        and for managing its lifecycle (persistent vs tempfile).

        ``arduino_mode`` / ``use_idf5`` are decided by compile(); the
        defensive defaults below only serve direct test callers.

        pure_idf: the user's files are the IDF main component sources
        (app_main entry point) — no Arduino wrap, no Arduino libraries.
        The template's main/CMakeLists.txt picks its pure branch via the
        VELXIO_PURE_SKETCH env var set in _build_env.

        for_hardware: the image is for a real board. The sources are built
        as the user wrote them (no WiFi normalization); a successful result
        says `wifi_rewritten`, whether this build's sources were changed for
        the simulated networks, which is when a board needs a build of its
        own. It is read off what the normalizers returned HERE, inside the
        build: an overlay may hold a rewrite back (it wraps them, and knows
        the request only while this method runs), and nothing outside can
        tell what they will do.
        """
        # board_options is already normalised by compile() — defensive in
        # case _compile_in_dir is called directly from a test path.
        if board_options is None:
            board_options = self._normalize_options(None, idf_target)
        if arduino_mode is None:
            arduino_mode = self._arduino_supports_target(idf_target) and not pure_idf
        if use_idf5 is None:
            use_idf5 = self._use_idf5(idf_target, arduino_mode)

        # Render sdkconfig.defaults from the templated .in file using the
        # user's options. Overwrites the static file copied from the
        # template tree. Doing this BEFORE cmake configure means the new
        # CONFIG_* lines reach kconfig on its first read.
        rendered_sdkconfig = self._render_sdkconfig(
            board_options, _TEMPLATE_DIR, idf_target,
            use_idf5=use_idf5, arduino_mode=arduino_mode,
        )
        if pure_idf:
            # Without the arduino-esp32 component the CONFIG_ARDUINO_* /
            # CONFIG_AUTOSTART_ARDUINO symbols don't exist. kconfig only
            # warns on unknown symbols, but strip them so the generated
            # sdkconfig stays honest about what the build contains.
            rendered_sdkconfig = '\n'.join(
                line for line in rendered_sdkconfig.splitlines()
                if not line.startswith(('CONFIG_ARDUINO', 'CONFIG_AUTOSTART_ARDUINO'))
            ) + '\n'
        defaults_path = project_dir / 'sdkconfig.defaults'
        prev_defaults = (
            defaults_path.read_text(encoding='utf-8') if defaults_path.exists() else None
        )
        if prev_defaults != rendered_sdkconfig:
            defaults_path.write_text(rendered_sdkconfig, encoding='utf-8')
        # A defaults change drops the generated sdkconfig below, and a missing
        # sdkconfig is a missing configure input: ninja refuses to regenerate
        # ("needed by build.ninja, missing"), so that case must run cmake
        # explicitly. First build of a variant has no build.ninja anyway.
        force_configure = prev_defaults is not None and prev_defaults != rendered_sdkconfig
        # Set by _sync_managed_components below (one call per mode branch).
        manifest_changed = False


        # ESP-IDF only SEEDS sdkconfig from sdkconfig.defaults when sdkconfig is
        # ABSENT. Persistent build dirs live in the build volume and keep a
        # stale sdkconfig across image rebuilds, so a defaults change (a new
        # CONFIG_* shipped in the template, or different board options) would
        # otherwise never reach kconfig. Drop the generated sdkconfig when the
        # rendered defaults change so kconfig re-seeds from them on configure.
        # NOTHING may run between the defaults write above and this unlink: a
        # crash in between leaves defaults==rendered with a stale sdkconfig,
        # and the next run then never re-seeds (measured: the board_fqbn
        # NameError left CONSOLE_SECONDARY stale in a persistent dir).
        if prev_defaults is not None and prev_defaults != rendered_sdkconfig:
            (project_dir / 'sdkconfig').unlink(missing_ok=True)
            (project_dir / 'sdkconfig.old').unlink(missing_ok=True)

        # Board identity defines (velxio_board.cmake, included OPTIONAL by the
        # template's top CMakeLists BEFORE project() so they reach EVERY
        # component — `Serial`'s mapping is decided inside the arduino core's
        # own sources, a sketch-only define cannot move it). Going through a
        # file instead of an env var makes it a configure dependency: CMake
        # re-runs when it changes, env vars it silently ignores.
        board_cmake_lines = ['# generated by espidf_compiler — do not edit']
        if arduino_mode and not pure_idf and board_fqbn:
            flags = self._arduino_board_flags(board_fqbn)
            if flags['board']:
                macro = re.sub(r'[^A-Z0-9_]', '_', str(flags['board']).upper())
                board_cmake_lines.append(
                    f'add_compile_definitions(ARDUINO_{macro})'
                )
            if idf_target in self._USB_OTG_SERIAL_TARGETS:
                # The board as its definition has it, and as its "USB Mode"
                # menu says: `Serial` of the ESP-Mosaico is a TinyUSB CDC port
                # on its Type-C socket (USB OTG), the only port a user plugs
                # in, and the engine of this chip has that port. The four
                # definitions are the core's own (platform.txt,
                # build.extra_flags.<chip>).
                board_cmake_lines.append(
                    'add_compile_definitions('
                    f"ARDUINO_USB_MODE={1 if str(flags.get('usb_mode', '1')) == '1' else 0} "
                    f"ARDUINO_USB_CDC_ON_BOOT={int(bool(flags['cdc_on_boot']))} "
                    'ARDUINO_USB_MSC_ON_BOOT=0 ARDUINO_USB_DFU_ON_BOOT=0)'
                )
            elif flags['cdc_on_boot']:
                # USB_MODE is FORCED to 1 (HWCDC over USB-Serial-JTAG, the
                # boards.txt "USBMode=hwcdc" menu choice) even when the board's
                # default is 0 (USB-OTG/TinyUSB): the engines of these chips
                # model the Serial-JTAG console; the OTG device stack they do not.
                board_cmake_lines.append(
                    'add_compile_definitions(ARDUINO_USB_CDC_ON_BOOT=1 ARDUINO_USB_MODE=1)'
                )
            if board_options['psram'] != 'disabled':
                # As the core's own boards do (build.defines=-DBOARD_HAS_PSRAM).
                # Without it a String stops at 65,535 characters and a sketch
                # that asks #ifdef BOARD_HAS_PSRAM takes the wrong branch.
                board_cmake_lines.append('add_compile_definitions(BOARD_HAS_PSRAM)')
        board_cmake = '\n'.join(board_cmake_lines) + '\n'
        board_cmake_path = project_dir / 'velxio_board.cmake'
        prev_board_cmake = (
            board_cmake_path.read_text(encoding='utf-8') if board_cmake_path.exists() else None
        )
        if prev_board_cmake != board_cmake:
            board_cmake_path.write_text(board_cmake, encoding='utf-8')

        # partitions.csv: the project's own when it has a usable one, else
        # the table of the selected scheme.
        partition_csv = self._partition_csv_for(files, board_options, progress_callback)
        _write_if_changed(project_dir / 'partitions.csv', partition_csv)

        # The sketch: every .ino tab as one text (see _ino_sketch).
        main_content, entry_file = _ino_sketch(files)

        # ── The networks the simulated radios broadcast ──────────────────
        # Every radio (the QEMU fork and the in-browser engines) beacons the
        # open networks in _VIRTUAL_WIFI_NETWORKS. A sketch that names one of
        # them keeps it; any other SSID becomes _QEMU_WIFI_SSID (Velxio-GUEST,
        # channel 6), the password is dropped (the networks are open), and the
        # compile log names every SSID that was swapped. A project with its own
        # access point parts (custom_wifi_ssids) defines its own airspace:
        # nothing is rewritten then. Nor for a real board (for_hardware), whose
        # air carries the network the sketch names: its sources are built as
        # written, a simulated network's name included.
        # Detect WiFi BEFORE normalization so the flag reflects the original sketch.
        # header -> display name of the library the resolver merged for it.
        # Declared at function scope: the success return reads it for EVERY
        # build mode, but only the Arduino-sketch branch fills it. Declaring
        # it inside that branch broke pure ESP-IDF compiles with
        # UnboundLocalError at the result step (2026-08-05 regression).
        merged_libs_report: dict[str, str] = {}
        _all_text = '\n'.join(f.get('content', '') for f in files)
        # The SSIDs the normalizers swapped for the default network.
        wifi_replaced: list[str] = []
        # Whether the normalizers changed any source: the simulator's build
        # is then not what a real board should run.
        wifi_rewritten = False
        normalize_wifi = not custom_wifi_ssids and not for_hardware
        if pure_idf:
            has_wifi = self._detect_idf_wifi_usage(_all_text)
        else:
            # Scan the WHOLE project, not just the entry sketch. A header that
            # includes WiFi.h is as much a WiFi project as an .ino that does,
            # and judging it WiFi-less used to be fatal: the QEMU worker then
            # left the radio out of the machine and the firmware's first touch
            # of the MAC panicked with LoadStorePIFAddrError (issue #260).
            # The pure-IDF branch above always read every file; this one had
            # been reading only main_content.
            has_wifi = self._detect_wifi_usage(_all_text)
            # Normalization reads every source the build compiles, rewritten
            # together: the .ino tabs (main_content) and the headers and
            # .c/.cpp files written beside them. The SSID WiFi.begin() is
            # given is often defined in another file (a secrets.h); reading
            # the tabs alone left it untouched (velxio/velxio-prod#191).
            if normalize_wifi:
                user_sources = _wifi_user_sources(files)
                written = [main_content] + [str(f.get('content', '')) for f in user_sources]
                rewritten = self._normalize_wifi_sources(written, wifi_replaced)
                wifi_rewritten = rewritten != written
                main_content = rewritten[0]
                copies = {
                    id(f): {**f, 'content': content}
                    for f, content in zip(user_sources, rewritten[1:])
                }
                files = [copies.get(id(f), f) for f in files]
                entry_file = copies.get(id(entry_file), entry_file)

        # Arduino-as-component only when compile() decided so: the core must
        # support the target (esp32c6 needs an arduino-esp32 3.x core the
        # server doesn't ship) AND the code must be an actual sketch (plain
        # ESP-IDF programs with their own app_main build pure-IDF on v5).
        # Which arduino core this build uses (3.x on v5, 2.x on v4.4).
        arduino_core_path = self._arduino_path_for(use_idf5) if arduino_mode else ''

        if pure_idf:
            # Pure ESP-IDF mode (issue #139): the user's files ARE the main
            # component sources — app_main() entry point, IDF APIs, compiled
            # by the template CMake's VELXIO_PURE_SKETCH glob branch. No
            # Arduino wrap, no velxio_compat.h, no Arduino libraries.
            main_dir = project_dir / 'main'
            # Template / other-mode leftovers must not reach the pure glob
            # (main.cpp would drag in setup()/loop() references; a stale
            # sketch.ino.cpp would redefine symbols). Deleted BEFORE writing
            # so a user file with the same name wins.
            for leftover in ('main.c', 'main.cpp', 'sketch.ino.cpp', 'sketch_translated.c'):
                (main_dir / leftover).unlink(missing_ok=True)
            wrote_any = False
            for f in files:
                # basename() the client-supplied name so it can't escape main/
                name = PurePosixPath(str(f.get('name') or '').replace('\\', '/')).name
                if not name:
                    continue
                if str(f.get('name') or '') == USER_PARTITIONS_NAME:
                    continue  # the partition table: see _partition_csv_for
                content = f.get('content', '')
                if has_wifi and normalize_wifi:
                    normalized = self._normalize_wifi_for_qemu_idf(content, wifi_replaced)
                    wifi_rewritten = wifi_rewritten or normalized != content
                    content = normalized
                (main_dir / name).write_text(content, encoding='utf-8')
                wrote_any = True
            if not wrote_any:
                return {
                    'success': False,
                    'error': 'No source files provided.',
                    'stdout': '',
                    'stderr': '',
                }
            # Registry components the sources #include (esp_lcd_st77916 for
            # the VoCat display example, etc.) — same resolution the arduino
            # branch gets; without the manifest the header simply does not
            # exist and the build dies at the first #include.
            pure_src = '\n'.join(
                str(f.get('content', '')) for f in files if str(f.get('name', '')).endswith(
                    ('.ino', '.cpp', '.c', '.h', '.hpp')
                )
            )
            manifest_changed = self._sync_managed_components(
                project_dir, self._detect_managed_components(pure_src, idf_target, plain_idf=True),
            )
        elif arduino_mode:
            # Arduino-as-component mode: copy sketch as .cpp
            sketch_cpp = project_dir / 'main' / 'sketch.ino.cpp'
            # Prepend Arduino.h, and — ONLY on the 2.x core — velxio_compat.h,
            # which shims the 3.x LEDC API (ledcAttach, …) onto 2.0.17. On the
            # 3.x core those APIs are real functions, so including the shim
            # would REDEFINE ledcAttach (its `#if !defined(ledcAttach)` guard
            # doesn't fire — a function isn't a macro) and break the build.
            compat_include = '' if use_idf5 else '#include "velxio_compat.h"\n'
            if '#include' not in main_content or 'Arduino.h' not in main_content:
                main_content = (
                    '#include "Arduino.h"\n' + compat_include + main_content
                )
            elif compat_include:
                main_content = main_content.replace(
                    '#include "Arduino.h"',
                    '#include "Arduino.h"\n' + compat_include.rstrip('\n'),
                    1,
                )
            # arduino-cli injects ctags prototypes; this path must too, or
            # helpers defined after loop() fail with "not declared in this
            # scope". Applied AFTER the prepends so #line stays accurate.
            main_content = generate_ino_prototypes(main_content)
            sketch_cpp.write_text(main_content, encoding='utf-8')

            # Copy additional files (.h, .cpp): flattened into main/, a name the
            # template owns renamed, a custom app_main() replacing the wrapper.
            # See _write_arduino_user_files for the 2026-09-15 outage.
            files_error = _write_arduino_user_files(
                project_dir / 'main', files, entry_file, progress_callback,
            )
            if files_error is not None:
                return {
                    'success': False,
                    'error': files_error,
                    'stdout': '',
                    'stderr': '',
                }
            if for_hardware:
                # A real board: loop() back to back, as in the Arduino IDE.
                _wrapper_for_hardware(project_dir / 'main' / 'main.cpp')

            # Remove the pure-C main to avoid conflict
            main_c = project_dir / 'main' / 'main.c'
            if main_c.exists():
                main_c.unlink()
            sketch_translated = project_dir / 'main' / 'sketch_translated.c'
            if sketch_translated.exists():
                sketch_translated.unlink()

            # ── Resolve external Arduino libraries as IDF components ──────
            # arduino-cli installs libraries in ~/Arduino/libraries/ but the
            # ESP-IDF build system does not scan that path. We create a
            # user_libs/ directory where each external library becomes a
            # proper ESP-IDF component with its own CMakeLists.txt and
            # INCLUDE_DIRS. The root CMakeLists.txt (template) adds user_libs
            # to EXTRA_COMPONENT_DIRS so ESP-IDF discovers them automatically.
            #
            # Scan the .ino AND every user-supplied .h/.hpp/.c/.cpp so
            # transitive includes inside project headers (e.g. Common.h
            # → <ESP32Servo.h>) are picked up. Previously only main_content
            # was scanned, so libs only referenced from project headers
            # never reached _resolve_library_components and the build
            # died with "fatal error: ESP32Servo.h: No such file".
            own_names = {PurePosixPath(str(_f.get('name') or '').replace('\\', '/')).name
                         for _f in files}
            ext_headers_set: set[str] = set(
                self._detect_external_includes(main_content, own_names)
            )
            for _f in files:
                if _f.get('name', '').endswith(('.h', '.hpp', '.ino', '.c', '.cpp')):
                    ext_headers_set.update(
                        self._detect_external_includes(_f.get('content', ''), own_names)
                    )
            ext_headers = list(ext_headers_set)
            component_names: list[str] = []
            # merged_libs_report (function scope) is fed back to the client
            # on scan-all success so the project manifest can be
            # auto-completed (79% of projects compile with an empty manifest
            # today; this migrates them one green build at a time).
            # arduino-esp32 component name (directory basename of ARDUINO_ESP32_PATH)
            arduino_comp_name = Path(arduino_core_path).name if arduino_core_path else 'arduino-esp32'

            if ext_headers:
                user_libs_dir = project_dir / 'user_libs'
                user_libs_dir.mkdir(exist_ok=True)

                esp32_libs   = Path(arduino_core_path) / 'libraries' if arduino_core_path else None
                # P2.1e — when a per-compile library scope was materialized (the
                # manifest's libs symlinked from the content-addressed cache, with
                # a legacy-dir fallback), resolve from THAT instead of the shared
                # global volume. Falls back to the single global dir for scan-all
                # / OSS self-host.
                arduino_libs = libraries_dir or self._find_arduino_libraries_dir()

                # Heavy sync filesystem work (BFS header resolution + copying
                # thousands of library files — FastLED alone takes minutes).
                # Run it off the event loop like cmake/ninja below, or the
                # loop starves: /compile/start responses never flush and the
                # client dies on its 30s timeout while the build is fine.
                try:
                    component_names, _ = await asyncio.to_thread(
                        self._resolve_library_components,
                        ext_headers, arduino_libs, esp32_libs,
                        arduino_comp_name, user_libs_dir,
                        allowed_libraries=allowed_libraries,
                        merged_libs=merged_libs_report,
                        denied=denied_libraries,
                        speculative_out=speculative_out,
                        idf_target=idf_target,
                        idf5=bool(use_idf5),
                    )
                except PrecompiledLibraryError as exc:
                    # A library whose archive cannot link here (#214): say so
                    # now, instead of a full build ending in linker lines.
                    return {
                        'success': False,
                        'error': str(exc),
                        'stdout': '',
                        'stderr': exc.details,
                    }

            # Patch main/CMakeLists.txt — INCLUDE_DIRS for user_libs_all.
            # The single merged component means one entry covers all external headers.
            if component_names:  # always ['user_libs_all'] when any lib was found
                cmake_path = project_dir / 'main' / 'CMakeLists.txt'
                cmake_path.write_text(
                    main_cmake_with_user_libs(cmake_path.read_text(encoding='utf-8')),
                    encoding='utf-8',
                )
                logger.info('[espidf] Patched main CMakeLists: INCLUDE_DIRS += user_libs_all')

            # esp_camera.h used to come free: arduino-esp32 2.x shipped a precompiled
            # SDK with esp32-camera bundled under tools/sdk/<target>/include. The 3.x
            # component does NOT, and its manifest does not depend on it either, so the
            # move to 3.x silently broke every camera sketch with "esp_camera.h: No such
            # file or directory". Ask for it explicitly; the component manager fetches it
            # during the cmake configure and caches it in the build dir.
            sketch_src = '\n'.join(
                f.get('content', '') for f in files if str(f.get('name', '')).endswith(
                    ('.ino', '.cpp', '.c', '.h', '.hpp')
                )
            )
            manifest_changed = self._sync_managed_components(
                project_dir,
                self._without_merged_duplicates(
                    self._detect_managed_components(sketch_src), merged_libs_report
                ),
            )

            # Components that live in the IDF tree (esp_lcd, esp_mm...) need no
            # line here any more: main names no REQUIRES, so it depends on every
            # component in the build and their headers resolve on their own.
            # _detect_idf_components still feeds the build-dir identity.
        else:
            # Pure ESP-IDF mode (no Arduino component usable for this
            # target). Remove Arduino main.cpp to avoid conflict.
            main_cpp = project_dir / 'main' / 'main.cpp'
            if main_cpp.exists():
                main_cpp.unlink()

            # Pure-IDF sources need the same include->component resolution the
            # arduino branch gets (e.g. the VoCat display example includes
            # esp_lcd_st77916.h from the component registry).
            idf_src = '\n'.join(
                f.get('content', '') for f in files if str(f.get('name', '')).endswith(
                    ('.ino', '.cpp', '.c', '.h', '.hpp')
                )
            )
            manifest_changed = self._sync_managed_components(
                project_dir, self._detect_managed_components(idf_src, idf_target, plain_idf=True),
            )

            if self._contains_app_main(main_content):
                # The user's code is already a plain ESP-IDF program —
                # compile it verbatim (the template's main.c #includes
                # sketch_translated.c).
                (project_dir / 'main' / 'sketch_translated.c').write_text(
                    main_content, encoding='utf-8'
                )
                logger.info(
                    '[espidf] app_main detected — compiling as plain ESP-IDF C'
                )
            elif self.has_arduino:
                # An Arduino core IS installed, it just cannot build this
                # target (arduino-esp32 2.x has no esp32c6 support). Refuse
                # honestly instead of pattern-translating the sketch into
                # something that doesn't do what the user wrote.
                core_ver = self._arduino_core_version() or 'unknown'
                return {
                    'success': False,
                    'error': (
                        f'Arduino sketches are not supported on {idf_target} '
                        f'yet: the installed arduino-esp32 core '
                        f'(v{core_ver}) has no {idf_target} support — that '
                        f'needs arduino-esp32 3.x (ESP-IDF 5.x based), which '
                        f'is not installed on this server. Meanwhile you can '
                        f'write the program as plain ESP-IDF C: define '
                        f'`void app_main(void)` and use IDF APIs '
                        f'(driver/gpio.h, freertos/task.h, ...) — those '
                        f'compile and run today.'
                    ),
                    'stdout': '',
                    'stderr': '',
                }
            else:
                # Legacy fallback: no Arduino component installed at all —
                # translate the common Arduino WiFi/WebServer patterns.
                translated = self._translate_sketch_to_espidf(main_content)
                (project_dir / 'main' / 'sketch_translated.c').write_text(
                    translated, encoding='utf-8'
                )

        # Build using cmake + ninja (more portable than idf.py on Windows)
        build_dir = project_dir / 'build'
        build_dir.mkdir(exist_ok=True)

        # main/CMakeLists.txt is a configure input too. It came back from the
        # template at prepare and was patched above (user_libs_all, IDF
        # components), so its bytes usually equal the previous build's while
        # its mtime says "new" - and ninja then re-runs the whole configure.
        # Measured 2026-09-05 on the prod volume: every warm variant with a
        # library reconfigured on every build (build.ninja 20-40 s younger
        # than the freshly patched file), so the warm skip only ever paid off
        # for bare sketches. Hand the file its previous mtime when unchanged.
        # This runs BEFORE the source-set bump below so that bump still wins.
        _restore_mtime_if_unchanged(
            project_dir / 'main' / 'CMakeLists.txt', project_dir / _MAIN_CMAKE_STASH,
        )

        # The template's main/CMakeLists.txt globs main/*.c and *.cpp without
        # CONFIGURE_DEPENDS (ESP-IDF evaluates component CMakeLists in script
        # mode, where it is rejected), so cmake only re-globs on a configure.
        # Record the set of compilable sources per build; when it differs from
        # the last build's, bump main/CMakeLists.txt so ninja's RERUN_CMAKE
        # rule re-runs cmake and the new (or removed) file reaches the graph.
        main_dir = project_dir / 'main'
        try:
            source_set = '\n'.join(sorted(
                p.name for p in main_dir.iterdir() if p.suffix in ('.c', '.cpp')
            ))
        except OSError:
            source_set = ''
        source_marker = project_dir / '.velxio-sources'
        prev_source_set = (
            source_marker.read_text(encoding='utf-8') if source_marker.exists() else None
        )
        if prev_source_set != source_set:
            source_marker.write_text(source_set, encoding='utf-8')
            if prev_source_set is not None:
                try:
                    os.utime(main_dir / 'CMakeLists.txt', None)
                except OSError:
                    pass
                logger.info('[espidf] source set changed; cmake will re-glob main/')

        # Name every SSID the build swapped for the default network in the
        # compile log, which the user reads; the MicroPython shim says the same
        # on the serial monitor. Without it the rewrite reached the backend log
        # only (velxio/velxio-prod#177).
        for note in _wifi_rewrite_notes(wifi_replaced):
            logger.info(f'[espidf] {note.strip()}')
            if progress_callback is not None:
                try:
                    progress_callback(note)
                except Exception:
                    pass

        # Last step before cmake/ninja see the tree: every recreated input
        # whose content changed gets an mtime ninja cannot ignore, and a copy
        # that moved an unchanged file into the past gets its old mtime back.
        try:
            moved = await asyncio.to_thread(_advance_changed_inputs, project_dir)
            if moved:
                logger.info(f'[espidf] {moved} changed input(s) given a new mtime')
        except Exception:
            logger.exception(f'[espidf] could not check input digests in {project_dir}')

        # A warm build dir skips the explicit configure: ninja re-runs cmake by
        # itself when any configure input changed (partitions.csv,
        # velxio_board.cmake, sdkconfig, every CMakeLists.txt, the managed
        # components' manifests). Measured 2026-09-04: the configure was 18 of
        # the 25 s of a warm esp32 build under load, and ninja then ran ~10
        # steps. VELXIO_ESPIDF_ALWAYS_CONFIGURE=1 restores the old behaviour.
        #
        # Ninja only knows the inputs the LAST configure saw. A main manifest
        # that did not exist then (this sketch is the first in the dir to
        # need a registry component) is invisible to it, so that case runs
        # the configure explicitly; so does a manifest that went away, since
        # a missing input is not something to rely on ninja regenerating.
        if manifest_changed:
            force_configure = True
        # A managed component left without its hash file (an interrupted copy,
        # velxio/velxio-prod#215) fails every configure of this variant until
        # it is copied again: the explicit configure below removes it first and
        # has the component manager copy it back.
        if _broken_managed_components(project_dir):
            force_configure = True
        configure_skipped = (
            not _ALWAYS_CONFIGURE
            and not force_configure
            and (build_dir / 'build.ninja').is_file()
            and (build_dir / 'CMakeCache.txt').is_file()
        )
        env = self._build_env(
            idf_target, use_idf5=use_idf5, arduino_mode=arduino_mode,
            pure_idf=pure_idf,
        )
        if for_hardware:
            # The objects of this build hold the user's network: ccache
            # serves the ones it has (the core, the libraries) and keeps none.
            env['CCACHE_READONLY'] = '1'

        # Step 1: cmake configure
        cmake_cmd = [
            'cmake',
            '-G', 'Ninja',
            '-Wno-dev',
            f'-DIDF_TARGET={idf_target}',
            # No CMAKE_BUILD_TYPE, as idf.py passes none: "Release" added
            # -DNDEBUG to every file, so assert() and ESP_ERROR_CHECK() did
            # nothing and a program ran on past an error that stops it, with a
            # message, on a board.
            f'-DSDKCONFIG_DEFAULTS={project_dir / "sdkconfig.defaults"}',
            # IDF re-validates its python env on every configure (~1s of a
            # ~9s configure). The image pins that env at build time and the
            # entrypoint has already exercised it, so tell IDF it was checked
            # externally - the same escape hatch idf.py uses for itself.
            '-DPYTHON_DEPS_CHECKED=1',
            str(project_dir),
        ]

        # ccache: ESP-IDF's tools/cmake/project.cmake enables ccache iff
        # the CMake variable `CCACHE_ENABLE` is truthy. We don't go through
        # `idf.py` (which would translate the env var for us), so wire it
        # in here. Default ON; set IDF_CCACHE_ENABLE=0 in the env to
        # bypass without rebuilding the image.
        if os.environ.get('IDF_CCACHE_ENABLE', '1') not in ('0', 'false', 'False', ''):
            cmake_cmd.append('-DCCACHE_ENABLE=1')

        # IDF 5.x configure does more work per cold run (component manager,
        # per-target tool checks) — give it more headroom than the 4.4 flow.
        cmake_timeout = int(os.environ.get('VELXIO_CMAKE_TIMEOUT_S') or (300 if use_idf5 else 120))

        def _run_cmake():
            return _run_with_streaming(
                cmake_cmd,
                cwd=str(build_dir),
                env=env,
                timeout=cmake_timeout,
                progress_callback=progress_callback,
                nice=cpu_nice,
            )

        cmake_result = _RunResult(returncode=0, stdout='', stderr='')
        component_cache = _component_cache_dir(env)

        async def _configure() -> dict | None:
            """The explicit cmake configure, under the component-manager lock
            when it may fetch (see _component_manager_lock). Returns an error
            result, or None."""
            repaired = await asyncio.to_thread(_repair_managed_components, project_dir)
            if repaired:
                logger.warning(
                    f'[espidf] managed component(s) {repaired} in {project_dir} had no '
                    f'valid .component_hash (an interrupted copy); removed so the '
                    f'component manager copies them again'
                )
                if progress_callback is not None:
                    try:
                        progress_callback(
                            f'[velxio] fetching ESP-IDF component(s) {", ".join(repaired)} '
                            f'again (an earlier copy was interrupted)\n'
                        )
                    except Exception:
                        pass
            if _configure_may_fetch(project_dir, build_dir, manifest_changed or bool(repaired)):
                async with _component_manager_lock(component_cache, progress_callback):
                    return await _configure_steps(fetch_locked=True)
            return await _configure_steps(fetch_locked=False)

        async def _configure_steps(fetch_locked: bool) -> dict | None:
            nonlocal cmake_result
            logger.info(f'[espidf] cmake: {" ".join(cmake_cmd)}')
            configure_t0 = time.monotonic()
            try:
                cmake_result = await asyncio.to_thread(_run_cmake)
            except subprocess.TimeoutExpired:
                logger.error(
                    f'[espidf] cmake configure timed out after {cmake_timeout}s '
                    f'in {build_dir}'
                )
                return {
                    'success': False,
                    'error': f'ESP-IDF cmake configure timed out ({cmake_timeout}s)',
                    'stdout': '',
                    'stderr': '',
                }

            if cmake_result.returncode != 0:
                # A managed component left half-copied by an interrupted or
                # concurrent configure makes the component manager refuse the
                # whole variant for good ("is corrupted"). The copy in its own
                # cache is intact, so drop the variant's copies and configure
                # once more instead of failing every compile of this variant
                # until the dir is deleted by hand.
                corrupt = _corrupt_managed_component(cmake_result.stderr)
                if corrupt and _heal_corrupt_managed_components(project_dir, build_dir):
                    logger.warning(
                        f'[espidf] managed component "{corrupt}" corrupted in '
                        f'{project_dir}; dropped managed_components/ and reconfiguring'
                    )
                    try:
                        # The copies are gone: this configure fetches them all.
                        async with (
                            contextlib.nullcontext() if fetch_locked
                            else _component_manager_lock(component_cache, progress_callback)
                        ):
                            cmake_result = await asyncio.to_thread(_run_cmake)
                    except subprocess.TimeoutExpired:
                        return {
                            'success': False,
                            'error': f'ESP-IDF cmake reconfigure timed out ({cmake_timeout}s)',
                            'stdout': '',
                            'stderr': '',
                        }
            if cmake_result.returncode != 0:
                logger.error(f'[espidf] cmake failed:\n{cmake_result.stderr}')
                return {
                    'success': False,
                    'error': 'ESP-IDF cmake configure failed',
                    'stdout': cmake_result.stdout,
                    'stderr': cmake_result.stderr,
                }

            # The ESP32-P4 used to get a patched copy of esp_hosted here, for a
            # race of 2.12.12. Espressif corrected it in 2.12.13 and the image
            # pins 2.13.1, where the patch found nothing to change; but as long
            # as the copy did not exist, every warm P4 build configured again.
            # _override_esp_hosted_with_race_fix is no longer called.
            _timing_note(configure_ms=int((time.monotonic() - configure_t0) * 1000))
            return None

        if configure_skipped:
            logger.info('[espidf] warm build dir: skipping cmake configure')
            if progress_callback is not None:
                try:
                    progress_callback('[velxio] build dir is warm; skipping cmake configure\n')
                except Exception:
                    pass
        else:
            configure_error = await _configure()
            if configure_error is not None:
                return configure_error
        _timing_note(configure_skipped=configure_skipped)

        # Step 2: ninja build
        ninja_cmd = ['ninja'] + _ninja_parallelism_args()
        logger.info(f'[espidf] Building with {" ".join(ninja_cmd)}...')

        # Cold ESP-IDF builds with external Arduino libraries (e.g. Adafruit
        # BMP280 + BusIO + Unified Sensor → ~1480 build steps) regularly take
        # 5-7 minutes on modest hardware. 300s used to cut them off at 98%;
        # bump to 600s so first-run cold compiles complete. Subsequent
        # builds reuse ninja's cache and finish in seconds.
        NINJA_TIMEOUT_S = int(os.environ.get('VELXIO_NINJA_TIMEOUT_S') or 600)

        def _run_ninja():
            return _run_with_streaming(
                ninja_cmd,
                cwd=str(build_dir),
                env=env,
                timeout=NINJA_TIMEOUT_S,
                progress_callback=progress_callback,
                nice=cpu_nice,
            )

        ninja_t0 = time.monotonic()
        try:
            ninja_result = await asyncio.to_thread(_run_ninja)
            if (
                configure_skipped
                and ninja_result.returncode != 0
                and _ninja_failure_wants_configure(ninja_result)
            ):
                # The fast path trusted the warm dir and ninja's own cmake
                # re-run could not cope (a deleted input, a corrupted managed
                # component, a stale cache). Do what the slow path would have
                # done from the start, once, then build again.
                logger.warning(
                    '[espidf] ninja could not regenerate the warm build dir; '
                    'falling back to an explicit configure'
                )
                _timing_note(configure_fallback=True)
                configure_error = await _configure()
                if configure_error is not None:
                    return configure_error
                ninja_result = await asyncio.to_thread(_run_ninja)
            if (
                ninja_result.returncode != 0
                and arduino_mode
                and (project_dir / 'main' / 'main.cpp').is_file()
                and _missing_app_main(ninja_result.stdout + '\n' + ninja_result.stderr)
            ):
                # The template wrapper is in main/ and still nothing defined
                # app_main: an object in this shared dir was built from other
                # content (the 2026-09-15 outage). _advance_changed_inputs
                # should make that impossible; if it ever happens anyway, drop
                # the main component's objects and link again, once, instead of
                # failing every build of the variant until someone deletes them.
                logger.error(
                    f'[espidf] wrapper-missing link in {project_dir}; '
                    'rebuilding the main component'
                )
                _timing_note(app_main_heal=True)
                main_build = build_dir / 'esp-idf' / 'main'
                shutil.rmtree(main_build / 'CMakeFiles' / '__idf_main.dir', ignore_errors=True)
                (main_build / 'libmain.a').unlink(missing_ok=True)
                ninja_result = await asyncio.to_thread(_run_ninja)
        except subprocess.TimeoutExpired:
            # Silent before — a 600s failure left no server-side trace at all,
            # so a slow-box incident (2026-08-17: cold S3 variant, ccache
            # missing on every object) had to be reconstructed from the
            # variant's .ninja_log. Say where it happened and how far it got.
            done_steps = _ninja_log_step_count(build_dir)
            logger.error(
                f'[espidf] ninja build timed out after {NINJA_TIMEOUT_S}s in '
                f'{build_dir} ({done_steps} steps logged)'
            )
            return {
                'success': False,
                # ninja is incremental and the variant dir persists: the
                # objects built so far are kept, so retrying picks up where
                # this attempt stopped instead of starting over.
                'error': (
                    f'ESP-IDF build timed out ({NINJA_TIMEOUT_S}s) — the partial '
                    f'build is kept; compile again to resume where it stopped'
                ),
                'stdout': '',
                'stderr': '',
            }

        _timing_note(ninja_ms=int((time.monotonic() - ninja_t0) * 1000))
        all_stdout = cmake_result.stdout + '\n' + ninja_result.stdout
        all_stderr = cmake_result.stderr + '\n' + ninja_result.stderr

        # Filter out expected but ugly warnings from stderr (e.g. absent git, cmake deprecation)
        filtered_stderr_lines = []
        for line in all_stderr.splitlines():
            if 'fatal: not a git repository' in line:
                continue
            if 'CMake Deprecation Warning' in line:
                continue
            if 'Compatibility with CMake' in line:
                continue
            filtered_stderr_lines.append(line)
        all_stderr = '\n'.join(filtered_stderr_lines)

        if ninja_result.returncode != 0:
            # Extract the actual compiler errors from ninja's stdout.
            # Ninja prints failed job blocks in stdout:
            #   FAILED: path/to/file.obj
            #   <compiler command>
            #   sketch.ino.cpp:5:10: fatal error: DHT.h: No such file or directory
            #   compilation terminated.
            #   ninja: build stopped: subcommand failed.
            stdout_lines = ninja_result.stdout.split('\n')
            error_lines: list[str] = []
            in_failed_block = False
            for line in stdout_lines:
                stripped = line.strip()
                if stripped.startswith('FAILED:') or stripped == 'ninja: build stopped: subcommand failed.':
                    in_failed_block = True
                    error_lines.append(line)
                    continue
                # Next [N/M] progress line ends the block
                if in_failed_block and stripped.startswith('[') and '/' in stripped and ']' in stripped:
                    in_failed_block = False
                if in_failed_block:
                    error_lines.append(line)
                elif ': error:' in line or 'fatal error:' in line.lower():
                    # Explicit compiler error outside a FAILED block
                    error_lines.append(line)

            extracted = '\n'.join(l for l in error_lines if l.strip())

            # First non-FAILED, non-command error line → short summary for toolbar
            summary = 'ESP-IDF build failed'
            for l in error_lines:
                s = l.strip()
                if s and not s.startswith('FAILED:') and not s.startswith('ninja:') and not s.startswith('/') and 'error:' in s.lower():
                    summary = s
                    break
            if summary == 'ESP-IDF build failed' and error_lines:
                # Fall back to first non-empty error line
                for l in error_lines:
                    if l.strip() and not l.strip().startswith('FAILED:'):
                        summary = l.strip()
                        break

            # What idf.py prints under an error and this service, which calls
            # cmake and ninja itself, never showed: ESP-IDF's own hints ("the
            # legacy ADC driver is removed, use ..."), and a few of ours.
            hint_mode = 'arduino' if arduino_mode else ('espidf' if pure_idf else 'app_main')
            hints = espidf_messages.build_hints(extracted or all_stderr, env.get('IDF_PATH', ''), hint_mode)
            if hints:
                extracted = (extracted + '\n' + '\n'.join(hints)).strip()

            # Put extracted errors in stderr so the console highlights them
            combined_stderr = (extracted + '\n\n' + all_stderr).strip() if extracted else all_stderr

            # A build for a real board holds the user's WiFi credentials, and
            # a diagnostic quotes its source line: the server log gets the
            # output without the user's text (_log_tail). The user reads it
            # whole.
            logger.error(
                # Dir and mode on the header: a missing app_main in a pure
                # ESP-IDF build is the user's own error, in Arduino mode it
                # means a poisoned dir (scripts watching the log tell them apart).
                f'[espidf] ninja build failed in {project_dir} '
                f'mode={"arduino" if arduino_mode else "pure-idf"} (stdout):\n'
                f'{_log_tail(ninja_result.stdout, 4000, user_text=not for_hardware)}'
            )
            logger.error(
                '[espidf] ninja build failed (stderr):\n'
                + _log_tail(ninja_result.stderr, 2000, user_text=not for_hardware)
            )
            return {
                'success': False,
                'error': summary,
                'stdout': all_stdout,
                'stderr': combined_stderr,
            }

        # Step 3: Build the SPIFFS partition image (if files were uploaded
        # and the partition scheme has a filesystem region). Skipped silently
        # when mkspiffs isn't installed — see _build_spiffs_image.
        flash_size_bytes = self._FLASH_SIZE_BYTES.get(
            board_options['flashSize'], 4 * 1024 * 1024,
        )
        fs_partition = self._find_filesystem_partition(partition_csv)
        spiffs_bin: Optional[Path] = None
        spiffs_offset = 0
        if spiffs_files:
            try:
                spiffs_bin = self._build_spiffs_image(
                    project_dir,
                    spiffs_files,
                    fs_partition['size'] if fs_partition else 0,
                )
            except ValueError as exc:
                return {
                    'success': False,
                    'error': str(exc),
                    'stdout': all_stdout,
                    'stderr': all_stderr,
                }
            if spiffs_bin is not None and fs_partition is not None:
                spiffs_offset = fs_partition['offset']

        # Step 4: Merge binaries into flash image
        try:
            merged_path = self._merge_flash_image(
                build_dir, idf_target,
                flash_size_bytes=flash_size_bytes,
                spiffs_bin=spiffs_bin,
                spiffs_offset=spiffs_offset,
            )
        except FileNotFoundError as exc:
            return {
                'success': False,
                'error': f'Binary merge failed: {exc}',
                'stdout': all_stdout,
                'stderr': all_stderr,
            }
        except ValueError as exc:
            return {
                'success': False,
                'error': str(exc),
                'stdout': all_stdout,
                'stderr': all_stderr,
            }

        binary_b64 = base64.b64encode(merged_path.read_bytes()).decode('ascii')
        logger.info(f'[espidf] Compilation successful — {len(binary_b64) // 1024} KB (base64), has_wifi={has_wifi}')

        # The flash line arduino-cli prints, on the live log too, so a fresh
        # ESP32 build reads like an Uno build and like its cached copy.
        try:
            app_bytes = (build_dir / 'velxio-sketch.bin').stat().st_size
        except OSError:
            app_bytes = 0
        size_line = _app_size_line(app_bytes, partition_csv) if app_bytes else None
        if size_line and progress_callback is not None:
            try:
                progress_callback(size_line + '\n')
            except Exception:
                pass
        all_stdout = _success_stdout(all_stdout, app_bytes, partition_csv if app_bytes else '', wifi_replaced)

        result_ok: dict = {
            'success': True,
            'hex_content': None,
            'binary_content': binary_b64,
            'binary_type': 'bin',
            'has_wifi': has_wifi,
            'wifi_rewritten': wifi_rewritten,
            'stdout': all_stdout,
            'stderr': all_stderr,
        }
        # Scan-all build (no manifest): tell the client exactly which
        # libraries the build really used, shaped like the existing
        # manifest_suggested_libraries ({header: [candidates]}) so one
        # consumer handles both this and the incomplete-manifest retry.
        if allowed_libraries is None and merged_libs_report:
            result_ok['manifest_incomplete'] = True
            result_ok['manifest_suggested_libraries'] = {
                h: [name] for h, name in merged_libs_report.items()
            }
        return result_ok


# Singleton instance
espidf_compiler = ESPIDFCompiler()
