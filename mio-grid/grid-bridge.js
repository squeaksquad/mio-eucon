'use strict';
const fs        = require('fs');
const os        = require('os');
const path      = require('path');
const WebSocket = require('ws');
const midi      = require('midi');

// ── Config ────────────────────────────────────────────────────────────────────
const BRIDGE_URL     = 'ws://localhost:57432';
const MIDI_PORT_NAME = process.env.MIO_GRID_PORT || 'Grid';
const MIDI_CHANNEL   = 0; // 0-indexed → channel 1
const ENABLE_KNOB_CONTROL = process.env.MIO_GRID_ENABLE_KNOB_CONTROL === '1';
const KNOB_CC        = Number.parseInt(process.env.MIO_GRID_KNOB_CC || '40', 10);
// Echo the current monitor gain back to the knob as ECHO_CC so an
// absolute-mode endless element stays in sync when the level is changed
// elsewhere (Stream Deck, MIOConsole3d UI, EUCON). Only useful when the Grid
// element is in Absolute mode and MIOConsole3d maps CC40 -> MC Gain (Set).
const ECHO_GAIN      = process.env.MIO_GRID_ECHO_GAIN === '1';
// The echo uses its own CC, NOT KNOB_CC: something outside the bridge sends
// CC40 value 0 to the Grid whenever MIOConsole3d's gain changes (captured
// 2026-12-03 — the knob re-seated to 0 after every tick with no CC40 sent
// from here), so the module must not treat incoming CC40 as a seat value.
// Must match the q==<n> branch in the VSN1R setup script's midirx_cb.
const ECHO_CC        = Number.parseInt(process.env.MIO_GRID_ECHO_CC || '82', 10);
const ECHO_HOLD_MS   = Number.parseInt(process.env.MIO_GRID_ECHO_HOLD_MS || '600', 10);
// Match the MIOConsole3d CC40 -> MC Gain mapping exactly. Min -97 / Max +30
// spans 127 dB over 127 CC steps = 1.00 dB per step, so every knob position
// is a whole dB and MIOConsole3d, EUCON text, the VSN1R LCD, and the Stream
// Deck all display the same number (CC 0 = -97 clamps to the -96 floor).
const GAIN_MIN_DB    = Number.parseFloat(process.env.MIO_GRID_GAIN_MIN_DB || '-97');
const GAIN_MAX_DB    = Number.parseFloat(process.env.MIO_GRID_GAIN_MAX_DB || '30');
const LEVEL_STEP_DB  = Number.parseFloat(process.env.MIO_GRID_LEVEL_STEP_DB || '1.5');
const KNOB_MIN_MS    = Number.parseInt(process.env.MIO_GRID_KNOB_MIN_MS || '40', 10);
const RESEND_MS      = 1000;
// WS 'update' messages have been observed to silently go missing (see the
// name-sync notes below) — for selection/mute state a missed update used to
// persist until a reconnect or the next knob-command reconcile. This poll
// bounds that staleness the same way NAME_SYNC_POLL_MS does for names.
const SNAPSHOT_POLL_MS = 2000;
const CONNECT_SNAPSHOT_FALLBACK_MS = 750;
const COMMAND_REFRESH_DELAY_MS = 650;
const DEBUG_MIDI     = process.env.MIO_GRID_DEBUG === '1';

// VSN1R key presses (Grid default button MIDI: note-on ch1, note = 32 +
// element index, velocity = button value). The keys command selection through
// the bridge (EUCON) instead of MIOConsole3d MIDI note mappings: EUCON-
// commanded switches always produce feedback, while the console's own EUCON
// notification after a MIDI-mapped switch is intermittently dropped
// (diagnosed 2026-07-03). Top row (elements 0-3) = sources 0-3, bottom row
// (elements 4-6) = outputs 0-2, element 7 = dim toggle. Output slot 3 cannot
// be EUCON-commanded: the surface only exposes three output slot controls
// (0x00100500/600/700); slot 3 would hit 0x00100800, which cycles sources.
// Remove the old note mappings in MIOConsole3d; until then a press
// double-fires, which is harmless (same target, idempotent).
const KEY_NOTE_BASE = 32;
const KEY_COUNT = 8;

