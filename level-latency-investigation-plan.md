# Level Latency Investigation Plan — Killing the Ramp

**Status: RESOLVED 2026-07-02 via Approach 4b — native MIDI mapping.** The ramp
is dead. See "Final architecture" at the bottom. Approaches 1 and 4a were
executed and negative; 2 and 3 never needed.

## Problem

Knob → *audible* level change (and MIOConsole3d UI) lags the displays:
- EuControl applies level **rises** through a slow protective ramp (~1–2s for large
  moves; cuts are immediate). The ramp is engaged because the bridge emulates an
  **absolute touch-fader** (Avid Control app style: touch-down → absolute values →
  touch-up on `8d.. 0707`).
- Feedback (raw+text) arrives at EuControl's own ~150ms cadence.

Screens are already fixed (they track the commanded target, see
`eucon-control.js` `_levelPending`). The remaining gap is the **actual gain**:
a real analog knob steps the gain per detent with no post-gesture glide.

## Hypothesis

A physical Avid surface's monitor encoder does NOT send absolute positions — it
sends **relative wheel/encoder deltas**, and EuControl applies those as
immediate detent steps (no ramp, no landing-rule ambiguity, no corrections
needed). If we find that message, `adjustLevel` collapses to "send N wheel
ticks" and every workaround in `_sendLevelValue` / `_onLevelMotionStopped`
becomes dead code.

## Known protocol facts (do not re-derive — verified live)

- Monitor level object id: `0707`. Known subtypes:
  - `8d00 0707 …01/00` touch down/up (20-byte payload)
  - `8d02 0707 …<u32 BE>` absolute raw value (0–760, detents every 10)
  - `8d64 0707` raw-position feedback, `8e66 0707` dB-text feedback
- Buttons are `92xx…`: mute `9207`, dim `9206`, sources `9202 <idx> 0009`,
  outputs `92<08+idx> 0000 08`.
- Landing rules, detents, taper: see memory file `eucontrol-level-fader-behavior`
  and the comments in `mio-bridge/src/eucon-control.js`.

## Approach 1 — probe for a wheel/delta subtype (cheapest, do first)

The bridge already exposes a raw-injection path: WS command
`{ "type": "sendEuconHex", "hex": "<csv hex packets>" }` on `ws://localhost:57432`
(handled in `ws-server.js` → `EuconControlProxy.sendHexCsv`).

Procedure:
1. Ensure EuControl connected (`ready=true` in `~/Library/Logs/mio-bridge/stdout.log`)
   and the Grid knob is NOT being touched (probe results are worthless otherwise —
   check for interleaved `stepDb=1.5` sends in the log).
2. Record current raw from a WS snapshot.
3. For each candidate subtype `XX` in `01, 03, 04, 05, 06, 08, 10, 20`, send a
   20-byte packet shaped like the value packet, with a small delta payload:
   - `8dXX0707 00000000 00000000 00000000 00000001` (delta +1?)
   - `8dXX0707 00000000 00000000 00000000 ffffffff` (delta −1?)
   Wait ~700ms after each; check whether raw feedback moved ±1 detent
   **without ramping** (single immediate feedback line, no walk).
4. Also try delta in the FIRST payload word instead of the last, and 8-byte
   short packets (`8dXX0707 000000 01`) — the button family uses short frames.
5. If raw jumps unexpectedly far, restore with a normal `setLevel` and record
   the subtype as dangerous; if unrelated state changes (source/output/mute),
   stop probing that subtype family.
6. Success test: burst 10 deltas at 40ms — audible level must step in real time
   and settle THE INSTANT the burst stops, exactly N detents away, with zero
   corrections in the log.

### Results (2026-07-01) — NEGATIVE, plus hazards found

Probed subtypes `01, 03, 04, 05, 06, 08, 10, 20` in all three shapes (delta in
last u32, delta in first u32, 8-byte short frames) at baseline raw=450:

- **No relative/wheel subtype exists** in that space. Every probe was a no-op
  for level; raw never moved.
