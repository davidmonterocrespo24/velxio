"""
The worker runtime's DAC, PWM, UART and ROM imports call methods of the
runtime (velxio-prod #497, first slice).

_define_velxio defines every import a chip can call. Six of them are one
line each: vx_pin_dac_write, vx_pin_pwm_write, vx_uart_attach,
vx_uart_write, vx_rom_size and vx_rom_read call _dac_write, _pwm_write,
_uart_attach, _uart_write, _rom_size and _rom_read with the arguments the
chip passed, as wasmtime hands them over (an i32 arrives signed), and give
the chip what the method answers. vx_pin_write and vx_pin_set_mode first
call _dac_forget for the pin: a digital write or a mode change takes the pad
back from a DAC level, as the browser runtime does.

What each method does is tested with the slice that changes it; this file
checks that every import reaches its method, and that no method behind the
seam reaches the chip's memory through its address.

Run from the repo root:
    python -m pytest test/backend/unit/test_wasm_chip_seam.py -v
"""
from __future__ import annotations

import inspect

import pytest

wasmtime = pytest.importorskip("wasmtime")

from app.services.wasm_chip_runtime import WasmChipRuntime  # noqa: E402

VX_INPUT, VX_OUTPUT, VX_ANALOG = 0, 1, 4
VX_OUTPUT_HIGH = 17

# Handles in registration order.
A, B = 0, 1

CHIP_WAT = r"""
(module
  (import "env" "memory" (memory 1))
  (import "env" "vx_pin_register" (func $reg (param i32 i32) (result i32)))
  (import "env" "vx_pin_write" (func $write (param i32 i32)))
  (import "env" "vx_pin_set_mode" (func $mode (param i32 i32)))
  (import "env" "vx_pin_dac_write" (func $dac (param i32 f64)))
  (import "env" "vx_pin_pwm_write" (func $pwm (param i32 f64)))
  (import "env" "vx_uart_attach" (func $uatt (param i32) (result i32)))
  (import "env" "vx_uart_write" (func $uwr (param i32 i32 i32) (result i32)))
  (import "env" "vx_rom_size" (func $rsz (result i32)))
  (import "env" "vx_rom_read" (func $rrd (param i32 i32 i32)))
  (data (i32.const 64) "A\00B\00")
  (func (export "chip_setup")
    (drop (call $reg (i32.const 64) (i32.const 4)))
    (drop (call $reg (i32.const 66) (i32.const 0))))
  (func (export "write") (param i32 i32) (call $write (local.get 0) (local.get 1)))
  (func (export "set_mode") (param i32 i32) (call $mode (local.get 0) (local.get 1)))
  (func (export "dac") (param i32 f64) (call $dac (local.get 0) (local.get 1)))
  (func (export "pwm") (param i32 f64) (call $pwm (local.get 0) (local.get 1)))
  (func (export "uart_attach") (param i32) (result i32) (call $uatt (local.get 0)))
  (func (export "uart_write") (param i32 i32 i32) (result i32)
    (call $uwr (local.get 0) (local.get 1) (local.get 2)))
  (func (export "rom_size") (result i32) (call $rsz))
  (func (export "rom_read") (param i32 i32 i32)
    (call $rrd (local.get 0) (local.get 1) (local.get 2)))
)
"""

# What each recorded method answers. Each differs from what the import
# answered before it called a method (0, 1, 0), so an import that ignores its
# method's answer fails.
ANSWERS = {
    "_dac_write": None,
    "_dac_forget": None,
    "_pwm_write": None,
    "_uart_attach": 3,
    "_uart_write": 0,
    "_rom_size": 4096,
    "_rom_read": None,
}


class Chip:
    """The chip above, with every method of the seam recorded."""

    def __init__(self) -> None:
        self.rt = WasmChipRuntime(wasmtime.wat2wasm(CHIP_WAT), attrs={}, emit=lambda e: None)
        self.rt.run_chip_setup()
        self.calls: list[tuple[str, tuple]] = []
        for name, answer in ANSWERS.items():
            setattr(self.rt, name, self._recorder(name, answer))

    def _recorder(self, name: str, answer):
        def method(*args):
            self.calls.append((name, args))
            return answer
        return method

    def call(self, export: str, *args):
        return self.rt._exports[export](self.rt._store, *args)


@pytest.mark.parametrize(
    "export, args, method",
    [
        ("dac", (A, 1.25), "_dac_write"),
        ("pwm", (B, 0.5), "_pwm_write"),
        ("uart_attach", (256,), "_uart_attach"),
        ("uart_write", (1, 512, 7), "_uart_write"),
        ("rom_size", (), "_rom_size"),
        ("rom_read", (16, 1024, 32), "_rom_read"),
        # wasmtime hands an i32 over signed: the method sees -1 for a handle
        # of 0xFFFFFFFF, and a uint32 argument of 2^31 or more as negative.
        ("dac", (-1, 2.5), "_dac_write"),
        ("uart_write", (-1, 512, -1), "_uart_write"),
        ("rom_read", (-2, 1024, -1), "_rom_read"),
    ],
)
def test_each_import_calls_its_method_with_the_chips_arguments(export, args, method):
    chip = Chip()
    answer = chip.call(export, *args)
    assert chip.calls == [(method, args)]
    assert answer == ANSWERS[method]


def test_a_digital_write_takes_the_pad_back_from_a_dac_level():
    chip = Chip()
    chip.call("write", B, 1)
    assert chip.calls == [("_dac_forget", (B,))]
    # The write itself still happens after it.
    assert chip.rt._pins[B]["value"] == 1


def test_a_mode_change_takes_the_pad_back_from_a_dac_level():
    chip = Chip()
    chip.call("set_mode", A, VX_INPUT)
    assert chip.calls == [("_dac_forget", (A,))]
    assert chip.rt._pins[A]["mode"] == VX_INPUT


def test_a_mode_that_carries_a_level_forgets_through_its_write_too():
    chip = Chip()
    chip.call("set_mode", A, VX_OUTPUT_HIGH)
    # set_mode forgets, then writes the level, and the write forgets again.
    assert chip.calls == [("_dac_forget", (A,)), ("_dac_forget", (A,))]
    assert chip.rt._pins[A]["value"] == 1


def test_a_handle_the_chip_does_not_have_forgets_nothing():
    chip = Chip()
    chip.call("write", 2, 1)
    chip.call("write", -1, 1)
    chip.call("set_mode", 7, VX_OUTPUT)
    chip.call("set_mode", -1, VX_INPUT)
    assert chip.calls == []


def test_a_dac_or_pwm_write_forgets_nothing():
    chip = Chip()
    chip.call("dac", A, 1.0)
    chip.call("pwm", A, 0.25)
    assert [name for name, _ in chip.calls] == ["_dac_write", "_pwm_write"]


@pytest.mark.parametrize("name", [*ANSWERS, "feed_uart_byte"])
def test_no_method_behind_the_seam_touches_the_chips_memory_by_its_address(name):
    """The seam moved these import bodies out of _define_velxio, whose source
    velxio-prod's overlay pins by hash, because an access outside a chip's
    memory through its raw address ends the process. They, and
    feed_uart_byte, reach the memory only through the checked helpers
    (_read_bytes, _write_bytes, _read_uart_config, _holds): the raw view
    (_mem_view, mem_address, ctypes) stays in the pinned functions, where a
    change to it is reviewed."""
    source = inspect.getsource(inspect.unwrap(getattr(WasmChipRuntime, name)))
    assert [w for w in ("_mem_view", "mem_address", "ctypes") if w in source] == []
