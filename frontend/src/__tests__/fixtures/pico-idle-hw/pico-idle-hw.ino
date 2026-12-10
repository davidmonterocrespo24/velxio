// The .bin beside this file is a build for the HARDWARE, not for the
// simulator: arduino-pico as it ships, where `Serial` is the USB CDC port.
// Velxio's own build of the same sketch maps `Serial` to UART0 instead.
// rp2040-usb-serial.test.ts loads the .bin next to this file.
// CI fixture: sleeps in delay(). Prints READY, then a tick every 500 ms.
static unsigned long n = 0;
void setup() {
  Serial.begin(115200);
  pinMode(LED_BUILTIN, OUTPUT);
  Serial.println("READY");
}
void loop() {
  digitalWrite(LED_BUILTIN, (n & 1) ? HIGH : LOW);
  Serial.print("tick ");
  Serial.println(n++);
  delay(500);
}
