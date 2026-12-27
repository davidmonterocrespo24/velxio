# RP2040 Emulation (Raspberry Pi Pico / Pico W)

> Status: **Functional** · In-browser emulation · No backend dependencies
> Engine: **rp2040js** — ARM Cortex-M0+ emulator in TypeScript
> Platform: **RP2040 at the clock its program sets** (200 MHz in an arduino-pico sketch, 125 MHz in MicroPython), dual-core ARM Cortex-M0+ (single core emulated)
> Available on: all platforms (Windows, macOS, Linux, Docker)
> Applies to: **Raspberry Pi Pico**, **Raspberry Pi Pico W**

---

## Table of Contents

1. [Overview](#1-overview)
2. [Supported Boards](#2-supported-boards)
3. [Emulator Architecture](#3-emulator-architecture)
4. [Emulated Memory and Peripherals](#4-emulated-memory-and-peripherals)
5. [Full Flow: Compile and Run](#5-full-flow-compile-and-run)
6. [Binary Format and Loading](#6-binary-format-and-loading)
7. [GPIO](#7-gpio)
8. [UART — Serial Monitor](#8-uart--serial-monitor)
9. [ADC — Analog Inputs](#9-adc--analog-inputs)
10. [I2C Virtual Devices](#10-i2c-virtual-devices)
11. [SPI](#11-spi)
12. [PWM](#12-pwm)
13. [Simulation Execution Loop](#13-simulation-execution-loop)
14. [Pin Mapping](#14-pin-mapping)
15. [Oscilloscope / Logic Analyzer](#15-oscilloscope--logic-analyzer)
16. [Known Limitations](#16-known-limitations)
17. [Tests](#17-tests)
18. [Differences vs Other Emulators](#18-differences-vs-other-emulators)
19. [Key Files](#19-key-files)

---

## 1. Overview

The **Raspberry Pi Pico** and **Pico W** boards use the **RP2040** microcontroller — a dual-core **ARM Cortex-M0+** chip designed by Raspberry Pi. Unlike the ESP32 (which requires QEMU running in the backend), RP2040 emulation runs **entirely in the browser** using the [rp2040js](https://github.com/wokwi/rp2040js) library (a local clone in `third-party/rp2040js/`).

### Emulation Engine Comparison

| Board | CPU | Engine |
| ----- | --- | ------ |
| Arduino Uno / Nano / Mega | AVR ATmega | avr8js (browser) |
| Raspberry Pi Pico / Pico W | RP2040 ARM Cortex-M0+ | **rp2040js (browser, no backend)** |
| ESP32-C3, XIAO-C3 | RISC-V RV32IMC | RiscVCore.ts (browser) |
| ESP32, ESP32-S3 | Xtensa LX6/LX7 | QEMU lcgamboa (backend WebSocket) |

### Advantages of the In-Browser Emulator

- **No network dependencies** — works offline, no WebSocket connection to any backend process
- **Instant startup** — emulation begins immediately after compilation (no process launch latency)
- **Testable with Vitest** — the same TypeScript code runs in both production and CI tests
- **Cross-platform** — identical behavior on Windows, macOS, Linux, and Docker

---

## 2. Supported Boards

<table>
<tr>
  <td align="center"><img src="img/boards/raspberry-pi-pico.png" width="180" alt="Raspberry Pi Pico"/><br/><b>Raspberry Pi Pico</b></td>
  <td align="center"><img src="img/boards/pi-pico-w.png" width="180" alt="Raspberry Pi Pico W"/><br/><b>Raspberry Pi Pico W</b></td>
</tr>
</table>

| Board | arduino-cli FQBN | Built-in LED | Notes |
| ----- | ---------------- | ------------ | ----- |
| Raspberry Pi Pico | `rp2040:rp2040:rpipico` | GPIO 25 | Standard Pico |
| Raspberry Pi Pico W | `rp2040:rp2040:rpipicow` | GPIO 25 (via CYW43) | WiFi chip not emulated |

> **Pico W note:** The wireless chip (Infineon CYW43439) is not emulated. GPIO 25 drives the on-board LED in the same way as the standard Pico for simulation purposes.

---

## 3. Emulator Architecture

```text
Arduino Sketch (.ino)
        │
        ▼  arduino-cli (backend, FQBN rp2040:rp2040:rpipico)
  sketch.ino.bin  ←  raw ARM binary (no HEX format)
        │
        ▼  base64 → frontend
  compileBoardProgram(boardId, base64)
        │
        ▼  RP2040Simulator.loadBinary(base64)
  Uint8Array → copied into rp2040.flash at offset 0
        │
        ▼  rp2040.loadBootrom(bootromB1)
  Bootrom B1 revision loaded
        │
        ▼  PC reset to 0x10000000 (FLASH_START_ADDRESS)
  CortexM0Core.executeInstruction()  ←  requestAnimationFrame @ 60 FPS
        │                                the time since the last frame, at the guest's clk_sys
        ├── GPIO listener → PinManager → visual component update
        ├── UART0/UART1 byte → onSerialData → Serial Monitor
        ├── ADC channel read → channelValues[ch] → analogRead()
        └── I2C bus events → virtual I2C device callbacks
```

### Main Classes

| Class | File | Responsibility |
| ----- | ---- | -------------- |
| `RP2040Simulator` | `simulation/RP2040Simulator.ts` | Main wrapper: bootrom, GPIO, UART, ADC, I2C, SPI, RAF loop |
| `RP2040` | `rp2040js` (library) | Full hardware model: CPU, peripherals, memory map |
| `CortexM0Core` | `rp2040js` (library) | ARM Cortex-M0+ instruction decoder and executor |
| `PinManager` | `simulation/PinManager.ts` | Routes GPIO events to visual components |

---

## 4. Emulated Memory and Peripherals

### Memory Map

| Region | Base Address | Size | Description |
| ------ | ------------ | ---- | ----------- |
| Flash (XIP) | `0x10000000` | 16 MB | Program storage (firmware binary) |
| SRAM | `0x20000000` | 264 KB | Data RAM (stack, variables) |
| USB DPRAM | `0x50100000` | 4 KB | USB dual-port RAM |
| Bootrom | `0x00000000` | 4 KB | B1 revision bootrom |

### Peripherals Emulated by rp2040js

| Peripheral | Details |
| ---------- | ------- |
| GPIO | All 30 pins (GPIO0–GPIO29), input/output |
| UART0 | TX/RX, baud rate auto-detection |
| UART1 | TX/RX, forwarded to same `onSerialData` callback |
| I2C0 | Master mode, virtual device callbacks |
| I2C1 | Master mode, virtual device callbacks |
| SPI0 | Default loopback; custom handler supported |
| SPI1 | Default loopback; custom handler supported |
| ADC | 5 channels (GPIO26–29 + internal temp sensor, ch4) |
| PWM | The eight slices, on any GPIO: edge-aligned and phase-correct, the divider's four modes with the B input, wrap interrupts and DREQs |
| Timers | Used internally for `delay()`, `millis()` |
| Watchdog | Counts down, or is triggered, and [restarts the chip](#restarts) |
| PLL / Clock | `clk_sys` follows PLL_SYS and the CLOCKS registers, also in the middle of a run (`set_sys_clock_khz()`, `machine.freq()`) |
| PIO | Both blocks: every state machine on the ticks of its own clock divider, with delays, side-set, stalls, FIFOs and IRQs |
| DMA | The 12 channels, paced by the requests of the peripherals (of the PIO for sound over I2S, for instance) and by the four timers |

### Peripherals NOT Emulated

- **WiFi/BLE** (Pico W: CYW43439 wireless chip)
- **USB device stack** (USB device enumeration)

---

## 5. Full Flow: Compile and Run

### 5.1 Compile the Sketch

The backend compiles for the Pico using the earlephilhower arduino-pico core:

```bash
# First-time setup — install the RP2040 board manager:
arduino-cli config add board_manager.additional_urls \
  https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json

arduino-cli core install rp2040:rp2040

# Compile for Raspberry Pi Pico:
arduino-cli compile \
  --fqbn rp2040:rp2040:rpipico \
  --output-dir build/ \
  my_sketch/

# Output: build/my_sketch.ino.bin  ← raw binary
```

The Velxio backend automatically finds `sketch.ino.bin` (or `sketch.ino.uf2` as fallback), encodes it as base64, and sends it to the frontend in `CompileResponse.binary_content`.

### 5.2 Serial Redirection (Important)

The backend **automatically prepends** `#define Serial Serial1` to `sketch.ino` for RP2040 boards when the build is for the simulator:

```python
# backend/app/services/arduino_cli.py
if self._redirects_serial(board_fqbn) and not for_hardware and write_name == "sketch.ino":
    content = "#define Serial Serial1\n" + content
```

**Why?** In the arduino-pico core `Serial` is the USB port, and the emulator's Serial Monitor shows UART0, which the core calls `Serial1`. With the line on top, `Serial.print()` in your sketch goes out on UART0.

A real board must not have it: its user opens the USB port. A compile request with `for_hardware: true` leaves the line out, and the flash dialog sends that for RP2040 / RP2350 boards, as a build of its own that the emulator never runs.

### 5.3 Minimal Sketch for Raspberry Pi Pico

```cpp
// Blink the built-in LED (GPIO 25)
void setup() {
  pinMode(LED_BUILTIN, OUTPUT);
  Serial.begin(115200);
  Serial.println("Pico started!");
}

void loop() {
  digitalWrite(LED_BUILTIN, HIGH);
  Serial.println("LED ON");
  delay(500);
  digitalWrite(LED_BUILTIN, LOW);
  Serial.println("LED OFF");
  delay(500);
}
```

### 5.4 Analog Read Example

```cpp
// Read a potentiometer on GPIO 26 (ADC channel 0)
void setup() {
  Serial.begin(115200);
}

void loop() {
  int raw = analogRead(A0);       // GPIO26 → ADC ch0, returns 0–4095
  float voltage = raw * 3.3f / 4095.0f;
  Serial.print("ADC: ");
  Serial.print(raw);
  Serial.print(" → ");
  Serial.print(voltage);
  Serial.println(" V");
  delay(200);
}
```

---

## 6. Binary Format and Loading

The RP2040 uses a **raw binary format** (`.bin`), not the Intel HEX format used by AVR:

```typescript
// RP2040Simulator.loadBinary(base64: string)
loadBinary(base64: string): void {
  const binary = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
  // Copy directly into flash at offset 0
  this.rp2040.flash.set(binary, 0);
  // Load bootrom and reset PC to 0x10000000
  this.rp2040.loadBootrom(bootromB1);
}
```

**Flash memory layout** (as seen by the CPU):

```text
0x10000000  ← FLASH_START_ADDRESS — firmware entry point (PC reset here)
0x10000100  ...  program .text section
0x10xxxxxx  ...  .rodata, .data, constants
0x20000000  ← SRAM — stack, heap, .bss
```

The bootrom B1 (`rp2040-bootrom.ts`) contains the RP2040's factory-programmed ROM code, required for correct flash XIP (eXecute In Place) initialization.

### Restarts

A program can restart its own board: with the watchdog, which runs out or is triggered (`rp2040.reboot()`, `machine.reset()`, `machine.WDT`, `watchdog_reboot()`), and with `SYSRESETREQ` (`NVIC_SystemReset()`). `rp2040js` carries out neither. `simulation/rp2040Restart.ts` hears of both, and `RP2040Simulator` puts a new chip in the place of the old one, between two instructions of the same run.

| What | After a restart |
| ---- | --------------- |
| SRAM, flash, the watchdog's scratch registers and REASON | As they were. The start-up code of the program clears `.bss` itself |
| Core, peripherals, pads, `millis()` | As after power on |
| The board's time (`getCurrentCycles()`, `getCurrentNanos()`), the parts, the levels they give the pads | Go on |

Stop, Reset and a new program are a power cycle: nothing of the chip stays but the program in its flash. `rp2040.rebootToBootloader()` ends in the boot ROM, where the program stops.

---

## 7. GPIO

All 30 GPIO pins (GPIO0–GPIO29) are emulated. Each pin has an event listener attached at startup:

```typescript
// RP2040Simulator.ts — gpio listener setup
for (let gpioIdx = 0; gpioIdx < 30; gpioIdx++) {
  const gpio = this.rp2040.gpio[gpioIdx];
  gpio.addListener((state: GPIOPinState) => {
    const isHigh = state === GPIOPinState.High;
    this.pinManager.triggerPinChange(gpioIdx, isHigh);
    if (this.onPinChangeWithTime) {
      const timeMs = this.rp2040.clock.timeUs / 1000;
      this.onPinChangeWithTime(gpioIdx, isHigh, timeMs);
    }
  });
}
```

### GPIO Input (Push Buttons / Switches)

External components can drive GPIO pins from the UI:

```typescript
// Set a pin HIGH or LOW from the simulator canvas (e.g. button press)
simulator.setPinState(gpioPin: number, state: boolean): void
// → rp2040.gpio[gpioPin].setInputValue(state)
```

This is equivalent to the signal propagated by a physical wire from a button to the GPIO pin.

### Pads the Program Drives

The input register reads the pad, so a program reads the level that it drives: `digitalRead()` of an output, an interrupt on its own edge, the PIO. A device that holds the line of an open-drain bus low is stronger, and so is another output that wins in the circuit. With the driver off, the pad has the level of the circuit, or of its pull. `rp2040js` only knows the level from outside, so `RP2040Simulator` puts the driven one on the pad as well.

### LED_BUILTIN

- `LED_BUILTIN` = GPIO 25 on both Pico and Pico W
- A pin change listener on GPIO 25 drives the on-board LED component
- `digitalWrite(LED_BUILTIN, HIGH)` → GPIO 25 goes high → LED visual component turns on

---

## 8. UART — Serial Monitor

The RP2040 has two UART controllers. Both are emulated and forwarded to the Serial Monitor:

| Channel | TX Pin | RX Pin | Arduino Object | Notes |
| ------- | ------ | ------ | -------------- | ----- |
| UART0 | GPIO0 | GPIO1 | `Serial1` | Used by bootrom; Arduino `Serial` redirected away |
| UART1 | GPIO4 | GPIO5 | `Serial` (redirected) | Receives Arduino `Serial.print()` |

### Serial Output (TX → Monitor)

```typescript
// Both UART0 and UART1 forward bytes to the same callback:
this.rp2040.uart[0].onByte = (value: number) => {
  this.onSerialData?.(String.fromCharCode(value));
};
this.rp2040.uart[1].onByte = (value: number) => {
  this.onSerialData?.(String.fromCharCode(value));
};
```

### Serial Input (Monitor → Sketch)

```typescript
// Feed text from the Serial Monitor input box into the sketch:
simulator.serialWrite("COMMAND\n");
// → bytes queued in rp2040.uart[0].feedByte(charCode)
// → sketch reads them via Serial.read() / Serial.readString()
```

---

## 9. ADC — Analog Inputs

The RP2040 has a 12-bit ADC (0–4095) with 5 channels:

| ADC Channel | GPIO Pin | Arduino Alias | Default Value | Notes |
| ----------- | -------- | ------------- | ------------- | ----- |
| 0 | GPIO26 | A0 | 2048 (~1.65 V) | General purpose |
| 1 | GPIO27 | A1 | 2048 (~1.65 V) | General purpose |
| 2 | GPIO28 | A2 | 2048 (~1.65 V) | General purpose |
| 3 | GPIO29 | A3 | 2048 (~1.65 V) | General purpose |
| 4 | — (internal) | — | 876 (~27 °C) | Internal temperature sensor |

### Injecting ADC Values from UI Components

When a potentiometer is wired to an ADC pin on the canvas, the simulator canvas reads the potentiometer's value and injects it:

```typescript
// SimulatorCanvas — potentiometer input event
simulator.setADCValue(channel: number, value: number): void
// value range: 0–4095 (clamped automatically)
// → rp2040.adc.channelValues[channel] = value
```

`analogRead(A0)` in the sketch reads `adc.channelValues[0]` directly.

---

## 10. I2C Virtual Devices

The RP2040 emulator supports virtual I2C devices — software objects that respond to I2C bus transactions from the firmware:

```typescript
export interface RP2040I2CDevice {
  address: number;     // 7-bit I2C address
  writeByte(value: number): boolean;  // return true = ACK
  readByte(): number;
  stop?(): void;
}
```

### Default Virtual Devices (Auto-Registered)

Three virtual I2C devices are registered automatically when a Pico program is loaded:

| Device | Address | Bus | Description |
| ------ | ------- | --- | ----------- |
| `VirtualDS1307` | 0x68 | I2C0 | Real-time clock (DS1307 compatible) |
| `VirtualTempSensor` | 0x48 | I2C0 | Temperature sensor (LM75 / TMP102 compatible) |
| `I2CMemoryDevice` | 0x50 | I2C0 | 24C04 EEPROM (512 bytes) |

### Default I2C0 Pins

| Signal | GPIO |
| ------ | ---- |
| SDA | GPIO4 |
| SCL | GPIO5 |

### I2C Bus Event Flow

```text
firmware: Wire.beginTransmission(0x68)
        │
        ▼  I2C master asserts START + address
  rp2040.i2c[0].onConnect(address=0x68)
        │
        ▼  device found in registry
  ds1307.writeByte(register_address)
        │
  Wire.requestFrom(0x68, 7)
        │
        ▼  7 read calls
  ds1307.readByte() × 7
        │
        ▼  I2C STOP
  ds1307.stop()
```

---

## 11. SPI

Both SPI buses implement a **loopback** by default — bytes transmitted by the master are immediately echoed back as received bytes:

```typescript
// Default: loopback
this.rp2040.spi[0].onTransmit = (value: number) => {
  this.rp2040.spi[0].completeTransmit(value);
};
```

### Default SPI0 Pins

| Signal | GPIO |
| ------ | ---- |
| MISO | GPIO16 |
| CS | GPIO17 |
| SCK | GPIO18 |
| MOSI | GPIO19 |

### SPI peripherals on the canvas

SPI0 and SPI1 are controller ports of the bus fabric (`RP2040Simulator.getBusBinding()`,
routed live through funcsel), and a display, a card or a sensor is put on the bus by
its wiring, from the part's own `attachEvents`:

```typescript
import { attachSpiDevice } from '../buses';
const handle = attachSpiDevice(
  { owner: componentId, pins: { sck: 'SCK', mosi: 'MOSI', miso: 'MISO', cs: 'CS' } },
  { transfer: (mosi, bits) => answer, boardReset: () => {} },
);
// cleanup: handle.dispose()
```

The fabric hands the device a frame only while its chip select is active, and answers
MISO for the frame, once. There is no per-engine handler to install any more
(`setSPIHandler` was removed in board-buses F3); see
[board-buses.md](./wiki/board-buses.md) and the
[part author guide](./wiki/board-buses-part-authoring.md).

---

## 12. PWM

PWM is available on any GPIO pin through the RP2040's hardware PWM slices. `simulation/rp2040Pwm.ts` counts them: each slice from one event to the next on the engine's clock, so an edge comes at its time whether the CPU works or sleeps, and a slice that nobody listens to costs nothing between two of its edges. It takes the place of `rp2040js`'s own count, which has no phase-correct mode and no B input.

`simulation/rp2040Chip.ts` is where every Pico of the simulator is made. It puts right what `rp2040js` 1.4.4 has wrong besides: the time between two requests of a DMA pacing timer (a sketch with `PWMAudio` hung), a TIMER alarm that went off up to a microsecond early, and a sleep that began over an interrupt already pending.

Visual PWM feedback (LED dimming) in the simulator canvas uses the `onPwmChange` callback from `PinManager`, which receives the duty cycle as a 0.0–1.0 float and sets `el.style.opacity` on the LED element.

---

## 13. Simulation Execution Loop

The simulation runs at **60 FPS** using `requestAnimationFrame`. Each frame moves the guest's clock on by the time that has gone by on the page. That clock is the engine's own, in nanoseconds, and there are two counts of it:

```
clk_sys          what the program set its PLL to, 5 ns a cycle at 200 MHz: the core,
                 the SysTick, the PWM and the PIO run on it (rp2040Clock.ts)
getClockHz()     125,000,000 always, 8 ns a count: what getCurrentCycles() tells to
                 parts, chips, buses and other boards
```

The second one is fixed on purpose. A boot alone changes `clk_sys` several times, and whoever keeps a count of cycles would hold a wrong one after each change.

### WFI Optimization

When the ARM core executes a **WFI** or **WFE** (Wait For Interrupt, Wait For Event) instruction, which the cores use in `delay()` and `sleep()`, the loop goes straight to the next pending alarm instead of executing millions of NOP-equivalent cycles:

```typescript
while (clock.nanos < end) {
  if (core.waiting) {
    // CPU is sleeping: on to the next alarm (a timer, an edge of the PWM or the PIO)
    advanceClock(end, clock);
  } else {
    // Execute one ARM instruction
    clock.tick(core.executeInstruction() * sys.cycleNanos);
  }
}
```

This allows `delay(1000)` to complete in microseconds of real time instead of simulating all 200 million cycles. A loop that only polls the timer is skipped over in the same way (`IdleSpinDetector`).

### PIO

`rp2040js` knows what an instruction of a state machine does, not when. `simulation/rp2040Pio.ts` runs every state machine on the ticks of its own divider, from an alarm on the engine's clock, so its edges come at their nanosecond whether the CPU works, sleeps or has a wait skipped for it. A state machine that waits costs nothing until it is due: it sits out a stall or a delay, a loop of jumps (`jmp x--` to itself, the pulse of a servo) is worked out in one go, and a program that polls a pin or its FIFO (the reader of an encoder) goes round for nothing until one of them moves.

### Variable Speed

The simulation speed can be adjusted:

```typescript
simulator.setSpeed(speed: number): void
// speed: 0.1 (10% = very slow, for debugging) to 10.0 (10× faster)
```

---

## 14. Pin Mapping

The Pico has 40 physical pins. Below is the mapping from board pin names to GPIO numbers:

| Board Pin | GPIO | Function | Board Pin | GPIO | Function |
| --------- | ---- | -------- | --------- | ---- | -------- |
| GP0 | 0 | UART0 TX | GP15 | 15 | SPI1 TX |
| GP1 | 1 | UART0 RX | GP16 | 16 | SPI0 MISO |
| GP2 | 2 | I2C1 SDA | GP17 | 17 | SPI0 CS |
| GP3 | 3 | I2C1 SCL | GP18 | 18 | SPI0 SCK |
| GP4 | 4 | I2C0 SDA | GP19 | 19 | SPI0 MOSI |
| GP5 | 5 | I2C0 SCL | GP20 | 20 | — |
| GP6 | 6 | SPI0 SCK | GP21 | 21 | — |
| GP7 | 7 | SPI0 TX | GP22 | 22 | — |
| GP8 | 8 | UART1 TX | GP26 | 26 | ADC ch0 (A0) |
| GP9 | 9 | UART1 RX | GP27 | 27 | ADC ch1 (A1) |
| GP10 | 10 | SPI1 SCK | GP28 | 28 | ADC ch2 (A2) |
| GP11 | 11 | SPI1 TX | GP29 | 29 | ADC ch3 (A3) |
| GP12 | 12 | SPI1 RX | **GP25** | **25** | **LED_BUILTIN** |
| GP13 | 13 | SPI1 CS | — | — | VBUS, VSYS, 3V3, GND |
| GP14 | 14 | SPI1 SCK | — | — | RUN, ADC_VREF |

> All GPIO pins support PWM. GPIO 0–22 and 26–29 are available for general-purpose digital I/O. GPIO 23–25 are internal (power control, LED, SMPS mode).

---

## 15. Oscilloscope / Logic Analyzer

The RP2040 emulator provides timestamps for every GPIO transition using the internal simulation clock:

```typescript
// Callback fires on every GPIO state change
simulator.onPinChangeWithTime = (pin: number, state: boolean, timeMs: number) => {
  // timeMs = rp2040.clock.timeUs / 1000
  // Accurate to one cycle of clk_sys, 5 ns at 200 MHz
};
```

The oscilloscope store (`useOscilloscopeStore`) subscribes to this callback and records samples:

```text
GPIO event fired (pin=25, state=HIGH, timeMs=123.456)
        │
        ▼
useOscilloscopeStore.pushSample(channelId, 123.456, true)
        │
        ▼
Oscilloscope waveform display updates
```

This enables the built-in logic analyzer to display accurate waveforms for signals like PWM, UART bit patterns, and I2C clock/data.

---

## 16. Known Limitations

| Limitation | Detail |
| ---------- | ------ |
| Single-core only | RP2040 is dual-core; emulator runs core 0 only. Code that uses `multicore_launch_core1()` will not execute on core 1 |
| No WiFi (Pico W) | The CYW43439 wireless chip is not emulated; `WiFi.begin()` will not connect |
| No USB device | USB HID, CDC, and MIDI device modes are not emulated |
| No hardware FPU | ARM Cortex-M0+ has no floating-point unit; float operations are emulated in software (slower, but correct) |
| Timing accuracy | Emulation runs at variable speed; `micros()` and `millis()` track simulated time, not wall-clock time |
| Flash writes | `LittleFS`, `EEPROM.commit()`, and other flash-write operations may not persist across simulated resets |
| Serial redirect | `Serial` is mapped to `Serial1` (UART1) at compile time; code that uses `Serial1` directly alongside `Serial` may behave unexpectedly |

---

## 17. Tests

RP2040 emulation tests are in `frontend/src/__tests__/`:

```bash
cd frontend
npm test -- RP2040
```

### Test Suites

| Suite | Tests | What It Verifies |
| ----- | ----- | ---------------- |
| Lifecycle | 4 | `create`, `loadBinary`, `start`, `stop`, `reset` idempotency |
| GPIO | 8 | All 30 pins, state injection, listener callbacks, multiple listeners |
| ADC | 3 | Channel access (0–4), value clamping to 0–4095, `analogRead` integration |
| Serial | 4 | `onSerialData` callback, `serialWrite` input feed, both UART channels |
| I2C | 5 | Virtual device registration, address matching, read/write/stop callbacks |
| SPI | 2 | Custom handler registration, loopback default |
| Bootrom | 1 | Loads without errors, PC resets to `0x10000000` |

---

## 18. Differences vs Other Emulators

| Aspect | Raspberry Pi Pico (RP2040) | Arduino AVR | ESP32-C3 (RISC-V) | ESP32 (Xtensa) |
| ------ | -------------------------- | ----------- | ------------------ | -------------- |
| Engine | `rp2040js` (browser) | `avr8js` (browser) | `RiscVCore.ts` (browser) | QEMU backend (WebSocket) |
| Backend dependency | **No** | **No** | **No** | Yes |
| Architecture | ARM Cortex-M0+ | AVR 8-bit | RISC-V RV32IMC | Xtensa LX6 |
| Clock speed | As the program sets it (125 to 200 MHz) | 16 MHz | 160 MHz | 240 MHz |
| Binary format | `.bin` (raw) | `.hex` (Intel HEX) | `.bin` (merged flash) | `.bin` (merged flash) |
| Arduino framework | Full | Full | Partial (no FreeRTOS) | Full |
| Serial | UART0 + UART1 | USART0 | UART0 | UART0 |
| ADC | 4 external + 1 temp | 6 channels (10-bit) | Not emulated | Emulated |
| I2C | 2 buses + virtual devices | Not emulated | Not emulated | Emulated |
| SPI | 2 buses (loopback) | Not emulated | Not emulated | Emulated |
| PIO | Both blocks | N/A | N/A | N/A |
| PWM | All GPIO pins | Timer-based | Not emulated | LEDC (mapped) |
| Oscilloscope support | Yes (5 ns resolution) | Yes | Yes | No |
| CI tests | Yes (Vitest) | Yes | Yes | No |

---

## 19. Key Files

| File | Description |
| ---- | ----------- |
| `frontend/src/simulation/RP2040Simulator.ts` | Main emulator wrapper (GPIO, UART, ADC, I2C, SPI, RAF loop) |
| `frontend/src/simulation/rp2040Clock.ts` | `clk_sys`: how long a cycle takes, and which one it is now |
| `frontend/src/simulation/rp2040Pio.ts` | The state machines of the PIO on the ticks of their clock dividers |
| `frontend/src/simulation/rp2040-bootrom.ts` | RP2040 B1 bootrom binary (required for flash XIP) |
| `frontend/src/simulation/rp2040Restart.ts` | Restarts that the program asks for, and what the chip keeps over them |
| `frontend/src/simulation/rp2040Uart.ts` | The transmit interrupt of the UARTs, as the PL011 raises it |
| `frontend/src/simulation/PinManager.ts` | Routes GPIO events to visual components on canvas |
| `frontend/src/store/useSimulatorStore.ts` | Zustand store — `compileBoardProgram()`, `startBoard()`, serial wiring |
| `frontend/src/components/simulator/SimulatorCanvas.tsx` | Canvas rendering, pin subscriptions, ADC/button event forwarding |
| `frontend/src/components/components-wokwi/PiPicoWElement.ts` | Pico W SVG board rendering and pin coordinate map |
| `frontend/src/__tests__/RP2040Simulator.test.ts` | Unit and integration tests |
| `backend/app/services/arduino_cli.py` | Compilation — detects RP2040 FQBN, encodes `.bin` as base64, prepends `Serial1` redirect |
| `third-party/rp2040js/` | Local clone of the rp2040js library (ARM Cortex-M0+ emulator) |
