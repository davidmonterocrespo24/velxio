"""
A build served from the cache says what a fresh build said.

- velxio/velxio-prod#288: the cache kept arduino-cli's two size lines
  (velxio/velxio-prod#256), but an ESP32 build goes through ESP-IDF/ninja,
  which prints only check_sizes.py's hex line, so a cached ESP32 build showed
  no size at all. The ESP-IDF build now ends with the line arduino-cli prints
  ("Sketch uses N bytes (P%) of program storage space. Maximum is M bytes."),
  from the app image and the smallest app partition, and the cache keeps it.
- velxio/velxio-prod#295: the note that names an SSID the build swapped for
  the emulated network went only to the live log, so a cached build (the
  cache is shared between users) never showed it. The build's output now
  says the network was swapped, without naming it: a result is stored in the
  shared cache on disk, and no result names the user's network
  (test_esp32_hardware_wifi.py, TestNothingNewTellsTheCredentials).
"""
import json

from app.api.routes import compile as compile_route
from app.services import espidf_compiler as ec

# The default 4 MB layout: two 1.25 MB OTA apps and a SPIFFS region.
CSV = (
    "# Name, Type, SubType, Offset, Size, Flags\n"
    "nvs, data, nvs, 0x9000, 0x5000,\n"
    "otadata, data, ota, 0xe000, 0x2000,\n"
    "app0, app, ota_0, 0x10000, 0x140000,\n"
    "app1, app, ota_1, 0x150000, 0x140000,\n"
    "spiffs, data, spiffs, 0x290000, 0x160000,\n"
)
NOTE = (
    f'[velxio] The WiFi network in the code is not part of the emulated network; '
    f'this build connects to "{ec._QEMU_WIFI_SSID}" instead (open, no password)'
)


def test_the_esp32_size_line_reads_like_arduino_cli():
    assert ec._app_size_line(206752, CSV) == (
        "Sketch uses 206752 bytes (15%) of program storage space. Maximum is 1310720 bytes."
    )


def test_the_smallest_app_partition_is_the_maximum():
    csv = CSV.replace("app1, app, ota_1, 0x150000, 0x140000,", "factory, app, factory, 0x150000, 0x100000,")
    assert ec._app_size_line(1000, csv).endswith("Maximum is 1048576 bytes.")


def test_no_app_partition_gives_no_line():
    assert ec._app_size_line(1000, "nvs, data, nvs, 0x9000, 0x5000,\n") is None


def test_a_successful_build_ends_with_its_wifi_notes_and_its_size():
    out = ec._success_stdout("[2/2] Linking\nninja: done\n", 206752, CSV, ["MyHomeNetwork", "MyHomeNetwork"])
    assert out.splitlines()[-2:] == [
        NOTE,
        "Sketch uses 206752 bytes (15%) of program storage space. Maximum is 1310720 bytes.",
    ]


def test_the_cache_keeps_the_esp32_size_and_the_wifi_note(tmp_path, monkeypatch):
    monkeypatch.setattr(compile_route, "ARTIFACT_CACHE_DIR", tmp_path)
    stdout = ec._success_stdout("[1/2] Building\nninja: done\n", 206752, CSV, ["MyHomeNetwork"])
    compile_route._artifact_store_sync("k", {"success": True, "stdout": stdout, "binary_content": "x"})
    data = json.loads((tmp_path / "k.json").read_text())
    assert data["stdout"].splitlines() == [
        "[served from the build cache - identical sources]",
        NOTE,
        "Sketch uses 206752 bytes (15%) of program storage space. Maximum is 1310720 bytes.",
    ]


def test_the_output_never_names_the_network():
    out = ec._success_stdout("ninja: done\n", 1000, CSV, ["MyHomeNetwork", "Office"])
    assert "MyHomeNetwork" not in out and "Office" not in out
    assert "[velxio] The WiFi networks in the code are not part of the emulated network" in out


def test_nothing_replaced_adds_no_note():
    out = ec._success_stdout("ninja: done\n", 1000, CSV, [])
    assert "[velxio]" not in out
