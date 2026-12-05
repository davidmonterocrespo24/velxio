"""
test_esp32_fqbn_board_options.py: the Board Options of an ESP32 reach
arduino-cli (issue #437).

A server without the ESP-IDF toolchain builds ESP32 sketches with arduino-cli.
That path dropped the options and built every sketch with the board's default
table: "Huge APP" or "No OTA" selected, and still "Maximum is 1310720 bytes".

* The options become the FQBN's menu options, with Huge APP when none is
  chosen (the ESP-IDF service's default), joined by one ":" and by ",".
* Only what the board offers is passed: arduino-cli refuses the whole build
  over one unknown menu or value. An ESP32-C3 has no LoopCore / EventsCore
  and no 240 MHz.
* The values are words from a fixed table; the request only selects among
  them.
* A board that cannot be asked builds as it did before: FlashMode=dio alone.
* A partitions.csv among the files sets the size limit when it is usable and
  is taken out of the sketch when it is not.
"""

from __future__ import annotations

import asyncio
import json
import subprocess
import unittest
from pathlib import Path
from unittest import mock

from app.services import arduino_cli as cli_module
from app.services.arduino_cli import ArduinoCLIService, esp32_fqbn_with_options


def _menus(**menus: str) -> dict[str, frozenset[str]]:
    return {k: frozenset(v.split()) for k, v in menus.items()}


# The menus of arduino-esp32 3.x boards.txt, the parts that matter here.
ESP32 = _menus(
    PartitionScheme="default defaultffat minimal no_fs no_ota huge_app min_spiffs rainmaker",
    CPUFreq="240 160 80 40 26 20 13 10",
    FlashMode="qio dio",
    FlashSize="4M 8M 2M 16M",
    FlashFreq="80 40",
    PSRAM="disabled enabled",
    DebugLevel="none error warn info debug verbose",
    LoopCore="1 0",
    EventsCore="1 0",
    UploadSpeed="921600 115200",
)
ESP32C3 = _menus(
    PartitionScheme="default defaultffat minimal no_fs no_ota huge_app min_spiffs rainmaker",
    CPUFreq="160 80 40 20 10",
    FlashMode="qio dio",
    FlashSize="4M 8M 2M 16M",
    FlashFreq="80 40",
    DebugLevel="none error warn info debug verbose",
    CDCOnBoot="default cdc",
)
XIAO_S3 = _menus(
    PartitionScheme="default_8MB max_app_8MB tinyuf2 tinyuf2_noota",
    CPUFreq="240 160 80 40 20 10",
    FlashMode="qio dio",
    FlashSize="8M",
    PSRAM="disabled opi",
    DebugLevel="none error warn info debug verbose",
    LoopCore="1 0",
    EventsCore="1 0",
)

# What the Board Options dialog saves (frontend types/boardOptions.ts).
UI_OPTIONS = {
    "partitionScheme": "no_ota",
    "cpuFreqMHz": 240,
    "flashMode": "dio",
    "flashSize": "4MB",
    "flashFreqMHz": "40",
    "psram": "disabled",
    "coreDebugLevel": "info",
    "eraseFlashOnUpload": False,
    "eventsRunOnCore": 1,
    "arduinoRunsOnCore": 0,
}


def _options_of(fqbn: str) -> dict[str, str]:
    parts = fqbn.split(":")
    assert len(parts) in (3, 4), f"an FQBN has at most one option segment: {fqbn}"
    if len(parts) == 3:
        return {}
    return dict(o.split("=", 1) for o in parts[3].split(","))


