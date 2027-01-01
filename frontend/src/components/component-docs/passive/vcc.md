The schematic supply. Its one pin, **VCC**, puts the net it touches on the logic rail: the board's supply voltage.

| Pin | Role |
| --- | --- |
| VCC | supply: the net it touches is at the logic rail |

- **With a board**: the symbol is the same node as the board's logic supply, 5 V on a 5 V board and 3.3 V on a 3.3 V one. Use it in place of a long wire back to 5V or 3V3, as in a schematic.
- **On a net another supply feeds** (a battery, a bench supply, a regulator's output): that supply wins and the symbol adds nothing.
- Several symbols are all the same node.
- Simulated as the supply node of the solve, with no part of its own. For another voltage use a battery or the bench supply.

**Never on a ground.** There the symbol turns red (on a bench that is a short).

In a Wokwi diagram this is `wokwi-vcc`. Wokwi's `voltage` attribute is not carried over: the symbol is always the logic rail.