// CC assignments (must match constants in your Grid Lua script)
const CC = {
  SOURCE_INDEX:  70,  // 0-based active source index (127 = none)
  OUTPUT_INDEX:  71,  // 0-based active output index (127 = none)
  LEVEL_BAR:     72,  // levelRaw 0-760 → 0-127 for bar fill
  LEVEL_INT:     73,  // absolute integer dB (e.g. 61 for -61.0 dB)
  LEVEL_TENTHS:  74,  // tenths digit (0-9)
  LEVEL_SIGN:    75,  // 0 = negative, 1 = zero or positive
  MUTE:          76,  // 0 = off, 127 = on
  DIM:           77,  // 0 = off, 127 = on
  MONO:          78,  // 0 = off, 127 = on
  READY:         79,  // 0 = bridge/control not ready, 127 = ready
};

// ── State ─────────────────────────────────────────────────────────────────────
const state = {
  sources:  [],
  outputs:  [],
  source:   null,
  output:   null,
  level:    null,
  levelRaw: null,
  levelFromRaw: false,
  mute:     false,
  dim:      false,
  mono:     false,
  controlReady: false,
};
const knob = {
  lastIgnoredValue: null,
};

// ── Key assignment ────────────────────────────────────────────────────────────
// By default the four source keys select Monitor Controller sources 0-3 and
// the three output keys select outputs 0-2, in console order. MIOConsole3d
// appends new sources at the end, so to put a different one on a key, list
// the wanted items per key (by name, or by 0-based console index) in
//   ~/Library/Application Support/MIO Bridge/grid-keys.json
//   { "sourceKeys": ["Main", "7.1.4", "REF", "AVR"],
//     "outputKeys": ["Atmos", "2.1", "Atmos Gate"] }
// (the menu bar app's "Grid Source Keys" / "Grid Output Keys" menus write
// this file). A null/missing/unknown entry leaves that key on its default.
// The device still thinks in positions: the bridge pushes names and the
// active index in this remapped order, so LCD labels and key LEDs follow
// along without any change to the Grid profile. The file is re-read when it
// changes; no restart needed.
const SOURCE_KEY_COUNT = 4;
const OUTPUT_KEY_COUNT = 3;
// Only output slots 0-2 can be EUCON-commanded (see KEY_NOTE_BASE comment).
const OUTPUT_COMMANDABLE = 3;
const GRID_KEYS_FILE = process.env.MIO_GRID_KEYS_FILE
  || path.join(os.homedir(), 'Library', 'Application Support', 'MIO Bridge', 'grid-keys.json');

function loadKeyConfig(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (_) {
    return { sourceKeys: [], outputKeys: [] }; // no file: console order
  }
  try {
    const parsed = JSON.parse(text);
    const list = (name) => {
      const keys = parsed[name] ?? [];
      if (!Array.isArray(keys)) throw new Error(`"${name}" must be an array`);
      return keys;
    };
    const config = { sourceKeys: list('sourceKeys'), outputKeys: list('outputKeys') };
    console.log(`[keys] ${file}: ${JSON.stringify(config)}`);
    return config;
  } catch (err) {
    console.warn(`[keys] ignoring ${file}: ${err.message}`);
    return { sourceKeys: [], outputKeys: [] };
  }
}

// order[position] = console index (-1 = nothing on that key). Positions
// 0..keyCount-1 are the keys; the remaining items follow in console order.
function computeKeyOrder(items, wanted, keyCount) {
  const keys = new Array(keyCount).fill(-1);
  const used = new Set();
  for (let k = 0; k < keyCount; k++) {
    const want = wanted[k];
    const idx = typeof want === 'string' ? items.indexOf(want)
      : Number.isInteger(want) ? want : -1;
    if (idx >= 0 && idx < items.length && !used.has(idx)) {
      keys[k] = idx;
      used.add(idx);
    }
  }
  for (let k = 0; k < keyCount; k++) {
    if (keys[k] < 0 && k < items.length && !used.has(k)) {
      keys[k] = k;
      used.add(k);
    }
  }
  const rest = items.map((_, i) => i).filter(i => !used.has(i));
  return rest.length ? keys.concat(rest) : keys;
}

let keyConfig = loadKeyConfig(GRID_KEYS_FILE);
const sourceOrder = () => computeKeyOrder(state.sources, keyConfig.sourceKeys, SOURCE_KEY_COUNT);
const outputOrder = () => computeKeyOrder(state.outputs, keyConfig.outputKeys, OUTPUT_KEY_COUNT);

