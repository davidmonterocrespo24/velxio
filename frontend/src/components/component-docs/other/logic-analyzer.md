An eight-channel logic analyzer. Wire its channels to the lines you want to watch and they appear on the app's **signal panel** (View menu, or the scope button on the canvas), which is the instrument's screen.

| Pin | Role |
| --- | --- |
| D0 to D7 | the eight input channels |
| GND | ground: wire it to the circuit's ground |

- A channel on a line that a board pin drives is watched at that pin, edge by edge on the board's clock.
- A channel on any other line is watched as the voltage of its net.
- `channelNames` names the channels on the panel, D0 first, separated by commas: `SDA,SCL`.
- It draws no current and changes nothing on the lines it watches.

In a Wokwi diagram this is `wokwi-logic-analyzer`. Wokwi's analyzer writes a VCD file when the simulation stops; this one shows the signals live and writes no file, and its trigger and buffer attributes are not used.
