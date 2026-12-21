/*
 * sevenseg-tristate-mux: a 4-digit common-cathode 7-segment display
 * multiplexed straight from the Uno's pins, with digit selects the sketch
 * leaves undriven, for the 7-segment tests
 * (src/__tests__/seven-segment-undriven-pins.test.ts).
 *
 * Segments A..G, DP on D2..D9 (HIGH lights a segment), DIG1..DIG4 on A0..A3.
 * A digit is selected by driving its common LOW, so it sinks the segments'
 * current. Two ways to leave a digit unselected, chosen over the serial line:
 *
 *   "u" (the default): only DIG1 and DIG2 are multiplexed, each deselected by
 *     driving its common HIGH. A2 and A3 are never configured: they stay the
 *     inputs they are at reset, high impedance, so on a real display DIG3 and
 *     DIG4 are dark (no current flows through a common nothing drives).
 *   "z": all four digits are multiplexed, and a digit is deselected by
 *     switching its common to INPUT (high impedance) instead of driving it
 *     HIGH. On a real display each digit shows only its own pattern.
 *
 * Each digit is held about 2 ms; the patterns are 1, 2, 3, 4. Each command
 * line is answered with "=" and its letter; the sketch prints READY when it
 * starts.
 *
 * Rebuild (production toolchain):
 *   node project/board-buses-2026-09/harness/compile-fixture.mjs --fqbn arduino:avr:uno \
 *     --out <this dir>/uno <this dir>/sevenseg-tristate-mux.ino
 */
const uint8_t SEG[8] = {2, 3, 4, 5, 6, 7, 8, 9};
const uint8_t SEL[4] = {A0, A1, A2, A3};

// Segments A..G, DP on bits 0..7.
const uint8_t PATTERN[4] = {
  0x06,  // 1: B C
  0x5B,  // 2: A B D E G
  0x4F,  // 3: A B C D G
  0x66,  // 4: B C F G
};

static char mode = 'u';

static void writeSegments(uint8_t pattern) {
  for (uint8_t i = 0; i < 8; i++) digitalWrite(SEG[i], ((pattern >> i) & 1) ? HIGH : LOW);
}

static void readCommands() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c != 'u' && c != 'z') continue;
    mode = c;
    Serial.print('=');
    Serial.println(c);
  }
}

void setup() {
  for (uint8_t i = 0; i < 8; i++) pinMode(SEG[i], OUTPUT);
  // Only the two digits mode "u" uses are configured here.
  for (uint8_t d = 0; d < 2; d++) {
    pinMode(SEL[d], OUTPUT);
    digitalWrite(SEL[d], HIGH);
  }
  Serial.begin(115200);
  Serial.println("READY");
}

void loop() {
  if (mode == 'u') {
    for (uint8_t d = 0; d < 2; d++) {
      writeSegments(PATTERN[d]);
      digitalWrite(SEL[d], LOW);
      delay(2);
      digitalWrite(SEL[d], HIGH);
    }
  } else {
    for (uint8_t d = 0; d < 4; d++) {
      writeSegments(PATTERN[d]);
      digitalWrite(SEL[d], LOW);
      pinMode(SEL[d], OUTPUT);
      delay(2);
      pinMode(SEL[d], INPUT);
    }
  }
  readCommands();
}