// ── Grid MIDI ports ───────────────────────────────────────────────────────────
// The Grid is optional and hot-pluggable. This process also hosts the virtual
// source that carries Stream Deck and macOS volume changes, so it must keep
// running when no Grid is attached.
const GRID_PORT_POLL_MS = 1000;
// A fast USB drop/re-enumeration can fall between two polls: the port name
// never goes missing, but the open handle points at the dead endpoint and
// feedback silently stops (seen 2026-12-23). The midi module does not expose
// endpoint IDs, so rebind both ports periodically instead.
const GRID_REBIND_MS = 5000;
const GRID_INPUT_QUIET_MS = 1000; // don't rebind the input mid-gesture
const midiOut = new midi.Output();
const midiIn = new midi.Input();
midiIn.ignoreTypes(false, false, false);
let gridOutOpen = false;
let gridInOpen = false;
let lastOutBindAt = 0;
let lastInBindAt = 0;
let lastGridInputAt = 0;

function findPort(port) {
  for (let i = 0; i < port.getPortCount(); i++) {
    if (port.getPortName(i).includes(MIDI_PORT_NAME)) return i;
  }
  return -1;
}

// Open or close the Grid ports to match what is attached right now.
function syncGridPorts() {
  const now = Date.now();
  const outIndex = findPort(midiOut);
  if (outIndex >= 0 && !gridOutOpen) {
    midiOut.openPort(outIndex);
    gridOutOpen = true;
    lastOutBindAt = now;
    console.log(`[midi] Opened port ${outIndex}: ${midiOut.getPortName(outIndex)}`);
    // The module's RAM starts empty: send it everything now.
    flushState();
    lastNameSignature = null;
    runGridNameSync();
  } else if (outIndex < 0 && gridOutOpen) {
    midiOut.closePort();
    gridOutOpen = false;
    console.log(`[midi] Port "${MIDI_PORT_NAME}" disconnected; waiting for it to return.`);
  } else if (outIndex >= 0 && now - lastOutBindAt >= GRID_REBIND_MS) {
    midiOut.closePort();
    midiOut.openPort(outIndex);
    lastOutBindAt = now;
  }

  // The input port is always needed: key presses (notes 32-39) are routed
  // through the bridge even when knob control and gain echo are off.
  const inIndex = findPort(midiIn);
  if (inIndex >= 0 && !gridInOpen) {
    midiIn.openPort(inIndex);
    gridInOpen = true;
    lastInBindAt = now;
    console.log(`[midi] Listening on port ${inIndex}: ${midiIn.getPortName(inIndex)}`);
  } else if (inIndex < 0 && gridInOpen) {
    midiIn.closePort();
    gridInOpen = false;
  } else if (inIndex >= 0 && now - lastInBindAt >= GRID_REBIND_MS
      && now - lastGridInputAt >= GRID_INPUT_QUIET_MS) {
    midiIn.closePort();
    midiIn.openPort(inIndex);
    lastInBindAt = now;
  }
}

if (ENABLE_KNOB_CONTROL && ECHO_GAIN) {
  // Absolute knob values (echo mode) would be misread as relative deltas by
  // the EUCON path — running both double-applies every turn.
  console.warn('[midi] MIO_GRID_ENABLE_KNOB_CONTROL and MIO_GRID_ECHO_GAIN are both set; these are mutually exclusive. Ignoring knob control.');
}
const knobControlActive = ENABLE_KNOB_CONTROL && !ECHO_GAIN;
if (!knobControlActive) {
  console.log('[midi] Grid knob control disabled (keys and display feedback remain active).');
}
if (ECHO_GAIN) console.log(`[midi] Gain echo enabled: cc ${ECHO_CC} tracks monitor gain (${GAIN_MIN_DB}..${GAIN_MAX_DB} dB).`);

