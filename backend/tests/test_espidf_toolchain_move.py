"""What the move to ESP-IDF 6 and Arduino core 4 changed in the compile service, and the faults it corrected on the way."""

import re

import pytest

from app.services import espidf_compiler as ec
from app.services import espidf_messages as messages
from app.services.espidf_compiler import ESPIDFCompiler, _TEMPLATE_DIR

BOARDS_TXT = """\
esp32.build.mcu=esp32
esp32.build.board=ESP32_DEV
esp32s3.build.mcu=esp32s3
esp32s3.build.board=ESP32S3_DEV
esp32s3.build.cdc_on_boot=0
esp32s3.menu.CDCOnBoot.default=Disabled
esp32s3.menu.CDCOnBoot.default.build.cdc_on_boot=0
esp32s3.menu.CDCOnBoot.cdc=Enabled
esp32s3.menu.CDCOnBoot.cdc.build.cdc_on_boot=1
esp32s31.build.mcu=esp32s31
esp32s31.build.board=ESP32S31_DEV
esp32s31.build.cdc_on_boot=0
esp32s31.build.usb_mode=1
esp_mosaico.build.mcu=esp32s31
esp_mosaico.build.board=ESP_MOSAICO
esp_mosaico.build.cdc_on_boot=1
esp_mosaico.build.usb_mode=0
esp_mosaico.menu.USBMode.default=USB-OTG (TinyUSB)
esp_mosaico.menu.USBMode.default.build.usb_mode=0
esp_mosaico.menu.USBMode.hwcdc=Hardware CDC and JTAG
esp_mosaico.menu.USBMode.hwcdc.build.usb_mode=1
esp_mosaico.menu.CDCOnBoot.cdc=Enabled
esp_mosaico.menu.CDCOnBoot.cdc.build.cdc_on_boot=1
esp_mosaico.menu.CDCOnBoot.default=Disabled
esp_mosaico.menu.CDCOnBoot.default.build.cdc_on_boot=0
esp32p4.build.mcu=esp32p4
esp32p4.build.board=ESP32P4_DEV
esp32p4.build.cdc_on_boot=1
esp32p4.menu.CDCOnBoot.default=Disabled
esp32p4.menu.CDCOnBoot.default.build.cdc_on_boot=0
esp32p4.menu.CDCOnBoot.cdc=Enabled
esp32p4.menu.CDCOnBoot.cdc.build.cdc_on_boot=1
"""


@pytest.fixture
def compiler(tmp_path, monkeypatch):
    core = tmp_path / 'core'
    core.mkdir()
    (core / 'boards.txt').write_text(BOARDS_TXT)
    monkeypatch.setenv('ARDUINO_ESP32_V3_PATH', str(core))
    monkeypatch.setenv('ARDUINO_ESP32_PATH', str(tmp_path / 'absent'))
    monkeypatch.setattr(ESPIDFCompiler, '_mcu_cache', {})
    monkeypatch.setattr(ESPIDFCompiler, '_board_flags_cache', {})
    monkeypatch.setattr(ESPIDFCompiler, '_variant_cache', {})
    return ESPIDFCompiler()


# ── The toolchain names itself ──────────────────────────────────────────────


def _tree(root, idf=(6, 1, 1), core='4.0.0', idf_txt=None, core_txt=None):
    root = root / 'trees'
    idf_root = root / 'idf'
    (idf_root / 'tools' / 'cmake').mkdir(parents=True)
    (idf_root / 'tools' / 'cmake' / 'version.cmake').write_text(
        f'set(IDF_VERSION_MAJOR {idf[0]})\nset(IDF_VERSION_MINOR {idf[1]})\nset(IDF_VERSION_PATCH {idf[2]})\n'
    )
    core_root = root / 'core'
    core_root.mkdir()
    (core_root / 'package.json').write_text('{"name": "framework-arduinoespressif32", "version": "%s"}' % core)
    if idf_txt:
        (idf_root / 'version.txt').write_text(idf_txt + '\n')
    if core_txt:
        (core_root / 'version.txt').write_text(core_txt + '\n')
    return idf_root, core_root


def test_signature_from_the_trees(tmp_path, monkeypatch):
    idf_root, core_root = _tree(tmp_path)
    monkeypatch.setenv('IDF_PATH', str(idf_root))
    monkeypatch.setenv('ARDUINO_ESP32_PATH', str(core_root))
    ec._idf_version_signature.cache_clear()
    try:
        assert ec._idf_version_signature() == 'idf-6.1.1|core-4.0.0'
    finally:
        ec._idf_version_signature.cache_clear()


