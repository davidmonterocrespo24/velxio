"""
What a chip in the ESP32 worker says reaches the tab named, and once
(velxio-prod #506).

The tab writes a chip's vx_log and printf lines, a chip that did not start
and its runtime errors in the Output panel, under the chip's own group. A
worker hosts every chip of its board, so its events name the chip
(component_id); a callback that traps names its kind (timer, pin_watch, ...),
as the tab's runtime does. An error goes once, then at most every
_CHIP_ERROR_AGAIN_S while it keeps happening (the panel writes it once, and
again after the student clears it), and the same fault is the same error as
the panel words it: the same cause, in the same two frames of the chip. A
chip sends _CHIP_ERRORS_PER_RUN distinct errors and one more, so the panel
can say there are more. The tab's side is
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


# Each kind of trap: an export of traps.wasm, as wasmtime-trap-texts.json has them.
TRAP_KINDS = list(json.loads((TRAPS / "wasmtime-trap-texts.json").read_text(encoding="utf-8"))["texts"])


def test_the_trap_module_is_its_source():
    wat = (TRAPS / "traps.wat").read_text(encoding="utf-8")
    assert wasmtime.wat2wasm(wat) == (TRAPS / "traps.wasm").read_bytes()


def test_each_trap_of_the_module_has_its_words_recorded():
    module = wasmtime.Module(wasmtime.Engine(), (TRAPS / "traps.wasm").read_bytes())
    assert sorted(e.name for e in module.exports) == sorted(TRAP_KINDS)


@pytest.mark.parametrize("kind", TRAP_KINDS)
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


def test_a_callback_that_traps_says_its_kind_once_not_once_per_fire():
    _rt, events = _run(component_id="chip-7", fires=5)
    errors = _said(events, "chip_error")
    assert len(errors) == 1
    assert errors[0]["where"] == "timer"
    assert "wasm `unreachable` instruction executed" in errors[0]["error"]
    assert "!tick" in errors[0]["error"]  # the tab names the function from it


def test_an_error_that_keeps_happening_goes_again_after_a_while(monkeypatch):
    seconds = [100.0]
    monkeypatch.setattr(wcr, "_error_clock", lambda: seconds[0])
    rt, events = _run(component_id="chip-7", fires=0)

    def trap() -> None:
        rt._emit({"type": "chip_error", "where": "timer", "error": _trap_text("divzero")})

    trap()
    seconds[0] += wcr._CHIP_ERROR_AGAIN_S - 0.5
    trap()
    assert len(_said(events, "chip_error")) == 1
    seconds[0] += 1.0
    trap()
    trap()
    assert len(_said(events, "chip_error")) == 2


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
    # An error that is not a trap may name the address in its own words.
    for addr in (0x1F0, 0x2A0):
        rt._emit({"type": "chip_error", "where": "spi_start",
                  "error": f"vx_spi_start: the buffer at {addr:#x} is not inside the chip's memory"})
    assert [e["where"] for e in _said(events, "chip_error")] == ["pin_watch", "i2c", "spi_start"]


def _backtrace(*frames: str, cause: str = "integer divide by zero") -> str:
    """wasmtime's words for a trap with these frames, innermost first."""
    lines = [f"    {i}:   0x{0x40 + i:x} - <unknown>!{name}" for i, name in enumerate(frames)]
    return "error while executing at wasm backtrace:\n" + "\n".join(lines) + f"\n\nCaused by:\n    wasm trap: {cause}"


def test_the_same_fault_from_another_caller_further_out_is_the_same_error():
    # The panel names a trap's function and its caller (chipErrorText): a
    # fault reached through other callers further out is the same one.
    rt, events = _run(component_id="chip-7", fires=0)
    for frames in (("draw", "line", "loop_a"), ("draw", "line", "loop_b"),
                   ("abort", "__assert_fail", "draw", "line", "x"), ("draw", "box"), ("draw",)):
        rt._emit({"type": "chip_error", "where": "timer", "error": _backtrace(*frames)})
    rt._emit({"type": "chip_error", "where": "timer",
              "error": _backtrace("draw", "line", cause="out of bounds memory access")})
    errors = _said(events, "chip_error")
    assert [wcr._chip_error_key(e["where"], e["error"])[1:] for e in errors] == [
        ("integer divide by zero", ("draw", "line")),
        ("integer divide by zero", ("draw", "box")),
        ("integer divide by zero", ("draw",)),
        ("out of bounds memory access", ("draw", "line")),
    ]


@pytest.mark.parametrize("kind", TRAP_KINDS)
def test_the_key_reads_the_frames_the_tab_names(kind):
    # chip-output.test.ts names do_<kind>() for each of these texts, and
    # do_stack(), called from do_stack() for the recursion.
    text = json.loads((TRAPS / "wasmtime-trap-texts.json").read_text(encoding="utf-8"))["texts"][kind]
    _where, cause, frames = wcr._chip_error_key("timer", text)
    assert frames == (("do_stack", "do_stack") if kind == "stack" else (f"do_{kind}",))
    assert cause and wcr._HEX_NUMBER.search(cause) is None  # no address left in it