// Native level control for non-MIDI clients (Stream Deck): ws-server relays
// their setLevel deltas as `levelNudge`; we apply them as an absolute CC on a
// virtual MIDI source that MIOConsole3d maps to MC Gain with the same taper
// as the Grid knob mapping (Set mode, GAIN_MIN_DB..GAIN_MAX_DB).
const NATIVE_PORT_NAME = process.env.MIO_GRID_NATIVE_PORT || 'MIO Bridge';
const NUDGE_CHAIN_MS = 1500;
let nativeOut = null;
if (ECHO_GAIN) {
  nativeOut = new midi.Output();
  nativeOut.openVirtualPort(NATIVE_PORT_NAME);
  console.log(`[midi] Virtual source "${NATIVE_PORT_NAME}" open for native level control.`);
}
let nativeTargetDb = null;
let lastNudgeAt = 0;
function handleLevelNudge(delta, stepDb) {
  if (!nativeOut || !Number.isFinite(delta) || delta === 0) return;
  const now = Date.now();
  // Chain rapid ticks off the last commanded target; re-base on the actual
  // level once the dial has been quiet long enough for feedback to settle.
  const base = nativeTargetDb != null && now - lastNudgeAt < NUDGE_CHAIN_MS
    ? nativeTargetDb
    : displayDb();
  if (!Number.isFinite(base)) return;
  nativeTargetDb = Math.max(-96, Math.min(GAIN_MAX_DB, base + delta * (Number.isFinite(stepDb) ? stepDb : 1)));
  lastNudgeAt = now;
  const cc = Math.max(0, Math.min(127, Math.round(nativeTargetDb - GAIN_MIN_DB)));
  nativeOut.sendMessage([0xB0 | MIDI_CHANNEL, KNOB_CC, cc]);
  if (DEBUG_MIDI) console.log(`[midi] native nudge ${delta} -> ${nativeTargetDb} dB (cc ${cc})`);
}

function sendCC(cc, value) {
  if (!gridOutOpen) return;
  const clipped = Math.max(0, Math.min(127, Math.round(value)));
  midiOut.sendMessage([0xB0 | MIDI_CHANNEL, cc, clipped]);
  if (DEBUG_MIDI) console.log(`[midi] cc ${cc} = ${clipped}`);
}

function rawToDb(raw) {
  if (!Number.isFinite(raw)) return null;
  return Math.round(((raw / 8) - 95) * 10) / 10;
}

function displayDb() {
  const db = parseFloat(state.level);
  if (Number.isFinite(db)) return db;
  return rawToDb(state.levelRaw);
}

function relativeDelta(value) {
  if (value === 65 || value === 1) return 1;
  if (value === 63 || value === 127) return -1;
  if (value >= 51 && value <= 56) return 1;
  if (value >= 44 && value <= 49) return -1;
  return 0;
}

function knobDelta(value) {
  return relativeDelta(value);
}

let bridgeWs = null;
let snapshotRefreshTimer = null;
let lastSnapshotLogKey = null;
function bridgeSend(msg) {
  if (bridgeWs?.readyState === WebSocket.OPEN) {
    bridgeWs.send(JSON.stringify(msg));
  }
}

function requestSnapshot(reason = 'manual') {
  if (bridgeWs?.readyState !== WebSocket.OPEN) return;
  bridgeSend({ type: 'getSnapshot' });
  if (DEBUG_MIDI) console.log(`[bridge] requested snapshot reason=${reason}`);
}

function refreshAfterCommand() {
  clearTimeout(snapshotRefreshTimer);
  snapshotRefreshTimer = setTimeout(() => {
    snapshotRefreshTimer = null;
    requestSnapshot('command-reconcile');
  }, COMMAND_REFRESH_DELAY_MS);
}

// Knob ticks are coalesced rather than dropped: the first tick after an idle
// period is sent immediately (lowest latency), and further ticks inside the
// KNOB_MIN_MS window accumulate into one delta flushed at the window boundary.
// Nothing is lost, and only turns the user actually made are ever sent.
const LEVEL_FEEDBACK_HOLD_MS = 300;
let lastKnobSendAt = 0;
let pendingKnobDelta = 0;
let knobFlushTimer = null;
let levelFeedbackHoldUntil = 0;

// EuControl feedback lags a command by ~150ms; update the display immediately
// and let the (matching) feedback value land afterwards.
function optimisticallyAdjustLevel(delta) {
  if (!state.controlReady) return;
  const deltaDb = delta * LEVEL_STEP_DB;
  if (Number.isFinite(state.levelRaw)) {
    state.levelRaw = Math.max(0, Math.min(760, Math.round(state.levelRaw + deltaDb * 8)));
    state.level = rawToDb(state.levelRaw);
    state.levelFromRaw = true;
  } else {
    const db = parseFloat(state.level);
    if (Number.isFinite(db)) state.level = Math.round((db + deltaDb) * 10) / 10;
  }
  flushState();
}

