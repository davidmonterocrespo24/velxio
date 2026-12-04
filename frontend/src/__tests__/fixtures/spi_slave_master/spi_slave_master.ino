// SPI master for the board-to-board test: sends n every 5 ms and prints what came back.
#include <SPI.h>
byte n = 0;
void setup() {
  Serial.begin(115200);
  pinMode(SS, OUTPUT); digitalWrite(SS, HIGH);
  SPI.begin(); SPI.setClockDivider(SPI_CLOCK_DIV16);
  Serial.println("MASTER ready");
}
void loop() {
  n++;
  digitalWrite(SS, LOW); byte back = SPI.transfer(n); digitalWrite(SS, HIGH);
  Serial.print("sent="); Serial.print(n); Serial.print(" back="); Serial.println(back);
  delay(5);
}
