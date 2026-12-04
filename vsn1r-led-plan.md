# VSN1R LED plan — knob ring + key mirroring

**STATUS (2026-07): implemented** in vsn1r-grid-config.json (setup 877/899,
draw 849/899 chars — note the real Grid Editor limit is 899, not the 999
cited below; the setup event has only ~22 chars of headroom). Companion .lua
docs synced. Remaining: import the profile via Grid Editor and run the
hardware verification + test checklist below.

**Deploy gotcha:** Grid Editor loads from
`~/Documents/grid-userdata/configs/VSN1R MIO Monitor Controller 1.json`, not
from this repo — after editing `mio-grid/vsn1r-grid-config.json`, copy its
`configs` into that file (preserve `fileName`/`public`/`syncStatus`/`cloudId`)
or the editor will keep loading a stale profile.

Goal for next session: make the VSN1R's LEDs meaningful instead of decorative.

1. **Knob LED arc (5 segments)** — fill tracks monitor level (-96 dB = none lit,
   max = all lit), purple normally, red when mute is active.
2. **Key LEDs (2×4 grid, elements 0–7)** — stop being press-only. Top row
   (elements 0–3) stays lit for the active source (first four sources), bottom
   row (elements 4–6) stays lit for the active output (first three outputs),
   mirroring the Stream Deck + and the VSN1R LCD. Element 7 ("2.0 CAL") keeps
   its current press-only behavior. Example: source "Main" + output "Atmos"
   → both leftmost keys stay illuminated.

## Key finding: the knob-ring code already exists but never runs

The exact behavior in goal 1 is already written — element 8's timer event
(`vsn1r-knob-timer.lua`, and event 6 of element 8 in `vsn1r-grid-config.json`):

```lua
led_value(n,2,lb*2)              -- layer 2: purple arc, fill = level bar
led_value(n,1,mu and 255 or 0)   -- layer 1: red overlay when muted
```

