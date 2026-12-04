'use strict';
const EventEmitter = require('events');

// ─────────────────────────────────────────────────────────────────────────────
// TCP tap — passive listener on lo0.
//
// Preferred: pcap npm package (no external process, no sudo if BPF is readable)
// FALLBACK:  tcpdump child process piped into the same parser
// ─────────────────────────────────────────────────────────────────────────────

const { Parser } = require('./parser');

// ─── EUCON fingerprint detector ───────────────────────────────────────────────
// Returns true if the buffer contains at least one recognisable EUCON signature.
// We look for:
//   - BLOCK_MARKER (0x00000084) immediately followed by MSG_TYPE_NORMAL (0x00000010)
//   - Any known EUCON class word: 0x003c0003, 0x00460003, 0x006a0003,
//                                  0x006e0003, 0x006f0003
//   - "EUCON" ASCII anywhere in first 256 bytes (catches node-browser handshakes)
const EUCON_CLASSES = new Set([0x003c0003, 0x00460003, 0x006a0003, 0x006e0003, 0x006f0003]);

function hasEuconSignature(buf) {
  // Quick ASCII check for "EUCON" in first 256 bytes
  const probe = buf.slice(0, Math.min(256, buf.length)).toString('binary');
  if (probe.includes('EUCON')) return true;
  // Scan for BLOCK_MARKER+MSG_TYPE or known class words
  for (let i = 0; i <= buf.length - 4; i++) {
    const w = buf.readUInt32BE(i);
    if (w === 0x00000084 && i + 8 <= buf.length && buf.readUInt32BE(i + 4) === 0x00000010) return true;
    if (EUCON_CLASSES.has(w)) return true;
  }
  return false;
}

// Threshold: if a stream delivers this many bytes without an EUCON signature, ignore it.
const EUCON_PROBE_BYTES = 8192;

// If out-of-order segments accumulate past this, the missing segment was lost
// by the capture (pcap drop) and will never arrive. Skip the gap and resync so
// the stream doesn't stall forever while pending buffers grow unbounded.
const MAX_PENDING_BYTES = 256 * 1024;

