'use strict';
const WebSocket = require('ws');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const LOG_DIR = path.join(os.homedir(), 'Library', 'Logs', 'mio-bridge');
const LOG_FILE = path.join(LOG_DIR, 'streamdeck-plugin.log');
const DEFAULT_VISUAL_MIN_DB = -96;
const DEFAULT_VISUAL_MAX_DB = -10;
const DEFAULT_LEVEL_STEP_DB = 1;
const MONO_HOTKEY_DEBOUNCE_MS = 500;
const LEVEL_FEEDBACK_HOLD_MS = 300;
const DIAL_GESTURE_IDLE_MS = 280;
const CONNECT_SNAPSHOT_FALLBACK_MS = 750;
const COMMAND_REFRESH_DELAY_MS = 650;
let lastMonoHotkeyAt = 0;
let levelFeedbackHoldUntil = 0;
let dialDirection = 0;
let dialLastAt = 0;

// The log grows forever otherwise (it had reached 395 MB). No fd is held
// open between writes, so rename rotation is safe; size is checked every
// LOG_CHECK_EVERY writes to keep the stat() overhead off the hot path.
const LOG_MAX_BYTES = 5 * 1024 * 1024;
const LOG_CHECK_EVERY = 200;
let logWritesUntilCheck = 0;

function rotateLogIfNeeded() {
  try {
    if (fs.statSync(LOG_FILE).size <= LOG_MAX_BYTES) return;
    fs.rmSync(`${LOG_FILE}.1`, { force: true });
    fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch (_) {}
}

function log(line) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    if (logWritesUntilCheck-- <= 0) {
      logWritesUntilCheck = LOG_CHECK_EVERY;
      rotateLogIfNeeded();
    }
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`);
  } catch (_) {}
}

// ── Parse Stream Deck CLI args ────────────────────────────────────────────────
// Stream Deck launches the plugin with:
//   node plugin.js -port XXXX -pluginUUID <uuid> -registerEvent registerPlugin -info <json>
function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i].startsWith('-')) out[argv[i].replace(/^-+/, '')] = argv[i + 1];
  }
  return out;
}
const args     = parseArgs(process.argv.slice(2));
const SD_PORT  = parseInt(args.port, 10);
const SD_UUID  = args.pluginUUID;
const SD_EVENT = args.registerEvent;   // 'registerPlugin'

// ── Shared bridge state ───────────────────────────────────────────────────────
const mio = {
  source:    null,
  output:    null,
  level:     null,   // dB string, e.g. "-18.5"
  levelStep: null,   // integer step (0–200 range)
  levelRaw:  null,   // raw fader value reported by EUCON feedback
  mute:      false,
  dim:       false,
  mono:      false,
  sources:   [],
  outputs:   [],
  controlReady: false,
};

// ── Context registry ──────────────────────────────────────────────────────────
// Each visible action instance on the Stream Deck has a unique context string.
// We track: { action, settings: { paramType, paramName } }
const ctxMap = new Map();

// ── WebSocket handles ─────────────────────────────────────────────────────────
let sdWs     = null;
let bridgeWs = null;
let bridgeRefreshTimer = null;
let bridgeConnectFallbackTimer = null;
let lastSnapshotLogKey = null;

// ─────────────────────────────────────────────────────────────────────────────
// Stream Deck connection
// ─────────────────────────────────────────────────────────────────────────────

function connectSD() {
  sdWs = new WebSocket(`ws://localhost:${SD_PORT}`);

  sdWs.on('open', () => {
    log('[sd] connected');
    // Register the plugin with Stream Deck
    sdSend({ event: SD_EVENT, uuid: SD_UUID });
  });

  sdWs.on('message', (raw) => {
    try { handleSD(JSON.parse(raw.toString())); } catch (_) {}
  });

  sdWs.on('error', () => {});
  sdWs.on('close', () => {
    log('[sd] disconnected');
    console.log('[sd] disconnected, reconnecting in 1s...');
    setTimeout(connectSD, 1000);
  });
}

