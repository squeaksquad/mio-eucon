#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const TRACE_FILE = path.join(os.homedir(), 'Library', 'Logs', 'mio-bridge', 'state-block-trace.ndjson');

function hex(n, width = 4) {
  return `0x${Number(n).toString(16).padStart(width, '0')}`;
}

function loadRows(file) {
  return fs.readFileSync(file, 'utf8')
    .trim()
    .split(/\n+/)
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

function groupRuns(blocks) {
  const byParent = new Map();
  for (const block of blocks) {
    if (!Array.isArray(block.words) || block.words.length < 7) continue;
    const parent = block.words[2];
    if (!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push(block);
  }

  const out = [];
  for (const [parent, parentBlocks] of byParent) {
    const ids = [...new Set(parentBlocks.map(b => b.id))].sort((a, b) => a - b);
    let run = [];
    for (const id of ids) {
      if (run.length && id !== run[run.length - 1] + 1) {
        out.push(makeGroup(parent, run, parentBlocks));
        run = [];
      }
      run.push(id);
    }
    if (run.length) out.push(makeGroup(parent, run, parentBlocks));
  }
  return out.filter(Boolean);
}

function makeGroup(parent, ids, parentBlocks) {
  if (ids.length < 2) return null;
  const set = new Set(ids);
  const blocks = parentBlocks.filter(block => set.has(block.id));
  const active = [...new Set(
    blocks
      .filter(block => block.state === 1 || block.words?.[6] === 1)
      .map(block => block.id)
  )].sort((a, b) => a - b);
  return { parent, ids, active, blocks };
}

function summarizeRows(rows) {
  for (const row of rows) {
    const groups = groupRuns(row.blocks);
    const activeBlocks = row.blocks.filter(block => block.state === 1 || block.words?.[6] === 1);
    if (!groups.length && !activeBlocks.length) continue;
    console.log(`\n${row.ts} ${row.direction ?? ''} blocks=${row.blocks.length}`);
    for (const group of groups) {
      console.log(
        `  group parent=${hex(group.parent, 8)} ids=${hex(group.ids[0])}..${hex(group.ids[group.ids.length - 1])}` +
        ` count=${group.ids.length} active=[${group.active.map(id => hex(id)).join(',') || 'none'}]`
      );
    }
    const singles = activeBlocks.filter(block => !groups.some(group => group.ids.includes(block.id)));
    for (const block of singles.slice(0, 16)) {
      const words = block.words.map(w => hex(w, 8)).join(',');
      console.log(`  active id=${hex(block.id)} off=${hex(block.off)} state=${block.state} low=${block.low} words=${words}`);
    }
  }
}

const file = process.argv[2] || TRACE_FILE;
if (!fs.existsSync(file)) {
  console.error(`No trace file found: ${file}`);
  process.exit(1);
}

const rows = loadRows(file);
const tail = rows.slice(-Number(process.argv[3] || 80));
summarizeRows(tail);
