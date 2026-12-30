#!/usr/bin/env python3
"""
esp32_worker.py — Standalone ESP32 QEMU subprocess worker.

Runs as a child process of esp32_lib_manager.  Loads libqemu-xtensa in its
own process address space so multiple instances can coexist without DLL state
conflicts.

stdin  line 1 : JSON config
               {"lib_path": "...", "firmware_b64": "...", "machine": "..."}
stdin  line 2+: JSON commands
               {"cmd": "set_pin",          "pin": N,       "value": V}
               {"cmd": "set_adc",          "channel": N,   "millivolts": V}
               {"cmd": "set_adc_raw",      "channel": N,   "raw": V}
               {"cmd": "set_adc_waveform", "channel": N,   "samples_u12_b64": "<base64-LE-uint16>", "period_ns": P}
               {"cmd": "uart_send",        "uart": N,      "data": "<base64>"}
               {"cmd": "set_i2c_response", "addr": N,      "response": V}
               {"cmd": "bus_map",          "spi": [{"owner","bus_id","cs","model"}],
                                           "i2c": [{"owner","bus_id","sda","scl","addresses"}, {"unplaced": [...]}],
                                           "pulls": [{"pin","pull": "up"|"down","owner"}]}
               {"cmd": "bus_attrs",        "owner": "...", "attrs": {name: number}}
               {"cmd": "stop"}

stdout        : JSON event lines (one per line, flushed immediately)
               {"type": "system",       "event": "booted"}
               {"type": "system",       "event": "crash",  "reason": "...", ...}
               {"type": "system",       "event": "reboot", "count": N}
               {"type": "gpio_change",  "pin": N,  "state": V}
               {"type": "gpio_dir",     "pin": N,  "dir": V}
               {"type": "gpio_pull",    "pin": N,  "pull": V}   # 0=none 1=up 2=down
               {"type": "uart_tx",      "uart": N, "byte": V}
               {"type": "ledc_duty",    "channel": N, "duty_pct": F}
               {"type": "rmt_event",    "channel": N, ...}   (only with VELXIO_RMT_ITEMS=1)
               {"type": "ws2812_update","channel": N, "pixels": [...]}
               {"type": "i2c_event",    "bus": N, "addr": N, "event": N, "response": N}
               {"type": "i2c_trace",    "bus": N, "addr": N, "event": N, "op": "...",
                                        "result": N, "reg_ptr": N}   # VELXIO_I2C_TRACE=1 only
               {"type": "spi_event",    "bus": N, "event": N}
               {"type": "bus_diag",     "code": "...", "bus": N, "owners": [...]}
               {"type": "error",        "message": "..."}

stderr        : debug logs (never part of the JSON protocol)
"""
import base64
import ctypes
import json
import math
import os
import queue
import re
import struct
import sys
import tempfile
import threading
import time

# DHT22 reply model: what arms it and how the frame is paced on the guest's
# clock (issue #291). Same fallback dance as the slave modules below.
try:
    from app.services.esp32_dht22 import (
        Dht22Reply as _Dht22Reply,
        Dht22Trigger as _Dht22Trigger,
        coerce_number as _dht22_num,
        dht22_payload as _dht22_payload_bytes,
        dht11_payload as _dht11_payload_bytes,
        dht22_phases as _dht22_phases,
    )
except ImportError:
    import importlib.util as _ilu_dht, pathlib as _pl_dht, sys as _sys_dht
    _spec_dht = _ilu_dht.spec_from_file_location(
        'esp32_dht22', _pl_dht.Path(__file__).parent / 'esp32_dht22.py')
    _mod_dht = _ilu_dht.module_from_spec(_spec_dht)  # type: ignore[arg-type]
    _sys_dht.modules['esp32_dht22'] = _mod_dht
    _spec_dht.loader.exec_module(_mod_dht)  # type: ignore[union-attr]
    _Dht22Reply = _mod_dht.Dht22Reply            # type: ignore[assignment]
    _Dht22Trigger = _mod_dht.Dht22Trigger        # type: ignore[assignment]
    _dht22_num = _mod_dht.coerce_number          # type: ignore[assignment]
    _dht22_payload_bytes = _mod_dht.dht22_payload  # type: ignore[assignment]
    _dht11_payload_bytes = _mod_dht.dht11_payload  # type: ignore[assignment]
    _dht22_phases = _mod_dht.dht22_phases        # type: ignore[assignment]

# Membrane keypad: the matrix as a circuit, not a scan (issue #327).
try:
    from app.services.matrix_keypad import MatrixKeypad as _MatrixKeypad
except ImportError:
    import importlib.util as _ilu_kp, pathlib as _pl_kp, sys as _sys_kp
    _spec_kp = _ilu_kp.spec_from_file_location(
        'matrix_keypad', _pl_kp.Path(__file__).parent / 'matrix_keypad.py')
    _mod_kp = _ilu_kp.module_from_spec(_spec_kp)  # type: ignore[arg-type]
    _sys_kp.modules['matrix_keypad'] = _mod_kp
    _spec_kp.loader.exec_module(_mod_kp)  # type: ignore[union-attr]
    _MatrixKeypad = _mod_kp.MatrixKeypad          # type: ignore[assignment]

# IR envelope model: the demodulator's output, paced in real guest time (the
# DHT22 player's per-read cap is wrong for a 50 us sampling ISR — see
# esp32_ir.py). Same fallback dance as above.
try:
    from app.services.esp32_ir import (
        IrReply as _IrReply,
        envelope_phases as _ir_envelope_phases,
        nec_pulses as _ir_nec_pulses,
    )
except ImportError:
    import importlib.util as _ilu_ir, pathlib as _pl_ir, sys as _sys_ir
    _spec_ir = _ilu_ir.spec_from_file_location(
        'esp32_ir', _pl_ir.Path(__file__).parent / 'esp32_ir.py')
    _mod_ir = _ilu_ir.module_from_spec(_spec_ir)  # type: ignore[arg-type]
    _sys_ir.modules['esp32_ir'] = _mod_ir
    _spec_ir.loader.exec_module(_mod_ir)  # type: ignore[union-attr]
    _IrReply = _mod_ir.IrReply                       # type: ignore[assignment]
    _ir_envelope_phases = _mod_ir.envelope_phases    # type: ignore[assignment]
    _ir_nec_pulses = _mod_ir.nec_pulses              # type: ignore[assignment]

# I2C slave state machines — extracted to a standalone module for testability
try:
    from app.services.esp32_i2c_slaves import (
        MPU6050Slave as _MPU6050Slave,
        BMP280Slave  as _BMP280Slave,
        DS1307Slave  as _DS1307Slave,
        DS3231Slave  as _DS3231Slave,
        I2CWriteSink as _I2CWriteSink,
        find_build_times as _find_build_times,
        rtc_slave as _rtc_slave,
        bmp280_slave as _bmp280_slave,
        mpu6050_slave as _mpu6050_slave,
    )
except ImportError:
    # Fallback: direct import when running from backend/ directory as subprocess
    import importlib.util, pathlib, sys as _sys
    _here = pathlib.Path(__file__).parent
    _spec = importlib.util.spec_from_file_location('esp32_i2c_slaves', _here / 'esp32_i2c_slaves.py')
    _mod  = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
    # Register in sys.modules BEFORE exec — @dataclass looks up cls.__module__
    # there, and crashes with AttributeError on None when missing.
    _sys.modules['esp32_i2c_slaves'] = _mod
    _spec.loader.exec_module(_mod)  # type: ignore[union-attr]
    _MPU6050Slave = _mod.MPU6050Slave  # type: ignore[assignment]
    _BMP280Slave  = _mod.BMP280Slave   # type: ignore[assignment]
    _DS1307Slave  = _mod.DS1307Slave   # type: ignore[assignment]
    _DS3231Slave  = _mod.DS3231Slave   # type: ignore[assignment]
    _I2CWriteSink = _mod.I2CWriteSink  # type: ignore[assignment]
    _find_build_times = _mod.find_build_times  # type: ignore[assignment]
    _rtc_slave = _mod.rtc_slave  # type: ignore[assignment]
    _bmp280_slave = _mod.bmp280_slave  # type: ignore[assignment]
    _mpu6050_slave = _mod.mpu6050_slave  # type: ignore[assignment]

# The table those slaves answer from, by (controller, address) and removed by
# identity (project board-buses-2026-09, F5). Same fallback dance.
try:
    from app.services.i2c_bus_table import (
        I2cBusTable as _I2cBusTable,
        NOT_ROUTED as _I2C_NOT_ROUTED,
        owner_of as _i2c_owner_of,
    )
except ImportError:
    import importlib.util, pathlib, sys as _sys
    _here = pathlib.Path(__file__).parent
    _spec = importlib.util.spec_from_file_location('i2c_bus_table', _here / 'i2c_bus_table.py')
    _mod = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
    _sys.modules['i2c_bus_table'] = _mod
    _spec.loader.exec_module(_mod)  # type: ignore[union-attr]
    _I2cBusTable = _mod.I2cBusTable        # type: ignore[assignment]
    _I2C_NOT_ROUTED = _mod.NOT_ROUTED      # type: ignore[assignment]
    _i2c_owner_of = _mod.owner_of          # type: ignore[assignment]

# The UART chips this worker hosts, by the guest UART their wiring puts them
# on (project board-buses-2026-09, F6). Shared with the STM32 worker.
try:
    from app.services.uart_bus_table import (
        UartBusTable as _UartBusTable,
        NOT_ROUTED as _UART_NOT_ROUTED,
        owner_of as _uart_owner_of,
        chip_uart_key as _chip_uart_key,
        add_chip_uarts as _add_chip_uarts,
        remove_chip_uarts as _remove_chip_uarts,
    )
except ImportError:
    import importlib.util, pathlib, sys as _sys
    _here = pathlib.Path(__file__).parent
    _spec = importlib.util.spec_from_file_location('uart_bus_table', _here / 'uart_bus_table.py')
    _mod = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
    _sys.modules['uart_bus_table'] = _mod
    _spec.loader.exec_module(_mod)  # type: ignore[union-attr]
    _UartBusTable = _mod.UartBusTable      # type: ignore[assignment]
    _UART_NOT_ROUTED = _mod.NOT_ROUTED     # type: ignore[assignment]
    _uart_owner_of = _mod.owner_of         # type: ignore[assignment]
    _chip_uart_key = _mod.chip_uart_key    # type: ignore[assignment]
    _add_chip_uarts = _mod.add_chip_uarts  # type: ignore[assignment]
    _remove_chip_uarts = _mod.remove_chip_uarts  # type: ignore[assignment]

# The level of the pads a module's pull resistor is on (board-buses.md, "Pull
# resistors on a line"): QEMU's injection keeps the last level written, and a
# released line has to go where the module's resistor takes it. Shared with
# the STM32 worker.
try:
    from app.services.pad_model import PadModel as _PadModel
except ImportError:
    import importlib.util, pathlib, sys as _sys
    _here = pathlib.Path(__file__).parent
    _spec = importlib.util.spec_from_file_location('pad_model', _here / 'pad_model.py')
    _mod = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
    _sys.modules['pad_model'] = _mod
    _spec.loader.exec_module(_mod)  # type: ignore[union-attr]
    _PadModel = _mod.PadModel              # type: ignore[assignment]

# The microSD has no slave of its own here any more (project
# board-buses-2026-09, F4). It used to be `esp32_sd_slave.SdSpiSlave`, a third
# hand-kept copy of the SD-over-SPI protocol that had already drifted from the
# two in the browser. The card now arrives in the bus map like every other
# responder, as the portable model the tab and the Linux host run too, and it
# answers through the same chip-select table as the rest.

# The WASM chip runtime, shared by the custom chips the canvas sends as
# sensors and by the portable responders the browser puts in the SPI bus map
# (project board-buses-2026-09, F4). Loaded on first use, and by the same
# two-step the slave modules above use: `app.services` is not always on
# sys.path inside this subprocess.
_CHIP_RUNTIME_API: list = []


def _chip_runtime_api():
    """(WasmChipRuntime, decode_blobs, hosted_model_identity), or three Nones
    when the runtime is not importable here. Cached: a bus map arrives on
    every membership change and loading wasmtime again per call is not free."""
    if _CHIP_RUNTIME_API:
        return _CHIP_RUNTIME_API[0]
    try:
        from app.services.wasm_chip_runtime import (  # type: ignore[import-not-found]
            WasmChipRuntime as _RT, decode_blobs as _blobs,
            hosted_model_identity as _ident,
        )
    except ImportError:
        try:
            import importlib.util as _ilu_rt, pathlib as _pl_rt, sys as _sys_rt
            _spec_rt = _ilu_rt.spec_from_file_location(
                'wasm_chip_runtime', _pl_rt.Path(__file__).parent / 'wasm_chip_runtime.py')
            _mod_rt = _ilu_rt.module_from_spec(_spec_rt)  # type: ignore[arg-type]
            _sys_rt.modules['wasm_chip_runtime'] = _mod_rt
            _sys_rt.modules.setdefault('app.services.wasm_chip_runtime', _mod_rt)
            _spec_rt.loader.exec_module(_mod_rt)  # type: ignore[union-attr]
            _RT, _blobs = _mod_rt.WasmChipRuntime, _mod_rt.decode_blobs
            _ident = _mod_rt.hosted_model_identity
        except Exception as _e:  # noqa: BLE001
            _log(f'[bus_map] no WASM chip runtime here: {_e!r}')
            _RT, _blobs, _ident = None, None, None
    _CHIP_RUNTIME_API.append((_RT, _blobs, _ident))
    return _CHIP_RUNTIME_API[0]


# ─── stdout helpers ──────────────────────────────────────────────────────────

_stdout_lock = threading.Lock()

# _emit is called from QEMU callback context (the iothread — _on_uart_tx fires
# per UART byte). A blocking stdout write there freezes the ENTIRE guest when
# the parent's pipe fills (64 KB) because the reader stalls: observed as an
# intermittent boot hang right after the ROM log (~the point where the
# accumulated JSON events cross the pipe capacity). Decouple with a bounded
# queue + dedicated writer thread so QEMU never blocks on stdout. Under
# extreme backpressure we drop events (counted, reported on stderr) — losing
# telemetry beats freezing the emulated CPU.
_emit_q: 'queue.Queue[dict | None]' = queue.Queue(maxsize=20000)
_emit_dropped = 0


def _emit(obj: dict) -> None:
    """Queue one JSON event line for stdout (never blocks QEMU callbacks)."""
    global _emit_dropped
    try:
        _emit_q.put_nowait(obj)
    except queue.Full:
        _emit_dropped += 1
        if _emit_dropped % 1000 == 1:
            sys.stderr.write(f'[esp32_worker] WARNING: stdout backpressure, '
                             f'{_emit_dropped} events dropped\n')
            sys.stderr.flush()


def _emit_writer_loop() -> None:
    """Drain the event queue to stdout. Runs on its own thread for the whole
    worker lifetime; a None sentinel (posted at shutdown) ends the loop."""
    while True:
        obj = _emit_q.get()
        if obj is None:
            return
        lines = [json.dumps(obj)]
        done = False
        # Opportunistically batch whatever else is queued into one write.
        try:
            while True:
                nxt = _emit_q.get_nowait()
                if nxt is None:
                    done = True
                    break
                lines.append(json.dumps(nxt))
        except queue.Empty:
            pass
        with _stdout_lock:
            sys.stdout.write('\n'.join(lines) + '\n')
            sys.stdout.flush()
        if done:
            return


threading.Thread(target=_emit_writer_loop, name='emit-writer', daemon=True).start()


def _log(msg: str) -> None:
    """Write a debug message to stderr (invisible to parent's stdout reader)."""
    sys.stderr.write(f'[esp32_worker] {msg}\n')
    sys.stderr.flush()


def _env_flag(name: str) -> bool:
    return os.environ.get(name, '').strip().lower() in ('1', 'true', 'yes', 'on')


# VELXIO_I2C_TRACE=1 in the backend's environment (the worker inherits it):
# one stderr line and one `i2c_trace` event for every I2C event a model of
# this worker answers. Off unless asked for, read once. Both are written from
# the QEMU thread inside the guest's bus transaction, and the log line is a
# flushed write: measured at about 0.8 ms on top of every register read, and
# about 1,600 lines a second from a sketch that polls a sensor. Nothing in the
# tab reads `i2c_trace`; it is there for whoever debugs a driver.
I2C_TRACE = _env_flag('VELXIO_I2C_TRACE')


def refuse_unmodelled_line_sensor(record: dict) -> bool:
    """Answer a line sensor this worker has no model for. True when refused.

    The sensor channel also carries I2C parts, display panels and custom chips,
    which are taken silently; only a record that came through the line contract
    (`line_request`, set by the frontend's requestLine) is owed an answer. The
    frontend files the refusal against the component that asked, and the
    circuit check prints it at Run exactly like a refusal it made itself.

    This is what replaced the list the frontend used to keep: the board says
    yes to every line sensor, and the side that owns the models says which ones
    it has.
    """
    if not record.get('line_request'):
        return False
    stype = str(record.get('sensor_type') or record.get('type') or '')
    if stype in LINE_MODEL_TYPES:
        return False
    _emit({'type': 'system', 'event': 'sensor_refused',
           'sensor_type': stype,
           'pin': int(record.get('pin', -1) or -1),
           'component_id': record.get('component_id'),
           'why': ("this board's QEMU worker models "
                   f"{', '.join(LINE_MODEL_TYPES)}, not '{stype}'")})
    _log(f"line sensor refused: {stype} on gpio {record.get('pin')}")
    return True


# ─── Custom-chip net bus ────────────────────────────────────────────────────
# One bus per worker, shared by every custom chip on this board, so a chip pin
# wired only to another chip's pin still carries a level. Created on the first
# chip that ships a `nets` list; older frontends send none, the bus stays None
# and the GPIO-only behaviour is exactly what it was.
_chip_net_bus: list = [None]


def _get_chip_net_bus(chip_net_bus_cls):
    """Lazily build the worker's ChipNetBus. A level change on a net whose
    members live in another worker is published as a `chip_net` event; the
    frontend interconnect relays it to the peer board's worker."""
    if _chip_net_bus[0] is None:
        def _publish(net_id: str, level: int, ts_ns: int) -> None:
            _emit({'type': 'chip_net', 'net': net_id, 'level': level, 'ts': ts_ns})
        _chip_net_bus[0] = chip_net_bus_cls(publisher=_publish)
    return _chip_net_bus[0]


# One-way latency of the chip-net bridge in nanoseconds: [count, min, max, sum].
# Both workers stamp with time.monotonic_ns and CLOCK_MONOTONIC is system-wide on
# Linux, so the two processes read one clock and this subtraction is a real
# one-way time rather than a clock offset. It is the floor under the bit period a
# chip protocol can use across two boards, so it is worth stating rather than
# leaving people to guess.
_chip_net_rx_stats = [0, 0, 0, 0]


# Time the command thread spends waiting for QEMU's iothread lock before it can
# apply a bridged edge: [count, max_ns, sum_ns]. A slow lock here is a slow
# net, whatever the bridge did.
_chip_net_lock_stats = [0, 0, 0]


def _note_chip_net_lock_wait(wait_ns: int) -> None:
    st = _chip_net_lock_stats
    st[0] += 1
    st[1] = max(st[1], wait_ns)
    st[2] += wait_ns
    if st[0] % 200 == 0:
        _log(f'[custom-chip chip_net] lock wait us over {st[0]} edges: '
             f'avg={st[2] / st[0] / 1000:.0f} max={st[1] / 1000:.0f}')


def _note_chip_net_latency(ts_ns: int) -> None:
    if ts_ns <= 0:
        return
    delta = time.monotonic_ns() - ts_ns
    if delta < 0:
        return
    st = _chip_net_rx_stats
    st[0] += 1
    st[1] = delta if st[0] == 1 else min(st[1], delta)
    st[2] = max(st[2], delta)
    st[3] += delta
    if st[0] % 200 == 0:
        _log(f'[custom-chip chip_net] {st[0]} hops, one-way us: '
             f'min={st[1] / 1000:.0f} avg={st[3] / st[0] / 1000:.0f} '
             f'max={st[2] / 1000:.0f}')


# ─── GPIO pinmap (identity: slot i → GPIO i-1) ──────────────────────────────
# ESP32 has 40 GPIOs (0-39), ESP32-C3 only has 22 (0-21).
# The pinmap is rebuilt after reading config (see main()), defaulting to ESP32.

# QEMU machines whose SoC model instantiates a WiFi MAC. The S3 machine does
# not (hw/xtensa/esp32s3.c never calls qemu_find_nic_info), so it must not be
# handed a NIC — see the radio block in start().
_WIFI_MACHINES = {'esp32-picsimlab'}


# The classic ESP32's WiFi MAC, at its DPORT address and at the APB alias the
# IDF driver actually uses (0x3ff73000 - DR_REG_DPORT_APB_BASE + APB_REG_BASE).
# One page each, matching the region hw/misc/esp32_wifi.c maps.
_WIFI_MAC_RANGES = ((0x3ff73000, 0x3ff74000), (0x60033000, 0x60034000))


# The classic ESP32's factory MAC, the one the in-browser engine reports
# (esp32js src/memory-map.ts seeds EFUSE_BLK0_RDATA1 = 0xc4000110 and RDATA2 =
# 0x00b9240a): 24:0a:c4:00:01:10, under Espressif's 24:0a:c4 OUI. The fork's
# eFuse device, given no drive, fills BLK0 with 0x00c40a24 / 0x00fe1001, which
# ESP-IDF reads as 10:01:00:c4:0a:24: the same bytes in the other order, so
# one sketch printed a different MAC (and built different MAC-derived topics
# and client IDs) on each engine (velxio/velxio-prod#187).
ESP32_FACTORY_MAC = bytes([0x24, 0x0A, 0xC4, 0x00, 0x01, 0x10])


def esp32_mac_crc8(mac: bytes) -> int:
    """The ROM's esp_rom_efuse_mac_address_crc8: CRC-8 over MAC[0..5],
    polynomial 0x8C (0x31 reflected), init 0. Only the classic ESP32 keeps
    it in eFuse, and ESP-IDF refuses a MAC whose CRC does not match."""
    crc = 0
    for byte in mac:
        crc ^= byte
        for _ in range(8):
            crc = (crc >> 1) ^ 0x8C if crc & 1 else crc >> 1
    return crc


