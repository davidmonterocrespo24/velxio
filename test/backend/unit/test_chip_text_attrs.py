"""
A chip's text attributes reach it whole in the QEMU worker (velxio-prod #494).

vx_attr_register_string reads a value the diagram gives as text. The tab sent
the worker only the numeric attributes, so on ESP32 boards every text
attribute read its C default; and in both hosts a text value that began with
a digit ("3.3V") counted only as a number. Now the tab sends the text values
apart (`str_attrs`), and the runtime reads them for the attributes the chip
registers as strings, while a numeric attribute still reads its number.

Two levels:
- WasmChipRuntime with the cross-host probe chip (abi-probe.c registers
  gain = 3 and the string label = "abc"), read through its own exports;
- the ESP32 worker on the repro rig, given the record the tab sends, with a
  chip that logs its label at setup.

Run from the repo root:
    python -m pytest test/backend/unit/test_chip_text_attrs.py -v
"""
from __future__ import annotations

import base64
import sys
from pathlib import Path

import pytest

wasmtime = pytest.importorskip("wasmtime")

from app.services.wasm_chip_runtime import WasmChipRuntime  # noqa: E402

FIXTURES = (Path(__file__).resolve().parents[3]
            / "frontend" / "src" / "__tests__" / "board-buses"
            / "fixtures" / "chips-abi-parity")
sys.path.insert(0, str(FIXTURES))
from abi_probe_driver import Probe  # noqa: E402

ABI_PROBE = (FIXTURES / "abi-probe.wasm").read_bytes()


def probe_with(**kw) -> Probe:
    rt = WasmChipRuntime(ABI_PROBE, kw.pop("attrs", {}), lambda e: None, **kw)
    rt.run_chip_setup()
    return Probe(rt)


def label(p: Probe) -> str:
    n = p.call("attr_label_read", 64)
    return p.scratch(n).decode("utf-8")


def test_a_text_value_reaches_the_text_attribute():
    assert label(probe_with(str_attrs={"label": "3.3V"})) == "3.3V"


def test_without_one_the_chip_reads_its_own_default():
    assert label(probe_with()) == "abc"


def test_text_in_attrs_still_counts_for_an_older_frontend():
    assert label(probe_with(attrs={"label": "xyz"})) == "xyz"


def test_the_text_map_wins_over_text_in_attrs():
    assert label(probe_with(attrs={"label": "old"}, str_attrs={"label": "new"})) == "new"


def test_one_value_is_a_number_to_a_numeric_attribute_and_text_to_a_text_one():
    # What the tab sends for {"gain": "2.5", "label": "25"}: each in both
    # maps. gain is numeric in the chip, label is text.
    p = probe_with(attrs={"gain": 2.5, "label": 25.0}, str_attrs={"gain": "2.5", "label": "25"})
    assert label(p) == "25"
    assert p.rt._attrs["gain"] == 2.5


# ── the worker, given the tab's record ──────────────────────────────────────

# Registers the text attribute `label` (default "dflt") and logs what it reads.
LOGS_ITS_LABEL = r"""
(module
  (import "env" "memory" (memory 1))
  (import "env" "vx_attr_register_string" (func $reg (param i32 i32) (result i32)))
  (import "env" "vx_attr_string_read" (func $read (param i32 i32 i32) (result i32)))
  (import "env" "vx_log" (func $log (param i32)))
  (data (i32.const 16) "label\00dflt\00")
  (data (i32.const 64) "label=")
  (func (export "chip_setup")
    (local $h i32)
    (local.set $h (call $reg (i32.const 16) (i32.const 22)))
    ;; the value after "label=", NUL-terminated by the host
    (drop (call $read (local.get $h) (i32.const 70) (i32.const 32)))
    (call $log (i32.const 64)))
)
"""


def text_chip(**fields) -> dict:
    return {
        "sensor_type": "custom-chip", "pin": 400,
        "wasm_b64": base64.b64encode(wasmtime.wat2wasm(LOGS_ITS_LABEL)).decode("ascii"),
        "pin_map": {},
        **fields,
    }


@pytest.fixture()
def worker(tmp_path):
    from .test_board_buses_repro_worker import Worker
    made = []

    def make(**kw):
        w = Worker(tmp_path, **kw)
        made.append(w)
        w.boot()
        return w

    yield make
    for w in made:
        w.close()


def test_the_worker_gives_a_chip_the_text_the_tab_sends(worker):
    # The tab's record for {"label": "3.3V"}: 3.3 in attrs, the text apart.
    w = worker(sensors=[text_chip(attrs={"label": 3.3}, str_attrs={"label": "3.3V"})])
    assert w.wait_for(lambda: any(t.startswith("label=") for t in w.chip_log()))
    assert "label=3.3V" in [t.strip() for t in w.chip_log()]


def test_a_record_without_text_leaves_the_chip_its_default(worker):
    w = worker(sensors=[text_chip(attrs={})])
    assert w.wait_for(lambda: any(t.startswith("label=") for t in w.chip_log()))
    assert "label=dflt" in [t.strip() for t in w.chip_log()]