def test_signature_prefers_version_txt(tmp_path, monkeypatch):
    """A core taken from a commit after a release still says 4.0.0 in package.json: version.txt tells them apart."""
    idf_root, core_root = _tree(tmp_path, idf_txt='v6.1.1', core_txt='4.0.0-77-g9b145078')
    monkeypatch.setenv('IDF_PATH', str(idf_root))
    monkeypatch.setenv('ARDUINO_ESP32_PATH', str(core_root))
    ec._idf_version_signature.cache_clear()
    try:
        assert ec._idf_version_signature() == 'idf-v6.1.1|core-4.0.0-77-g9b145078'
    finally:
        ec._idf_version_signature.cache_clear()


def test_build_env_sets_esp_idf_version(tmp_path, monkeypatch, compiler):
    idf_root, _ = _tree(tmp_path)
    compiler.idf_path = compiler.idf5_path = str(idf_root)
    monkeypatch.delenv('ESP_IDF_VERSION', raising=False)
    env = compiler._build_env('esp32p4', use_idf5=True, arduino_mode=False)
    assert env['ESP_IDF_VERSION'] == '6.1'


# ── The ESP32-S31 ────────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ('fqbn', 'target'),
    [
        ('esp32:esp32:esp32s31', 'esp32s31'),
        ('esp32:esp32:esp_mosaico', 'esp32s31'),
        ('esp32:esp32:esp_mosaico:CDCOnBoot=default', 'esp32s31'),
        ('esp32:esp32:esp32s3', 'esp32s3'),
        # Not in boards.txt: the name tells, and "esp32s31" is not an S3.
        ('esp32:esp32:wt9932s31_esp32s31_tiny', 'esp32s31'),
    ],
)
def test_s31_target(compiler, fqbn, target):
    assert compiler._idf_target(fqbn) == target
    assert compiler._is_esp32s3(fqbn) is (target == 'esp32s3')


def test_s31_is_a_riscv_chip_with_its_bootloader_at_0x2000(compiler):
    assert 'esp32s31' in compiler._RISCV_TARGETS
    assert compiler._BOOTLOADER_OFFSETS['esp32s31'] == 0x2000


def test_s31_options_are_the_boards(compiler):
    """The core shows no menu for the clock or the flash of this chip: 320 MHz, DIO at 80 MHz, octal PSRAM on."""
    opts = compiler._normalize_options({'flashSize': '16MB', 'cpuFreqMHz': 240, 'flashFreqMHz': '40'}, 'esp32s31')
    assert (opts['cpuFreqMHz'], opts['flashMode'], opts['flashFreqMHz'], opts['psram']) == (320, 'dio', '80', 'opi')
    assert compiler._normalize_options({'psram': 'disabled'}, 'esp32s31')['psram'] == 'disabled'
    text = compiler._render_sdkconfig(opts, _TEMPLATE_DIR, idf_target='esp32s31', use_idf5=True, arduino_mode=True)
    for line in (
        'CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_320=y', 'CONFIG_ESPTOOLPY_FLASHSIZE_16MB=y', 'CONFIG_ESPTOOLPY_FLASHFREQ_80M=y',
        'CONFIG_SPIRAM_MODE_OCT=y', 'CONFIG_SPIRAM_SPEED_250M=y', 'CONFIG_SPIRAM_IGNORE_NOTFOUND=y',
        'CONFIG_BT_NIMBLE_ENABLED=y',
    ):
        assert line in text.splitlines(), line
    assert 'CONFIG_BT_BLUEDROID_ENABLED' not in text
    assert 'CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_160' not in text


def test_cpu_speeds_are_the_chips_own(compiler):
    text = compiler._render_sdkconfig(
        compiler._normalize_options(None, 'esp32c6'), _TEMPLATE_DIR, idf_target='esp32c6', use_idf5=True, arduino_mode=True
    )
    assert 'CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_160=y' in text
    assert 'CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_120=n' in text
    assert 'CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_40' not in text


# ── An unknown board ────────────────────────────────────────────────────────


def test_unknown_board_is_named(compiler):
    assert compiler._unknown_board('esp32:esp32:not_a_board') == 'not_a_board'
    assert compiler._unknown_board('esp32:esp32:esp32s31') is None
    assert compiler._unknown_board('esp32:esp32:XIAO_ESP32C6') is None      # the name tells the chip
    assert compiler._unknown_board('rp2040:rp2040:rpipico') is None