@pytest.mark.parametrize("frames, own", [
    (("<wasm function 3>", "draw"), ()),
    (("draw", "<wasm function 3>", "line"), ("draw",)),
    (("abort", "__assert_fail", "<wasm function 9>", "draw"), ()),
    (("abort", "draw", "<wasm function 9>"), ("draw",)),
])
def test_a_frame_without_a_name_ends_the_frames_of_the_key(frames, own):
    # The panel names no function past a frame without a name (chipErrorText):
    # it could be any.
    assert wcr._chip_error_key("timer", _backtrace(*frames))[2] == own


def test_a_chip_sends_its_share_of_distinct_errors_and_one_more():
    rt, events = _run(component_id="chip-7", fires=0)
    for i in range(wcr._CHIP_ERRORS_PER_RUN + 10):
        rt._emit({"type": "chip_error", "where": "pin_write", "error": f"pin {chr(65 + i % 26)}{i // 26}"})
    # The one more is how the panel knows to say there are more.
    assert len(_said(events, "chip_error")) == wcr._CHIP_ERRORS_PER_RUN + 1
    # Its lines still go: the cap is the errors'.
    rt._emit({"type": "chip_log", "text": "still here\n"})
    assert _said(events, "chip_log")[-1]["text"] == "still here\n"


# callbacks.wat: a UART on_rx_byte (1) and on_tx_done (2), an I2C on_connect
# (3) and on_stop (7), an SPI on_exchange (4), an SPI on_done (6) on a second
# handle, run at a frame's end and at vx_spi_stop, and a pin watch (5), each
# trapping. Each on a runtime of its own: two traps in one callback are the
# same error, said once. The tab names the same kinds (chip-output.test.ts).

def _call(rt, name: str) -> None:
    rt._drop_mem_view()
    rt._exports[name](rt._store)


def _exchange(rt) -> None:
    assert rt.spi_transfer_byte(0x55, 0) == 0  # a trap answers 0, as before (#510)


def _connect(rt) -> None:
    rt.call_i2c_callback("on_connect", 0x40, 0, address=0x40)


CALLBACK_TRAPS = [
    (["uart_rx"], lambda rt: rt.feed_uart_byte(0x41)),
    (["uart_write_done"], lambda rt: _call(rt, "send")),
    (["i2c"], _connect),
    # The STOP reaches the targets addressed since the last one: the connect
    # first, which traps too, in another function.
    (["i2c", "i2c"], lambda rt: (_connect(rt), rt.call_i2c_callback("on_stop"))),
    (["spi_exchange"], _exchange),
    (["spi_done"], lambda rt: (_call(rt, "spi_go"), rt.spi_transfer_byte(0x55, 1))),
    (["spi_done"], lambda rt: (_call(rt, "spi_go"), _call(rt, "spi_halt"))),
    (["pin_watch"], lambda rt: rt._fire_watches(
        [{"last_value": 0, "edge": 1, "cb_idx": 5, "user_data": 0, "handle": 0}], 1)),
]


@pytest.mark.parametrize("wheres,act", CALLBACK_TRAPS, ids=[
    "uart_rx", "uart_write_done", "i2c_connect", "i2c_stop", "spi_exchange",
    "spi_done_at_frame_end", "spi_done_at_spi_stop", "pin_watch"])
def test_each_kind_of_callback_names_itself_when_it_traps(wheres, act):
    events: list[dict] = []
    rt = WasmChipRuntime((TRAPS / "callbacks.wasm").read_bytes(), {}, events.append,
                         component_id="chip-9")
    rt.run_chip_setup()
    act(rt)
    errors = _said(events, "chip_error")
    assert [(e["where"], e["component_id"]) for e in errors] == [(w, "chip-9") for w in wheres]


def test_the_callbacks_module_is_its_source():
    wat = (TRAPS / "callbacks.wat").read_text(encoding="utf-8")
    assert wasmtime.wat2wasm(wat) == (TRAPS / "callbacks.wasm").read_bytes()


# ── a chip the app compiles ─────────────────────────────────────────────────

# The chip in fixtures/chip-traps/asserts.c, which chip-output.test.ts runs in
# the tab as the app compiles it (asserts.wasm).
ASSERTS = (TRAPS / "asserts.c").read_text(encoding="utf-8")


def test_a_failed_assert_says_its_condition_then_traps_in_its_function():
    from .chip_fixtures import chips_available
    if not chips_available():
        pytest.skip("wasi-sdk not available to compile the chip")
    import asyncio
    from app.services.chip_compile import chip_compile_service
    result = asyncio.run(chip_compile_service.compile(ASSERTS))
    assert result["success"], result.get("stderr")
    wasm = base64.b64decode(result["wasm_base64"])
    assert wasm == (TRAPS / "asserts.wasm").read_bytes(), (
        "fixtures/chip-traps/asserts.wasm is not what the app compiles from asserts.c: "
        "write it again from this result, so the tab's test runs the same chip")
    events: list[dict] = []
    now = [0]
    rt = WasmChipRuntime(wasm, {}, events.append, clock=lambda: now[0], component_id="chip-8")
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
    assert wcr._chip_error_key("timer", error)[2] == ("check",)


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
