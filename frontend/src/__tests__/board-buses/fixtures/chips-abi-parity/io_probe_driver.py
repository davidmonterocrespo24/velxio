"""Replay the cross-host io table (velxio-prod #497) against the QEMU worker host.

Lives next to the module and the table it drives, as abi_probe_driver.py
does: ONE module (io-probe.wat, assembled here with wasmtime's wat2wasm into
the bytes the browser suite assembles, see assembled-sha256.json) and ONE list
of expected answers (io-expectations.json). test_wasm_chip_abi_parity_io.py
imports this; the browser suite does the same walk in TypeScript
(board-buses-abi-parity-io.test.ts).

`WorkerHost` drives a WasmChipRuntime as esp32_worker.py does. The chip's
bytes go through a port writer that asks a real UartBusTable which guest UART
each handle is on (unit_of(chip_uart_key(runtime, handle))); the table holds
the tab's bus map, and the chip's handles are put on it with add_chip_uarts
once chip_setup returns; a byte a guest UART sends goes to every
registration on that UART (runtimes_on, then feed_uart_byte), as
_on_uart_tx sends it. A chip whose chip_setup fails is the worker's load
error: the text of what run_chip_setup raised. What the worker says in the
chip's console on its own (chip_warning, and chip_log, which the probe never
writes itself) is the table's `warnings`.
"""
from __future__ import annotations

import json
from pathlib import Path

import wasmtime

from app.services.uart_bus_table import UartBusTable, add_chip_uarts, chip_uart_key
from app.services.wasm_chip_runtime import WasmChipRuntime

HERE = Path(__file__).resolve().parent
TABLE = json.loads((HERE / "io-expectations.json").read_text(encoding="utf-8"))
ASSEMBLED: dict[str, str] = json.loads(
    (HERE / "assembled-sha256.json").read_text(encoding="utf-8"))["sha256"]

# The chip's component id, the owner of its handle 0 on the bus.
CHIP = "io"
HOST_KEY = "worker"
# Where the probe keeps its scratch and its trace (io-probe.wat).
SCRATCH = 1024


def assemble(name: str = "io-probe.wat") -> bytes:
    """A module of this folder, from its source, as wasmtime assembles it."""
    return bytes(wasmtime.wat2wasm((HERE / name).read_text(encoding="utf-8")))


def as_i32(v: int) -> int:
    """A uint32 of the table as the i32 a wasm argument is."""
    v = int(v) & 0xFFFFFFFF
    return v - (1 << 32) if v >= (1 << 31) else v


def decode_record(kind: int, a: int, b: int) -> str:
    """One trace record as the table spells it: the same words as the
    TypeScript decoder."""
    if kind == 1:
        return f"uart_rx ud={a:02x} {b:02x}"
    if kind == 2:
        return f"uart_tx_done ud={a:02x}"
    return f"kind{kind} {a} {b}"


def call(rt: WasmChipRuntime, name: str, *args: int) -> int:
    """Call a probe export, as uint32 in and out."""
    fn = rt._exports[name]
    # A probe call runs wasm, which can move the memory: the runtime's own
    # entry points drop their view first, and so does this one.
    rt._drop_mem_view()
    r = fn(rt._store, *[as_i32(a) for a in args])
    rt._drop_mem_view()
    rt._flush_stdout()
    return 0 if r is None else int(r) & 0xFFFFFFFF


def trace(rt: WasmChipRuntime) -> list[str]:
    """The records since the last call, then cleared."""
    start, end = call(rt, "trace_ptr"), call(rt, "trace_end")
    raw = rt._read_bytes(start, end - start)
    out = []
    for at in range(0, len(raw), 12):
        kind, a, b = (int.from_bytes(raw[at + j:at + j + 4], "little") for j in (0, 4, 8))
        out.append(decode_record(kind, a, b))
    call(rt, "trace_clear")
    return out