- `8d01 0707` with any nonzero payload word (20-byte frame) **sets mute on** —
  it's a mute-family subtype, not a wheel. (An `8d03` short frame flipped mute
  back off once; unconfirmed semantics.)
- **Malformed 8-byte short frames `8d10 0707` / `8d20 0707` drop the EuControl
  session** (`controlReady=false`; it auto-reconnected in ~seconds). Do not
  send short frames on object 0707.
- Probe script kept at scratchpad `probe-wheel.js` pattern: WS `sendEuconHex`,
  watch `levelRaw`/side-effect updates, skip a subtype's `ffffffff` sibling if
  its `+1` behaved absolute (max-volume safety guard).

## Approach 2 — capture a real control source (definitive, needs hardware/app)

The passive tap (`tap.js`) already reassembles and traces EUCON TCP. Options:
- Run the **Avid Control / Pro Tools Control iPad app** against EuControl and
  work the monitor level wheel in it; enable `MIO_BRIDGE_MESSAGE_TRACE=1` and
  diff the surface→EuControl frames against our own. The app pairs via the same
  `_EuConProxy._tcp` Bonjour mechanism the proxy emulates — trace on the REAL
  app's port pair, not the proxy's.
- If any physical EUCON surface (S1, Dock, Artist) is ever available: same, and
  its encoder messages are exactly what we want to replay.

## Approach 3 — different surface personality

`surface-proxy-probe` publishes with `SURFACE_PROXY_TXT_MODE=avid-control`.
Investigate what other TXT modes / device descriptors EuControl accepts
(`proxy-probe.mm` builds the descriptor response). An S1-class personality may
unlock encoder semantics and per-detent behavior. Riskier: EuControl may
demand handshakes we can't fake; time-box this.

## Approach 4 — sidestep EUCON entirely

- Check MIOConsole3d prefs/plists (`~/Library/Preferences/MIOConsole3d/`) for a
  ramp-rate or "monitor level slew" setting — if the ramp is MIO-side and
  configurable, this whole plan shrinks.
- Check whether MIOConsole3d supports direct MIDI/OSC remote control of the
  monitor section; a native binding would beat all of the above for latency.

### Results (2026-07-01) — no ramp setting; NATIVE MIDI MAPPING EXISTS

- `MIOConsole3d.prefs`: no ramp/slew/rate keys. The ramp is EuControl-side (or
  at least not configurable here). `global_enable_external_midi_events=1` and
  `enable_eucon=1` are set.
- **The lead:** `~/Library/Preferences/MIOConsole3d/MHMonitorControlCfg-<mac>.json`
  has `mParameterMappings` — MIOConsole3d's monitor controller natively supports
  MIDI parameter mappings. Slot 0 (currently `enabled: false`) is a prior
  experiment mapping **Port "Grid", channel 0, CC 40** (exactly what the VSN1R
  knob sends, see `grid-bridge.js` `KNOB_CC=40`) to a gain transformer
  `min=-96, max=+30, step=0.5, mode=0`. Slot 1 (enabled) is channel 1 CC 40,
  mode 2 (toggle — likely knob-press → mute).
- If that mapping applies gain natively (no EUCON, no ramp), it beats every
  other approach: knob → MIO gain directly; the EUCON path stays for feedback,
  displays, and Stream Deck.
- **Injection test failed, as expected:** a virtual CoreMIDI source named
  "Grid" + CC40 ch1 did not trigger the enabled slot-1 mapping — MIO binds the
  real hardware endpoint (at startup / by unique ID), not by name. So this can
  only be tested with the physical knob.

### Next step (needs user)

1. In MIOConsole3d's monitor controller mapping UI, enable the slot-0 gain
   mapping (or re-create it) — the config JSON is likely only read at launch,
   so use the UI rather than editing the file.
