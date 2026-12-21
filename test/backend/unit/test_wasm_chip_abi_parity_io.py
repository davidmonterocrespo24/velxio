"""
The UART handles and the external ROM of the chip ABI in the QEMU WORKER host
(WasmChipRuntime and the bus table esp32_worker.py puts around it), against
the cross-host io table (velxio-prod #497).

A chip may attach several UARTs: vx_uart_attach returns 0, 1, 2, ... and
vx_uart_write names the handle. The worker kept one config per chip, so a
chip's second UART took the first one's place, every write went out on the
first one's wire and every received byte reached the last one attached. And
the worker had no ROM: vx_rom_size answered 0, so a CPU chip that reads its
program from the ROM ran nothing. Now each handle is a registration of its
own on the worker's bus table (uart_bus_table.add_chip_uarts), on the
controller its own pads are wired to, and the record carries the ROM
(`rom_b64`, rom_from_record).

The table (frontend/src/__tests__/board-buses/fixtures/chips-abi-parity/
io-expectations.json) is replayed here and by the browser suite,
board-buses-abi-parity-io.test.ts, against one module (io-probe.wat), each
host driven the way it runs a chip (fixtures' io_probe_driver.WorkerHost).
The rows the worker answers differently say so: a UART attached after
chip_setup is on no wire here, and the chip is told.

The second half is the worker's own surface: the runtime's uart_config and
writers, feed_uart_byte's handle, the late-attach warning and the ROM the
record brings.
"""
from __future__ import annotations

import hashlib
import sys
from pathlib import Path

import pytest

wasmtime = pytest.importorskip("wasmtime")

from app.services.wasm_chip_runtime import (  # noqa: E402
    ROM_INCOMPLETE,
    WasmChipRuntime,
    rom_from_record,
    rom_read_outside_memory,
)

FIXTURES = (Path(__file__).resolve().parents[3]
            / "frontend" / "src" / "__tests__" / "board-buses"
            / "fixtures" / "chips-abi-parity")
sys.path.insert(0, str(FIXTURES))
from io_probe_driver import (  # noqa: E402
    ASSEMBLED, TABLE, WorkerHost, assemble, call, replay, trace,
)

SCENARIOS = {s["name"]: s for s in TABLE["scenarios"]}

# What the worker tells a chip that attaches a UART after chip_setup. The
# handle is named as the chip's, not as "UART 2", which a student reads as the
# board's UART2 in the same Output panel.
LATE = ("vx_uart_attach was called after chip_setup. This chip runs in the simulator's server, "
        "which wires a chip's UARTs when chip_setup returns, so the UART this call attached "
        "(handle {h}) is on no wire. Attach every UART in chip_setup.")


def test_the_module_is_the_one_whose_hash_both_suites_check():
    """No compiled module is committed: each suite assembles io-probe.wat,
    and both must get these bytes (the browser suite with helpers/wat.ts)."""
    assert sorted(ASSEMBLED) == sorted(p.name for p in FIXTURES.glob("*.wat"))
    for name, sha in ASSEMBLED.items():
        got = hashlib.sha256(assemble(name)).hexdigest()
        assert got == sha, f"{name} assembles to {got}: write that in assembled-sha256.json"


def test_every_scenario_has_a_name_of_its_own():
    """The tests here find scenarios by name, and the browser suite names a
    case after each one: two with one name would be one scenario too few."""
    names = [s["name"] for s in TABLE["scenarios"]]
    assert len(set(names)) == len(names), sorted(n for n in names if names.count(n) > 1)


@pytest.mark.parametrize("scenario", TABLE["scenarios"],
                         ids=[f"{i}:{s['name'].split(':')[0]}" for i, s in enumerate(TABLE["scenarios"])])
def test_answers_every_row_of_the_io_table(scenario):
    bad = replay(WorkerHost(scenario), scenario)
    assert bad == [], "\n".join(bad)