// TCP stream reassembler (same logic as the offline test harness)
class TcpStream {
  constructor() {
    this.nextSeq   = null;
    this.pending   = [];
    this.pendingBytes = 0;
    this.bytesDelivered = 0;   // cumulative payload bytes handed to caller
    this.isEucon   = null;     // null = undecided, true = EUCON, false = not EUCON
  }
  push(seq, data) {
    if (data.length === 0) return null;
    if (this.nextSeq === null) {
      this.nextSeq = seq + data.length;
      return this._deliver(data);
    }
    if (seq === this.nextSeq) {
      this.nextSeq += data.length;
      let result = data;
      result = this._drainPending(result);
      return this._deliver(result);
    }
    if (seq > this.nextSeq) {
      this.pending.push({ seq, data });
      this.pendingBytes += data.length;
      if (this.pendingBytes > MAX_PENDING_BYTES) {
        return this._resyncAfterGap();
      }
      return null;
    }
    if (seq + data.length > this.nextSeq) {
      // Partial overlap (loopback captures often re-deliver coalesced
      // segments) — deliver only the unseen tail.
      const tail = data.slice(this.nextSeq - seq);
      this.nextSeq = seq + data.length;
      const result = this._drainPending(tail);
      return this._deliver(result);
    }
    return null; // full retransmit — already delivered
  }
  _drainPending(result) {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let i = 0; i < this.pending.length; i++) {
        const p = this.pending[i];
        const pEnd = p.seq + p.data.length;
        if (pEnd <= this.nextSeq) {
          // Fully stale (retransmit/overlap already covered) — discard
          this.pending.splice(i, 1);
          this.pendingBytes -= p.data.length;
          progressed = true;
          break;
        }
        if (p.seq <= this.nextSeq) {
          // Overlaps the delivered edge — deliver only the unseen tail
          const tail = p.data.slice(this.nextSeq - p.seq);
          this.nextSeq = pEnd;
          result = result ? Buffer.concat([result, tail]) : tail;
          this.pending.splice(i, 1);
          this.pendingBytes -= p.data.length;
          progressed = true;
          break;
        }
      }
    }
    return result;
  }
  _resyncAfterGap() {
    // First see how far normal draining (incl. stale/overlap purge) gets us.
    let result = this._drainPending(null);

    if (this.pendingBytes > MAX_PENDING_BYTES) {
      // Genuine capture gap: the segment at nextSeq was lost and will never
      // arrive. Jump FORWARD to the earliest future segment; the parser
      // resynchronises on EUCON block markers. Never move nextSeq backwards.
      const future = this.pending.filter(p => p.seq > this.nextSeq);
      if (future.length > 0) {
        const lowest = future.reduce((a, b) => (a.seq < b.seq ? a : b));
        console.warn(`[tap] capture gap: skipping ${lowest.seq - this.nextSeq} bytes (pending=${this.pendingBytes})`);
        this.nextSeq = lowest.seq;
        result = this._drainPending(result);
      } else {
        // Everything buffered is stale — drop it all
        this.pending = [];
        this.pendingBytes = 0;
      }
    }
    return result ? this._deliver(result) : null;
  }
  _deliver(data) {
    // Already decided this is not EUCON — drop silently
    if (this.isEucon === false) return null;

    // Already confirmed EUCON — pass through
    if (this.isEucon === true) return data;

    // Still in probe window — check this segment
    if (hasEuconSignature(data)) {
      this.isEucon = true;
      return data;
    }
    this.bytesDelivered += data.length;
    if (this.bytesDelivered >= EUCON_PROBE_BYTES) {
      // Probe window exhausted with no EUCON signature — discard stream
      this.isEucon = false;
      return null;
    }
    // Still within probe window, undecided — pass through for now so parser
    // gets a chance to find EUCON data in later segments
    return data;
  }
}

// ─── pcap-based tap ───────────────────────────────────────────────────────────

class PcapTap extends EventEmitter {
  // session is pre-created by createTap() so permission errors surface there.
  constructor(portPair, session) {
    super();
    this.portPair = portPair;
    this.parser   = new Parser();
    this.streams  = new Map();
    this._session = session;
    this._stopped = false;
  }

  start() {
    // Wire parser events up to our own emitter so callers can subscribe
    this.parser.on('sessionMagic', m => this.emit('sessionMagic', m));
    this.parser.on('registration', r => this.emit('registration', r));
    this.parser.on('levelTable',   t => this.emit('levelTable', t));
    this.parser.on('stateBlocks',  (b, d) => this.emit('stateBlocks', b, d));
    this.parser.on('messages',     (m, d) => this.emit('messages', m, d));

    this._session.on('packet', (rawPacket) => {
      if (this._stopped) return;
      this._handlePacket(rawPacket);
    });

    this._session.on('complete', () => {
      // stop() sets _stopped before closing, so this won't double-emit
      if (!this._stopped) this.stop();
    });
  }

