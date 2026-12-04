#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const TRACE_FILE = path.join(os.homedir(), 'Library', 'Logs', 'mio-bridge', 'eucon-message-trace.ndjson');

function hex(n, width = 8) {
  return `0x${Number(n).toString(16).padStart(width, '0')}`;
}

function loadTailRows(file, limit) {
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const chunkSize = 1024 * 1024;
    let pos = stat.size;
    let data = '';
    let lines = [];

    while (pos > 0 && lines.length <= limit) {
      const readSize = Math.min(chunkSize, pos);
      pos -= readSize;
      const buf = Buffer.allocUnsafe(readSize);
      fs.readSync(fd, buf, 0, readSize, pos);
      data = buf.toString('utf8') + data;
      lines = data.trim().split(/\n+/);
    }

    return lines
      .slice(-limit)
      .filter(Boolean)
      .map(line => JSON.parse(line));
  } finally {
    fs.closeSync(fd);
  }
}

function summarize(rows) {
  const byClass = new Map();
  for (const row of rows) {
    for (const msg of row.messages || []) {
      const key = msg.msgClass;
      if (!byClass.has(key)) byClass.set(key, { count: 0, lens: new Map(), samples: [] });
      const item = byClass.get(key);
      item.count++;
      item.lens.set(msg.totalLen, (item.lens.get(msg.totalLen) || 0) + 1);
      if (item.samples.length < 4) {
        item.samples.push({
          ts: row.ts,
          direction: row.direction,
          offset: msg.offset,
          totalLen: msg.totalLen,
          text: msg.previewText,
          hex: msg.previewHex.slice(0, 96),
        });
      }
    }
  }

  for (const [cls, item] of [...byClass.entries()].sort((a, b) => a[0] - b[0])) {
    const lens = [...item.lens.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([len, count]) => `${len}:${count}`)
      .join(', ');
    console.log(`\nclass=${hex(cls)} count=${item.count} lens=[${lens}]`);
    for (const s of item.samples) {
      console.log(`  ${s.ts} ${s.direction} off=${hex(s.offset, 4)} len=${s.totalLen}`);
      if (s.text) console.log(`    text=${JSON.stringify(s.text)}`);
      console.log(`    hex=${s.hex}`);
    }
  }
}

const file = process.argv[2] || TRACE_FILE;
if (!fs.existsSync(file)) {
  console.error(`No trace file found: ${file}`);
  process.exit(1);
}

const limit = Number(process.argv[3] || 120);
summarize(loadTailRows(file, limit));