def test_the_worker_differs_only_on_the_rows_that_say_so():
    """The late attach is the one place the worker answers differently, and
    each of its rows says why."""
    split = [f"{s['name'].split(':')[0]}:{st['op']}:{'+'.join(st['hosts'])}"
             for s in TABLE["scenarios"] for st in s["steps"] if st.get("hosts")]
    assert split == ["uart late attach:warnings:worker",
                     "uart late attach:call:worker",
                     "uart late attach:trace:worker"]
    for s in TABLE["scenarios"]:
        for st in s["steps"]:
            for variant in (st.get("hosts") or {}).values():
                assert isinstance(variant.get("why"), str)


def test_the_table_speaks_the_worker_s_own_words():
    """The sentences the table expects are the ones the worker builds."""
    assert SCENARIOS[next(n for n in SCENARIOS if "fails chip_setup" in n)]["start_error"] \
        == rom_read_outside_memory(4, 0xFFFFFFF0)
    in_callback = [text for st in SCENARIOS[next(n for n in SCENARIOS if "fails the callback" in n)]["steps"]
                   if st["op"] == "errors" for _, text in st["expect"]]
    assert in_callback == [rom_read_outside_memory(4, 0xFFFFFFF0), rom_read_outside_memory(2, 0xFFFFFFF0)]
    late = next(st for st in SCENARIOS[next(n for n in SCENARIOS if n.startswith("uart late"))]["steps"]
                if st["op"] == "warnings")
    assert late["hosts"]["worker"]["expect"] == [LATE.format(h=2)]


# ── The worker's own surface ─────────────────────────────────────────────────


def probe(**kw) -> tuple[WasmChipRuntime, list[dict]]:
    """The probe in a runtime, before chip_setup, and what it emits."""
    events: list[dict] = []
    rt = WasmChipRuntime(assemble(), {}, events.append, component_id="io", **kw)
    return rt, events


def of(events: list[dict], kind: str) -> list[dict]:
    return [e for e in events if e.get("type") == kind]


class TestUartHandles:
    def test_uart_config_is_handle_0s_and_read_only(self):
        rt, _ = probe()
        assert rt.uart_config is None and rt.uart_count() == 0
        rt.run_chip_setup()
        assert rt.uart_count() == 2
        assert rt.uart_config == {"rx": 0, "tx": 1, "baud_rate": 9600, "on_rx_byte": 1,
                                  "on_tx_done": 2, "user_data": 0xA0}
        with pytest.raises(AttributeError):
            rt.uart_config = None  # type: ignore[misc]

    def test_the_one_uart_writer_hears_handle_0_only(self):
        """A host that passes the one-UART writer (pro's STM32 worker, the
        test hosts) keeps handle 0's bytes; another handle's write still
        completes, on no wire."""
        sent = bytearray()
        rt, _ = probe(uart_writer=sent.extend)
        rt.run_chip_setup()
        assert call(rt, "uart_write", 0, 3) == 1
        assert call(rt, "uart_write", 1, 2) == 1
        assert bytes(sent) == b"ABC"
        assert trace(rt) == ["uart_tx_done ud=a0", "uart_tx_done ud=a1"]

    def test_the_port_writer_hears_every_handle_with_its_number(self):
        sent: list[tuple[int, bytes]] = []
        old = bytearray()
        rt, _ = probe(uart_port_writer=lambda h, data: sent.append((h, bytes(data))),
                      uart_writer=old.extend)
        rt.run_chip_setup()
        call(rt, "uart_write", 1, 2)
        call(rt, "uart_write", 0, 1)
        assert sent == [(1, b"AB"), (0, b"A")]
        assert old == b"", "the port writer takes handle 0's bytes too"

    @pytest.mark.parametrize("writer", ["uart_port_writer", "uart_writer"])
    def test_a_writer_that_fails_is_a_uart_write_error_and_no_tx_done(self, writer):
        def fail(*_args):
            raise RuntimeError("the port is gone")
        rt, events = probe(**{writer: fail})
        rt.run_chip_setup()
        assert call(rt, "uart_write", 0, 3) == 0
        assert [(e["where"], e["error"], e.get("component_id")) for e in of(events, "chip_error")] \
            == [("uart_write", "the port is gone", "io")]
        assert trace(rt) == []

    def test_a_write_before_any_attach_returns_0_and_sends_nothing(self):
        sent: list = []
        rt, _ = probe(uart_port_writer=lambda h, data: sent.append(h))
        assert call(rt, "uart_write", 0, 3) == 0
        assert sent == [] and trace(rt) == []

    def test_feed_uart_byte_reaches_the_handle_it_names_and_drops_the_rest(self):
        rt, events = probe()
        rt.run_chip_setup()
        rt.feed_uart_byte(0x41)
        rt.feed_uart_byte(0x142, handle=1)
        rt.feed_uart_byte(0x43, handle=2)
        rt.feed_uart_byte(0x44, handle=-1)
        assert trace(rt) == ["uart_rx ud=a0 41", "uart_rx ud=a1 42"]
        assert of(events, "chip_error") == []

    def test_a_handle_whose_on_rx_byte_is_0_drops_the_byte(self):
        rt, events = probe()
        rt.run_chip_setup()
        # The third config's on_rx_byte (offset 12 of the one at 256) set to 0.
        rt._write_bytes(256 + 12, (0).to_bytes(4, "little"))
        assert call(rt, "late_attach") == 2
        rt.feed_uart_byte(0x41, handle=2)
        assert trace(rt) == [] and of(events, "chip_error") == []


