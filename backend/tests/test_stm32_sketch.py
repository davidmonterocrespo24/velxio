"""What a build for an STM32 adds to a sketch, and what it says of it.

Adafruit_ILI9341 and Adafruit_ST7735/ST7789 include wiring_private.h, a header
of the AVR and SAMD cores they use nothing of. STM32duino has none, so every
sketch with one of them stopped at "wiring_private.h: No such file or
directory" until 2026-12-13.

The Keypad library builds, and its rows have no pull-up: the core's
INPUT_PULLUP is an enum and the library looks for a macro. That is what the
real board does too, so the build changes nothing and the log says the cure.

The core reads a hal_conf_extra.h of the sketch, and arduino-cli keeps the
compiled core for the board's next build. So one project's settings went into
the next one's program, whoever's it was: with bigger serial buffers in the
first, a sketch that declared a second port printed nothing. In the other order
the settings did nothing at all.

What a sketch has on the chip's own USB is a menu of the board in the Arduino IDE,
at "None" when nobody looked: Keyboard.h and Mouse.h stop such a build, and
SerialUSB is not declared in it.
"""

import asyncio
import subprocess
from pathlib import Path

import pytest

from app.services import arduino_cli
from app.services.arduino_cli import (
    ArduinoCLIService,
    prepare_stm32_sketch,
    stm32_fqbn_with_options,
)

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


BLUE_PILL = "STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8"


def _build(monkeypatch, fqbn: str, names: tuple[str, ...]) -> tuple[Path, str | None]:
    """The sketch folder of a build, and the cache folder it names, if any."""
    seen: dict[str, str | None] = {}

    def run(cmd, **kwargs):
        seen["sketch"] = cmd[-1]
        seen["cache"] = kwargs["env"].get("ARDUINO_BUILD_CACHE_PATH")
        return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="")

    service = ArduinoCLIService.__new__(ArduinoCLIService)
    service.cli_path = "arduino-cli"
    monkeypatch.delenv("ARDUINO_BUILD_CACHE_PATH", raising=False)
    monkeypatch.setattr(arduino_cli.subprocess, "run", run)
    monkeypatch.setattr(arduino_cli, "materialize_library_scope", lambda *_a, **_k: None)
    files = [{"name": n, "content": "void setup() {}\nvoid loop() {}\n" if n == "sketch.ino" else "\n"} for n in names]
    asyncio.run(service.compile(files, fqbn))
    return Path(seen["sketch"]), seen["cache"]


@pytest.mark.parametrize(
    "name",
    [
        "hal_conf_extra.h",
        "hal_conf_custom.h",
        # A header of the core's own name is found before the core's.
        "stm32f1xx_hal_conf.h",
        # Which names the core includes is the core's business: every header counts.
        "config.h",
        # Two that are no .h: the start-up code, and a C++ header.
        "startup_stm32f103xb.s",
        "atomic",
    ],
)
def test_a_project_the_core_can_read_gets_a_core_of_its_own(monkeypatch, name: str):
    sketch, cache = _build(monkeypatch, BLUE_PILL, ("sketch.ino", name))
    assert cache is not None
    # Beside the sketch, in the folder that goes away with the build.
    assert Path(cache).parent == sketch.parent and Path(cache) != sketch


@pytest.mark.parametrize(
    "fqbn, names",
    [
        (BLUE_PILL, ("sketch.ino",)),
        (BLUE_PILL, ("sketch.ino", "motor.cpp", "table.c", "README.md", "velxio.json")),
        # This core does not look into the sketch's folder.
        ("arduino:avr:uno", ("sketch.ino", "config.h")),
    ],
)
def test_the_other_builds_share_the_compiled_core(monkeypatch, fqbn: str, names: tuple[str, ...]):
    assert _build(monkeypatch, fqbn, names)[1] is None


@pytest.mark.parametrize(
    "options, code, usb",
    [
        (None, "Serial.println(1);", None),
        ({}, '#include <Keyboard.h>', "HID"),
        (None, ' # include "Mouse.h"', "HID"),
        (None, "SerialUSB.println(1);", "CDC"),
        # What the board has chosen wins, and None is a choice.
        ({"usb": "CDCgen"}, "#include <Keyboard.h>", "CDCgen"),
        ({"usb": "HID"}, "", "HID"),
        ({"usb": "none"}, "SerialUSB.println(1);", None),
        # Client JSON: what is not in the menu is no choice.
        ({"usb": "HID,opt=o3std"}, "", None),
        ({"usb": ["HID"], "flashMode": "dio"}, "SerialUSB.println(1);", "CDC"),
        # Not in the program.
        (None, "// #include <Keyboard.h>\n/* SerialUSB */", None),
    ],
)
def test_what_an_stm32_has_on_its_usb(options, code: str, usb: str | None):
    fqbn, notes = stm32_fqbn_with_options(BLUE_PILL, options, {"sketch.ino": code})
    assert fqbn == (f"{BLUE_PILL},usb={usb}" if usb else BLUE_PILL)
    # The log says it when nobody chose.
    chosen = isinstance((options or {}).get("usb"), str) and options["usb"] in ("CDCgen", "HID", "none")
    assert len(notes) == (1 if usb and not chosen else 0)
    assert all(note.startswith("[velxio] ") and "Board Options" in note for note in notes)


def test_a_header_of_the_project_and_its_notes_are_not_the_cores():
    own = {"sketch.ino": '#include "Keyboard.h"', "src/Keyboard.h": "class Keyboard {};"}
    assert stm32_fqbn_with_options(BLUE_PILL, None, own) == (BLUE_PILL, [])
    told = {"sketch.ino": "", "README.md": "Prints on SerialUSB."}
    assert stm32_fqbn_with_options(BLUE_PILL, None, told) == (BLUE_PILL, [])


def test_an_fqbn_keeps_the_usb_it_has_and_gets_one_with_no_options():
    said = f"{BLUE_PILL},usb=none"
    assert stm32_fqbn_with_options(said, {"usb": "HID"}, {}) == (said, [])
    assert stm32_fqbn_with_options("STMicroelectronics:stm32:Disco", {"usb": "CDC"}, {}) == (
        "STMicroelectronics:stm32:Disco:usb=CDC", [],
    )


def test_the_build_is_run_with_it(monkeypatch):
    seen: dict[str, str] = {}

    def run(cmd, **_kwargs):
        seen["fqbn"] = cmd[cmd.index("--fqbn") + 1]
        return subprocess.CompletedProcess(cmd, 1, stdout="the compiler", stderr="")

    service = ArduinoCLIService.__new__(ArduinoCLIService)
    service.cli_path = "arduino-cli"
    monkeypatch.setattr(arduino_cli.subprocess, "run", run)
    monkeypatch.setattr(arduino_cli, "materialize_library_scope", lambda *_a, **_k: None)

    def build(fqbn: str, options: dict | None, code: str) -> str:
        files = [{"name": "sketch.ino", "content": code}]
        return asyncio.run(service.compile(files, fqbn, board_options=options))["stdout"] or ""

    assert "Mouse.h" in build(BLUE_PILL, None, "#include <Mouse.h>\n")
    assert seen["fqbn"] == f"{BLUE_PILL},usb=HID"
    build(BLUE_PILL, {"usb": "CDCgen"}, "")
    assert seen["fqbn"] == f"{BLUE_PILL},usb=CDCgen"
    build("arduino:avr:leonardo", {"usb": "CDCgen"}, "#include <Mouse.h>\n")
    assert seen["fqbn"] == "arduino:avr:leonardo"
