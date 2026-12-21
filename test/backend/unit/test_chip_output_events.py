"""
What a chip in the ESP32 worker says reaches the tab named, and once
(velxio-prod #506).

The tab writes a chip's vx_log and printf lines, a chip that did not start
and its runtime errors in the Output panel, under the chip's own group. A
worker hosts every chip of its board, so its events name the chip
(component_id); a callback that traps names its kind (timer, pin_watch, ...),
as the tab's runtime does; and each error goes once per run, as the tab
writes it, at most _CHIP_ERRORS_PER_RUN of them. The tab's side is
frontend/src/__tests__/chip-output.test.ts.

Three levels:
- wasmtime's words for each trap, against the fixture the tab's test reads;
- WasmChipRuntime: the events a chip sends;
- the ESP32 worker on the repro rig: a chip that does not start.

Run from the repo root:
    python -m pytest test/backend/unit/test_chip_output_events.py -v
"""
from __future__ import annotations

import base64
import json
from pathlib import Path

import pytest

wasmtime = pytest.importorskip("wasmtime")

from app.services import wasm_chip_runtime as wcr  # noqa: E402
from app.services.chip_module_check import NO_CHIP_SETUP  # noqa: E402
from app.services.wasm_chip_runtime import WasmChipRuntime  # noqa: E402

TRAPS = (Path(__file__).resolve().parents[3]
         / "frontend" / "src" / "__tests__" / "fixtures" / "chip-traps")


# ── wasmtime's words, as the tab reads them ─────────────────────────────────

def _trap_text(kind: str) -> str:
    engine = wasmtime.Engine()
    store = wasmtime.Store(engine)
    module = wasmtime.Module(engine, (TRAPS / "traps.wasm").read_bytes())
    instance = wasmtime.Instance(store, module, [])
    with pytest.raises(wasmtime.Trap) as caught:
        instance.exports(store)[kind](store)
    return str(caught.value)


def _head_and_cause(text: str) -> tuple[list[str], str]:
    lines = text.split("\n")
    return lines[:2], text[text.index("Caused by:"):]


def test_the_trap_module_is_its_source():
    wat = (TRAPS / "traps.wat").read_text(encoding="utf-8")
    assert wasmtime.wat2wasm(wat) == (TRAPS / "traps.wasm").read_bytes()


@pytest.mark.parametrize("kind", ["unreachable", "oob", "divzero", "remzero", "overflow",
                                  "conv", "stack", "nullcall", "sigmismatch", "tableoob"])
def test_wasmtime_says_what_the_tab_reads_for_each_trap(kind):
    recorded = json.loads((TRAPS / "wasmtime-trap-texts.json").read_text(encoding="utf-8"))["texts"][kind]
    said = _trap_text(kind)
    if kind == "stack":
        # A recursion's backtrace is as deep as the stack; the fixture keeps
        # its first frame and its cause.
        assert _head_and_cause(said) == _head_and_cause(recorded)
    else:
        assert said == recorded


# ── the runtime's events ────────────────────────────────────────────────────

# Logs "logged" (vx_log) and "printed" (printf's fd_write), and starts a
# 1 ms repeating timer whose callback traps.
CHIP = r"""
(module
  (import "env" "memory" (memory 1))
  (import "env" "vx_log" (func $log (param i32)))
  (import "env" "vx_timer_create" (func $tc (param i32 i32) (result i32)))
  (import "env" "vx_timer_start" (func $ts (param i32 i64 i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (table (export "__indirect_function_table") 2 funcref)
  (elem (i32.const 1) $tick)
  (data (i32.const 16) "logged\00")
  (data (i32.const 32) "printed\0a")
  (func $tick (param i32) unreachable)
  (func (export "chip_setup")
    (call $log (i32.const 16))
    ;; one iovec at 0: 8 bytes at 32
    (i32.store (i32.const 0) (i32.const 32))
    (i32.store (i32.const 4) (i32.const 8))
    (drop (call $fd_write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 48)))
    (call $ts (call $tc (i32.const 1) (i32.const 0)) (i64.const 1000000) (i32.const 1)))
)
"""


def _run(component_id=None, fires: int = 3):
    events: list[dict] = []
    now = [0]
    rt = WasmChipRuntime(wasmtime.wat2wasm(CHIP), {}, events.append,
                         clock=lambda: now[0], component_id=component_id)
    rt.run_chip_setup()
    for k in range(1, fires + 1):
        now[0] = k * 1_000_000 + 500
        rt.fire_due_timers()
    return rt, events


