"""Adafruit's TFT libraries build for an STM32.

Adafruit_ILI9341 and Adafruit_ST7735/ST7789 include wiring_private.h, a header
of the AVR and SAMD cores they use nothing of. STM32duino has none, so every
sketch with one of them stopped at "wiring_private.h: No such file or
directory" until 2026-12-13.
"""

import asyncio
import subprocess
from pathlib import Path

import pytest

from app.services import arduino_cli
from app.services.arduino_cli import ArduinoCLIService, add_stm32_header

TFT = "#include <Adafruit_GFX.h>\n  #  include <Adafruit_ILI9341.h>\nvoid setup() {}\nvoid loop() {}\n"


def test_the_header_is_added_and_the_log_says_so(tmp_path: Path):
    note = add_stm32_header(tmp_path, [TFT])
    assert (tmp_path / "wiring_private.h").read_text().startswith("//")
    assert note and "wiring_private.h" in note and "Arduino IDE" in note


@pytest.mark.parametrize("header", ["Adafruit_ST7735.h", "Adafruit_ST7789.h", "Adafruit_ST77xx.h"])
def test_the_sister_libraries_are_known(tmp_path: Path, header: str):
    assert add_stm32_header(tmp_path, [f'#include "{header}"\n'])


def test_a_sketch_without_a_tft_is_told_nothing(tmp_path: Path):
    # a library of the user's may still include one, so the header is there
    assert add_stm32_header(tmp_path, ["// #include <Adafruit_ILI9341.h>\n#include <Wire.h>\n"]) is None
    assert (tmp_path / "wiring_private.h").exists()


def test_the_users_own_file_stays(tmp_path: Path):
    (tmp_path / "wiring_private.h").write_text("#define MINE 1\n")
    assert add_stm32_header(tmp_path, [TFT]) is None
    assert (tmp_path / "wiring_private.h").read_text() == "#define MINE 1\n"


@pytest.mark.parametrize(
    "fqbn, added",
    [("STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8", True), ("arduino:avr:uno", False)],
)
def test_only_an_stm32_build_gets_it(monkeypatch, fqbn: str, added: bool):
    seen: dict[str, bool] = {}

    def run(cmd, **_kwargs):
        seen["header"] = (Path(cmd[-1]) / "wiring_private.h").exists()
        return subprocess.CompletedProcess(cmd, 1, stdout="the compiler", stderr="")

    service = ArduinoCLIService.__new__(ArduinoCLIService)
    service.cli_path = "arduino-cli"
    monkeypatch.setattr(arduino_cli.subprocess, "run", run)
    monkeypatch.setattr(arduino_cli, "materialize_library_scope", lambda *_a, **_k: None)
    out = asyncio.run(service.compile([{"name": "sketch.ino", "content": TFT}], fqbn))
    assert seen["header"] is added
    assert ("[velxio] building with an empty wiring_private.h" in (out["stdout"] or "")) is added