def esp32_efuse_image(mac: bytes = ESP32_FACTORY_MAC) -> bytes:
    """The classic ESP32's eFuse as the fork's device reads it from its drive
    (Esp32EfuseRegs: BLK0, 7 words, then BLK1-3, 8 words each, little
    endian), blank but for the factory MAC: ESP-IDF's table puts MAC[0..5] at
    BLK0 bits 72, 64, 56, 48, 40, 32 and the MAC's CRC at bit 80
    (components/efuse/esp32/esp_efuse_table.csv). Blank is what the fork
    holds without a drive, the MAC aside."""
    words = [0] * (7 + 8 * 3)
    words[1] = mac[5] | (mac[4] << 8) | (mac[3] << 16) | (mac[2] << 24)
    words[2] = mac[1] | (mac[0] << 8) | (esp32_mac_crc8(mac) << 16)
    return struct.pack(f'<{len(words)}I', *words)


def efuse_drive_args(machine: str, path: str) -> list[bytes]:
    """The QEMU arguments that hand `machine` the eFuse image at `path`, or
    none: only the classic ESP32's device (nvram.esp32.efuse) is given one.
    The S3 and C3 machines have eFuse devices of their own."""
    if machine != 'esp32-picsimlab':
        return []
    return [
        b'-drive', f'file={path},if=none,format=raw,id=efuse'.encode(),
        b'-global', b'driver=nvram.esp32.efuse,property=drive,value=efuse',
    ]


def wifi_nic_arg(machine: str, wifi_enabled: bool,
                 hostfwd_port: int = 0) -> str | None:
    """The `-nic` value for this machine, or None if it gets no radio.

    On the classic ESP32 the radio is attached whether or not the sketch
    appears to use it, because a real ESP32 has one either way. It used to be
    conditional on wifi_enabled, which made a source-scanning GUESS
    load-bearing: the fork only instantiates the MAC when a NIC is present
    (`qemu_find_nic_info(TYPE_ESP32_WIFI)` in hw/xtensa/esp32.c), so a sketch
    the scanner misread as WiFi-less ran on a machine with nothing mapped at
    DR_REG_WIFI_BASE. The firmware's first register touch then took an
    unmapped-peripheral fault — `Guru Meditation Error
    (LoadStorePIFAddrError)`, EXCVADDR 0x60033c00 — which reads as a Velxio
    crash and says nothing about WiFi. That is issue #260, and one bad guess
    was all it took.

    Measured before making it unconditional, on a sketch that never touches
    WiFi: boot time, guest-clock-vs-real-time and container CPU all unchanged
    over 4 paired runs. The AP's beacon timer runs on QEMU_CLOCK_REALTIME —
    the reason -icount is off for Xtensa — but idle beacons cost nothing here.

    `wifi_enabled` still gates the host forward, which exposes the GUEST's
    server to the host and so belongs to a sketch that actually serves. The
    forward listens on loopback only: without a host address slirp binds
    every interface, and its one consumer, the backend's gateway proxy
    (iot_gateway.py), dials 127.0.0.1.

    The ESP32-C3 is the exception, and gets its radio only when the sketch
    uses WiFi. The C3 machine of the fork does not survive the NIC: with an
    esp32c3_wifi NIC present, esp32c3_init_openeth cold-resets the eFuse
    device before the machine has realized it (hw/riscv/esp32c3_picsimlab.c),
    the reset reloads the eFuse mirror, and the mirror is only allocated in
    realize (hw/nvram/esp_efuse.c). The worker died half a second after
    launch with `esp_efuse_reload_from_blk: Assertion 's->mirror' failed`, on
    every C3 run since the radio became unconditional, and the tab stayed at
    "booting". So on this machine the guess is load-bearing again, the other
    way round: a sketch the scanner reads as WiFi-less boots, and one that
    uses WiFi still meets the assertion until the fork realizes the eFuse
    first or the run brings an eFuse drive of its own.
    """
    if 'c3' in machine:
        if not wifi_enabled:
            return None
        model = 'esp32c3_wifi'
    elif machine in _WIFI_MACHINES:
        model = 'esp32_wifi'
    else:
        # The S3 machine models no radio (hw/xtensa/esp32s3.c never looks for
        # the NIC), so handing it one would leave an unconsumed netdev.
        return None
    arg = f'user,model={model},net=192.168.4.0/24'
    if wifi_enabled and hostfwd_port:
        arg += f',hostfwd=tcp:127.0.0.1:{hostfwd_port}-192.168.4.15:80'
    return arg


def _explain_pif_fault(chunk: bytes) -> str | None:
    """Turn a LoadStorePIFAddrError dump into a sentence about what it means.

    The panic reports an address and nothing else, so a user reading it has no
    way to know the chip was reaching for a peripheral this machine does not
    model. A week of debugging went into issue #260 for exactly that reason.
    Returns the line to print once EXCVADDR has been seen, or None if this
    chunk does not carry it yet.
    """
    m = re.search(rb'EXCVADDR\s*:\s*0x([0-9a-fA-F]+)', chunk)
    if not m:
        return None
    addr = int(m.group(1), 16)
    where = ('the WiFi MAC' if any(lo <= addr < hi for lo, hi in _WIFI_MAC_RANGES)
             else 'a peripheral')
    return (f'\r\n[velxio] That panic is not a bug in your sketch: the firmware '
            f'read {where} at 0x{addr:08x}, which this emulated machine does not '
            f'provide. Nothing is mapped there, so the CPU faulted.\r\n')


_GPIO_COUNT = 40
_PINMAP = (ctypes.c_int16 * (_GPIO_COUNT + 1))(
    _GPIO_COUNT,
    *range(_GPIO_COUNT),
)


def _build_pinmap(gpio_count: int):
    """Build a pinmap array for the given GPIO count."""
    global _GPIO_COUNT, _PINMAP
    _GPIO_COUNT = gpio_count
    _PINMAP = (ctypes.c_int16 * (gpio_count + 1))(
        gpio_count,
        *range(gpio_count),
    )

# ─── ctypes callback types ───────────────────────────────────────────────────

_WRITE_PIN = ctypes.CFUNCTYPE(None,            ctypes.c_int,   ctypes.c_int)
_DIR_PIN   = ctypes.CFUNCTYPE(None,            ctypes.c_int,   ctypes.c_int)
_I2C_EVENT = ctypes.CFUNCTYPE(ctypes.c_int,    ctypes.c_uint8, ctypes.c_uint8, ctypes.c_uint16)
_SPI_EVENT = ctypes.CFUNCTYPE(ctypes.c_uint8,  ctypes.c_uint8, ctypes.c_uint16)
_UART_TX   = ctypes.CFUNCTYPE(None,            ctypes.c_uint8, ctypes.c_uint8)
_RMT_EVENT = ctypes.CFUNCTYPE(None,            ctypes.c_uint8, ctypes.c_uint32, ctypes.c_uint32)
# Synchronous GPIO Matrix routing callback. Fires on every guest write
# to GPIO_FUNCx_OUT_SEL_CFG_REG with the full 9-bit signal_id; replaces
# the 100 ms poll path in _refresh_signal_routing() once the prod
# burn-in window confirms parity. Requires libqemu-{xtensa,riscv32}
# 1.1.0+; older binaries omit the field and the placeholder runs.
_GPIO_MATRIX_CB = ctypes.CFUNCTYPE(None,        ctypes.c_int, ctypes.c_int)
# Batched write-only SPI: (id, const uint8_t *mosi, int len). Collapses the
# per-byte picsimlab_spi_event ctypes crossing for TFT-style bulk writes.
# Trailing field — older libqemu builds (without the C-side batch path) simply
# never call it and fall back to per-byte picsimlab_spi_event.
_SPI_BATCH = ctypes.CFUNCTYPE(None, ctypes.c_uint8, ctypes.POINTER(ctypes.c_uint8), ctypes.c_int)


class _CallbacksT(ctypes.Structure):
    _fields_ = [
        ('picsimlab_write_pin',         _WRITE_PIN),
        ('picsimlab_dir_pin',           _DIR_PIN),
        ('picsimlab_i2c_event',         _I2C_EVENT),
        ('picsimlab_spi_event',         _SPI_EVENT),
        ('picsimlab_uart_tx_event',     _UART_TX),
        ('pinmap',                      ctypes.c_void_p),
        ('picsimlab_rmt_event',         _RMT_EVENT),
        ('picsimlab_gpio_matrix_cb',    _GPIO_MATRIX_CB),
        ('picsimlab_spi_event_batch',   _SPI_BATCH),
    ]


# ─── RMT / WS2812 NeoPixel decoder ───────────────────────────────────────────

def _decode_rmt_item(value: int) -> tuple[int, int, int, int]:
    """Unpack a 32-bit RMT item → (level0, duration0, level1, duration1).

    The layout is duration0[14:0], level0[15], duration1[30:16], level1[31] —
    duration0 lives in the LOW half (IDF's rmt_symbol_word_t, and the legacy
    rmt_item32_t before it). The two halves used to be read mirrored, so on a
    WS2812 symbol — whose second half is always the low period, level1 = 0 —
    `level0` came out 0 for every item and the bit classifier below, which is
    gated on level0 == 1, never appended a single bit.
    """
    duration0 =  value        & 0x7FFF
    level0    = (value >> 15) & 1
    duration1 = (value >> 16) & 0x7FFF
    level1    = (value >> 31) & 1
    return level0, duration0, level1, duration1


def _ws281x_bit(high: int, low: int) -> int:
    """The bit a WS281x pixel reads from `high` ticks up then `low` ticks down."""
    return 1 if 7 * high > 5 * low else 0


class _RmtDecoder:
    """Accumulate RMT items for one channel; flush complete WS2812 frames."""

    def __init__(self, channel: int):
        self.channel  = channel
        self._bits:   list[int] = []
        self._pixels: list[dict] = []

    @staticmethod
    def _bits_to_byte(bits: list[int], offset: int) -> int:
        val = 0
        for i in range(8):
            val = (val << 1) | bits[offset + i]
        return val

    def feed(self, value: int) -> list[dict] | None:
        """
        Process one RMT item.
        Returns a list of {r, g, b} pixel dicts on end-of-frame, else None.
        """
        level0, dur0, _level1, dur1 = _decode_rmt_item(value)

        # Reset pulse (both durations zero) signals end of frame
        if dur0 == 0 and dur1 == 0:
            pix = list(self._pixels)
            self._pixels.clear()
            self._bits.clear()
            return pix or None

        # Classify the bit by the share of its own symbol that is high, not
        # against an absolute tick count: the resolution is the driver's choice.
        # The old fixed threshold of 48 ticks was an order of magnitude off for
        # the two drivers in this image, which both build symbols at 10 MHz with
        # 8 ticks for a 1 and 4 for a 0, so every bit classified as 0: a black
        # strip.
        #
        # The cut is 5/12 of the symbol, not one half. A pixel samples the line
        # a fixed time after the rising edge (about 0.48 us), so a '1' only has
        # to stay high past that point. "High longer than low" read FastLED's
        # WS2811 and WS2813 as black: their '1' is 640 ns high and 640 ns low,
        # exactly half. 5/12 sits above the longest '0' any driver emits (1/3)
        # and below the shortest '1' (1/2). The in-browser engines use the same
        # rule (ws281xBit).
        if level0 == 1 and dur0 > 0:
            self._bits.append(_ws281x_bit(dur0, dur1))

        # Every 24 bits → one GRB pixel → convert to RGB
        while len(self._bits) >= 24:
            g = self._bits_to_byte(self._bits, 0)
            r = self._bits_to_byte(self._bits, 8)
            b = self._bits_to_byte(self._bits, 16)
            self._pixels.append({'r': r, 'g': g, 'b': b})
            self._bits = self._bits[24:]

        return None


# ─── Main ─────────────────────────────────────────────────────────────────────

# ── -icount policy ────────────────────────────────────────────────────────────
# Instruction-driven guest time on the Xtensa machines is opt-in per run,
# because it makes the boot ~3x slower (MicroPython banner at 20 s with
# shift 4, 35 s with shift 3, 7 s without). What needs it: a MicroPython
# single-wire sensor driver times its pulses in microseconds with 100 us
# timeouts, and without -icount this guest reads a GPIO only every 40-90 us of
# host time (each read exits into a Python callback), so a 26 us pulse cannot
# be observed at all. Under -icount shift 4 a read costs ~0.9 us of guest time
# and the DHT22 decoded 21/21 frames over 75 s (issue #291). Shift 5 halves the
# boot again but its ~40 us per-frame hiccup flipped a '0' bit (checksum error).
#
# Arduino runs keep the fast boot: Adafruit's DHT.h counts reads and the
# HC-SR04 echo is timed on the guest clock, both fine at host time. WiFi keeps
# -icount off: the AP beacon timer runs on QEMU_CLOCK_REALTIME (issue #260).
ICOUNT_SHIFT_C3 = 3
ICOUNT_SHIFT_LINE_SENSORS = 4
# Every sensor whose MODEL runs in this worker, on a line it owns. The frontend
# keeps no copy of this: an ESP32 board takes every line sensor the contract
# offers it and this worker answers for itself, refusing what is missing here
# (refuse_unmodelled_line_sensor below). The list it used to mirror —
# Esp32Bridge.WORKER_LINE_MODELS — is how the keypad model stayed invisible to
# the boards that could have run it.
LINE_MODEL_TYPES = ('dht22', 'dht11', 'hc-sr04', 'ir-nec', 'matrix-keypad')
# Of those, the ones whose pulse WIDTHS the guest measures, which is what the
# icount decision below is about. A keypad level is read, never timed.
LINE_SENSOR_TYPES = ('dht22', 'dht11', 'hc-sr04', 'ir-nec')


def icount_shift_for_run(machine: str, wifi_enabled: bool, sensors: list,
                         firmware_is_upy: bool) -> int | None:
    """The `-icount` shift for this run, or None to leave guest time on host time."""
    if 'c3' in machine:
        return ICOUNT_SHIFT_C3
    if wifi_enabled or not firmware_is_upy:
        return None
    if not any(str(s.get('sensor_type', '')) in LINE_SENSOR_TYPES for s in sensors):
        return None
    return ICOUNT_SHIFT_LINE_SENSORS


