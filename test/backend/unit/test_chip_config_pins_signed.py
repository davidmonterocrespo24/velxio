"""
A chip's pin fields are signed in the worker, so `cs = -1` is "no select".

velxio-chip.h declares vx_pin as int32_t, and the worker's own contract says
a chip that sets an SPI device's cs to -1 has no select line and is always on
the bus (a 74HC595). The worker read the config structs unsigned, so cs came
in as 4294967295: spi_cs_active indexed the pins with it, raised IndexError,
and the ESP32 and STM32 workers left the device deselected, so a sketch read
0xFF from every byte (velxio-prod #507). The tab reads the fields with
getInt32, and a select handle no pin was registered under is no select there
either.

The chip under test is a WAT module compiled in-process.

Run from the repo root:
    python -m pytest test/backend/unit/test_chip_config_pins_signed.py -v
"""
from __future__ import annotations

import pytest

wasmtime = pytest.importorskip("wasmtime")

from app.services.wasm_chip_runtime import WasmChipRuntime  # noqa: E402

# Pins: SCK 0, MOSI 1, MISO 2, CS 3 (pulled up, wired nowhere: reads high).
CHIP_WAT = r"""
(module
  (import "env" "memory" (memory 1))
  (import "env" "vx_pin_register" (func $reg (param i32 i32) (result i32)))
  (import "env" "vx_spi_attach" (func $spi (param i32) (result i32)))
  (import "env" "vx_spi_start" (func $start (param i32 i32 i32)))
  (import "env" "vx_uart_attach" (func $uart (param i32) (result i32)))
  (import "env" "vx_i2c_attach" (func $i2c (param i32) (result i32)))
  (data (i32.const 64) "SCK\00MOSI\00MISO\00CS\00")
  (data (i32.const 600) "\5a")
  (func $spi_cfg (param $at i32) (param $cs i32)
    (i32.store (local.get $at) (i32.const 0))
    (i32.store (i32.add (local.get $at) (i32.const 4)) (i32.const 1))
    (i32.store (i32.add (local.get $at) (i32.const 8)) (i32.const 2))
    (i32.store (i32.add (local.get $at) (i32.const 12)) (local.get $cs)))
  (func (export "chip_setup")
    (drop (call $reg (i32.const 64) (i32.const 0)))
    (drop (call $reg (i32.const 68) (i32.const 0)))
    (drop (call $reg (i32.const 73) (i32.const 1)))
    (drop (call $reg (i32.const 78) (i32.const 2)))
    ;; SPI 0: no select line (cs -1), a reply byte armed
    (call $spi_cfg (i32.const 256) (i32.const -1))
    (drop (call $spi (i32.const 256)))
    (call $start (i32.const 0) (i32.const 600) (i32.const 1))
    ;; SPI 1: selected by CS
    (call $spi_cfg (i32.const 320) (i32.const 3))
    (drop (call $spi (i32.const 320)))
    ;; SPI 2: a select handle no pin has
    (call $spi_cfg (i32.const 384) (i32.const 99))
    (drop (call $spi (i32.const 384)))
    ;; UART with no RX pin; I2C with no pins
    (i32.store (i32.const 448) (i32.const -1))
    (i32.store (i32.const 452) (i32.const 1))
    (i32.store (i32.const 456) (i32.const 9600))
    (drop (call $uart (i32.const 448)))
    (i32.store8 (i32.const 512) (i32.const 0x3c))
    (i32.store (i32.const 516) (i32.const -1))
    (i32.store (i32.const 520) (i32.const -1))
    (drop (call $i2c (i32.const 512))))
)
"""


@pytest.fixture()
def rt() -> WasmChipRuntime:
    runtime = WasmChipRuntime(wasmtime.wat2wasm(CHIP_WAT), attrs={}, emit=lambda e: None)
    runtime.run_chip_setup()
    return runtime


def test_cs_minus_one_reads_as_minus_one(rt):
    assert rt._spi_handles[0].cfg["cs"] == -1


def test_a_device_with_no_select_line_is_always_selected_and_answers(rt):
    assert rt.spi_cs_active(0) is True
    assert rt.spi_transfer_byte(0x26, 0) == 0x5A


def test_a_select_pin_still_gates_its_device(rt):
    # CS is pulled up and wired nowhere, so it reads high: deselected.
    assert rt._spi_handles[1].cfg["cs"] == 3
    assert rt.spi_cs_active(1) is False


def test_a_select_handle_no_pin_has_is_no_select_line(rt):
    # The tab's pinName answers undefined for it, and its bus keeps the
    # device selected.
    assert rt.spi_cs_active(2) is True


def test_the_other_configs_read_their_pins_signed(rt):
    assert rt.uart_config["rx"] == -1 and rt.uart_config["tx"] == 1
    assert rt._i2c_devices[0]["scl"] == -1 and rt._i2c_devices[0]["sda"] == -1
    assert rt._i2c_devices[0]["address"] == 0x3C
