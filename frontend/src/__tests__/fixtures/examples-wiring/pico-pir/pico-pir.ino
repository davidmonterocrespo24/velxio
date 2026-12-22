// Raspberry Pi Pico — PIR Motion Sensor
// Wiring: OUT → D4(GP16)  |  VCC → 3.3V  |  GND → GND

#define PIR_PIN 16  // GPIO 16 (D4)
#define LED_PIN 25  // on-board LED (LED_BUILTIN on Pico)

bool prevMotion = false;

void setup() {
  Serial.begin(115200);
  pinMode(PIR_PIN, INPUT);
  pinMode(LED_PIN, OUTPUT);
  Serial.println("Pico PIR Motion Sensor — warming up...");
  delay(2000);
  Serial.println("Ready!");
}

void loop() {
  bool motion = (digitalRead(PIR_PIN) == HIGH);
  if (motion && !prevMotion) {
    Serial.println(">>> MOTION DETECTED! <<<");
    digitalWrite(LED_PIN, HIGH);
  } else if (!motion && prevMotion) {
    Serial.println("Calm.");
    digitalWrite(LED_PIN, LOW);
  }
  prevMotion = motion;
  delay(100);
}