def test_unknown_board_needs_a_core_to_say_so(compiler, tmp_path, monkeypatch):
    monkeypatch.setenv('ARDUINO_ESP32_V3_PATH', str(tmp_path / 'absent'))
    assert compiler._unknown_board('esp32:esp32:not_a_board') is None


# ── "USB CDC On Boot", read from the board's own menu ────────────────────────


@pytest.mark.parametrize(
    ('fqbn', 'on'),
    [
        ('esp32:esp32:esp32s3', False),
        ('esp32:esp32:esp32s3:CDCOnBoot=cdc', True),
        ('esp32:esp32:esp32s3:CDCOnBoot=default', False),
        # Boards whose Serial is the USB port unless the menu says otherwise.
        ('esp32:esp32:esp_mosaico', True),
        ('esp32:esp32:esp_mosaico:CDCOnBoot=default', False),
        ('esp32:esp32:esp32p4', True),
        ('esp32:esp32:esp32p4:CDCOnBoot=default', False),
        ('esp32:esp32:esp32s31', False),
    ],
)
def test_cdc_on_boot(compiler, fqbn, on):
    assert compiler._arduino_board_flags(fqbn)['cdc_on_boot'] is on


@pytest.mark.parametrize(
    ('fqbn', 'mode'),
    [
        ('esp32:esp32:esp_mosaico', '0'),                  # USB OTG (TinyUSB), the board's own default
        ('esp32:esp32:esp_mosaico:USBMode=hwcdc', '1'),
        ('esp32:esp32:esp_mosaico:USBMode=default,CDCOnBoot=default', '0'),
        ('esp32:esp32:esp32s31', '1'),
    ],
)
def test_usb_mode_is_the_boards(compiler, fqbn, mode):
    assert compiler._arduino_board_flags(fqbn)['usb_mode'] == mode


def test_tinyusb_goes_into_the_builds_of_the_chip_that_has_the_port(compiler, tmp_path, monkeypatch):
    component = tmp_path / 'arduino_tinyusb'
    component.mkdir()
    (component / 'CMakeLists.txt').write_text('')
    monkeypatch.setenv('ARDUINO_TINYUSB_PATH', str(component))
    compiler.arduino_path = compiler.arduino5_path = str(tmp_path / 'core')
    assert compiler._build_env('esp32s31', use_idf5=True, arduino_mode=True)['ARDUINO_TINYUSB_PATH'] == str(component)
    assert 'ARDUINO_TINYUSB_PATH' not in compiler._build_env('esp32s3', use_idf5=True, arduino_mode=True)
    assert 'ARDUINO_TINYUSB_PATH' not in compiler._build_env('esp32s31', use_idf5=True, arduino_mode=False)


# ── Log levels ───────────────────────────────────────────────────────────────


def _render(compiler, opts=None, target='esp32', arduino=True):
    return compiler._render_sdkconfig(
        compiler._normalize_options(opts, target), _TEMPLATE_DIR, idf_target=target, use_idf5=True, arduino_mode=arduino
    )


@pytest.mark.parametrize(
    ('chosen', 'symbol'),
    [(None, 'ERROR'), ('none', 'ERROR'), ('off', 'NONE'), ('error', 'ERROR'), ('warn', 'WARN'), ('info', 'INFO'),
     ('debug', 'DEBUG'), ('verbose', 'VERBOSE')],
)
def test_core_debug_level_is_the_kconfig_choice(compiler, chosen, symbol):
    """A project saved 'none' while the menu did nothing and every build was Error: it is not a choice."""
    text = _render(compiler, None if chosen is None else {'coreDebugLevel': chosen})
    assert f'CONFIG_ARDUHAL_LOG_DEFAULT_LEVEL_{symbol}=y' in text.splitlines()
    assert len(re.findall(r'^CONFIG_ARDUHAL_LOG_DEFAULT_LEVEL_\w+=y$', text, re.M)) == 1


def test_a_saved_none_and_no_choice_share_a_build_folder(compiler):
    assert compiler._normalize_options({'coreDebugLevel': 'none'}, 'esp32') == compiler._normalize_options(None, 'esp32')


def test_log_level_is_that_of_the_tool(compiler):
    """Arduino: ERROR, as the official core. An ESP-IDF project: nothing set, so ESP-IDF's INFO, and ESP_LOGI prints."""
    arduino = _render(compiler)
    assert 'CONFIG_LOG_DEFAULT_LEVEL_ERROR=y' in arduino.splitlines()
    pure = _render(compiler, arduino=False)
    assert 'CONFIG_LOG_DEFAULT_LEVEL' not in pure