  _handlePacket(rawPacket) {
    // pcap gives us a raw Buffer; link type is DLT_NULL on macOS lo0.
    // Strip: 4-byte null header + 20-byte IPv4 + variable TCP header.
    const buf = rawPacket.buf || rawPacket;

    // null header (4 bytes), family = 2 for AF_INET
    if (buf.length < 4) return;
    const family = buf.readUInt32LE(0);
    if (family !== 2) return;

    // IPv4
    const ipStart = 4;
    if (buf.length < ipStart + 20) return;
    const ihl      = (buf[ipStart] & 0x0f) * 4;
    const protocol = buf[ipStart + 9];
    if (protocol !== 6) return;

    const srcIp = `${buf[ipStart+12]}.${buf[ipStart+13]}.${buf[ipStart+14]}.${buf[ipStart+15]}`;
    const dstIp = `${buf[ipStart+16]}.${buf[ipStart+17]}.${buf[ipStart+18]}.${buf[ipStart+19]}`;

    const tcpStart = ipStart + ihl;
    if (buf.length < tcpStart + 20) return;
    const srcPort   = buf.readUInt16BE(tcpStart);
    const dstPort   = buf.readUInt16BE(tcpStart + 2);
    const seq       = buf.readUInt32BE(tcpStart + 4);
    const dataOff   = ((buf[tcpStart + 12] >> 4) & 0xf) * 4;
    const payload   = buf.slice(tcpStart + dataOff);

    if (payload.length === 0) return;

    const key        = `${srcIp}:${srcPort}->${dstIp}:${dstPort}`;
    const serverPorts = new Set(this.portPair.serverPorts || [this.portPair.serverPort]);
    const direction   = serverPorts.has(dstPort) ? 'eu→mio' : 'mio→eu';

    if (process.env.MIO_BRIDGE_DEBUG_PACKETS === '1') {
      console.log(`[tap] pkt ${srcPort}→${dstPort} ${direction} len=${payload.length}`);
    }

    if (!this.streams.has(key)) this.streams.set(key, new TcpStream());
    const delivered = this.streams.get(key).push(seq, payload);
    if (delivered) {
      this.parser.feed(delivered, direction);
    }
  }

  stop() {
    if (this._stopped) return;
    this._stopped = true;
    if (this._session) {
      try { this._session.close(); } catch (_) {}
      this._session = null;
    }
    this.emit('end');
  }
}

// ─── FALLBACK: tcpdump child process tap ─────────────────────────────────────
// FALLBACK: Use this if the pcap npm module fails to build (e.g. missing libpcap headers).
// Requires: tcpdump must be installed (pre-installed on macOS).
// Note: tcpdump may require sudo or BPF read permission (sudo chmod +r /dev/bpf*).

class FallbackTcpdumpTap extends EventEmitter {
  constructor(portPair) {
    super();
    this.portPair = portPair;
    this.parser   = new Parser();
    this.streams  = new Map();
    this._proc    = null;
    this._stopped = false;
  }

