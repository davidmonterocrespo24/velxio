"""
A call into a chip that fails leaves the chip's C stack where the call found
it, in the ESP32 worker (velxio-prod #511).

A trap unwinds the chip's wasm frames but not the C stack they took. Left
alone, the stack pointer sank a frame with every failure, until the chip's
stack ran into its own data: a chip whose timer failed an assert read outside
its memory after some 4000 failures. The app exports the pointer from every
chip it compiles (chip_compile.py, -Wl,--export=__stack_pointer), and
WasmChipRuntime puts it back.

fixtures/chip-traps/stack.wat is the chip, assembled by wasmtime to the bytes
whose hash assembled-sha256.json records (test_chip_output_events.py checks
it); frontend/src/__tests__/chip-stack.test.ts runs the same bytes in the tab.

Run from the repo root:
    python -m pytest test/backend/unit/test_chip_stack_after_trap.py -v
"""
from __future__ import annotations

import base64
from pathlib import Path

import pytest

wasmtime = pytest.importorskip("wasmtime")

from app.services import wasm_chip_runtime as wcr  # noqa: E402
from app.services.wasm_chip_runtime import WasmChipRuntime  # noqa: E402

TRAPS = (Path(__file__).resolve().parents[3]
         / "frontend" / "src" / "__tests__" / "fixtures" / "chip-traps")

# Where stack.wat's stack starts, and the frame its send() takes.
TOP = 65536
SEND_FRAME = 32


def _wat(name: str) -> str:
    return (TRAPS / f"{name}.wat").read_text(encoding="utf-8")


def _runtime(wasm: bytes) -> tuple[WasmChipRuntime, list[dict], list[int]]:
    """A runtime on a clock the test moves, and the events it sends."""
    events: list[dict] = []
    now = [0]
    rt = WasmChipRuntime(wasm, {}, events.append, clock=lambda: now[0], component_id="chip-11")
    return rt, events, now


def _stack(rt: WasmChipRuntime) -> int:
    g = rt._exports["__stack_pointer"]
    assert isinstance(g, wasmtime.Global)
    return g.value(rt._store)


def _failed(events: list[dict]) -> list[str]:
    return [e["where"] for e in events if e.get("type") == "chip_error"]


def _fire(rt: WasmChipRuntime, now: list[int], k: int) -> None:
    """The chip's 1 ms timer, the k-th time."""
    now[0] = k * 1_000_000 + 500
    rt.fire_due_timers()


@pytest.mark.parametrize("read", ["raw", "generic"])
def test_after_each_timer_callback_that_failed_the_stack_is_back_at_its_top(read, monkeypatch):
    if read == "generic":
        monkeypatch.setattr(wcr, "_GLOBAL_GET", None)
    elif wcr._GLOBAL_GET is None:
        pytest.skip("this wasmtime has no raw read of a global")
    rt, events, now = _runtime(wasmtime.wat2wasm(_wat("stack")))
    rt.run_chip_setup()
    assert _stack(rt) == TOP
    for k in range(1, 4):
        _fire(rt, now, k)
        assert _stack(rt) == TOP  # 16 bytes lower a failure, before
    assert _failed(events)[:1] == ["timer"]


def test_a_callback_that_failed_inside_the_chip_puts_the_stack_where_it_found_it():
    rt, events, _ = _runtime(wasmtime.wat2wasm(_wat("stack")))
    rt.run_chip_setup()
    # send() takes a 32-byte frame and writes a byte out of the UART, whose
    # on_tx_done takes 16 more and fails: send() goes on in its frame, and
    # writes at 0 where the stack stands once the write is back.
    send = rt._exports["send"]
    assert isinstance(send, wasmtime.Func)
    rt._drop_mem_view()
    send(rt._store)
    assert _failed(events) == ["uart_write_done"]
    assert int.from_bytes(rt._read_bytes(0, 4), "little", signed=True) == TOP - SEND_FRAME
    assert _stack(rt) == TOP


def test_after_a_setup_that_failed_the_stack_is_back_at_its_top():
    rt, _, _ = _runtime(wasmtime.wat2wasm(_wat("stack")))
    rt._write_bytes(400, (0).to_bytes(4, "little"))  # setup divides by it
    with pytest.raises(wasmtime.Trap):
        rt.run_chip_setup()
    assert _stack(rt) == TOP


@pytest.mark.parametrize("export", [
    '(global (export "__stack_pointer") i32 (i32.const 65536))',
    '(func (export "__stack_pointer"))',
], ids=["not mutable", "not a global"])
def test_a_stack_pointer_the_host_cannot_write_is_left_alone(export):
    # trap-chip.wat's timer callback fails, beside a __stack_pointer the host
    # cannot write: it leaves it alone, and goes on as before.
    text = _wat("trap-chip").replace("(func $boom", f"{export}\n  (func $boom")
    assert export in text
    rt, events, now = _runtime(wasmtime.wat2wasm(text))
    rt.run_chip_setup()
    _fire(rt, now, 1)
    _fire(rt, now, 2)
    assert _failed(events)[:1] == ["timer"]


def test_the_app_exports_the_stack_pointer_of_every_chip_it_compiles():
    # The contract between the compile and both hosts; the test below proves
    # it on a compiled chip where wasi-sdk is installed.
    from app.services.chip_compile import COMPILE_FLAGS
    assert "-Wl,--export=__stack_pointer" in COMPILE_FLAGS


def test_a_compiled_chip_that_fails_thousands_of_times_keeps_its_stack():
    from .chip_fixtures import chips_available
    if not chips_available():
        pytest.skip("wasi-sdk not available to compile the chip")
    import asyncio
    from app.services.chip_compile import chip_compile_service
    # asserts.c: its timer callback check() fails an assert from its second
    # reading on, as the app compiles it.
    result = asyncio.run(chip_compile_service.compile((TRAPS / "asserts.c").read_text(encoding="utf-8")))
    assert result["success"], result.get("stderr")
    rt, events, now = _runtime(base64.b64decode(result["wasm_base64"]))
    rt.run_chip_setup()
    top = _stack(rt)
    for k in range(1, 5001):
        _fire(rt, now, k)
    assert _stack(rt) == top
    errors = [e["error"] for e in events if e.get("type") == "chip_error"]
    assert errors, "the chip's assert did not fail"
    # Before, the stack ran into the chip's data, then out of its memory,
    # some 4100 failures in.
    assert not [e for e in errors if "out of bounds" in e]
