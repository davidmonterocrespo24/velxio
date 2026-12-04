// I2C slave for the board-to-board test (address 8): onReceive keeps the sum of
// the bytes it was sent, onRequest answers with that sum and the number of writes.
#include <Wire.h>
volatile byte sum = 0; volatile byte writes = 0; volatile byte last = 0;
void onRx(int k) { byte s = 0; while (Wire.available()) s += Wire.read(); sum = s; writes++; last = k; }
void onReq() { Wire.write(sum); Wire.write(writes); }
void setup() { Serial.begin(115200); Wire.begin(8); Wire.onReceive(onRx); Wire.onRequest(onReq); Serial.println("SLAVE ready"); }
void loop() {
  static byte seen = 0;
  if (writes != seen) { seen = writes; Serial.print("rx k="); Serial.print(last); Serial.print(" sum="); Serial.println(sum); }
}
