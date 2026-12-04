'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const EventEmitter = require('events');
const { spawn } = require('child_process');

const HELPER_DIR = path.join(__dirname, '..', 'surface-proxy-probe');
const HELPER_BIN = path.join(HELPER_DIR, 'surface-proxy-probe');
const LOG_DIR = path.join(os.homedir(), 'Library', 'Logs', 'mio-bridge');
const TRACE_FILE = path.join(LOG_DIR, 'surface-proxy-trace.ndjson');
const CACHE_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'MIO Bridge', 'cache');
const LEVEL_CURVE_FILE = path.join(CACHE_DIR, 'level-curve.json');

const DEFAULT_HMAC = '6C-1F-F7-5E-70-8A';
const DEFAULT_LMAC = 'A0-50-28-94-BC-01';
const DEFAULT_SERVICE_NAME = 'Avid Control (MIO Bridge) BC01';
const DEFAULT_RUNTIME_SECONDS = 86400;
const DEFAULT_SURFACE_TRACE_MAX_BYTES = 5 * 1024 * 1024;

const MONITOR_MUTE_DOWN = '9207000008010000';
const MONITOR_MUTE_UP = '9207000008000000';
const MONITOR_DIM_DOWN = '9206000008010000';
const MONITOR_DIM_UP = '9206000008000000';
const LEVEL_TOUCH_DOWN = '8d00070700000000000000000000000000000001';
const LEVEL_TOUCH_UP = '8d00070700000000000000000000000000000000';
const LEVEL_TEXT_MARKER = Buffer.from('8e660707', 'hex');
const LEVEL_RAW_MARKER = Buffer.from('8d640707', 'hex');
const LEVEL_RAW_MIN = 0;
const LEVEL_RAW_MAX = 760;
// The raw fader position → dB curve is NON-LINEAR (measured live: 10 raw/dB
// below ~-51 dB, ~6.7 raw/dB around -45 dB). The bridge learns the real curve
// from settled feedback pairs and uses it for DISPLAY only; movement is
// detent-quantized (see adjustLevel). Detents average ~1.25 dB; this constant
// maps a requested dB step size to a whole detent count per tick.
const LEVEL_DB_PER_DETENT = 1.25;
// Don't interpolate across gaps wider than this — fall back to the linear slope.
const LEVEL_CURVE_MAX_GAP_DB = 6;
// EuControl snaps the monitor fader to a 10-raw-unit detent grid (observed
// live: every settled position is a multiple of 10). Command targets snap to
// this grid so down-N-up-N gestures return to the exact starting detent.
const LEVEL_RAW_DETENT = 10;
const LEVEL_TOUCH_RELEASE_MS = 350;
// EuControl ramps level INCREASES slowly (cuts are immediate). Releasing the
// virtual fader touch mid-ramp cancels the rest of the rise, so the touch is
// held while feedback shows the level still moving — capped so it can never stick.
const LEVEL_TOUCH_MAX_HOLD_MS = 5000;
// Level is considered settled when feedback has been quiet this long. On
// settle: release the touch, learn the curve point, and correct any miss.
const LEVEL_MOTION_SETTLE_MS = 500;
// EuControl's landing rules differ between ramped and immediate moves, so a
// settled position can miss the setpoint by a detent. A bounded number of
// corrections converges it; then we accept reality (never fight the user).
const LEVEL_MAX_CORRECTIONS = 2;
// If no command was sent recently, a settled mismatch means the level was
// changed elsewhere (MIO UI, another surface) — adopt it, don't correct.
const LEVEL_EXTERNAL_SYNC_MS = 5000;
const LEVEL_SEND_INTERVAL_MS = 35;
const FEEDBACK_POLL_INTERVAL_MS = 25;
const MONO_COMMAND_DEBOUNCE_MS = 1200;

function byteHex(value) {
  return Math.max(0, Math.min(255, value)).toString(16).padStart(2, '0');
}

function makeSourcePacket(index, pressed) {
  return `9202${byteHex(index)}0009${pressed ? '01' : '00'}0000`;
}

function makeOutputPacket(index, pressed) {
  return `92${byteHex(0x08 + index)}000008${pressed ? '01' : '00'}0000`;
}

function makeLevelPacket(raw) {
  return `8d020707000000000000000000000000${Math.round(raw).toString(16).padStart(8, '0')}`;
}

