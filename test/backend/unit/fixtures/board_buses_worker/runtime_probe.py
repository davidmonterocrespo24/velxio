"""The chip runtime as a QEMU worker loads it, for test_chip_worker_start_sentences.py.

The repro rig runs this file in the worker's place (Worker(script=...)): the
same child, started the same way, so with app_importable=False `app` cannot
be imported here, as in production (fake_libqemu.child_main). It loads
wasm_chip_runtime from its file as esp32_worker's chip attach does, twice
(that fallback runs for every chip), starts each chip of the config's
`sensors` on it, and says on stdout, as one `probe` event:

  errors            {component_id: [exception type, text]} for each chip that
                    did not start, None for one that did;
  check_file        the file the runtime's chip_module_check was loaded from;
  check_registered  whether that module is sys.modules['chip_module_check'];
  check_loaded_once whether the second copy of the runtime has the same one;
  app_modules       every `app` or `app.*` module this child has.

Then it waits for the rig's stop, as the worker does.
"""
from __future__ import annotations

import base64
import importlib.util
import json
import sys
from pathlib import Path

SERVICES = Path(__file__).resolve().parents[5] / 'backend' / 'app' / 'services'


def _runtime():
    """wasm_chip_runtime from its file, as esp32_worker's chip attach loads it."""
    spec = importlib.util.spec_from_file_location(
        'wasm_chip_runtime', SERVICES / 'wasm_chip_runtime.py')
    module = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
    spec.loader.exec_module(module)  # type: ignore[union-attr]
    return module


def _start(runtime, record: dict):
    """What a chip that does not start is told, or None."""
    try:
        chip = runtime.WasmChipRuntime(base64.b64decode(record['wasm_b64']),
                                       record.get('attrs') or {}, None)
        chip.run_chip_setup()
    except Exception as e:  # noqa: BLE001 - what the chip is told is the result
        return [type(e).__name__, str(e)]
    return None


def main() -> None:
    cfg = json.loads(sys.stdin.readline())
    first = _runtime()
    again = _runtime()
    check = getattr(first, '_chip_module_check', None)
    probe = {
        'type': 'probe',
        'errors': {r['component_id']: _start(again, r) for r in cfg.get('sensors', [])},
        'check_file': getattr(check, '__file__', None),
        'check_registered': check is not None and sys.modules.get('chip_module_check') is check,
        'check_loaded_once': check is not None and getattr(again, '_chip_module_check', None) is check,
        'app_modules': sorted(n for n in sys.modules if n == 'app' or n.startswith('app.')),
    }
    sys.stdout.write(json.dumps(probe) + '\n')
    sys.stdout.flush()
    for line in sys.stdin:
        if json.loads(line).get('cmd') == 'stop':
            break