class TestLateAttach:
    def test_a_late_attach_is_said_once_with_its_handle_by_a_host_that_wires_at_setup(self):
        rt, events = probe(uart_port_writer=lambda h, data: None)
        rt.run_chip_setup()
        assert of(events, "chip_warning") == [], "an attach in chip_setup is wired"
        assert call(rt, "late_attach") == 2
        assert call(rt, "late_attach") == 3
        assert of(events, "chip_warning") == [
            {"type": "chip_warning", "text": LATE.format(h=2), "component_id": "io"}]

    def test_a_host_with_the_one_uart_writer_is_not_said_to(self):
        """Where nothing says the host wires UARTs at chip_setup (the one-UART
        writer, or none), nobody is told: the warning is the port writer's
        contract, so a host that wires a late handle is never misinformed."""
        for kw in ({"uart_writer": lambda data: None}, {}):
            rt, events = probe(**kw)
            rt.run_chip_setup()
            assert call(rt, "late_attach") == 2
            assert of(events, "chip_warning") == []


# Its 1 ms timer's callback reads 4 bytes of the ROM to 0xFFFFFFF0.
TIMER_READS_OUTSIDE = """(module
  (import "env" "memory" (memory 1))
  (import "env" "vx_timer_create" (func $timer_create (param i32 i32) (result i32)))
  (import "env" "vx_timer_start" (func $timer_start (param i32 i64 i32)))
  (import "env" "vx_rom_read" (func $rom_read (param i32 i32 i32)))
  (table (export "__indirect_function_table") 2 funcref)
  (elem (i32.const 1) $tick)
  (func $tick (param i32) (call $rom_read (i32.const 0) (i32.const -16) (i32.const 4)))
  (func (export "chip_setup")
    (call $timer_start (call $timer_create (i32.const 1) (i32.const 0)) (i64.const 1000000) (i32.const 1))))"""


