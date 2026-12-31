#!/bin/sh
# fetch-tinyusb.sh <folder>: the component `arduino_tinyusb` of Espressif's library builder, with TinyUSB's sources
# inside it, at the commits of versions.env. Called by install-toolchain.sh with /opt/arduino-tinyusb.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
. "$here/versions.env"
dest=$1
work=$(mktemp -d)
# One commit of each repository, in one pack (a clone that fetches file by file takes minutes here).
fetch_commit() {
    git init -q "$2"
    git -C "$2" remote add origin "$1"
    git -C "$2" fetch -q --depth 1 origin "$3"
}
fetch_commit https://github.com/espressif/esp32-arduino-lib-builder.git "$work/builder" "$ARDUINO_LIB_BUILDER_REF"
git -C "$work/builder" checkout -q FETCH_HEAD -- components/arduino_tinyusb
mkdir -p "$dest"
rm -rf "$dest/arduino_tinyusb"
cp -r "$work/builder/components/arduino_tinyusb" "$dest/arduino_tinyusb"
fetch_commit https://github.com/hathach/tinyusb.git "$work/tinyusb" "$TINYUSB_REF"
# The sources, and of hw/bsp only the files that every board shares: the build reads that folder as an include
# folder, never a board's own files (hundreds of boards of other vendors).
shared=$(git -C "$work/tinyusb" ls-tree FETCH_HEAD hw/bsp/ | awk '$2 == "blob" { print $4 }')
# shellcheck disable=SC2086
git -C "$work/tinyusb" checkout -q FETCH_HEAD -- src LICENSE $shared
mkdir -p "$dest/arduino_tinyusb/tinyusb/hw"
cp -r "$work/tinyusb/src" "$work/tinyusb/LICENSE" "$dest/arduino_tinyusb/tinyusb/"
cp -r "$work/tinyusb/hw/bsp" "$dest/arduino_tinyusb/tinyusb/hw/bsp"
# The library builder names the core's component "arduino". Here it is named after its folder, arduino-esp32.
f="$dest/arduino_tinyusb/CMakeLists.txt"
if [ "$(grep -c 'set(priv_requires arduino main)' "$f")" != 1 ]; then
    echo "fetch-tinyusb: $f no longer has the line this script changes" >&2; exit 1
fi
sed -i 's/set(priv_requires arduino main)/set(priv_requires arduino-esp32 main)/' "$f"
printf 'lib-builder %s\ntinyusb %s\n' "$ARDUINO_LIB_BUILDER_REF" "$TINYUSB_REF" > "$dest/arduino_tinyusb/version.txt"
rm -rf "$work"
echo "fetch-tinyusb: $(du -sh "$dest/arduino_tinyusb" | cut -f1) in $dest/arduino_tinyusb"