def _said(events, kind):
    return [e for e in events if e.get("type") == kind]


def test_a_chip_names_itself_in_what_it_says():
    _rt, events = _run(component_id="chip-7")
    logs = _said(events, "chip_log")
    assert [e["text"].strip() for e in logs] == ["logged", "printed"]
    assert {e["component_id"] for e in logs} == {"chip-7"}
    assert {e["component_id"] for e in _said(events, "chip_error")} == {"chip-7"}


def test_a_callback_that_traps_says_its_kind_once_per_run():
    _rt, events = _run(component_id="chip-7", fires=5)
    errors = _said(events, "chip_error")
    assert len(errors) == 1
    assert errors[0]["where"] == "timer"
    assert "wasm `unreachable` instruction executed" in errors[0]["error"]
    assert "!tick" in errors[0]["error"]  # the tab names the function from it


def test_a_runtime_without_an_id_sends_its_events_as_before():
    _rt, events = _run(component_id=None)
    assert all("component_id" not in e for e in events)
    assert [e["text"].strip() for e in _said(events, "chip_log")] == ["logged", "printed"]


def test_other_events_pass_untouched():
    rt, events = _run(component_id="chip-7", fires=0)
    rt._emit({"type": "chip_framebuffer", "component_id": "fb-1", "rows": ""})
    rt._emit({"type": "gpio_change", "pin": 4, "state": 1})
    assert events[-2:] == [{"type": "chip_framebuffer", "component_id": "fb-1", "rows": ""},
                           {"type": "gpio_change", "pin": 4, "state": 1}]


def test_the_same_fault_at_another_address_is_the_same_error():
    rt, events = _run(component_id="chip-7", fires=0)
    for addr in (0x1000, 0x2000, 0x98967F):
        rt._emit({"type": "chip_error", "where": "pin_watch",
                  "error": f"0: memory fault at wasm address {addr:#x}\n1: wasm trap: out of bounds memory access"})
    rt._emit({"type": "chip_error", "where": "i2c",
              "error": "0: memory fault at wasm address 0x10\n1: wasm trap: out of bounds memory access"})
    assert [e["where"] for e in _said(events, "chip_error")] == ["pin_watch", "i2c"]


def test_a_chip_sends_no_more_than_its_share_of_distinct_errors():
    rt, events = _run(component_id="chip-7", fires=0)
    for i in range(wcr._CHIP_ERRORS_PER_RUN + 10):
        rt._emit({"type": "chip_error", "where": "pin_write", "error": f"pin {chr(65 + i % 26)}{i // 26}"})
    assert len(_said(events, "chip_error")) == wcr._CHIP_ERRORS_PER_RUN
    # Its lines still go: the cap is the errors'.
    rt._emit({"type": "chip_log", "text": "still here\n"})
    assert _said(events, "chip_log")[-1]["text"] == "still here\n"


def test_each_kind_of_callback_names_itself_when_it_traps():
    # callbacks.wat: a UART on_rx_byte (1) and on_tx_done (2), an I2C
    # on_connect (3) and on_stop (7), an SPI on_exchange (4), an SPI on_done
    # (6) on a second handle and a pin watch (5), each trapping. The tab
    # names the same kinds (chip-output.test.ts).
    events: list[dict] = []
    rt = WasmChipRuntime((TRAPS / "callbacks.wasm").read_bytes(), {}, events.append,
                         component_id="chip-9")
    rt.run_chip_setup()

    def call(name: str) -> None:
        rt._drop_mem_view()
        rt._exports[name](rt._store)

    rt.feed_uart_byte(0x41)
    call("send")
    rt.call_i2c_callback("on_connect", 0x40, 0, address=0x40)
    rt.call_i2c_callback("on_stop")
    assert rt.spi_transfer_byte(0x55, 0) == 0  # a trap answers 0, as before
    call("spi_go")
    rt.spi_transfer_byte(0x55, 1)
    rt._fire_watches([{"last_value": 0, "edge": 1, "cb_idx": 5, "user_data": 0, "handle": 0}], 1)
    assert [e["where"] for e in _said(events, "chip_error")] == [
        "uart_rx", "uart_write_done", "i2c", "i2c", "spi_exchange", "spi_done", "pin_watch"]
    assert {e["component_id"] for e in _said(events, "chip_error")} == {"chip-9"}


def test_the_callbacks_module_is_its_source():
    wat = (TRAPS / "callbacks.wat").read_text(encoding="utf-8")
    assert wasmtime.wat2wasm(wat) == (TRAPS / "callbacks.wasm").read_bytes()


