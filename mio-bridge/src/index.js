'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { discoverPorts } = require('./discovery');
const { createTap }     = require('./tap');
const { MIOState }      = require('./state');
const { BridgeWsServer } = require('./ws-server');
const { watchMonitorConfig } = require('./monitor-config');
const { EuconControlProxy } = require('./eucon-control');

const RECONNECT_DELAY_MS   = 3000;
const DISCOVERY_RETRY_MS   = 5000;
const REGISTRATION_TIMEOUT = 10000; // ms to wait for registration burst before treating as missing
const APP_SUPPORT_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'MIO Bridge');
const CACHE_DIR  = path.join(APP_SUPPORT_DIR, 'cache');
const LEGACY_CACHE_DIR = path.join(__dirname, '..', 'cache');
const CACHE_FILE = path.join(CACHE_DIR, 'param-cache.json');
const CURRENT_FILE = path.join(CACHE_DIR, 'current-state.json');
const LOG_DIR = path.join(os.homedir(), 'Library', 'Logs', 'mio-bridge');
const TRACE_FILE = path.join(LOG_DIR, 'state-block-trace.ndjson');
const MESSAGE_TRACE_FILE = path.join(LOG_DIR, 'eucon-message-trace.ndjson');
const DEFAULT_TRACE_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_TRACE_BACKUPS = 2;
const TRACE_MAX_BYTES = parsePositiveInt(process.env.MIO_BRIDGE_TRACE_MAX_BYTES, DEFAULT_TRACE_MAX_BYTES);
const TRACE_BACKUPS = parsePositiveInt(process.env.MIO_BRIDGE_TRACE_BACKUPS, DEFAULT_TRACE_BACKUPS);
const DEEP_TRACE_ENABLED = envFlagEnabled('MIO_BRIDGE_DEEP_TRACE');
const STATE_BLOCK_TRACE_ENABLED = DEEP_TRACE_ENABLED || envFlagEnabled('MIO_BRIDGE_STATE_BLOCK_TRACE');
const MESSAGE_TRACE_ENABLED = DEEP_TRACE_ENABLED || envFlagEnabled('MIO_BRIDGE_MESSAGE_TRACE');

// launchd appends the daemons' stdout/stderr to these files forever and never
// rotates them (stdout.log had grown past 85 MB). launchd opens them with
// O_APPEND (verified via lsof FILE-FLAG "AP"), so the safe in-place rotation
// is copy-the-tail + truncate: appends continue at the new EOF. Rename-based
// rotation would NOT work — launchd's open fd would follow the renamed file
// and keep growing it until the next relaunch.
const LAUNCHD_LOGS = ['stdout.log', 'stderr.log', 'grid-stdout.log', 'grid-stderr.log']
  .map(name => path.join(LOG_DIR, name));
const LOG_TRIM_MAX_BYTES = parsePositiveInt(process.env.MIO_BRIDGE_LOG_MAX_BYTES, 10 * 1024 * 1024);
const LOG_TRIM_INTERVAL_MS = 10 * 60 * 1000;

let wsServer = null;
let tap      = null;
let stopping = false;
let saveCacheTimer = null;
let saveCurrentTimer = null;
let configWatcher = null;
let controlProxy = null;

process.on('SIGINT',  () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`\n[main] ${signal} — shutting down.`);
  if (configWatcher) configWatcher.stop();
  if (controlProxy) controlProxy.stop();
  if (tap) tap.stop();
  if (wsServer) wsServer.stop();
  process.exit(0);
}

trimLaunchdLogs();
setInterval(trimLaunchdLogs, LOG_TRIM_INTERVAL_MS).unref();

// ── State is long-lived; survives tap restarts so the WS snapshot stays valid
const state = new MIOState();
migrateLegacyCache();
loadParamCache(state);
loadCurrentState(state);
state.on('change', update => {
  if (['source', 'output', 'mute', 'dim', 'levelStep', 'level', 'levelRaw'].includes(update.field)) {
    scheduleCurrentStateSave(state);
  }
});
configWatcher = watchMonitorConfig(({ file, config, registrations }) => {
  state.onMonitorConfig({ config, registrations });
  console.log(`[main] Monitor config loaded — ${config.sources?.length ?? 0} sources, ${config.destinations?.length ?? 0} outputs (${file})`);
});
controlProxy = new EuconControlProxy();
controlProxy.on('feedback', feedback => state.onSurfaceFeedback(feedback));
controlProxy.start();
wsServer = new BridgeWsServer(state, controlProxy);
wsServer.start();

