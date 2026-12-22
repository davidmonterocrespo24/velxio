// Raspberry Pi Pico — Analog Joystick
// Wiring: VERT → A0(GP26)  |  HORZ → A1(GP27)  |  SEL → D4(GP16)
//         VCC → 3.3V  |  GND → GND

#define JOY_VERT A0  // GP26
#define JOY_HORZ A1  // GP27
#define JOY_BTN 16   // GP16 (D4)

void setup() {
  Serial.begin(115200);
  pinMode(JOY_BTN, INPUT_PULLUP);
  analogReadResolution(10);
  Serial.println("Pico Analog Joystick ready");
}

void loop() {
  int x = analogRead(JOY_HORZ);  // 0–1023
  int y = analogRead(JOY_VERT);  // 0–1023
  bool btn = (digitalRead(JOY_BTN) == LOW);

  // Map to -100..+100
  int xP = map(x, 0, 1023, -100, 100);
  int yP = map(y, 0, 1023, -100, 100);

  Serial.print("X=");
  Serial.print(xP);
  Serial.print("  Y=");
  Serial.print(yP);
  Serial.print("  BTN=");
  Serial.println(btn ? "PRESSED" : "---");
  delay(150);
}