function flushKnobDelta() {
  knobFlushTimer = null;
  if (!pendingKnobDelta) return;
  if (bridgeWs?.readyState !== WebSocket.OPEN) {
    // Never replay stale turns after a reconnect
    pendingKnobDelta = 0;
    return;
  }
  const delta = pendingKnobDelta;
  pendingKnobDelta = 0;
  lastKnobSendAt = Date.now();
  levelFeedbackHoldUntil = lastKnobSendAt + LEVEL_FEEDBACK_HOLD_MS;
  if (DEBUG_MIDI) console.log(`[midi] knob send delta=${delta}`);
  optimisticallyAdjustLevel(delta);
  bridgeSend({ type: 'setLevel', delta, stepDb: LEVEL_STEP_DB, ts: lastKnobSendAt });
  refreshAfterCommand();
}

// Key press -> EUCON-commanded selection via ws-server (same path as the
// Stream Deck). velocity 0 = release, ignored.
function handleKeyPress(element) {
  const msg = element < SOURCE_KEY_COUNT
    ? { type: 'setSource', index: sourceOrder()[element] }
    : element < SOURCE_KEY_COUNT + OUTPUT_KEY_COUNT
      ? { type: 'setOutput', index: outputOrder()[element - SOURCE_KEY_COUNT] }
      : { type: 'setDim' };
  if (msg.type !== 'setDim' && !(msg.index >= 0)) {
    console.warn(`[midi] key ${element} has nothing assigned; ignored.`);
    return;
  }
  if (msg.type === 'setOutput' && msg.index >= OUTPUT_COMMANDABLE) {
    console.warn(`[midi] key ${element}: output slot ${msg.index} cannot be EUCON-commanded; ignored.`);
    return;
  }
  if (bridgeWs?.readyState !== WebSocket.OPEN) {
    console.warn(`[midi] key ${element} pressed but bridge is disconnected; ignored.`);
    return;
  }
  if (DEBUG_MIDI) console.log(`[midi] key ${element} -> ${msg.type} ${msg.index}`);
  bridgeSend(msg);
  refreshAfterCommand();
}

let lastKnobInputAt = 0;
midiIn.on('message', (_deltaTime, message) => {
  lastGridInputAt = Date.now();
  const [status, number, value] = message;
  const command = status & 0xf0;
  const channel = status & 0x0f;
  if (command === 0x90 && channel === MIDI_CHANNEL && value > 0) {
    const element = number - KEY_NOTE_BASE;
    if (element >= 0 && element < KEY_COUNT) handleKeyPress(element);
    return;
  }
  if (command !== 0xb0 || channel !== MIDI_CHANNEL || number !== KNOB_CC) return;
  if (DEBUG_MIDI) console.log(`[midi] raw knob cc ${number} value=${value}`);
  // The user has their hand on the knob — don't echo a stale gain value back
  // underneath the turn.
  lastKnobInputAt = Date.now();
  // MIOConsole3d allows one mapping per parameter, so the MC Gain mapping
  // points at the "MIO Bridge" virtual source; forward the knob's absolute
  // CC there so knob and Stream Deck share the single mapping.
  if (nativeOut) {
    nativeOut.sendMessage([status, number, value]);
    nativeTargetDb = null; // knob moved: re-base the next Stream Deck nudge
  }
  if (!knobControlActive) return;
  const delta = knobDelta(value);
  if (!delta) {
    if (DEBUG_MIDI && value !== knob.lastIgnoredValue) {
      knob.lastIgnoredValue = value;
      console.log(`[midi] ignored knob cc ${number} value=${value}`);
    }
    return;
  }
  knob.lastIgnoredValue = null;
  pendingKnobDelta += delta;
  const now = Date.now();
  const elapsed = now - lastKnobSendAt;
  if (elapsed >= KNOB_MIN_MS) {
    clearTimeout(knobFlushTimer);
    flushKnobDelta();
  } else if (!knobFlushTimer) {
    knobFlushTimer = setTimeout(flushKnobDelta, KNOB_MIN_MS - elapsed);
  }
});

