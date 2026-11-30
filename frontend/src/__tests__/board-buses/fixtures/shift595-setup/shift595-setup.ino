/*
 * shift595-setup: shiftOut() is the first thing setup() does, for the 74HC595
 * part tests (src/__tests__/chip-backed-74hc595.test.ts).
 *
 * DS on D2, SHCP on D3, STCP on D4. Two bytes, MSB first, then one latch
 * pulse: a single 74HC595 keeps the second byte (0xA5) and has passed the
 * first one (0x3C) out of Q7S; a second chip on that Q7S keeps 0x3C. Nothing
 * else happens before the bytes go out, so a part that is not on its pins
 * when the guest starts misses them.
 *
 * Rebuild (production toolchain):
 *   node project/board-buses-2026-09/harness/compile-fixture.mjs --fqbn arduino:avr:uno \
 *     --out <this dir>/uno <this dir>/shift595-setup.ino
 */
const uint8_t DS = 2;
const uint8_t SHCP = 3;
const uint8_t STCP = 4;

void setup() {
  pinMode(DS, OUTPUT);
  pinMode(SHCP, OUTPUT);
  pinMode(STCP, OUTPUT);
  shiftOut(DS, SHCP, MSBFIRST, 0x3C);
  shiftOut(DS, SHCP, MSBFIRST, 0xA5);
  digitalWrite(STCP, HIGH);
  digitalWrite(STCP, LOW);
  Serial.begin(115200);
  Serial.println("READY");
}

void loop() {}