async function loop() {
  while (!stopping) {
    let portPair;
    try {
      portPair = await discoverPorts();
      console.log(`[main] Tapping ${portPair.serverPorts.length} ports across MC_Client / MIOConsol / EuControl`);
    } catch (err) {
      console.warn(`[main] ${err.message} — retrying in ${DISCOVERY_RETRY_MS / 1000}s`);
      await sleep(DISCOVERY_RETRY_MS);
      continue;
    }

    await runTap(portPair);

    if (!stopping) {
      console.log(`[main] Connection lost — reconnecting in ${RECONNECT_DELAY_MS / 1000}s`);
      await sleep(RECONNECT_DELAY_MS);
    }
  }
}

function runTap(portPair) {
  return new Promise((resolve) => {
    tap = createTap(portPair);

    // Plumb tap events into the state machine
    tap.on('registration', r => {
      state.onRegistration(r);
      scheduleParamCacheSave(state);
    });
    tap.on('levelTable',   t => state.onLevelTable(t));
    tap.on('messages',     (m, direction) => appendMessageTrace(m, direction));
    tap.on('stateBlocks',  (b, direction) => {
      appendStateBlockTrace(b, direction);
      state.onStateBlocks(b);
    });
    tap.on('sessionMagic', m => {
      console.log(`[main] Session magic: 0x${m.toString(16).padStart(8, '0')}`);
    });

    tap.on('end', () => {
      clearTimeout(regTimer);
      console.log('[main] TCP tap ended.');
      resolve();
    });

    tap.on('error', (err) => {
      clearTimeout(regTimer);
      console.error(`[main] tap error: ${err.message}`);
      tap.stop();
      resolve();
    });

    // Registration timeout — if no params after 10s, EuControl was already
    // connected when we started tapping (we caught ongoing traffic but missed
    // the initial burst). The tap stays running; the burst will arrive when
    // EuControl next reconnects. Tell the user what to do.
    const regTimer = setTimeout(() => {
      const discovered = Object.keys(state.paramMap).length;
      if (discovered === 0) {
        console.warn('[main] No registration burst yet — tap is running but waiting. ' +
          'To trigger one: quit EuControl, wait 2s, reopen it.');
      } else {
        console.log(`[main] Registration complete — ${discovered} params discovered.`);
      }
    }, REGISTRATION_TIMEOUT);

    try {
      tap.start();
      console.log('[main] Tap started.');
    } catch (err) {
      clearTimeout(regTimer);
      console.error(`[main] Failed to start tap: ${err.message}`);
      resolve();
    }
  });
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function envFlagEnabled(name) {
  return /^(1|true|yes|on)$/i.test(process.env[name] || '');
}

function parsePositiveInt(value, fallback) {
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function trimLaunchdLogs() {
  for (const file of LAUNCHD_LOGS) {
    let size;
    try {
      size = fs.statSync(file).size;
    } catch (_) {
      continue;
    }
    if (size <= LOG_TRIM_MAX_BYTES) continue;
    try {
      const keep = Math.floor(LOG_TRIM_MAX_BYTES / 2);
      const fd = fs.openSync(file, 'r');
      let tail;
      try {
        const buf = Buffer.allocUnsafe(keep);
        const read = fs.readSync(fd, buf, 0, keep, size - keep);
        tail = buf.slice(0, Math.max(0, read));
      } finally {
        fs.closeSync(fd);
      }
      fs.writeFileSync(`${file}.1`, tail);
      fs.truncateSync(file, 0);
      console.log(`[main] trimmed ${path.basename(file)} (was ${size} bytes); tail kept in ${path.basename(file)}.1`);
    } catch (err) {
      console.warn(`[main] failed to trim ${path.basename(file)}: ${err.message}`);
    }
  }
}

function migrateLegacyCache() {
  if (CACHE_DIR === LEGACY_CACHE_DIR || !fs.existsSync(LEGACY_CACHE_DIR)) return;
  for (const file of ['param-cache.json', 'current-state.json']) {
    const legacyFile = path.join(LEGACY_CACHE_DIR, file);
    const nextFile = path.join(CACHE_DIR, file);
    if (!fs.existsSync(legacyFile) || fs.existsSync(nextFile)) continue;
    try {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      fs.copyFileSync(legacyFile, nextFile);
      console.log(`[main] Migrated ${file} cache to ${CACHE_DIR}.`);
    } catch (err) {
      console.warn(`[main] Failed to migrate ${file} cache: ${err.message}`);
    }
  }
}

function loadParamCache(state) {
  try {
    const cached = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    if (!Array.isArray(cached.registrations)) return;
    for (const r of cached.registrations) {
      if (
        Number.isInteger(r.paramId) &&
        r.path &&
        r.displayName &&
        /(\/MC Source\/|\/Speakers\/)/i.test(r.path) &&
        !/\/15\//.test(r.path)
      ) {
        state.onRegistration(r);
      }
    }
    console.log(`[main] Loaded ${cached.registrations.length} cached params.`);
  } catch (_) {}
}

function scheduleParamCacheSave(state) {
  clearTimeout(saveCacheTimer);
  saveCacheTimer = setTimeout(() => saveParamCache(state), 500);
}

function loadCurrentState(state) {
  try {
    const cached = JSON.parse(fs.readFileSync(CURRENT_FILE, 'utf8'));
    state.hydrateCurrent(cached.current ?? cached);
    console.log(`[main] Loaded cached current state from ${CURRENT_FILE}.`);
  } catch (_) {}
}

function scheduleCurrentStateSave(state) {
  clearTimeout(saveCurrentTimer);
  saveCurrentTimer = setTimeout(() => saveCurrentState(state), 250);
}

function saveCurrentState(state) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const snapshot = state.snapshot();
    const current = {
      source: snapshot.source,
      output: snapshot.output,
      mute: snapshot.mute,
      dim: snapshot.dim,
      level: snapshot.level,
      levelStep: snapshot.levelStep,
      levelRaw: snapshot.levelRaw,
    };
    fs.writeFileSync(CURRENT_FILE, JSON.stringify({
      updatedAt: new Date().toISOString(),
      current,
    }, null, 2));
  } catch (err) {
    console.warn(`[main] Failed to write current state cache: ${err.message}`);
  }
}

