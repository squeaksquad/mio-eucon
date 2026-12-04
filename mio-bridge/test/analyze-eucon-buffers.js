#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const BLOCK_SIZE = 136;
const BLOCK_MARKER = 0x00000084;
const MSG_TYPE_NORMAL = 0x00000010;
const DEFAULT_DIR = path.join(os.homedir(), 'Library', 'Logs', 'mio-bridge');

function usage() {
  console.error('usage: node test/analyze-eucon-buffers.js [file-or-dir ...]');
  process.exit(2);
}

function collectInputs(args) {
  const roots = args.length ? args : [DEFAULT_DIR];
  const files = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const st = fs.statSync(root);
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(root).sort()) {
        if (/^eucon-buf-.*\.bin$/i.test(name) || /^eucon-.*\.bin$/i.test(name)) {
          files.push(path.join(root, name));
        }
      }
    } else {
      files.push(root);
    }
  }
  return files;
}

function readUtf16(buf, start, end, endian) {
  const chars = [];
  for (let i = start; i + 1 < end; i += 2) {
    const code = endian === 'be' ? buf.readUInt16BE(i) : buf.readUInt16LE(i);
    if (code === 0) break;
    chars.push(String.fromCharCode(code));
  }
  return chars.join('');
}

function stringRuns(buf, endian, min = 4) {
  const runs = [];
  let start = -1;
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const code = endian === 'be' ? buf.readUInt16BE(i) : buf.readUInt16LE(i);
    const ok = code >= 0x20 && code <= 0x7e;
    if (ok && start < 0) start = i;
    if ((!ok || i + 2 >= buf.length) && start >= 0) {
      const end = ok && i + 2 >= buf.length ? i + 2 : i;
      if ((end - start) / 2 >= min) runs.push({ off: start, endian, text: readUtf16(buf, start, end, endian) });
      start = -1;
    }
  }
  return runs;
}

function asciiRuns(buf, min = 5) {
  const runs = [];
  let start = -1;
  for (let i = 0; i <= buf.length; i++) {
    const c = i < buf.length ? buf[i] : 0;
    const ok = c >= 0x20 && c <= 0x7e;
    if (ok && start < 0) start = i;
    if ((!ok || i === buf.length) && start >= 0) {
      if (i - start >= min) runs.push({ off: start, endian: 'ascii', text: buf.slice(start, i).toString('latin1') });
      start = -1;
    }
  }
  return runs;
}

function scanMessages(buf) {
  const messages = [];
  for (let off = 0; off + 0x14 <= buf.length; off++) {
    if (buf.readUInt32BE(off + 0x04) !== MSG_TYPE_NORMAL) continue;
    messages.push({
      off,
      totalLen: buf.readUInt32BE(off),
      magic: buf.readUInt32BE(off + 0x08),
      cls: buf.readUInt32BE(off + 0x10),
    });
  }
  return messages;
}

function scanBlocks(buf) {
  const blocks = [];
  for (let off = 0; off + BLOCK_SIZE <= buf.length; off++) {
    if (buf.readUInt32BE(off) !== BLOCK_MARKER) continue;
    if (buf.readUInt32BE(off + 0x04) !== MSG_TYPE_NORMAL) continue;
    const words = [];
    for (let p = 0x18; p <= 0x38; p += 4) words.push(buf.readUInt32BE(off + p));
    blocks.push({
      off,
      magic: buf.readUInt32BE(off + 0x08),
      cls: buf.readUInt32BE(off + 0x10),
      paramId: buf.readUInt32BE(off + 0x18),
      state: buf.readUInt8(off + 0x33),
      lowByte: buf.readUInt8(off + 0x1b),
      words,
    });
    off += BLOCK_SIZE - 1;
  }
  return blocks;
}

function summarizeBlocks(blocks) {
  const byClass = new Map();
  const byParam = new Map();
  for (const b of blocks) {
    byClass.set(b.cls, (byClass.get(b.cls) ?? 0) + 1);
    const key = `${b.paramId}:${b.off}`;
    const row = byParam.get(key) ?? { ...b, count: 0 };
    row.count++;
    byParam.set(key, row);
  }
  return { byClass, byParam };
}

function hex(n, w = 8) {
  return `0x${n.toString(16).padStart(w, '0')}`;
}

const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) usage();

const files = collectInputs(args);
if (!files.length) {
  console.error(`No EUCON buffer files found. Looked in ${DEFAULT_DIR}`);
  process.exit(1);
}

const interesting = /monitor|controlroom|source|speaker|spkrs|mute|dim|main|ref|avr|atmos|2\.1|cal|sd_test|mc_src/i;

for (const file of files) {
  const buf = fs.readFileSync(file);
  const messages = scanMessages(buf);
  const blocks = scanBlocks(buf);
  const strings = [
    ...asciiRuns(buf),
    ...stringRuns(buf, 'be'),
    ...stringRuns(buf, 'le'),
  ].filter(s => interesting.test(s.text));

  if (!messages.length && !blocks.length && !strings.length) continue;

  console.log(`\n${path.basename(file)} (${buf.length} bytes)`);

  if (messages.length) {
    const counts = new Map();
    for (const msg of messages) counts.set(msg.cls, (counts.get(msg.cls) ?? 0) + 1);
    console.log('  messages:', [...counts.entries()].map(([cls, count]) => `${hex(cls)}x${count}`).join(' '));
    for (const msg of messages.slice(0, 8)) {
      console.log(`    msg @${hex(msg.off, 4)} len=${hex(msg.totalLen)} class=${hex(msg.cls)} magic=${hex(msg.magic)}`);
    }
  }

  if (blocks.length) {
    const { byClass, byParam } = summarizeBlocks(blocks);
    console.log('  blocks:', [...byClass.entries()].map(([cls, count]) => `${hex(cls)}x${count}`).join(' '));
    for (const b of [...byParam.values()].sort((a, b) => a.paramId - b.paramId || a.off - b.off).slice(0, 24)) {
      const words = b.words.map(w => hex(w)).join(',');
      console.log(`    block ${hex(b.paramId)} off=${hex(b.off, 4)} count=${b.count} state=${b.state} low=${b.lowByte} words=${words}`);
    }
  }

  if (strings.length) {
    console.log('  strings:');
    for (const s of strings.slice(0, 32)) {
      console.log(`    ${hex(s.off, 4)} ${s.endian.padEnd(5)} ${JSON.stringify(s.text.slice(0, 160))}`);
    }
  }
}
