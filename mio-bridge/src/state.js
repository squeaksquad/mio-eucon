'use strict';
const EventEmitter = require('events');

// Path segments used to classify a registered parameter.
// All matching is case-insensitive on the lowercase path.
const SECTION_RULES = [
  { test: p => /mc source\/mc_src_/i.test(p),  section: 'source' },
  { test: p => /speakers\/mc_src_/i.test(p),   section: 'output' },
  { test: p => /speakers\/speaker_/i.test(p),  section: 'output' },
  { test: p => /\/mc_level/i.test(p),          section: 'level'  },
  { test: p => /\/mc_mute/i.test(p),           section: 'mute'   },
  { test: p => /\/mc_dim/i.test(p),            section: 'dim'    },
  { test: p => /\/mc_mono/i.test(p),           section: 'mono'   },
  { test: p => /mc source$/i.test(p),          section: 'sourceParent' },
  { test: p => /speakers$/i.test(p),           section: 'outputParent' },
];

const ACTIVE_ID_ALIASES = {};

function classifyPath(path) {
  for (const rule of SECTION_RULES) {
    if (rule.test(path)) return rule.section;
  }
  return 'unknown';
}

// Extract the ordinal index from paths like "mc_src_0", "mc_src_1", etc.
function indexFromPath(path) {
  const m = path.match(/mc_src_(\d+)/i) || path.match(/speaker_(\d+)/i);
  if (m) return parseInt(m[1], 10);

  const bus = path.match(/select bus\/(.+)$/i);
  if (!bus) return -1;
  if (/^main$/i.test(bus[1])) return 0;
  const aux = bus[1].match(/^aux\s+(\d+)$/i);
  return aux ? parseInt(aux[1], 10) : -1;
}

class MIOState extends EventEmitter {
  constructor() {
    super();
    // param registry: paramId → { path, displayName, section, index }
    this.paramMap = {};

    // Ordered arrays of paramIds for source and output tabs
    this.sourceParams = [];
    this.outputParams = [];

    // Level params: paramFamily (paramId >> 8) → paramId (stable high bytes)
    this.levelParamFamily = null;
    this.muteParamId      = null;
    this.dimParamId       = null;

    // step → dB string
    this.levelTable = {};

    this.current = {
      source:    null,
      output:    null,
      level:     null,
      levelStep: null,
      levelRaw:  null,
      mute:      false,
      dim:       false,
      mono:      false,
    };

    this._debugSeenBlocks = new Set();
    this._debugLastUnknown = new Map();
    this._debugSeenSwitchGroups = new Set();
    this._switchArrayBases = {
      source: null,
      output: null,
    };
    this._pendingSwitchCommands = {
      source: null,
      output: null,
    };
    this._outputLayouts = [];
  }

  _debugStamp() {
    return new Date().toISOString().slice(11, 23);
  }

  // ── Snapshot for WS clients ───────────────────────────────────────────────

  snapshot() {
    return {
      source:    this.current.source,
      output:    this.current.output,
      level:     this.current.level ?? this._stepToDb(this.current.levelStep),
      levelStep: this.current.levelStep,
      levelRaw:  this.current.levelRaw,
      mute:      this.current.mute,
      dim:       this.current.dim,
      mono:      this.current.mono,
      sources:   this.sourceParams.map(id => this._displayName(id)).filter(Boolean),
      outputs:   this.outputParams.map(id => this._displayName(id)).filter(Boolean),
    };
  }

  _displayName(paramId) {
    return this.paramMap[paramId]?.displayName ?? null;
  }

  _stepToDb(step) {
    if (step == null) return null;
    return this.levelTable[step] != null ? parseFloat(this.levelTable[step]) : step;
  }

  // ── Registration handler ──────────────────────────────────────────────────