function saveParamCache(state) {
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const registrations = Object.entries(state.paramMap).map(([id, info]) => ({
      paramId: Number(id),
      path: info.path,
      displayName: info.displayName,
    }));
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ registrations }, null, 2));
  } catch (err) {
    console.warn(`[main] Failed to write param cache: ${err.message}`);
  }
}

function appendStateBlockTrace(blocks, direction) {
  if (!STATE_BLOCK_TRACE_ENABLED) return;
  if (!blocks.length) return;
  try {
    const row = {
      ts: new Date().toISOString(),
      direction,
      blocks: blocks.map(block => ({
        off: block.blockOffset,
        len: block.totalLen,
        id: block.paramId,
        cls: block.msgClass,
        state: block.stateVal,
        low: block.levelStep,
        family: block.paramFamily,
        words: block.words,
      })),
    };
    appendCappedLine(TRACE_FILE, `${JSON.stringify(row)}\n`);
  } catch (err) {
    console.warn(`[main] Failed to write state trace: ${err.message}`);
  }
}

function appendMessageTrace(messages, direction) {
  if (!MESSAGE_TRACE_ENABLED) return;
  if (!messages.length) return;
  try {
    const row = {
      ts: new Date().toISOString(),
      direction,
      messages,
    };
    appendCappedLine(MESSAGE_TRACE_FILE, `${JSON.stringify(row)}\n`);
  } catch (err) {
    console.warn(`[main] Failed to write EUCON message trace: ${err.message}`);
  }
}

function appendCappedLine(file, line) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  rotateTraceIfNeeded(file, Buffer.byteLength(line));
  fs.appendFileSync(file, line);
}

function rotateTraceIfNeeded(file, incomingBytes) {
  let size = 0;
  try {
    size = fs.statSync(file).size;
  } catch (_) {
    return;
  }
  if (size + incomingBytes <= TRACE_MAX_BYTES) return;

  for (let i = TRACE_BACKUPS; i >= 1; i--) {
    const src = i === 1 ? file : `${file}.${i - 1}`;
    const dst = `${file}.${i}`;
    if (!fs.existsSync(src)) continue;
    try {
      if (i === TRACE_BACKUPS) fs.rmSync(dst, { force: true });
      fs.renameSync(src, dst);
    } catch (_) {}
  }
}

loop().catch(err => {
  console.error('[main] Fatal:', err);
  process.exit(1);
});
