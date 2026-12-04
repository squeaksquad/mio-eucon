#!/usr/bin/env node
'use strict';
// ─────────────────────────────────────────────────────────────────────────────
// Offline pcap test harness
//
// Usage:
//   node test/parse-pcap.js path/to/capture.pcap [--verbose] [--hex]
//
// Replays a pcap file through the parser and state machine, printing all
// events to stdout. No live network access — works without root privileges.
//
// Expected pcap link types:
//   DLT_NULL (0)     — macOS lo0 loopback (most common for this use case)
//   DLT_EN10MB (1)   — Ethernet (just in case capture was on a bridge)
// ─────────────────────────────────────────────────────────────────────────────

const fs   = require('fs');
const path = require('path');

const { Parser }   = require('../src/parser');
const { MIOState } = require('../src/state');

// ── Known param IDs (for test validation only — not used in production) ──────
const KNOWN_SOURCES = {
  0x0779: 'Main',
  0x077a: 'Main 7.1.4',
  0x083f: 'REF',
  0x0bb2: 'AVR',
  0x0bb3: 'Atmos 2.0',
};
const KNOWN_OUTPUTS = {
  0x0023: 'Atmos',
  0x002a: 'Atmos Gate',
  0x002c: '2.1',
};

// ─── CLI args ─────────────────────────────────────────────────────────────────

const args    = process.argv.slice(2);
const VERBOSE = args.includes('--verbose');
const HEXDUMP = args.includes('--hex');
const pcapFile = args.find(a => !a.startsWith('--'));

if (!pcapFile) {
  console.error('Usage: node test/parse-pcap.js <file.pcap> [--verbose] [--hex]');
  process.exit(1);
}

// ─── PCAP file parser ─────────────────────────────────────────────────────────
// Handles both little-endian (0xa1b2c3d4) and big-endian (0xd4c3b2a1) magic.

const PCAP_MAGIC_LE  = 0xa1b2c3d4;
const PCAP_MAGIC_BE  = 0xd4c3b2a1;
const PCAP_MAGIC_NS_LE = 0xa1b23c4d; // nanosecond variant
const PCAP_MAGIC_NS_BE = 0x4d3cb2a1;

const DLT_NULL    = 0;
const DLT_EN10MB  = 1;
const DLT_LOOP    = 12; // same layout as DLT_NULL

function readPcap(filePath) {
  const buf = fs.readFileSync(filePath);
  const magic = buf.readUInt32LE(0);

  let LE; // true = little-endian pcap file
  if (magic === PCAP_MAGIC_LE || magic === PCAP_MAGIC_NS_LE) {
    LE = true;
  } else if (magic === PCAP_MAGIC_BE || magic === PCAP_MAGIC_NS_BE) {
    LE = false;
  } else {
    throw new Error(`Unrecognized pcap magic: 0x${magic.toString(16)}`);
  }

  const r32 = LE
    ? (o) => buf.readUInt32LE(o)
    : (o) => buf.readUInt32BE(o);

  const network = r32(20); // data link type
  if (network !== DLT_NULL && network !== DLT_EN10MB && network !== DLT_LOOP) {
    console.warn(`Warning: unsupported DLT ${network}. Attempting DLT_NULL layout.`);
  }

  const packets = [];
  let offset = 24; // skip global header

  while (offset + 16 <= buf.length) {
    const inclLen = r32(offset + 8);
    const origLen = r32(offset + 12);
    const pktData = buf.slice(offset + 16, offset + 16 + inclLen);
    packets.push({ inclLen, origLen, data: pktData, network });
    offset += 16 + inclLen;
  }

  return packets;
}

// ─── Link-layer stripping ──────────────────────────────────────────────────────

