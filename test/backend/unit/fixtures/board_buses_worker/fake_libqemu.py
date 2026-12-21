"""libqemu replaced at the ctypes boundary, for test_board_buses_repro_worker.py.

The worker under test (app/services/esp32_worker.py) runs unmodified in a
child process: it reads its config from stdin, emits JSON events on stdout and
takes commands on stdin, exactly as esp32_lib_manager drives it. The only thing
swapped is what `ctypes.CDLL(lib_path)` returns: this object instead of
libqemu-xtensa. It exports the symbols the worker resolves, records the calls
the worker makes into QEMU (set_pin, uart_receive, ...), and plays the guest
from `qemu_main_loop()`, on the thread the worker starts for QEMU, by calling
the worker's registered callbacks the way the C side does:

  per-byte SPI   picsimlab_spi_event(id, mosi << 8) -> MISO   (hw/ssi/picsimlab_spi.c)
  SPI CS edge    picsimlab_spi_event(id, (((cs & 3) << 1 | level) << 8) | 0x01)
  bulk SPI       picsimlab_spi_event_batch(0, buf, len), write-only (hw/ssi/esp32_spi.c)
  GPIO output    picsimlab_write_pin(slot, level), slot = gpio + 1 on ESP32
  I2C            picsimlab_i2c_event(bus, addr, op | data << 8) -> ack / data
  GPIO matrix    qemu_picsimlab_get_internals(2) -> the pads' OUT_SEL words
  LEDC duty      qemu_picsimlab_get_internals(6) -> 16 float percentages

The test sends one JSON op per line on a control pipe (BB_CTL_IN) and reads
one JSON reply per op (BB_CTL_OUT). Symbols the real library may lack
(velxio_push_camera_frame, bql_lock_impl, ...) are left out on purpose, so the
worker takes the same fallback it takes on an older libqemu build. The guest
clock (qemu_clock_get_ns, QEMU_CLOCK_VIRTUAL) is one of those: it is exported
only when the test sets BB_FAKE_GUEST_CLOCK, and then the `clock` op moves it
(board-buses F7: the chips a worker hosts read that clock), or `clock_run`
lets it run with the host's time. The I/O-thread lock (bql_lock_impl,
bql_unlock) is exported only when the test sets BB_FAKE_BQL; it excludes
nothing, it counts the takes by the tag the worker passes (`bql` op).
"""
from __future__ import annotations

import ctypes
import json
import os
import queue
import threading
import time


class _Fn:
    """One exported symbol: callable, and accepts restype/argtypes like ctypes."""

    def __init__(self, fn):
        self._fn = fn

    def __call__(self, *args):
        return self._fn(*args)