class TestRom:
    ROM = bytes.fromhex(TABLE["romHex"])

    def test_a_read_outside_memory_in_a_timer_is_that_callbacks_error(self):
        """A timer callback whose ROM read leaves the memory is a chip_error
        'timer', in the tab's words (the table's callback row is on_rx_byte),
        and the timer goes on."""
        now = [0]
        events: list[dict] = []
        rt = WasmChipRuntime(wasmtime.wat2wasm(TIMER_READS_OUTSIDE), {}, events.append,
                             component_id="rom-worker", rom=self.ROM, clock=lambda: now[0])
        rt.run_chip_setup()
        now[0] = 1_000_000
        rt.fire_due_timers()
        assert [(e["where"], e["error"], e["component_id"]) for e in of(events, "chip_error")] \
            == [("timer", rom_read_outside_memory(4, 0xFFFFFFF0), "rom-worker")]
        assert rt.next_timer_deadline() == 2_000_000

    def test_the_rom_is_copied_in(self):
        rom = bytearray(self.ROM)
        rt, _ = probe(rom=rom)
        rom[0] = 0
        rt.run_chip_setup()
        assert call(rt, "rom_size") == 16
        call(rt, "rom_read", 0, 1024, 2)
        assert rt._read_bytes(1024, 2) == self.ROM[:2]

    def test_a_read_may_end_at_the_last_byte_of_memory(self):
        """The destination is checked for the bytes the ROM gives, up to and
        including the memory's last byte, as in the tab
        (chip-dac-rom-contract.test.ts)."""
        rt, _ = probe(rom=self.ROM)
        rt.run_chip_setup()
        size = rt._memory.data_len(rt._store)
        call(rt, "rom_read", 0, size - 4, 4)
        assert rt._read_bytes(size - 4, 4) == self.ROM[:4]
        # 8 asked from offset 14 of a 16-byte ROM: 2 copied, into the last 2 bytes.
        call(rt, "rom_read", 14, size - 2, 8)
        assert rt._read_bytes(size - 2, 2) == self.ROM[14:16]

    def test_the_end_of_memory_is_read_at_each_call(self):
        """A memory the chip grew holds a destination it did not hold before."""
        rt, _ = probe(rom=self.ROM)
        rt.run_chip_setup()
        old = rt._memory.data_len(rt._store)
        rt._memory.grow(rt._store, 1)
        call(rt, "rom_read", 0, old, 4)
        assert rt._read_bytes(old, 4) == self.ROM[:4]

    def test_a_destination_outside_memory_fails_before_writing_anything(self):
        """The check is the runtime's: wasmtime's Memory.write counts a
        negative start from the end of the memory."""
        rt, _ = probe(rom=self.ROM)
        rt.run_chip_setup()
        size = rt._memory.data_len(rt._store)
        before = rt._read_bytes(size - 16, 16)
        with pytest.raises(IndexError) as e:
            call(rt, "rom_read", 0, 0xFFFFFFF0, 4)
        assert str(e.value) == "vx_rom_read: the destination (4 bytes at 0xfffffff0) is outside the chip's memory"
        with pytest.raises(IndexError) as e:
            call(rt, "rom_read", 0, size - 2, 4)
        assert str(e.value) == rom_read_outside_memory(4, size - 2)
        assert rt._read_bytes(size - 16, 16) == before

    @pytest.mark.parametrize("record,rom", [
        ({}, b""),
        ({"rom_b64": None}, b""),
        ({"rom_b64": ""}, b""),
        ({"rom_b64": "wMHCww=="}, bytes.fromhex("c0c1c2c3")),
        ({"rom_b64": "AAEC"}, b"\x00\x01\x02"),
    ])
    def test_rom_from_record_reads_canonical_base64(self, record, rom):
        assert rom_from_record(record) == rom

    @pytest.mark.parametrize("value", [
        "wMHCw",          # cut short
        "wMHC\nww==",     # a line break the tab never sends
        "wMHCww==!!",     # a character outside the alphabet
        "wMHC ww==",
        "wMHCwé==",
        123,
        ["wMHCww=="],
        # Values that are not text are not "no ROM", even the falsy ones.
        0,
        False,
        [],
        {},
    ])
    def test_rom_from_record_refuses_anything_else_in_the_workers_words(self, value):
        with pytest.raises(ValueError) as e:
            rom_from_record({"rom_b64": value})
        assert str(e.value) == ROM_INCOMPLETE == "the chip's ROM image did not arrive whole"