// Returns { srcIp, dstIp, srcPort, dstPort, payload, seq, ack, flags }
// or null if the packet isn't an IPv4/TCP packet we care about.
function parseTcpPacket(pktData, network) {
  let offset = 0;

  // Strip link layer
  if (network === DLT_NULL || network === DLT_LOOP) {
    // 4-byte BSD null header (AF_INET = 2)
    if (pktData.length < 4) return null;
    const family = pktData.readUInt32LE(0); // host byte order
    if (family !== 2) return null;          // only IPv4
    offset = 4;
  } else if (network === DLT_EN10MB) {
    // 14-byte Ethernet header; check EtherType 0x0800 (IPv4)
    if (pktData.length < 14) return null;
    const ethertype = pktData.readUInt16BE(12);
    if (ethertype !== 0x0800) return null;
    offset = 14;
  } else {
    // Fallback: try DLT_NULL layout
    if (pktData.length < 4) return null;
    offset = 4;
  }

  // IPv4 header
  if (offset + 20 > pktData.length) return null;
  const ihl      = (pktData[offset] & 0x0f) * 4;
  const protocol = pktData[offset + 9];
  if (protocol !== 6) return null; // TCP only

  const srcIp = `${pktData[offset+12]}.${pktData[offset+13]}.${pktData[offset+14]}.${pktData[offset+15]}`;
  const dstIp = `${pktData[offset+16]}.${pktData[offset+17]}.${pktData[offset+18]}.${pktData[offset+19]}`;

  offset += ihl;

  // TCP header
  if (offset + 20 > pktData.length) return null;
  const srcPort = pktData.readUInt16BE(offset);
  const dstPort = pktData.readUInt16BE(offset + 2);
  const seq     = pktData.readUInt32BE(offset + 4);
  const ack     = pktData.readUInt32BE(offset + 8);
  const dataOffset = ((pktData[offset + 12] >> 4) & 0xf) * 4;
  const flags   = pktData[offset + 13];

  const payloadStart = offset + dataOffset;
  const payload = pktData.slice(payloadStart);

  return { srcIp, dstIp, srcPort, dstPort, seq, ack, flags, payload };
}

// ─── TCP stream reassembly ────────────────────────────────────────────────────

class TcpStream {
  constructor(key) {
    this.key     = key;
    this.isn     = null;   // initial sequence number
    this.pending = [];     // { seq, data } out-of-order segments
    this.nextSeq = null;   // next expected sequence number
    this.data    = [];     // in-order payloads (Buffers)
  }

  push(seq, data) {
    if (data.length === 0) return null;

    if (this.nextSeq === null) {
      // First data segment
      this.isn     = seq;
      this.nextSeq = seq + data.length;
      this.data.push(data);
      return data;
    }

    if (seq === this.nextSeq) {
      this.nextSeq += data.length;
      this.data.push(data);
      // Drain any pending segments that now fit
      let drained;
      do {
        drained = false;
        for (let i = 0; i < this.pending.length; i++) {
          const p = this.pending[i];
          if (p.seq === this.nextSeq) {
            this.nextSeq += p.data.length;
            this.data.push(p.data);
            this.pending.splice(i, 1);
            drained = true;
            break;
          }
        }
      } while (drained);
      return data;
    }

    if (seq > this.nextSeq) {
      this.pending.push({ seq, data });
      return null;
    }

    // Retransmit / overlap — skip
    return null;
  }

  fullBuffer() {
    return Buffer.concat(this.data);
  }
}

// ─── Main ─────────────────────────────────────────────────────────────────────

