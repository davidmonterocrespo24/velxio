/*
 * sevenseg-direct-mux: a 4-digit 7-segment display multiplexed straight from
 * the Uno's pins, for the 7-segment tests
 * (src/__tests__/seven-segment-multiplex.test.ts).
 *
 * Segments A..G, DP on D2..D9, digit selects DIG1..DIG4 on A0..A3. Each digit
 * is held about 2 ms, and the display shows 1, 2., 3, 4 (the second digit's
 * DP lit) for as long as the sketch runs. Two refresh orders:
 *
 *   overlap (the default, "o"): the next digit's segments are written while
 *     the current digit is still selected, and only then is the current digit
 *     deselected and the next one selected. For the few microseconds the
 *     eight writes take, the current digit carries the next digit's segments.
 *   blank ("b"): every digit is deselected first, then the next digit's
 *     segments are written and that digit selected, the usual way to keep a
 *     real display from ghosting.
 *
 * Common cathode until told otherwise: a segment is lit by a HIGH, a digit
 * selected by a LOW. "a" switches to a common anode (every level inverted),
 * "c" back. Each command line is answered with "=" and its letter; the sketch
 * prints READY when it starts.
 *
 * Rebuild (production toolchain):
 *   node project/board-buses-2026-09/harness/compile-fixture.mjs --fqbn arduino:avr:uno \
 *     --out <this dir>/uno <this dir>/sevenseg-direct-mux.ino
 */
const uint8_t SEG[8] = {2, 3, 4, 5, 6, 7, 8, 9};
const uint8_t SEL[4] = {A0, A1, A2, A3};

// Segments A..G, DP on bits 0..7.
const uint8_t PATTERN[4] = {
  0x06,         // 1: B C
  0x5B | 0x80,  // 2.: A B D E G, DP
  0x4F,         // 3: A B C D G
  0x66,         // 4: B C F G
};

static bool anode = false;
static bool blank = false;
static uint8_t current = 0;

static void writeSelect(uint8_t d, bool on) {
  // Cathode: LOW selects. Anode: HIGH selects.
  digitalWrite(SEL[d], (anode ? on : !on) ? HIGH : LOW);
}

static void writeSegments(uint8_t pattern) {
  for (uint8_t i = 0; i < 8; i++) {
    bool lit = (pattern >> i) & 1;
    // Cathode: HIGH lights. Anode: LOW lights.
    digitalWrite(SEG[i], (anode ? !lit : lit) ? HIGH : LOW);
  }
}

static void readCommands() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c != 'a' && c != 'c' && c != 'o' && c != 'b') continue;
    if (c == 'a' || c == 'c') {
      anode = c == 'a';
      // The selects follow the new common at once.
      for (uint8_t d = 0; d < 4; d++) writeSelect(d, d == current);
    } else {
      blank = c == 'b';
    }
    Serial.print('=');
    Serial.println(c);
  }
}

void setup() {
  for (uint8_t i = 0; i < 8; i++) pinMode(SEG[i], OUTPUT);
  for (uint8_t d = 0; d < 4; d++) {
    pinMode(SEL[d], OUTPUT);
    writeSelect(d, false);
  }
  Serial.begin(115200);
  Serial.println("READY");
}

void loop() {
  uint8_t next = (current + 1) & 3;
  if (blank) {
    for (uint8_t d = 0; d < 4; d++) writeSelect(d, false);
    writeSegments(PATTERN[next]);
    writeSelect(next, true);
  } else {
    writeSegments(PATTERN[next]);
    writeSelect(current, false);
    writeSelect(next, true);
  }
  current = next;
  delay(2);
  readCommands();
}
