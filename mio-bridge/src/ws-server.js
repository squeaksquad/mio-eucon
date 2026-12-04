'use strict';
const { WebSocketServer } = require('ws');

const WS_PORT = 57432;

// setLevel deltas carry the client's send timestamp. If a delta sat queued
// longer than this (event-loop stall, socket backlog), applying it would move
// the level after the user already stopped turning — drop it instead.
const LEVEL_COMMAND_MAX_AGE_MS = 500;

class BridgeWsServer {
  constructor(state, control = null) {
    this.state   = state;
    this.control = control;
    this._wss    = null;
    this._alive  = new Set();
    this._lastLevelRequestLogAt = 0;
  }

  start() {
    this._wss = new WebSocketServer({ port: WS_PORT });

    this._wss.on('listening', () => {
      console.log(`[ws] Listening on ws://localhost:${WS_PORT}`);
    });

    this._wss.on('connection', (ws) => {
      this._alive.add(ws);

      // Send full snapshot immediately on connect
      ws.send(JSON.stringify({ type: 'snapshot', state: this._snapshot() }));

      ws.on('message', (raw) => this._handleCommand(ws, raw));
      ws.on('close', () => this._alive.delete(ws));
      ws.on('error', (err) => {
        console.error(`[ws] client error: ${err.message}`);
        this._alive.delete(ws);
      });
    });

    // Broadcast incremental updates whenever state changes
    this.state.on('change', (update) => this._broadcast({ type: 'update', ...update }));
    this.control?.on?.('ready', ({ ready }) => {
      this._broadcast({ type: 'update', field: 'controlReady', value: ready });
    });
  }

  _snapshot() {
    return {
      ...this.state.snapshot(),
      controlReady: !!this.control?.ready,
    };
  }

  _broadcast(msg) {
    const raw = JSON.stringify(msg);
    for (const ws of this._alive) {
      if (ws.readyState === ws.OPEN) {
        ws.send(raw, (err) => {
          if (err) {
            console.error(`[ws] send error: ${err.message}`);
            this._alive.delete(ws);
          }
        });
      } else {
        this._alive.delete(ws);
      }
    }
  }

  _handleCommand(ws, raw) {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch (_) {
      return;
    }

    switch (msg.type) {
      case 'getSnapshot':
        ws.send(JSON.stringify({ type: 'snapshot', state: this._snapshot() }));
        break;
      case 'setSource':
        this._setSwitchSlot(ws, 'source', msg);
        break;
      case 'setOutput':
        this._setSwitchSlot(ws, 'output', msg);
        break;
      case 'setMute':
        this._setMonitorControl(ws, 'mute', msg);
        break;
      case 'setDim':
        this._setMonitorControl(ws, 'dim', msg);
        break;
      case 'setMono':
        this._setMonitorControl(ws, 'mono', msg);
        break;
      case 'setLevel':
        this._adjustLevel(ws, msg);
        break;
      case 'sendEuconHex':
        if (this.control && typeof msg.hex === 'string') {
          const ok = this.control.sendHexCsv(msg.hex, 'debug raw EUCON command');
          ws.send(JSON.stringify({ type: 'commandResult', ok }));
        }
        break;
      default:
        console.warn(`[ws] unknown command type: ${msg.type}`);
    }
  }

  _setSwitchSlot(ws, field, msg) {
    if (!this.control) {
      console.warn(`[ws] command "${msg.type}" ignored; EUCON control proxy unavailable.`);
      ws?.send?.(JSON.stringify({ type: 'commandResult', ok: false, reason: 'control-unavailable' }));
      return;
    }

    const snapshot = this.state.snapshot();
    const values = field === 'source' ? snapshot.sources : snapshot.outputs;
    const rawValue = msg.value ?? msg.name ?? msg.paramName;
    let index = Number.isInteger(msg.index) ? msg.index : -1;
    if (index < 0 && rawValue != null) {
      index = values.findIndex(value => value === rawValue);
    }
    if (index < 0 || index >= values.length) {
      console.warn(`[ws] cannot map ${field} command ${JSON.stringify(rawValue)} to a slot.`);
      ws?.send?.(JSON.stringify({ type: 'commandResult', ok: false, reason: 'unknown-slot' }));
      return;
    }

    const ok = field === 'source'
      ? this.control.setSourceIndex(index)
      : this.control.setOutputIndex(index);
    if (ok) {
      console.log(`[ws] requested ${field} slot ${index}: ${JSON.stringify(values[index])}`);
      if (field === 'source' || field === 'output') {
        this.state.onCommandedState(field, values[index]);
      }
      ws?.send?.(JSON.stringify({ type: 'commandResult', ok: true, field, value: values[index] }));
    } else {
      ws?.send?.(JSON.stringify({ type: 'commandResult', ok: false, field, value: values[index], reason: 'control-not-ready' }));
    }
  }

