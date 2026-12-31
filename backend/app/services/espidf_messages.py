"""What the compile service says to the user about a build, beyond the compiler's own text.

- The answer for a sketch written for the Bluetooth library of Arduino core 3, given before any build.
- A note for a sketch that opens an https address with HTTPClient and sets nothing about certificates.
- ESP-IDF's own hints (the HINT: lines that idf.py prints under an error), and a few of ours.

Nothing here changes what is built.
"""
from __future__ import annotations

import functools
import logging
import re
from pathlib import Path

logger = logging.getLogger(__name__)

# A string or a comment, whichever starts first: a "https://..." inside a string is not a comment.
_STRING_OR_COMMENT = re.compile(r'"(?:\\.|[^"\\\n])*"|\'(?:\\.|[^\'\\\n])*\'|/\*.*?\*/|//[^\n]*', re.S)


def _without_comments(code: str) -> str:
    return _STRING_OR_COMMENT.sub(lambda m: m.group(0) if m.group(0)[0] in '"\'' else ' ', code)


_INCLUDE = re.compile(r'^[ \t]*#[ \t]*include[ \t]*[<"]([^>"]+)[>"]', re.M)

# Headers of the Bluetooth libraries of Arduino core 3 that a sketch can no longer include with core 4: the BLE
# library was written again around one header, BLE.h, and BluetoothSerial lost its scan classes.
OLD_BLUETOOTH_HEADERS = frozenset({
    'BLE2901.h', 'BLE2902.h', 'BLE2904.h', 'BLEAddress.h', 'BLEAdvertisedDevice.h', 'BLEAdvertising.h',
    'BLEBeacon.h', 'BLECharacteristic.h', 'BLEClient.h', 'BLEConnInfo.h', 'BLEDescriptor.h', 'BLEDevice.h',
    'BLEEddystoneTLM.h', 'BLEEddystoneURL.h', 'BLEExceptions.h', 'BLEHIDDevice.h', 'BLERemoteCharacteristic.h',
    'BLERemoteDescriptor.h', 'BLERemoteService.h', 'BLEScan.h', 'BLESecurity.h', 'BLEServer.h', 'BLEService.h',
    'BLEUUID.h', 'BLEUtils.h', 'BLEValue.h', 'BTAdvertisedDevice.h', 'BTScan.h',
})
# Libraries that carry headers of the same names: a sketch that includes one of these means that library.
_OTHER_BLUETOOTH_LIBRARIES = ('ArduinoBLE.h', 'NimBLEDevice.h')


def _includes(code: str) -> list[str]:
    return _INCLUDE.findall(_without_comments(code))


def old_bluetooth_headers(code: str, own_names: set[str] | frozenset[str] = frozenset()) -> list[str]:
    """The old Bluetooth headers this source includes, in order; none when the project carries a file of that name
    or names another Bluetooth library."""
    includes = _includes(code)
    if any(h in _OTHER_BLUETOOTH_LIBRARIES for h in includes):
        return []
    found: list[str] = []
    for header in includes:
        if header in OLD_BLUETOOTH_HEADERS and header not in own_names and header not in found:
            found.append(header)
    return found


def old_bluetooth_message(headers: list[str], core_version: str) -> str:
    serial = [h for h in headers if h.startswith('BT')]
    guide = 'BluetoothSerial/MIGRATION.md' if serial and len(serial) == len(headers) else 'BLE/MIGRATION.md'
    return (
        f"'{headers[0]}' is a header of the Bluetooth library of Arduino core 3. This server builds with Arduino core "
        f"{core_version}, where that library was written again: the old headers are gone, a sketch includes "
        "<BLE.h> alone and starts with BLE.begin(\"name\"). A real board programmed with core 4 needs the same "
        "change. Espressif's guide, with every old name and its new one: "
        f"https://github.com/espressif/arduino-esp32/blob/master/libraries/{guide}"
    )


_HTTPS_TRUST = re.compile(
    r'setInsecure|useBuiltinCACertBundle|setCACert|setCACertBundle|setCertificate|setCertStore|setPreSharedKey|'
    r'NetworkClientSecure|WiFiClientSecure'
)