// ── State → MIDI ──────────────────────────────────────────────────────────────
function flushState() {
  // Source index
  // Position in the key order, not the console index (see sourceOrder)
  const srcIdx = state.sources.indexOf(state.source);
  const srcPos = srcIdx >= 0 ? sourceOrder().indexOf(srcIdx) : -1;
  sendCC(CC.SOURCE_INDEX, srcPos >= 0 ? srcPos : 127);

  // Output index
  const dstIdx = state.outputs.indexOf(state.output);
  const dstPos = dstIdx >= 0 ? outputOrder().indexOf(dstIdx) : -1;
  sendCC(CC.OUTPUT_INDEX, dstPos >= 0 ? dstPos : 127);

  // Level bar — use levelRaw (0-760) when available, fall back to dB
  const raw = state.levelRaw;
  if (Number.isFinite(raw)) {
    sendCC(CC.LEVEL_BAR, (raw / 760) * 127);
  } else {
    const db = parseFloat(state.level);
    if (Number.isFinite(db)) {
      const clamped = Math.max(-96, Math.min(0, db));
      sendCC(CC.LEVEL_BAR, ((clamped + 96) / 96) * 127);
    }
  }

  // Level text — split dB string into integer + tenths + sign for Lua display
  const db = displayDb();
  if (db != null) {
    const abs    = Math.abs(db);
    const intPart = Math.floor(abs);
    const tenths  = Math.round((abs - intPart) * 10) % 10;
    sendCC(CC.LEVEL_INT,    Math.min(127, intPart));
    sendCC(CC.LEVEL_TENTHS, tenths);
    sendCC(CC.LEVEL_SIGN,   db < 0 ? 0 : 1);
  }

  // Gain echo — keep an absolute-mode knob's internal value in sync with the
  // actual monitor gain (same linear taper as MIOConsole3d's CC40 Set mapping).
  if (ECHO_GAIN && Date.now() - lastKnobInputAt > ECHO_HOLD_MS) {
    if (db != null) {
      const clamped = Math.max(GAIN_MIN_DB, Math.min(GAIN_MAX_DB, db));
      sendCC(ECHO_CC, ((clamped - GAIN_MIN_DB) / (GAIN_MAX_DB - GAIN_MIN_DB)) * 127);
    }
  }

  // Booleans
  sendCC(CC.MUTE, state.mute ? 127 : 0);
  sendCC(CC.DIM,  state.dim  ? 127 : 0);
  sendCC(CC.MONO, state.mono ? 127 : 0);
  sendCC(CC.READY, state.controlReady ? 127 : 0);
}

// ── Live name push (MIDI) ────────────────────────────────────────────────────
// Source/output names are pushed to the VSN1R over MIDI instead of being
// hardcoded in the Grid profile, so a rename in MIOConsole3d reaches the LCD
// with zero manual steps. Protocol (received by midirx_cb in the profile's
// Setup event): CC80 selects a slot and clears the device-side buffer, CC81
// appends one ASCII char (32-126) per message, CC81 value 0 commits the
// buffer into the slot (no redraw per commit — the storm of 26 redraws per
// push stalled the module; the 1 s CC72 resend redraw displays new names).
//
// Slot map (must match nt={sf,df,sn,dn} in vsn1r-setup.lua — the device
// routes slot -> nt[slot//8+1][slot%8+1]):
//   0-7   sf  source full names (truncated to 18 chars here)
//   8-15  df  output full names (18 chars)
//   16-23 sn  source short codes (derived here, 4 chars; LCD draws first 4)
//   24-31 dn  output short codes (4 chars; LCD draws first 3)
// Every used slot is sent on each push so removed entries clear to "".
const NAME_CC_SLOT = 80;
const NAME_CC_CHAR = 81;
const NAME_FULL_MAX = 18;
const NAME_SHORT_MAX = 4;
const NAME_SLOTS_FULL = 8;   // per side (sources / outputs)
const NAME_SYNC_DEBOUNCE_MS = 1500;
// The event-driven trigger has been observed to miss a rename with no visible
// disconnect/error (WS stays ESTABLISHED, later state is correct, but no
// 'update' message for that change ever arrives — cause unconfirmed). The
// poll below bounds staleness; names only hit the wire when the signature
// changes. The separate 30 s unconditional re-push covers device reboots,
// which wipe the module's RAM-resident name arrays without anything
// observable on the computer side (the MIDI port stays open).
const NAME_SYNC_POLL_MS = 5000;
const NAME_REPUSH_MS = 30000;
let nameSyncDebounceTimer = null;
let nameSyncPollTimer = null;
let nameRepushTimer = null;
let lastNameSignature = null;

