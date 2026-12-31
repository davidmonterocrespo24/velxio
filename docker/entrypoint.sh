#!/bin/bash
set -e

# Auto-generate SECRET_KEY if not provided so the app boots out-of-the-box
# without requiring the user to create backend/.env first. Persists in the
# data volume so JWTs survive container restarts.
if [ -z "$SECRET_KEY" ]; then
    SECRET_FILE="${DATA_DIR:-/app/data}/.secret_key"
    mkdir -p "$(dirname "$SECRET_FILE")"
    if [ ! -f "$SECRET_FILE" ]; then
        echo "🔑 No SECRET_KEY provided — generating one (saved to $SECRET_FILE)"
        head -c 48 /dev/urandom | base64 | tr -d '\n' > "$SECRET_FILE"
    fi
    export SECRET_KEY="$(cat "$SECRET_FILE")"
fi

# Ensure arduino-cli config and board manager URLs are set up
if [ ! -f /root/.arduino15/arduino-cli.yaml ]; then
    echo "📦 Initializing arduino-cli config..."
    arduino-cli config init 2>/dev/null || true
    arduino-cli config add board_manager.additional_urls \
        https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json 2>/dev/null || true
    arduino-cli config add board_manager.additional_urls \
        https://raw.githubusercontent.com/espressif/arduino-esp32/gh-pages/package_esp32_index.json 2>/dev/null || true
    # ATTinyCore (Spence Konde) — needed for ATtiny85 FQBNs.
    # Without this URL `core install ATTinyCore:avr` fails with
    #   "Platform 'ATTinyCore:avr' not found: platform not installed".
    # See https://github.com/SpenceKonde/ATTinyCore
    arduino-cli config add board_manager.additional_urls \
        http://drazzy.com/package_drazzy.com_index.json 2>/dev/null || true
fi

# STM32duino (STMicroelectronics:stm32), needed for the STM32 boards' FQBNs.
# Without this URL `core install STMicroelectronics:stm32` fails with
#   "Platform 'STMicroelectronics:stm32' not found: platform not installed".
# Registered only where STM32 can actually run: STM32 emulation is a paid
# feature of velxio.dev and Velxio Desktop, and the self-hosted image has no
# emulator for it, so the ~350 MB toolchain would only ever be downloaded to
# compile sketches nothing can execute.
# Outside the block above because there may be a config file without it: an
# older volume's, or the one an image's build wrote. Adding a URL that is there
# already leaves one copy of it.
if [ "${ENABLE_PRO:-}" = "true" ] || [ "${VELXIO_INSTALL_STM32:-}" = "1" ]; then
    arduino-cli config add board_manager.additional_urls \
        https://raw.githubusercontent.com/stm32duino/BoardManagerFiles/main/package_stmicroelectronics_index.json 2>/dev/null || true
fi

# Seed board-manager indexes vendored into the image (issue #254).
# A /root/.arduino15 volume created by an older image can lack an index
# file that the config references; arduino-cli then fails instance init
# outright, which breaks EVERY compile — not just the boards from that
# index. A stale index is harmless, a missing one is fatal, so copy any
# vendored index the volume does not already have. `core update-index`
# below still refreshes whatever is reachable.
if [ -d /opt/arduino15-seed ]; then
    for seed in /opt/arduino15-seed/package_*.json; do
        [ -f "$seed" ] || continue
        dest="/root/.arduino15/$(basename "$seed")"
        if [ ! -f "$dest" ]; then
            echo "Seeding board index $(basename "$seed") (missing from volume)"
            cp "$seed" "$dest"
        fi
    done
fi