  _setMonitorControl(ws, field, msg) {
    if (!this.control) {
      console.warn(`[ws] command "set${field}" ignored; EUCON control proxy unavailable.`);
      ws?.send?.(JSON.stringify({ type: 'commandResult', ok: false, reason: 'control-unavailable' }));
      return;
    }

    const ok = field === 'mute'
      ? this.control.setMute()
      : field === 'dim'
        ? this.control.setDim()
        : this.control.setMono();
    if (ok) {
      const current = this.state.snapshot()[field];
      const value = typeof msg.value === 'boolean' ? msg.value : !current;
      console.log(`[ws] requested ${field}: ${JSON.stringify(value)}`);
      if (field !== 'mono') {
        this.state.onCommandedControl(field, value);
      }
      ws?.send?.(JSON.stringify({ type: 'commandResult', ok: true, field, value }));
    } else {
      ws?.send?.(JSON.stringify({ type: 'commandResult', ok: false, field, reason: 'control-not-ready' }));
    }
  }

  _adjustLevel(ws, msg) {
    // Native level mode: monitor gain is driven by MIOConsole3d's own MIDI
    // parameter mapping instead of the ramped EUCON fader emulation. The
    // delta is relayed to grid-bridge, which turns it into an absolute CC on
    // a virtual MIDI source that MIOConsole3d maps to MC Gain.
    if (process.env.MIO_NATIVE_LEVEL === '1') {
      if (Number.isFinite(msg.ts) && Date.now() - msg.ts > LEVEL_COMMAND_MAX_AGE_MS) {
        console.warn(`[ws] dropped stale setLevel delta ${msg.delta} (native, age=${Date.now() - msg.ts}ms)`);
        return;
      }
      const delta = Number.isFinite(msg.delta) ? msg.delta : 0;
      if (delta !== 0) {
        this._broadcast({
          type: 'levelNudge',
          delta,
          stepDb: Number.isFinite(msg.stepDb) ? msg.stepDb : 1,
        });
      }
      ws?.send?.(JSON.stringify({ type: 'commandResult', ok: delta !== 0, field: 'level', native: true }));
      return;
    }

    if (!this.control) {
      console.warn('[ws] command "setLevel" ignored; EUCON control proxy unavailable.');
      ws?.send?.(JSON.stringify({ type: 'commandResult', ok: false, reason: 'control-unavailable' }));
      return;
    }

    if (Number.isFinite(msg.ts)) {
      const age = Date.now() - msg.ts;
      if (age > LEVEL_COMMAND_MAX_AGE_MS) {
        console.warn(`[ws] dropped stale setLevel delta ${msg.delta} (age=${age}ms)`);
        return;
      }
    }

    const delta = Number.isFinite(msg.delta) ? msg.delta : 0;
    const stepDb = Number.isFinite(msg.stepDb) ? msg.stepDb : 1;
    const ok = this.control.adjustLevel(delta, stepDb);
    if (ok) {
      const now = Date.now();
      if (now - this._lastLevelRequestLogAt >= 250) {
        this._lastLevelRequestLogAt = now;
        console.log(`[ws] requested level delta ${delta} stepDb=${stepDb}`);
      }
    } else {
      ws?.send?.(JSON.stringify({ type: 'commandResult', ok: false, field: 'level', reason: 'control-not-ready' }));
    }
  }

  stop() {
    if (this._wss) {
      this._wss.close();
      this._wss = null;
    }
  }
}

module.exports = { BridgeWsServer, WS_PORT };