  onRegistration({ paramId, path, displayName, syntheticSlot = false }) {
    const section = classifyPath(path);
    const index   = indexFromPath(path);

    this.paramMap[paramId] = { path, displayName, section, index, syntheticSlot };

    if (section === 'source') {
      this._insertOrdered(this.sourceParams, paramId, index);
    } else if (section === 'output') {
      this._insertOrdered(this.outputParams, paramId, index);
    } else if (section === 'level') {
      this.levelParamFamily = paramId >>> 8;
    } else if (section === 'mute') {
      this.muteParamId = paramId;
    } else if (section === 'dim') {
      this.dimParamId = paramId;
    }
  }

  _insertOrdered(arr, paramId, index) {
    if (arr.includes(paramId)) return;
    if (arr.some(id => this.paramMap[id]?.index === index)) return;
    arr.push(paramId);
    arr.sort((a, b) => {
      const ai = this.paramMap[a]?.index ?? -1;
      const bi = this.paramMap[b]?.index ?? -1;
      if (ai === bi) return a - b;
      if (ai < 0) return 1;
      if (bi < 0) return -1;
      return ai - bi;
    });
  }

  onLevelTable(table) {
    this.levelTable = table;
  }

  hydrateCurrent(values = {}) {
    for (const field of ['source', 'output', 'mute', 'dim', 'mono', 'levelStep', 'level', 'levelRaw']) {
      if (values[field] === undefined || values[field] === null) continue;
      if (field === 'mute' || field === 'dim' || field === 'mono') {
        this._update(field, values[field] === true);
      } else if (field === 'levelStep') {
        if (Number.isInteger(values[field])) this._update(field, values[field]);
      } else if (field === 'levelRaw') {
        if (Number.isInteger(values[field])) this._update(field, values[field]);
      } else if (field === 'level') {
        if (typeof values[field] === 'number' || typeof values[field] === 'string') this._update(field, values[field]);
      } else if (typeof values[field] === 'string' && values[field]) {
        this._update(field, values[field]);
      }
    }
  }

  onCommandedState(field, value) {
    if (field !== 'source' && field !== 'output') return;
    const index = this._indexForDisplayName(field, value);
    if (index >= 0) {
      this._pendingSwitchCommands[field] = { index, value, ts: Date.now() };
    }
    console.log(`[state] ${this._debugStamp()} commanded ${field}=${JSON.stringify(value)}`);
    this._update(field, value);
  }

  onCommandedControl(field, value) {
    if (field !== 'mute' && field !== 'dim' && field !== 'mono') return;
    console.log(`[state] ${this._debugStamp()} commanded ${field}=${JSON.stringify(value)}`);
    this._update(field, value);
  }

  onMonitorConfig({ registrations, config }) {
    const beforeSources = JSON.stringify(this.sourceParams.map(id => this._displayName(id)).filter(Boolean));
    const beforeOutputs = JSON.stringify(this.outputParams.map(id => this._displayName(id)).filter(Boolean));

    for (const reg of registrations) {
      this.onRegistration(reg);
    }

    this._outputLayouts = (config.destinations ?? [])
      .map(dst => ({
        index: Number.isInteger(dst['!index']) ? dst['!index'] : -1,
        name: dst['!name'],
        channelCount: Array.isArray(dst.channelModes)
          ? dst.channelModes.length
          : (Array.isArray(dst.appliedGains)
            ? dst.appliedGains.length
            : (Array.isArray(dst.destinationBundle?.mSignalAddresses)
              ? dst.destinationBundle.mSignalAddresses.length
              : 0)),
      }))
      .filter(dst => dst.index >= 0 && dst.name && dst.channelCount > 0)
      .sort((a, b) => a.index - b.index);

    // The config file is reliable for labels/order. Its current source/output
    // fields can lag the actual monitor controller, so live/cache state owns
    // active selection.

    const sources = this.sourceParams.map(id => this._displayName(id)).filter(Boolean);
    const outputs = this.outputParams.map(id => this._displayName(id)).filter(Boolean);
    if (JSON.stringify(sources) !== beforeSources) {
      this.emit('change', { field: 'sources', value: sources });
    }
    if (JSON.stringify(outputs) !== beforeOutputs) {
      this.emit('change', { field: 'outputs', value: outputs });
    }
  }