function findBuffer(buf, needle, start = 0) {
  for (let i = start; i <= buf.length - needle.length; i++) {
    let ok = true;
    for (let j = 0; j < needle.length; j++) {
      if (buf[i + j] !== needle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return i;
  }
  return -1;
}

class EuconControlProxy extends EventEmitter {
  constructor(options = {}) {
    super();
    this.helperBin = options.helperBin ?? HELPER_BIN;
    this.helperDir = options.helperDir ?? HELPER_DIR;
    this.iface = options.iface ?? 'all';
    this.hmac = options.hmac ?? DEFAULT_HMAC;
    this.lmac = options.lmac ?? DEFAULT_LMAC;
    this.serviceName = options.serviceName ?? DEFAULT_SERVICE_NAME;
    this.hostName = options.hostName ?? os.hostname().split('.')[0];
    this.runtimeSeconds = options.runtimeSeconds ?? DEFAULT_RUNTIME_SECONDS;
    this._proc = null;
    this._stopping = false;
    this._restartTimer = null;
    this._readyTimer = null;
    this._commandLossTimer = null;
    this._ready = false;
    this._clients = 0;
    this._hasCommandChannel = false;
    this._feedbackTimer = null;
    this._feedbackPollTimer = null;
    this._feedbackTraceOffset = 0;
    this._feedbackTraceRemainder = '';
    this._speakerActive = new Set();
    this._levelRaw = null;
    this._levelTargetRaw = null;
    this._lastLevelCommandAt = 0;
    this._levelTouchActive = false;
    this._levelTouchDownAt = 0;
    this._levelReleaseTimer = null;
    this._levelMotionTimer = null;
    this._lastLevelText = null;
    this._levelCorrections = 0;
    this._levelPending = false;      // command in flight; suppress mid-ramp echoes
    this._levelPendingTimer = null;
    this._debugControlFeedback = new Map();
    this._lastLevelSendLogAt = 0;
    this._lastLevelValueSentAt = 0;
    this._pendingLevelTimer = null;
    this._pendingLevelLabel = null;
    this._lastMonoCommandAt = 0;
    this._levelDbByRaw = new Map();   // observed raw fader pos → dB (learned curve)
    this._levelCurvePoints = null;    // memoized sorted/monotonic pairs
    this._levelCurveDirty = false;
    this._levelCurveSaveTimer = null;
    this._loadLevelCurve();
  }

  get ready() {
    return this._ready;
  }

  start() {
    if (this._proc || this._stopping) return;
    if (!fs.existsSync(this.helperBin)) {
      console.warn(`[control] EUCON proxy helper missing: ${this.helperBin}`);
      return;
    }

    fs.mkdirSync(LOG_DIR, { recursive: true });
    const env = {
      ...process.env,
      SURFACE_PROXY_TXT_MODE: 'avid-control',
      SURFACE_PROXY_TRACE: TRACE_FILE,
      SURFACE_PROXY_TRACE_MAX_BYTES: process.env.MIO_BRIDGE_SURFACE_TRACE_MAX_BYTES ||
        process.env.MIO_BRIDGE_TRACE_MAX_BYTES ||
        String(DEFAULT_SURFACE_TRACE_MAX_BYTES),
    };
    const args = [
      String(this.runtimeSeconds),
      this.iface,
      this.hmac,
      this.lmac,
      this.serviceName,
      this.hostName,
      '-1',
    ];

    this._proc = spawn(this.helperBin, args, {
      cwd: this.helperDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    console.log(`[control] EUCON Avid Control proxy starting as "${this.serviceName}".`);
    this._setReady(false, 0, false);
    clearTimeout(this._readyTimer);
    this._readyTimer = setTimeout(() => {
      if (!this._ready && !this._stopping) {
        console.warn('[control] EUCON proxy published but no command channel opened; restarting helper.');
        this._restart('no command channel');
      }
    }, 15000);
    this._startFeedbackWatcher();

    this._proc.stdout.on('data', data => this._logLines('stdout', data));
    this._proc.stderr.on('data', data => this._logLines('stderr', data));
    this._proc.on('error', err => {
      console.warn(`[control] proxy error: ${err.message}`);
    });
    this._proc.on('exit', (code, signal) => {
      this._proc = null;
      this._setReady(false, 0, false);
      clearTimeout(this._commandLossTimer);
      this._commandLossTimer = null;
      console.warn(`[control] proxy exited code=${code} signal=${signal}`);
      if (!this._stopping) {
        clearTimeout(this._restartTimer);
        this._restartTimer = setTimeout(() => this.start(), 3000);
      }
    });
  }

  stop() {
    this._stopping = true;
    clearTimeout(this._restartTimer);
    clearTimeout(this._readyTimer);
    clearTimeout(this._commandLossTimer);
    clearTimeout(this._feedbackTimer);
    clearTimeout(this._levelReleaseTimer);
    clearTimeout(this._levelMotionTimer);
    this._levelMotionTimer = null;
    clearTimeout(this._levelPendingTimer);
    this._levelPendingTimer = null;
    this._levelPending = false;
    clearTimeout(this._pendingLevelTimer);
    this._levelReleaseTimer = null;
    this._pendingLevelTimer = null;
    this._pendingLevelLabel = null;
    this._commandLossTimer = null;
    this._levelTouchActive = false;
    clearInterval(this._feedbackPollTimer);
    this._feedbackPollTimer = null;
    clearTimeout(this._levelCurveSaveTimer);
    this._levelCurveSaveTimer = null;
    this._saveLevelCurve();
    this._setReady(false, 0, false);
    if (!this._proc) return;
    try {
      this._proc.stdin.write('quit\n');
    } catch (_) {}
    this._proc.kill('SIGTERM');
    this._proc = null;
  }

  setSourceIndex(index) {
    return this._sendPacket(makeSourcePacket(index, true), `source slot ${index}`);
  }

  setOutputIndex(index) {
    return this._sendPacket(makeOutputPacket(index, true), `output slot ${index}`);
  }

  setMute() {
    return this._sendPacketPair(MONITOR_MUTE_DOWN, MONITOR_MUTE_UP, 'monitor mute button');
  }

  setDim() {
    return this._sendPacketPair(MONITOR_DIM_DOWN, MONITOR_DIM_UP, 'monitor dim button');
  }

  setMono() {
    const now = Date.now();
    if (now - this._lastMonoCommandAt < MONO_COMMAND_DEBOUNCE_MS) {
      console.log('[control] ignored duplicate monitor mono keyboard shortcut');
      return true;
    }
    this._lastMonoCommandAt = now;
    console.log('[control] attempting monitor mono keyboard shortcut');
    return this._sendMioKeyCommand(45, ['control down', 'option down', 'command down'], 'monitor mono keyboard shortcut');
  }

  adjustLevel(delta, stepDb = 1) {
    if (!Number.isFinite(delta) || delta === 0) return false;
    const startRaw = Number.isInteger(this._levelTargetRaw) ? this._levelTargetRaw : this._levelRaw;
    if (!Number.isInteger(startRaw)) {
      console.warn(`[control] cannot adjust monitor level; no absolute fader position tracked yet.`);
      return false;
    }

    const db = Number.isFinite(stepDb) && stepDb > 0 ? Math.min(stepDb, 12) : 1;

    // One knob tick moves a whole number of EuControl detents, exactly like
    // Avid's own monitor knob. Detent-quantized movement is the only scheme
    // that is perfectly symmetric against the non-linear taper: N ticks down
    // + N ticks up ALWAYS returns to the starting detent. (dB-based targeting
    // through the learned curve accumulated rounding asymmetry; the curve is
    // still used to display dB, just not to drive movement.)
    const detentsPerTick = Math.max(1, Math.round(db / LEVEL_DB_PER_DETENT));
    const nextRaw = Math.max(LEVEL_RAW_MIN, Math.min(LEVEL_RAW_MAX,
      startRaw + delta * detentsPerTick * LEVEL_RAW_DETENT));
    if (nextRaw === startRaw) {
      console.log(`[control] monitor level unchanged at raw=${startRaw}`);
      return true;
    }

    this._levelTargetRaw = nextRaw;
    this._lastLevelCommandAt = Date.now();
    this._levelCorrections = 0;
    // Broadcast the commanded target immediately and mute EuControl's
    // mid-ramp echoes until the level settles — screens track the knob, not
    // the ramp, so big moves never "jump back and walk" on the displays.
    this._beginPendingLevel(nextRaw);
    return this._queueLevelValue(`monitor level raw=${nextRaw} delta=${delta} stepDb=${db}`);
  }

  sendHexCsv(csvHex, label = 'raw EUCON command') {
    if (!/^[0-9a-fA-F,\s]+$/.test(csvHex)) {
      console.warn(`[control] rejected invalid ${label} hex.`);
      return false;
    }
    return this._sendLine(`hex ${csvHex}\n`, label);
  }

  _sendMioKeyCommand(keyCode, modifiers, label) {
    return this._sendMioKeyRepeats(keyCode, modifiers, 1, label);
  }

  _sendMioKeyRepeats(keyCode, modifiers, count, label) {
    const modifierList = modifiers.join(', ');
    const repeatCount = Math.max(1, Math.min(80, Math.round(count)));
    const script = [
      'tell application "System Events"',
      '  if exists process "MIOConsole3d" then',
      '    set frontmost of process "MIOConsole3d" to true',
      '    delay 0.01',
      `    repeat ${repeatCount} times`,
      `      key code ${keyCode} using {${modifierList}}`,
      '      delay 0.002',
      '    end repeat',
      '  else',
      '    error "MIOConsole3d process not found"',
      '  end if',
      'end tell',
    ].join('\n');

    let child;
    try {
      child = spawn('/usr/bin/osascript', ['-e', script], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (err) {
      console.warn(`[control] ${label} failed: ${err.message}`);
      return false;
    }

    let stderr = '';
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      console.warn(`[control] ${label} timed out; killing osascript.`);
      try { child.kill('SIGKILL'); } catch (_) {}
    }, 1200);

    child.stderr.on('data', data => {
      stderr += data.toString();
    });
    child.on('error', err => {
      finished = true;
      clearTimeout(timer);
      console.warn(`[control] ${label} failed: ${err.message}`);
    });
    child.on('exit', code => {
      finished = true;
      clearTimeout(timer);
      if (code === 0) {
        console.log(`[control] sent ${label}`);
      } else {
        const detail = stderr.trim();
        console.warn(`[control] ${label} exited code=${code}${detail ? `: ${detail}` : ''}`);
      }
    });
    return true;
  }

  _sendPacketPair(downHex, upHex, label) {
    return this._sendLine(`hex ${downHex},${upHex}\n`, `${label}: ${downHex},${upHex}`);
  }

  _sendPacket(hex, label) {
    return this._sendLine(`hex ${hex}\n`, `${label}: ${hex}`);
  }

  _queueLevelValue(label) {
    this._pendingLevelLabel = label;
    const now = Date.now();
    const elapsed = now - this._lastLevelValueSentAt;
    if (elapsed >= LEVEL_SEND_INTERVAL_MS) {
      clearTimeout(this._pendingLevelTimer);
      this._pendingLevelTimer = null;
      return this._flushLevelValue();
    }

    if (!this._pendingLevelTimer) {
      this._pendingLevelTimer = setTimeout(() => {
        this._pendingLevelTimer = null;
        this._flushLevelValue();
      }, LEVEL_SEND_INTERVAL_MS - elapsed);
    }
    return true;
  }

  _flushLevelValue() {
    if (!Number.isInteger(this._levelTargetRaw)) return false;
    this._lastLevelValueSentAt = Date.now();
    const label = this._pendingLevelLabel ?? `monitor level raw=${this._levelTargetRaw}`;
    this._pendingLevelLabel = null;
    return this._sendLevelValue(this._levelTargetRaw, label);
  }

  _sendLevelValue(raw, label) {
    // EuControl's landing rules differ by move type (all verified live):
    //  - descending moves and single-detent rises settle on the highest
    //    detent STRICTLY BELOW the wire value → bias up by just under half
    //    a detent so that detent is the intended one;
    //  - multi-detent rises engage the slow protective ramp, which stops on
    //    the first detent AT OR ABOVE the wire value → bias down instead,
    //    or the ramp overshoots one detent past the target.
    // Getting the landing right here is what keeps the level from nudging
    // itself after the knob stops (corrections stay as a rare backstop).
    const actual = Number.isInteger(this._levelRaw) ? this._levelRaw : raw;
    const rampedRise = raw - actual > LEVEL_RAW_DETENT;
    const bias = rampedRise
      ? -(LEVEL_RAW_DETENT / 2 + 1)
      : (LEVEL_RAW_DETENT / 2 - 1);
    const wireRaw = Math.max(LEVEL_RAW_MIN, Math.min(LEVEL_RAW_MAX, raw + bias));
    const valuePacket = makeLevelPacket(wireRaw);
    const packets = this._levelTouchActive
      ? valuePacket
      : `${LEVEL_TOUCH_DOWN},${valuePacket}`;
    const ok = this._sendLine(`hex ${packets}\n`, label, { throttleMs: 250 });
    if (!ok) return false;

    if (!this._levelTouchActive) this._levelTouchDownAt = Date.now();
    this._levelTouchActive = true;
    this._scheduleTouchRelease(LEVEL_TOUCH_RELEASE_MS);
    return true;
  }

  _beginPendingLevel(targetRaw) {
    this._levelPending = true;
    this._emitLevel(targetRaw, { optimistic: true });
    // Failsafe: if EuControl never echoes anything (command lost, proxy hiccup)
    // the motion handler can't run — don't suppress external feedback forever.
    clearTimeout(this._levelPendingTimer);
    this._levelPendingTimer = setTimeout(() => {
      this._levelPendingTimer = null;
      this._levelPending = false;
    }, 4000);
  }

  _resolvePendingLevel(settledRaw) {
    clearTimeout(this._levelPendingTimer);
    this._levelPendingTimer = null;
    if (!this._levelPending) return;
    this._levelPending = false;
    if (Number.isInteger(settledRaw)) {
      this._emitLevel(settledRaw, { optimistic: false });
    }
  }

  _emitLevel(raw, { optimistic }) {
    // Prefer EuControl's own text when it matches this raw; otherwise derive
    // dB from the learned curve (may be null in unlearned regions — clients
    // then keep their own estimate until the settled value arrives).
    let db = null;
    if (this._lastLevelText && this._lastLevelText.raw === raw) {
      db = this._lastLevelText.db;
    } else {
      db = this._dbForRaw(raw);
      if (db != null) db = Math.round(db * 100) / 100;
    }
    this.emit('feedback', {
      field: 'level',
      value: db,
      text: db != null ? db.toFixed(2) : null,
      raw,
      optimistic,
    });
  }

  _onLevelMotionStopped() {
    if (this._stopping) return;
    const raw = this._levelRaw;

    // Motion has stopped — safe to release the virtual fader touch.
    if (this._levelTouchActive) this._scheduleTouchRelease(0);

    // Learn the raw→dB curve only from settled positions; pairs sampled
    // mid-ramp are misaligned and would poison the interpolation.
    if (this._lastLevelText && this._lastLevelText.raw === raw) {
      this._learnLevelPoint(raw, this._lastLevelText.db);
    }

    const target = this._levelTargetRaw;
    if (!Number.isInteger(target) || !Number.isInteger(raw)) {
      this._resolvePendingLevel(Number.isInteger(raw) ? raw : null);
      return;
    }
    if (raw === target) {
      this._levelCorrections = 0;
      this._resolvePendingLevel(raw);
      return;
    }

    if (Date.now() - this._lastLevelCommandAt > LEVEL_EXTERNAL_SYNC_MS) {
      // Changed from elsewhere (MIO UI, another surface) — adopt it.
      this._levelTargetRaw = raw;
      this._levelCorrections = 0;
      this._resolvePendingLevel(raw);
      return;
    }

    if (this._levelCorrections < LEVEL_MAX_CORRECTIONS) {
      this._levelCorrections++;
      console.log(`[control] monitor level settled at raw=${raw}, correcting to raw=${target} (attempt ${this._levelCorrections})`);
      this._sendLevelValue(target, `monitor level correction to raw=${target}`);
    } else {
      // Corrections exhausted — accept the settled position so future
      // deltas anchor to reality instead of fighting EuControl.
      this._levelTargetRaw = raw;
      this._levelCorrections = 0;
      this._resolvePendingLevel(raw);
    }
  }

  _scheduleTouchRelease(delayMs) {
    clearTimeout(this._levelReleaseTimer);
    this._levelReleaseTimer = setTimeout(() => {
      this._levelReleaseTimer = null;
      if (!this._levelTouchActive) return;
      if (this._sendLine(`hex ${LEVEL_TOUCH_UP}\n`, 'monitor level touch release', { throttleMs: 1000 })) {
        this._levelTouchActive = false;
      }
    }, delayMs);
  }

  _sendLine(line, label, options = {}) {
    if (!this._proc || !this._proc.stdin.writable) {
      console.warn(`[control] cannot send ${label}; EUCON proxy is not running.`);
      return false;
    }
    if (!this._ready) {
      console.warn(`[control] cannot send ${label}; EUCON proxy has no command channel.`);
      return false;
    }
    this._proc.stdin.write(line);
    const throttleMs = options.throttleMs ?? 0;
    if (throttleMs > 0) {
      const now = Date.now();
      if (now - this._lastLevelSendLogAt >= throttleMs) {
        this._lastLevelSendLogAt = now;
        console.log(`[control] sent ${label}`);
      }
    } else {
      console.log(`[control] sent ${label}`);
    }
    return true;
  }

  _logLines(stream, data) {
    for (const line of data.toString().split(/\r?\n/)) {
      if (!line) continue;
      console.log(`[control:${stream}] ${line}`);
      const m = line.match(/\[proxy\]\s+ready clients=(\d+) command=(\d+)/);
      if (m) {
        const clients = parseInt(m[1], 10);
        const hasCommand = m[2] === '1';
        this._setReady(clients > 0 && hasCommand, clients, hasCommand);
      }
    }
  }

  _setReady(ready, clients = this._clients, hasCommandChannel = this._hasCommandChannel) {
    const changed = ready !== this._ready ||
      clients !== this._clients ||
      hasCommandChannel !== this._hasCommandChannel;
    const lostCommandChannel = this._hasCommandChannel && !hasCommandChannel;
    this._ready = ready;
    this._clients = clients;
    this._hasCommandChannel = hasCommandChannel;
    if (!changed) return;

    console.log(`[control] ready=${ready} clients=${clients} command=${hasCommandChannel ? 1 : 0}`);
    this.emit('ready', {
      ready,
      clients,
      commandChannel: hasCommandChannel,
    });

    if (ready) {
      clearTimeout(this._readyTimer);
      clearTimeout(this._commandLossTimer);
      this._commandLossTimer = null;
    } else if (lostCommandChannel && this._proc && !this._stopping && !this._commandLossTimer) {
      console.warn('[control] EUCON proxy command channel closed; waiting briefly before restart.');
      this._commandLossTimer = setTimeout(() => {
        this._commandLossTimer = null;
        if (!this._stopping && this._proc && !this._hasCommandChannel) {
          this._restart('command channel closed');
        }
      }, 1500);
    }
  }

  _restart(reason) {
    const proc = this._proc;
    if (!proc) {
      this.start();
      return;
    }
    console.warn(`[control] restarting EUCON proxy helper (${reason}).`);
    clearTimeout(this._readyTimer);
    clearTimeout(this._commandLossTimer);
    this._commandLossTimer = null;
    try {
      proc.stdin.write('quit\n');
    } catch (_) {}
    proc.kill('SIGTERM');
  }

  _startFeedbackWatcher() {
    clearInterval(this._feedbackPollTimer);
    clearTimeout(this._feedbackTimer);
    this._feedbackTraceRemainder = '';
    try {
      this._feedbackTraceOffset = fs.existsSync(TRACE_FILE) ? fs.statSync(TRACE_FILE).size : 0;
    } catch (_) {
      this._feedbackTraceOffset = 0;
    }
    this._feedbackPollTimer = setInterval(() => this._pollFeedbackTrace(), FEEDBACK_POLL_INTERVAL_MS);
  }

  _pollFeedbackTrace() {
    if (this._stopping) return;
    let stat;
    try {
      stat = fs.statSync(TRACE_FILE);
    } catch (_) {
      return;
    }
    if (stat.size < this._feedbackTraceOffset) {
      this._feedbackTraceOffset = 0;
      this._feedbackTraceRemainder = '';
    }
    if (stat.size === this._feedbackTraceOffset) return;

    const len = stat.size - this._feedbackTraceOffset;
    const fd = fs.openSync(TRACE_FILE, 'r');
    try {
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, this._feedbackTraceOffset);
      this._feedbackTraceOffset = stat.size;
      const text = this._feedbackTraceRemainder + buf.toString('utf8');
      const lines = text.split(/\n/);
      this._feedbackTraceRemainder = lines.pop() ?? '';
      for (const line of lines) this._handleFeedbackTraceLine(line);
    } catch (err) {
      console.warn(`[control] feedback trace read failed: ${err.message}`);
    } finally {
      fs.closeSync(fd);
    }
  }

  _handleFeedbackTraceLine(line) {
    if (!line) return;
    let row;
    try {
      row = JSON.parse(line);
    } catch (_) {
      return;
    }
    if (row.dir !== 'eucontrol-to-surface' || typeof row.hex !== 'string') return;
    const buf = Buffer.from(row.hex, 'hex');
    if (buf.length < 8) return;

    this._parseLevelFeedback(buf);

    let sawSpeaker = false;
    for (let i = 0; i <= buf.length - 8; i++) {
      const id = buf.readUInt32BE(i);
      if (id < 0x00100000 || id > 0x0010ffff) continue;
      const value = buf.readUInt32BE(i + 4);

      if (id >= 0x00100200 && id <= 0x0010020f && value === 1) {
        const index = id - 0x00100200;
        console.log(`[control] feedback source slot ${index}`);
        this.emit('feedback', { field: 'source', index });
      }

      if (id >= 0x00100500 && id <= 0x00100700 && value === 1 && ((id - 0x00100500) % 0x100) === 0) {
        const index = (id - 0x00100500) / 0x100;
        console.log(`[control] feedback output slot ${index}`);
        this.emit('feedback', { field: 'output', index });
      }

      if (id === 0x00100300 && (value === 0 || value === 1)) {
        console.log(`[control] feedback mute ${value === 1 ? 'on' : 'off'}`);
        this.emit('feedback', { field: 'mute', value: value === 1 });
      }

      if (id === 0x00100400 && (value === 0 || value === 1)) {
        console.log(`[control] feedback dim ${value === 1 ? 'on' : 'off'}`);
        this.emit('feedback', { field: 'dim', value: value === 1 });
      }

      if (id === 0x00101301 && (value === 0 || value === 1)) {
        console.log(`[control] feedback mono ${value === 1 ? 'on' : 'off'} id=0x00101301`);
        this.emit('feedback', { field: 'mono', value: value === 1 });
      }

      if (id >= 0x00100000 && id <= 0x001013ff && (value === 0 || value === 1)) {
        this._logControlFeedbackCandidate(id, value);
      }

      if (id >= 0x00101400 && id <= 0x0010140b && (value === 0 || value === 1)) {
        const speakerIndex = id - 0x00101400;
        if (value === 1) this._speakerActive.add(speakerIndex);
        else this._speakerActive.delete(speakerIndex);
        sawSpeaker = true;
      }
    }

    if (sawSpeaker) {
      clearTimeout(this._feedbackTimer);
      this._feedbackTimer = setTimeout(() => {
        const active = [...this._speakerActive].sort((a, b) => a - b);
        console.log(`[control] feedback speakers active=${active.join(',') || 'none'}`);
      }, 80);
    }
  }

  _parseLevelFeedback(buf) {
    const level = this._readLevelTextFeedback(buf);
    const raw = this._readLevelRawFeedback(buf);
    if (level.text == null && raw == null) return;

    if (level.text != null) {
      console.log(`[control] feedback level ${level.text} raw=${raw ?? 'unknown'}${this._levelPending ? ' (ramp)' : ''}`);
    } else {
      console.log(`[control] feedback level raw=${raw}${this._levelPending ? ' (ramp)' : ''}`);
    }
    if (Number.isInteger(raw)) {
      this._levelRaw = raw;
      if (level.text != null && Number.isFinite(level.value)) {
        this._lastLevelText = { raw, db: level.value };
      }
      if (this._levelTouchActive) {
        if (Date.now() - this._levelTouchDownAt > LEVEL_TOUCH_MAX_HOLD_MS) {
          this._scheduleTouchRelease(0);
        } else {
          // Level still reporting movement — keep the fader "touched" so
          // EuControl doesn't cancel the remainder of an upward ramp.
          this._scheduleTouchRelease(LEVEL_MOTION_SETTLE_MS + 100);
        }
      }
      clearTimeout(this._levelMotionTimer);
      this._levelMotionTimer = setTimeout(() => {
        this._levelMotionTimer = null;
        this._onLevelMotionStopped();
      }, LEVEL_MOTION_SETTLE_MS);
    }
    // While a command is in flight, EuControl's echoes are mid-ramp positions;
    // the state already shows the commanded target and the settled value is
    // emitted by _resolvePendingLevel. Broadcasting these would make displays
    // jump backwards and "walk" toward the target.
    if (this._levelPending) return;
    this.emit('feedback', {
      field: 'level',
      value: level.value,
      text: level.text,
      raw,
    });
  }

  _readLevelTextFeedback(buf) {
    let markerAt = findBuffer(buf, LEVEL_TEXT_MARKER);
    while (markerAt >= 0) {
      const end = Math.min(buf.length, markerAt + 96);
      for (let i = markerAt + LEVEL_TEXT_MARKER.length; i <= end - 5; i++) {
        const len = buf.readUInt32BE(i);
        if (len < 3 || len > 12 || i + 4 + len > buf.length) continue;
        const text = buf.slice(i + 4, i + 4 + len).toString('ascii');
        if (/^-?\d+(?:\.\d+)?$/.test(text)) {
          return { text, value: parseFloat(text) };
        }
      }
      markerAt = findBuffer(buf, LEVEL_TEXT_MARKER, markerAt + 1);
    }
    return { text: null, value: null };
  }

  _readLevelRawFeedback(buf) {
    let markerAt = findBuffer(buf, LEVEL_RAW_MARKER);
    while (markerAt >= 0) {
      const rawAt = markerAt + LEVEL_RAW_MARKER.length + 12;
      if (rawAt + 4 <= buf.length) {
        const raw = buf.readUInt32BE(rawAt);
        if (raw >= 0 && raw <= 0x7fffffff) return raw;
      }
      markerAt = findBuffer(buf, LEVEL_RAW_MARKER, markerAt + 1);
    }
    return null;
  }

  // ── Learned raw→dB level curve ──────────────────────────────────────────

  _learnLevelPoint(raw, db) {
    if (this._levelDbByRaw.get(raw) === db) return;
    this._levelDbByRaw.set(raw, db);
    this._levelCurvePoints = null;
    this._levelCurveDirty = true;
    if (!this._levelCurveSaveTimer) {
      this._levelCurveSaveTimer = setTimeout(() => {
        this._levelCurveSaveTimer = null;
        this._saveLevelCurve();
      }, 2000);
    }
  }

  // Sorted, monotonic [raw, db] pairs. Stale entries that contradict newer
  // observations (dB not increasing with raw) are skipped.
  _levelCurve() {
    if (this._levelCurvePoints) return this._levelCurvePoints;
    const sorted = [...this._levelDbByRaw.entries()].sort((a, b) => a[0] - b[0]);
    const clean = [];
    for (const p of sorted) {
      if (!clean.length || p[1] > clean[clean.length - 1][1]) clean.push(p);
    }
    this._levelCurvePoints = clean;
    return clean;
  }

  _dbForRaw(raw) {
    const pts = this._levelCurve();
    for (let i = 1; i < pts.length; i++) {
      const [r0, d0] = pts[i - 1];
      const [r1, d1] = pts[i];
      if (raw < r0 || raw > r1) continue;
      if (d1 - d0 > LEVEL_CURVE_MAX_GAP_DB) return null;
      return d0 + ((raw - r0) / (r1 - r0)) * (d1 - d0);
    }
    return null;
  }

  _rawForDb(db) {
    const pts = this._levelCurve();
    for (let i = 1; i < pts.length; i++) {
      const [r0, d0] = pts[i - 1];
      const [r1, d1] = pts[i];
      if (db < d0 || db > d1) continue;
      if (d1 - d0 > LEVEL_CURVE_MAX_GAP_DB) return null;
      return Math.round(r0 + ((db - d0) / (d1 - d0)) * (r1 - r0));
    }
    return null;
  }

  _loadLevelCurve() {
    try {
      const data = JSON.parse(fs.readFileSync(LEVEL_CURVE_FILE, 'utf8'));
      if (Array.isArray(data.points)) {
        for (const [raw, db] of data.points) {
          if (Number.isInteger(raw) && Number.isFinite(db)) this._levelDbByRaw.set(raw, db);
        }
        console.log(`[control] loaded ${this._levelDbByRaw.size} level-curve points.`);
      }
    } catch (_) {}
  }

  _saveLevelCurve() {
    if (!this._levelCurveDirty) return;
    this._levelCurveDirty = false;
    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      fs.writeFileSync(LEVEL_CURVE_FILE, JSON.stringify({
        updatedAt: new Date().toISOString(),
        points: [...this._levelDbByRaw.entries()].sort((a, b) => a[0] - b[0]),
      }));
    } catch (err) {
      console.warn(`[control] failed to save level curve: ${err.message}`);
    }
  }

  _logControlFeedbackCandidate(id, value) {
    const known = new Set([
      0x00100300,
      0x00100400,
      0x00101301,
    ]);
    if (known.has(id)) return;

    const key = `${id}:${value}`;
    const now = Date.now();
    const last = this._debugControlFeedback.get(key) ?? 0;
    if (now - last < 5000) return;
    this._debugControlFeedback.set(key, now);
    console.log(`[control] feedback control-candidate id=0x${id.toString(16).padStart(8, '0')} value=${value}`);
  }
}

module.exports = { EuconControlProxy };
