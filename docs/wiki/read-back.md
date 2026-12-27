# Read-back: a pin that reads another pin through the circuit

> **Why this exists**: until 2026-12 a sketch that drove a pin and read another
> one right after it read the circuit as it was *before* the write. The levels
> of the inputs came from the last published solve, and a solve is published
> once per window of 33 ms, while a scan moves on in microseconds. A matrix made
> of single push buttons gave no key on any board, and a 74HC4067 or a CD4051
> that was scanned gave the last channel for all of them. The two parts that
> seemed to work, the membrane keypad and a chip wired straight to a pin, never
> went through the solver. This page is the model that closes that gap, the
> contract an engine fulfils to take part in it, and what it leaves out.

```cpp
digitalWrite(ROW, LOW);
delayMicroseconds(10);
int key = digitalRead(COL);   // through a closed button: what ROW gives now
```

---

## Table of contents

- [Two readers of the circuit](#two-readers-of-the-circuit)
- [The model](#the-model)
  - [Groups](#groups)
  - [Which groups are read back](#which-groups-are-read-back)
  - [States](#states)
  - [Answers](#answers)
- [When a program gets its answer](#when-a-program-gets-its-answer)
  - [The guest is held once for each state](#the-guest-is-held-once-for-each-state)
  - [A key, a knob, an edit](#a-key-a-knob-an-edit)
  - [What it may cost](#what-it-may-cost)
- [A solver of its own](#a-solver-of-its-own)
- [One writer for each pad](#one-writer-for-each-pad)
- [The engine contract](#the-engine-contract)
- [What it does not cover](#what-it-does-not-cover)
- [Files and tests](#files-and-tests)

---

## Two readers of the circuit

- **People** look at LEDs, meters and traces. A picture every 33 ms, in which
  each state weighs what it lasted, is right for them, and
  `CircuitSimulationService` is built for that: windows, a timeline, steps, PWM
  shares.
- **The guest** asks for one value at one moment of its own clock and has to get
  what the wire holds at that moment.

So the guest has a path of its own. It publishes nothing, the picture does not
change by it, and it does not wait for a window. Its answers come from the same
netlist builder and the same build of ngspice, so there is one truth about what
a circuit does.

The path serves only the pads where the difference exists: those that one of the
board's own outputs reaches through the circuit. On a canvas without any, nothing
of it runs: no second solver, no listener, and one look per instruction at a
field that is null.

## The model

Everything lives in `frontend/src/simulation/readBack/`:

```
  the canvas --> planGroups --> groups, each with a deck of its own
                                     |
                            connectReadBack (tab) <--> StateSolver (ngspice worker)
                                     |
                               desk  |  seat            (seat.ts)
                                     |
                            PadReadBack, one per board, beside its engine
                                     |
                      use / put / hold of the engine's pads
```

### Groups

Cards of a deck that share a node belong together (`spice/deckGroups.ts`).
Ground, and a rail that an ideal source holds, are no node in this sense:
whatever hangs from them, they stay where they are, so nothing passes through
them. What is left falls apart into **groups** that do not feel each other. This
is exact and no estimate: the nodal equations of two groups have no unknown in
common.

- All the nodes a card names count, also those it only looks at (the gate of a
  MOSFET, the control pair of a switch, the `V(x)` of a B source): what they do
  decides about the others.
- A contact that may be open joins its two sides: pressing a key must not change
  which pads are together.
- The groups are read from the deck of the canvas with every pad released and
  every chip silent (`chipsOff`), so they do not depend on what a program does.

### Which groups are read back

`planGroups()` takes a group when

- its operating point is all there is to it: no capacitor or inductor, no source
  that moves by itself, no part with a memory (a relay's armature, a latch);
- all its pads are of one board, and one of them can be moved by another one, or
  by an output of a chip (`Deck.moves`): what conducts passes a level on both
  ways, a card passes on what it looks at to what it drives and not back. The
  inputs of a motor driver make no group, until a pad reads one of its outputs;
- no net of it holds a pad of the board and a pin of a chip right on it: that is
  the [digital net's](./custom-chips-chip-nets.md).

A plain wire between two pads of one board is such a group too. Everything else
goes on as before, with the levels of the published solve.

### States

The **state** of a group is what each of its pads does, one letter each
(`PadUse`):

| Letter | The pad |
|---|---|
| `l`, `h` | drives low, high |
| `z` | is let go of |
| `u`, `d` | is let go of, with its pull-up or its pull-down |

The outputs of chips in the group (a 74HC595 that scans the rows) follow it, with
their volts and their output stage.

A pad has no letter while something else has it: a PWM, a peripheral, a part that
drives the line by itself or that the board runs on its own clock (a DHT22:
`isPadTaken` in `partPinOwnership.ts` knows both), a digital net, a bus between
boards, or something soldered to the board. While one of its pads has none, a
group is not served, and its pads get their levels as before.

A state in which no pad is let go of asks nothing, and as long as all pads go on
driving their moves do not stop the board. What a display costs is its `setup()`:
its pads become outputs one after the other, and each of the states on the way is
asked about once.

### Answers

The **answer** to a state is the volts on the net of each pad, and from them a
level: high or low by the board's own input thresholds (`boardInputSwitch`), or
neither between the two, where a pin keeps the level it had.

There is **one deck for each circuit**, not one for each state. The cards of the
group are cut out of the released deck, with the sources of the rails they touch
and the models they use, and each pad gets a source and a resistor of its own on
its net:

| The pad | Its source | Its resistor |
|---|---|---|
| drives low, high | 0 V, the supply | the pin's output resistance |
| is let go of | 0 V | 1e18 ohm |
| has its pull-up, its pull-down | the supply, 0 V | 45 kohm |

A state is then a few `alter` commands, an `op` and one read, all in one message
to the worker: about 1.2 ms.

The deck is its own name. A press, a knob or a light makes another circuit, and
one that comes back finds its answers again. A part whose cards change while none
of its properties does (a DAC that the program writes) has to say so:
`partCircuitChanged(id)` in `spice/electricalResolveHook.ts`.

## When a program gets its answer

### The guest is held once for each state

After an instruction that moved a pad of a group, and before the next one, the
state is looked up:

1. Its answer is there: it goes on the pins at once.
2. It is there from before the last press: it goes on the pins at once too, and
   the state is asked again for the circuit as it is now, with nobody waiting. A
   scan that goes on is right a few milliseconds after a press and does not stand
   still. As soon as the program has read a level that the circuit of before did
   not have, it waits for the other states too: one that a key has woken would not
   find the key that did it.
3. It is not there: the guest is **held** where it is. Its clock does not move,
   so to the program nothing happened. The state is solved, its answer goes on
   the pins, and the guest goes on with the rest of the frame.

So a program is held once for each state it ever puts the pads in, not once a
run: the answers belong to the circuit and outlast Stop and Reset. A 4 by 4
matrix with the Keypad library has 16 states.

A board has its plan before its first instruction. Its pads are served from the
first state on in which one of them drives while another is let go of.

### A key, a knob, an edit

A press makes a circuit that may have no answers yet, and a click may be over
before it is solved. So the states of the scan (the last 16 different ones) are
asked for together as soon as the circuit changes, and what a hand does to the
canvas is told a program step by step, in order: each key once it has had the time
to see what was before it, as long as the canvas was like that, 100 ms at most.
What is told is never more than a second behind. Of a knob that turns only where
it is counts, and an edit of parts, wires or boards is told at once.

### What it may cost

A hold takes wall time from the board, never guest time. The first 64 of a run
are not counted, so that a slow machine reads its first scan right too. After
them there is a purse: 1.5 s to begin with, filled again at 3 % of the time that
passes. A scan never empties it. A group with ever new states (an LED matrix
whose lines are let go of) does. If it has come with more than 64 that nothing was
known of, it is left to the published solve until there are 150 ms in the purse
again, which takes 5 s; a small scan on the same board goes on. No hold lasts longer
than 2 s; the first of a board may last 10, since the solver may have to start for
it.

## A solver of its own

The guest's questions go to a second instance of `NgSpiceWorkerAdapter`
(`stateSolver.ts`), not to the one that makes the picture:

- they never wait behind a transient analysis;
- a deck that ngspice refuses becomes its current circuit without being parsed,
  which would be the end of the picture.

It is started when a canvas has a group to read back on a board that can ask.
When it cannot be had (its download failed, a browser without workers), nothing
is served and every pad reads as before.

## One writer for each pad

A served pad has its level from the read-back and from nowhere else.

- Every level from outside comes to a simulator through `setPinState()`. That is
  the door, and it is closed for a served pad (`serves(pin)`).
- The connectors that write the levels of a solve
  (`connectDigitalInputsToMcu`, `connectAnalogInputsToMcu`) leave a served pad
  alone (`servedPads.ts`), forget what they had there, and write it again as soon
  as it is given back.
- The levels go in as those of a solve do (`solvedLevels.ts`): the links between
  boards pass none of them on, and they are no news for the picture.

## The engine contract

A board takes part when its simulator has `seatReadBack(desk)`
(`ReadBackBoard`). It is given a **desk** to ask at and returns the **seat** that
hears the plans and the answers, or null when the engine that runs the board
cannot be asked. For an engine on the page `PageReadBack` is that seat, and the
simulator hands it these (`PageEngine`):

| | What it does |
|---|---|
| `use(pin)` | what the chip does with the pad, from its **registers**: a `PadUse`, or null while a peripheral has it |
| `put(pin, level, volts, use)` | gives the pad the circuit's level, and its ADC channel the volts |
| `hold()` | stops the guest after the instruction under way and returns what lets it go; null when it cannot stop now (a slave whose master waits for it) |
| `resume()` | runs the rest of the frame that a hold cut short |
| `due()` | optional, for an engine that runs many instructions in one go: a pad of a group has moved, hand back after this one |

And it does four things with it:

1. After **each instruction**, before the next: `if (readBack.due)
   readBack.settle()`. Not in the middle of one: a single write can move many
   pads, and an answer that comes in between is that of a state that never was.
   An engine that translates its guest need not leave its batches for that, if it
   can be made to end one there (`due()` above): run instruction by instruction, a
   micro:bit had less than half of its speed.
2. In `setPinState(pin, …)`: nothing for a pad that `readBack.serves(pin)`. The
   read-back's own `put` does not go through that door.
3. At a reset or a new firmware: `readBack.restart()`.
4. When the guest has to go on without its answer, since a master on another
   board waits for it: `readBack.leave()`.

`AVRSimulator.ts` is the model for a board whose engine steps one instruction at
a time, `RP2040Simulator.ts` for one with several outputs per bank. Both tell
their pads on the `PinManager` (`reportPad`), which is what `PageReadBack`
listens to. An engine that reports its pads in another way extends `PadReadBack`
itself and calls `moved(pin)`: the class has no imports from the tab, so the same
one runs inside a board's worker.

What the callbacks say is only the sign to look. A chip that is reset lets go of
every pad and may tell nobody, so `use()` reads the registers each time. They have
to be up to date when the callback comes: a pad of a group whose pads all drive is
looked at there and then.

A new engine is right when these read right on it: a scanned matrix, one whose rows
are on a 74HC595, a multiplexer with a knob on each channel, a pin that drives
another one with an interrupt on it, and two pins that both drive before one of them
reads the other. Also with a key pressed while no pad moves, after Reset and Stop in
the middle of a hold, and with the wires exchanged while it runs.

## What it does not cover

- **A group with a capacitor or an inductor.** `analogRead()` right after
  charging a capacitor through a pin reads its curve, which the step of the main
  path has. A multiplexer that is scanned with a filter capacitor on its output
  stays wrong.
- **PWM read back** by another pin, such as `pulseIn()` on a jumper from a PWM
  pin. While a row of a matrix is dimmed with a PWM, the matrix has the levels of
  the published solve.
- **Two boards on one net** that is not a plain wire: joined through a resistor,
  or a matrix whose lines are wired to a second board too. Two boards that each
  scan a matrix of their own are both read back.
- **Boards that run on the server** (QEMU): nobody can hold them between two
  instructions.
- **Inputs of chips** on such a net hear of it from the published solve.
- **A pin that feeds a chip's supply**: whether an output of the chip is there at
  all depends on it.

## Files and tests

| File | Role |
|---|---|
| `frontend/src/simulation/spice/deckGroups.ts` | which cards of a deck feel each other, and the cut of one group |
| `frontend/src/simulation/readBack/planGroups.ts` | the groups of a canvas that are read back, their decks, and what a state alters in them |
| `readBack/PadReadBack.ts` | one board's side: states, answers, holds, the purse |
| `readBack/seat.ts` | the desk, the seat, and `PageReadBack` for an engine on the page |
| `readBack/connectReadBack.ts` | the tab's side: when to plan, whom to tell, what a click may ask for |
| `readBack/stateSolver.ts` | the second solver, and the answers of the circuits it knows |
| `readBack/servedPads.ts`, `simulation/solvedLevels.ts` | who writes a pad, and which levels come from a solve |
| `simulation/partPinOwnership.ts` (`isPadTaken`), `spice/electricalResolveHook.ts` (`partCircuitChanged`) | the pads a part drives by itself, and the parts whose cards change by themselves |
| `customChips/chipDriveWatch.ts`, `chipLikePads.ts` | when a chip's output moves, and which pads of parts are outputs of a chip |
| `spice/ports/SolverPort.ts` (`solveAltered`), `spice/wasm/ngspice-interactive-worker.js` | several states of one deck in one message |
| `frontend/src/__tests__/deck-groups.test.ts` | the groups of a deck and their cuts |
| `read-back-plan.test.ts` | which canvases have a group, and which do not |
| `pad-read-back.test.ts` | the states, the holds and the purse, with no engine |
| `connect-read-back.test.ts` | what of the canvas a running board is told, and when |
| `read-back-state-solver.test.ts`, `solver-worker.test.ts` | the questions, in order, on the real solver worker |
| `read-back-uno.test.ts` | a whole Uno with its circuit: a matrix, a multiplexer, clicks, edits, Stop and Reset |
| `helpers/boardBench.ts`, `helpers/solverWorker.ts`, `helpers/avrProgram.ts` | a board of the app with its circuit and the real solver in a test, and programs for it written in the test |