class FqbnTranslation(unittest.TestCase):
    def test_the_selected_options_become_menu_options(self):
        fqbn, _ = esp32_fqbn_with_options("esp32:esp32:esp32", UI_OPTIONS, ESP32)
        self.assertTrue(fqbn.startswith("esp32:esp32:esp32:"), fqbn)
        self.assertEqual(_options_of(fqbn), {
            "PartitionScheme": "no_ota",
            "CPUFreq": "240",
            "FlashMode": "dio",
            "FlashSize": "4M",
            "FlashFreq": "40",
            "PSRAM": "disabled",
            "DebugLevel": "info",
            "LoopCore": "0",
            "EventsCore": "1",
        })

    def test_every_ui_partition_scheme_maps_to_a_menu_value_or_to_nothing(self):
        expected = {
            "default": "default",
            "defaults_ffat": "defaultffat",
            "min_spiffs": "min_spiffs",
            "no_ota": "no_ota",
            "no_fs": "no_fs",
            "huge_app": "huge_app",
            "rainmaker": "rainmaker",
            # No such table in boards.txt: the board's own default, no guess.
            "min_ffat": None,
            "large_spiffs": None,
        }
        for ui, menu in expected.items():
            fqbn, _ = esp32_fqbn_with_options(
                "esp32:esp32:esp32", {"partitionScheme": ui}, ESP32,
            )
            self.assertEqual(_options_of(fqbn).get("PartitionScheme"), menu, ui)

    def test_no_options_builds_with_huge_app_like_the_espidf_service(self):
        from app.services.espidf_compiler import ESPIDFCompiler

        self.assertEqual(ESPIDFCompiler._DEFAULT_OPTIONS["partitionScheme"], "huge_app")
        for options in (None, {}):
            fqbn, _ = esp32_fqbn_with_options("esp32:esp32:esp32", options, ESP32)
            self.assertEqual(
                _options_of(fqbn), {"PartitionScheme": "huge_app", "FlashMode": "dio"},
            )

    def test_one_colon_before_the_options_and_commas_between(self):
        for base, menus in (("esp32:esp32:esp32", ESP32), ("esp32:esp32:esp32c3", ESP32C3)):
            fqbn, _ = esp32_fqbn_with_options(base, UI_OPTIONS, menus)
            self.assertEqual(fqbn.count(":"), 3, fqbn)
            self.assertNotIn(",,", fqbn)
            self.assertFalse(fqbn.endswith((":", ",")), fqbn)

    def test_an_fqbn_that_carries_options_keeps_them_in_the_same_segment(self):
        fqbn, _ = esp32_fqbn_with_options(
            "esp32:esp32:esp32c3:CDCOnBoot=cdc,FlashMode=qio", UI_OPTIONS, ESP32C3,
        )
        self.assertEqual(fqbn.count(":"), 3, fqbn)
        options = _options_of(fqbn)
        self.assertEqual(options["CDCOnBoot"], "cdc")
        self.assertEqual(options["FlashMode"], "qio")  # the board's, not replaced
        self.assertEqual(options["PartitionScheme"], "no_ota")
        self.assertEqual(fqbn.count("FlashMode="), 1)

    def test_the_c3_gets_no_core_menus_and_no_240_mhz(self):
        fqbn, _ = esp32_fqbn_with_options("esp32:esp32:esp32c3", UI_OPTIONS, ESP32C3)
        options = _options_of(fqbn)
        self.assertNotIn("LoopCore", options)
        self.assertNotIn("EventsCore", options)
        self.assertNotIn("PSRAM", options)
        # 240 is not on the C3's menu: left to the board's default (160).
        self.assertNotIn("CPUFreq", options)
        self.assertEqual(options["PartitionScheme"], "no_ota")

        fqbn, _ = esp32_fqbn_with_options(
            "esp32:esp32:esp32c3", {**UI_OPTIONS, "cpuFreqMHz": 80}, ESP32C3,
        )
        self.assertEqual(_options_of(fqbn)["CPUFreq"], "80")

    def test_menus_and_values_the_board_lacks_are_left_out(self):
        fqbn, _ = esp32_fqbn_with_options("esp32:esp32:XIAO_ESP32S3", UI_OPTIONS, XIAO_S3)
        options = _options_of(fqbn)
        self.assertNotIn("PartitionScheme", options)  # no no_ota on this board
        self.assertNotIn("FlashSize", options)        # 8M only
        self.assertNotIn("FlashFreq", options)        # no such menu
        self.assertEqual(options["LoopCore"], "0")
        for menu_id, value in options.items():
            self.assertIn(value, XIAO_S3[menu_id])

        fqbn, _ = esp32_fqbn_with_options("esp32:esp32:someboard", UI_OPTIONS, {})
        self.assertEqual(fqbn, "esp32:esp32:someboard")

    def test_a_board_that_cannot_be_asked_builds_as_before(self):
        fqbn, added = esp32_fqbn_with_options("esp32:esp32:esp32", UI_OPTIONS, None)
        self.assertEqual(fqbn, "esp32:esp32:esp32:FlashMode=dio")
        self.assertEqual(added, {"FlashMode": "dio"})
        fqbn, _ = esp32_fqbn_with_options("esp32:esp32:esp32s3:CDCOnBoot=cdc", None, None)
        self.assertEqual(fqbn, "esp32:esp32:esp32s3:CDCOnBoot=cdc,FlashMode=dio")

    def test_request_values_only_select_among_fixed_words(self):
        hostile = {
            "partitionScheme": "huge_app,UploadSpeed=1 --config-file /srv/example/x",
            "cpuFreqMHz": "160:esp32",
            "flashMode": ["dio"],
            "flashSize": {"4MB": 1},
            "flashFreqMHz": "40 --log-file=/srv/example/x",
            "psram": True,
            "coreDebugLevel": "info\n--verbose",
            "arduinoRunsOnCore": "0=1",
            "eventsRunOnCore": None,
            "UploadSpeed": "921600",
        }
        fqbn, _ = esp32_fqbn_with_options("esp32:esp32:esp32", hostile, ESP32)
        # Nothing of it is in the FQBN; the flash mode falls back to DIO.
        self.assertEqual(fqbn, "esp32:esp32:esp32:FlashMode=dio")

    def test_a_flash_mode_without_a_menu_value_stays_dio(self):
        fqbn, _ = esp32_fqbn_with_options("esp32:esp32:esp32", {"flashMode": "qout"}, ESP32)
        self.assertEqual(_options_of(fqbn)["FlashMode"], "dio")