2. Turn the Grid knob with `MIO_GRID_ENABLE_KNOB_CONTROL` **unset** (so the
   EUCON `setLevel` path doesn't double-apply) and check: does gain step
   immediately, per tick, with no ramp? Does `mode=0` interpret the knob's
   relative encoding (65/63) correctly, or does it jump absolute?
3. If it works: gut the knob→EUCON level path in `grid-bridge.js`, keep the
   bridge for feedback/display only. If relative encoding is the blocker, try
   the transformer's other modes or reconfigure the VSN1R Lua to emit what
   mode 0 expects.

## Where the code changes land (if Approach 1/2 succeeds)

- `mio-bridge/src/eucon-control.js`: `adjustLevel` sends wheel deltas; delete
  wire-bias logic, corrections, touch hold, `_levelPending` machinery (feedback
  becomes trustworthy in real time — re-broadcast it directly).
- Keep the learned dB curve for display and the detent math for stepDb mapping.
- Clients (`grid-bridge.js`, `plugin.js`) unchanged — same WS contract.

## Success criteria

Turning any knob N detents changes the audible gain stepwise as you turn,
MIOConsole3d's UI shows it within ~100ms, and the instant you stop, nothing
moves again — no glide, no correction nudge, round trips exact.

## Final architecture (2026-07-02)

Monitor LEVEL no longer goes through EUCON at all. MIOConsole3d's External
Controller Mapping applies gain natively (instant, no ramp):

- One mapping: `Monitor > MC > Gain` ← Port **"MIO Bridge"** (virtual CoreMIDI
  source owned by grid-bridge), ch 1, CC 40, Mode **Set**, **Min −97 / Max
  +30** — 127 dB over 127 steps = exactly 1.00 dB/step, so MIOConsole3d, the
  EUCON dB text, the VSN1R LCD, and the Stream Deck all display the same
  whole-dB number. (MIO allows only ONE mapping per parameter — everything
  funnels through this port.)
- **VSN1R knob** (element 8): absolute endless 0–127 sending CC40 ch1 on the
  "Grid" port; grid-bridge forwards it verbatim to "MIO Bridge". Knob press =
  CC40 ch2 → separate MIO mapping (Mute, Toggle, port "Grid").
- **Stream Deck + dial**: plugin → WS `setLevel` → ws-server (with
  `MIO_NATIVE_LEVEL=1`) broadcasts `levelNudge` instead of driving EUCON →
  grid-bridge converts delta to an absolute CC on "MIO Bridge" (chains rapid
  ticks off the last target, re-bases on actual level after 1.5 s quiet).
- **Echo**: grid-bridge (`MIO_GRID_ECHO_GAIN=1`) sends the actual gain (from
  the EUCON dB TEXT feedback — never the linear rawToDb approximation, the
  raw taper is nonlinear) back to the knob as CC82 on the "Grid" port (not CC40: a stray CC40=0 reaches the Grid on every gain change and reset the knob — fixed 2026-12-03);
  element 13's `midirx_cb` applies it via `element[8]:endless_value()`
  directly (element 8's timer event never fires — don't put logic there).
  Echo is held for 600 ms around knob input so it never fights a turn.
- EUCON remains as the FEEDBACK/display transport and for mute/dim/mono and
  source/output switching. All the ramp workarounds in `eucon-control.js`
  (`_levelPending`, touch hold, corrections) are now unused for level control
  but left in place — they still run if `MIO_NATIVE_LEVEL` is unset (fallback
  path).

Gotchas that cost time (details in memory `mio-eucon-native-midi-level`):
- MIOConsole3d binds the specific CoreMIDI endpoint instance at
  selection/launch, not the port name: restarting grid-bridge recreates
  "MIO Bridge" and the mapping goes silent until the port is re-picked (or
  MIOConsole3d restarts — safe: DSP runs on the interface hardware).
- Mapping Modes: Set/Momentary/Toggle/Mackie VPOT/Trigger. Mackie VPOT is the
  only relative mode and needs sign-magnitude encoding (1–63 up / 65–127
  down) — the Grid's bin-offset-50 relative encoding reads as "always up".
- Grid: config must be STOREd to module flash or a power cycle reverts it;
  the on-device scripts had drifted from the repo (legacy `eventrx_cb` with
  an uninitialized `rxc` erroring on every event) — repo source of truth is
  now `mio-grid/vsn1r-grid-config.json`.
