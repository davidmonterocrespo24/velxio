"""
A chip pin with no wire reads what it drives itself.

A pin no wire reaches is a net with one member. An output reads its own last
level, a pulled-up input its pull, and any other input floats low: the rule
the browser's runtime applies (ChipRuntime.ts _pin_read, through the same
modeToDrive every net resolves with). The worker answered the registration
default, 0, whatever the mode, so a chip that leaves an enable or reset pin
to its pull-up saw it asserted: a Wokwi RA8875 port with RST left open sat in
reset, a frequency counter with ENA open never counted (velxio-prod #498).

The chip under test is a WAT module compiled in-process: five pins and three
exports that make the pin calls a chip makes.

Run from the repo root:
    python -m pytest test/backend/unit/test_chip_unwired_pins.py -v
"""
from __future__ import annotations

import pytest

wasmtime = pytest.importorskip("wasmtime")

from app.services.wasm_chip_runtime import WasmChipRuntime  # noqa: E402

VX_INPUT, VX_OUTPUT, VX_INPUT_PULLUP, VX_INPUT_PULLDOWN, VX_ANALOG = 0, 1, 2, 3, 4
VX_OUTPUT_LOW, VX_OUTPUT_HIGH = 16, 17

# Handles in registration order.
EN, RST, IN, OUT, DN = 0, 1, 2, 3, 4

CHIP_WAT = r"""
(module
  (import "env" "memory" (memory 1))
  (import "env" "vx_pin_register" (func $reg (param i32 i32) (result i32)))
  (import "env" "vx_pin_read" (func $read (param i32) (result i32)))
  (import "env" "vx_pin_write" (func $write (param i32 i32)))
  (import "env" "vx_pin_set_mode" (func $mode (param i32 i32)))
  (data (i32.const 64) "EN\00RST\00IN\00OUT\00DN\00")
  (func (export "chip_setup")
    (drop (call $reg (i32.const 64) (i32.const 2)))
    (drop (call $reg (i32.const 67) (i32.const 2)))
    (drop (call $reg (i32.const 71) (i32.const 0)))
    (drop (call $reg (i32.const 74) (i32.const 16)))
    (drop (call $reg (i32.const 78) (i32.const 3))))
  (func (export "read") (param i32) (result i32) (call $read (local.get 0)))
  (func (export "write") (param i32 i32) (call $write (local.get 0) (local.get 1)))
  (func (export "set_mode") (param i32 i32) (call $mode (local.get 0) (local.get 1)))
)
"""


class Chip:
    def __init__(self, **kw) -> None:
        self.rt = WasmChipRuntime(wasmtime.wat2wasm(CHIP_WAT), attrs={}, emit=lambda e: None, **kw)
        self.rt.run_chip_setup()

    def read(self, handle: int) -> int:
        return self.rt._exports["read"](self.rt._store, handle)

    def write(self, handle: int, value: int) -> None:
        self.rt._exports["write"](self.rt._store, handle, value)

    def set_mode(self, handle: int, mode: int) -> None:
        self.rt._exports["set_mode"](self.rt._store, handle, mode)


def test_a_pulled_up_input_with_no_wire_reads_high():
    chip = Chip()
    assert chip.read(EN) == 1
    assert chip.read(RST) == 1


def test_a_pulled_down_or_plain_input_with_no_wire_reads_low():
    chip = Chip()
    assert chip.read(DN) == 0
    assert chip.read(IN) == 0


def test_the_pull_follows_the_mode():
    chip = Chip()
    chip.set_mode(IN, VX_INPUT_PULLUP)
    assert chip.read(IN) == 1
    chip.set_mode(IN, VX_INPUT_PULLDOWN)
    assert chip.read(IN) == 0
    chip.set_mode(EN, VX_ANALOG)
    assert chip.read(EN) == 0
    chip.set_mode(EN, VX_INPUT)
    assert chip.read(EN) == 0


def test_an_output_with_no_wire_reads_back_its_own_level():
    chip = Chip()
    assert chip.read(OUT) == 0
    chip.write(OUT, 1)
    assert chip.read(OUT) == 1
    chip.write(OUT, 0)
    assert chip.read(OUT) == 0
    chip.set_mode(OUT, VX_OUTPUT_HIGH)
    assert chip.read(OUT) == 1


def test_a_pin_on_a_board_pad_still_reads_the_pad_and_not_its_pull():
    levels = {5: 0}
    chip = Chip(pin_map={"RST": 5}, pin_reader=lambda gpio: levels.get(gpio))
    assert chip.read(RST) == 0
    levels[5] = 1
    assert chip.read(RST) == 1
    # The unwired pull-up next to it is unaffected.
    assert chip.read(EN) == 1
