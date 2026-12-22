/**
 * The sketch a board of this repository opens with where the editor's family
 * default, a blink of LED_BUILTIN (store/useEditorStore.ts), is no start.
 *
 * That blink was built for the 21 Arduino boards of BOARD_KIND_FQBN on
 * 2026-12-22. It does not compile on the XIAO ESP32-C3, whose core defines no
 * LED_BUILTIN, and on six more it compiles and lights nothing. LED_BUILTIN is
 * GPIO2 on the DevKitC, which has no LED, and on the ESP32-CAM, which has none
 * there. On the C3 SuperMini it writes the data of an RGB LED to a pin with a
 * plain one. And it is no pin at all in the generic STM32 variants the Olimex
 * and the Netduinos build with.
 *
 * Whole texts, each under its name, so that they can be found and compared as
 * the editor holds them.
 */
import type { ProBoardDef } from './proBoardRegistry';

const XIAO_ESP32C3_INO_CONTENT = `// Arduino Blink Example
// No LED on this board: wire one through a 220R resistor from D10 to GND.
const int LED = D10;

void setup() {
  pinMode(LED, OUTPUT);
}

void loop() {
  digitalWrite(LED, HIGH);
  delay(1000);
  digitalWrite(LED, LOW);
  delay(1000);
}`;

const ESP32_DEVKITC_INO_CONTENT = `// Arduino Blink Example
// No LED on this board: wire one through a 220R resistor from 4 to GND.
const int LED = 4;

void setup() {
  pinMode(LED, OUTPUT);
}

void loop() {
  digitalWrite(LED, HIGH);
  delay(1000);
  digitalWrite(LED, LOW);
  delay(1000);
}`;

const ESP32_CAM_INO_CONTENT = `// Arduino Blink Example
// The board's own red LED is GPIO33, lit while LOW.
const int LED = 33;

void setup() {
  pinMode(LED, OUTPUT);
}

void loop() {
  digitalWrite(LED, LOW);
  delay(1000);
  digitalWrite(LED, HIGH);
  delay(1000);
}`;

const ESP32C3_SUPERMINI_INO_CONTENT = `// Arduino Blink Example
// The board's own LED is GPIO8, lit while LOW.
const int LED = 8;

void setup() {
  pinMode(LED, OUTPUT);
}

void loop() {
  digitalWrite(LED, LOW);
  delay(1000);
  digitalWrite(LED, HIGH);
  delay(1000);
}`;

const STM32_OLIMEX_INO_CONTENT = `// Arduino Blink Example
// The board's own LED is PC12, lit while LOW.
const int LED = PC12;

void setup() {
  pinMode(LED, OUTPUT);
}

void loop() {
  digitalWrite(LED, LOW);
  delay(1000);
  digitalWrite(LED, HIGH);
  delay(1000);
}`;

const STM32_NETDUINO_INO_CONTENT = `// Arduino Blink Example
// The board's own LED is PA10, lit while HIGH.
const int LED = PA10;

void setup() {
  pinMode(LED, OUTPUT);
}

void loop() {
  digitalWrite(LED, HIGH);
  delay(1000);
  digitalWrite(LED, LOW);
  delay(1000);
}`;

const sketch = (content: string): ProBoardDef['defaultFiles'] => ({
  arduino: [{ name: 'sketch.ino', content }],
});

/** The boards of this repository the family default does not suit, by kind. */
export const OWN_SEED_FILES: Record<string, ProBoardDef['defaultFiles']> = {
  'xiao-esp32-c3': sketch(XIAO_ESP32C3_INO_CONTENT),
  'esp32-devkit-c-v4': sketch(ESP32_DEVKITC_INO_CONTENT),
  'esp32-cam': sketch(ESP32_CAM_INO_CONTENT),
  'aitewinrobot-esp32c3-supermini': sketch(ESP32C3_SUPERMINI_INO_CONTENT),
  'stm32-olimex-h405': sketch(STM32_OLIMEX_INO_CONTENT),
  'stm32-netduino-plus2': sketch(STM32_NETDUINO_INO_CONTENT),
  'stm32-netduino2': sketch(STM32_NETDUINO_INO_CONTENT),
};