def https_without_trust(code: str) -> bool:
    """True for a sketch that uses HTTPClient with an https address and names no way to trust the server.

    With Arduino core 4 such a request is refused at once (it returns -1), on a real board as well: the core no
    longer skips the certificate check by itself."""
    code = _without_comments(code)
    if 'HTTPClient.h' not in _INCLUDE.findall(code):
        return False
    return 'https://' in code and not _HTTPS_TRUST.search(code)


HTTPS_NOTE = (
    'this sketch opens an https address with HTTPClient and sets nothing about certificates. With Arduino core 4 '
    'every such request fails at once (it returns -1), as on a real board. Before begin(), call '
    'http.setInsecure() to accept any server, or http.useBuiltinCACertBundle() to check it against the '
    "core's certificate bundle."
)


@functools.lru_cache(maxsize=4)
def _hint_rules(idf_path: str) -> tuple[dict, ...]:
    """ESP-IDF's rules (tools/idf_py_actions/hints.yml and the hints.yml of its components), then ours. Read from the
    installed tree only, never from a build folder: a project's own hints.yml would be the user's regular
    expressions."""
    try:
        import yaml
    except ImportError:  # the hints are an extra: a server without PyYAML builds as before
        logger.info('[espidf] PyYAML is not installed; no build hints')
        return ()
    files: list[Path] = []
    if idf_path:
        root = Path(idf_path)
        files.append(root / 'tools' / 'idf_py_actions' / 'hints.yml')
        files += sorted(root.glob('components/*/hints.yml'))
    files.append(Path(__file__).with_name('espidf_hints.yml'))
    rules: list[dict] = []
    for path in files:
        try:
            loaded = yaml.safe_load(path.read_text(encoding='utf-8'))
        except (OSError, yaml.YAMLError) as exc:
            logger.info(f'[espidf] hints file {path} not used: {exc}')
            continue
        rules += [r for r in loaded or [] if isinstance(r, dict) and r.get('re') and r.get('hint')]
    return tuple(rules)


# A hint may end with a pointer to a command nobody can run here.
_IDF_PY_SENTENCE = re.compile(r"\s*[^.]*\bidf\.py\b[^.]*(?:\.html'?)?\.?")


_ESP_IDF_MODE = 'this project is in ESP-IDF mode'


def build_hints(output: str, idf_path: str, mode: str = 'arduino', limit: int = 6) -> list[str]:
    """The HINT: lines for the errors in `output`, the way idf.py finds them: each rule is one regular expression
    over the output with its line ends taken out.

    `mode` is 'arduino', 'espidf' (the ESP-IDF language) or 'app_main' (an Arduino project whose sketch defines
    app_main and is therefore built as an ESP-IDF program). The rules about Arduino code in an ESP-IDF project are
    for the last two only."""
    rules = _hint_rules(idf_path)
    if not rules or not output.strip():
        return []
    text = ' '.join(line.strip() for line in output.splitlines() if line.strip())
    hints: list[str] = []

    def add(message: str) -> None:
        message = _IDF_PY_SENTENCE.sub('', message).replace('``', "'").strip()
        if mode == 'app_main':
            message = message.replace(_ESP_IDF_MODE, 'this sketch defines app_main(), which makes it an ESP-IDF program')
            message = message.replace('Set the project to Arduino', 'Take app_main() out to build it as an Arduino sketch')
        if message and message not in hints:
            hints.append(message)

    for rule in rules:
        if _ESP_IDF_MODE in rule['hint'] and mode == 'arduino':
            continue
        try:
            if rule.get('variables'):
                for variables in rule['variables']:
                    if re.search(rule['re'].format(*variables['re_variables']), text):
                        add(rule['hint'].format(*variables['hint_variables']))
            else:
                match = re.search(rule['re'], text)
                if match:
                    extra = ', '.join(g for g in match.groups() if g) if rule.get('match_to_output') else ''
                    add(rule['hint'].format(extra))
        except (re.error, KeyError, IndexError, TypeError):
            continue  # one bad rule does not take the others with it
        if len(hints) >= limit:
            break
    return [f'HINT: {h}' for h in hints[:limit]]
