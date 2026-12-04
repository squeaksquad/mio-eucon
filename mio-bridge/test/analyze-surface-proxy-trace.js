#!/usr/bin/env node
'use strict';

const fs = require('fs');

const file = process.argv[2] || '/private/tmp/surface-proxy-trace.ndjson';
const limit = Number(process.argv[3] || 60);

function usage() {
  console.error('usage: node test/analyze-surface-proxy-trace.js <trace.ndjson> [limit]');
  process.exit(2);
}

if (!fs.existsSync(file)) usage();

const lines = fs.readFileSync(file, 'utf8').trim().split(/\n/).filter(Boolean);
const packets = lines.map((line, idx) => {
  try {
    const o = JSON.parse(line);
    const hex = o.hex || '';
    return {
      idx,
      t: o.t,
      dir: o.dir,
      len: o.len,
      hex,
      first1: hex.slice(0, 2),
      first4: hex.slice(0, 8),
      first8: hex.slice(0, 16),
    };
  } catch (err) {
    return { idx, error: err.message, raw: line };
  }
});

const counts = new Map();
for (const pkt of packets) {
  if (pkt.error) continue;
  const key = `${pkt.dir} len=${pkt.len} first=${pkt.first8}`;
  counts.set(key, (counts.get(key) || 0) + 1);
}

console.log(`packets=${packets.length}`);
console.log('\nTop packet shapes:');
for (const [key, count] of [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit)) {
  console.log(`${String(count).padStart(5)} ${key}`);
}

console.log('\nSurface -> EuControl packets:');
for (const pkt of packets.filter((p) => !p.error && /^surface-to/.test(p.dir)).slice(0, limit)) {
  console.log(`#${pkt.idx} ${pkt.dir} len=${pkt.len} first=${pkt.first8}`);
}

console.log('\nSmall/non-display EuControl -> Surface packets:');
for (const pkt of packets.filter((p) => {
  if (p.error || p.dir !== 'eucontrol-to-surface') return false;
  if (pktLooksLikeDisplay(p)) return false;
  return p.len <= 2048;
}).slice(0, limit)) {
  console.log(`#${pkt.idx} len=${pkt.len} first=${pkt.first8} hex=${pkt.hex.slice(0, 160)}${pkt.hex.length > 160 ? '...' : ''}`);
}

function pktLooksLikeDisplay(pkt) {
  return pkt.first1 === '19' || pkt.first1 === '0c' || pkt.first1 === '03';
}