function sdSend(obj) {
  if (sdWs?.readyState === WebSocket.OPEN) {
    sdWs.send(JSON.stringify(obj));
  }
}

function handleSD(ev) {
  const { event, context, action, payload } = ev;

  if (action === 'com.bryand.mio-monitor.level' && String(event).startsWith('touch')) {
    log(`[sd] ${event} payload=${JSON.stringify(payload ?? {})}`);
  }

  switch (event) {

    // ── Action became visible ───────────────────────────────────────────────
    case 'willAppear':
      ctxMap.set(context, { action, settings: payload?.settings ?? {} });
      log(`[sd] willAppear action=${action} context=${context} settings=${JSON.stringify(payload?.settings ?? {})}`);
      renderCtx(context);
      break;

    // ── Action hidden (profile switch, etc.) ────────────────────────────────
    case 'willDisappear':
      ctxMap.delete(context);
      break;

    // ── Settings updated (e.g. from PI or setSettings call) ─────────────────
    case 'didReceiveSettings': {
      const c = ctxMap.get(context);
      if (c) {
        c.settings = payload?.settings ?? {};
        log(`[sd] didReceiveSettings context=${context} settings=${JSON.stringify(c.settings)}`);
        renderCtx(context);
      }
      break;
    }

    // ── Button pressed ───────────────────────────────────────────────────────
    case 'keyDown': {
      // Dedicated mute/dim toggle buttons carry no paramName settings.
      if (action === 'com.bryand.mio-monitor.mute') {
        const nextMute = !mio.mute;
        bridgeSend({ type: 'setMute', value: nextMute });
        if (mio.controlReady) {
          mio.mute = nextMute;
          renderAll();
        }
        refreshAfterCommand();
        break;
      }
      if (action === 'com.bryand.mio-monitor.dim') {
        const nextDim = !mio.dim;
        bridgeSend({ type: 'setDim', value: nextDim });
        if (mio.controlReady) {
          mio.dim = nextDim;
          renderAll();
        }
        refreshAfterCommand();
        break;
      }
      const c = ctxMap.get(context);
      if (!c?.settings?.paramName) break;
      const { paramType, paramName } = c.settings;
      log(`[sd] keyDown type=${paramType} name=${paramName}`);
      if (paramType === 'source' || paramType === 'output') {
        // Resolve to a live slot so renames don't break the command; send the
        // index (stable) plus the current name (the bridge accepts either).
        const { index, currentName } = resolveSlot(context, c.settings);
        bridgeSend({
          type: paramType === 'source' ? 'setSource' : 'setOutput',
          index,
          value: currentName,
        });
        if (mio.controlReady && currentName) {
          if (paramType === 'source') mio.source = currentName;
          else mio.output = currentName;
          renderAll();
        }
        refreshAfterCommand();
      } else if (paramType === 'control' && paramName === 'Mono') {
        triggerMonoHotkey();
        refreshAfterCommand();
      }
      break;
    }

    // ── Dial pressed → mute toggle ───────────────────────────────────────────
    case 'dialDown':
      if (action === 'com.bryand.mio-monitor.level') {
        const nextMute = !mio.mute;
        bridgeSend({ type: 'setMute', value: nextMute });
        if (mio.controlReady) {
          mio.mute = nextMute;
          renderAll();
        }
        refreshAfterCommand();
      }
      break;

    // ── Dial rotated → level delta ───────────────────────────────────────────
    case 'dialRotate':
      if (action === 'com.bryand.mio-monitor.level') {
        const c = ctxMap.get(context);
        handleLevelRotate(payload?.ticks ?? 0, c?.settings);
      }
      break;

    // ── Dial touch/tap → short press dim, long press mono ────────────────────
    case 'touchTap':
      if (action === 'com.bryand.mio-monitor.level') {
        if (isTouchHold(payload)) {
          triggerMonoHotkey();
        } else {
          const nextDim = !mio.dim;
          bridgeSend({ type: 'setDim', value: nextDim });
          if (mio.controlReady) {
            mio.dim = nextDim;
            renderAll();
          }
        }
        refreshAfterCommand();
      }
      break;

    // ── Message from property inspector ─────────────────────────────────────
    case 'sendToPlugin': {
      if (payload?.type === 'getOptions') {
        // PI requested options — respond immediately with whatever we have
        // (may be empty if bridge not yet connected; PI will retry periodically)
        sdSend({
          event:   'sendToPropertyInspector',
          context, action,
          payload: {
            sources:  mio.sources,
            outputs:  mio.outputs,
            settings: ctxMap.get(context)?.settings ?? {},
            bridgeOk: mio.sources.length > 0 || mio.outputs.length > 0,
            controlReady: mio.controlReady,
          },
        });
      } else if (
        payload?.paramType !== undefined ||
        payload?.paramName !== undefined ||
        payload?.paramIndex !== undefined ||
        payload?.visualMinDb !== undefined ||
        payload?.visualMaxDb !== undefined ||
        payload?.levelStepDb !== undefined
      ) {
        // PI selection changed
        const c = ctxMap.get(context);
        if (c) {
          if (payload.paramType !== undefined) c.settings.paramType = payload.paramType;
          if (payload.paramName !== undefined) c.settings.paramName = payload.paramName;
          if (payload.paramIndex !== undefined) c.settings.paramIndex = payload.paramIndex;
          if (payload.visualMinDb !== undefined) c.settings.visualMinDb = payload.visualMinDb;
          if (payload.visualMaxDb !== undefined) c.settings.visualMaxDb = payload.visualMaxDb;
          if (payload.levelStepDb !== undefined) c.settings.levelStepDb = payload.levelStepDb;
          log(`[sd] PI settings context=${context} settings=${JSON.stringify(c.settings)}`);
          // Persist to Stream Deck settings store
          sdSend({ event: 'setSettings', context, payload: c.settings });
          renderCtx(context);
        }
      }
      break;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Rendering
// ─────────────────────────────────────────────────────────────────────────────

function renderCtx(context) {
  const c = ctxMap.get(context);
  if (!c) return;

  if (c.action === 'com.bryand.mio-monitor.select') {
    renderSelectButton(context, c.settings);
  } else if (c.action === 'com.bryand.mio-monitor.level') {
    renderLevelDial(context, c.settings);
  } else if (c.action === 'com.bryand.mio-monitor.mute') {
    renderToggleButton(context, 'mute');
  } else if (c.action === 'com.bryand.mio-monitor.dim') {
    renderToggleButton(context, 'dim');
  }
}

function renderAll() {
  for (const ctx of ctxMap.keys()) renderCtx(ctx);
}

// Push fresh source/output lists to any open property inspectors.
// Called whenever the bridge delivers new data so the PI dropdowns update
// without requiring the user to reopen the panel.
function pushOptionsToOpenPIs() {
  for (const [context, c] of ctxMap) {
    if (c.action === 'com.bryand.mio-monitor.select') {
      sdSend({
        event:   'sendToPropertyInspector',
        context,
        action:  c.action,
        payload: {
          sources:  mio.sources,
          outputs:  mio.outputs,
          bridgeOk: true,
          controlReady: mio.controlReady,
        },
      });
    }
  }
}

// Resolve a source/output button's settings to a live slot in the current
// mio.sources / mio.outputs list. Buttons are keyed by slot index, which is
// stable across renames; the stored name is preferred while it still exists
// (handles reordering) and is the fallback once a rename makes the stored
// name stop matching. Buttons configured before paramIndex was tracked (or
// that lost it) only carry paramName — healParamIndex backfills it below so
// the *next* rename has a slot to fall back to instead of breaking for good.
function resolveSlot(context, settings = {}) {
  const { paramType, paramName } = settings;
  const list = paramType === 'source' ? mio.sources
             : paramType === 'output' ? mio.outputs
             : [];

  let index = -1;
  if (paramName && list.includes(paramName)) {
    index = list.indexOf(paramName);            // name still present → trust it
    healParamIndex(context, settings, index);
  } else if (Number.isInteger(settings.paramIndex) &&
             settings.paramIndex >= 0 && settings.paramIndex < list.length) {
    index = settings.paramIndex;                // renamed → fall back to slot
  }

  const currentName = index >= 0 ? list[index] : paramName;
  return { index, currentName, list };
}

// Backfill a missing/stale paramIndex once the name resolves cleanly, so a
// button configured before paramIndex existed survives its *next* rename.
function healParamIndex(context, settings, index) {
  if (settings.paramIndex === index) return;
  settings.paramIndex = index;
  if (!context) return;
  log(`[sd] healed paramIndex context=${context} name=${JSON.stringify(settings.paramName)} index=${index}`);
  sdSend({ event: 'setSettings', context, payload: settings });
}

// Source / Output button
function renderSelectButton(context, settings) {
  const { paramType, paramName } = settings;

  // For source/output, resolve to the current name in the live list so the
  // label and active-state follow renames. Control (Mono) stays name-based.
  const { currentName } = paramType === 'control'
    ? { currentName: paramName }
    : resolveSlot(context, settings);

  const isActive = (
    (paramType === 'source' && mio.source === currentName) ||
    (paramType === 'output' && mio.output === currentName) ||
    (paramType === 'control' && paramName === 'Mono' && mio.mono)
  ) && !!currentName;

  // Generate SVG button face. Control buttons (e.g. Mono) render uppercase
  // to match the standalone Mute / Dim toggles; the stored paramName is unchanged.
  const label = paramType === 'control'
    ? (paramName || '—').toUpperCase()
    : (currentName || '—');
  const img = makeButtonSvg(label, isActive, paramType);
  sdSend({ event: 'setImage', context, payload: { image: img, target: 0 } });
  if (isActive || currentName === mio.source || currentName === mio.output) {
    log(`[render] ${paramType}:${currentName} active=${isActive} currentSource=${JSON.stringify(mio.source)} currentOutput=${JSON.stringify(mio.output)} context=${context}`);
  }

  // Also flip the state (used when image isn't overridden)
  sdSend({ event: 'setState', context, payload: { state: isActive ? 1 : 0 } });
}

// Standalone Mute / Dim toggle button
function renderToggleButton(context, kind) {
  const isMute = kind === 'mute';
  const isActive = isMute ? mio.mute : mio.dim;
  const img = makeToggleSvg(isMute ? 'Mute' : 'Dim', isActive, kind);
  sdSend({ event: 'setImage', context, payload: { image: img, target: 0 } });
  sdSend({ event: 'setState', context, payload: { state: isActive ? 1 : 0 } });
}

// Level dial LCD panel
function renderLevelDial(context, settings = {}) {
  const levelStr = mio.level != null ? `${mio.level} dB` : '---';
  const status = levelStatus();
  const percent = levelToPercent(mio.level, mio.levelStep, mio.levelRaw, settings);

  sdSend({
    event:   'setFeedback',
    context,
    payload: {
      title: {
        value: status.title,
        color: status.textColor,
      },
      value: {
        value: levelStr,
        color: status.valueColor,
      },
      indicator: {
        value: percent,
        enabled: mio.controlReady,
        bar_fill_c: status.barFill,
        bar_bg_c: status.barBg,
      },
    },
  });
}

function levelStatus() {
  if (!mio.controlReady) {
    return {
      title: 'EUCON OFF',
      textColor: '#9ca3af',
      valueColor: '#9ca3af',
      barFill: '#4b5563',
      barBg: '#1f2937',
    };
  }
  if (mio.mute) {
    return {
      title: 'MUTED',
      textColor: '#ff3b30',
      valueColor: '#ff3b30',
      barFill: '#ff3b30',
      barBg: '#3a1212',
    };
  }
  if (mio.dim) {
    return {
      title: mio.mono ? 'DIM + MONO' : 'DIM',
      textColor: mio.mono ? '#c084fc' : '#ffb020',
      valueColor: mio.mono ? '#c084fc' : '#ffb020',
      barFill: mio.mono ? '#c084fc' : '#ffb020',
      barBg: '#3a2a10',
    };
  }
  if (mio.mono) {
    return {
      title: 'MONO',
      textColor: '#c084fc',
      valueColor: '#c084fc',
      barFill: '#c084fc',
      barBg: '#261339',
    };
  }
  return {
    title: 'MONITOR',
    textColor: '#ffffff',
    valueColor: '#ffffff',
    barFill: '#22dd77',
    barBg: '#173326',
  };
}

// Map known level telemetry to 0–100 for the indicator bar.
function levelToPercent(level, step, raw, settings = {}) {
  const minDb = numberSetting(settings.visualMinDb, DEFAULT_VISUAL_MIN_DB);
  const maxDb = numberSetting(settings.visualMaxDb, DEFAULT_VISUAL_MAX_DB);
  const db = typeof level === 'number' ? level : parseFloat(level);
  if (Number.isFinite(db) && maxDb !== minDb) {
    const lo = Math.min(minDb, maxDb);
    const hi = Math.max(minDb, maxDb);
    return Math.max(0, Math.min(100, Math.round(((db - lo) / (hi - lo)) * 100)));
  }
  if (Number.isFinite(raw)) return Math.max(0, Math.min(100, Math.round((raw / 760) * 100)));
  if (step == null) return 50;
  return Math.max(0, Math.min(100, Math.round(step / 2)));
}

function numberSetting(value, fallback) {
  const n = typeof value === 'number' ? value : parseFloat(value);
  return Number.isFinite(n) ? n : fallback;
}

function levelStepDb(settings = {}) {
  const value = numberSetting(settings.levelStepDb, DEFAULT_LEVEL_STEP_DB);
  return Math.max(0.1, Math.min(12, value));
}

function handleLevelRotate(ticks, settings = {}) {
  if (!Number.isFinite(ticks) || ticks === 0) return;

  const now = Date.now();
  const direction = Math.sign(ticks);
  if (now - dialLastAt > DIAL_GESTURE_IDLE_MS) {
    dialDirection = 0;
  }
  if (
    dialDirection !== 0 &&
    direction !== dialDirection &&
    now - dialLastAt <= DIAL_GESTURE_IDLE_MS
  ) {
    log(`[dial] ignored bounce ticks=${ticks} previousDirection=${dialDirection}`);
    return;
  }

  dialDirection = direction;
  dialLastAt = now;
  levelFeedbackHoldUntil = now + LEVEL_FEEDBACK_HOLD_MS;

  optimisticallyAdjustLevel(ticks, settings);
  bridgeSend({
    type: 'setLevel',
    delta: ticks,
    stepDb: levelStepDb(settings),
    ts: now,
  });
}

function optimisticallyAdjustLevel(ticks, settings = {}) {
  if (!Number.isFinite(ticks) || ticks === 0 || !mio.controlReady) return;

  const stepDb = levelStepDb(settings);
  const deltaDb = ticks * stepDb;
  const currentDb = typeof mio.level === 'number' ? mio.level : parseFloat(mio.level);
  if (Number.isFinite(currentDb)) {
    // Clamp to the MC Gain parameter range; without this, turning past the
    // end of travel walks the optimistic display to impossible values.
    const next = Math.max(-96, Math.min(30, currentDb + deltaDb));
    mio.level = Math.round(next * 10) / 10;
  }
  if (Number.isFinite(mio.levelRaw)) {
    mio.levelRaw = Math.max(0, Math.min(760, Math.round(mio.levelRaw + deltaDb * 8)));
  }
  renderAll();
}

function isTouchHold(payload = {}) {
  return payload.hold === true ||
    payload.longPress === true ||
    payload.isLongPress === true ||
    payload.duration >= 500;
}

function triggerMonoHotkey() {
  const now = Date.now();
  if (now - lastMonoHotkeyAt < MONO_HOTKEY_DEBOUNCE_MS) {
    log('[hotkey] mono ignored duplicate');
    return;
  }
  lastMonoHotkeyAt = now;

  const script = [
    'tell application "System Events"',
    '  key code 45 using {control down, option down, command down}',
    'end tell',
  ].join('\n');

  let child;
  try {
    child = spawn('/usr/bin/osascript', ['-e', script], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  } catch (err) {
    log(`[hotkey] mono failed: ${err.message}`);
    return;
  }

  let stderr = '';
  const timer = setTimeout(() => {
    log('[hotkey] mono timed out; killing osascript');
    try { child.kill('SIGKILL'); } catch (_) {}
  }, 1200);

  child.stderr.on('data', data => { stderr += data.toString(); });
  child.on('error', err => {
    clearTimeout(timer);
    log(`[hotkey] mono failed: ${err.message}`);
  });
  child.on('exit', code => {
    clearTimeout(timer);
    if (code === 0) log('[hotkey] mono sent ctrl+opt+cmd+n');
    else log(`[hotkey] mono exited code=${code}${stderr.trim() ? `: ${stderr.trim()}` : ''}`);
  });
}

// SVG button image as a base64 data URI.
// Stream Deck accepts image/svg+xml data URIs via setImage.
function makeButtonSvg(label, isActive, paramType) {
  const bg   = isActive  ? '#1a9e55' : (paramType === 'source' ? '#1a2e4a' : '#2a1a3e');
  const ring = isActive  ? '#22dd77' : '#444444';
  const fg   = '#ffffff';

  // Word-wrap: split on space if label > 9 chars
  let line1 = label;
  let line2 = '';
  if (label.length > 9) {
    const mid = label.lastIndexOf(' ', 9);
    if (mid > 0) {
      line1 = label.slice(0, mid);
      line2 = label.slice(mid + 1);
    } else {
      line1 = label.slice(0, 9);
      line2 = label.slice(9);
    }
  }

  const text = line2
    ? `<text x="36" y="34" font-family="Arial,sans-serif" font-size="12" font-weight="bold" fill="${fg}" text-anchor="middle">${esc(line1)}</text>
       <text x="36" y="50" font-family="Arial,sans-serif" font-size="12" font-weight="bold" fill="${fg}" text-anchor="middle">${esc(line2)}</text>`
    : `<text x="36" y="42" font-family="Arial,sans-serif" font-size="13" font-weight="bold" fill="${fg}" text-anchor="middle" dominant-baseline="middle">${esc(line1)}</text>`;

  const dot = paramType === 'source' ? '#4a9eff' : paramType === 'output' ? '#c47aff' : '#ffb020';

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 72 72">`,
    `  <rect width="72" height="72" rx="8" fill="${bg}" stroke="${ring}" stroke-width="2"/>`,
    `  <circle cx="62" cy="10" r="5" fill="${dot}" opacity="0.85"/>`,
    text,
    `</svg>`,
  ].join('\n');

  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

// SVG face for the Mute / Dim toggle buttons. Active colors mirror the
// level dial's status palette (mute = red, dim = orange).
function makeToggleSvg(label, isActive, kind) {
  const accent = kind === 'mute' ? '#ff3b30' : '#ffb020';
  const bg   = isActive ? accent : '#1f2430';
  const ring = isActive ? accent : '#444444';
  const fg   = isActive ? '#ffffff' : '#9ca3af';

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 72 72">`,
    `  <rect width="72" height="72" rx="8" fill="${bg}" stroke="${ring}" stroke-width="2"/>`,
    `  <circle cx="62" cy="10" r="5" fill="${accent}" opacity="${isActive ? '1' : '0.4'}"/>`,
    `  <text x="36" y="42" font-family="Arial,sans-serif" font-size="15" font-weight="bold" fill="${fg}" text-anchor="middle" dominant-baseline="middle">${esc(label)}</text>`,
    `</svg>`,
  ].join('\n');

  return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
}

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// ─────────────────────────────────────────────────────────────────────────────
// mio-bridge connection
// ─────────────────────────────────────────────────────────────────────────────

const BRIDGE_URL = 'ws://localhost:57432';

function connectBridge() {
  bridgeWs = new WebSocket(BRIDGE_URL);
  let sawInitialSnapshot = false;

  bridgeWs.on('open', () => {
    console.log('[bridge] connected');
    log('[bridge] connected');
    clearTimeout(bridgeConnectFallbackTimer);
    bridgeConnectFallbackTimer = setTimeout(() => {
      if (!sawInitialSnapshot) requestSnapshot('connect-fallback');
    }, CONNECT_SNAPSHOT_FALLBACK_MS);
  });

  bridgeWs.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch (_) { return; }

    if (msg.type === 'snapshot') {
      // Full state on connect
      sawInitialSnapshot = true;
      clearTimeout(bridgeConnectFallbackTimer);
      const keepLocalLevel = Date.now() < levelFeedbackHoldUntil;
      const localLevel = {
        level: mio.level,
        levelRaw: mio.levelRaw,
        levelStep: mio.levelStep,
      };
      Object.assign(mio, msg.state);
      if (keepLocalLevel) Object.assign(mio, localLevel);
      logSnapshotIfChanged();
      renderAll();
      // Push fresh lists to any open property inspectors
      pushOptionsToOpenPIs();
    } else if (msg.type === 'update') {
      // Incremental field update
      if (
        Date.now() < levelFeedbackHoldUntil &&
        (msg.field === 'level' || msg.field === 'levelRaw' || msg.field === 'levelStep')
      ) {
        return;
      }
      mio[msg.field] = msg.value;
      if (msg.field === 'levelStep' && msg.level !== undefined) {
        mio.level = msg.level;
      }
      if (['source', 'output', 'mute', 'dim', 'mono', 'level', 'levelRaw', 'levelStep', 'controlReady'].includes(msg.field)) {
        log(`[bridge] update ${msg.field}=${JSON.stringify(msg.value)} source=${JSON.stringify(mio.source)} output=${JSON.stringify(mio.output)}`);
      }
      renderAll();
      if (msg.field === 'source' || msg.field === 'output') {
        setTimeout(renderAll, 80);
        setTimeout(renderAll, 250);
      }
      // If sources/outputs changed, refresh open PIs
      if (msg.field === 'sources' || msg.field === 'outputs') {
        pushOptionsToOpenPIs();
      }
    } else if (msg.type === 'commandResult' && !msg.ok) {
      requestSnapshot('command-failed');
      renderAll();
    }
  });

  bridgeWs.on('close', () => {
    log('[bridge] disconnected');
    console.log('[bridge] disconnected, retrying in 3s...');
    clearTimeout(bridgeRefreshTimer);
    clearTimeout(bridgeConnectFallbackTimer);
    bridgeRefreshTimer = null;
    bridgeConnectFallbackTimer = null;
    setTimeout(connectBridge, 3000);
  });

  bridgeWs.on('error', () => {}); // handled by close
}

function bridgeSend(msg) {
  if (bridgeWs?.readyState === WebSocket.OPEN) {
    bridgeWs.send(JSON.stringify(msg));
  }
}

function requestSnapshot(reason = 'manual') {
  if (bridgeWs?.readyState !== WebSocket.OPEN) return;
  bridgeSend({ type: 'getSnapshot' });
  log(`[bridge] requested snapshot reason=${reason}`);
}

function refreshAfterCommand() {
  clearTimeout(bridgeRefreshTimer);
  bridgeRefreshTimer = setTimeout(() => {
    bridgeRefreshTimer = null;
    requestSnapshot('command-reconcile');
  }, COMMAND_REFRESH_DELAY_MS);
}

function logSnapshotIfChanged() {
  const key = JSON.stringify({
    source: mio.source,
    output: mio.output,
    level: mio.level,
    levelStep: mio.levelStep,
    levelRaw: mio.levelRaw,
    mute: mio.mute,
    dim: mio.dim,
    mono: mio.mono,
    sources: mio.sources,
    outputs: mio.outputs,
    controlReady: mio.controlReady,
  });
  if (key === lastSnapshotLogKey) return;
  lastSnapshotLogKey = key;
  log(`[bridge] snapshot source=${JSON.stringify(mio.source)} output=${JSON.stringify(mio.output)} sources=${mio.sources.length} outputs=${mio.outputs.length} controlReady=${mio.controlReady}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// Boot
// ─────────────────────────────────────────────────────────────────────────────
connectBridge();
connectSD();
