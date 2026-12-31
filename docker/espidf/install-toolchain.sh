#!/bin/sh
# Installs ESP-IDF, its compilers and the Arduino core under /opt and /root/.espressif, at the versions of versions.env.
# Every image that compiles for an ESP32 runs this one script, so they cannot drift apart.
# Needs: git, wget, python3 with venv, cmake, ninja. Run it in a build stage; finish-toolchain.sh runs in the final one.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
. "$here/versions.env"
IDF=/opt/esp-idf
CORE=/opt/arduino-esp32

git clone -q -b "$ESP_IDF_TAG" --recursive --depth=1 --shallow-submodules https://github.com/espressif/esp-idf.git "$IDF"
cd "$IDF"
# ESP-IDF reads this file when the tree has no .git: it is what ESP.getSdkVersion() and IDF_VER say.
git describe --always --tags --abbrev=8 > version.txt
./install.sh "$ESP_IDF_CHIPS"

# Two repairs of ESP-IDF's own files. Each one stops the build if the text it expects is not there.
python3 - "$IDF" <<'PY'
import sys
from pathlib import Path
idf = Path(sys.argv[1])

def replace_once(path, old, new):
    text = path.read_text()
    if text.count(old) != 1:
        sys.exit(f'install-toolchain: {path} no longer has the text this repair expects')
    path.write_text(text.replace(old, new))

# 1. A check that compares every source file with every component, prints warnings only, has no switch, and more than
#    doubles the configure step of an Arduino project (measured: 81 s against 39 s).
replace_once(idf / 'CMakeLists.txt',
             '    __component_validation_run_checks()\n',
             '    # __component_validation_run_checks()  (switched off in this image: warnings only, and half of the configure time)\n')
# 2. The chip's own SPI names (VSPI_HOST, HSPI_HOST, SPI_HOST) are hidden: the general folder comes before the chip's,
#    and the chip's header reaches the general one with #include_next. ESP-IDF's master branch has this order.
replace_once(idf / 'components/esp_hal_gpspi/CMakeLists.txt',
             'set(includes "include")\n\n'
             'if(EXISTS "${CMAKE_CURRENT_LIST_DIR}/${target}/include")\n'
             '    list(APPEND includes "${target}/include")\n'
             'endif()\n',
             'set(includes)\n\n'
             'if(EXISTS "${CMAKE_CURRENT_LIST_DIR}/${target}/include")\n'
             '    list(APPEND includes "${target}/include")\n'
             'endif()\n'
             'list(APPEND includes "include")\n')
PY
rm -rf .git docs examples

git clone -q --filter=tree:0 --no-checkout https://github.com/espressif/arduino-esp32.git "$CORE"
cd "$CORE"
git -c advice.detachedHead=false checkout -q "$ARDUINO_CORE_REF"
git describe --always --tags --abbrev=8 > version.txt
if [ "$(cat version.txt)" != "$ARDUINO_CORE_VERSION" ]; then
    echo "install-toolchain: the core is $(cat version.txt), versions.env says $ARDUINO_CORE_VERSION" >&2; exit 1
fi
# Exact versions for the components the core downloads, and no speech component (pin_components.py).
if [ "$(sha256sum idf_component.yml | cut -d' ' -f1)" != "$ARDUINO_CORE_MANIFEST_SHA256" ]; then
    echo "install-toolchain: the core's idf_component.yml changed: make core-idf_component.yml again" >&2; exit 1
fi
cp "$here/core-idf_component.yml" idf_component.yml
rm -rf .git

# TinyUSB, for a board whose Serial is the USB OTG port.
"$here/fetch-tinyusb.sh" /opt/arduino-tinyusb

# mkspiffs (the arduino-esp32 0.2.3 flavour) writes uploaded files into the SPIFFS image at compile time. Without it the
# service ships an empty partition, SPIFFS.begin() formats it, and the user's files never appear. The service looks for
# it under IDF_TOOLS_PATH at tools/mkspiffs/*/mkspiffs/mkspiffs.
work=$(mktemp -d)
mkdir -p /root/.espressif/tools/mkspiffs/0.2.3/mkspiffs
wget -qO "$work/mkspiffs.tgz" https://github.com/igrr/mkspiffs/releases/download/0.2.3/mkspiffs-0.2.3-arduino-esp32-linux64.tar.gz
tar -xzf "$work/mkspiffs.tgz" -C "$work"
install -m 755 "$work/mkspiffs-0.2.3-arduino-esp32-linux64/mkspiffs" /root/.espressif/tools/mkspiffs/0.2.3/mkspiffs/mkspiffs
rm -rf "$work"

find /root/.espressif -name '*.tar.*' -delete 2>/dev/null || true
rm -rf /root/.espressif/dist
echo "install-toolchain: ESP-IDF $(cat "$IDF/version.txt"), Arduino core $(cat "$CORE/version.txt")"