def _details(menus: dict[str, frozenset[str]]) -> str:
    return json.dumps({
        "fqbn": "x",
        "config_options": [
            {"option": k, "option_label": k,
             "values": [{"value": v, "value_label": v} for v in sorted(vs)]}
            for k, vs in menus.items()
        ],
    })


class _Result:
    def __init__(self, returncode=0, stdout="", stderr=""):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


VALID_TABLE = (
    "# Name, Type, SubType, Offset, Size\n"
    "nvs,     data, nvs,     0x9000,  0x5000\n"
    "otadata, data, ota,     0xe000,  0x2000\n"
    "app0,    app,  ota_0,   0x10000, 0x380000\n"
    "spiffs,  data, spiffs,  0x390000,0x70000\n"
)


class CompileCommand(unittest.TestCase):
    """What compile() really hands to arduino-cli."""

    def setUp(self):
        self.calls: list[list[str]] = []
        self.details: dict[str, _Result] = {}
        self.sketch_tables: list[str | None] = []
        cli_module._BOARD_MENUS.clear()
        self.addCleanup(cli_module._BOARD_MENUS.clear)

        def fake_run(argv, *a, **kw):
            argv = list(argv)
            self.calls.append(argv)
            if argv[1:3] == ["board", "details"]:
                return self.details.get(argv[argv.index("-b") + 1], _Result(1, "", "unknown"))
            if argv[1] == "compile":
                table = Path(argv[-1]) / "partitions.csv"
                self.sketch_tables.append(table.read_text() if table.exists() else None)
                return _Result(1, "", "stop here")
            return _Result(0, "{}", "")

        patcher = mock.patch.object(subprocess, "run", side_effect=fake_run)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.svc = ArduinoCLIService.__new__(ArduinoCLIService)
        self.svc.cli_path = "arduino-cli"

    def _compile(self, fqbn, options=None, extra_files=()):
        files = [{"name": "sketch.ino", "content": "void setup(){}\nvoid loop(){}\n"}]
        files += list(extra_files)
        result = asyncio.run(self.svc.compile(files, fqbn, board_options=options))
        compiles = [c for c in self.calls if c[1] == "compile"]
        self.assertEqual(len(compiles), 1, self.calls)
        return compiles[0], result

    def _fqbn(self, argv):
        return argv[argv.index("--fqbn") + 1]

    def test_the_selected_partition_scheme_reaches_arduino_cli(self):
        self.details["esp32:esp32:esp32c3"] = _Result(0, _details(ESP32C3))
        argv, _ = self._compile("esp32:esp32:esp32c3", {**UI_OPTIONS, "partitionScheme": "huge_app"})
        options = _options_of(self._fqbn(argv))
        self.assertEqual(options["PartitionScheme"], "huge_app")
        self.assertEqual(options["FlashMode"], "dio")
        self.assertNotIn("LoopCore", options)
        self.assertNotIn("EventsCore", options)
        self.assertLessEqual(int(options.get("CPUFreq", "160")), 160)

    def test_board_details_is_asked_once_per_board_without_its_options(self):
        self.details["esp32:esp32:esp32"] = _Result(0, _details(ESP32))
        self._compile("esp32:esp32:esp32:FlashMode=qio", UI_OPTIONS)
        self.calls.clear()
        self._compile("esp32:esp32:esp32", UI_OPTIONS)
        self.assertEqual([c for c in self.calls if c[1] == "board"], [])

    def test_a_failed_lookup_builds_with_the_bare_fqbn_and_is_asked_again(self):
        argv, _ = self._compile("esp32:esp32:esp32", UI_OPTIONS)
        self.assertEqual(self._fqbn(argv), "esp32:esp32:esp32:FlashMode=dio")
        self.calls.clear()
        self.details["esp32:esp32:esp32"] = _Result(0, "not json")
        argv, _ = self._compile("esp32:esp32:esp32", UI_OPTIONS)
        self.assertEqual(self._fqbn(argv), "esp32:esp32:esp32:FlashMode=dio")
        self.calls.clear()
        self.details["esp32:esp32:esp32"] = _Result(0, _details(ESP32))
        argv, _ = self._compile("esp32:esp32:esp32", UI_OPTIONS)
        self.assertEqual(_options_of(self._fqbn(argv))["PartitionScheme"], "no_ota")

    def test_other_families_are_not_asked_and_get_no_options(self):
        argv, _ = self._compile("arduino:avr:uno", UI_OPTIONS)
        self.assertEqual(self._fqbn(argv), "arduino:avr:uno")
        self.assertEqual([c for c in self.calls if c[1] == "board"], [])

    def test_a_usable_partitions_csv_sets_the_size_limit(self):
        self.details["esp32:esp32:esp32"] = _Result(0, _details(ESP32))
        argv, result = self._compile(
            "esp32:esp32:esp32", UI_OPTIONS,
            [{"name": "partitions.csv", "content": VALID_TABLE}],
        )
        self.assertIn(f"upload.maximum_size={0x380000}", argv)
        self.assertEqual(argv[argv.index(f"upload.maximum_size={0x380000}") - 1], "--build-property")
        self.assertIn("app0, app, ota_0, 0x10000, 0x380000", self.sketch_tables[0])
        self.assertIn("partitions.csv", result["stdout"])

    def test_an_unusable_partitions_csv_is_taken_out_of_the_sketch(self):
        self.details["esp32:esp32:esp32"] = _Result(0, _details(ESP32))
        argv, result = self._compile(
            "esp32:esp32:esp32", UI_OPTIONS,
            [{"name": "partitions.csv", "content": "app0, app, ota_0, 0x10000, 64M\n"}],
        )
        self.assertFalse([a for a in argv if a.startswith("upload.maximum_size")])
        self.assertEqual(self.sketch_tables, [None])
        self.assertIn("partitions.csv is not used", result["stdout"])


if __name__ == "__main__":
    unittest.main()