  // ── State block handler ───────────────────────────────────────────────────

  onStateBlocks(blocks) {
    this._decodeSwitchArrays(blocks);

    for (const block of blocks) {
      const { paramId, stateVal, levelStep, paramFamily } = block;

      // Level — identified by paramFamily matching registered level param family
      if (this.levelParamFamily !== null && paramFamily === this.levelParamFamily) {
        this._update('levelStep', levelStep);
        continue;
      }

      const info = this.paramMap[paramId];
      const activeAlias = ACTIVE_ID_ALIASES[paramId] ?? null;
      if (activeAlias && stateVal === 1) {
        const ids = activeAlias.field === 'source' ? this.sourceParams : this.outputParams;
        const target = ids.find(id => this.paramMap[id]?.index === activeAlias.index);
        if (target != null) {
          const value = this._displayName(target);
          console.log(`[state] ${this._debugStamp()} active alias ${activeAlias.field} "${value}" paramId=0x${paramId.toString(16).padStart(8, '0')}`);
          this._update(activeAlias.field, value);
          continue;
        }
      }

      if (!info && stateVal !== 0) {
        const isMonitorFamily = paramFamily === 0x0d || paramFamily === 0x0e || paramFamily === 0x0f;
        const key = `${paramId}:${stateVal}:${levelStep}`;
        const now = Date.now();
        const last = this._debugLastUnknown.get(key) ?? 0;
        const shouldLog = isMonitorFamily ? (now - last > 30000) : !this._debugSeenBlocks.has(key);
        if (shouldLog) {
          this._debugLastUnknown.set(key, now);
          this._debugSeenBlocks.add(key);
          const words = Array.isArray(block.words)
            ? block.words.map(w => w.toString(16).padStart(8, '0')).join(',')
            : '';
          console.log(`[state] ${this._debugStamp()} unknown block paramId=0x${paramId.toString(16).padStart(8, '0')} family=0x${paramFamily.toString(16).padStart(6, '0')} state=${stateVal} levelStep=${levelStep} off=0x${(block.blockOffset ?? 0).toString(16)} words=${words}`);
        }
      }
      if (!info) continue;

      const { section } = info;
      if (stateVal !== 0) {
        console.log(`[state] ${this._debugStamp()} known block ${section} "${info.displayName}" paramId=0x${paramId.toString(16).padStart(8, '0')} state=${stateVal} levelStep=${levelStep}`);
      }

      if (info.syntheticSlot && (section === 'source' || section === 'output')) {
        if (stateVal !== 0) {
          console.log(`[state] ${this._debugStamp()} selector slot ${section} "${info.displayName}" paramId=0x${paramId.toString(16).padStart(8, '0')} ignored`);
        }
        continue;
      }

      if (section === 'source' && stateVal === 1) {
        this._update('source', info.displayName);
      } else if (section === 'output' && stateVal === 1) {
        this._update('output', info.displayName);
      } else if (section === 'mute') {
        this._update('mute', stateVal === 1);
      } else if (section === 'dim') {
        this._update('dim', stateVal === 1);
      } else if (section === 'mono') {
        this._update('mono', stateVal === 1);
      }
    }
  }

