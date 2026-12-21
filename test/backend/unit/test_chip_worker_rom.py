"""
A custom chip's ROM in the ESP32 worker, and what the worker says when a ROM
read fails (velxio-prod #497).

vx_rom_size and vx_rom_read read the ROM a part's `romBytes` holds. The tab's
runtime had it; the worker answered vx_rom_size with 0, because the record a
chip in the worker is sent carried no ROM. The record now carries `rom_b64`
(CustomChipPart.ts, chip-rom-worker.test.ts), which the worker decodes
strictly (rom_from_record): a ROM it cannot read whole is a load error, as a
module it cannot read is. A read whose destination is outside the chip's
memory fails with the sentence the tab gives (io-expectations.json): from
chip_setup as the chip's start failure, from a callback as that callback's
chip_error.

These run the worker unmodified on the repro suite's rig (libqemu replaced at
the ctypes boundary, test_board_buses_repro_worker.py), the chips written
here as WAT and assembled with wasmtime.
"""
from __future__ import annotations

import base64

import pytest

wasmtime = pytest.importorskip("wasmtime")

ROM_TEXT = b"rom arrived whole"
OUTSIDE = "vx_rom_read: the destination (4 bytes at 0xfffffff0) is outside the chip's memory"
INCOMPLETE = "the chip's ROM image did not arrive whole"

# Its setup copies the whole ROM to 700 and logs it as the C string it is
# (the memory after it is 0). Its UART's on_rx_byte reads 4 bytes of the ROM
# to 0xFFFFFFF0, outside the memory.
ROM_LOGGER = """(module
  (import "env" "memory" (memory 1))
  (import "env" "vx_log" (func $log (param i32)))
  (import "env" "vx_pin_register" (func $pin_register (param i32 i32) (result i32)))
  (import "env" "vx_uart_attach" (func $uart_attach (param i32) (result i32)))
  (import "env" "vx_rom_size" (func $rom_size (result i32)))
  (import "env" "vx_rom_read" (func $rom_read (param i32 i32 i32)))
  (table (export "__indirect_function_table") 2 funcref)
  (elem (i32.const 1) $on_rx_byte)
  (data (i32.const 64) "RX\\00TX\\00")
  (func $on_rx_byte (param i32 i32)
    (call $rom_read (i32.const 0) (i32.const -16) (i32.const 4)))
  (func (export "chip_setup")
    (drop (call $pin_register (i32.const 64) (i32.const 0)))
    (drop (call $pin_register (i32.const 67) (i32.const 17)))
    (i32.store (i32.const 128) (i32.const 0))
    (i32.store (i32.const 132) (i32.const 1))
    (i32.store (i32.const 136) (i32.const 9600))
    (i32.store (i32.const 140) (i32.const 1))
    (drop (call $uart_attach (i32.const 128)))
    (call $rom_read (i32.const 0) (i32.const 700) (call $rom_size))
    (call $log (i32.const 700))))"""

# Its setup reads 4 bytes of the ROM to 0xFFFFFFF0.
SETUP_READS_OUTSIDE = """(module
  (import "env" "memory" (memory 1))
  (import "env" "vx_rom_read" (func $rom_read (param i32 i32 i32)))
  (func (export "chip_setup")
    (call $rom_read (i32.const 0) (i32.const -16) (i32.const 4))))"""

# The classic ESP32's UART2 pads (U2RXD 16, U2TXD 17): the chip's RX on the
# board's TX, its TX on the board's RX.
U2_TX_PAD, U2_RX_PAD = 17, 16


def record(wat: str, component_id: str, pin: int = 400, **extra) -> dict:
    return {
        "sensor_type": "custom-chip", "pin": pin,
        "wasm_b64": base64.b64encode(wasmtime.wat2wasm(wat)).decode("ascii"),
        "attrs": {}, "component_id": component_id,
        "pin_map": {"RX": U2_TX_PAD, "TX": U2_RX_PAD}, "nets": [],
        **extra,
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


def load_errors(w) -> list[dict]:
    return [e for e in w.events("chip_error") if e.get("where") == "load"]


def test_each_chip_reads_the_rom_its_own_record_brings(worker):
    """Two chips of the same module, one with a ROM. The one whose record
    carries no rom_b64 (an older tab, or a chip with no ROM) has none:
    vx_rom_size is 0 and the read copies nothing, as before."""
    w = worker(sensors=[record(ROM_LOGGER, "rom-chip",
                               rom_b64=base64.b64encode(ROM_TEXT).decode("ascii")),
                        record(ROM_LOGGER, "bare-chip", pin=401)])
    assert w.wait_for(lambda: len(w.events("chip_log")) >= 2)
    assert sorted((e["component_id"], e["text"]) for e in w.events("chip_log")) \
        == [("bare-chip", ""), ("rom-chip", ROM_TEXT.decode())]
    assert load_errors(w) == []


@pytest.mark.parametrize("rom_b64", ["cm9tIGFycml2ZWQgd2hvbG", "cm9tIGFy\ncml2ZWQgd2hvbGU=", "%%%%"])
def test_a_rom_that_did_not_arrive_whole_is_a_load_error(worker, rom_b64):
    w = worker(sensors=[record(ROM_LOGGER, "rom-chip", rom_b64=rom_b64)])
    assert w.wait_for(lambda: load_errors(w))
    assert [(e["error"], e["component_id"]) for e in load_errors(w)] == [(INCOMPLETE, "rom-chip")]
    assert w.events("chip_log") == [], "the chip did not run"


def test_a_setup_that_reads_outside_its_memory_is_the_tabs_start_failure(worker):
    w = worker(sensors=[record(SETUP_READS_OUTSIDE, "rom-chip",
                               rom_b64=base64.b64encode(ROM_TEXT).decode("ascii"))])
    assert w.wait_for(lambda: load_errors(w))
    assert [(e["error"], e["component_id"]) for e in load_errors(w)] == [(OUTSIDE, "rom-chip")]


def test_the_worker_as_production_starts_it_reads_the_rom(worker):
    """Production starts the worker as a script, where `app` cannot be
    imported (the other tests here put the backend on sys.path): the chip
    attach then loads the runtime, and rom_from_record with it, through its
    fallback import."""
    w = worker(sensors=[record(ROM_LOGGER, "rom-chip",
                               rom_b64=base64.b64encode(ROM_TEXT).decode("ascii"))],
               app_importable=False)
    assert w.wait_for(lambda: w.events("chip_log"))
    assert [(e["component_id"], e["text"]) for e in w.events("chip_log")] \
        == [("rom-chip", ROM_TEXT.decode())]
    assert load_errors(w) == []


def test_a_callback_that_reads_outside_its_memory_is_that_callbacks_error(worker):
    w = worker(sensors=[record(ROM_LOGGER, "rom-chip",
                               rom_b64=base64.b64encode(ROM_TEXT).decode("ascii"))],
               bus_map={"spi": [], "uart": [{"owner": "rom-chip", "rx_uart": 2, "tx_uart": 2,
                                             "rx_pin": U2_TX_PAD, "tx_pin": U2_RX_PAD,
                                             "baud": 9600, "frame": "8N1"}]})
    w.guest("uart", uart=2, byte=0x41)
    assert w.wait_for(lambda: w.events("chip_error"))
    assert [(e["where"], e["error"], e["component_id"]) for e in w.events("chip_error")] \
        == [("uart_rx", OUTSIDE, "rom-chip")]