def main() -> None:  # noqa: C901  (complexity OK for inline worker)
    # ── 1. Read config from stdin ─────────────────────────────────────────────
    raw_cfg = sys.stdin.readline()
    if not raw_cfg.strip():
        _log('No config received on stdin — exiting')
        os._exit(1)
    try:
        cfg = json.loads(raw_cfg)
    except Exception as exc:
        _log(f'Bad config JSON: {exc}')
        os._exit(1)

    lib_path          = cfg['lib_path']
    firmware_b64      = cfg['firmware_b64']
    machine           = cfg.get('machine', 'esp32-picsimlab')
    initial_sensors   = cfg.get('sensors', [])
    wifi_enabled      = cfg.get('wifi_enabled', False)
    wifi_hostfwd_port = cfg.get('wifi_hostfwd_port', 0)

    # Adjust GPIO pinmap based on chip: ESP32-C3 has only 22 GPIOs; the
    # ESP32-S3 has 49 (GPIO0..48). The identity pinmap's length is what
    # picsimlab_wire_gpio iterates, so the S3 needs 49 for pins 40..48 to be
    # wired to the host (bank-1 named outputs in the widened esp32_gpio model).
    if 'c3' in machine:
        _build_pinmap(22)
    elif 's3' in machine:
        _build_pinmap(49)

    # ── 2. Load DLL ───────────────────────────────────────────────────────────
    _MINGW64_BIN = r'C:\msys64\mingw64\bin'
    if os.name == 'nt' and os.path.isdir(_MINGW64_BIN):
        os.add_dll_directory(_MINGW64_BIN)
    try:
        lib_size = os.path.getsize(lib_path) if os.path.isfile(lib_path) else 0
        _log(f'Loading library: {lib_path} ({lib_size} bytes)')
        lib = ctypes.CDLL(lib_path)
    except Exception as exc:
        _emit({'type': 'error', 'message': f'Cannot load DLL: {exc}'})
        os._exit(1)
    lib.qemu_picsimlab_get_internals.restype = ctypes.c_void_p

    # Host threads must hold the Big QEMU Lock around anything that can raise
    # a guest interrupt (uart_receive, set_pin with an armed GPIO ISR, camera
    # frames): TCG aborts the whole process otherwise — `tcg_handle_interrupt:
    # assertion failed: (bql_locked())`, issue #273.
    #
    # QEMU renamed the lock across the 8.2/9.x line: the legacy
    # qemu_mutex_lock_iothread_impl/qemu_mutex_unlock_iothread became
    # bql_lock_impl/bql_unlock (same signatures). This resolution only ever
    # tried the LEGACY names, so against the current fork it silently resolved
    # to None and every "locked" path — uart_send included — has been running
    # unlocked since the QEMU base moved. The crash a rotary-encoder ISR
    # produced (#273) was the first path noisy enough to expose it. Try the
    # modern names first, keep the legacy pair as fallback for old prebuilts.
    _lock_iothread = None
    _unlock_iothread = None
    for lock_name, unlock_name in (
        ('bql_lock_impl', 'bql_unlock'),
        ('qemu_mutex_lock_iothread_impl', 'qemu_mutex_unlock_iothread'),
    ):
        try:
            _lock_iothread = getattr(lib, lock_name)
            _lock_iothread.restype = None
            _lock_iothread.argtypes = [ctypes.c_char_p, ctypes.c_int]
            _unlock_iothread = getattr(lib, unlock_name)
            _unlock_iothread.restype = None
            _unlock_iothread.argtypes = []
            break
        except AttributeError:
            _lock_iothread = None
            _unlock_iothread = None
    if _lock_iothread is None:
        # Without the lock every injection is a coin-flip abort; say so once
        # instead of letting the next encoder click read as a random crash.
        _log('BQL lock symbols not found in libqemu — host-injected '
             'interrupts (GPIO ISRs, UART RX) may abort QEMU; rebuild the '
             'fork with bql_lock_impl/bql_unlock exported.')

    # Predicate: is the iothread lock currently held by this thread?
    # Used to avoid re-acquiring when we're already inside a QEMU callback
    # (e.g., chip's vx_uart_write fired from inside _on_uart_tx) or on a
    # thread of ours that took the lock itself (chip_net, the timer thread).
    # Same story as the lock pair above: the current fork exports the modern
    # `bql_locked`, and asking only for the legacy name left this None, so a
    # chip's vx_uart_write from a locked context re-locked the BQL and QEMU
    # died with `bql_lock_impl: assertion failed: (!bql_locked())` the moment
    # a custom chip answered on a UART (the KQ-130F receiver's first frame).
    _iothread_locked = None
    for locked_name in ('bql_locked', 'qemu_mutex_iothread_locked'):
        try:
            _iothread_locked = getattr(lib, locked_name)
            _iothread_locked.restype  = ctypes.c_bool
            _iothread_locked.argtypes = []
            break
        except AttributeError:
            _iothread_locked = None
    if _iothread_locked is None and _lock_iothread is not None:
        _log('BQL "locked" predicate not found in libqemu (bql_locked / '
             'qemu_mutex_iothread_locked) — a custom chip writing a UART from '
             'a locked context will re-lock and abort QEMU.')

    # qemu_system_shutdown_request() schedules a clean shutdown from inside
    # the QEMU main-loop thread (which owns the AIO context).  Calling
    # qemu_cleanup() directly from a Python thread (the command loop) triggers
    # the "blk_exp_close_all_type: in_aio_context_home_thread" assertion
    # because the block device teardown happens on the wrong thread.
    # SHUTDOWN_CAUSE_HOST_SIGNAL = 3 (matches the constant in qapi/run-state.json)
    try:
        _shutdown_request = lib.qemu_system_shutdown_request
        _shutdown_request.restype  = None
        _shutdown_request.argtypes = [ctypes.c_int]
    except AttributeError:
        _shutdown_request = None

    # ── ESP32-CAM frame injection ─────────────────────────────────────────
    # Exported by hw/misc/esp32_i2s_cam.c (the OV2640+I²S patch). When the
    # symbol is absent (= stock library, no camera patch yet), we keep a
    # no-op so the worker stays compatible with un-patched libraries.
    try:
        _push_camera_frame_c = lib.velxio_push_camera_frame
        _push_camera_frame_c.restype  = None
        _push_camera_frame_c.argtypes = [ctypes.c_char_p, ctypes.c_size_t]
        def _push_camera_frame(payload: bytes) -> None:
            buf = ctypes.c_char_p(payload) if payload else None
            n = len(payload) if payload else 0
            if _lock_iothread:
                _lock_iothread(b'esp32_worker.py:camera', 0)
            try:
                _push_camera_frame_c(buf, n)
            finally:
                if _unlock_iothread:
                    _unlock_iothread()
    except AttributeError:
        def _push_camera_frame(payload: bytes) -> None:
            # Stock library — no camera support compiled in. The first
            # time we hit this path we emit a warning so the user
            # understands why fb_get returns nothing; subsequent calls
            # are silent.
            if not getattr(_push_camera_frame, '_warned', False):
                _log('camera_frame: velxio_push_camera_frame symbol '
                     'missing — rebuild libqemu-xtensa with the '
                     'OV2640+I²S patch (test/test-esp32-cam/autosearch).')
                _push_camera_frame._warned = True  # type: ignore[attr-defined]

    # ── 3. Write firmware to a temp file ──────────────────────────────────────
    try:
        # The compiler trims trailing 0xFF padding before serializing (issue
        # #101 — full 4 MB images blew nginx buffers). Re-pad here so QEMU's
        # MTD layer sees a valid power-of-2 flash size.
        # Imported via fallback because this file runs as a subprocess and
        # `app.*` is not on sys.path; mirrors the esp32_i2c_slaves pattern
        # at the top of the file.
        try:
            from app.services.esp32_flash_image import (  # type: ignore[import-not-found]
                firmware_is_micropython, pad_to_flash_size)
        except ImportError:
            import importlib.util as _ilu, pathlib as _pl
            _spec = _ilu.spec_from_file_location(
                'esp32_flash_image',
                _pl.Path(__file__).parent / 'esp32_flash_image.py',
            )
            _mod = _ilu.module_from_spec(_spec)  # type: ignore[arg-type]
            _spec.loader.exec_module(_mod)  # type: ignore[union-attr]
            pad_to_flash_size = _mod.pad_to_flash_size
            firmware_is_micropython = _mod.firmware_is_micropython
        fw_bytes = pad_to_flash_size(base64.b64decode(firmware_b64))
        firmware_is_upy = firmware_is_micropython(fw_bytes)
        tmp = tempfile.NamedTemporaryFile(suffix='.bin', delete=False)
        tmp.write(fw_bytes)
        tmp.close()
        firmware_path: str | None = tmp.name
    except Exception as exc:
        _emit({'type': 'error', 'message': f'Firmware decode error: {exc}'})
        os._exit(1)

    # When this firmware was built, for a clock chip the sketch sets to
    # __DATE__ and __TIME__ (esp32_i2c_slaves, decision D7 of project
    # i2c-model-fidelity-2026-09). Read from the image the first time a
    # sketch sets a clock: megabytes to look through, and most sketches
    # never do.
    _build_times: list = []

    def _firmware_build_times() -> tuple:
        if not _build_times:
            try:
                _build_times.append(tuple(_find_build_times(fw_bytes)))
            except Exception as e:  # noqa: BLE001
                _log(f'build time scan failed: {e!r}')
                _build_times.append(())
        return _build_times[0]

    rom_dir   = os.path.dirname(lib_path).encode()
    args_list = [
        b'qemu',
        b'-M', machine.encode(),
        b'-nographic',
        b'-L', rom_dir,
        b'-drive', f'file={firmware_path},if=mtd,format=raw'.encode(),
    ]

    # Deterministic instruction counting for stable timers. Always on for the
    # ESP32-C3 (RISC-V needs deterministic timing to boot); on the Xtensa
    # machines only for the runs that need it, see icount_shift_for_run().
    icount_shift = icount_shift_for_run(machine, wifi_enabled, initial_sensors, firmware_is_upy)
    if icount_shift is not None:
        args_list.extend([b'-icount', str(icount_shift).encode()])
        if 'c3' not in machine:
            _log(f'-icount {icount_shift}: MicroPython run with a line sensor, '
                 'guest time is instruction-driven (boot takes ~3x longer)')
    elif firmware_is_upy and wifi_enabled and any(
            str(s.get('sensor_type', '')) in LINE_SENSOR_TYPES for s in initial_sensors):
        _log('line sensor on a MicroPython run that uses WiFi: -icount stays off '
             '(issue #260), so a pulse-timing driver will time out on it')

    # ── eFuse: the classic ESP32's factory MAC ─────────────────────────────
    # The same MAC the in-browser engine reports (velxio/velxio-prod#187). The
    # device writes back what the guest burns, so the image is a file of this
    # run's own, removed with the firmware at exit.
    efuse_path: str | None = None
    if efuse_drive_args(machine, ''):
        try:
            tmp_efuse = tempfile.NamedTemporaryFile(suffix='.efuse', delete=False)
            tmp_efuse.write(esp32_efuse_image())
            tmp_efuse.close()
            efuse_path = tmp_efuse.name
            args_list.extend(efuse_drive_args(machine, efuse_path))
        except OSError as exc:
            _log(f'eFuse image not written ({exc!r}): QEMU keeps its default MAC')

    # ── WiFi NIC (slirp user-mode networking) ──────────────────────────────
    # Always present on the classic ESP32, on the C3 only for a sketch that
    # uses WiFi — see wifi_nic_arg().
    nic_arg = wifi_nic_arg(machine, wifi_enabled, wifi_hostfwd_port)
    if nic_arg:
        args_list.extend([b'-nic', nic_arg.encode()])
        _log(f'WiFi radio attached (sketch wants WiFi: {wifi_enabled}): -nic {nic_arg}')
    elif wifi_enabled:
        _log(f'WiFi requested but machine {machine} models no radio — '
             'the sketch will fault if it touches the MAC')

    argc = len(args_list)
    argv = (ctypes.c_char_p * argc)(*args_list)

    # ── 4. Shared mutable state ───────────────────────────────────────────────
    _stopped       = threading.Event()      # set on "stop" command
    _init_done     = threading.Event()      # set when qemu_init() returns
    _sensors_ready = threading.Event()      # set after pre-registering initial sensors
    _i2c_responses: dict[int, int] = {}     # 7-bit addr → response byte (simple)
    # Every I2C slave/sink this worker hosts, by (controller, address), each
    # registered under an identity and removed by it (project board-buses-2026-09,
    # F5). It replaced a dict keyed by address alone, which made Wire and Wire1
    # one bus and let the cleanup of one device evict another at its address.
    # A sensor record registers under ('sensor', pin).
    _i2c_table = _I2cBusTable(emit=lambda ev: _emit(ev) if not _stopped.is_set() else None,
                              resolve_bus=lambda sda: _resolve_i2c_bus(sda))

    def _i2c_add(gpio: int, record: dict, slave, addr) -> None:
        """Put a sensor record's slave on the bus under the record's pin, the
        identity the tab detaches it by. The record's owner links it to the
        tab's bus map, and a `bus` field on the record names its controller
        for a caller that knows it directly. `addr` is one address or every
        address the slave answers (a custom chip can attach several)."""
        addrs = [addr] if isinstance(addr, int) else list(addr)
        _i2c_table.add(('sensor', int(gpio)), slave, addrs,
                       owner=_i2c_owner_of(record), bus=record.get('bus'))
    # ── SPI bus (project board-buses-2026-09, F4) ─────────────────────────
    # QEMU asks for the MISO of every byte synchronously and cannot wait for
    # the tab, so everything that DRIVES MISO runs here, beside the guest. The
    # browser sends one entry per responder that has a portable model
    # (`bus_map`, the microSD among them); the custom chips and the e-paper
    # panels the worker already hosts join the same list. One chip-select table then
    # decides who answers, exactly as the tab's fabric does for a local
    # engine: one selected responder answers, several are the wired-AND of
    # what they drive plus a contention diagnostic, none is the line's idle.
    # Before F4 each of these was an early return of its own and whichever
    # came first in this file won the whole bus.
    SPI_IDLE_MISO = 0xFF
    _spi_models: list = []        # responders built from the browser's map
    _spi_resp:   list = []        # every responder on the bus, in one list
    _spi_sel:    list = []        # the selected ones; recomputed on CS edges
    _spi_any_bus_id = [False]     # does any entry name one controller?
    # The byte function of the ONE selected model and the controller it is
    # pinned to (None: any), when that is the whole answer: a streamed card
    # read is 515 callbacks a sector, and each layer of _spi_answer costs as
    # much as the card itself. None sends the byte through _spi_answer.
    _spi_one: list = [None]
    # (SoC SPI unit, CS index) -> asserted, from the peripheral's own CS
    # events. Keyed by unit: the classic ESP32 reports HSPI's and VSPI's CS0
    # alike, and one must not select a device on the other.
    _hw_cs: dict[tuple[int, int], bool] = {}
    # The controller of the last SPI event QEMU reported. A write-only batch
    # names no controller of its own (see _on_spi_batch), and it is always the
    # one that just asserted its select or clocked the previous byte.
    _spi_last_unit: list = [None]
    _spi_diag_seen: set = set()
    # What the tab LISTENS to. A byte goes into the batch for the browser only
    # if some sink there could be selected while it is clocked (F4-SPEC,
    # "Worker, por byte", step 3). The tab lists the chip selects of every
    # device it keeps (`sinks` entry of the map); until a map says so, and
    # whenever it says it cannot tell, everything is forwarded, which is what
    # the worker did before it knew. `_spi_forward` is kept on edges, like the
    # selection, so the per-byte cost is one list lookup.
    _spi_sinks: list = []         # chip selects of the tab's sinks
    _spi_sinks_known = [False]    # did the last map list them all?
    _spi_forward = [True]         # does the byte being clocked reach the tab?
    _pin_dir: dict[int, int] = {}  # last direction the guest reported (1 = output)
    _blob_drain_lock = threading.Lock()
    _blob_drain_hook: list = [None]  # _drain_blob_writes, once it exists

    # Custom-chip runtimes that registered their respective protocols at chip_setup.
    # Mutated when sensor_type=='custom-chip' is processed in initial_sensors.
    # The UART chips, by the guest UART each one is on (F6): a chip hears the
    # controller whose TX its RX leg is wired to, from the tab's bus map and
    # the live GPIO matrix, and answers into the same one. Before F6 every
    # chip resolved its UART once, at vx_uart_attach, from a static table the
    # frontend guessed, and landed on Serial1 when nothing resolved.
    _uart_table = _UartBusTable(resolve_tx_pad=lambda pad: _resolve_uart_tx_pad(pad))

    _chip_spi_runtimes:  list = []          # runtimes that called vx_spi_attach
    _chip_timer_runtimes: list = []         # runtimes with active timers
    _chip_pin_watch_runtimes: list = []     # runtimes that called vx_pin_watch
    _chip_fb_runtimes: list = []            # runtimes that called vx_framebuffer_init

    # Live GPIO state tracked from QEMU's _on_pin_change callback. Custom-chip
    # runtimes' vx_pin_read consults this to see what the firmware just drove.
    _pin_state: dict[int, int] = {}
    _rmt_decoders:  dict[int, _RmtDecoder] = {}
    _uart0_buf      = bytearray()           # accumulate UART0 for crash detection
    _reboot_count   = [0]
    _crashed        = [False]
    _camera_frame_count = [0]               # ESP32-CAM frame trace counter
    _CRASH_STR      = b'Cache disabled but cached memory region accessed'
    _REBOOT_STR     = b'Rebooting...'
    # A LoadStorePIFAddrError is always the guest touching a peripheral this
    # machine does not model, but the panic dump says only "memory". The
    # address arrives a few lines after the cause, so the cause is latched
    # here until EXCVADDR shows up. See _explain_pif_fault.
    _PIF_STR        = b'LoadStorePIFAddrError'
    _pif_pending    = [False]

    # ── Signal routing (GPIO Matrix mirror) ───────────────────────────────
    # The SignalRouter owns the per-GPIO routing table that the firmware
    # writes through `GPIO_FUNCx_OUT_SEL_CFG_REG[x]`. We currently fill it
    # by polling `gpio_out_sel[40]` once every 100 ms in the LEDC poll
    # thread (and diffing); the C-side plugin will gain a synchronous
    # callback in a future bump that turns the poll into a push without
    # touching this code path.
    #
    # The old `_ledc_gpio_map: dict[int, int]` (channel → gpio) has been
    # subsumed by the router's reverse index — call
    # `_signal_router.pins_for_signal(SIG_LEDC_*+channel)` instead.
    #
    # `app.*` is not on sys.path inside this subprocess; mirror the same
    # importlib fallback pattern used for esp32_flash_image (further down
    # this file) so the worker can find its sibling modules without
    # depending on the backend's package layout.
    try:
        from app.services.signal_router import SignalRouter, diff_routes  # type: ignore[import-not-found] # noqa: E402
        from app.services.esp32_signals import (  # type: ignore[import-not-found] # noqa: E402
            ledc_signal_for_channel,
            SIG_LEDC_HS_CH0_OUT_IDX,
            SIG_LEDC_LS_CH_LAST,
            rmt_signal_base,
            i2c_sda_signals,
            uart_tx_signals,
            spi_units,
            spi_cs_signals,
        )
    except ImportError:
        import importlib.util as _ilu, pathlib as _pl
        _here = _pl.Path(__file__).parent
        for _name in ('signal_router', 'esp32_signals'):
            _spec = _ilu.spec_from_file_location(_name, _here / f'{_name}.py')
            _mod = _ilu.module_from_spec(_spec)  # type: ignore[arg-type]
            _spec.loader.exec_module(_mod)        # type: ignore[union-attr]
            sys.modules[_name] = _mod
        SignalRouter = sys.modules['signal_router'].SignalRouter
        diff_routes = sys.modules['signal_router'].diff_routes
        ledc_signal_for_channel = sys.modules['esp32_signals'].ledc_signal_for_channel
        SIG_LEDC_HS_CH0_OUT_IDX = sys.modules['esp32_signals'].SIG_LEDC_HS_CH0_OUT_IDX
        SIG_LEDC_LS_CH_LAST = sys.modules['esp32_signals'].SIG_LEDC_LS_CH_LAST
        rmt_signal_base = sys.modules['esp32_signals'].rmt_signal_base
        i2c_sda_signals = sys.modules['esp32_signals'].i2c_sda_signals
        uart_tx_signals = sys.modules['esp32_signals'].uart_tx_signals
        spi_units = sys.modules['esp32_signals'].spi_units
        spi_cs_signals = sys.modules['esp32_signals'].spi_cs_signals
    _signal_router = SignalRouter()
    # The routes the frontend has been told about, as `gpio_routing` events.
    # Kept apart from `_signal_router` on purpose: `_on_gpio_matrix` updates
    # the router synchronously, so the router cannot tell the poll what is
    # still unannounced (see diff_routes).
    _emitted_routes: dict[int, int] = {}
    _rmt_sig_base = rmt_signal_base(machine)
    _i2c_sda_sig = i2c_sda_signals(machine)
    _uart_tx_sig = uart_tx_signals(machine)
    _spi_unit_of = spi_units(machine)
    _spi_cs_sig = spi_cs_signals(machine)

    def _resolve_uart_tx_pad(pad: int) -> int | None:
        """Which UART the guest transmits on through pad `pad` right now.

        Read off the matrix per byte, for the same reason _resolve_i2c_bus
        reads it per address phase: `Serial1.begin(9600, SERIAL_8N1, 16, 17)`
        can move a port at any time, and the tab's static table cannot know.
        None when the matrix cannot be read (an older libqemu); NOT_ROUTED
        when it can and no UART drives that pad, which the table treats as
        "ask the tab": ESP-IDF 5 puts a port on its IO_MUX pins without the
        matrix (uart_try_set_iomux_pin), so an unrouted pad may still be the
        one UART0 talks on.
        """
        if not _uart_tx_sig or pad < 0 or pad >= _GPIO_COUNT:
            return None
        try:
            out_sel_ptr = lib.qemu_picsimlab_get_internals(2)
            if not out_sel_ptr:
                return None
            out_sel = (ctypes.c_uint32 * _GPIO_COUNT).from_address(out_sel_ptr)
            unit = _uart_tx_sig.get(int(out_sel[pad]) & 0x1FF)
        except Exception:  # noqa: BLE001 - an iothread callback never raises
            return None
        return _UART_NOT_ROUTED if unit is None else unit

    def _resolve_i2c_bus(sda: int) -> int | None:
        """Which I2C controller the guest routed to pad `sda` right now.

        The tab names the controller of a target when its static table can,
        and sends the pad when it cannot (an ESP32's Wire1 has no default pins:
        `Wire1.begin(25, 26)` is all there is). The matrix is the only place
        that answer exists, so it is read here, per address phase: the sketch
        may call begin() with other pins at any time. None when the matrix
        cannot be read (an older libqemu), which the table treats as "any
        controller", the behaviour before F5; NOT_ROUTED when it can and no
        controller drives that pad.
        """
        if not _i2c_sda_sig or sda < 0 or sda >= _GPIO_COUNT:
            return None
        try:
            out_sel_ptr = lib.qemu_picsimlab_get_internals(2)
            if not out_sel_ptr:
                return None
            out_sel = (ctypes.c_uint32 * _GPIO_COUNT).from_address(out_sel_ptr)
            unit = _i2c_sda_sig.get(int(out_sel[sda]) & 0x1FF)
        except Exception:  # noqa: BLE001 - an iothread callback never raises
            return None
        return _I2C_NOT_ROUTED if unit is None else unit

    def _gpio_for_rmt_channel(channel: int) -> int | None:
        """Which GPIO an RMT TX channel is routed to, or None.

        The decoded pixels are useless to the frontend without this: a NeoPixel
        PART on the canvas is keyed by its DIN pin, and the channel number
        cannot reach one, so every ws2812_update was delivered to nobody.

        Read straight from the GPIO matrix rather than the SignalRouter, whose
        snapshot deliberately keeps only the LEDC signal window.
        """
        if _rmt_sig_base is None:
            return None
        want = _rmt_sig_base + channel
        try:
            out_sel_ptr = lib.qemu_picsimlab_get_internals(2)
            if not out_sel_ptr:
                return None
            out_sel = (ctypes.c_uint32 * _GPIO_COUNT).from_address(out_sel_ptr)
            for gpio_pin in range(_GPIO_COUNT):
                if (int(out_sel[gpio_pin]) & 0xFF) == want:
                    return gpio_pin
        except Exception:  # noqa: BLE001
            return None
        return None

    def _refresh_signal_routing() -> None:
        """Scan `gpio_out_sel[40]` and reconcile the SignalRouter.

        Emits `gpio_routing` for every routing that changed since the
        last scan and `gpio_routing_clear` for routings that disappeared,
        so the frontend's mirror stays in lock-step without re-sending
        the whole table.  Idempotent: a scan with no changes emits no
        events.

        Called every 100 ms from the LEDC poll thread.  Also called
        eagerly from the 0x5000 LEDC duty callback so the first duty
        write after `ledcAttachPin` doesn't race the periodic poll.
        """
        try:
            out_sel_ptr = lib.qemu_picsimlab_get_internals(2)
            if not out_sel_ptr:
                return
            out_sel = (ctypes.c_uint32 * 40).from_address(out_sel_ptr)
            snapshot: dict[int, int] = {}
            for gpio_pin in range(40):
                signal_id = int(out_sel[gpio_pin]) & 0xFF
                # 0..71 / 88..255 are signal sources velxio doesn't
                # model yet; include them in the snapshot only if the
                # firmware actively routed them so future peripherals
                # can opt in without code changes here.
                if SIG_LEDC_HS_CH0_OUT_IDX <= signal_id <= SIG_LEDC_LS_CH_LAST:
                    snapshot[gpio_pin] = signal_id
            # Diff against what was last EMITTED, not against the router:
            # _on_gpio_matrix has usually updated the router already and a
            # diff against it is empty, which is how no `gpio_routing` ever
            # reached the frontend and every LEDC consumer stayed still (#385).
            changed, cleared = diff_routes(snapshot, _emitted_routes)
            _signal_router.replace_snapshot(snapshot)  # keep the mirror in step
            _emitted_routes.clear()
            _emitted_routes.update(snapshot)
            for gpio_pin, signal_id in changed:
                _emit({'type': 'gpio_routing',
                       'gpio': gpio_pin,
                       'signal_id': signal_id})
            for gpio_pin in cleared:
                _emit({'type': 'gpio_routing_clear', 'gpio': gpio_pin})
        except Exception:
            pass

    # GPIO pull-up / pull-down state, keyed by GPIO number → 0=none 1=up 2=down.
    # Diff-based like the SignalRouter snapshot so we only emit real changes.
    _pull_state: dict[int, int] = {}

    def _refresh_pin_pulls() -> None:
        """Scan IO_MUX FUN_WPU/FUN_WPD bits and emit `gpio_pull` on change.

        The ESP32's internal pull resistors are configured per pad in the
        IO_MUX register: FUN_WPU (bit 8) enables the pull-up, FUN_WPD
        (bit 7) the pull-down. The frontend needs this to model
        INPUT_PULLUP / INPUT_PULLDOWN — without it an input wired to a
        button-to-GND floats to 0 V in the SPICE solve and reads LOW even
        at idle, so the canonical active-low button never works. The
        `muxgpios[40]` array is exposed read-only via get_internals(3) and
        is indexed by GPIO number. Idempotent + diff-based; runs every
        100 ms from the LEDC poll thread (off the QEMU iothread, so the
        _emit here can't stall the guest the way _on_gpio_matrix would).
        """
        # RTC-capable GPIOs route their pull through the RTC_IO peripheral
        # (RTC pad RUE/RDE bits), not IO_MUX — so a button on GPIO4/15/etc.
        # with INPUT_PULLUP is invisible in muxgpios. Read both and let RTC win
        # for its pads. Map: GPIO -> (rtcio word index, RUE bit, RDE bit), from
        # the esp32 rtc_gpio_desc table (TOUCH_PADn / PDAC / XTAL_32K pads).
        rtc_map = {
            0: (0x98 >> 2, 27, 28), 2: (0x9c >> 2, 27, 28), 4: (0x94 >> 2, 27, 28),
            12: (0xa8 >> 2, 27, 28), 13: (0xa4 >> 2, 27, 28), 14: (0xac >> 2, 27, 28),
            15: (0xa0 >> 2, 27, 28), 25: (0x84 >> 2, 27, 28), 26: (0x88 >> 2, 27, 28),
            27: (0xb0 >> 2, 27, 28), 32: (0x8c >> 2, 22, 23), 33: (0x8c >> 2, 27, 28),
        }
        try:
            pulls: dict[int, int] = {}
            iomux_ptr = lib.qemu_picsimlab_get_internals(3)  # QEMU_INTERNAL_IOMUX_GPIOS
            if iomux_ptr:
                # The exposed array is indexed by GPIO and sized per chip:
                # classic muxgpios[40], S3 iomux regs[49] (GPIO0..48). A
                # fixed 40 here missed S3 GPIO40-48 pulls entirely.
                n_gpio = _GPIO_COUNT
                mux = (ctypes.c_uint32 * n_gpio).from_address(iomux_ptr)
                for gpio_pin in range(n_gpio):
                    reg = int(mux[gpio_pin])
                    pulls[gpio_pin] = 1 if (reg >> 8) & 1 else (2 if (reg >> 7) & 1 else 0)
            rtcio_ptr = lib.qemu_picsimlab_get_internals(10)  # QEMU_INTERNAL_RTCIO
            if rtcio_ptr:
                rtc = (ctypes.c_uint32 * 256).from_address(rtcio_ptr)
                for gpio_pin, (idx, ub, db) in rtc_map.items():
                    reg = int(rtc[idx])
                    rtc_pull = 1 if (reg >> ub) & 1 else (2 if (reg >> db) & 1 else 0)
                    if rtc_pull:
                        pulls[gpio_pin] = rtc_pull  # RTC pad pull is authoritative
            for gpio_pin, pull in pulls.items():
                if _pull_state.get(gpio_pin, 0) != pull:
                    _pull_state[gpio_pin] = pull
                    _emit({'type': 'gpio_pull', 'pin': gpio_pin, 'pull': pull})
        except Exception:
            pass

    # Sensor state: gpio_pin → {type, properties..., saw_low, responding}
    _sensors: dict[int, dict] = {}
    _sensors_lock = threading.Lock()

    # ── Matrix keypad ────────────────────────────────────────────────────────
    # A keypad scan drives one wire and reads another a few instructions
    # later, far faster than the browser<->QEMU round trip, so the matrix is
    # solved HERE, inside the QEMU callbacks (both run on the QEMU thread, so
    # qemu_picsimlab_set_pin lands before the firmware's next digitalRead()).
    # The circuit is matrix_keypad.py; this is the glue. Every wired row
    # AND column maps to its keypad: which side the firmware scans is the
    # sketch's business (the Keypad library drives the columns).
    _keypad_by_gpio: dict[int, '_MatrixKeypad'] = {}

    # ── Pads with a module pull (pad_model.py) ───────────────────────────────
    # The tab maps every board pin a module's resistor is on (`pulls` in the
    # bus map). When nothing strong drives such a pad (the guest released it,
    # a chip hosted here let go, no injection holds it) the resistor's level
    # goes into GPIO_IN, synchronously, inside the GPIO_ENABLE write that
    # released it, so the guest's next digitalRead sees it. A pad with no
    # module pull is not touched.
    def _pad_write(gpio: int, level: int) -> None:
        lib.qemu_picsimlab_set_pin(gpio + 1, level)

    def _pad_level_moved(gpio: int, level: int) -> None:
        # What reads pads in this worker hears the resolved level: a chip's
        # vx_pin_read and its watches (a TM1637 model waits for CLK to rise,
        # and avishorp's driver raises it by releasing), and a GPIO chip
        # select. The tab is not told: its own net resolves the same pull
        # from the direction it already reported.
        if _pin_state.get(gpio) == level:
            return
        _pin_state[gpio] = level
        for rt in list(_chip_pin_watch_runtimes):
            try:
                rt.notify_pin_change(gpio, level)
            except Exception as e:
                _log(f'[custom-chip pin_watch] error: {e!r}')
        _recompute_spi_selection()

    _LINE_OWNED = ('dht22', 'dht11', 'ir-nec', 'hc-sr04')

    def _pad_owned_elsewhere(gpio: int) -> bool:
        # A line model or a keypad wire answers for its pad on its own clock.
        if gpio in _keypad_by_gpio:
            return True
        for pin, sd in list(_sensors.items()):
            t = sd.get('type')
            if t not in _LINE_OWNED:
                continue
            if pin == gpio or (t == 'hc-sr04' and int(sd.get('echo_pin', pin + 1)) == gpio):
                return True
        return False

    _pads = _PadModel(_pad_write, on_level=_pad_level_moved,
                      skip=_pad_owned_elsewhere, log=_log)

    def _apply_pull_map(entries) -> None:
        # From the command loop or the start: under the IO-thread lock, like
        # set_pin (the level can raise a GPIO interrupt into the guest).
        if entries is None:
            return
        if _lock_iothread:
            _lock_iothread(b'esp32_worker.py:pulls', 0)
        try:
            _pads.set_pulls(entries)
        finally:
            if _unlock_iothread:
                _unlock_iothread()
        _log(f'[pads] module pulls: {_pads.pulls()}')

    def _keypad_apply(changes) -> None:
        for kp_gpio, kp_level in changes:
            lib.qemu_picsimlab_set_pin(kp_gpio + 1, kp_level)

    def _keypad_install(gpio: int, sensor_data: dict) -> None:
        kp = _MatrixKeypad(sensor_data.get('rows'), sensor_data.get('cols'),
                           pull_of=lambda g: _pull_state.get(g, 1))
        # Idempotent: the same wiring attached again keeps the held keys a
        # scan is in the middle of reading.
        existing = _keypad_by_gpio.get(gpio)
        if (existing is not None and existing.rows == kp.rows
                and existing.cols == kp.cols):
            sensor_data['keypad'] = existing
            return
        if existing is not None:
            _keypad_uninstall({'keypad': existing})
        sensor_data['keypad'] = kp
        for w in kp.wires:
            _keypad_by_gpio[w] = kp
        _keypad_apply(kp.idle_levels())
        _keypad_apply(kp.set_held(sensor_data.get('pressed')))
        _log(f'matrix-keypad installed rows={kp.rows} cols={kp.cols} (anchor gpio={gpio})')

    def _keypad_uninstall(sensor_data: dict) -> None:
        kp = sensor_data.get('keypad')
        if not kp:
            return
        for w in kp.wires:
            if _keypad_by_gpio.get(w) is kp:
                del _keypad_by_gpio[w]
                lib.qemu_picsimlab_set_pin(w + 1, 1)

    # ── Generic sync-handler registry ────────────────────────────────────────
    # Each entry implements step() -> bool.  step() is called once per
    # GPIO_IN read sync (every digitalRead() / pulseIn() iteration in firmware).
    # Returning True signals completion; the dispatcher removes the handler.
    # All mutations happen exclusively on the QEMU thread — no locks needed.
    #
    # To add a new GPIO-timed sensor:
    #   1. Write a class with a step() -> bool method
    #   2. Append an instance to _sync_handlers from _on_pin_change or _on_dir_change
    #   3. No changes to the dispatcher are needed
    _sync_handlers: list = []

    # ── DHT22 ────────────────────────────────────────────────────────────────
    # The model is esp32_dht22.py (trigger, phases, guest-time pacing). This is
    # the glue: the guest clock, the pad, the sync-handler shape, and a settle
    # timer for drivers that stop reading before the tail of the frame is out.
    try:
        _qemu_clock_get_ns = lib.qemu_clock_get_ns
        _qemu_clock_get_ns.restype = ctypes.c_int64
        _qemu_clock_get_ns.argtypes = [ctypes.c_int]
        _QEMU_CLOCK_VIRTUAL = 1  # enum QEMUClockType, qemu/timer.h

        def _guest_now_us() -> float:
            """The guest's own clock, in us: what esp_timer / micros() count.
            Instruction-driven under -icount (the C3, and the runs picked by
            icount_shift_for_run), host time while the VM runs otherwise;
            either way it is the clock the guest measures our pulses with."""
            return _qemu_clock_get_ns(_QEMU_CLOCK_VIRTUAL) / 1000.0

        def _guest_clock_ns() -> int:
            """The same clock in ns, whole: what a hosted chip's
            vx_sim_now_nanos answers and its timers are scheduled on
            (board-buses F7). A chip measuring the sketch's pulses or pacing
            its own reads the timeline the sketch reads, whatever the host's
            load; before this the chips ran on the worker's wall clock."""
            return int(_qemu_clock_get_ns(_QEMU_CLOCK_VIRTUAL))
    except AttributeError:
        _log('libqemu does not export qemu_clock_get_ns; DHT22 pacing uses host time')

        def _guest_now_us() -> float:
            return time.perf_counter_ns() / 1000.0

        # No guest clock to hand the chips: they keep host time, as before.
        _guest_clock_ns = None

    class _Dht22Handler:
        """Sync-handler shape over a Dht22Reply: one step per GPIO_IN read."""

        def __init__(self, reply, gpio: int, sensor: dict, how: str) -> None:
            self.reply = reply
            self._gpio = gpio
            self._sensor = sensor
            self._how = how

        def step(self) -> bool:
            if self.reply.done:
                return True
            if self.reply.step():
                self._finish()
                return True
            return False

        def _finish(self) -> None:
            with _sensors_lock:
                if self._sensor.get('_dht22_reply') is self.reply:
                    self._sensor['responding'] = False
            d = self.reply.diag()
            _log(f'DHT22 frame done gpio={self._gpio} ({self._how}) {d}')
            _emit({'type': 'system', 'event': 'dht22_diag', 'gpio': self._gpio,
                   'status': 'ok', 'release': self._how, **d})

    def _dht22_settle_later(reply, sensor: dict, gpio: int) -> None:
        """A read-counting driver returns on the last falling edge and never
        reads again, so the tail LOW would sit on the pad until the next start.
        Once the guest has gone quiet, release the line from a host thread
        under the BQL (which also keeps step() from running concurrently)."""
        if _lock_iothread is None or _unlock_iothread is None:
            return

        def _settle(last_reads: int) -> None:
            if _stopped.is_set() or reply.done:
                return
            with _sensors_lock:
                if sensor.get('_dht22_reply') is not reply:
                    return
            if reply.reads != last_reads:
                # The guest is still polling: the frame is in progress. Under
                # -icount a frame is ~3000 reads at ~90 us of host time each,
                # so "quiet" is measured in reads, never in host time.
                _later(reply.reads)
                return
            _lock_iothread(b'esp32_worker.py:dht22_settle', 0)
            try:
                acted = reply.settle()
            finally:
                _unlock_iothread()
            if acted:
                with _sensors_lock:
                    if sensor.get('_dht22_reply') is reply:
                        sensor['responding'] = False
                _log(f'DHT22 line released by the settle timer gpio={gpio} '
                     f'phase={reply.phase} {reply.diag()}')

        def _later(last_reads: int) -> None:
            t = threading.Timer(0.03, _settle, args=(last_reads,))
            t.daemon = True
            t.start()

        _later(reply.reads)

    def _dht22_trigger(sensor: dict):
        trig = sensor.get('_dht22_trigger')
        if trig is None:
            trig = sensor['_dht22_trigger'] = _Dht22Trigger()
        return trig

    def _dht22_arm(gpio: int, slot: int, sensor: dict, how: str) -> None:
        """Start a frame on `slot`. A frame still in flight is replaced: the
        guest can only issue a new start after abandoning the previous read."""
        temp = _dht22_num(sensor.get('temperature'), 25.0)
        hum = _dht22_num(sensor.get('humidity'), 50.0)
        # Same frame timing, different payload: the DHT11 sends whole units.
        payload = (_dht11_payload_bytes(temp, hum)
                   if sensor.get('type') == 'dht11'
                   else _dht22_payload_bytes(temp, hum))
        old = sensor.get('_dht22_reply')
        if old is not None and not old.done:
            _sync_handlers[:] = [h for h in _sync_handlers
                                 if getattr(h, 'reply', None) is not old]
            _log(f'DHT22 frame restarted gpio={gpio} at phase {old.phase}')
        reply = _Dht22Reply(
            _dht22_phases(payload),
            lambda level: lib.qemu_picsimlab_set_pin(slot, level),
            _guest_now_us,
        )
        with _sensors_lock:
            sensor['_dht22_reply'] = reply
            sensor['responding'] = True
        _sync_handlers.append(_Dht22Handler(reply, gpio, sensor, how))
        _dht22_settle_later(reply, sensor, gpio)
        _log(f'DHT22 armed ({how}) gpio={gpio} temp={temp} hum={hum} payload={payload}')

    # ── Infrared ─────────────────────────────────────────────────────────────
    # The model is esp32_ir.py (the envelope, paced on the guest clock). This is
    # the glue: the pad, the sync-handler shape, and the host ticker that covers
    # a decoder using a pin-change interrupt instead of reading the pin.
    class _IrHandler:
        """Sync-handler shape over an IrReply: one advance per GPIO_IN read."""

        def __init__(self, reply, gpio: int, how: str) -> None:
            self.reply = reply
            self._gpio = gpio
            self._how = how

        def step(self) -> bool:
            if self.reply.done:
                self._finish()
                return True
            if self.reply.advance():
                self._finish()
                return True
            return False

        def _finish(self) -> None:
            with _sensors_lock:
                sensor = _sensors.get(self._gpio)
                if sensor is not None and sensor.get('_ir_reply') is self.reply:
                    sensor['responding'] = False
            d = self.reply.diag()
            _log(f'IR frame done gpio={self._gpio} ({self._how}) {d}')
            _emit({'type': 'system', 'event': 'ir_frame', 'gpio': self._gpio,
                   'status': 'ok', 'source': self._how, **d})

    def _ir_tick_later(reply, gpio: int) -> None:
        """Advance the frame from a host thread, under the BQL.

        A polling decoder is already covered by the GPIO_IN read path, and it
        is the better one — a read is the only instant the guest can observe
        the pad. This exists for the decoder that attaches a pin-change
        interrupt and never reads the pin at all: nothing would advance its
        frame, the pad would sit on its first phase, and the sketch would wait
        for an edge that never came. The BQL keeps this off the QEMU thread's
        toes; `advance()` is idempotent about being called from both.
        """
        if _lock_iothread is None or _unlock_iothread is None:
            return

        def _tick() -> None:
            if _stopped.is_set() or reply.done:
                return
            _lock_iothread(b'esp32_worker.py:ir_tick', 0)
            try:
                finished = reply.advance()
            finally:
                _unlock_iothread()
            if finished:
                with _sensors_lock:
                    sensor = _sensors.get(gpio)
                    if sensor is not None and sensor.get('_ir_reply') is reply:
                        sensor['responding'] = False
                _log(f'IR frame done gpio={gpio} (host tick) {reply.diag()}')
                return
            _later()

        def _later() -> None:
            # 1 ms of host time. A NEC bit is 560 us of GUEST time, and the
            # guest runs at or below real time, so this never under-samples the
            # envelope; when the guest polls, the read path is finer anyway.
            t = threading.Timer(0.001, _tick)
            t.daemon = True
            t.start()

        _later()

    def _ir_arm(gpio: int, sensor: dict, pulses, how: str) -> None:
        """Put one envelope on `gpio`. A frame still going out is left alone:
        two transmissions on top of each other garble both, which is what
        happens in the room too."""
        slot = gpio + 1
        old = sensor.get('_ir_reply')
        if old is not None and not old.done:
            _log(f'IR frame ignored gpio={gpio}: one is still going out')
            return
        phases = _ir_envelope_phases(pulses)
        if not phases:
            return
        reply = _IrReply(
            phases,
            lambda level: lib.qemu_picsimlab_set_pin(slot, level),
            _guest_now_us,
        )
        with _sensors_lock:
            sensor['_ir_reply'] = reply
            sensor['responding'] = True
        _sync_handlers.append(_IrHandler(reply, gpio, how))
        _ir_tick_later(reply, gpio)
        _log(f'IR armed ({how}) gpio={gpio} phases={len(phases)}')

    def _ir_pulses_for(sensor: dict):
        """What to transmit: the train the canvas carried, else the sensor's
        own address and command. Read fresh each time — an air frame carries
        its own train and the NEXT press must not replay the last one."""
        raw = sensor.pop('pulses', None)
        if isinstance(raw, list) and raw:
            out = []
            for i, item in enumerate(raw):
                if isinstance(item, dict):
                    us = float(item.get('us', 0) or 0)
                    level = 1 if int(item.get('level', 0)) == 1 else 0
                else:
                    # A flat [markUs, spaceUs, ...] array, mark first.
                    us = float(item or 0)
                    level = 1 if i % 2 == 0 else 0
                if us > 0:
                    out.append((level, us))
            if out:
                return out
        return _ir_nec_pulses(
            int(_dht22_num(sensor.get('address'), 0.0)),
            int(_dht22_num(sensor.get('command'), 0x45)),
        )

    class HCSR04SyncHandler:
        """Drives HC-SR04 ECHO pin synchronously from the QEMU GPIO_IN read callback.

        _on_dir_change(-1, -1) fires for EVERY gpio_get_level() call in the
        firmware — including pulseIn()'s busy-wait loops.  The state machine:

          Phase 1 of pulseIn() (wait for !HIGH = wait for LOW):
            ECHO is LOW so the condition is immediately false.  One
            gpio_get_level() call fires.  We skip it.

          Phase 2 of pulseIn() (wait for HIGH):
            After skipping _SKIP_COUNT pre-phase2 callbacks, the next
            gpio_get_level() fires.  We set ECHO HIGH here.  pulseIn() sees HIGH
            immediately (qemu_picsimlab_set_pin is synchronous) and exits phase 2.

          Phase 3 of pulseIn() (measure HIGH duration):
            Subsequent gpio_get_level() calls fire step().  We hold ECHO HIGH
            until echo_us of GUEST time have elapsed (_guest_now_us: QEMU's
            virtual clock, the one micros() / time_pulse_us read), then set
            LOW.  Without -icount that clock is host time; under -icount it is
            instruction-driven and host time would be off by 100x.

        Guard: guest-clock timeouts replace step-count limits.  A step-count
        guard is wrong because steps fire at rates that vary with QEMU load;
        using a fixed count would cut the pulse short for longer distances
        (100 cm = 5 800 µs, 200 cm = 11 600 µs) before elapsed_us is reached.
        """
        _SKIP_COUNT       = 2         # pre-phase2 callbacks to skip
        _ARMED_TIMEOUT_US = 40_000    # µs; give up if we never enter 'high'
        _HIGH_TIMEOUT_US  = 32_000    # µs; pulseIn() timeout is 30 000 µs

        def __init__(self, trig_gpio: int, echo_slot: int, echo_us: int) -> None:
            self._trig_gpio     = trig_gpio
            self._echo_slot     = echo_slot
            self._echo_us       = echo_us
            self._state         = 'armed'
            self._total_steps   = 0
            self._arm_start_us  = _guest_now_us()
            self._echo_start_us = 0.0

        def step(self) -> bool:
            self._total_steps += 1

            if self._state == 'armed':
                if self._total_steps <= self._SKIP_COUNT:
                    return False
                # Check armed timeout (handler never entered 'high')
                arm_us = int(_guest_now_us() - self._arm_start_us)
                if arm_us > self._ARMED_TIMEOUT_US:
                    _log(f'HCSR04 armed timeout trig={self._trig_gpio} '
                         f'arm_us={arm_us} steps={self._total_steps} — releasing')
                    with _sensors_lock:
                        sensor = _sensors.get(self._trig_gpio)
                        if sensor:
                            sensor['responding'] = False
                    return True
                # pulseIn() is now in phase 2 (waiting for HIGH) → raise ECHO
                lib.qemu_picsimlab_set_pin(self._echo_slot, 1)
                _emit({'type': 'system', 'event': 'hcsr04_echo_high',
                       'gpio': self._trig_gpio, 'echo_us': self._echo_us})
                _log(f'HCSR04 ECHO HIGH (sync) trig={self._trig_gpio} '
                     f'slot={self._echo_slot} echo_us={self._echo_us} '
                     f'armed_us={arm_us} skip={self._total_steps - 1}')
                self._echo_start_us = _guest_now_us()
                self._state = 'high'
                return False

            elif self._state == 'high':
                elapsed_us = int(_guest_now_us() - self._echo_start_us)
                if elapsed_us >= self._echo_us:
                    return self._finish(elapsed_us)
                # Safety: don't hold ECHO past pulseIn() timeout
                if elapsed_us >= self._HIGH_TIMEOUT_US:
                    _log(f'HCSR04 high timeout trig={self._trig_gpio} '
                         f'elapsed_us={elapsed_us} echo_us={self._echo_us}')
                    lib.qemu_picsimlab_set_pin(self._echo_slot, 0)
                    with _sensors_lock:
                        sensor = _sensors.get(self._trig_gpio)
                        if sensor:
                            sensor['responding'] = False
                    return True

            return False

        def _finish(self, elapsed_us: int) -> bool:
            lib.qemu_picsimlab_set_pin(self._echo_slot, 0)
            _emit({'type': 'system', 'event': 'hcsr04_echo_low',
                   'gpio': self._trig_gpio})
            _log(f'HCSR04 ECHO LOW (sync) trig={self._trig_gpio} '
                 f'elapsed_us={elapsed_us} echo_us={self._echo_us} '
                 f'steps={self._total_steps}')
            with _sensors_lock:
                sensor = _sensors.get(self._trig_gpio)
                if sensor:
                    sensor['responding'] = False
            return True

    # ── 5. ctypes callbacks (called from QEMU thread) ─────────────────────────

    def _on_pin_change(slot: int, value: int) -> None:
        if _stopped.is_set():
            return
        gpio = int(_PINMAP[slot]) if 1 <= slot <= _GPIO_COUNT else slot
        _pin_state[gpio] = value & 1
        _pads.guest_level(gpio, value)
        # Matrix keypad: the output latch of one of its wires moved.
        _kp = _keypad_by_gpio.get(gpio)
        if _kp is not None:
            _keypad_apply(_kp.on_latch(gpio, value & 1))
        # Flush pending SPI bytes BEFORE announcing this pin change so the
        # frontend processes them under the pin state (e.g. the ILI9341 DC line)
        # that was in effect when they were sent. With CS events gated off for
        # pure-display sims, this — plus the buffer cap / timer — is what keeps
        # the SPI byte stream correctly ordered against the DC gpio_change on the
        # single WS channel (the per-CS flush used to do it).
        with _spi_buf_lock:
            _flush_spi_batch_locked()
        _emit({'type': 'gpio_change', 'pin': gpio, 'state': value})

        # Dispatch to any custom-chip runtime that has a vx_pin_watch on this
        # GPIO. We're called from QEMU's GPIO state-change path which holds the
        # IO-thread lock, so the chip's callback can safely call vx_pin_write
        # (which goes back into picsimlab and requires the same lock).
        if _chip_pin_watch_runtimes:
            for rt in _chip_pin_watch_runtimes:
                try:
                    rt.notify_pin_change(gpio, value)
                except Exception as e:
                    _log(f'[custom-chip pin_watch] error: {e!r}')

        # A chip select may have just moved. Selection is kept on edges, never
        # looked up per byte, so this is the one place it changes for a GPIO
        # select, and it runs on the QEMU thread before the guest can clock
        # the next byte (project board-buses-2026-09, F4).
        _recompute_spi_selection()

        # Sensor protocol dispatch by type
        with _sensors_lock:
            sensor = _sensors.get(gpio)
        if sensor is None:
            return

        stype = sensor.get('type', '')

        if stype in ('dht22', 'dht11'):
            # A level the guest wrote while the pad is an output (QEMU reports
            # no others). The LOW is the start signal; a 1 after it is the
            # open-drain release, how MicroPython's dht driver lets go of the
            # line (issue #291). The push-pull release, pinMode(INPUT), arrives
            # in _on_dir_change instead.
            if _dht22_trigger(sensor).on_write(value & 1):
                _dht22_arm(gpio, slot, sensor, 'open-drain release')

        elif stype == 'hc-sr04':
            # HC-SR04 trigger:
            #   TRIG HIGH → arm: save echo params
            #   TRIG LOW  → add HCSR04SyncHandler to _sync_handlers
            #
            # The sync handler drives ECHO from within the QEMU GPIO_IN read
            # callback (_on_dir_change slot=-1 direction=-1), which fires for
            # every gpio_get_level() call in the firmware — including pulseIn().
            # This is 100% synchronous with the QEMU thread, eliminating the
            # non-deterministic visibility issue that plagued the background-thread
            # approach (only ~33% success rate due to cross-thread pin propagation).
            if value == 1 and not sensor.get('responding', False):
                echo_pin = int(sensor.get('echo_pin', gpio + 1))
                distance = float(sensor.get('distance', 40.0))
                echo_us  = max(100, int(distance * 58))
                sensor['_trig_armed'] = {'echo_slot': echo_pin + 1, 'echo_us': echo_us}
                _log(f'HCSR04 TRIG HIGH (armed) gpio={gpio} echo_slot={echo_pin + 1} '
                     f'echo_us={echo_us} dist={distance}cm')

            elif value == 0 and sensor.get('_trig_armed') and not sensor.get('responding', False):
                armed     = sensor.pop('_trig_armed')
                echo_slot = armed['echo_slot']
                echo_us   = armed['echo_us']
                sensor['responding'] = True
                _sync_handlers.append(HCSR04SyncHandler(gpio, echo_slot, echo_us))
                _log(f'HCSR04 TRIG LOW → sync handler armed gpio={gpio} '
                     f'echo_slot={echo_slot} echo_us={echo_us}')

    def _on_dir_change(slot: int, direction: int) -> None:
        if _stopped.is_set():
            return

        # ── GPIO_IN read sync (slot == -1, direction == -1) ──────────────
        # Every digitalRead() in the firmware triggers this sync.  We use
        # it to drive DHT22 pin transitions synchronously on the QEMU
        # thread, perfectly synchronized with the firmware's expectPulse()
        # loop iterations.
        if slot == -1:
            if direction == -1:
                # GPIO_IN read sync — advance all active sync handlers.
                # step() returns True when done; list-comp removes finished handlers.
                if _sync_handlers:
                    _sync_handlers[:] = [h for h in _sync_handlers if not h.step()]
                return  # always return for GPIO_IN syncs (fast path)
            marker = direction & 0xF000
            if marker == 0x5000:  # LEDC duty change (from esp32_ledc.c)
                ledc_ch = (direction >> 8) & 0x0F
                intensity: float = direction & 0xFF  # 0-100 percentage
                # The integer in the IRQ word is 1 % coarse: 200 us of pulse
                # at 50 Hz, a servo step of about 19 degrees. esp32_ledc.c
                # writes the exact float to its duty table before raising
                # this IRQ, so read that instead when the library exposes it.
                try:
                    duty_ptr = lib.qemu_picsimlab_get_internals(6)  # LEDC_CHANNEL_DUTY
                    if duty_ptr:
                        exact = float((ctypes.c_float * 16).from_address(duty_ptr)[ledc_ch])
                        # Full on reads 100.39 % at 8 bits on libqemu up
                        # to 1.2.11 (the fork's 2^N - 1 divisor,
                        # velxio/velxio-prod#174): that is 100 %, not a
                        # value to discard. From 1.2.12 the fork divides by
                        # 2^N as the chip does (#262) and this never fires.
                        if 100.0 < exact < 101.0:
                            exact = 100.0
                        if 0.0 <= exact <= 100.0:
                            intensity = round(exact, 2)
                except Exception:
                    pass

                # Refresh the GPIO Matrix snapshot first so the routing
                # is current — emits any gpio_routing events the
                # frontend needs to update its SignalRouter mirror
                # BEFORE the duty arrives.
                _refresh_signal_routing()

                # New canonical event (SignalRouter consumer): channel +
                # duty only, no gpio.  The frontend resolves channel →
                # signal_id → pins via its mirror.
                _emit({'type': 'ledc_duty',
                       'channel': ledc_ch,
                       'duty_pct': intensity})
            return

        # ── DHT22: the push-pull release arrives as a direction change ───
        if slot >= 1:
            gpio = int(_PINMAP[slot]) if slot <= _GPIO_COUNT else slot
            # Matrix keypad: one of its wires became an output (driven at
            # its latch) or an input (released). A scan that only toggles
            # pinMode() with the latch left LOW is seen here and nowhere else.
            _kp = _keypad_by_gpio.get(gpio)
            if _kp is not None and direction in (0, 1):
                _keypad_apply(_kp.on_enable(gpio, direction))
            with _sensors_lock:
                sensor = _sensors.get(gpio)
            if sensor is not None and sensor.get('type') in ('dht22', 'dht11') and direction in (0, 1):
                # The push-pull release: the pad went INPUT after the LOW.
                if _dht22_trigger(sensor).on_direction(direction == 1):
                    _dht22_arm(gpio, slot, sensor, 'input release')
        gpio = int(_PINMAP[slot]) if 1 <= slot <= _GPIO_COUNT else slot
        if direction in (0, 1):
            _pin_dir[gpio] = direction
            # A released pad goes where a module's pull takes it, before the
            # guest's next read; one the guest drives stops being the host's.
            _pads.guest_dir(gpio, direction == 1)
            # A sink's select released to an input is one this side can no
            # longer read (see _sink_may_be_selected).
            if _spi_sinks_known[0]:
                _recompute_spi_forward()
        _emit({'type': 'gpio_dir', 'pin': gpio, 'dir': direction})

    def _on_uart_tx(uart_id: int, byte_val: int) -> None:
        if _stopped.is_set():
            return
        _emit({'type': 'uart_tx', 'uart': uart_id, 'byte': byte_val})
        # The custom chips whose RX leg is on the pad THIS controller drives,
        # asked per byte because the guest can move a port to other pads at
        # any time (F6). A chip on no controller hears nothing, as its silicon
        # would on an unwired pad. The chip's on_rx_byte runs synchronously in
        # this thread, so a reply through vx_uart_write lands before the
        # guest's next instruction.
        for rt in _uart_table.runtimes_on(uart_id):
            try:
                rt.feed_uart_byte(byte_val)
            except Exception as e:
                _log(f'[custom-chip uart_tx] error: {e!r}')
        # Crash / reboot detection on UART0 only
        if uart_id == 0:
            _uart0_buf.append(byte_val)
            if byte_val == ord('\n') or len(_uart0_buf) >= 512:
                chunk = bytes(_uart0_buf)
                _uart0_buf.clear()
                if _CRASH_STR in chunk and not _crashed[0]:
                    _crashed[0] = True
                    _emit({'type': 'system', 'event': 'crash',
                           'reason': 'cache_error', 'reboot': _reboot_count[0]})
                if _REBOOT_STR in chunk:
                    _crashed[0] = False
                    _reboot_count[0] += 1
                    _emit({'type': 'system', 'event': 'reboot',
                           'count': _reboot_count[0]})
                if _PIF_STR in chunk:
                    _pif_pending[0] = True
                elif _pif_pending[0]:
                    note = _explain_pif_fault(chunk)
                    if note:
                        _pif_pending[0] = False
                        _emit({'type': 'serial_output', 'data': note, 'uart': 0})
                # WiFi progress logging (only in debug — helps diagnose prod issues)
                if wifi_enabled:
                    line = chunk.decode('utf-8', errors='replace').strip()
                    if any(kw in line.lower() for kw in (
                        'wifi', 'connect', 'ip address', 'wl_connected',
                        'dhcp', 'sta_start', 'sta_got_ip', 'sta_disconnect',
                    )):
                        _log(f'[wifi-uart] {line}')

    # One `rmt_event` per RMT item used to go to the tab for every symbol on
    # the wire: 2401 messages for one frame of a 100-pixel strip, of which the
    # frontend consumed none (the pixels reach it as `ws2812_update`). Raw items
    # are a debugging aid now, on with VELXIO_RMT_ITEMS=1.
    _rmt_items = _env_flag('VELXIO_RMT_ITEMS')

    def _on_rmt_event(channel: int, config0: int, value: int) -> None:
        if _stopped.is_set():
            return
        if _rmt_items:
            level0, dur0, level1, dur1 = _decode_rmt_item(value)
            _emit({'type': 'rmt_event', 'channel': channel, 'config0': config0,
                   'value': value, 'level0': level0, 'dur0': dur0,
                   'level1': level1, 'dur1': dur1})
        if channel not in _rmt_decoders:
            _rmt_decoders[channel] = _RmtDecoder(channel)
        pixels = _rmt_decoders[channel].feed(value)
        if pixels:
            _emit({'type': 'ws2812_update', 'channel': channel,
                   'pin': _gpio_for_rmt_channel(channel), 'pixels': pixels})

    def _on_gpio_matrix(gpio: int, signal_id: int) -> None:
        """Synchronous GPIO Matrix routing event from libqemu 1.1.0+.

        Critical: this fires on QEMU's iothread, hundreds of times during
        early boot (bootloader + IDF init configure every GPIO Matrix
        slot). It MUST NOT do anything that can block the iothread —
        most importantly NOT _emit() over the stdout pipe, because if
        the manager's reader is even briefly stalled, the pipe fills,
        write() blocks, the iothread freezes, and the entire guest
        stops (symptom: ESP32 boot stops at "entry 0x400805e4" with no
        Arduino setup() output).

        So this callback ONLY mutates the in-memory SignalRouter
        snapshot. The 10 Hz poll thread (_refresh_signal_routing) is
        the sole emitter of gpio_routing / gpio_routing_clear events,
        and it diffs the chip's table against `_emitted_routes`, not
        against the router this callback keeps warm.
        The callback's only benefit over the poll alone is reducing
        the worst-case routing-to-emit latency from ~100 ms to one
        poll tick, AND keeping the snapshot dict warm so the next
        poll's diff is cheaper.
        """
        if _stopped.is_set():
            return
        try:
            sid_lo = signal_id & 0xFF
            if signal_id == 0x100:
                _signal_router.clear_routing(gpio)
            elif SIG_LEDC_HS_CH0_OUT_IDX <= sid_lo <= SIG_LEDC_LS_CH_LAST:
                _signal_router.update_routing(gpio, sid_lo)
            # Other signal_id values fall outside what the frontend
            # SignalRouter currently cares about; future peripherals
            # extend the range above.
        except Exception:
            # Iothread callback — never raise, never block.
            pass

    # ── Per-slave I2C event counter (for logging) ─────────────────────────────
    _i2c_event_seq: dict = {}   # addr → event count

    _I2C_OP_NAME = {0x00: 'START_RECV', 0x01: 'START_SEND', 0x02: 'START_ASYNC',
                    0x03: 'FINISH',    0x04: 'NACK',
                    0x05: 'WRITE',     0x06: 'READ'}
    _MPU_REG_NAME = {
        0x19: 'SMPRT_DIV', 0x1A: 'CONFIG', 0x1B: 'GYRO_CFG', 0x1C: 'ACCEL_CFG',
        0x3B: 'AX_H', 0x3C: 'AX_L', 0x3D: 'AY_H', 0x3E: 'AY_L',
        0x3F: 'AZ_H', 0x40: 'AZ_L', 0x41: 'T_H',  0x42: 'T_L',
        0x43: 'GX_H', 0x44: 'GX_L', 0x45: 'GY_H', 0x46: 'GY_L',
        0x47: 'GZ_H', 0x48: 'GZ_L',
        0x6B: 'PWR_MGMT1', 0x68: 'SIG_RST', 0x75: 'WHO_AM_I',
    }

    def _on_i2c_event(bus_id: int, addr: int, event: int) -> int:
        """Synchronous — must return immediately; called from QEMU thread."""
        # The targets on THIS controller at this address. One is the common
        # case and answers directly; several are arbitrated like the wire.
        found = _i2c_table.targets(bus_id, addr)
        slave = found[0].slave if found else None
        op    = event & 0xFF
        data  = (event >> 8) & 0xFF
        op_name = _I2C_OP_NAME.get(op, f'0x{op:02x}')

        if slave is not None:
            result  = _i2c_table.event(bus_id, addr, event, found)
            if not I2C_TRACE:
                return result
            reg_ptr = getattr(slave, 'reg_ptr', 0)

            # Build descriptive annotation
            if op in (0x00, 0x01):   # START_RECV / START_SEND
                note = f'→ reg_ptr=0x{reg_ptr:02x}'
            elif op == 0x06:  # READ byte (actual data delivery to firmware)
                reg_nm = _MPU_REG_NAME.get((reg_ptr - 1) & 0xFF, f'0x{(reg_ptr-1)&0xFF:02x}')
                note = f'→ {reg_nm}=0x{result:02x}'
            elif op == 0x05:  # WRITE byte
                note = f'byte=0x{data:02x} → reg_ptr=0x{reg_ptr:02x}'
            else:
                note = ''

            slave_type_name = type(slave).__name__
            if slave_type_name in ('MPU6050Slave', 'WasmMPU6050Slave'):
                seq = _i2c_event_seq
                n   = seq[addr] = seq.get(addr, 0) + 1
                _log(f'I2C #{n:03d} bus={bus_id} addr=0x{addr:02x} {op_name} {note}')
            elif slave_type_name != 'I2CWriteSink':
                # I2CWriteSink fires per-byte for display drivers (SSD1306,
                # PCF8574). A 1024-byte writevto (oled.show()) generates
                # ~1025 events. Logging each one + emitting a WS message
                # blocks the QEMU thread long enough that the firmware's
                # ESP-IDF I2C ISR re-enters and trips IWDT on the SECOND
                # consecutive show() call. Skip the verbose per-event log
                # and WS trace for write-only sinks — the user-visible
                # OLED render is what matters, not byte-level tracing.
                _log(f'I2C bus={bus_id} addr=0x{addr:02x} event=0x{event:04x} '
                     f'op={op_name} result=0x{result:02x} slave={slave_type_name}')
            # Emit trace event to WebSocket so JS test can observe I2C traffic.
            # Skip for I2CWriteSink (display data dumps) — see comment above.
            if not _stopped.is_set() and slave_type_name != 'I2CWriteSink':
                _emit({'type': 'i2c_trace', 'bus': bus_id, 'addr': addr,
                       'event': event, 'op': op_name, 'result': result,
                       'reg_ptr': reg_ptr})
            return result

        _log(f'I2C bus={bus_id} addr=0x{addr:02x} event=0x{event:04x} op={op_name} '
             f'NO_SLAVE registered={_i2c_table.addresses()}')
        resp = _i2c_responses.get(addr, 0)
        if not _stopped.is_set():
            _emit({'type': 'i2c_event', 'bus': bus_id, 'addr': addr,
                   'event': event, 'response': resp})

        # NACK on START_SEND / START_RECV when no slave responds. Real
        # I²C hardware NACKs by leaving SDA high during the ack slot;
        # the picsimlab_i2c bridge has been claiming every address and
        # returning ACK by default, which fooled drivers (notably the
        # esp32-camera SCCB auto-probe — it kept thinking 0x21 was a
        # valid OV7725 sensor and never advanced to 0x30 / OV2640).
        # Returning non-zero from the I2CSlave.event callback is the
        # QEMU convention for "I don't recognise this address".
        # An explicit override via _i2c_responses still wins so test
        # harnesses that register a fake response keep working.
        if op in (0x00, 0x01) and resp == 0 and addr not in _i2c_responses:
            return 1
        return resp

    # SPI byte batching — emitting one WS message per byte saturates the
    # uvicorn → frontend pipe and caps tft.drawRGBBitmap at < 1 fps even
    # for tiny previews. Buffer the MOSI bytes here and flush as a single
    # base64-encoded `spi_batch` message when:
    #   1. CS goes HIGH (transaction ended) — only fires when the firmware
    #      uses the SPI peripheral's hardware CS line. If CS is bit-banged
    #      via digitalWrite (the default for many Adafruit-style drivers
    #      on ESP32), this trigger never fires and we fall back to (2)+(3).
    #   2. Buffer crosses _SPI_BATCH_FLUSH_AT bytes (safety cap for big
    #      transactions).
    #   3. _spi_flush_timer fires every _SPI_BATCH_PERIOD_MS regardless —
    #      catches the GPIO-CS case so partial batches don't sit in the
    #      buffer forever between transactions. Without this, after a few
    #      drawRGBBitmap calls the firmware advances faster than the
    #      buffer fills, and frames stop appearing on the screen.
    # MISO is answered synchronously per byte by the bus table below, because
    # the QEMU master cannot wait for the tab. The batch is the other half of
    # the stream: the frontend replays each byte into its own fabric, which
    # arbitrates the SINKS with the CS and D/C edges that arrive around it.
    _spi_byte_buf       = bytearray()
    _spi_buf_lock       = threading.Lock()
    _SPI_BATCH_FLUSH_AT = 4096
    _SPI_BATCH_PERIOD_S = 0.05   # 50 ms → 20 fps cadence ceiling

    def _flush_spi_batch_locked():
        if _spi_byte_buf and not _stopped.is_set():
            b64 = base64.b64encode(bytes(_spi_byte_buf)).decode('ascii')
            _emit({'type': 'spi_batch', 'b64': b64})
            _spi_byte_buf.clear()

    def _sync_cs_events():
        """Tell QEMU whether to forward SPI chip-select toggles to us. Only
        ePaper / custom-chip SPI slaves consume CS; pure-display sims (DC pin +
        batched data) do not, so turning CS off there removes ~9k C->Python
        crossings/sec for a TFT redraw. No-op on older libqemu builds without
        the symbol (CS events stay on, as before)."""
        try:
            lib.qemu_picsimlab_enable_spi_cs_events(
                1 if (_chip_spi_runtimes or _spi_models) else 0)
        except Exception:
            pass

    def _spi_flush_timer_loop():
        """Background thread: flushes any pending SPI bytes every
        _SPI_BATCH_PERIOD_S so partial transactions reach the frontend
        even when the firmware drives CS via GPIO and we never see a
        SPI peripheral CS-high event."""
        while not _stopped.is_set():
            _stopped.wait(_SPI_BATCH_PERIOD_S)
            if _stopped.is_set():
                break
            with _spi_buf_lock:
                _flush_spi_batch_locked()
            # A model whose select never moves (tied to a rail, or none) has
            # no deselect edge to send its writes on. Through the hook: this
            # thread starts before the drain is defined further down.
            drain = _blob_drain_hook[0]
            if drain is not None:
                drain()

    threading.Thread(
        target=_spi_flush_timer_loop, daemon=True,
        name='esp32-spi-batch-flush',
    ).start()

    # Custom-chip framebuffers ride the same cadence: whatever rows a display
    # chip painted in the last 50 ms go out as one `chip_framebuffer` event.
    # Per-write emission is not an option (a pixel-by-pixel driver makes
    # hundreds of thousands of vx_buffer_write calls per screen), and the
    # 20 fps ceiling is the one the SPI batches already impose on what a
    # browser-side decoder can see.
    _CHIP_FB_PERIOD_S = 0.05

    def _chip_fb_flush_loop():
        while not _stopped.is_set():
            _stopped.wait(_CHIP_FB_PERIOD_S)
            if _stopped.is_set():
                break
            for rt in list(_chip_fb_runtimes):
                try:
                    rt.flush_framebuffer()
                except Exception as e:
                    _log(f'[custom-chip framebuffer] flush error: {e!r}')

    threading.Thread(
        target=_chip_fb_flush_loop, daemon=True,
        name='esp32-chip-fb-flush',
    ).start()

    # ── SPI arbitration (project board-buses-2026-09, F4) ─────────────────

    def _spi_unit(qemu_id: int) -> int:
        """The SoC's unit for QEMU's picsimlab_spi id. The ONE place the two
        numberings meet: everything past this speaks the unit, which is what
        the tab's bus map names (esp32_signals.SPI_UNIT_BY_QEMU_ID_BY_CHIP)."""
        return _spi_unit_of.get(int(qemu_id), int(qemu_id))

    _out_sel_view: list = [None]

    def _read_out_sel():
        """The live gpio_out_sel table, or None when this libqemu cannot say.
        The table is a static array in libqemu, so the view is made once:
        this is asked on every chip-select edge, several per SPI byte."""
        view = _out_sel_view[0]
        if view is not None:
            return view
        try:
            ptr = lib.qemu_picsimlab_get_internals(2)
            if not ptr:
                return None
            view = (ctypes.c_uint32 * _GPIO_COUNT).from_address(ptr)
        except Exception:  # noqa: BLE001 - called from QEMU callbacks
            return None
        _out_sel_view[0] = view
        return view

    def _cs_signals(unit, index: int) -> tuple:
        """The matrix output signal(s) that are CS `index` of `unit` (of any
        controller when the unit is not known)."""
        units = _spi_cs_sig.values() if unit is None else [_spi_cs_sig.get(unit, ())]
        return tuple(sigs[index] for sigs in units if 0 <= index < len(sigs))

    def _pad_carries_cs(gpio: int, unit, index: int):
        """Is pad `gpio` driven by the controller's own chip select right now?

        True or False from the GPIO matrix; None when the matrix cannot be
        read or the chip's signals are not known."""
        sigs = _cs_signals(unit, index)
        if not sigs or gpio < 0 or gpio >= _GPIO_COUNT:
            return None
        out_sel = _read_out_sel()
        if out_sel is None:
            return None
        return (int(out_sel[gpio]) & 0x1FF) in sigs

    def _cs_signal_reaches_a_pad(unit: int, index: int) -> bool:
        """Does ANY pad carry this chip select? The peripheral asserts its CS
        lines around every transaction whether or not the matrix routes them
        anywhere (arduino-esp32 never does unless setHwCs(true)); an edge on a
        line no pad carries is invisible on the board, so the tab is not told.
        Unknown (no matrix) counts as yes, which is what the worker did before
        it could tell."""
        sigs = _cs_signals(unit, index)
        if not sigs:
            return True
        out_sel = _read_out_sel()
        if out_sel is None:
            return True
        return any((v & 0x1FF) in sigs for v in out_sel[:])

    def _hw_cs_asserted(unit, index: int) -> bool:
        if unit is None:
            return any(v for (u, i), v in _hw_cs.items() if i == index)
        return bool(_hw_cs.get((unit, index), False))

    def _cs_follows_peripheral(cs: dict, unit) -> bool:
        """Which source a `hw` select's pad follows, as the wire would.

        The tab sends `hw` for a device whose CS is on a pad its static table
        lists as the controller's CS0 (GPIO 5 is VSPI's), but whether the
        peripheral drives that pad is the SKETCH's choice: SD.begin(5) drives
        it with digitalWrite, and the peripheral's own CS then toggles around
        every byte on no pad at all. So the level comes from where the matrix
        routes the pad: the controller's CS signal -> the CS events; a GPIO ->
        the level the guest wrote. When the matrix cannot tell (or routes the
        pad through IO_MUX, which gpio_out_sel does not show), a pad the guest
        has written as a GPIO follows that, and one it never wrote follows the
        peripheral, as before.
        """
        gpio = cs.get('gpio')
        if gpio is None:
            return True
        index = int(cs.get('index', 0))
        if _pad_carries_cs(int(gpio), unit, index):
            return True
        return int(gpio) not in _pin_state

    def _gpio_cs_active(cs: dict) -> bool:
        level = _pin_state.get(int(cs.get('gpio', -1)))
        if level is None:
            return False
        return level == 0 if cs.get('active_low', True) else level == 1

    def _cs_active(cs: dict, unit=None) -> bool:
        """Is this entry's chip select asserted right now?

        `pin`  a GPIO, read from the state QEMU reports; a pin the guest has
               never driven reads as floating, which is NOT selected, because
               a chip whose select nobody drives does not answer on a bench
               either.
        `hw`   a pad the tab's table lists as a controller's own chip select.
               It follows what the pad really carries (_cs_follows_peripheral):
               the controller's CS events when the matrix routes that signal
               to it (QEMU moves no GPIO for such a pad), the GPIO level when
               the sketch drives it as a GPIO. `unit` is the controller the
               entry is on, so HSPI's CS0 never selects a device on VSPI.
        `const` tied to a rail, `none` no select line at all (a 74HC595).
        """
        kind = cs.get('kind')
        if kind == 'pin':
            return _gpio_cs_active(cs)
        if kind == 'hw':
            if _cs_follows_peripheral(cs, unit):
                return _hw_cs_asserted(unit, int(cs.get('index', 0)))
            return _gpio_cs_active(cs)
        if kind == 'const':
            return bool(cs.get('active', False))
        return kind == 'none'

    def _responder(owner, bus_id, drives, sel, xfer, block=None) -> dict:
        """One entry of the bus table. `xfer` answers a byte or None when the
        device leaves MISO alone (a write-only panel), and `block` is the bulk
        form for a transfer the master clocks in one go."""
        return {'owner': owner, 'bus_id': bus_id, 'drives': drives,
                'sel': sel, 'xfer': xfer, 'block': block}

    def _hw_cs_edge(unit: int, index: int, level: int) -> None:
        """A chip select the peripheral drives itself just moved.

        QEMU reports it here and nowhere else, so this is also the only place
        a model watching that pad can hear about it, and it is told only when
        the pad really carries the signal: on a pad the sketch drives as a
        GPIO the model hears the GPIO edges (_on_pin_change) and nothing else.
        The microSD ends a command frame on CS rising; the peripheral's CS
        rises after every byte, so passing those on would cut every command
        into one-byte frames.
        """
        _hw_cs[(unit, index)] = level == 0
        for r in _spi_models:
            cs = r.get('cs') or {}
            if cs.get('kind') != 'hw' or int(cs.get('index', 0)) != index:
                continue
            if r.get('bus_id') is not None and r['bus_id'] != unit:
                continue
            gpio = cs.get('gpio')
            rt = r.get('runtime')
            if gpio is None or rt is None:
                continue
            if not _cs_follows_peripheral(cs, unit):
                continue
            try:
                rt.notify_pin_change(int(gpio), level)
            except Exception as e:  # noqa: BLE001
                _log(f'[spi] {r["owner"]} raised on a hardware CS edge: {e!r}')

    def _model_responder(entry: dict, rt) -> dict:
        cs = entry.get('cs') or {'kind': 'none'}
        bus_id = entry.get('bus_id')
        unit = None if bus_id is None else int(bus_id)
        out = _responder(
            str(entry.get('owner') or 'responder'),
            unit,
            True,
            lambda _cs=cs, _u=unit: _cs_active(_cs, _u),
            lambda mosi, _rt=rt: _rt.spi_transfer_byte(mosi) & 0xFF,
        )
        out['runtime'] = rt
        out['cs'] = cs
        # Always a byte 0-255, never None: safe to call with nothing around it.
        out['fast'] = rt.spi_transfer_byte
        return out

    def _chip_responder(rt, handle: int = 0) -> dict:
        # A chip declares its own select through vx_spi_attach; velxio-chip.h
        # says the bus honours it, and cs = -1 means no select line. Each
        # handle the chip attached is a device of its own behind its own
        # select, as in the tab.
        owner = f'chip:{getattr(rt, "component_id", None) or id(rt)}'
        return _responder(
            owner if handle == 0 else f'{owner}:spi{handle}',
            None, True,
            lambda _rt=rt, _h=handle: _rt.spi_cs_active(_h),
            lambda mosi, _rt=rt, _h=handle: _rt.spi_transfer_byte(mosi, _h) & 0xFF,
        )

    def _rebuild_spi_responders() -> None:
        """Every device that can be clocked on this board's SPI bus, in ONE
        list. Called whenever the population changes, never per byte."""
        resp: list = list(_spi_models)
        for rt in _chip_spi_runtimes:
            for h in range(rt.spi_handle_count()):
                resp.append(_chip_responder(rt, h))
        _spi_resp[:] = resp
        _spi_any_bus_id[0] = any(r['bus_id'] is not None for r in resp)

    def _recompute_spi_selection() -> None:
        """The selected set, kept on chip-select edges rather than looked up
        per byte: the per-byte cost stays one call to one device (D-007)."""
        prev = _spi_sel[:]
        sel = []
        for r in _spi_resp:
            try:
                if r['sel']():
                    sel.append(r)
            except Exception as e:  # noqa: BLE001
                _log(f'[spi] selection check failed for {r["owner"]}: {e!r}')
        _spi_sel[:] = sel
        one = sel[0] if len(sel) == 1 else None
        _spi_one[0] = ((one['fast'], one['bus_id'])
                       if one is not None and one.get('fast') is not None else None)
        _recompute_spi_forward()
        # A model just let go of the bus: whatever it wrote into its storage
        # during that transaction goes back to the tab now, because the tab no
        # longer sees the bytes that wrote it (see _spi_forward).
        for r in prev:
            if r.get('runtime') is not None and not any(r is x for x in sel):
                _drain_blob_writes()
                break

    def _sink_may_be_selected(cs: dict) -> bool:
        """Could the tab's fabric hold this sink selected right now?

        The answer may be a false yes (a byte forwarded that nobody decodes
        costs only time) but never a false no (a byte a display needed is gone
        for good). So a level the guest never wrote, or a pad it released to
        an input, counts as selected: the tab then reads the pull or whatever
        another part drives, and this side cannot see either. A pad a
        controller also drives as its own chip select is selected if EITHER
        the GPIO or that controller's CS says so, because which of the two the
        tab believes depends on which one it heard from last.
        """
        kind = cs.get('kind')
        if kind not in ('pin', 'hw'):
            return True
        gpio = cs.get('gpio')
        if gpio is None:
            return True
        g = int(gpio)
        level = _pin_state.get(g)
        if level is None or _pin_dir.get(g) == 0:
            return True
        if (level == 0) == bool(cs.get('active_low', True)):
            return True
        return kind == 'hw' and _hw_cs_asserted(None, int(cs.get('index', 0)))

    def _recompute_spi_forward() -> None:
        if not _spi_sinks_known[0]:
            _spi_forward[0] = True
            return
        for cs in _spi_sinks:
            if _sink_may_be_selected(cs):
                _spi_forward[0] = True
                return
        _spi_forward[0] = False

    def _apply_spi_sinks(entry) -> None:
        """The `sinks` entry of a map: `{"all": bool, "cs": [cs, ...]}`.
        `all` is the tab saying some device it keeps has a select this side
        cannot follow (none, a rail, a line another part drives), so every
        byte has to go."""
        info = entry.get('sinks') if isinstance(entry, dict) else None
        if not isinstance(info, dict) or info.get('all', True):
            _spi_sinks[:] = []
            _spi_sinks_known[0] = False
            return
        _spi_sinks[:] = [c for c in (info.get('cs') or []) if isinstance(c, dict)]
        _spi_sinks_known[0] = True

    def _drain_blob_writes() -> None:
        """Send the tab the spans the hosted models wrote into their named
        storage (the card image), as `bus_blob`, the event the Pi relay sends.

        The tab owns the file a blob came from: its card is what the SD panel
        lists and what the next map ships back here. It used to follow the
        guest's writes by decoding the relayed bytes; the bytes of a
        transaction no sink can see are not relayed any more, so the writes
        travel instead. The lock makes a later drain read later data AND queue
        its event later, whichever thread runs it, so the tab can never apply
        an older copy of a span over a newer one."""
        if not _spi_models or _stopped.is_set():
            return
        with _blob_drain_lock:
            for r in _spi_models:
                rt = r.get('runtime')
                if rt is None:
                    continue
                try:
                    dirty = rt.take_blob_dirty()
                    for name, (lo, hi) in dirty.items():
                        data = rt.blob_span(name, lo, hi)
                        if data:
                            ev = {'type': 'system', 'event': 'bus_blob',
                                  'owner': r['owner'], 'name': name, 'offset': lo,
                                  'data': base64.b64encode(data).decode('ascii')}
                            blob_id = (r.get('blob_ids') or {}).get(name)
                            if blob_id:
                                ev['blob_id'] = blob_id
                            _emit(ev)
                except Exception as e:  # noqa: BLE001
                    _log(f'[spi] {r["owner"]}: blob drain failed: {e!r}')

    _blob_drain_hook[0] = _drain_blob_writes

    def _spi_population_changed() -> None:
        _rebuild_spi_responders()
        _recompute_spi_selection()
        _sync_cs_events()

    def _bus_diag(code: str, bus_id: int, owners: list, message: str) -> None:
        """A diagnostic only this side can see. Reported once per (code, the
        devices involved) so a contention that lasts a frame is one line and
        not one line per byte."""
        key = f'{code}|{",".join(sorted(owners))}'
        if key in _spi_diag_seen or _stopped.is_set():
            return
        _spi_diag_seen.add(key)
        _emit({'type': 'bus_diag', 'code': code, 'bus': 'spi',
               'controller': -1 if bus_id is None else int(bus_id),
               'owners': sorted(owners),
               'message': message})

    def _spi_selected(bus_id) -> list:
        """The selected devices a byte on controller `bus_id` (the SoC unit;
        None: not known) reaches."""
        if not _spi_any_bus_id[0] or bus_id is None:
            return _spi_sel
        return [r for r in _spi_sel if r['bus_id'] is None or r['bus_id'] == bus_id]

    def _spi_answer(bus_id: int, mosi: int) -> int:
        """The MISO the guest reads for one byte, arbitrated by chip select."""
        sel = _spi_selected(bus_id)
        n = len(sel)
        if n == 0:
            return SPI_IDLE_MISO
        if n == 1:
            r = sel[0]
            try:
                value = r['xfer'](mosi)
            except Exception as e:  # noqa: BLE001
                _log(f'[spi] {r["owner"]} raised on a byte: {e!r}')
                return SPI_IDLE_MISO
            return SPI_IDLE_MISO if value is None else value & 0xFF
        miso = SPI_IDLE_MISO
        driving: list = []
        for r in sel:
            try:
                value = r['xfer'](mosi)
            except Exception as e:  # noqa: BLE001
                _log(f'[spi] {r["owner"]} raised on a byte: {e!r}')
                continue
            if value is None:
                continue
            driving.append(r['owner'])
            miso = value & 0xFF if len(driving) == 1 else miso & (value & 0xFF)
        if len(driving) > 1:
            _bus_diag(
                'spi-contention', bus_id, driving,
                f'{" and ".join(sorted(driving))} drive MISO at the same time; the guest '
                f'reads the wired-AND of both, which is what two outputs fighting look like.')
        return miso

    def _spi_feed_block(bus_id: int, data: bytes) -> None:
        """A write-only transfer the master clocked in one call. The selection
        cannot change inside it, so every selected device takes the whole
        block; the result is what byte-by-byte would have produced."""
        for r in _spi_selected(bus_id):
            try:
                feed = r['block']
                if feed is not None:
                    feed(data)
                else:
                    for mb in data:
                        r['xfer'](mb)
            except Exception as e:  # noqa: BLE001
                _log(f'[spi] {r["owner"]} raised on a block: {e!r}')

    def _apply_spi_bus_map(entries: list) -> None:
        """Replace the browser's half of the bus table.

        The tab sends the WHOLE map every time membership changes, so a device
        that left is gone by being absent rather than by a second message
        nobody can be sure arrived.

        A device that is still there and still the same device (same artifact,
        same select, same pins, same card image: `hosted_model_identity`) is
        KEPT, instance and all, and only takes the map's attributes. The map
        carries each blob as the tab last knew it, and the card the guest has
        been writing to is newer than that until its spans reach the tab: a
        wire moved elsewhere on the canvas in that window used to rebuild the
        card from the older copy and silently undo the write. The Pi host has
        kept its models this way from the start (pi_spi_responders.py).

        A model gets the same plumbing a custom chip gets: its pin map, so its
        own vx_pin_watch on the select line fires (the microSD ends its
        command frame on CS rising), a reader and a writer for the board pins
        it is wired to (the XPT2046 drives PENIRQ), and the timer scheduler.
        """
        WasmChipRuntime, decode_blobs, model_identity = _chip_runtime_api()

        def _map_pin_writer(gpio: int, value: int, _lib=lib):
            _lib.qemu_picsimlab_set_pin(gpio + 1, value)

        def _map_pin_reader(gpio: int, _store=_pin_state):
            # None for a pad the guest never drove: the runtime then reads
            # the pin's pull, so a select with a pull-up floats deselected
            # instead of reading 0 (selected) before the sketch touches it.
            v = _store.get(gpio)
            return None if v is None else int(v) & 1

        def _map_timer(rt):
            if rt not in _chip_timer_runtimes:
                _chip_timer_runtimes.append(rt)

        # What the old models wrote and the tab has not heard yet goes first.
        # A kept model would send it on its next deselect anyway; a dropped one
        # has no other chance.
        _drain_blob_writes()
        previous = {r['owner']: r for r in _spi_models if r.get('runtime') is not None}

        models: list = []
        _apply_spi_sinks(None)
        for entry in entries or []:
            if isinstance(entry, dict) and 'sinks' in entry:
                _apply_spi_sinks(entry)
                continue
            model = entry.get('model') or {}
            wasm_b64 = model.get('wasm_b64') or ''
            owner = str(entry.get('owner') or 'responder')
            if not wasm_b64 or WasmChipRuntime is None:
                _log(f'[bus_map] {owner}: no portable model, not hosted here')
                continue
            identity = model_identity(model, entry.get('cs'), entry.get('bus_id'))
            old = previous.get(owner)
            if old is not None and old.get('identity') == identity \
                    and not any(m['owner'] == owner for m in models):
                attrs = {str(k): float(v) for k, v in (model.get('attrs') or {}).items()
                         if isinstance(v, (int, float)) and not isinstance(v, bool)}
                if attrs:
                    try:
                        old['runtime'].update_attrs(attrs)
                    except Exception as e:  # noqa: BLE001
                        _log(f'[bus_map] {owner}: attrs on a kept model failed: {e!r}')
                models.append(old)
                continue
            try:
                runtime = WasmChipRuntime(
                    base64.b64decode(wasm_b64),
                    model.get('attrs') or {},
                    _emit,
                    pin_map={str(k): int(v) for k, v in (model.get('pin_map') or {}).items()},
                    pin_writer=_map_pin_writer,
                    pin_reader=_map_pin_reader,
                    timer_scheduler=_map_timer,
                    blobs=decode_blobs(model.get('blobs')),
                    component_id=owner,
                    clock=_guest_clock_ns,
                )
                runtime.run_chip_setup()
            except Exception as e:  # noqa: BLE001
                _log(f'[bus_map] {owner}: model failed to load: {e!r}')
                continue
            if runtime.spi_config is None:
                _log(f'[bus_map] {owner}: the model declares no SPI, ignored')
                continue
            if runtime.has_pin_watches():
                _chip_pin_watch_runtimes.append(runtime)
            r = _model_responder(entry, runtime)
            r['identity'] = identity
            # Which image the spans this instance writes belong to. The tab
            # drops a span meant for a card it has since replaced, or the old
            # card's last sector would land on the new one.
            r['blob_ids'] = {str(k): str(v) for k, v in
                             (model.get('blob_ids') or {}).items() if v}
            models.append(r)
        # Retire only what did not survive, or a device the user deleted keeps
        # its watches and its timers. A kept model keeps both: its pending
        # timer is part of the state that must not be thrown away.
        kept = {id(r['runtime']) for r in models if r.get('runtime') is not None}
        for old in previous.values():
            rt = old.get('runtime')
            if id(rt) in kept:
                continue
            for lst in (_chip_pin_watch_runtimes, _chip_timer_runtimes):
                while rt in lst:
                    lst.remove(rt)
        _spi_models[:] = models
        _spi_population_changed()
        _log(f'[bus_map] {len(models)} portable SPI responder(s) hosted here')

    def _apply_spi_bus_attrs(owner: str, attrs) -> None:
        """One hosted responder's live inputs (`bus_attrs`, project
        board-buses-2026-09, F4): the finger on a touch panel, a temperature
        slider, the voltage the tab's circuit solve put on an ADC channel.

        The same update_attrs a custom chip's live controls reach through
        `sensor_update`; only the key differs, because a bus-map model is
        known by its owner and has no sensor pin. The model is not rebuilt:
        vx_attr_read reads the store on every call, so the guest's next byte
        sees the value. An owner nobody hosts (an update that overtook its
        map) is dropped, and the map that follows carries the same values.
        """
        if not isinstance(attrs, dict):
            return
        values = {str(k): float(v) for k, v in attrs.items()
                  if isinstance(v, (int, float)) and not isinstance(v, bool)}
        if not values:
            return
        for r in _spi_models:
            if r.get('owner') == owner and r.get('runtime') is not None:
                try:
                    r['runtime'].update_attrs(values)
                except Exception as e:  # noqa: BLE001
                    _log(f'[bus_attrs] {owner}: update failed: {e!r}')
                return

    def _on_spi_event(bus_id: int, event: int) -> int:
        """Synchronous — must return immediately; called from QEMU thread.

        Event encoding (picsimlab — see hw/ssi/picsimlab_spi.c and the CS irq
        handler in esp32_picsimlab.c):
            event = data << 8                                  → SPI byte transfer
                                                                 (op = low byte = 0x00,
                                                                  MOSI = high byte)
            event = ((((cs_idx & 3) << 1) | level) << 8) | 0x01 → CS line change
                                                                  (op = 0x01)

        `bus_id` is QEMU's id for the controller, which is NOT the unit the
        bus map names (_spi_unit): it is translated first, and nothing below
        sees QEMU's number.

        The byte's MISO is the bus table's answer (_spi_answer), and the byte
        also joins the batch going to the browser when a sink there could be
        selected (_spi_forward); the tab's own fabric then decides by chip
        select, with the CS and D/C edges it already receives in order around
        it. A card read the tab has no sink for stays here: relaying it cost
        as much as the card itself.
        """
        unit = _spi_unit(bus_id)
        _spi_last_unit[0] = unit
        op   = event & 0xFF
        mosi = (event >> 8) & 0xFF
        if op != 0x00:
            # CS line change of the peripheral's own chip select. Recorded
            # before recomputing who is selected; whether it selects anything
            # depends on which pad, if any, the matrix routes it to.
            cs_idx = (event >> 9) & 0x3
            level  = (event >> 8) & 0x1
            _hw_cs_edge(unit, cs_idx, level)
            _recompute_spi_selection()
            if _stopped.is_set():
                return SPI_IDLE_MISO
            # The tab hears the edge only if a pad carries it: the peripheral
            # toggles CS0-CS2 around EVERY transaction even when the sketch
            # drives its select as a GPIO, and relaying those was six frames a
            # byte that the tab read as its CS pad moving (2026-09-27: the tab
            # re-selected its copy of the card per byte and stalled).
            if not _cs_signal_reaches_a_pad(unit, cs_idx):
                return SPI_IDLE_MISO
            # Flush the previous transaction's bytes so the browser processes
            # them before it sees this edge.
            with _spi_buf_lock:
                _flush_spi_batch_locked()
            _emit({'type': 'spi_event', 'bus': unit, 'event': event})
            return SPI_IDLE_MISO

        one = _spi_one[0]
        if one is not None and (one[1] is None or one[1] == unit):
            try:
                miso = one[0](mosi)
            except Exception as e:  # noqa: BLE001
                _log(f'[spi] {_spi_sel[0]["owner"] if _spi_sel else "?"} raised on a byte: {e!r}')
                miso = SPI_IDLE_MISO
        else:
            miso = _spi_answer(unit, mosi)
        # The cheap test first: a byte the tab does not get needs no word from
        # _stopped (a method call per byte, and every sector is 515 of them).
        if not _spi_forward[0] or _stopped.is_set():
            return miso
        with _spi_buf_lock:
            _spi_byte_buf.append(mosi)
            if len(_spi_byte_buf) >= _SPI_BATCH_FLUSH_AT:
                _flush_spi_batch_locked()
        return miso

    def _on_spi_batch(bus_id: int, mosi_ptr, length: int) -> None:
        """Batched write-only SPI transfer — the whole MOSI buffer arrives in a
        single call instead of one picsimlab_spi_event per byte. libqemu only
        invokes this for rx==0 (MISO-ignored) transfers on the host SPI shim, so
        nothing is returned. Same arbitration as the per-byte path, in bulk:
        this is what removes ~150k C->Python crossings/frame for TFTs.

        The C side passes a literal 0 for `bus_id` whichever controller clocked
        the block (esp32_spi.c and esp32s3_gpspi.c), so it names nothing: the
        block belongs to the controller of the last event, which asserted its
        select or clocked the byte before (None, any, before the first one).
        Taking 0 at its word put every VSPI write on HSPI, and an SD card on
        VSPI never saw the command bytes arduino-esp32 writes in bulk."""
        if length <= 0 or _stopped.is_set():
            return
        try:
            data = ctypes.string_at(mosi_ptr, length)
        except Exception:
            return
        _spi_feed_block(_spi_last_unit[0], data)
        if not _spi_forward[0]:
            return
        with _spi_buf_lock:
            _spi_byte_buf.extend(data)
            if len(_spi_byte_buf) >= _SPI_BATCH_FLUSH_AT:
                _flush_spi_batch_locked()

    # Keep callback struct alive (prevent GC from freeing ctypes closures)
    _cbs_ref = _CallbacksT(
        picsimlab_write_pin      = _WRITE_PIN(_on_pin_change),
        picsimlab_dir_pin        = _DIR_PIN(_on_dir_change),
        picsimlab_i2c_event      = _I2C_EVENT(_on_i2c_event),
        picsimlab_spi_event      = _SPI_EVENT(_on_spi_event),
        picsimlab_uart_tx_event  = _UART_TX(_on_uart_tx),
        pinmap                   = ctypes.cast(_PINMAP, ctypes.c_void_p).value,
        picsimlab_rmt_event      = _RMT_EVENT(_on_rmt_event),
        picsimlab_gpio_matrix_cb = _GPIO_MATRIX_CB(_on_gpio_matrix),
        picsimlab_spi_event_batch = _SPI_BATCH(_on_spi_batch),
    )
    lib.qemu_picsimlab_register_callbacks(ctypes.byref(_cbs_ref))
    # Log whether the new symbol is present in this libqemu build.
    # Older binaries (pre-1.1.0) silently fall back to the 100 ms
    # poll path; the WS event shape is identical either way.
    try:
        if hasattr(lib, 'picsimlab_gpio_matrix_cb'):
            _log('[gpio-matrix] libqemu 1.1.0+ detected; callback path active '
                 '(poll thread runs as a safety net during burn-in)')
        else:
            _log('[gpio-matrix] libqemu <1.1.0; using poll path only')
    except Exception:
        pass

    # ── 6. QEMU thread ────────────────────────────────────────────────────────

    def _qemu_thread() -> None:
        try:
            lib.qemu_init(argc, argv, None)
        except Exception as exc:
            _emit({'type': 'error', 'message': f'qemu_init failed: {exc}'})
        finally:
            _init_done.set()
        # Wait for initial sensors to be pre-registered before executing firmware.
        # This prevents race conditions where the firmware tries to read a sensor
        # (e.g. DHT22 pulseIn) before the sensor handler is registered.
        _sensors_ready.wait(timeout=5.0)
        lib.qemu_main_loop()

    # With -nographic, qemu_init registers the stdio mux chardev which reads
    # from fd 0.  If we leave fd 0 as the JSON-command pipe from the parent,
    # QEMU's mux will consume those bytes and forward them to UART0 RX,
    # corrupting user-sent serial data.  Redirect fd 0 to /dev/null before
    # qemu_init runs so the mux gets EOF and leaves our command pipe alone.
    # Save the original pipe fd for the command loop below.
    _orig_stdin_fd = os.dup(0)
    _nul = os.open(os.devnull, os.O_RDONLY)
    os.dup2(_nul, 0)
    os.close(_nul)

    # Also redirect fd 1 (stdout) to /dev/null so QEMU's -nographic UART mux
    # doesn't write raw UART bytes onto our JSON event pipe.  Without this:
    #   1. Raw UART bytes prefix each JSON line, corrupting the protocol.
    #   2. On a busy host the pipe fills up, causing _on_uart_tx (called
    #      synchronously from qemu_main_loop) to block inside sys.stdout.flush(),
    #      which stalls qemu_main_loop() and prevents QEMU_CLOCK_REALTIME timers
    #      (including Esp32_WLAN_beacon_timer) from firing → WiFi never connects.
    # Save the real pipe fd and rebind sys.stdout so _emit() keeps working.
    import io as _io
    _orig_stdout_fd = os.dup(1)
    _nul_w = os.open(os.devnull, os.O_WRONLY)
    os.dup2(_nul_w, 1)
    os.close(_nul_w)
    sys.stdout = _io.TextIOWrapper(
        _io.FileIO(_orig_stdout_fd, mode='w', closefd=True),
        line_buffering=True,
        write_through=True,
    )

    qemu_t = threading.Thread(target=_qemu_thread, daemon=True, name=f'qemu-{machine}')
    qemu_t.start()

    if not _init_done.wait(timeout=30.0):
        _emit({'type': 'error', 'message': 'qemu_init timed out after 30 s'})
        os._exit(1)

    # Pre-register initial sensors before letting QEMU execute firmware.
    # ── Custom chips: attach / detach, shared by the boot list and the live
    # `sensor_attach` / `sensor_detach` commands. A chip placed on the canvas
    # while the guest runs used to wait for the next Run; now it loads here,
    # and one removed from the canvas leaves every dispatch list it joined.
    def _attach_custom_chip_sensor(gpio: int, s: dict, sensor_data: dict) -> None:
        """Load the chip in `s` (a custom-chip sensor record) into this worker
        and hook it to QEMU's live peripherals. Fills `sensor_data` with the
        runtime and, for an I2C chip, its slave and address."""
        # `gpio` is the caller's key for this record, and the identity the
        # chip's I2C target is registered and removed under.
        # User-supplied chip compiled to WASM. The runtime loads the
        # binary in this same Python process so I2C callbacks fire
        # synchronously when QEMU calls _on_i2c_event — same fidelity
        # as the hardcoded slaves above.
        # See docs/wiki/custom-chips-esp32-backend-runtime.md
        try:
            from app.services.wasm_chip_runtime import ChipNetBus, WasmChipRuntime, rom_from_record
            from app.services.wasm_chip_slave   import WasmChipI2CSlave
        except ImportError:
            # Fallback: same pattern as esp32_i2c_slaves at the top of
            # this file. The worker subprocess may run from a cwd that
            # doesn't have `app.services` on sys.path.
            import importlib.util, pathlib as _pl
            _here = _pl.Path(__file__).parent
            _spec_rt = importlib.util.spec_from_file_location(
                'wasm_chip_runtime', _here / 'wasm_chip_runtime.py'
            )
            _mod_rt = importlib.util.module_from_spec(_spec_rt)
            _spec_rt.loader.exec_module(_mod_rt)
            WasmChipRuntime = _mod_rt.WasmChipRuntime
            ChipNetBus = _mod_rt.ChipNetBus
            rom_from_record = _mod_rt.rom_from_record
            _spec_sl = importlib.util.spec_from_file_location(
                'wasm_chip_slave', _here / 'wasm_chip_slave.py'
            )
            _mod_sl = importlib.util.module_from_spec(_spec_sl)
            # The slave module imports from app.services.wasm_chip_runtime;
            # patch sys.modules so that import resolves to our loaded module.
            sys.modules['app.services.wasm_chip_runtime'] = _mod_rt
            _spec_sl.loader.exec_module(_mod_sl)
            WasmChipI2CSlave = _mod_sl.WasmChipI2CSlave
        wasm_b64 = s.get('wasm_b64', '')
        if not wasm_b64:
            _log("[custom-chip] missing wasm_b64 in sensor payload")
        else:
            try:
                wasm_bytes = base64.b64decode(wasm_b64)
                # The chip's external ROM (vx_rom_size / vx_rom_read), when
                # the tab sent one. One that cannot be read whole is a load
                # error, as a module that cannot be is.
                rom        = rom_from_record(s)
                attrs      = s.get('attrs', {}) or {}
                # The attributes' values as text, for the ones the chip
                # registers as strings. Absent on older frontends, which
                # sent no text at all.
                str_attrs  = s.get('str_attrs', {}) or {}
                pin_map    = s.get('pin_map', {}) or {}
                # chip.json's display size and the canvas component id, so a
                # framebuffer chip's rows can be routed to its element. Absent
                # on older frontends: the chip then gets the 128x64 default and
                # its frames carry no id (dropped by the frontend, as before).
                display    = s.get('display') or None
                comp_id    = s.get('component_id') or None
                # Chip-to-chip nets, resolved by the frontend with the
                # same union-find chipNets.ts runs for browser boards.
                # Each entry: {'pin': <chip pin>, 'net': <net id>,
                # 'remote': bool}. Absent on older frontends.
                nets       = s.get('nets', []) or []
                net_map    = {str(n['pin']): str(n['net'])
                              for n in nets if n.get('pin') and n.get('net')}
                net_bus    = None
                if net_map:
                    net_bus = _get_chip_net_bus(ChipNetBus)
                    net_bus.mark_remote(
                        str(n['net']) for n in nets
                        if n.get('net') and n.get('remote')
                    )

                # ── Plumbing: hook the runtime to QEMU's live peripherals ──
                # GPIO output: chip's vx_pin_write → qemu_picsimlab_set_pin
                # The chip's identity in the pad model: its drives are strong
                # until it lets go (vx_pin_set_mode to an input) or leaves.
                _pad_owner = object()
                sensor_data['pad_owner'] = _pad_owner

                def _chip_pin_writer(gpio: int, value: int, _lib=lib, _o=_pad_owner):
                    _lib.qemu_picsimlab_set_pin(gpio + 1, value)
                    _pads.chip_drive(gpio, _o, value)

                def _chip_pin_releaser(gpio: int, _o=_pad_owner):
                    _pads.chip_release(gpio, _o)

                # GPIO input: chip reads current QEMU pin state; None for a
                # pad the guest never drove, so the runtime reads the pull.
                def _chip_pin_reader(gpio: int, _store=_pin_state):
                    v = _store.get(gpio)
                    return None if v is None else int(v) & 1

                # UART RX: chip's vx_uart_write → inject bytes into firmware UART.
                # Acquire the iothread lock ONLY if we don't already hold it
                # (typical case: the chip's vx_uart_write is fired from inside
                # _on_uart_tx, which is already in the QEMU thread holding the
                # lock — re-acquiring there triggers an assertion).
                # The table answers from the wiring the tab mapped and the live
                # matrix, per UART handle: each handle the chip attached is on
                # the controller its own pads are wired to, and one on no
                # controller writes into the air (F6). The record itself names
                # no UART any more. The cell is empty and nothing is
                # registered until chip_setup returns, so a write from setup
                # reaches no wire, as in the tab.
                _rt_cell: list = [None]

                def _chip_uart_port_writer(handle: int, data: bytes,
                                           _lib=lib,
                                           _lock=_lock_iothread,
                                           _unlock=_unlock_iothread,
                                           _is_locked=_iothread_locked,
                                           _cell=_rt_cell):
                    unit = _uart_table.unit_of(_chip_uart_key(_cell[0], handle))
                    if unit is None:
                        return
                    uart_id = int(unit)
                    buf = (ctypes.c_uint8 * len(data))(*data)
                    need_lock = bool(_lock) and (not _is_locked or not _is_locked())
                    if need_lock:
                        _lock(b'esp32_worker.py:custom-chip', 0)
                    try:
                        _lib.qemu_picsimlab_uart_receive(int(uart_id), buf, len(data))
                    finally:
                        if need_lock and _unlock:
                            _unlock()

                # Timer arm: just track this runtime so the scheduler thread
                # picks up the new deadline on its next iteration.
                def _chip_timer_scheduler(rt):
                    if rt not in _chip_timer_runtimes:
                        _chip_timer_runtimes.append(rt)

                runtime = WasmChipRuntime(
                    wasm_bytes, attrs, _emit,
                    str_attrs=str_attrs,
                    pin_map=pin_map,
                    pin_writer=_chip_pin_writer,
                    pin_reader=_chip_pin_reader,
                    pin_releaser=_chip_pin_releaser,
                    uart_port_writer=_chip_uart_port_writer,
                    timer_scheduler=_chip_timer_scheduler,
                    net_map=net_map,
                    net_bus=net_bus,
                    display=display,
                    component_id=comp_id,
                    clock=_guest_clock_ns,
                    # The solved voltage on each wired pad (vx_pin_read_analog),
                    # published by the tab beside the attrs; absent on older
                    # frontends, and then every pad reads as in the air.
                    pad_volts=s.get('pad_volts') if isinstance(s.get('pad_volts'), dict) else None,
                    rom=rom,
                )
                runtime.run_chip_setup()
                _rt_cell[0] = runtime

                if runtime.has_framebuffer():
                    _chip_fb_runtimes.append(runtime)
                    _log(f"[custom-chip] framebuffer chip registered ({comp_id})")

                if runtime.i2c_address is not None:
                    # One slave for every address the chip attached: the
                    # table hands each event the address it names.
                    slave = WasmChipI2CSlave(runtime.i2c_address, runtime)
                    _i2c_add(gpio, s, slave, runtime.i2c_addresses)
                    sensor_data['i2c_addr'] = runtime.i2c_address
                    sensor_data['slave']    = slave
                    _log("[custom-chip] I2C slave registered at "
                         + ", ".join(f"0x{a:02x}" for a in runtime.i2c_addresses))
                if runtime.uart_count():
                    # Every handle the chip attached in chip_setup, each under
                    # the owner the tab's map names it by (the chip's id for
                    # handle 0, `<id>:uart<h>` for the others).
                    n_uarts = _add_chip_uarts(_uart_table, runtime, _uart_owner_of(s))
                    _log(f"[custom-chip] UART chip registered "
                         f"(owner={_uart_owner_of(s)!r}, {n_uarts} UART(s), "
                         f"each on the UART the tab's map names)")
                if runtime.spi_config is not None:
                    _chip_spi_runtimes.append(runtime)
                    _spi_population_changed()
                    _log("[custom-chip] SPI chip registered")
                if runtime.has_pin_watches():
                    _chip_pin_watch_runtimes.append(runtime)
                    _log(f"[custom-chip] pin watches registered: {list(runtime._pin_watches.keys())}")
                if net_map:
                    _log(f"[custom-chip] chip nets: {net_map} "
                         f"watching={runtime.has_net_watches()}")
                if (runtime.i2c_address is None and runtime.uart_count() == 0
                        and runtime.spi_config is None):
                    _log("[custom-chip] WASM loaded but no I2C/UART/SPI peripherals declared "
                         "— chip is GPIO-only")
                sensor_data['runtime'] = runtime
            except Exception as e:
                _log(f"[custom-chip] failed to load: {e!r}")
                # The tab says it under the chip's group and marks the chip
                # (velxio-prod #506): the sentence a missing chip_setup or
                # import gets (chip_module_check), or the trap itself.
                _emit({'type': 'chip_error', 'where': 'load', 'error': str(e),
                       'component_id': s.get('component_id') or None})

    def _detach_custom_chip_sensor(sensor_data: dict) -> None:
        """Undo _attach_custom_chip_sensor for a chip removed from the canvas.
        The I2C target leaves with the caller's generic rule, by the record's
        pin."""
        rt = sensor_data.get('runtime')
        if rt is None:
            return
        _remove_chip_uarts(_uart_table, rt)
        for lst in (_chip_spi_runtimes,
                    _chip_pin_watch_runtimes, _chip_timer_runtimes,
                    _chip_fb_runtimes):
            while rt in lst:
                lst.remove(rt)
        bus = _chip_net_bus[0]
        if bus is not None:
            try:
                bus.unregister(rt)
            except Exception as e:
                _log(f'[custom-chip] net unregister failed: {e!r}')
        try:
            _spi_population_changed()
        except Exception:
            pass
        sensor_data['runtime'] = None
        _log('[custom-chip] detached')

    class _MpuIntPin:
        """The MPU-6050's INT pad on the GPIO its record names (`int_pin`).

        The twin says what the pad does and when it moves next; this puts it
        on the pad, as one driver of it in the pad model, so an open-drain INT
        that lets go leaves the line to its pull. It moves at the bus events
        that change it (the twin calls on_int_change) and, between them, on
        the chip timer thread, which asks next_timer_deadline() like any
        hosted chip's timers and runs on the same guest clock. That thread
        naps at most _CHIP_TIMER_NAP_MAX_S, so a 50 us pulse lasts until its
        next look: a sketch that counts pulses sees fewer of them than a
        board would, one that reads on each edge or on a latched level reads
        every sample it gets.

        Between two looks of the thread at least _MPU_INT_LOOK_NS of guest
        time passes before the next sample it waits for (a pulse under way
        still ends on time). At 8 kHz with DATA_RDY_EN set an edge comes due
        every 50 or 75 us: waking for each took QEMU's I/O-thread lock about
        6,000 times a second (the thread could not keep up with 16,000) and
        delivered one pulse in ten. Now it wakes at most twice a millisecond,
        at a sample and at the end of its pulse, whatever the rate. A look
        that finds the pad idle while pulses were started since the last one
        (the thread woke past the 50 us) puts one pulse on the pad, active
        then idle, for all of them: a sketch counting DATA_RDY interrupts
        gets one per look, as a slow ISR would. A latched INT is a level and
        needs none.
        """

        def __init__(self, slave, gpio: int) -> None:
            self.slave = slave
            self.gpio = gpio
            self.owner = object()
            self._last = None
            # The guest time the thread last looked at the pad.
            self._looked_ns = None
            # The twin's pulse count when the pad was last seen or pulsed
            # (None: a twin that counts none).
            counter = getattr(slave, 'int_pulses', None)
            self._pulses = counter() if counter is not None else None
            slave.on_int_change = self.refresh

        def refresh(self) -> None:
            pad = self.slave.int_pad()
            if self._pulses is not None:
                pulses = self.slave.int_pulses()
                missed = pulses != self._pulses
                self._pulses = pulses
                active, idle = self.slave.int_pad_levels()
                if missed and pad == idle and active != idle:
                    # Pulses came and went between two looks: one of them
                    # reaches the pad, so the guest sees the edge.
                    self._put(active)
            if pad != self._last:
                self._put(pad)

        def _put(self, pad: str) -> None:
            self._last = pad
            if pad == 'z':
                _pads.chip_release(self.gpio, self.owner)
                return
            level = 1 if pad == 'high' else 0
            lib.qemu_picsimlab_set_pin(self.gpio + 1, level)
            _pads.chip_drive(self.gpio, self.owner, level)

        # The chip timer thread's view of it (see _chip_timer_thread). Asking
        # the twin the time takes the samples due, so the pad may have moved
        # since the thread last put it.
        def next_timer_deadline(self):
            looked = self._looked_ns
            floor = None if looked is None else looked + _MPU_INT_LOOK_NS
            if self.slave.int_pad() != self._last:
                if floor is None or self._pulses is None:
                    return 0
                # The end of the pulse on the pad is due at once. A pulse
                # that started since the last look waits for the floor, as
                # any sample does: that look delivers it, live or over.
                # Looking at once took the lock at every edge on a host slow
                # enough that the next 8 kHz sample began before the thread
                # asked again (velxio-prod #505).
                active, _idle = self.slave.int_pad_levels()
                return 0 if self._last == active else floor
            # Asking the time takes the samples due: one that pulsed since
            # the pad was last looked at is owed a pulse, over or not, at the
            # next look the floor allows.
            if self._pulses is not None and self.slave.int_pulses() != self._pulses:
                return 0 if looked is None else floor
            return self.slave.int_wake_ns(floor)

        def fire_due_timers(self) -> None:
            self._looked_ns = _chip_now_ns()
            self.refresh()

    # The least guest time between two looks of the chip timer thread at an
    # INT pad, 1 ms: the sample period at 1 kHz, the fastest rate with the
    # low-pass filter on and the one DATA_RDY sketches run at (see
    # _MpuIntPin). A faster chip is looked at on every sample that falls
    # past it.
    _MPU_INT_LOOK_NS = 1_000_000

    def _mpu_int_attach(sensor_data: dict, slave, record: dict) -> None:
        """Drive the pad INT is wired to, when the tab says it is wired."""
        pin = record.get('int_pin')
        if isinstance(pin, bool) or not isinstance(pin, int) or pin < 0:
            return
        drv = _MpuIntPin(slave, pin)
        sensor_data['int_driver'] = drv
        # The detach path releases every pad this owner drove.
        sensor_data['pad_owner'] = drv.owner
        _chip_timer_runtimes.append(drv)

    for s in initial_sensors:
        gpio = int(s.get('pin', 0))
        sensor_type = s.get('sensor_type', '')
        refuse_unmodelled_line_sensor(s)
        with _sensors_lock:
            sensor_data: dict = {
                'type': sensor_type,
                **{k: v for k, v in s.items() if k not in ('sensor_type', 'pin')},
                'saw_low': False,
                'responding': False,
            }
            if sensor_type == 'matrix-keypad':
                _keypad_install(gpio, sensor_data)
            # For I2C sensors, also create the slave state machine immediately
            # so _on_i2c_event can find it when the firmware's Wire.begin() runs.
            elif sensor_type == 'mpu6050':
                i2c_addr = _MPU6050Slave.address_of(s)
                # On the guest's clock, the one the chips' timers run on: the
                # part's compiled model when the record carries it
                # (buses/models/mpu6050.c), the twin otherwise. The record
                # carries where the panel's sliders are, so the first read is
                # already theirs and not the model's own rest.
                slave = _mpu6050_slave(s, now_ns=_guest_clock_ns)
                _i2c_add(gpio, s, slave, i2c_addr)
                _mpu_int_attach(sensor_data, slave, s)
                sensor_data['i2c_addr'] = i2c_addr
                sensor_data['slave'] = slave
            elif sensor_type == 'bmp280':
                i2c_addr = int(s.get('addr', 0x76))
                # The part's compiled model when the record carries it
                # (buses/models/bmp280.c), the twin otherwise. As for the
                # MPU-6050: the record carries where the panel's sliders are.
                slave = _bmp280_slave(s)
                _i2c_add(gpio, s, slave, i2c_addr)
                sensor_data['i2c_addr'] = i2c_addr
                sensor_data['slave'] = slave
            elif sensor_type in ('ds1307', 'ds3231'):
                i2c_addr = int(s.get('addr', 0x68))
                # The record carries the tab's clock, and the panel's
                # temperature for the DS3231, so the first read is already
                # what the tab's model shows.
                slave = _rtc_slave(sensor_type, s, _firmware_build_times)
                _i2c_add(gpio, s, slave, i2c_addr)
                sensor_data['i2c_addr'] = i2c_addr
                sensor_data['slave'] = slave
            elif sensor_type in ('ssd1306', 'pcf8574', 'i2c-write-sink'):
                # 'i2c-write-sink' is the generic form: any write-only device
                # whose rendering lives in the browser (the Grove display
                # chips) is ACKed here and its bytes echoed as i2c_transaction.
                sink = _I2CWriteSink.from_record(sensor_type, s, _emit)
                i2c_addr = sink.addr
                _i2c_add(gpio, s, sink, i2c_addr)
                sensor_data['i2c_addr'] = i2c_addr
                sensor_data['slave'] = sink
            elif sensor_type == 'custom-chip':
                _attach_custom_chip_sensor(gpio, s, sensor_data)
            _sensors[gpio] = sensor_data
    _sensors_ready.set()
    _log(f'I2C targets registered: {_i2c_table.addresses()}')

    # Now that the initial components are registered, build the SPI bus table
    # and tell QEMU whether to forward CS toggles (only devices that watch
    # them need them). The tab's own half of the table comes with the config
    # rather than in a command afterwards, and it is applied BEFORE the boot is
    # announced: the guest can clock its first byte the moment anything thinks
    # the board is up (project board-buses-2026-09, F4).
    _apply_spi_bus_map((cfg.get('bus_map') or {}).get('spi') or [])
    # And which I2C controller each target the tab placed is on (F5).
    _i2c_table.apply_map((cfg.get('bus_map') or {}).get('i2c'))
    # And which UART each endpoint's legs are wired to (F6).
    _uart_table.apply_map((cfg.get('bus_map') or {}).get('uart'))
    # And the module pulls, so a pad the guest reads before it ever drives it
    # (a released line from reset) already reads its resistor.
    _apply_pull_map((cfg.get('bus_map') or {}).get('pulls'))
    _emit({'type': 'system', 'event': 'booted'})
    _log(f'QEMU started: machine={machine} firmware={firmware_path}')
    _log(f'QEMU args: {[a.decode() for a in args_list]}')

    # ── 6.5 Custom-chip timer thread ──────────────────────────────────────────
    # Wakes on each chip's next_timer_deadline. Acquires the QEMU IO-thread lock
    # before firing callbacks because vx_pin_write inside a timer would touch
    # picsimlab_set_pin which requires the lock.
    def _chip_now_ns() -> int:
        """The timeline the chips' deadlines are on: the guest's clock when
        libqemu exposes it (what the runtimes were given), host time since
        the worker started otherwise."""
        if _guest_clock_ns is not None:
            return _guest_clock_ns()
        return time.monotonic_ns() - _t0_ref[0]

    # The guest clock does not run at the host's pace (it stops while the VM
    # is paused, and -icount runs it slower or faster): a wait is a bounded
    # nap, re-checked against the guest, so a deadline is never overshot by
    # more than this and never fired early (fire_due_timers reads the clock).
    _CHIP_TIMER_NAP_MAX_S = 0.020

    def _chip_timer_thread() -> None:
        while not _stopped.is_set():
            # Find the soonest deadline across all chips with active timers.
            soonest_ns: int | None = None
            for rt in list(_chip_timer_runtimes):
                d = rt.next_timer_deadline()
                if d is not None and (soonest_ns is None or d < soonest_ns):
                    soonest_ns = d
            if soonest_ns is None:
                # No active timers — sleep a bit and re-check.
                _stopped.wait(0.050)
                continue
            now_ns = _chip_now_ns()
            wait_ns = max(0, soonest_ns - now_ns)
            if wait_ns > 0:
                _stopped.wait(min(wait_ns / 1e9, _CHIP_TIMER_NAP_MAX_S))
                if _stopped.is_set():
                    break
                if _chip_now_ns() < soonest_ns:
                    continue
            # Only what is due now fires, and with nothing due the lock is
            # not taken: a deadline can move while the thread naps (an INT
            # pad the bus already moved, a pulse the thread woke too late
            # for), and every take stalls the vCPU.
            now_ns = _chip_now_ns()
            due = []
            for rt in list(_chip_timer_runtimes):
                d = rt.next_timer_deadline()
                if d is not None and d <= now_ns:
                    due.append(rt)
            if not due:
                continue
            # Fire under the IO-thread lock so any pin_write the timer triggers is safe.
            if _lock_iothread:
                _lock_iothread(b'esp32_worker.py:chip_timer', 0)
            try:
                for rt in due:
                    try:
                        rt.fire_due_timers()
                    except Exception as e:
                        _log(f'[custom-chip timer] error: {e!r}')
            finally:
                if _unlock_iothread:
                    _unlock_iothread()

    _t0_ref = [time.monotonic_ns()]   # used so the timer thread can compute "now"
    _timer_t = threading.Thread(target=_chip_timer_thread, daemon=True, name='chip-timer')
    _timer_t.start()

    # ── 7. LEDC polling thread (100 ms interval) ──────────────────────────────

    def _ledc_poll_thread() -> None:
        # Track last-emitted duty to avoid flooding identical updates
        _last_duty = [0.0] * 16
        while not _stopped.wait(0.1):
            try:
                ptr = lib.qemu_picsimlab_get_internals(6)  # LEDC_CHANNEL_DUTY
                if ptr is None or ptr == 0:
                    continue
                arr = (ctypes.c_float * 16).from_address(ptr)
                # Reconcile the GPIO Matrix mirror first; any routing
                # changes since the last poll are emitted as
                # `gpio_routing` events so frontend's SignalRouter is
                # in sync before duty updates land.
                _refresh_signal_routing()
                # Reconcile internal pull-up/down config (INPUT_PULLUP etc.)
                # so the frontend's netlist can add the matching resistor.
                _refresh_pin_pulls()
                for ch in range(16):
                    duty_pct = float(arr[ch])
                    if abs(duty_pct - _last_duty[ch]) < 0.01:
                        continue
                    _last_duty[ch] = duty_pct
                    if duty_pct > 0:
                        # esp32_ledc.c divides the duty by 2^N - 1 where the
                        # chip divides by 2^N, so full on (ledcWrite of the top
                        # value, which arduino-esp32 writes as 2^N) reads
                        # 100.39 % at 8 bits, and the circuit stamped 3.313 V
                        # on a 3.3 V pin (velxio/velxio-prod#174). No duty is
                        # above 100 %.
                        rounded = round(min(duty_pct, 100.0), 2)
                        _emit({'type': 'ledc_duty',
                               'channel': ch,
                               'duty_pct': rounded})
            except Exception:
                pass

    threading.Thread(target=_ledc_poll_thread, daemon=True, name='ledc-poll').start()

    # ── 8. Command loop (main thread reads original stdin pipe) ───────────────

    for raw_line in os.fdopen(_orig_stdin_fd, 'r'):
        raw_line = raw_line.strip()
        if not raw_line:
            continue
        try:
            cmd = json.loads(raw_line)
        except Exception:
            continue

        c = cmd.get('cmd', '')

        if c == 'set_pin':
            # Identity pinmap: slot = gpio_num + 1
            # Keypad wires are driven synchronously by the keypad model; a
            # stale async gpio_in from the browser must not clobber them.
            #
            # Must hold the QEMU IO-thread lock, same as uart_send below: with
            # attachInterrupt() armed on this pin, the injected edge raises the
            # GPIO interrupt into the guest CPU from THIS thread, and QEMU
            # aborts the whole process on it — `tcg_handle_interrupt: assertion
            # failed: (bql_locked())`, issue #273. A pin without an armed
            # interrupt never walked that path, which is why every ordinary
            # button and sensor worked while a rotary encoder ISR died on the
            # first real edge.
            if int(cmd['pin']) not in _keypad_by_gpio:
                if _lock_iothread:
                    _lock_iothread(b'esp32_worker.py:set_pin', 0)
                try:
                    lib.qemu_picsimlab_set_pin(int(cmd['pin']) + 1, int(cmd['value']))
                    # A strong drive: it beats a module pull until the guest
                    # takes the pad as an output.
                    _pads.inject(int(cmd['pin']), int(cmd['value']))
                finally:
                    if _unlock_iothread:
                        _unlock_iothread()

        elif c == 'chip_net':
            # A chip on another board drove a net this board's chips share.
            # Same lock discipline as set_pin: the fan-out runs the receiving
            # chip's vx_pin_watch callback, which may call vx_pin_write and so
            # re-enter QEMU from this thread.
            bus = _chip_net_bus[0]
            if bus is not None:
                _t_wait = time.monotonic_ns()
                if _lock_iothread:
                    _lock_iothread(b'esp32_worker.py:chip_net', 0)
                _note_chip_net_lock_wait(time.monotonic_ns() - _t_wait)
                try:
                    ts_ns = int(cmd.get('ts', 0))
                    _note_chip_net_latency(ts_ns)
                    bus.apply_remote(str(cmd.get('net', '')),
                                     int(cmd.get('level', 0)), ts_ns)
                except Exception as e:
                    _log(f'[custom-chip chip_net] error: {e!r}')
                finally:
                    if _unlock_iothread:
                        _unlock_iothread()

        elif c == 'set_adc':
            # The tab sends the solved pad voltage with its fraction (a pot
            # at 512 of 1023 is 1651.6 mV). Cutting it to whole millivolts
            # first skipped a 12-bit step (0.806 mV) every few millivolts,
            # so 795 of the 4096 codes never came out (velxio/velxio-prod#171).
            # A value that is no number is dropped: an exception here would
            # end the command loop and with it the run.
            try:
                mv = float(cmd['millivolts'])
                ch = int(cmd['channel'])
            except (KeyError, TypeError, ValueError):
                continue
            if not math.isfinite(mv):
                continue
            # The nearest 12-bit step of the 0-3300 mV scale libqemu takes,
            # not the one below: int() read every voltage up to a step
            # (0.806 mV) low, which libqemu's curve turns into 0.6 code low at
            # 12 dB and about 2 at 0 dB (velxio/velxio-prod#171).
            raw_v = math.floor(mv * 4095 / 3300 + 0.5)
            clamped = max(0, min(4095, raw_v))
            lib.qemu_picsimlab_set_apin(ch, clamped)

        elif c == 'set_adc_raw':
            lib.qemu_picsimlab_set_apin(int(cmd['channel']),
                                        max(0, min(4095, int(cmd['raw']))))

        elif c == 'set_adc_waveform':
            # Push a periodic 12-bit waveform LUT to QEMU so the SAR ADC
            # peripheral can interpolate against its virtual clock on every
            # MMIO read. Matches the per-read fidelity of AVR/RP2040.
            #
            # libqemu-xtensa must export `qemu_picsimlab_set_apin_waveform`;
            # if not (older binary), silently downgrade to a single-sample
            # `set_apin` so circuits with waveforms still produce *something*.
            try:
                ch = int(cmd['channel'])
                b64 = cmd.get('samples_u12_b64', '') or ''
                period_ns = int(cmd.get('period_ns', 0))
                if b64 and period_ns > 0 and hasattr(lib, 'qemu_picsimlab_set_apin_waveform'):
                    raw = base64.b64decode(b64)
                    # Samples are little-endian uint16. Allocate a C buffer and
                    # hand QEMU a pointer; the waveform setter copies the data
                    # internally.
                    n = len(raw) // 2
                    if n > 0:
                        arr_type = ctypes.c_uint16 * n
                        arr = arr_type.from_buffer_copy(raw[:n * 2])
                        lib.qemu_picsimlab_set_apin_waveform(
                            ch,
                            arr,
                            ctypes.c_int(n),
                            ctypes.c_uint64(period_ns),
                        )
                else:
                    # Clear waveform: fall back to last-known DC value (no-op if
                    # the API isn't available — QEMU just keeps whatever was
                    # last written via `set_apin`).
                    if hasattr(lib, 'qemu_picsimlab_set_apin_waveform'):
                        lib.qemu_picsimlab_set_apin_waveform(
                            ch, None, ctypes.c_int(0), ctypes.c_uint64(0)
                        )
            except Exception as err:
                # Never let an ADC-waveform failure kill the worker — log to
                # stderr and keep the guest running with its last DC sample.
                print(f'[esp32_worker] set_adc_waveform failed: {err}',
                      file=sys.stderr, flush=True)

        elif c == 'uart_send':
            data = base64.b64decode(cmd['data'])
            buf  = (ctypes.c_uint8 * len(data))(*data)
            # Must hold the QEMU IO-thread lock: uart_receive injects a UART-RX
            # interrupt into the guest CPU and QEMU asserts the lock is held.
            if _lock_iothread:
                _lock_iothread(b'esp32_worker.py', 0)
            try:
                lib.qemu_picsimlab_uart_receive(
                    int(cmd.get('uart', 0)), buf, len(data)
                )
            finally:
                if _unlock_iothread:
                    _unlock_iothread()

        elif c == 'set_i2c_response':
            _i2c_responses[int(cmd['addr'])] = int(cmd['response']) & 0xFF

        elif c == 'bus_map':
            # The tab's view of who is on this board's SPI bus and what each
            # one's chip select is, with the portable model of every responder
            # it wants hosted here (project board-buses-2026-09, F4). It
            # replaced set_spi_response, which answered a byte the guest had
            # already clocked.
            # A map that carries only the I2C half (F5: an I2C membership
            # change) leaves the SPI table, models and all, as it is.
            if 'spi' in cmd:
                _apply_spi_bus_map(cmd.get('spi') or [])
            # Same transport for I2C (F5): which controller each target the
            # fabric placed is on. A map with no `i2c` key leaves it as it was.
            _i2c_table.apply_map(cmd.get('i2c'))
            # And for UART (F6): the controllers each endpoint's legs reach,
            # or that it reaches none. No `uart` key leaves it as it was.
            _uart_table.apply_map(cmd.get('uart'))
            # And the module pulls on the board pins. No `pulls` key leaves
            # them as they were.
            if 'pulls' in cmd:
                _apply_pull_map(cmd.get('pulls') or [])

        elif c == 'bus_attrs':
            # Live inputs of one responder the map put here, between two maps.
            _apply_spi_bus_attrs(str(cmd.get('owner') or ''), cmd.get('attrs'))

        elif c == 'sensor_attach':
            gpio = int(cmd['pin'])
            sensor_type = cmd.get('sensor_type', '')
            refuse_unmodelled_line_sensor(cmd)
            with _sensors_lock:
                # The record replaces whatever was on this pin; an I2C target
                # it registered goes with it, whatever the new one is.
                _i2c_table.remove(('sensor', gpio))
                sensor_data: dict = {
                    'type': sensor_type,
                    **{k: v for k, v in cmd.items()
                       if k not in ('cmd', 'pin', 'sensor_type')},
                    'saw_low': False,
                    'responding': False,
                }
                if sensor_type == 'matrix-keypad':
                    _keypad_install(gpio, sensor_data)
                elif sensor_type == 'ir-nec':
                    # A demodulator's output idles HIGH and the host owns it:
                    # nothing on the canvas or in the guest may drive this pad.
                    # Seeded here rather than on the first frame, because a
                    # decoder samples the line from the moment it starts and a
                    # pad left at 0 reads as a transmission that never ends.
                    try:
                        lib.qemu_picsimlab_set_pin(gpio + 1, 1)
                    except Exception:
                        pass
                elif sensor_type == 'mpu6050':
                    i2c_addr = _MPU6050Slave.address_of(cmd)
                    slave = _mpu6050_slave(cmd, now_ns=_guest_clock_ns)
                    _i2c_add(gpio, cmd, slave, i2c_addr)
                    _mpu_int_attach(sensor_data, slave, cmd)
                    sensor_data['i2c_addr'] = i2c_addr
                    sensor_data['slave'] = slave
                elif sensor_type == 'bmp280':
                    i2c_addr = int(cmd.get('addr', 0x76))
                    # A part attached while the board runs starts from its
                    # record too. It started from the twin's own values and
                    # took the panel's at the first slider move.
                    slave = _bmp280_slave(cmd)
                    _i2c_add(gpio, cmd, slave, i2c_addr)
                    sensor_data['i2c_addr'] = i2c_addr
                    sensor_data['slave'] = slave
                elif sensor_type in ('ds1307', 'ds3231'):
                    i2c_addr = int(cmd.get('addr', 0x68))
                    slave = _rtc_slave(sensor_type, cmd, _firmware_build_times)
                    _i2c_add(gpio, cmd, slave, i2c_addr)
                    sensor_data['i2c_addr'] = i2c_addr
                    sensor_data['slave'] = slave
                elif sensor_type == 'custom-chip':
                    _attach_custom_chip_sensor(gpio, cmd, sensor_data)
                elif sensor_type in ('ssd1306', 'pcf8574', 'i2c-write-sink'):
                    sink = _I2CWriteSink.from_record(sensor_type, cmd, _emit)
                    i2c_addr = sink.addr
                    _i2c_add(gpio, cmd, sink, i2c_addr)
                    sensor_data['i2c_addr'] = i2c_addr
                    sensor_data['slave'] = sink
                _sensors[gpio] = sensor_data
            _log(f'Sensor {sensor_type} attached on GPIO {gpio}')

        elif c == 'sensor_update':
            gpio = int(cmd['pin'])
            # Frames to arm once the lock is back off. `_sensors_lock` is a
            # plain Lock and `_ir_arm` takes it itself, so arming from inside
            # the block below would deadlock the command thread on the first
            # button press.
            _ir_pending: list = []
            # Held keys to put on a keypad once the lock is back off. The
            # QEMU thread asks for `_sensors_lock` from inside
            # `_on_pin_change`, where it already holds the IO-thread lock, so
            # taking the IO-thread lock here with `_sensors_lock` held is the
            # two locks in the opposite order: a key that changed in the
            # middle of a scan froze the board for good (issue #513).
            _keypad_pending = None
            with _sensors_lock:
                sensor = _sensors.get(gpio)
                if sensor:
                    for k, v in cmd.items():
                        if k not in ('cmd', 'pin'):
                            sensor[k] = v
                    stype = sensor.get('type')
                    slave = sensor.get('slave')
                    if stype == 'ir-nec':
                        # A trigger key's VALUE CHANGING is the transmission,
                        # whatever the new value is. It has to be a change and
                        # not a presence: the frontend's hosted path merges the
                        # whole record into every update, so the key is present
                        # on every slider tick and a model that fired on
                        # presence would transmit once per tick.
                        fired = False
                        for _k in ('seq', 'send'):
                            if _k not in cmd:
                                continue
                            if cmd[_k] != sensor.get('_ir_seen_' + _k):
                                fired = True
                            sensor['_ir_seen_' + _k] = cmd[_k]
                        if fired:
                            _ir_pending.append((gpio, _ir_pulses_for(sensor)))
                    elif stype == 'matrix-keypad':
                        kp = sensor.get('keypad')
                        if kp is not None and 'pressed' in cmd:
                            _keypad_pending = (kp, cmd.get('pressed'))
                    elif stype == 'mpu6050' and slave is not None:
                        # Only what this update names: a value it leaves out
                        # stays where the record or an earlier update put it.
                        slave.update(**cmd)
                    elif stype == 'bmp280' and slave is not None:
                        # Only what this update names, as above.
                        slave.update(**cmd)
                    elif stype in ('ds1307', 'ds3231') and slave is not None:
                        # Only what this update names: the temperature the
                        # slider moved to, or the tab's clock sent again.
                        slave.update(**cmd)
                    elif stype == 'custom-chip':
                        # Live control values (chip.json `controls`) land on
                        # the chip runtime's attr store; the running WASM
                        # re-reads them on every vx_attr_read.
                        rt = sensor.get('runtime')
                        new_attrs = cmd.get('attrs')
                        if rt is not None and isinstance(new_attrs, dict):
                            try:
                                rt.update_attrs({
                                    str(k): float(v) for k, v in new_attrs.items()
                                    if isinstance(v, (int, float))
                                })
                            except Exception as e:
                                _log(f'[custom-chip] attr update failed: {e!r}')
                        # The solve moved a wired pad (or a wire came or went):
                        # the tab sends the whole pad table again.
                        new_volts = cmd.get('pad_volts')
                        if rt is not None and isinstance(new_volts, dict):
                            try:
                                rt.update_pad_volts(new_volts)
                            except Exception as e:
                                _log(f'[custom-chip] pad_volts update failed: {e!r}')

            if _keypad_pending is not None:
                # Same rule as set_pin above: this runs on the command thread
                # and drives pins a sketch may have interrupts on. The calls
                # from QEMU callbacks (pin write/dir sync) must NOT take the
                # lock — they already hold it and the BQL is not recursive —
                # so the lock lives at the THREAD boundary, not inside
                # _keypad_apply.
                _kp, _held = _keypad_pending
                if _lock_iothread:
                    _lock_iothread(b'esp32_worker.py:keypad', 0)
                try:
                    _keypad_apply(_kp.set_held(_held))
                finally:
                    if _unlock_iothread:
                        _unlock_iothread()

            for _g, _p in _ir_pending:
                with _sensors_lock:
                    _s = _sensors.get(_g)
                if _s is not None:
                    _ir_arm(_g, _s, _p, 'canvas')

        elif c == 'sensor_detach':
            gpio = int(cmd['pin'])
            with _sensors_lock:
                sensor = _sensors.pop(gpio, None)
                if sensor and sensor.get('type') == 'matrix-keypad':
                    _keypad_uninstall(sensor)
                if sensor and sensor.get('type') == 'custom-chip':
                    _detach_custom_chip_sensor(sensor)
                _int_drv = sensor.get('int_driver') if sensor else None
                if _int_drv is not None:
                    while _int_drv in _chip_timer_runtimes:
                        _chip_timer_runtimes.remove(_int_drv)
                    _int_drv.slave.on_int_change = None
                # By identity, the record's pin: a second device at the same
                # address (the same sensor on the other controller) stays.
                _i2c_table.remove(('sensor', gpio))
            # The pads a departed chip drove go back to the guest, another
            # driver or their pull. Outside _sensors_lock: the QEMU thread
            # takes that lock while it holds the IO-thread lock.
            _owner = sensor.get('pad_owner') if sensor else None
            if _owner is not None:
                if _lock_iothread:
                    _lock_iothread(b'esp32_worker.py:chip_gone', 0)
                try:
                    _pads.chip_gone(_owner)
                finally:
                    if _unlock_iothread:
                        _unlock_iothread()
            _log(f'Sensor detached from GPIO {gpio}')

        # ── ESP32-CAM frame injection ────────────────────────────────────
        # Pushes a JPEG (or other format) into the QEMU OV2640 device's
        # frame buffer via the velxio_push_camera_frame() symbol exported
        # by the rebuilt libqemu-xtensa. Feature-detected at runtime so
        # this branch is a no-op on a stock library.
        elif c == 'camera_attach':
            _log('camera_attach received (frame source ready)')

        elif c == 'camera_frame':
            try:
                payload = base64.b64decode(cmd.get('b64', ''))
            except Exception as exc:
                _log(f'camera_frame: bad base64: {exc}')
                payload = b''
            # Throttled trace — log every 30th frame so noisy streaming
            # leaves a footprint in the lib_manager log without spamming.
            _camera_frame_count[0] += 1
            n = _camera_frame_count[0]
            if n == 1 or n % 30 == 0:
                _log(f'camera_frame #{n} received ({len(payload)} bytes payload)')
            if payload:
                _push_camera_frame(payload)

        elif c == 'camera_detach':
            _push_camera_frame(b'')   # NULL/0 detaches in the C side

        elif c == 'stop':
            _stopped.set()
            # Request a clean shutdown via the QEMU main-loop thread.
            # qemu_system_shutdown_request() is safe to call from any thread:
            # it posts an event to the main loop which then tears down block
            # devices in the correct AIO context, avoiding the
            # "blk_exp_close_all_type: in_aio_context_home_thread" assertion
            # that fires when qemu_cleanup() is called directly from here.
            if _shutdown_request:
                try:
                    _shutdown_request(3)   # SHUTDOWN_CAUSE_HOST_SIGNAL = 3
                except Exception:
                    pass
            qemu_t.join(timeout=5.0)
            # Clean up temp firmware and eFuse files
            for tmp_file in (firmware_path, efuse_path):
                if tmp_file:
                    try:
                        os.unlink(tmp_file)
                    except OSError:
                        pass
            # Drain any queued events (crash/system notifications) before the
            # hard exit — the emit writer is a daemon thread and would lose
            # the tail otherwise. The sentinel ends its loop.
            try:
                _emit_q.put_nowait(None)
                for t in threading.enumerate():
                    if t.name == 'emit-writer':
                        t.join(timeout=2.0)
            except Exception:
                pass
            os._exit(0)


if __name__ == '__main__':
    main()