  onSurfaceFeedback(feedback) {
    if (feedback?.field === 'source' && Number.isInteger(feedback.index)) {
      const target = this.sourceParams.find(id => this.paramMap[id]?.index === feedback.index);
      const value = target != null ? this._displayName(target) : null;
      if (value) {
        console.log(`[state] ${this._debugStamp()} surface feedback source index=${feedback.index} "${value}"`);
        this._update('source', value);
      }
      return;
    }

    if (feedback?.field === 'output' && Number.isInteger(feedback.index)) {
      const target = this.outputParams.find(id => this.paramMap[id]?.index === feedback.index);
      const value = target != null ? this._displayName(target) : null;
      if (value) {
        console.log(`[state] ${this._debugStamp()} surface feedback output index=${feedback.index} "${value}"`);
        this._update('output', value);
      }
      return;
    }

    if ((feedback?.field === 'mute' || feedback?.field === 'dim' || feedback?.field === 'mono') && typeof feedback.value === 'boolean') {
      console.log(`[state] ${this._debugStamp()} surface feedback ${feedback.field}=${feedback.value}`);
      this._update(feedback.field, feedback.value);
      return;
    }

    if (feedback?.field === 'level') {
      if (typeof feedback.text === 'string' && feedback.text) {
        this._update('level', feedback.text);
      } else if (typeof feedback.value === 'number' && Number.isFinite(feedback.value)) {
        this._update('level', feedback.value);
      }
      if (Number.isInteger(feedback.raw)) {
        this._update('levelRaw', feedback.raw);
      }
      return;
    }

    if (feedback?.field === 'speakers' && Array.isArray(feedback.active)) {
      // Speaker feedback reports the active layout, not the named output slot.
      // Multiple outputs can share a layout, so this must not drive selection.
      return;
    }
  }

  _decodeSwitchArrays(blocks) {
    const sourceCount = this.sourceParams.length;
    const outputCount = this.outputParams.length;
    if (sourceCount < 2 && outputCount < 2) return;

    const candidates = this._switchArrayCandidates(blocks);
    for (const group of candidates) {
      if (sourceCount >= 2 && group.activeId != null && group.ids.length === sourceCount) {
        this._switchArrayBases.source = group.ids[0];
        this._updateFromSwitchArray('source', group);
        continue;
      }

      if (outputCount >= 2 && this._learnOrUpdateOutputFromCandidate(group)) {
        continue;
      }
    }
  }

  _learnOrUpdateOutputFromCandidate(group) {
    const outputCount = this.outputParams.length;
    if (outputCount < 2) return false;

    if (this._switchArrayBases.output === null && group.ids[0] < 0x1000 && group.ids.length > outputCount) {
      const base = group.ids[group.ids.length - 1] - outputCount + 1;
      if (base >= group.ids[0] && base < 0x1000) {
        this._switchArrayBases.output = base;
        console.log(`[state] ${this._debugStamp()} learned output base=0x${base.toString(16)} low-range=0x${group.ids[0].toString(16)}..0x${group.ids[group.ids.length - 1].toString(16)}`);
      }
    }

    if (group.activeId == null) return this._switchArrayBases.output !== null;

    if (this._switchArrayBases.output !== null) {
      if (group.activeId >= this._switchArrayBases.output && group.activeId < this._switchArrayBases.output + outputCount) {
        this._updateFromSwitchArray('output', group);
        return true;
      }
      return false;
    }

    // MIO/EuControl output selection appears in a low selector range. The
    // high selector tails overlap source arrays, so do not learn output bases
    // from high IDs unless a future capture proves otherwise.
    const currentIndex = this._currentIndex('output');
    const pending = this._freshPendingCommand('output');
    const referenceIndex = pending?.index ?? currentIndex;
    if (referenceIndex < 0) return false;

    const base = group.activeId - referenceIndex;
    if (base < 0 || base >= 0x1000) return false;

    this._switchArrayBases.output = base;
    console.log(`[state] ${this._debugStamp()} learned output base=0x${base.toString(16)} active=0x${group.activeId.toString(16)} refIndex=${referenceIndex}`);
    this._updateFromSwitchArray('output', group);
    return true;
  }

  _freshPendingCommand(field) {
    const pending = this._pendingSwitchCommands[field];
    if (!pending) return null;
    if (Date.now() - pending.ts > 5000) {
      this._pendingSwitchCommands[field] = null;
      return null;
    }
    return pending;
  }

  _currentIndex(field) {
    return this._indexForDisplayName(field, this.current[field]);
  }

  _indexForDisplayName(field, value) {
    if (typeof value !== 'string' || !value) return -1;
    const ids = field === 'source' ? this.sourceParams : this.outputParams;
    return ids.findIndex(id => this._displayName(id) === value);
  }