class FakeLibQemu:
    def __init__(self, ctl_in_fd: int, ctl_out_fd: int) -> None:
        self._ctl_in = ctl_in_fd
        self._ctl_out = ctl_out_fd
        self._cbs = None
        self._shutdown = threading.Event()
        self._calls: list[list] = []
        self._calls_cv = threading.Condition()

        self.qemu_picsimlab_register_callbacks = _Fn(self._register)
        # The command line the worker hands qemu_init (op 'argv').
        self._argv: list[str] = []
        self.qemu_init = _Fn(self._init)
        self.qemu_main_loop = _Fn(self._guest_loop)
        self.qemu_system_shutdown_request = _Fn(lambda _cause: self._shutdown.set())
        # The GPIO matrix's output selects (QEMU_INTERNAL index 2), one word per
        # pad. None until a test routes a signal (op 'matrix'): until then the
        # worker reads what an older libqemu gives it, a null pointer.
        self._out_sel = None
        # The LEDC channels' duty in percent, as esp32_ledc.c keeps it as
        # floats (QEMU_INTERNAL index 6). None until a test sets one (op
        # 'ledc'): until then the worker's LEDC poll reads a null pointer.
        self._ledc_duty = None
        self.qemu_picsimlab_get_internals = _Fn(self._internals)
        self.qemu_picsimlab_set_pin = _Fn(lambda slot, v: self._record('set_pin', slot, v))
        self.qemu_picsimlab_set_apin = _Fn(lambda ch, v: self._record('set_apin', ch, v))
        self.qemu_picsimlab_enable_spi_cs_events = _Fn(
            lambda on: self._record('spi_cs_events', on))
        self.qemu_picsimlab_uart_receive = _Fn(
            lambda uart, buf, n: self._record('uart_receive', uart, list(bytes(buf[:n]))))
        # The guest's virtual clock, in ns, moved by the `clock` op. Only a
        # test that asks for it sees the symbol at all.
        self._clock_ns = 0
        # While the clock runs: the host's monotonic time it started at.
        self._clock_run_from = None
        if os.environ.get('BB_FAKE_GUEST_CLOCK'):
            self.qemu_clock_get_ns = _Fn(lambda _kind: self._guest_ns())
        self._bql_takes: dict[str, int] = {}
        if os.environ.get('BB_FAKE_BQL'):
            self.bql_lock_impl = _Fn(self._bql_lock)
            self.bql_unlock = _Fn(lambda: None)

    def _guest_ns(self) -> int:
        start = self._clock_run_from
        if start is None:
            return self._clock_ns
        return self._clock_ns + (time.monotonic_ns() - start)

    def _bql_lock(self, tag, _line) -> None:
        name = tag.decode() if isinstance(tag, bytes) else str(tag)
        with self._calls_cv:
            self._bql_takes[name] = self._bql_takes.get(name, 0) + 1

    # ── what the worker calls into QEMU ─────────────────────────────────────
    def _init(self, argc, argv, _envp) -> int:
        self._argv = [argv[i].decode() if isinstance(argv[i], bytes) else str(argv[i])
                      for i in range(int(argc))]
        return 0

    def _register(self, ref) -> None:
        # ctypes.byref(struct) keeps the struct it points at in `_obj`.
        self._cbs = ref._obj

    def _record(self, name: str, *args) -> None:
        with self._calls_cv:
            self._calls.append([name, *[int(a) if isinstance(a, int) else a for a in args]])
            self._calls_cv.notify_all()

    def _internals(self, idx: int) -> int:
        if idx == 2 and self._out_sel is not None:
            return ctypes.addressof(self._out_sel)
        if idx == 6 and self._ledc_duty is not None:
            return ctypes.addressof(self._ledc_duty)
        return 0

    # ── the guest ───────────────────────────────────────────────────────────
    def _guest_loop(self) -> None:
        lines: queue.Queue = queue.Queue()

        def _reader() -> None:
            with os.fdopen(self._ctl_in, 'r') as f:
                for line in f:
                    lines.put(line)
            lines.put(None)

        threading.Thread(target=_reader, daemon=True, name='fake-guest-ctl').start()
        out = os.fdopen(self._ctl_out, 'w', buffering=1)
        while not self._shutdown.is_set():
            try:
                line = lines.get(timeout=0.02)
            except queue.Empty:
                continue
            if line is None:
                break
            op = json.loads(line)
            try:
                reply = self._run(op)
            except Exception as exc:  # noqa: BLE001 - reported to the test
                reply = {'error': repr(exc)}
            out.write(json.dumps(reply) + '\n')
            out.flush()

    def _run(self, op: dict) -> dict:
        cbs = self._cbs
        kind = op['op']
        if kind == 'pin':
            cbs.picsimlab_write_pin(int(op['slot']), int(op['value']))
            return {}
        if kind == 'dir':
            # A pad's direction: 1 output, 0 input (pinMode), as esp32_gpio.c
            # reports it through picsimlab_dir_pin.
            cbs.picsimlab_dir_pin(int(op['slot']), int(op['value']))
            return {}
        if kind == 'spi':
            bus = int(op.get('bus', 0))
            return {'miso': [int(cbs.picsimlab_spi_event(bus, (b & 0xFF) << 8))
                             for b in op['bytes']]}
        if kind == 'cs':
            ev = ((((int(op['cs']) & 3) << 1) | (int(op['level']) & 1)) << 8) | 0x01
            cbs.picsimlab_spi_event(int(op.get('bus', 0)), ev)
            return {}
        if kind == 'batch':
            data = [b & 0xFF for b in op['bytes']]
            buf = (ctypes.c_uint8 * len(data))(*data)
            cbs.picsimlab_spi_event_batch(int(op.get('bus', 0)), buf, len(data))
            return {}
        if kind == 'uart':
            # One byte the guest's UART `uart` shifted out, as
            # picsimlab_uart_tx_event reports it (F6: chips hear it here).
            cbs.picsimlab_uart_tx_event(int(op['uart']), int(op['byte']) & 0xFF)
            return {}
        if kind == 'i2c':
            bus, addr = int(op['bus']), int(op['addr'])
            return {'ret': [int(cbs.picsimlab_i2c_event(bus, addr, int(ev)))
                            for ev in op['events']]}
        if kind == 'matrix':
            # GPIO_FUNCn_OUT_SEL: {gpio: signal}; every other pad is a plain
            # GPIO output (signal 256), as after reset.
            if self._out_sel is None:
                self._out_sel = (ctypes.c_uint32 * 64)(*([256] * 64))
            for gpio, sig in op['out_sel'].items():
                self._out_sel[int(gpio)] = int(sig)
            return {}
        if kind == 'ledc':
            # An LEDC channel's duty as the fork computes it, a float percent
            # (esp32_ledc.c divides by 2^N - 1, so full on reads 100.39 at
            # 8 bits). The worker's 100 ms poll reads it from here.
            if self._ledc_duty is None:
                self._ledc_duty = (ctypes.c_float * 16)()
            self._ledc_duty[int(op['channel'])] = float(op['duty'])
            return {}
        if kind == 'clock':
            # QEMU_CLOCK_VIRTUAL reaches `ns`, as -icount or the host's time
            # would move it; the worker's chip timer thread reads it on its
            # own, so the reply needs no wait.
            self._clock_run_from = None
            self._clock_ns = int(op['ns'])
            return {}
        if kind == 'clock_run':
            # The guest runs at the host's pace from where its clock stands,
            # until the next `clock` op stops it.
            self._clock_ns = self._guest_ns()
            self._clock_run_from = time.monotonic_ns()
            return {'ns': self._clock_ns}
        if kind == 'bql':
            with self._calls_cv:
                return {'takes': dict(self._bql_takes)}
        if kind == 'wait':
            want = op['call']
            with self._calls_cv:
                ok = self._calls_cv.wait_for(lambda: want in self._calls,
                                             timeout=float(op.get('timeout', 5.0)))
            return {'ok': bool(ok)}
        if kind == 'argv':
            return {'argv': list(self._argv)}
        if kind == 'calls':
            with self._calls_cv:
                return {'calls': list(self._calls)}
        raise ValueError(f'unknown guest op {kind!r}')