function scheduleGridNameSync() {
  clearTimeout(nameSyncDebounceTimer);
  nameSyncDebounceTimer = setTimeout(runGridNameSync, NAME_SYNC_DEBOUNCE_MS);
}

fs.watchFile(GRID_KEYS_FILE, { interval: 1000 }, () => {
  keyConfig = loadKeyConfig(GRID_KEYS_FILE);
  runGridNameSync();
});

function runGridNameSync() {
  if (!gridOutOpen) return; // pushed when the Grid is attached
  if (!state.sources.length && !state.outputs.length) return; // no data yet
  const signature = JSON.stringify({ sources: state.sources, outputs: state.outputs, keyConfig });
  if (signature === lastNameSignature) return;
  lastNameSignature = signature;
  pushNamesToGrid();
}

// ASCII-only: the device rebuilds strings with string.char on 7-bit CC
// values, so anything outside 32-126 must be mapped away here, not there.
function sanitizeName(name) {
  return String(name ?? '')
    .replace(/[^\x20-\x7e]/g, '?')
    .trim();
}

// Auto short code for the LCD's compact rows. Rules chosen to reproduce the
// codes that used to be hand-picked:
//   "Atmos Gate" -> "AG", "Cue Fold" -> "CF"   (multi-word: initials)
//   "Atmos" -> "A", "Main" -> "M"              (single mixed-case word: initial)
//   "REF" -> "REF", "AVR" -> "AVR"             (short all-caps acronym: keep)
//   "2.1" -> "2.1", "7.1.4" -> "714"           (no letters: keep, strip
//                                               punctuation only if too long)
function shortCode(name) {
  const s = sanitizeName(name);
  if (!s) return '';

  if (!/[A-Za-z]/.test(s)) {
    if (s.length <= NAME_SHORT_MAX) return s;
    return s.replace(/[^0-9A-Za-z]/g, '').slice(0, NAME_SHORT_MAX);
  }

  const words = s.split(/\s+/).filter(Boolean);
  if (words.length > 1) {
    return words.map(word => word[0].toUpperCase()).join('').slice(0, NAME_SHORT_MAX);
  }

  if (s.length <= NAME_SHORT_MAX && !/[a-z]/.test(s)) return s; // acronym
  return s[0].toUpperCase();
}

function sendName(slot, text) {
  sendCC(NAME_CC_SLOT, slot);
  for (const ch of text) {
    sendCC(NAME_CC_CHAR, ch.charCodeAt(0));
  }
  sendCC(NAME_CC_CHAR, 0); // commit
}

function pushNamesToGrid() {
  if (!gridOutOpen) return;
  // Names go out in key order so the device's positional tables match
  const sources = sourceOrder().slice(0, NAME_SLOTS_FULL).map(i => state.sources[i]);
  const outputs = outputOrder().slice(0, NAME_SLOTS_FULL).map(i => state.outputs[i]);

  for (let i = 0; i < NAME_SLOTS_FULL; i++) {
    sendName(i, sanitizeName(sources[i]).slice(0, NAME_FULL_MAX));
    sendName(NAME_SLOTS_FULL + i, sanitizeName(outputs[i]).slice(0, NAME_FULL_MAX));
  }
  for (let i = 0; i < 4; i++) {
    sendName(16 + i, sources[i] != null ? shortCode(sources[i]) : '');
  }
  flushState(); // active-source position may have moved with the order
  for (let i = 0; i < 3; i++) {
    sendName(24 + i, outputs[i] != null ? shortCode(outputs[i]) : '');
  }
  console.log(`[names] pushed ${sources.length} sources + ${outputs.length} outputs to grid`);
}

