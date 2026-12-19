"""What a build for an STM32 adds to a sketch, and what it says of it.

Adafruit_ILI9341 and Adafruit_ST7735/ST7789 include wiring_private.h, a header
of the AVR and SAMD cores they use nothing of. STM32duino has none, so every
sketch with one of them stopped at "wiring_private.h: No such file or
directory" until 2026-12-13.

The Keypad library builds, and its rows have no pull-up: the core's
INPUT_PULLUP is an enum and the library looks for a macro. That is what the
real board does too, so the build changes nothing and the log says the cure.
"""

import asyncio
import subprocess
from pathlib import Path

import pytest

from app.services import arduino_cli
from app.services.arduino_cli import ArduinoCLIService, prepare_stm32_sketch

TFT = "#include <Adafruit_GFX.h>\n  #  include <Adafruit_ILI9341.h>\nvoid setup() {}\nvoid loop() {}\n"
KEYPAD = "#include <Keypad.h>\nvoid setup() {}\nvoid loop() {}\n"


def test_the_header_is_added_and_the_log_says_so(tmp_path: Path):
    notes = prepare_stm32_sketch(tmp_path, {"sketch.ino": TFT})
    assert (tmp_path / "wiring_private.h").read_text().startswith("//")
    assert len(notes) == 1 and "wiring_private.h" in notes[0] and "Arduino IDE" in notes[0]


@pytest.mark.parametrize("header", ["Adafruit_ST7735.h", "Adafruit_ST7789.h", "Adafruit_ST77xx.h"])
def test_the_sister_libraries_are_known(tmp_path: Path, header: str):
    assert prepare_stm32_sketch(tmp_path, {"screen.h": f'#include "{header}"\n'})


def test_a_sketch_without_a_tft_is_told_nothing(tmp_path: Path):
    # a library of the user's may still include one, so the header is there
    text = "// #include <Adafruit_ILI9341.h>\n/* #include <Keypad.h> */\n#include <Wire.h>\n"
    assert prepare_stm32_sketch(tmp_path, {"sketch.ino": text}) == []
    assert (tmp_path / "wiring_private.h").exists()


def test_the_users_own_file_stays(tmp_path: Path):
    (tmp_path / "wiring_private.h").write_text("#define MINE 1\n")
    assert prepare_stm32_sketch(tmp_path, {"sketch.ino": TFT}) == []
    assert (tmp_path / "wiring_private.h").read_text() == "#define MINE 1\n"


def test_a_keypad_is_told_about_its_pull_ups_until_the_project_cures_it(tmp_path: Path):
    notes = prepare_stm32_sketch(tmp_path, {"sketch.ino": KEYPAD})
    assert len(notes) == 1 and "#define INPUT_PULLUP INPUT_PULLUP" in notes[0]
    assert "hal_conf_extra.h" in notes[0]
    assert not (tmp_path / "hal_conf_extra.h").exists()
    other = {"sketch.ino": KEYPAD, "hal_conf_extra.h": "#define HAL_CAN_MODULE_ENABLED\n"}
    assert len(prepare_stm32_sketch(tmp_path, other)) == 1
    cured = {"sketch.ino": KEYPAD, "hal_conf_extra.h": "#define INPUT_PULLUP INPUT_PULLUP\n"}
    assert prepare_stm32_sketch(tmp_path, cured) == []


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
