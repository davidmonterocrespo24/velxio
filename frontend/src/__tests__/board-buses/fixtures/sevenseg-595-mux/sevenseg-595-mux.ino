/*
 * sevenseg-595-mux: a 4-digit 7-segment display multiplexed through two
 * chained 74HC595, for the 7-segment tests
 * (src/__tests__/seven-segment-multiplex.test.ts).
 *
 * DS on D2, SHCP on D3, STCP on D4. Both chips share SHCP and STCP, and the
 * first chip's Q7S feeds the second chip's DS. Every refresh shifts 16 bits,
 * the digit-select byte first (it ends up in the second chip: Q0..Q3 drive
 * DIG1..DIG4) and the segment byte last (it stays in the first chip: Q0..Q7
 * drive A..G, DP), then pulses STCP once, so a digit's segments and its
 * select move on the same latch edge. Each digit is held about 2 ms, and the
 * display shows 1, 2., 3, 4 (the second digit's DP lit) for as long as the
 * sketch runs.
 *
 * Common cathode until told otherwise: a segment is lit by a HIGH, a digit
 * selected by a LOW. The line "a" switches to a common anode (every level
 * inverted), "c" back; the sketch answers "=a" or "=c". It prints READY when
 * it starts.
 *
 * Rebuild (production toolchain):
 *   node project/board-buses-2026-09/harness/compile-fixture.mjs --fqbn arduino:avr:uno \
 *     --out <this dir>/uno <this dir>/sevenseg-595-mux.ino
 */
const uint8_t DS = 2;
const uint8_t SHCP = 3;
const uint8_t STCP = 4;

// Segments A..G, DP on bits 0..7.
const uint8_t PATTERN[4] = {
  0x06,         // 1: B C
  0x5B | 0x80,  // 2.: A B D E G, DP
  0x4F,         // 3: A B C D G
  0x66,         // 4: B C F G
};

static bool anode = false;

static void readCommands() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == 'a' || c == 'c') {
      anode = c == 'a';
      Serial.print('=');
      Serial.println(c);
    }
  }
}

void setup() {
  pinMode(DS, OUTPUT);
  pinMode(SHCP, OUTPUT);
  pinMode(STCP, OUTPUT);
  Serial.begin(115200);
  Serial.println("READY");
}

void loop() {
  for (uint8_t d = 0; d < 4; d++) {
    uint8_t segments = PATTERN[d];
    // Cathode: the selected digit LOW, the other three HIGH.
    uint8_t selects = (uint8_t)~(1 << d) & 0x0F;
    if (anode) {
      segments = (uint8_t)~segments;
      selects = (uint8_t)(1 << d);
    }
    shiftOut(DS, SHCP, MSBFIRST, selects);
    shiftOut(DS, SHCP, MSBFIRST, segments);
    digitalWrite(STCP, HIGH);
    digitalWrite(STCP, LOW);
    delay(2);
  }
  readCommands();
}