# ── a chip the app compiles ─────────────────────────────────────────────────

ASSERTS = r"""
#include "velxio-chip.h"
#include <assert.h>
#include <stdio.h>

static int readings = 0;

static void check(void* user_data) {
  (void)user_data;
  readings++;
  assert(readings < 2);
}

void chip_setup(void) {
  printf("ready\n");
  vx_timer_start(vx_timer_create(check, NULL), 1000000, true);
}
"""


def test_a_failed_assert_says_its_condition_then_traps_in_its_function():
    from .chip_fixtures import chips_available
    if not chips_available():
        pytest.skip("wasi-sdk not available to compile the chip")
    import asyncio
    from app.services.chip_compile import chip_compile_service
    result = asyncio.run(chip_compile_service.compile(ASSERTS))
    assert result["success"], result.get("stderr")
    events: list[dict] = []
    now = [0]
    rt = WasmChipRuntime(base64.b64decode(result["wasm_base64"]), {}, events.append,
                         clock=lambda: now[0], component_id="chip-8")
    rt.run_chip_setup()
    for k in range(1, 4):
        now[0] = k * 1_000_000 + 500
        rt.fire_due_timers()
    lines = [e["text"].strip() for e in _said(events, "chip_log")]
    assert lines[0] == "ready"
    # wasi-libc's assert prints its condition to stderr, which is the chip's
    # log too, then aborts: an unreachable trap in the function that asserted.
    assert any(line.startswith("Assertion failed: readings < 2") for line in lines), lines
    errors = _said(events, "chip_error")
    assert [e["where"] for e in errors] == ["timer"]
    # abort(), called from __assert_fail(), called from the chip's check():
    # the tab names check() (chip-output.test.ts reads these same words).
    error = errors[0]["error"]
    assert "wasm `unreachable` instruction executed" in error
    frames = [line.split("!")[-1] for line in error.split("\n") if "!" in line]
    assert frames == ["abort", "__assert_fail", "check"], error


# ── the worker: a chip that does not start ──────────────────────────────────

NO_SETUP = "(module (import \"env\" \"memory\" (memory 1)))"
TRAPS_IN_SETUP = r"""
(module
  (import "env" "memory" (memory 1))
  (func $begin unreachable)
  (func (export "chip_setup") (call $begin))
)
"""
LOGS_AT_SETUP = r"""
(module
  (import "env" "memory" (memory 1))
  (import "env" "vx_log" (func $log (param i32)))
  (data (i32.const 16) "ready\00")
  (func (export "chip_setup") (call $log (i32.const 16)))
)
"""


def chip_record(wat: str, component_id: str | None) -> dict:
    record = {
        "sensor_type": "custom-chip", "pin": 400,
        "wasm_b64": base64.b64encode(wasmtime.wat2wasm(wat)).decode("ascii"),
        "pin_map": {}, "attrs": {},
    }
    if component_id is not None:
        record["component_id"] = component_id
    return record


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


def _load_errors(w):
    return [e for e in w.events("chip_error") if e.get("where") == "load"]


def test_the_worker_says_a_chip_without_chip_setup_did_not_start(worker):
    w = worker(sensors=[chip_record(NO_SETUP, "chip-3")])
    assert w.wait_for(lambda: _load_errors(w))
    (event,) = _load_errors(w)
    assert event["component_id"] == "chip-3"
    assert event["error"] == NO_CHIP_SETUP


def test_the_worker_says_a_chip_that_traps_in_its_setup_did_not_start(worker):
    w = worker(sensors=[chip_record(TRAPS_IN_SETUP, "chip-4")])
    assert w.wait_for(lambda: _load_errors(w))
    (event,) = _load_errors(w)
    assert event["component_id"] == "chip-4"
    assert "wasm `unreachable` instruction executed" in event["error"]
    assert "!begin" in event["error"]


def test_the_worker_names_the_chip_that_logs(worker):
    w = worker(sensors=[chip_record(LOGS_AT_SETUP, "chip-5")])
    assert w.wait_for(lambda: w.events("chip_log"))
    assert [(e["text"].strip(), e["component_id"]) for e in w.events("chip_log")] == [("ready", "chip-5")]
    assert _load_errors(w) == []


def test_a_record_without_an_id_still_says_its_chip_did_not_start(worker):
    w = worker(sensors=[chip_record(NO_SETUP, None)])
    assert w.wait_for(lambda: _load_errors(w))
    assert _load_errors(w)[0]["component_id"] is None
