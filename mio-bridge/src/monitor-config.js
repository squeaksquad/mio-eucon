'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const CONFIG_DIR = path.join(os.homedir(), 'Library', 'Preferences', 'MIOConsole3d');

function findMonitorConfigFile() {
  let files;
  try {
    files = fs.readdirSync(CONFIG_DIR)
      .filter(f => /^MHMonitorControlCfg-.*\.json$/i.test(f))
      .map(f => path.join(CONFIG_DIR, f))
      .map(file => ({ file, mtimeMs: fs.statSync(file).mtimeMs }))
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch (_) {
    return null;
  }
  return files[0]?.file ?? null;
}

function hashParamId(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return 0x71000000 | (h & 0x00ffffff);
}

function registrationsFromConfig(config) {
  const regs = [];

  for (const src of config.sources ?? []) {
    const index = Number.isInteger(src['!index']) ? src['!index'] : regs.length;
    const name = src['!name'];
    if (!name) continue;
    regs.push({
      paramId: hashParamId(`source:${index}`),
      path: `com.mhlabs.MIOConsole/MC Source/mc_src_${index}`,
      displayName: name,
      syntheticSlot: true,
    });
  }

  for (const dst of config.destinations ?? []) {
    const index = Number.isInteger(dst['!index']) ? dst['!index'] : regs.length;
    const name = dst['!name'];
    if (!name) continue;
    regs.push({
      paramId: hashParamId(`output:${index}`),
      path: `com.mhlabs.MIOConsole/Speakers/mc_src_${index}`,
      displayName: name,
      syntheticSlot: true,
    });
  }

  return regs;
}

function readMonitorConfig() {
  const file = findMonitorConfigFile();
  if (!file) return null;
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  return { file, config, registrations: registrationsFromConfig(config) };
}

function watchMonitorConfig(onUpdate) {
  let watchedFile = null;
  let lastSignature = '';

  function poll() {
    const data = readMonitorConfig();
    if (!data) return;

    const signature = JSON.stringify({
      file: data.file,
      sourceNames: (data.config.sources ?? []).map(s => s['!name']),
      destinationNames: (data.config.destinations ?? []).map(d => d['!name']),
      currentSource: data.config.mCurrentSource,
      currentDestination: data.config.mCurrentDestination,
    });

    if (signature === lastSignature) return;
    lastSignature = signature;
    watchedFile = data.file;
    onUpdate(data);
  }

  poll();
  const timer = setInterval(poll, 2000);
  return {
    stop() { clearInterval(timer); },
    get file() { return watchedFile; },
  };
}

module.exports = { readMonitorConfig, watchMonitorConfig };