class WorkerHost:
    """A QEMU worker's plumbing around the probe, minus QEMU."""

    def __init__(self, scenario: dict | None = None) -> None:
        scenario = scenario or {}
        # The guest UARTs by the table's names, and what each one received.
        self.units: dict[str, int] = {n: int(c["unit"]) for n, c in TABLE["controllers"].items()}
        self.received: dict[int, list[int]] = {u: [] for u in self.units.values()}
        self.warnings: list[str] = []
        self.errors: list[list[str]] = []
        self.uart_table = UartBusTable()
        self.uart_table.apply_map(TABLE["uart_map"])
        cell: list = [None]

        def port_writer(handle: int, data: bytes) -> None:
            unit = self.uart_table.unit_of(chip_uart_key(cell[0], handle))
            if unit is None:
                return
            self.received[int(unit)].extend(data)

        rom = None if scenario.get("rom", "") is None else bytes.fromhex(TABLE["romHex"])
        self.rt = WasmChipRuntime(
            assemble(), {}, self._emit,
            pin_map=dict(TABLE["pins"]),
            uart_port_writer=port_writer,
            component_id=CHIP,
            rom=rom,
        )
        for names, field in ((("setup_write_h", "setup_write_n"), "setup_uart_write"),
                             (("setup_off", "setup_dst", "setup_len"), "setup_rom_read")):
            for name, v in zip(names, scenario.get(field) or ()):
                self.rt._exports[name].set_value(self.rt._store, wasmtime.Val.i32(as_i32(v)))
        # The worker's load error: what run_chip_setup raised, as text.
        self.start_error: str | None = None
        try:
            self.rt.run_chip_setup()
        except Exception as e:  # noqa: BLE001 - the worker catches them all
            self.start_error = str(e)
            return
        cell[0] = self.rt
        add_chip_uarts(self.uart_table, self.rt, CHIP)

    def _emit(self, ev: dict) -> None:
        if ev.get("type") in ("chip_warning", "chip_log"):
            self.warnings.append(str(ev.get("text", "")).rstrip("\n"))
        elif ev.get("type") == "chip_error":
            self.errors.append([str(ev.get("where", "")), str(ev.get("error", ""))])

    # ── the ops ─────────────────────────────────────────────────────────

    def call(self, name: str, *args: int) -> int:
        return call(self.rt, name, *args)

    def trace(self) -> list[str]:
        return trace(self.rt)

    def scratch(self, n: int) -> bytes:
        return self.rt._read_bytes(SCRATCH, n)

    def poke(self, data: bytes) -> None:
        self.rt._write_bytes(SCRATCH, data)

    def uart_rx(self, uart: str, data: list[int]) -> None:
        """The guest UART `uart` transmits: every registration the table puts
        on it hears each byte, as _on_uart_tx delivers it."""
        for b in data:
            for target in self.uart_table.runtimes_on(self.units[uart]):
                target.feed_uart_byte(b)

    def take_heard(self) -> dict[str, list[int]]:
        out = {name: list(self.received[u]) for name, u in self.units.items()}
        for u in self.received:
            self.received[u].clear()
        return out

    def take_warnings(self) -> list[str]:
        out, self.warnings = self.warnings, []
        return out

    def take_errors(self) -> list[list[str]]:
        out, self.errors = self.errors, []
        return out


def expected(step: dict, host: str) -> dict:
    """The row as this host must answer it: the shared fields, with the
    host's own variant laid over them when the table names one."""
    row = {k: v for k, v in step.items() if k != "hosts"}
    hosts = step.get("hosts") or {}
    if host in hosts:
        row.update({k: v for k, v in hosts[host].items() if k != "why"})
    return row


def replay(host, scenario: dict, host_key: str = HOST_KEY) -> list[str]:
    """Walk one scenario. Returns one line per row that answered differently,
    so a failing host names every divergence at once."""
    want_error = scenario.get("start_error")
    if host.start_error != want_error:
        return [f"the start: failed with {host.start_error!r}, table says {want_error!r}"]
    if want_error is not None:
        return []
    bad: list[str] = []
    for i, raw in enumerate(scenario["steps"]):
        st = expected(raw, host_key)
        label = f"step {i} {json.dumps({k: v for k, v in raw.items() if k not in ('why', 'hosts')})}"
        op = st["op"]
        if op == "call":
            got = host.call(st["fn"], *[int(a) for a in st.get("args", [])])
            if "ret" in st and got != st["ret"]:
                bad.append(f"{label}: returned {got}, table says {st['ret']}")
            if "heard" in st:
                heard = host.take_heard()
                want = {name: list(st["heard"].get(name, [])) for name in heard}
                if heard != want:
                    bad.append(f"{label}: the board heard {heard}, table says {want}")
        elif op == "uart_rx":
            host.uart_rx(st["uart"], [int(b) for b in st["bytes"]])
        elif op == "trace":
            got = host.trace()
            if got != list(st["expect"]):
                bad.append(f"{label}: trace {got}, table says {st['expect']}")
        elif op == "poke":
            host.poke(bytes.fromhex(st["hex"]))
        elif op == "scratch":
            seen = host.scratch(len(st["hex"]) // 2).hex()
            if seen != st["hex"]:
                bad.append(f"{label}: scratch {seen}, table says {st['hex']}")
        elif op == "warnings":
            got = host.take_warnings()
            if got != list(st["expect"]):
                bad.append(f"{label}: warnings {got}, table says {st['expect']}")
        elif op == "errors":
            got = host.take_errors()
            if got != [list(e) for e in st["expect"]]:
                bad.append(f"{label}: errors {got}, table says {st['expect']}")
        else:
            raise AssertionError(f"unknown op {op!r} in {label}")
    return bad
