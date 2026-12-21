"""
A compiled chip names the SDK it was built against.

The browser keeps a chip's compiled module and reuses it while the chip's
source is unchanged (chipFiles.ts ensureChipWasm). The source is not all a
module is made of: velxio-chip.h, whatever the image ships beside it (a
compatibility header), the wasi-sdk and the compile flags shape it too, and a
project saved before one of them changed kept running the module the old one
built. sdk_version() hashes them; the status route and every compile report
it, and the browser compiles a stored chip again when the server's differs.

Run from the repo root:
    python -m pytest test/backend/unit/test_chip_sdk_version.py -v
"""

import asyncio
import base64
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent.parent.parent / 'backend'))

from app.api.routes.compile_chip import ChipCompileResponse
from app.services import chip_compile
from app.services.chip_compile import COMPILE_FLAGS, ChipCompileService, sdk_version


def make_sdk(root: Path) -> Path:
    sdk = root / 'sdk'
    (sdk / 'hdl').mkdir(parents=True)
    (sdk / 'velxio-chip.h').write_bytes(b'/* api */\nint vx_pin_read(int);\n')
    (sdk / 'hdl' / 'model.h').write_bytes(b'/* model */\n')
    return sdk


def make_wasi(root: Path, version: bytes = b'22.0\nllvm-version: 18.1.2\n') -> Path:
    wasi = root / 'wasi-sdk'
    wasi.mkdir()
    (wasi / 'VERSION').write_bytes(version)
    return wasi


def test_a_version_is_a_short_hex_string_and_the_same_each_time(tmp_path):
    sdk, wasi = make_sdk(tmp_path), make_wasi(tmp_path)
    v = sdk_version(sdk, wasi)
    assert isinstance(v, str) and len(v) == 16 and int(v, 16) >= 0
    assert sdk_version(sdk, wasi) == v


def test_one_changed_byte_in_a_header_changes_it(tmp_path):
    sdk, wasi = make_sdk(tmp_path), make_wasi(tmp_path)
    before = sdk_version(sdk, wasi)
    (sdk / 'velxio-chip.h').write_bytes(b'/* api */\nint vx_pin_read(int );\n')
    assert sdk_version(sdk, wasi) != before


def test_a_file_beside_the_header_counts_even_in_a_subfolder(tmp_path):
    sdk, wasi = make_sdk(tmp_path), make_wasi(tmp_path)
    before = sdk_version(sdk, wasi)
    (sdk / 'hdl' / 'model.h').write_bytes(b'/* model v2 */\n')
    changed = sdk_version(sdk, wasi)
    assert changed != before
    (sdk / 'wokwi-compat.h').write_bytes(b'/* compat */\n')
    assert sdk_version(sdk, wasi) not in (before, changed)


def test_renaming_a_file_changes_it(tmp_path):
    # The same bytes under another name are another SDK: an #include names
    # the file, not its contents.
    sdk, wasi = make_sdk(tmp_path), make_wasi(tmp_path)
    before = sdk_version(sdk, wasi)
    (sdk / 'hdl' / 'model.h').rename(sdk / 'hdl' / 'model2.h')
    assert sdk_version(sdk, wasi) != before


def test_hidden_files_and_bytecode_caches_do_not_count(tmp_path):
    sdk, wasi = make_sdk(tmp_path), make_wasi(tmp_path)
    before = sdk_version(sdk, wasi)
    (sdk / '.DS_Store').write_bytes(b'junk')
    (sdk / '.git').mkdir()
    (sdk / '.git' / 'HEAD').write_bytes(b'ref: x')
    (sdk / '__pycache__').mkdir()
    (sdk / '__pycache__' / 'x.pyc').write_bytes(b'\0')
    assert sdk_version(sdk, wasi) == before


def test_another_wasi_sdk_changes_it(tmp_path):
    sdk = make_sdk(tmp_path)
    v22 = sdk_version(sdk, make_wasi(tmp_path))
    (tmp_path / 'wasi-sdk' / 'VERSION').write_bytes(b'32.0\nllvm-version: 22.1.0\n')
    assert sdk_version(sdk, tmp_path / 'wasi-sdk') != v22


def test_without_a_wasi_sdk_the_headers_and_flags_still_give_a_version(tmp_path):
    sdk = make_sdk(tmp_path)
    v = sdk_version(sdk, None)
    assert v is not None and v != sdk_version(sdk, make_wasi(tmp_path))
    assert sdk_version(sdk, tmp_path / 'no-such-wasi') == v