# Install missing cores.
# ESP32 builds use ESP-IDF and the Arduino core of docker/espidf/versions.env
# (the velxio.dev pair); the arduino-cli core below is only the fallback when
# ESP-IDF is absent.
arduino-cli core update-index 2>/dev/null || true
arduino-cli core install arduino:avr 2>/dev/null || true
arduino-cli core install rp2040:rp2040 2>/dev/null || true
arduino-cli core install ATTinyCore:avr@1.4.1 2>/dev/null || true
# STM32 (STMicroelectronics:stm32) is paid-only (velxio.dev + Velxio Desktop),
# and the OSS image cannot emulate it at all, so its toolchain (xpack gcc
# 271 MiB + core + SVD, ~350 MiB from GitHub releases) is not pulled here.
# The pro image sets ENABLE_PRO=true; a self-hoster who really wants the
# compiler can opt in with VELXIO_INSTALL_STM32=1 (compile only, no run).
# One version, compared at every start: an install that names none replaces the
# core with the newest release, so a restart would change it under every user.
# The simulator's STM32 pin tables hold this version's pins: a newer core goes
# in together with them.
if [ "${ENABLE_PRO:-}" = "true" ] || [ "${VELXIO_INSTALL_STM32:-}" = "1" ]; then
    STM32_CORE_VERSION=3.1.0
    STM32_VER=$(arduino-cli core list 2>/dev/null | grep '^STMicroelectronics:stm32 ' | awk '{print $2}')
    if [ "$STM32_VER" != "$STM32_CORE_VERSION" ]; then
        echo "STM32 core is ${STM32_VER:-not installed}, need ${STM32_CORE_VERSION} - installing..."
        arduino-cli core install "STMicroelectronics:stm32@${STM32_CORE_VERSION}" \
            || echo "WARNING: STM32 core ${STM32_CORE_VERSION} could not be installed; starting with ${STM32_VER:-none}"
    fi
fi

# ESP32 compilation now uses ESP-IDF instead of arduino-cli.
# arduino-cli ESP32 core is no longer needed for QEMU-compatible builds.
# If ESP-IDF is not available, fall back to arduino-cli ESP32 core.
if [ -f /opt/esp-idf/export.sh ]; then
    # The compile service sets up each build's environment itself (tools on
    # PATH, the Python environment, ESP_IDF_VERSION), so nothing here depends
    # on export.sh: it used to be sourced with its failures hidden, and a tool
    # it missed took the ESP32-P4's builds with it.
    echo "ESP-IDF $(cat /opt/esp-idf/version.txt 2>/dev/null || echo 'unknown'), Arduino core $(cat /opt/arduino-esp32/version.txt 2>/dev/null || echo 'unknown')"
else
    echo "⚠️  ESP-IDF not found — falling back to arduino-cli for ESP32"
    # The release of the board manager index that the image's own core starts
    # from (docker/espidf/versions.env). One version, compared at every start:
    # an install that names none takes the newest release that day.
    ESP32_CORE_VERSION=4.0.0
    ESP32_VER=$(arduino-cli core list 2>/dev/null | grep esp32:esp32 | awk '{print $2}')
    if [ -z "$ESP32_VER" ]; then
        echo "Installing ESP32 core ${ESP32_CORE_VERSION}..."
        arduino-cli core install esp32:esp32@${ESP32_CORE_VERSION}
    elif [[ "$ESP32_VER" != ${ESP32_CORE_VERSION} ]]; then
        echo "ESP32 core is $ESP32_VER, need ${ESP32_CORE_VERSION} - reinstalling..."
        arduino-cli core install esp32:esp32@${ESP32_CORE_VERSION}
    fi
fi

# Start FastAPI backend in the background on port 8001
echo "🚀 Starting Velxio Backend..."
uvicorn app.main:app --host 127.0.0.1 --port 8001 &
UVICORN_PID=$!

# Wait for backend to be healthy before starting nginx
sleep 2

# Start Nginx in the background (not exec — we need to monitor both)
echo "🌐 Starting Nginx Web Server on port 80..."
nginx -g "daemon off;" &
NGINX_PID=$!

# Exit as soon as either process dies so Docker can restart the container.
# wait -n requires bash 4.3+ (standard on Debian Bullseye / Ubuntu 20.04+).
wait -n $UVICORN_PID $NGINX_PID
EXIT_CODE=$?

echo "⚠️  A process exited (code $EXIT_CODE) — shutting down container"
kill $UVICORN_PID $NGINX_PID 2>/dev/null || true
wait $UVICORN_PID $NGINX_PID 2>/dev/null || true
exit $EXIT_CODE