  start() {
    const { spawn } = require('child_process');
    const filter = 'tcp and host 127.0.0.1';

    // -i lo0: loopback interface
    // -w -: write pcap to stdout
    // -U: unbuffered output
    this._proc = spawn('/usr/sbin/tcpdump', ['-i', 'lo0', '-w', '-', '-U', filter], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this.parser.on('sessionMagic', m => this.emit('sessionMagic', m));
    this.parser.on('registration', r => this.emit('registration', r));
    this.parser.on('levelTable',   t => this.emit('levelTable', t));
    this.parser.on('stateBlocks',  (b, d) => this.emit('stateBlocks', b, d));
    this.parser.on('messages',     (m, d) => this.emit('messages', m, d));

    // Parse the raw pcap stream from tcpdump stdout
    this._feedPcapStream(this._proc.stdout);

    this._proc.on('exit', (code, signal) => {
      if (!this._stopped) this.stop();
    });

    this._proc.stderr.on('data', d => {
      // tcpdump prints status to stderr; filter noise
      const msg = d.toString().trim();
      if (msg && !msg.startsWith('tcpdump: listening on')) {
        console.error(`[tcpdump] ${msg}`);
      }
    });
  }

  _feedPcapStream(readable) {
    // Parse the live pcap byte stream (same format as a .pcap file).
    let buf = Buffer.alloc(0);
    let headerParsed = false;
    let le = true;

    readable.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);

      if (!headerParsed && buf.length >= 24) {
        const magic = buf.readUInt32LE(0);
        le = (magic === 0xa1b2c3d4 || magic === 0xa1b23c4d);
        headerParsed = true;
        buf = buf.slice(24);
      }

      if (!headerParsed) return;

      const r32 = le ? (o) => buf.readUInt32LE(o) : (o) => buf.readUInt32BE(o);

      while (buf.length >= 16) {
        const inclLen = r32(8);
        if (buf.length < 16 + inclLen) break;

        const pktData = buf.slice(16, 16 + inclLen);
        buf = buf.slice(16 + inclLen);

        // DLT_NULL on lo0
        this._handlePacket(pktData);
      }
    });
  }

  _handlePacket(buf) {
    // Same logic as PcapTap._handlePacket
    if (buf.length < 4) return;
    const family = buf.readUInt32LE(0);
    if (family !== 2) return;

    const ipStart = 4;
    if (buf.length < ipStart + 20) return;
    const ihl      = (buf[ipStart] & 0x0f) * 4;
    const protocol = buf[ipStart + 9];
    if (protocol !== 6) return;

    const srcIp = `${buf[ipStart+12]}.${buf[ipStart+13]}.${buf[ipStart+14]}.${buf[ipStart+15]}`;
    const dstIp = `${buf[ipStart+16]}.${buf[ipStart+17]}.${buf[ipStart+18]}.${buf[ipStart+19]}`;

    const tcpStart = ipStart + ihl;
    if (buf.length < tcpStart + 20) return;
    const srcPort = buf.readUInt16BE(tcpStart);
    const dstPort = buf.readUInt16BE(tcpStart + 2);
    const seq     = buf.readUInt32BE(tcpStart + 4);
    const dataOff = ((buf[tcpStart + 12] >> 4) & 0xf) * 4;
    const payload = buf.slice(tcpStart + dataOff);

    if (payload.length === 0) return;

    const key        = `${srcIp}:${srcPort}->${dstIp}:${dstPort}`;
    const serverPorts = new Set(this.portPair.serverPorts || [this.portPair.serverPort]);
    const direction   = serverPorts.has(dstPort) ? 'eu→mio' : 'mio→eu';

    if (process.env.MIO_BRIDGE_DEBUG_PACKETS === '1') {
      console.log(`[tap] pkt ${srcPort}→${dstPort} ${direction} len=${payload.length}`);
    }

    if (!this.streams.has(key)) this.streams.set(key, new TcpStream());
    const delivered = this.streams.get(key).push(seq, payload);
    if (delivered) {
      this.parser.feed(delivered, direction);
    }
  }

  stop() {
    if (this._stopped) return;
    this._stopped = true;
    if (this._proc) {
      try { this._proc.kill('SIGTERM'); } catch (_) {}
      this._proc = null;
    }
    this.emit('end');
  }
}

// Factory: tries pcap first by actually opening the session (the only reliable
// way to test BPF access — macOS allocates devices in sequence so a cheap probe
// on bpf0 succeeds while bpf5 is root-only). Falls back to tcpdump permanently
// once we know pcap won't work.
let _useTcpdump = false;

function createTap(portPair) {
  if (_useTcpdump) {
    return new FallbackTcpdumpTap(portPair);
  }

  // Capture ALL TCP on loopback. The EUCON registration burst arrives on a fresh
  // connection whenever EuControl restarts — that new connection uses port numbers
  // we can't know ahead of time. Filtering on specific ports misses it.
  // The parser ignores non-EUCON data (wrong magic / class), so extra traffic is fine.
  const filter = 'tcp and host 127.0.0.1';

  try {
    const pcap    = require('pcap');
    const session = pcap.createSession('lo0', { filter });
    return new PcapTap(portPair, session);
  } catch (e) {
    _useTcpdump = true;
    console.warn(`[tap] pcap unavailable (${e.message.split('\n')[0]}) — switching to tcpdump permanently.`);
    return new FallbackTcpdumpTap(portPair);
  }
}

module.exports = { createTap, PcapTap, FallbackTcpdumpTap };
