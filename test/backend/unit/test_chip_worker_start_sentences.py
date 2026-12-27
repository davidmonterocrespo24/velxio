"""
A chip the worker cannot start says why in the compile's sentence, also in
the worker as production starts it (velxio-prod #526).

A module the compile did not check can still reach a worker (one compiled
before the check, or built another way), and the runtime says why it cannot
start in chip_module_check's words: NO_CHIP_SETUP for a module without
chip_setup, missing_imports_sentence for one that imports a function no
simulator defines (velxio-prod #500). It imported them from
app.services.chip_module_check at the moment it raised them. Production
starts the QEMU workers as scripts with no PYTHONPATH (esp32_lib_manager.py):
there `app` cannot be imported and a worker loads the runtime from its file,
so that import raised, and the Output panel showed "No module named 'app'"
under the chip. The runtime now loads chip_module_check once, with itself:
from the package when `app` imports, from the file beside it when it does
not.

Two levels, on the repro suite's rig (test_board_buses_repro_worker.py):
- the ESP32 worker, unmodified, with `app` importable (as the tests run it)
  and not (as production starts it): the load error the tab shows;
- the runtime loaded from its file as that worker loads it, in the same child
  with `app` not importable (fixtures/board_buses_worker/runtime_probe.py):
  where its chip_module_check comes from, and what each chip is told.

The chips are written here as WAT and assembled with wasmtime.
"""
from __future__ import annotations

import base64
from pathlib import Path

import pytest

wasmtime = pytest.importorskip("wasmtime")

from app.services import chip_module_check  # noqa: E402
from app.services import wasm_chip_runtime as wcr  # noqa: E402
from app.services.chip_module_check import NO_CHIP_SETUP, missing_imports_sentence  # noqa: E402

from .test_board_buses_repro_worker import BACKEND, FIXTURES, Worker  # noqa: E402

# No chip_setup: a module the compile did not check.
NO_SETUP = '(module (import "env" "memory" (memory 1)))'
# Its chip_setup calls helper(), which neither the chip nor any simulator defines.
CALLS_UNDEFINED = """(module
  (import "env" "memory" (memory 1))
  (import "env" "helper" (func $helper))
  (func (export "chip_setup") (call $helper)))"""
UNDEFINED = missing_imports_sentence(["env.helper"])
# A chip that starts.
STARTS = '(module (import "env" "memory" (memory 1)) (func (export "chip_setup")))'

# How the tests run the worker, and how production starts it.
MODES = [pytest.param(True, id="app-importable"), pytest.param(False, id="as-production")]


def record(wat: str, component_id: str, pin: int = 400) -> dict:
    return {
        "sensor_type": "custom-chip", "pin": pin,
        "wasm_b64": base64.b64encode(wasmtime.wat2wasm(wat)).decode("ascii"),
        "attrs": {}, "component_id": component_id, "pin_map": {}, "nets": [],
    }


@pytest.fixture()
def worker(tmp_path):
    made = []

    def make(**kw):
        w = Worker(tmp_path, **kw)
        made.append(w)
        return w

    yield make
    for w in made:
        w.close()


def load_errors(w) -> list[tuple[str, str | None]]:
    return [(e["error"], e.get("component_id"))
            for e in w.events("chip_error") if e.get("where") == "load"]


@pytest.mark.parametrize("app_importable", MODES)
def test_a_chip_without_chip_setup_is_told_so(worker, app_importable):
    w = worker(sensors=[record(NO_SETUP, "chip-1")], app_importable=app_importable)
    w.boot()
    assert w.wait_for(lambda: load_errors(w))
    assert load_errors(w) == [(NO_CHIP_SETUP, "chip-1")]


@pytest.mark.parametrize("app_importable", MODES)
def test_a_chip_that_calls_a_function_no_simulator_defines_is_told_which(worker, app_importable):
    w = worker(sensors=[record(CALLS_UNDEFINED, "chip-2")], app_importable=app_importable)
    w.boot()
    assert w.wait_for(lambda: load_errors(w))
    assert load_errors(w) == [(UNDEFINED, "chip-2")]


def test_the_runtime_from_its_file_loads_the_check_beside_it_once(worker):
    """The loader where `app` cannot be imported: chip_module_check comes from
    the file beside the runtime, and is entered in sys.modules, so the copy of
    the runtime the worker loads again for the next chip finds the same one.
    No `app` module is imported on the way."""
    w = worker(sensors=[record(NO_SETUP, "chip-1"),
                        record(CALLS_UNDEFINED, "chip-2", pin=401),
                        record(STARTS, "chip-3", pin=402)],
               app_importable=False, script=FIXTURES / "runtime_probe.py")
    assert w.wait_for(lambda: w.events("probe"), 30.0), "".join(w.stderr[-40:])
    (probe,) = w.events("probe")
    assert probe["errors"] == {"chip-1": ["RuntimeError", NO_CHIP_SETUP],
                               "chip-2": ["RuntimeError", UNDEFINED],
                               "chip-3": None}
    assert Path(probe["check_file"]).resolve() \
        == (BACKEND / "app" / "services" / "chip_module_check.py").resolve()
    assert probe["check_registered"] is True
    assert probe["check_loaded_once"] is True
    assert probe["app_modules"] == []


def test_where_app_imports_the_runtime_uses_the_packages_check():
    """The server and the tests import the runtime from the package, and it
    uses the package's chip_module_check: a process has one."""
    assert wcr._chip_module_check is chip_module_check