def test_other_flags_change_it(tmp_path, monkeypatch):
    sdk, wasi = make_sdk(tmp_path), make_wasi(tmp_path)
    before = sdk_version(sdk, wasi)
    monkeypatch.setattr(chip_compile, 'COMPILE_FLAGS', COMPILE_FLAGS[:-1] + ('-O3',))
    assert chip_compile.sdk_version(sdk, wasi) != before


def test_a_new_rule_in_the_module_check_changes_it(tmp_path, monkeypatch):
    # A module built before the compile refused it is compiled again, and
    # refused with the rule's sentence (chip_module_check.MODULE_CHECK_VERSION).
    sdk = make_sdk(tmp_path)
    before = sdk_version(sdk, None)
    monkeypatch.setattr(chip_compile, 'MODULE_CHECK_VERSION', chip_compile.MODULE_CHECK_VERSION + 1)
    assert sdk_version(sdk, None) != before


def test_no_sdk_folder_has_no_version(tmp_path):
    assert sdk_version(None, None) is None
    assert sdk_version(tmp_path / 'missing', make_wasi(tmp_path)) is None


def test_the_repos_own_sdk_has_one_and_status_reports_it():
    svc = ChipCompileService()
    if svc.sdk_include is None:
        pytest.skip('no SDK folder next to the backend')
    assert svc.sdk_version == sdk_version(svc.sdk_include, svc.wasi_sdk)
    assert svc.status()['sdk_version'] == svc.sdk_version
    assert len(svc.sdk_version) == 16


# The smallest chip the compile's module check accepts: one function,
# exported as chip_setup, that does nothing.
MINIMAL_CHIP = bytes.fromhex(
    '0061736d01000000'                      # magic, version
    '010401600000'                          # type: () -> ()
    '03020100'                              # one function of that type
    '070e010a636869705f73657475700000'      # export "chip_setup" = function 0
    '0a040102000b'                          # its body: no locals, end
)


def service_on(tmp_path) -> ChipCompileService:
    svc = ChipCompileService()
    svc.wasi_sdk = make_wasi(tmp_path)
    svc.sdk_include = make_sdk(tmp_path)
    svc.available = True
    svc.sdk_version = sdk_version(svc.sdk_include, svc.wasi_sdk)
    return svc


def test_a_successful_compile_reports_the_version_and_uses_the_hashed_flags(tmp_path, monkeypatch):
    svc = service_on(tmp_path)
    seen = {}

    def fake_run(cmd, **kw):
        seen['cmd'] = cmd
        Path(cmd[cmd.index('-o') + 1]).write_bytes(MINIMAL_CHIP)
        return subprocess.CompletedProcess(cmd, 0, stdout='', stderr='')

    monkeypatch.setattr(chip_compile.subprocess, 'run', fake_run)
    r = asyncio.run(svc.compile('void chip_setup(void) {}\n'))
    assert r['success'] is True
    assert base64.b64decode(r['wasm_base64']) == MINIMAL_CHIP
    assert r['sdk_version'] == svc.sdk_version
    # The flags the hash covers are the flags clang gets, in order.
    cmd = seen['cmd']
    assert cmd[1:1 + len(COMPILE_FLAGS)] == list(COMPILE_FLAGS)


def test_a_failed_compile_reports_the_version_too(tmp_path, monkeypatch):
    svc = service_on(tmp_path)
    monkeypatch.setattr(
        chip_compile.subprocess, 'run',
        lambda cmd, **kw: subprocess.CompletedProcess(cmd, 1, stdout='', stderr='chip.c:1: error: x'),
    )
    r = asyncio.run(svc.compile('nope'))
    assert r['success'] is False and r['sdk_version'] == svc.sdk_version


def test_a_compile_with_no_toolchain_reports_the_version(tmp_path):
    svc = ChipCompileService()
    svc.available = False
    svc.sdk_version = 'abcdef0123456789'
    r = asyncio.run(svc.compile('void chip_setup(void) {}\n'))
    assert r['success'] is False and r['sdk_version'] == 'abcdef0123456789'


def test_the_route_returns_the_version():
    body = ChipCompileResponse(success=True, wasm_base64='AA==', byte_size=1, sdk_version='0123456789abcdef')
    assert body.model_dump()['sdk_version'] == '0123456789abcdef'
    assert ChipCompileResponse(success=False).sdk_version is None