def test_c_library_is_that_of_the_tool(compiler):
    assert 'CONFIG_LIBC_NEWLIB=y' in _render(compiler).splitlines()
    assert 'CONFIG_LIBC_NEWLIB' not in _render(compiler, arduino=False)


def test_template_has_no_setting_that_esp_idf_6_dropped():
    text = (_TEMPLATE_DIR / 'sdkconfig.defaults.in').read_text()
    for gone in ('CONFIG_ESP_COREDUMP_DATA_FORMAT_ELF', 'CONFIG_ESP_COREDUMP_CHECKSUM_CRC32', 'CONFIG_BTDM_CTRL_MODE_BR_EDR_BLE',
                 'CONFIG_MBEDTLS_KEY_EXCHANGE_DHE_PSK', 'CONFIG_ESP_TASK_WDT=n', 'CONFIG_LOG_DEFAULT_LEVEL_WARN'):
        assert gone not in text, gone


# ── PSRAM ────────────────────────────────────────────────────────────────────


def test_arduino_starts_the_psram_itself(compiler):
    """With ESP-IDF's own start-up a classic ESP32 without the chip aborted before the sketch, for ever."""
    assert 'CONFIG_SPIRAM_BOOT_HW_INIT=n' in _render(compiler, {'psram': 'enabled'}).splitlines()
    assert 'CONFIG_SPIRAM_BOOT_HW_INIT' not in _render(compiler, {'psram': 'enabled'}, arduino=False)
    assert 'CONFIG_SPIRAM_BOOT_HW_INIT' not in _render(compiler)


# ── Registry components ─────────────────────────────────────────────────────


def test_every_component_row_names_one_exact_version(compiler):
    for _pattern, name, version in compiler._MANAGED_COMPONENT_INCLUDES:
        assert re.fullmatch(r'==\d+\.\d+\.\d+(~\d+)?', version), (name, version)


@pytest.mark.parametrize(
    ('include', 'component'),
    [
        ('#include "cJSON.h"', 'espressif/cjson'),
        ('#include "mqtt_client.h"', 'espressif/mqtt'),
        ('#include "network_provisioning/manager.h"', 'espressif/network_provisioning'),
        ('#include <esp_camera.h>', 'espressif/esp32-camera'),
    ],
)
def test_headers_that_left_esp_idf_bring_their_component(compiler, include, component):
    assert component in compiler._detect_managed_components(include + '\nvoid app_main(void) {}\n')


def test_an_esp_idf_project_for_the_p4_gets_its_radio_components(compiler):
    """The ESP32-P4 has no radio. The Arduino core brings the two components of its Wi-Fi chip; an ESP-IDF project
    compiled without them and every Wi-Fi call answered "not supported"."""
    code = '#include "esp_wifi.h"\nvoid app_main(void) {}\n'
    assert compiler._detect_managed_components(code, 'esp32p4', plain_idf=True) == {
        'espressif/esp_hosted': '==2.13.1', 'espressif/esp_wifi_remote': '==1.6.5',
    }
    assert compiler._detect_managed_components(code, 'esp32p4') == {}                      # an Arduino sketch: the core brings them
    assert compiler._detect_managed_components(code, 'esp32c6', plain_idf=True) == {}      # a chip with a radio of its own
    assert compiler._detect_managed_components('void app_main(void) {}\n', 'esp32p4', plain_idf=True) == {}


# ── Messages ─────────────────────────────────────────────────────────────────


def test_old_bluetooth_sketch_is_seen():
    code = '#include <BLEDevice.h>\n#include <BLEServer.h>\n// #include <BLE2902.h>\nvoid setup() {}\n'
    assert messages.old_bluetooth_headers(code) == ['BLEDevice.h', 'BLEServer.h']
    text = messages.old_bluetooth_message(['BLEDevice.h'], '4.0.0')
    assert '<BLE.h>' in text and 'BLE/MIGRATION.md' in text


def test_another_bluetooth_library_is_not_the_old_one():
    assert messages.old_bluetooth_headers('#include <ArduinoBLE.h>\n#include <BLEDevice.h>\n') == []
    assert messages.old_bluetooth_headers('#include <NimBLEDevice.h>\n') == []
    assert messages.old_bluetooth_headers('#include "BLEDevice.h"\n', {'BLEDevice.h'}) == []
    assert messages.old_bluetooth_headers('#include <BLE.h>\n') == []


