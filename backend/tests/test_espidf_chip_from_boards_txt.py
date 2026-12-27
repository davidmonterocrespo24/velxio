"""The chip of a board whose FQBN does not name it comes from boards.txt.

`esp32:esp32:lolin_s3_mini` has no "esp32s3" in it, so it was built for the
classic ESP32: an image the board's S3 cannot boot.
"""

import pytest

from app.services.espidf_compiler import ESPIDFCompiler

BOARDS_TXT = """\
esp32.build.mcu=esp32
lolin_s3_mini.name=LOLIN S3 Mini
lolin_s3_mini.build.mcu=esp32s3
lolin_s3_mini.build.variant=lolin_s3_mini
lolin_s3_mini_pro.build.mcu=esp32s3
lolin32-lite.build.mcu=esp32
"""


@pytest.fixture
def compiler(tmp_path, monkeypatch):
    core = tmp_path / 'core'
    core.mkdir()
    (core / 'boards.txt').write_text(BOARDS_TXT)
    monkeypatch.setenv('ARDUINO_ESP32_V3_PATH', str(core))
    monkeypatch.setenv('ARDUINO_ESP32_PATH', str(tmp_path / 'absent'))
    return ESPIDFCompiler.__new__(ESPIDFCompiler)


@pytest.mark.parametrize(
    ('fqbn', 'target'),
    [
        ('esp32:esp32:lolin_s3_mini', 'esp32s3'),
        ('esp32:esp32:lolin_s3_mini:CDCOnBoot=cdc', 'esp32s3'),
        ('esp32:esp32:lolin32-lite', 'esp32'),
        ('esp32:esp32:esp32', 'esp32'),
        # Named by the FQBN: no boards.txt needed.
        ('esp32:esp32:XIAO_ESP32S3', 'esp32s3'),
        ('esp32:esp32:nano_nora', 'esp32s3'),
        ('esp32:esp32:esp32c3:CDCOnBoot=cdc', 'esp32c3'),
        # Unknown to the core: the default, as before.
        ('esp32:esp32:not_a_board', 'esp32'),
    ],
)
def test_idf_target(compiler, fqbn, target):
    assert compiler._idf_target(fqbn) == target


def test_no_core_installed(compiler, tmp_path, monkeypatch):
    monkeypatch.setenv('ARDUINO_ESP32_V3_PATH', str(tmp_path / 'absent'))
    assert compiler._idf_target('esp32:esp32:lolin_s3_mini') == 'esp32'
