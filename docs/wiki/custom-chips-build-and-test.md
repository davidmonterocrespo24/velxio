# Custom Chips — Build & Test guide

Toolchain setup, compilation pipeline, and testing — both the in-app
"Compile" button and the local sandbox suite (70+ regression tests).

---

## Table of contents

- [Toolchain at a glance](#toolchain-at-a-glance)
- [Installing WASI-SDK](#installing-wasi-sdk)
- [Compiling a single chip](#compiling-a-single-chip)
- [Compiling via the backend API](#compiling-via-the-backend-api)
- [The sandbox test suite](#the-sandbox-test-suite)
- [Multi-board validation suite](#multi-board-validation-suite)
- [Writing tests for your own chip](#writing-tests-for-your-own-chip)
- [Troubleshooting](#troubleshooting)

---

## Toolchain at a glance

The whole compilation pipeline is **two open-source tools** plus our header:

| Component | What it does | License |
|---|---|---|
| **clang** (from WASI-SDK) | Compiles C → WebAssembly | Apache 2.0 |
| **wasi-libc** (from WASI-SDK) | C standard library (`malloc`, `printf`, `memset`, …) | MIT |
| **`velxio-chip.h`** | The Velxio chip API header | MIT (Velxio) |

No third-party simulator code is involved. The Velxio backend Docker image
bundles WASI-SDK at `/opt/wasi-sdk` automatically; for local dev you install
it once.

---

## Installing WASI-SDK

WASI-SDK is a single tarball with everything needed: clang, wasi-libc,
runtime libraries.

Releases: <https://github.com/WebAssembly/wasi-sdk/releases>

### Linux / macOS

```bash
cd /opt
sudo curl -L https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-22/wasi-sdk-22.0-linux.tar.gz \
   | sudo tar -xz
sudo mv wasi-sdk-22.0 wasi-sdk
echo 'export WASI_SDK=/opt/wasi-sdk' >> ~/.bashrc
export WASI_SDK=/opt/wasi-sdk
```

### Windows (PowerShell)

```powershell
$ErrorActionPreference = 'Stop'
$tmp = "$env:TEMP\wasi-sdk.tar.gz"
Invoke-WebRequest `
  https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-22/wasi-sdk-22.0-mingw.tar.gz `
  -OutFile $tmp
tar -xzf $tmp -C C:\
Move-Item C:\wasi-sdk-22.0 C:\wasi-sdk
[Environment]::SetEnvironmentVariable('WASI_SDK', 'C:\wasi-sdk', 'User')
$env:WASI_SDK = 'C:\wasi-sdk'
```

Reopen your terminal so the env var sticks, then verify:

```bash
$WASI_SDK/bin/clang --version
# clang version 22.x ... Target: wasm32-unknown-wasip1
```

If your installed version reports a different default target, pass
`--target=wasm32-unknown-wasip1` explicitly (the compile script already does).

### Verify the backend has it

When the backend is running:

```bash
curl http://localhost:8001/api/compile-chip/status
# {"available":true,"wasi_sdk":"/opt/wasi-sdk","sdk_include":"/app/sdk","sdk_version":"3f9c0a1b2d4e5f60"}
```

If `available: false`, set `WASI_SDK` and restart uvicorn, or rebuild the
Docker image.

---

## Compiling a single chip

The exact command Velxio uses internally:

```bash
$WASI_SDK/bin/clang \
  --target=wasm32-unknown-wasip1 \
  -O2 \
  -nostartfiles \
  -Wl,--import-memory \
  -Wl,--export-table \
  -Wl,--no-entry \
  -Wl,--export=chip_setup \
  -Wl,--export=__stack_pointer \
  -Wl,--allow-undefined \
  -I /path/to/sdk/include \
  mychip.c -o mychip.wasm
```

### Each flag explained

| Flag | Why |
|---|---|
| `--target=wasm32-unknown-wasip1` | Backend = WASM, libc = WASI preview-1 |
| `-O2` | Reasonable optimisation; `-Os` is fine too if you want smaller |
| `-nostartfiles` | No `crt0` — the chip has no `main()` |
| `-Wl,--import-memory` | The host provides the WASM linear memory |
| `-Wl,--export-table` | Exposes the function table so the host can invoke C function pointers (used for I2C / SPI / pin-watch callbacks) |
| `-Wl,--no-entry` | No `_start` function, only exports |
| `-Wl,--export=chip_setup` | Guarantees `chip_setup` survives DCE if linker is aggressive |
| `-Wl,--export=__stack_pointer` | Lets the simulator put the chip's C stack back after a callback fails. A failure (a failed `assert`, a bad pointer) leaves the stack pointer where it happened; without this, a chip that fails thousands of times runs its stack into its own data |
| `-Wl,--allow-undefined` | Treat unresolved `vx_*` symbols as WASM imports (the host provides them) |

### Convenience scripts

The sandbox ships ready-to-use scripts:

```bash
# Linux/macOS
bash test/test_custom_chips/scripts/compile-chip.sh \
     mychip.c fixtures/mychip.wasm

# Windows
.\test\test_custom_chips\scripts\compile-chip.ps1 `
     mychip.c fixtures\mychip.wasm
```

Both auto-discover `WASI_SDK` from common install paths.

---

## Compiling via the backend API

When the Custom Chip designer in the UI says "Compile", it `POST`s to:

```
POST /api/compile-chip/
Content-Type: application/json

{
  "source": "<full chip.c text>",
  "chip_json": "<full chip.json text — currently ignored, future use>"
}
```

Response:

```json
{
  "success": true,
  "wasm_base64": "AGFzbQEAAAAB...",
  "stdout": "",
  "stderr": "",
  "error": null,
  "byte_size": 63287,
  "sdk_version": "3f9c0a1b2d4e5f60"
}
```

On compile errors `success` is `false` and `stderr` contains the clang
output. The endpoint never returns 5xx — it surfaces compiler errors as
data so the UI can show them.

`sdk_version` names what the module is made of besides its source: a hash of
every file in the SDK folder (`velxio-chip.h` and whatever the image ships
beside it), the wasi-sdk's `VERSION` file and the compile flags. The editor
stores it on the chip next to the compiled module and compiles the chip again
when the server reports another one, so a header fix reaches projects saved
before it. If that rebuild fails (a login-gated server, or a header the chip
no longer compiles against), the chip keeps running the module from its last
build and the compile log says why.

You can also hit the endpoint manually:

```bash
curl -X POST http://localhost:8001/api/compile-chip/ \
  -H 'Content-Type: application/json' \
  -d "$(jq -Rn --rawfile s mychip.c '{source: $s}')"
```

A status endpoint reports availability:

```bash
curl http://localhost:8001/api/compile-chip/status
```

---

## Tests in this repository

The chip tests that run in CI live next to the code:

| Where | What | Run |
|---|---|---|
| `frontend/src/__tests__/chip*.test.ts`, `chipbus-*.test.ts`, `chipnets-*.test.ts`, `customchip-*.test.ts` | Browser runtime: chip.json normalisation, the bus kernel and nets, UART bit-bang, .vlx round trip, the ESP32 hosting seam, the net description sent to the ESP32 worker | `cd frontend && npx vitest run src/__tests__/chip` |
| `test/backend/unit/test_chip_nets.py`, `test_chip_uart_binding.py` | Backend `WasmChipRuntime`: `ChipNetBus` semantics, two real chips over a net, the UART attach (the config is kept, no UART number is chosen by the runtime, no `uart_map`) | `pytest test/backend/unit/test_chip_*.py` (needs `wasmtime`; the Docker image has it) |
| `test/fixtures/chip-nets/` | The SX1262 and KQ-130F models those backend cases load, with sources and a standalone self test | see its README |

## The sandbox test suite (maintainers' checkout)

> The sandbox below, the multi-board pytest suite and
> `test/test_chip_backend_runtime/` were pruned from this repository
> (commit `cd3fdded`, "prune research/exploration dirs not run by CI") and
> live on in the maintainers' velxio-prod checkout under `test/`. The
> instructions are kept because the sandbox is still the fastest way to
> develop a chip; the paths do not resolve in a plain OSS clone.

Velxio ships a Node.js sandbox at
`test/test_custom_chips/` (velxio-prod checkout) that mirrors the
production runtime. It uses the **same** chip API, the **same** I2C bus
manager, and the **same** `avr8js` instance the browser uses — all the
chips work identically.

### Quick start

```bash
cd test/test_custom_chips
npm install

# Build all 11 example chip fixtures (.wasm) — needs WASI-SDK
bash scripts/compile-all.sh

# Run the test suite
npm test
```

Expected output:

```
Test Files  26 passed (26)
Tests       70 passed (70)
```

### What it tests

| Layer | Tests |
|---|---|
| `PinManager` mirror | Edge dispatch, PWM, analog, unsubscribe (5 tests) |
| `I2CBus` mirror | TWI event handler, address routing, NACK (3 tests) |
| `AVRHarness` | `avr8js` boots a real `blink.hex` (2 tests) |
| `ChipRuntime` host imports | Surface check, missing-import error reporting (4 tests) |
| Single chip behavior | Each of the 11 example chips (3-5 tests each) |
| Multi-chip | Chained logic, two EEPROMs, mixed I2C+UART (4 tests) |
| AVR + chip integration | `avr8js` blink hex driving a real chip (3 tests) |
| Full E2E with `Wire.h` | Compiled Arduino sketch + 24C01 EEPROM (1 test) |
| API extras | OUTPUT_LOW/HIGH, pin_watch_stop, DAC (4 tests) |

### Running just one suite

```bash
npm run test:js     # JS-only (no WASM needed) — 14 tests
npm run test:e2e    # Tests requiring compiled .wasm — 7 tests
```

---

## Multi-board validation suite

The pytest suite at
`test/test_custom_chips_boards/` (velxio-prod checkout, see the note above)
exercises the **backend** services that custom chips depend on, across all
supported board families.

### Pre-requisites

- Backend running. By default the suite expects `http://127.0.0.1:8765`.
  Override with `VELXIO_BACKEND_URL`.
- For ESP32 tests: the lcgamboa `libqemu-xtensa.{dll,so}` must be at
  `backend/app/services/`. The Docker image bundles it; for local dev
  you can `docker cp` it from a running container.

### Running

```bash
cd /path/to/velxio
VELXIO_BACKEND_URL=http://127.0.0.1:8765 \
   pytest test/test_custom_chips_boards/ -v
```

Expected: 24 tests pass.

| Test file | Validates |
|---|---|
| `test_compile_endpoint.py` | All 11 chips compile via `/api/compile-chip` (14 tests) |
| `test_multi_board_sketch_compile.py` | Blink sketch builds for AVR/RP2040/ESP32 (5 tests) |
| `test_esp32_gpio_bridge.py` | ESP32 QEMU GPIO + serial round-trip via WS (2 tests) |
| `test_esp32_chip_i2c.py` | ESP32 sketch ↔ chip 24C01 EEPROM (Wire round-trip via backend WASM runtime) |
| `test_esp32_chip_uart.py` | ESP32 sketch ↔ chip ROT13 (Serial.write/read via backend WASM runtime) |
| `test_esp32_chip_spi.py` | ESP32 sketch ↔ chip 74HC595 (SPI byte + RCLK pin_watch + 8 GPIO outputs) |

The ESP32 tests skip cleanly if `libqemu-xtensa` is missing.

For pure-runtime tests (no QEMU, no WebSocket, just the Python WASM runtime in
isolation) this repository has `test/backend/unit/test_chip_nets.py` and
`test_chip_uart_binding.py` (see "Tests in this repository" above); the
older 11-case `test_wasm_runtime.py` covering GPIO, I2C, UART, SPI,
pin_watch and timers is in the velxio-prod checkout under
`test/test_chip_backend_runtime/`.

---

## Writing tests for your own chip

Inside the sandbox, drop a test file under
`test/test_custom_chips/test/chips/your_chip.test.js`:

```js
import { describe, it, expect } from 'vitest';
import { ChipInstance } from '../../src/ChipRuntime.js';
import { PinManager } from '../../src/PinManager.js';
import { loadChipWasm, chipWasmExists } from '../helpers.js';

const skip = !chipWasmExists('mychip');

describe('My chip', () => {
  it.skipIf(skip)('does the thing', async () => {
    const pm = new PinManager();
    const chip = await ChipInstance.create({
      wasm: loadChipWasm('mychip'),
      pinManager: pm,
      wires: new Map([['IN', 2], ['OUT', 3]]),
    });
    chip.start();

    pm.triggerPinChange(2, true);
    expect(pm.getPinState(3)).toBe(false);

    chip.dispose();
  });
});
```

For an I2C chip, instantiate an `I2CBus`:

```js
import { I2CBus } from '../../src/I2CBus.js';
import { makeFakeTwi, i2cWrite, i2cRead } from '../helpers.js';

const twi = makeFakeTwi();
const bus = new I2CBus(twi);
const chip = await ChipInstance.create({
  wasm: loadChipWasm('mychip'),
  pinManager: pm,
  i2cBus: bus,
  wires: new Map([['SDA', 18], ['SCL', 19]]),
});
chip.start();

i2cWrite(bus, twi, 0x50, [0x00, 0xAA]);          // pointer=0, data=0xAA
i2cWrite(bus, twi, 0x50, [0x00]);                // reset pointer
expect(i2cRead(bus, twi, 0x50, 1)).toEqual([0xAA]);
```

For a SPI chip, use `SPIBus`:

```js
import { SPIBus } from '../../src/SPIBus.js';

const spi = new SPIBus();
const chip = await ChipInstance.create({
  wasm: loadChipWasm('mychip'),
  pinManager: pm,
  spiBus: spi,
  wires: new Map([['SCK', 13], ['MOSI', 11], ['MISO', 12], ['CS', 10]]),
});
chip.start();

pm.triggerPinChange(10, false);                  // CS LOW
const responses = spi.transferBytes([0x01, 0xA0, 0x00]);
pm.triggerPinChange(10, true);                   // CS HIGH
expect(responses[2]).toBe(/* expected */);
```

For full E2E with a real Arduino sketch, see
`test/test_custom_chips/test/e2e/07_chip_eeprom_avr_e2e.test.js` (velxio-prod
checkout) — it loads a compiled `.hex` of `Wire.h` code into `avr8js` and runs the
chip alongside.

---

## Troubleshooting

### Compile errors

**`undefined symbol: vx_pin_register`**
You forgot `-Wl,--allow-undefined`. The compile scripts already include
this — if you're invoking clang manually, add the flag.

**`#include "velxio-chip.h" — file not found`**
You missed `-I path/to/sdk/include`. The header lives at
`test/test_custom_chips/sdk/include/velxio-chip.h` (sandbox) or
`backend/sdk/velxio-chip.h` (backend).

**`error: "vx_i2c_config must be 64 bytes"` (static assert)**
Your local header is out of sync with the runtime. Re-pull the latest
`velxio-chip.h` from `backend/sdk/`.

**`argument '--target=wasm32-wasi' is deprecated`**
You're using the old target name. The compile scripts use
`wasm32-unknown-wasip1` (the modern equivalent). Update your invocation.

### Errors the compile explains

The editor's compile (the toolbar's Compile and the chip's own Compile
button in the file explorer) writes a failed chip compile into the compile
console under the chip's name: first a sentence that says what to change,
then clang's own lines. A line that names a place in `chip.c`
(`chip.c:12:5: error: ...`) also marks that line in the editor.

A chip is linked with `--allow-undefined`, so some mistakes only show in the
linked module. The compile reads its imports and exports
(`backend/app/services/chip_module_check.py`) and refuses a chip no
simulator could start. Two build errors whose cause clang names in its own
terms get a sentence too: a chip without `chip_setup`, and a chip written
for Wokwi on a server without the Wokwi API.

| The compile says | What happened |
|---|---|
| `The chip has no chip_setup function, so the simulator cannot start it.` | No `void chip_setup(void)` (a chip written for Wokwi: no `chip_init`), or a C++ chip without `extern "C"`. |
| `The chip calls helper(), which is defined neither in the chip nor in the chip API.` | A function declared and never written, or a misspelt one. A chip may call only what `velxio-chip.h` declares `extern`. |
| `The chip calls sleep(), usleep() or nanosleep(), which a chip cannot use` | A chip never waits: start a timer and do the work in its callback. |
| `The chip calls fopen() or another file function, which a chip cannot use` | A chip has no files: keep the data in the source, the ROM or the chip's storage. |
| `The chip exports two functions named chip_setup, so no simulator can load it.` | `export_name("chip_setup")` on a second function. wasm-ld links the two exports without a word. |
| `This server's chip SDK has no wokwi-api.h (the Wokwi chip API), so a chip written for Wokwi does not compile here.` | The open-source server's SDK is `velxio-chip.h` alone. Write the chip with it: the [C API Reference](custom-chips-api-reference.md) lists every call. |

The simulators provide a chip the functions `velxio-chip.h` declares and
the WASI calls `printf`, `malloc`, `rand` and `time()` need;
`test/backend/unit/test_chip_compile_messages.py` checks that both
runtimes define exactly those.

### Runtime errors

What a chip says while it runs goes to the **Output** panel, under the
chip's own group (its name, the group its compile lines use), whether the
chip runs in the tab or, on an ESP32 or STM32 board, in the backend worker:

- its `vx_log` and `printf` lines (the panel keeps the last 200 of each chip);
- a chip that did not start: the reason, and the chip is outlined in red on
  the canvas with the same sentence on hover;
- an error in one of its callbacks while it runs, in the terms of its C code,
  with the function it stopped in and the one that called it
  (`in check(), called from sample()`). Each error is shown once, however
  often it happens, and up to 20 different ones; if you clear the panel and
  the chip keeps failing, the error comes back.

Each time the chip starts again (you press Run, move one of its wires, or
build it again, and on an ESP32 or STM32 board each new run of the board),
the panel drops what the chip said before; its build lines stay.

| The panel says | What happened |
|---|---|
| `it reached an unreachable instruction` | A failed `assert` (the line before it, `Assertion failed: ...`, names the condition and the line), `abort()`, or a function that ended without returning its value. |
| `it read or wrote outside its memory` | A bad pointer, or an index past the end of an array. |
| `it divided an integer by zero` | `x / 0` or `x % 0` on integers. |
| `an integer division overflowed` | The most negative `int` divided by `-1`. |
| `an integer overflowed` | On an ESP32 or STM32 board, or in Firefox: the same division, or a float too large converted to an integer, which those engines word the same. |
| `it converted a float that is not a number, or too large, to an integer` | Rare in C: a cast such as `(int)x` does not stop the chip, it gives a wrong value (`-2147483648` for a NaN or a float out of range, as Velxio compiles it). |
| `it ran out of stack` | A recursion that does not end, or a very large local array. |
| `it called a function pointer that is not set, or not of its type` | A call through a `NULL` function pointer, or through a function cast to another type. |
| `it read or wrote outside its memory, or called a function pointer that points to no function` | In Firefox, which words both the same: a bad pointer, or an index past the end of an array. |

The panel says the same in Chrome, Edge, Firefox and Safari, and for a chip
on an ESP32 or STM32 board, but where an engine words two errors the same:
then its sentence names both.

A chip that failed in a callback goes on running, as it did before, so what
it does next may be wrong: fix the first error first. The browser's developer
console keeps the same lines, as `[chip:<id>]`.

**Output: `The chip's setup ran, but the simulator could not finish connecting it: ...`**
The chip itself started; what failed is the simulator's own wiring of it,
so its timers, display or outputs may not work. This is not a mistake in
the chip's code: please report it, with the whole line.

**Output: `The chip did not start: The chip needs functions the simulator does not provide (env.foo_bar)`**
The chip was compiled before the compile checked its imports. Compile it
again: the compile log then says which call in its source needs them.

**Chip seems to do nothing on canvas**
- Is the chip wired? Open the chip and check pins are connected to the
  Arduino.
- Is the simulation running?
- Did `chip_setup` complete? Look at the chip's group in the **Output**
  panel: a chip that did not start says why there, and a `vx_log` at the end
  of `chip_setup` shows it ran.

**Chip works in the sandbox but not in the browser**
- Did you click "Compile" + "Save & Place" after editing the C? The
  `wasm_base64` is embedded into the component's properties at save time.
- For AVR / RP2040, the chip runs in the browser. For ESP32, the chip runs in
  the **backend Python process** — see
  [`custom-chips-esp32-backend-runtime.md`](./custom-chips-esp32-backend-runtime.md)
  for the architecture. If logs and pin updates don't appear, check the
  worker stderr in the backend logs (search for `[custom-chip]`).
- Check the [board support matrix](../../test/autosearch/07_multi_board_support.md)
  for protocol coverage per board.

### ESP32 specific

On ESP32 the chip's `.wasm` is loaded inside the same Python process that
hosts QEMU (`backend/app/services/wasm_chip_runtime.py` via wasmtime). All
peripheral callbacks fire **synchronously** in the QEMU thread:

| Chip API | ESP32 hook | Notes |
|---|---|---|
| `vx_pin_write` | `qemu_picsimlab_set_pin(gpio + 1, value)` | Drives GPIO input |
| `vx_pin_read` | Cached `_pin_state[gpio]` from `_on_pin_change` | Live |
| `vx_pin_watch` | Dispatched from `_on_pin_change` (edge filtered) | Sync, lock held |
| `vx_i2c_attach` | Registered in the `I2cBusTable` by (controller, address), every address of the chip | `_on_i2c_event` |
| `vx_uart_attach` / `vx_uart_write` | `_on_uart_tx` ↔ `qemu_picsimlab_uart_receive` | each handle the chip attached in `chip_setup` is on the UART its own pads' wiring reaches (`uart_bus_table`); unwired means no UART, never Serial1; a UART attached after `chip_setup` is on no wire (the chip gets a `chip_warning`) |
| `vx_spi_attach` | Dispatched from `_on_spi_event` (op = `data << 8`) | Re-arm pattern supported |
| `vx_timer_*` | Dedicated scheduler thread that takes the IO-thread lock | Wakes on soonest deadline |
| `vx_rom_size` / `vx_rom_read` | The part's `romBytes`, sent in the record as `rom_b64` | In place before `chip_setup` |

What the chip says (`chip_log`, `chip_warning`, `chip_error`) and the rows a
display chip painted (`chip_framebuffer`, at most 20 times a second) flow back
over the WebSocket to the tab, which writes the lines in the chip's group of
the **Output** panel and paints the rows on the chip. An STM32 board's worker
hosts chips with the same runtime and sends the same events. `vx_pin_dac_write`
does nothing in a worker yet.

**ESP32 QEMU exits immediately, "unsupported machine type: esp32"**
The upstream `qemu-system-xtensa` binary doesn't include the ESP32 machine
model. Velxio uses the **lcgamboa fork** as a shared library
(`libqemu-xtensa.dll/.so`). The Docker image bundles it; for native dev,
copy it from a running container:

```bash
docker cp velxio-dev:/app/app/services/libqemu-xtensa.dll \
          backend/app/services/
```

Then restart uvicorn so it picks up `LIB_PATH`.

### File-size sanity

A typical chip is **40-80 KB** of WASM (most of that is wasi-libc's
`malloc`/`printf` family). If yours is dramatically larger, check whether
you're pulling in `<math.h>` or `<stdio.h>` features you don't need.
Replacing `printf` with `vx_log` shaves about 15 KB.

If yours is smaller than 1 KB, something probably went wrong — the host
expects a real WASM module with the magic bytes `\x00asm`. Run
`xxd mychip.wasm | head -2` to confirm the magic.
