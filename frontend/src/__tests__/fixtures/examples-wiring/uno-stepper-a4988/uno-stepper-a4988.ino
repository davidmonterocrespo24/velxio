// Arduino Uno + A4988 stepper driver (STEP/DIR)
// D3 -> STEP, D4 -> DIR. One STEP pulse = one step; DIR sets direction.
const int STEP_PIN = 3, DIR_PIN = 4;

void setup() {
  pinMode(STEP_PIN, OUTPUT);
  pinMode(DIR_PIN, OUTPUT);
  digitalWrite(DIR_PIN, HIGH);   // HIGH = clockwise
  Serial.begin(115200);
  Serial.println("A4988 stepper running");
}

void loop() {
  digitalWrite(STEP_PIN, HIGH);
  delayMicroseconds(800);
  digitalWrite(STEP_PIN, LOW);
  delayMicroseconds(800);
}