function hexdump(buf, label) {
  if (!HEXDUMP) return;
  const lines = [];
  for (let i = 0; i < Math.min(buf.length, 256); i += 16) {
    const slice = buf.slice(i, i + 16);
    const hex   = Array.from(slice).map(b => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = Array.from(slice).map(b => (b >= 0x20 && b < 0x7f) ? String.fromCharCode(b) : '.').join('');
    lines.push(`  ${i.toString(16).padStart(4, '0')}  ${hex.padEnd(48)}  ${ascii}`);
  }
  if (buf.length > 256) lines.push(`  ... (${buf.length} bytes total)`);
  console.log(`[HEX] ${label}\n${lines.join('\n')}`);
}

function seedKnownParams(state) {
  // Pre-seed with known param IDs for testing without a live registration burst.
  for (const [id, name] of Object.entries(KNOWN_SOURCES)) {
    const paramId = parseInt(id);
    const index   = Object.keys(KNOWN_SOURCES).indexOf(id);
    state.paramMap[paramId] = {
      path:        `com.mhlabs.MIOConsole/MC Source/mc_src_${index}`,
      displayName: name,
      section:     'source',
      index,
    };
    state.sourceParams.push(paramId);
  }
  for (const [id, name] of Object.entries(KNOWN_OUTPUTS)) {
    const paramId = parseInt(id);
    const index   = Object.keys(KNOWN_OUTPUTS).indexOf(id);
    state.paramMap[paramId] = {
      path:        `com.mhlabs.MIOConsole/Speakers/mc_src_${index}`,
      displayName: name,
      section:     'output',
      index,
    };
    state.outputParams.push(paramId);
  }
  console.log('[SEED] Pre-seeded known param IDs (source/output) for test validation.');
}

function run() {
  console.log(`\nMIO Bridge — offline pcap parser`);
  console.log(`File: ${path.resolve(pcapFile)}\n`);

  let packets;
  try {
    packets = readPcap(pcapFile);
  } catch (err) {
    console.error(`Failed to read pcap: ${err.message}`);
    process.exit(1);
  }
  console.log(`Loaded ${packets.length} packets from pcap.\n`);

  const parser = new Parser();
  const state  = new MIOState();

  seedKnownParams(state);

  // ── Wire parser events to state machine ─────────────────────────────────
  parser.on('sessionMagic', magic => {
    console.log(`[MAGIC] Session magic detected: 0x${magic.toString(16).padStart(8, '0')}`);
  });

  parser.on('registration', reg => {
    const { paramId, path, displayName } = reg;
    const hex = `0x${paramId.toString(16).padStart(4, '0')}`;
    console.log(`[REG]   paramId=${hex}  name="${displayName ?? '(none)'}"  path="${path}"`);
    state.onRegistration(reg);
  });

  parser.on('levelTable', table => {
    const count = Object.keys(table).length;
    console.log(`[LEVEL_TABLE] Parsed ${count} entries. Sample: ${JSON.stringify(Object.entries(table).slice(0, 5))}`);
    state.onLevelTable(table);
  });

  parser.on('stateBlocks', (blocks, direction) => {
    if (VERBOSE) {
      for (const b of blocks) {
        const hex = `0x${b.paramId.toString(16).padStart(4, '0')}`;
        console.log(`[BLOCK] paramId=${hex}  state=${b.stateVal}  levelStep=${b.levelStep}  dir=${direction}`);
      }
    }
    state.onStateBlocks(blocks);
  });

  state.on('change', ({ field, value, level }) => {
    if (field === 'levelStep') {
      console.log(`[STATE] level → step=${value}  dB=${level ?? '?'}`);
    } else {
      console.log(`[STATE] ${field} → ${JSON.stringify(value)}`);
    }
  });

  // ── Reassemble TCP streams and feed payloads ─────────────────────────────
  const streams = new Map(); // key → TcpStream
  let pktIdx = 0;

  // First pass: identify which port pairs carry MIO traffic (by magic bytes)
  // We'll filter AFTER we detect the session magic.
  // For now, feed ALL localhost:* ↔ localhost:* TCP payloads.

  for (const pkt of packets) {
    pktIdx++;
    const tcp = parseTcpPacket(pkt.data, pkt.network);
    if (!tcp) continue;

    // Only localhost
    if (tcp.srcIp !== '127.0.0.1' || tcp.dstIp !== '127.0.0.1') continue;
    if (tcp.payload.length === 0) continue;

    const key     = `${tcp.srcIp}:${tcp.srcPort}->${tcp.dstIp}:${tcp.dstPort}`;
    const revKey  = `${tcp.dstIp}:${tcp.dstPort}->${tcp.srcIp}:${tcp.srcPort}`;

    if (!streams.has(key)) streams.set(key, new TcpStream(key));
    const stream = streams.get(key);
    const delivered = stream.push(tcp.seq, tcp.payload);

    if (delivered) {
      // Determine direction relative to the pair (arbitrary: forward = mio→eu)
      const direction = streams.has(revKey) ? 'mio→eu' : 'eu→mio';
      if (VERBOSE) {
        hexdump(delivered, `pkt#${pktIdx} ${key} (${delivered.length}B)`);
      }
      parser.feed(delivered, direction);
    }
  }

  // ── Final state dump ─────────────────────────────────────────────────────
  console.log('\n─── Final state ──────────────────────────────────────────────');
  console.log(JSON.stringify(state.snapshot(), null, 2));

  console.log('\n─── Param map (discovered via registration) ──────────────────');
  const discovered = Object.entries(state.paramMap).filter(([, v]) => !KNOWN_SOURCES[Number(0)] && v.section !== 'unknown');
  if (discovered.length === 0) {
    console.log('  (none — no registration burst found in this capture)');
    console.log('  Tip: capture a session that includes the MIOConsole3d startup/connect.');
  } else {
    for (const [id, info] of Object.entries(state.paramMap)) {
      const hex = `0x${Number(id).toString(16).padStart(4, '0')}`;
      console.log(`  ${hex}  [${info.section}]  "${info.displayName ?? ''}"  ${info.path}`);
    }
  }

  console.log('\n─── Stream summary ───────────────────────────────────────────');
  for (const [key, stream] of streams) {
    const total = stream.data.reduce((s, b) => s + b.length, 0);
    console.log(`  ${key}  ${total} bytes in ${stream.data.length} segments`);
  }
}

run();