  _switchArrayCandidates(blocks) {
    const sorted = blocks
      .filter(block => block.msgClass === 0x00460003)
      .filter(block => Array.isArray(block.words) && block.words.length >= 7)
      .filter(block => block.words[1] === 1)
      .sort((a, b) => {
        const parentA = a.words[2] ?? 0;
        const parentB = b.words[2] ?? 0;
        if (parentA !== parentB) return parentA - parentB;
        return a.paramId - b.paramId || (a.blockOffset ?? 0) - (b.blockOffset ?? 0);
      });

    const byParent = new Map();
    for (const block of sorted) {
      const parent = block.words[2];
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent).push(block);
    }

    const groups = [];
    for (const parentBlocks of byParent.values()) {
      const ids = [...new Set(parentBlocks.map(block => block.paramId))].sort((a, b) => a - b);
      let run = [];
      for (const id of ids) {
        if (run.length && id !== run[run.length - 1] + 1) {
          this._pushSwitchArrayCandidate(groups, run, parentBlocks);
          run = [];
        }
        run.push(id);
      }
      this._pushSwitchArrayCandidate(groups, run, parentBlocks);
    }

    return groups;
  }

  _pushSwitchArrayCandidate(groups, ids, parentBlocks) {
    if (ids.length < 2) return;
    const set = new Set(ids);
    const blocks = parentBlocks.filter(block => set.has(block.paramId));
    const activeIds = [...new Set(
      blocks
        .filter(block => block.stateVal === 1 && block.words[6] === 1)
        .map(block => block.paramId)
    )].sort((a, b) => a - b);
    this._logSwitchGroup(ids, activeIds, blocks);
    if (activeIds.length === 1) {
      groups.push({ ids, activeId: activeIds[0], blocks });
    } else if (ids[0] < 0x1000) {
      groups.push({ ids, activeId: null, blocks });
    }
  }

  _logSwitchGroup(ids, activeIds, blocks) {
    const first = blocks[0];
    if (!first) return;
    const key = [
      first.words[2],
      ids[0],
      ids[ids.length - 1],
      activeIds.join(','),
    ].join(':');
    if (this._debugSeenSwitchGroups.has(key)) return;
    this._debugSeenSwitchGroups.add(key);

    const idRange = ids.length === 1
      ? `0x${ids[0].toString(16)}`
      : `0x${ids[0].toString(16)}..0x${ids[ids.length - 1].toString(16)}`;
    const active = activeIds.length
      ? activeIds.map(id => `0x${id.toString(16)}`).join(',')
      : 'none';
    console.log(`[state] ${this._debugStamp()} switch-candidate parent=0x${first.words[2].toString(16)} ids=${idRange} count=${ids.length} active=[${active}] firstOff=0x${(first.blockOffset ?? 0).toString(16)}`);
  }

  _updateFromSwitchArray(field, group) {
    const ids = field === 'source' ? this.sourceParams : this.outputParams;
    const base = this._switchArrayBases[field] ?? group.ids[0];
    if (group.activeId == null) return;
    const index = group.activeId - base;
    const target = ids[index];
    if (target == null) return;
    const value = this._displayName(target);
    console.log(`[state] ${this._debugStamp()} switch-array ${field} index=${index} "${value}" base=0x${base.toString(16)} active=0x${group.activeId.toString(16)}`);
    this._update(field, value);
  }

  _update(field, value) {
    if (this.current[field] === value) return;
    this.current[field] = value;
    if (field === 'source' || field === 'output' || field === 'mute' || field === 'dim' || field === 'mono' || field === 'levelStep' || field === 'level' || field === 'levelRaw') {
      console.log(`[state] ${this._debugStamp()} update ${field}=${JSON.stringify(value)}`);
    }
    const payload = { field, value };
    if (field === 'levelStep') {
      payload.level = this._stepToDb(value);
    }
    this.emit('change', payload);
  }
}

module.exports = { MIOState };
