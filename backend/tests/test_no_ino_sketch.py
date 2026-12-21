"""The sketch.ino a project without one is built around.

arduino-cli builds a directory around one .ino, so a project whose code is
all in .cpp or .c files gets a stub. The stub used to define setup() and
loop() outright, and a project that defines them itself (Arduino code in
main.cpp, which the Arduino IDE builds) failed to link with "multiple
definition of `setup'". The stub's are weak now: the project's own win.
"""

import asyncio
import shutil
import subprocess
from pathlib import Path

import pytest

from app.services import arduino_cli
from app.services.arduino_cli import NO_INO_SKETCH, ArduinoCLIService

MAIN_CPP = "#include <Arduino.h>\nvoid setup() { pinMode(13, OUTPUT); }\nvoid loop() {}\n"


def _sketch_written_for(monkeypatch, files: list[dict]) -> dict[str, str]:
    seen: dict[str, str] = {}

    def run(cmd, **_kwargs):
        sketch = Path(cmd[-1])
        seen.update({p.name: p.read_text() for p in sketch.iterdir() if p.is_file()})
        return subprocess.CompletedProcess(cmd, 1, stdout="the compiler", stderr="")

    service = ArduinoCLIService.__new__(ArduinoCLIService)
    service.cli_path = "arduino-cli"
    monkeypatch.setattr(arduino_cli.subprocess, "run", run)
    monkeypatch.setattr(arduino_cli, "materialize_library_scope", lambda *_a, **_k: None)
    asyncio.run(service.compile(files, "arduino:avr:uno"))
    return seen


def test_a_project_without_an_ino_gets_the_weak_stub(monkeypatch):
    seen = _sketch_written_for(monkeypatch, [{"name": "main.cpp", "content": MAIN_CPP}])
    assert seen["sketch.ino"] == NO_INO_SKETCH
    assert seen["main.cpp"] == MAIN_CPP


def test_the_stubs_setup_and_loop_are_weak():
    lines = [line for line in NO_INO_SKETCH.splitlines() if "(" in line]
    assert lines == [
        "__attribute__((weak)) void setup() {}",
        "__attribute__((weak)) void loop() {}",
    ]


def test_a_project_with_an_ino_gets_no_stub(monkeypatch):
    ino = "void setup() {}\nvoid loop() {}\n"
    seen = _sketch_written_for(monkeypatch, [{"name": "blink.ino", "content": ino}])
    assert seen["sketch.ino"] == ino


def _avr_core_installed() -> bool:
    if shutil.which("arduino-cli") is None:
        return False
    out = subprocess.run(["arduino-cli", "core", "list"], capture_output=True, text=True, timeout=120)
    return "arduino:avr" in out.stdout


@pytest.mark.skipif(not _avr_core_installed(), reason="needs arduino-cli and the AVR core")
def test_main_cpp_with_its_own_setup_and_loop_links(tmp_path: Path):
    sketch = tmp_path / "sketch"
    sketch.mkdir()
    (sketch / "main.cpp").write_text(MAIN_CPP)
    (sketch / "sketch.ino").write_text(NO_INO_SKETCH)
    out = subprocess.run(
        ["arduino-cli", "compile", "--fqbn", "arduino:avr:uno", "--output-dir", str(tmp_path / "out"), str(sketch)],
        capture_output=True, text=True, timeout=600,
    )
    assert out.returncode == 0, out.stdout + out.stderr