class _AppNotImportable:
    """A finder that refuses `app` and every `app.*`: the worker as production
    runs it, where they cannot be imported (child_main)."""

    @staticmethod
    def find_spec(name, path=None, target=None):
        if name == 'app' or name.startswith('app.'):
            raise ModuleNotFoundError(f'No module named {name!r}', name=name)
        return None


def child_main(worker_path: str, backend_dir: str, app_importable: bool = True) -> None:
    """Entry point of the worker child: install the fake, then run the worker.

    With `app_importable` the backend's folder is on sys.path, so the worker's
    `from app.services ...` imports work. Production starts the worker as a
    script with no PYTHONPATH (esp32_lib_manager.py): only the script's own
    folder is on sys.path, `app` cannot be imported, and every such import
    takes its fallback, which loads the sibling module from its file. False
    runs it that way."""
    import importlib.util
    import sys

    if app_importable:
        sys.path.insert(0, backend_dir)
    else:
        sys.path.insert(0, os.path.dirname(os.path.abspath(worker_path)))
        sys.meta_path.insert(0, _AppNotImportable())
    fake = FakeLibQemu(int(os.environ['BB_CTL_IN']), int(os.environ['BB_CTL_OUT']))
    ctypes.CDLL = lambda *_a, **_k: fake  # type: ignore[assignment]
    spec = importlib.util.spec_from_file_location('worker_under_test', worker_path)
    mod = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
    spec.loader.exec_module(mod)  # type: ignore[union-attr]
    mod.main()
