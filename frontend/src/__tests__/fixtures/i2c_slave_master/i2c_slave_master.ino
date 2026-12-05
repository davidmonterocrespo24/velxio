// I2C master for the board-to-board test: writes n, n+1, n+2 to address 8,
// then reads two bytes back and prints them.
#include <Wire.h>
byte n = 0;
void setup() { Serial.begin(115200); Wire.begin(); Serial.println("MASTER ready"); }
void loop() {
  n++;
  Wire.beginTransmission(8);
  Wire.write(n); Wire.write(n + 1); Wire.write(n + 2);
  byte err = Wire.endTransmission();
  byte got = Wire.requestFrom(8, 2);
  int a = Wire.available() ? Wire.read() : -1;
  int b = Wire.available() ? Wire.read() : -1;
  Serial.print("n="); Serial.print(n); Serial.print(" err="); Serial.print(err);
  Serial.print(" got="); Serial.print(got); Serial.print(" a="); Serial.print(a); Serial.print(" b="); Serial.println(b);
  delay(5);
}