But per the note in `vsn1r-display.lua` ("element 8's timer event never fires;
do not put logic there"), that event is dead. The fix is to move these calls
into a code path that actually executes: the LCD draw event (element 13,
event 8 in the JSON), which is already re-triggered on every level-bar (CC72)
and mute (CC76) change via the `event_trigger(0,6)` / `get(0,6)` mechanism in
`midirx_cb`, plus at least once per second because grid-bridge re-sends all
CCs every `RESEND_MS` (1000 ms).

Layer colors are already configured on element 8 and need no changes:
- layer 2 purple `{130,20,255}` (set in element 8 event 7 config)
- layer 1 red `{255,0,21}` (set in element 8 event 3 config)

## No grid-bridge.js changes needed

`flushState()` already broadcasts everything the LEDs need, every second and on
every change:

| CC | Meaning | Device var |
|----|---------|-----------|
| 70 | active source index (127 = none) | `sx` |
| 71 | active output index (127 = none) | `ox` |
| 72 | level bar 0–127 | `lb` |
| 76 | mute | `mu` |

The 1 s re-send also means LEDs self-heal within a second after a module
reboot, same as the name re-push.

## Implementation (all in vsn1r-grid-config.json, imported via Grid Editor)

Char budget matters: each event block has a 999-char limit (verified live in
Grid Editor 1.6.5). Current usage: element 13 setup = 861, element 13 draw =
722. Both changes below fit.

### 1. Append LED updates to the LCD draw event (element 13, event 8)

Add at the end (before `lcd:draw_swap()` is fine too — order doesn't matter):

```lua
for i=0,3 do led_value(i,2,i==sx and 255 or 0)end
for i=4,6 do led_value(i,2,i-4==ox and 255 or 0)end
led_value(8,2,lb*2)
led_value(8,1,mu and 255 or 0)
```

(~130 chars minified → draw event lands around 852/999.)

Notes:
- `sx==127` / `ox==127` ("none") naturally turns the whole row off.
- Key LEDs use **layer 2** so the built-in layer-1 press feedback still
  flashes on press; each key lights in its own already-configured color
  (`glc(-1,…)` sets all layers, so layer 2 inherits the per-key color).
- Element 7 is deliberately excluded.

### 2. Trigger a redraw on selection changes (element 13 setup, event 0)

`midirx_cb` currently only calls `event_trigger(0,6)` for CC72, CC76, and
name commits — a source/output switch waits up to 1 s for the next CC72
re-send before the LCD highlight and (now) the key LEDs update. Add the
trigger to the CC70/71 branches:

```lua
if q==70 then sx=x;event_trigger(0,6) elseif q==71 then ox=x;event_trigger(0,6) elseif ...
```

(+~16 chars minified (`get(0,6)`×2) → setup event lands around 877/999.)

This also fixes the existing up-to-1 s lag on the LCD selection highlight as
a side effect.

### 3. Retire the dead knob timer code

Empty out element 8 event 6 (leave `--[[tick]]`) and delete
`vsn1r-knob-timer.lua`, or keep the file with a "superseded, see draw event"
note. Update the header comments in `vsn1r-display.lua`, `vsn1r-draw.lua`,
and `vsn1r-setup.lua` to match (those files are docs kept in sync with the
JSON, which is the source of truth).

## Things to verify on hardware (unknowns)

- ~~**Arc fill semantics**~~ RESOLVED (2026-07, from grid-fw source +
  first hardware test): `led_value` takes a *hardware* LED index, not an
  element index. On the VSN1R the arc is hardware LEDs 0–4 (one per segment,
  fill computed per segment: lit when `lb*5 > j*127`) and key LEDs are
  element+10 (hardware 10–17). FW 1.4.0 introduced this remapping;
  `led_address_get(element,n)` resolves it at runtime if ever needed.
- **Arc segment order**: if the fill grows from the wrong end, replace `j`
  with `4-j` in the arc loop's led_value index.
- **Default encoder LED feedback**: element 8 is an absolute endless with gain
  echo, and Grid may draw the encoder position on the arc by itself. If the
  default feedback fights the scripted `led_value`, decouple it (the buttons
  use `self:glp(-1,-1)` for this; check what the equivalent is for the endless
  element / whether `glp(-1,-1)` in event 7 is needed).
- **Layer priority on keys**: confirm a layer-1 press flash still reads well on
  top of a lit layer-2 selection LED, and that releasing the key returns to the
  layer-2 state (i.e. press feedback doesn't zero layer 2). PARTIAL RESOLUTION
  (2026-07, firmware simplecolor.lua): `self:glc(-1,…)` in a button event only
  colors layer 1 — layer 2 rendered black until each mirrored key's button
  event got an explicit `self:glc(2,{{0,0,0,1},{r,g,b,1}})` (black min so
  unselected keys keep only their layer-1 resting glow). Press feedback writes
  layer 1 only, so it cannot zero layer 2.
- **`event_trigger(0,6)` semantics**: it demonstrably re-runs the draw event
  today; just reuse it verbatim rather than reasoning about its arguments.

## Test checklist

1. Turn the knob from -96 dB to max: arc fills 0 → 5 segments, purple.
2. Toggle mute (from Stream Deck AND from the VSN1R mute key): arc turns red
   immediately, returns to purple level fill on unmute.
3. Switch sources from MIOConsole3d / Stream Deck / VSN1R keys: top-row LED
   follows instantly (no 1 s lag), one key lit at a time, in that key's color.
4. Switch outputs: same for bottom-row elements 4–6; element 7 stays dark.
5. Press an unselected key: press flash still visible; selection LED updates
   after the bridge confirms the switch.
6. Reboot the module (unplug/replug): LEDs and LCD repopulate within ~1 s
   without touching anything.
7. Kill grid-bridge: LEDs freeze at last state (acceptable); restart heals.