@pytest.mark.parametrize(
    ('body', 'noted'),
    [
        ('HTTPClient http; http.begin("https://example.com/");', True),
        ('HTTPClient http; http.setInsecure(); http.begin("https://example.com/");', False),
        ('HTTPClient http; http.useBuiltinCACertBundle(); http.begin("https://example.com/");', False),
        ('WiFiClientSecure c; c.setCACert(ca); HTTPClient http; http.begin(c, "https://example.com/");', False),
        ('HTTPClient http; http.begin("http://example.com/");', False),
        ('HTTPClient http; // http.setInsecure();\n http.begin("https://example.com/");', True),
    ],
)
def test_https_without_certificate_settings(body, noted):
    assert messages.https_without_trust('#include <HTTPClient.h>\nvoid setup() { ' + body + ' }\n') is noted


def test_https_note_needs_httpclient():
    assert messages.https_without_trust('const char *u = "https://example.com/";\n') is False


def test_a_removed_driver_header_is_not_called_a_missing_library():
    """ESP32Servo 3.2.1 on an ESP32-S3 includes <driver/mcpwm.h>, which ESP-IDF 6 removed. The answer used to be
    "install the library it belongs to"."""
    stderr = (
        'user_libs/ESP32Servo/src/ESP32PWM.h:52:10: fatal error: driver/mcpwm.h: No such file or directory\n'
        "HINT: The legacy MCPWM driver is removed. It should be replaced by 'driver/mcpwm_prelude' in the 'esp_driver_mcpwm' component.\n"
    )
    out = ESPIDFCompiler._explain_missing_headers({'error': 'build failed', 'stderr': stderr}, ['mcpwm.h'], {'mcpwm.h': {}})
    first, second = out['error'].splitlines()[:2]
    assert first == '<driver/mcpwm.h> does not exist in this version of ESP-IDF and the Arduino core:'
    assert second.startswith('HINT: The legacy MCPWM driver is removed.')
    assert 'install the one it belongs to' not in out['error']


def test_a_missing_library_header_still_says_so():
    stderr = 'sketch.ino.cpp:3:10: fatal error: Button.h: No such file or directory\n'
    out = ESPIDFCompiler._explain_missing_headers({'error': 'build failed', 'stderr': stderr}, ['Button.h'], {'Button.h': {}})
    assert out['error'].startswith('<Button.h>: none of the libraries in this project provides it. No installed library provides it')


def test_our_hints(tmp_path):
    hints = messages.build_hints("main.c:5:3: error: 'ADC_ATTEN_DB_11' undeclared (first use in this function)", str(tmp_path))
    assert hints == ["HINT: 'ADC_ATTEN_DB_11' was removed in ESP-IDF 6. Use ADC_ATTEN_DB_12."]


def test_hints_of_the_installed_esp_idf_come_first(tmp_path):
    actions = tmp_path / 'tools' / 'idf_py_actions'
    actions.mkdir(parents=True)
    (actions / 'hints.yml').write_text(
        '-\n    re: "fatal error: driver/adc.h: No such file"\n'
        '    hint: "The legacy ADC driver is removed. For more information run \'idf.py docs -sp x.html\'."\n'
    )
    hints = messages.build_hints('main.c:1:10: fatal error: driver/adc.h: No such file or directory', str(tmp_path))
    assert hints == ['HINT: The legacy ADC driver is removed.']


def test_arduino_code_in_an_esp_idf_project_is_said_only_there(tmp_path):
    error = 'main.c:1:10: fatal error: WiFi.h: No such file or directory'
    assert messages.build_hints(error, str(tmp_path), 'arduino') == []
    assert 'this project is in ESP-IDF mode' in messages.build_hints(error, str(tmp_path), 'espidf')[0]
    assert 'defines app_main()' in messages.build_hints(error, str(tmp_path), 'app_main')[0]


def test_a_project_cannot_bring_its_own_hint_rules(tmp_path):
    """Rules are regular expressions that run on the server: only the installed tree and our own file are read."""
    (tmp_path / 'build').mkdir()
    (tmp_path / 'build' / 'hints.yml').write_text('-\n    re: "error"\n    hint: "from the project"\n')
    (tmp_path / 'main').mkdir()
    (tmp_path / 'main' / 'hints.yml').write_text('-\n    re: "error"\n    hint: "from the project"\n')
    assert messages.build_hints('x.c:1:1: error: something', str(tmp_path)) == []
