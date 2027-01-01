The schematic ground reference. Its one pin, **GND**, makes the net it touches node 0 of the circuit: 0 V, the point every voltage is measured from.

| Pin | Role |
| --- | --- |
| GND | ground: the net it touches is 0 V |

- **A circuit with no board** (a battery, resistors, LEDs, a meter): wire the battery's minus to GND. Without a ground the solve has no reference and nothing reads a voltage.
- **With a board**: the board's GND pins are node 0 already. The symbol on their net changes nothing; on another net it joins that net to the board's ground.
- Several symbols are all the same node, as in a schematic.
- Simulated as the ground node of the solve, with no part of its own.

**Never on a supply.** On a board's 5V or 3V3 net the simulation ignores the symbol and it turns red (on a bench that is a short). On a battery's plus while its minus is grounded too, it shorts the battery.

In a Wokwi diagram this is `wokwi-gnd`.
