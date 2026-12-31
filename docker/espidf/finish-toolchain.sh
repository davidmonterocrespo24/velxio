#!/bin/sh
# Second half of the toolchain install, run in the image that serves, after /opt/esp-idf and /root/.espressif were
# copied from the build stage: finish-toolchain.sh <path of ldgen_cache.py>
set -eu
IDF=/opt/esp-idf

# The linker script generator parses every component's linker.lf at each build; its output depends on its inputs
# only, so a small script in front of it keeps the answers. A miss runs Espressif's script, kept as ldgen_upstream.py.
# A tree without ldgen.py is a broken image, not a reason to skip this.
test -f "$IDF/tools/ldgen/ldgen.py"
mv "$IDF/tools/ldgen/ldgen.py" "$IDF/tools/ldgen/ldgen_upstream.py"
install -m 755 "$1" "$IDF/tools/ldgen/ldgen.py"

# The build stage made ESP-IDF's Python environment with its own Python. A venv belongs to one Python version, and
# ESP-IDF's cmake looks for the environment named after the Python that runs it: make it again with this image's.
rm -rf /root/.espressif/python_env /root/.espressif/espidf.constraints.*.txt
cd "$IDF"
./tools/idf_tools.py install-python-env
find /root/.espressif -name '*.tar.*' -delete 2>/dev/null || true
ls -d /root/.espressif/python_env/idf*_env
