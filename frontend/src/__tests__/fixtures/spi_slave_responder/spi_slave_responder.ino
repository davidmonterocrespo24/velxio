// SPI slave for the board-to-board test: answers every byte with byte+100 on the next frame,
// loaded into SPDR inside ISR(SPI_STC_vect), as classroom master/slave labs do.
#include <SPI.h>
volatile byte rx = 0; volatile int cnt = 0;
ISR(SPI_STC_vect) { rx = SPDR; SPDR = rx + 100; cnt++; }
void setup() {
  Serial.begin(115200);
  pinMode(MISO, OUTPUT);
  SPCR |= _BV(SPE);
  SPI.attachInterrupt();
  Serial.println("SLAVE ready");
}
void loop() {
  static int last = 0;
  if (cnt != last) { last = cnt; Serial.print("got="); Serial.print(rx); Serial.print(" n="); Serial.println(cnt); }
}
