# MIDI feedback plan: making EUCON optional

**STATUS (2026-12-22): parked, nothing implemented.** Feasibility was tested by
hand. Pick it up at Phase 1, or wait for the changes under "Feature request for
Metric Halo", which would make most of the workarounds here unnecessary.

## Goal

Run the Grid and Stream Deck without EuControl. That would remove the packet
capture and its permissions, and the surface proxy. EUCON stays the default
until the MIDI mode has proved itself.

## What was found

MIOConsole3d can send a mapped parameter's value back over MIDI (**Send Enable**
in the mapping popup). Tested against the bridge's EUCON state:

| Function | Control over MIDI | Feedback over MIDI |
| --- | --- | --- |
| Level (`Monitor > MC > Gain`) | Works, in use today | Works, at least as prompt as EUCON |
| Mute (`Monitor > MC > Mute`) | Works, in use today (knob press) | Expected, not tested |
| Dim, mono | Expected, not tested | Not tested |
| Source (`Command > Select Monitor Source N`) | Mappable, not tested | None |
| Output | Expected to match source, not tested | Expected none |

- **Source selection is a command, not a parameter.** MIOConsole3d forces its
  mapping to Trigger mode, and Trigger mode sends nothing back. `Current` in
  the popup read 0 with that source active. No parameter version was found.
- **The bridge has no receiving port.** `grid-bridge.js` opens a virtual source
  named "MIO Bridge" but no virtual destination. MIOConsole3d sends feedback to
  the one output with the same name as the input, so today it goes nowhere.
- **Order matters.** If the destination is missing when MIOConsole3d loads its
  mappings, feedback stays off for a mapping until it is reopened and **Set** is
  pressed. After that it followed the port when the port was recreated.
- **Level arrives in whole CC steps** (1 dB with the current range) and read up
  to 1 dB low between steps. Identical values repeat many times during a drag.
- **The settings file is a slow fallback.** MIOConsole3d saved its state about
  6 s after source clicks in three runs. `mio-bridge/src/monitor-config.js`
  already polls `mCurrentSource` and `mCurrentDestination` every 2 s.

To see what MIOConsole3d decided about a port, search
`~/Library/Logs/MIOConsole3d/MIOConsole3d.log` for `[MIDI] feedback for`.

## The tradeoff

Source and output changes made from the Grid or Stream Deck can show at once,
because the bridge knows what it sent. Changes clicked in MIOConsole3d would
show several seconds late, from the settings file.

In return, there would be no missed output changes caused by EuControl not
being told, and probably all four outputs on the Grid keys instead of three.

## Phases

### 1. Receive level feedback

- In `grid-bridge.js`, open a virtual destination named "MIO Bridge" next to the
  existing virtual source.
- Parse CC 40 on channel 1 as `value - 97` dB. Drop repeats.
- **Never forward incoming feedback to the virtual source.** That would loop.
- Log it next to the EUCON level only; do not drive displays from it yet.
- Setup: press **Set** on the Gain mapping again, or restart MIOConsole3d, once
  the port exists.

Done when MIDI and EUCON levels agree within 1 dB for changes made from the
knob, the Stream Deck, the macOS volume keys and MIOConsole3d. Also restart the
Grid bridge and confirm that both control and feedback recover.

### 2. Test mute, dim and mono

- Map each to its own CC on the "MIO Bridge" port in Toggle mode, Send Enabled.
- Check whether dim and mono are `Monitor > MC` parameters or `Command` targets.
  Only parameters are likely to send feedback.
- There is one mapping per parameter, so mute has to move from the "Grid" port
  to "MIO Bridge", and the bridge has to forward the knob press (CC 40,
  channel 2).

If dim or mono send nothing back, use the source/output approach in Phase 3.

### 3. Source and output over MIDI

- Map each source and output command to its own note on the "MIO Bridge" port.
- Test all four outputs. EUCON can only command three.
- Set the displayed state when the command is sent, then correct it from the
  settings file. Ignore the file for several seconds after a command so an old
  save cannot undo a new selection.
- Commands address positions, so check what happens to the mappings when
  sources are added or reordered.

### 4. Optional "no EUCON" mode

- Add an opt-in setting, off by default, with a menu bar toggle.
- `ws-server.js` already relays level to the Grid bridge as `levelNudge` when
  `MIO_NATIVE_LEVEL=1`. Relay source, output, mute, dim and mono the same way.
- `mio-bridge` then needs state from the Grid bridge, and must run without the
  tap or the surface proxy. `controlReady` needs a meaning without EuControl.
- Keep the WebSocket messages unchanged so the Stream Deck plugin still works.
- Document the setup in `README.md` and `release-templates/README.html`: about
  14 new or moved mappings for 7 sources, 4 outputs, mute, dim and mono.

Done when everything works with EuControl quit, including after restarting
MIOConsole3d, either daemon and the Mac.

### Later: finer level steps

A CC gives 1 dB steps. MIOConsole3d's manual recommends a Pitch wheel mapping
(14-bit) for finer gain. The bridge could convert the knob's CC to it.

## Feature request for Metric Halo

Draft, most useful first:

> **Make monitor source and output selection mappable parameters with MIDI
> feedback.**
>
> Gain on the Monitor Controller works very well with MIDI feedback: a
> controller follows changes made anywhere. Source selection can only be mapped
> as a command (Select Monitor Source N). The mapping is forced to Trigger mode
> and sends nothing back, so a controller can switch sources but cannot show
> which one is active.
>
> Either of these would solve it:
>
> 1. An indexed Source parameter and an indexed Output parameter that work in
>    Set mode, where the value is the selected position.
> 2. Feedback from the existing Select Monitor Source / Output commands: on for
>    the active one, off for the others.
>
> Current values should be sent on connection, as they are for gain.
>
> **Also: look for the feedback port again when it appears later.** If a virtual
> port's output does not exist when MIOConsole3d loads the mapping, feedback
> stays off after the output appears, until the mapping is opened and Set is
> pressed.

With the first request, Phase 3 becomes ordinary feedback handling: no settings
file fallback and no late updates. With the second, the extra setup step in
Phase 1 goes away.