// ── Bridge WebSocket ──────────────────────────────────────────────────────────
function connect() {
  const ws = new WebSocket(BRIDGE_URL);
  bridgeWs = ws;
  let resendTimer = null;
  let snapshotPollTimer = null;
  let connectFallbackTimer = null;
  let sawInitialSnapshot = false;

  ws.on('open', () => {
    console.log('[bridge] Connected.');
    connectFallbackTimer = setTimeout(() => {
      if (!sawInitialSnapshot) requestSnapshot('connect-fallback');
    }, CONNECT_SNAPSHOT_FALLBACK_MS);
    resendTimer = setInterval(flushState, RESEND_MS);
    snapshotPollTimer = setInterval(() => requestSnapshot('staleness-poll'), SNAPSHOT_POLL_MS);
    nameSyncPollTimer = setInterval(runGridNameSync, NAME_SYNC_POLL_MS);
    nameRepushTimer = setInterval(() => {
      if (state.sources.length || state.outputs.length) pushNamesToGrid();
    }, NAME_REPUSH_MS);
  });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (_) { return; }

    if (msg.type === 'levelNudge') {
      handleLevelNudge(msg.delta, msg.stepDb);
      return;
    }

    if (msg.type === 'snapshot') {
      sawInitialSnapshot = true;
      clearTimeout(connectFallbackTimer);
      // Mid-turn, the optimistic level is newer than a polled snapshot —
      // keep the local level fields and take everything else.
      const kept = Date.now() < levelFeedbackHoldUntil
        ? { level: state.level, levelRaw: state.levelRaw, levelFromRaw: state.levelFromRaw }
        : null;
      Object.assign(state, msg.state);
      state.levelFromRaw = false;
      if (kept) Object.assign(state, kept);
      logSnapshotIfChanged();
      flushState();
      scheduleGridNameSync();
    } else if (msg.type === 'update') {
      const isLevelField = msg.field === 'level' || msg.field === 'levelRaw' || msg.field === 'levelStep';
      if (isLevelField && Date.now() < levelFeedbackHoldUntil) {
        // Mid-turn: the optimistic value is newer than this in-flight feedback
        return;
      }
      state[msg.field] = msg.value;
      if (msg.field === 'levelStep' && msg.level !== undefined) {
        state.level = msg.level;
        state.levelFromRaw = false;
      } else if (msg.field === 'level') {
        state.levelFromRaw = false;
      }
      // levelRaw is stored for the LEVEL_BAR only. It must NOT overwrite
      // state.level: rawToDb is a linear approximation of EUCON's nonlinear
      // raw taper, and the gain echo needs the exact dB text or the knob gets
      // re-seated off-position. displayDb() still falls back to rawToDb when
      // no text has arrived at all.
      flushState();
      if (msg.field === 'sources' || msg.field === 'outputs') {
        scheduleGridNameSync();
      }
    }
  });

  ws.on('close', () => {
    if (bridgeWs === ws) bridgeWs = null;
    clearTimeout(connectFallbackTimer);
    clearTimeout(snapshotRefreshTimer);
    snapshotRefreshTimer = null;
    clearTimeout(knobFlushTimer);
    knobFlushTimer = null;
    pendingKnobDelta = 0;
    clearInterval(resendTimer);
    clearInterval(snapshotPollTimer);
    clearInterval(nameSyncPollTimer);
    clearInterval(nameRepushTimer);
    console.log('[bridge] Disconnected — retrying in 3 s...');
    setTimeout(connect, 3000);
  });

  ws.on('error', () => {});
}

function logSnapshotIfChanged() {
  const key = JSON.stringify({
    source: state.source,
    output: state.output,
    level: state.level,
    levelRaw: state.levelRaw,
    mute: state.mute,
    dim: state.dim,
    mono: state.mono,
    sources: state.sources,
    outputs: state.outputs,
    ready: state.controlReady,
  });
  if (key === lastSnapshotLogKey) return;
  lastSnapshotLogKey = key;
  console.log(`[bridge] Snapshot — source="${state.source}" output="${state.output}" level=${state.level} mute=${state.mute} dim=${state.dim} mono=${state.mono} ready=${state.controlReady}`);
  console.log(`[bridge] Sources: ${JSON.stringify(state.sources)}`);
  console.log(`[bridge] Outputs: ${JSON.stringify(state.outputs)}`);
}

syncGridPorts();
if (!gridOutOpen) console.log(`[midi] Port "${MIDI_PORT_NAME}" not found; running without the Grid until it is plugged in.`);
setInterval(syncGridPorts, GRID_PORT_POLL_MS);
connect();
