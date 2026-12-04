'use strict';
const EventEmitter = require('events');
const fs           = require('fs');
const path         = require('path');
let   _dumpCount   = 0;
const DUMP_DIR     = path.join(require('os').homedir(), 'Library', 'Logs', 'mio-bridge');
const DUMP_LIMIT    = parseInt(process.env.MIO_BRIDGE_DUMP_LIMIT || '80', 10);
const DEBUG_PARSER  = process.env.MIO_BRIDGE_DEBUG_PARSER === '1';

// ─── constants ────────────────────────────────────────────────────────────────

const BLOCK_SIZE         = 136;
const BLOCK_MARKER       = 0x00000084;  // content-length marker that starts every state block
const MSG_TYPE_NORMAL    = 0x00000010;
const CLASS_REGISTRATION = 0x003c0003;
const CLASS_STATE        = 0x00460003;
const MAX_TRACE_MSG_LEN  = 1024 * 1024;

// Minimum size for a registration packet we'll attempt to parse
const MIN_REG_LEN = 0x58; // header (0x50) + at least 8 bytes of path

// Fixed offsets within a CLASS_REGISTRATION packet (verified against live pcap):
//   +0x48  00 00 00 0e  (sentinel / sub-type)
//   +0x4c  path byte-length (uint32 BE)
//   +0x50  UTF-16-BE path bytes (pathLen bytes)
//   +0x50+pathLen  SEQ markers, then optional display-name section
const REG_PATH_LEN_OFFSET  = 0x4c;
const REG_PATH_DATA_OFFSET = 0x50;

// ─── helpers ─────────────────────────────────────────────────────────────────

function decodeUtf16BE(buf, start, end) {
  if (end <= start || (end - start) % 2 !== 0) return '';
  const tmp = Buffer.allocUnsafe(end - start);
  for (let i = 0; i < end - start; i += 2) {
    tmp[i]     = buf[start + i + 1];
    tmp[i + 1] = buf[start + i];
  }
  return tmp.toString('utf16le');
}

function containsStateBlock(buf) {
  for (let i = 0; i <= buf.length - 20; i++) {
    const totalLen = buf.readUInt32BE(i);
    if (totalLen < 0x40 || totalLen > 0x200) continue;
    if (buf.readUInt32BE(i + 0x04) !== MSG_TYPE_NORMAL) continue;
    if (buf.readUInt32BE(i + 0x10) !== CLASS_STATE) continue;
    return true;
  }
  return false;
}

// ─── Parser ──────────────────────────────────────────────────────────────────

class Parser extends EventEmitter {
  constructor() {
    super();
    this.sessionMagic = null; // detected on first registration or state packet
    this.descriptorRegistrations = new Set();
  }

  // Feed a reassembled TCP payload buffer.
  // direction: 'mio→eu' | 'eu→mio' | 'unknown'
  feed(buf, direction = 'unknown') {
    // Scan for BLOCK_MARKER anywhere in buffer
    let blockAt = -1;
    for (let i = 0; i <= buf.length - 4; i++) {
      if (buf.readUInt32BE(i) === BLOCK_MARKER) { blockAt = i; break; }
    }
    // Scan for any msgType=0x10 hit
    let type10At = -1;
    for (let i = 0; i <= buf.length - 8; i++) {
      if (buf.readUInt32BE(i) === 0x00000010) { type10At = i; break; }
    }
    // Only log feeds that contain something interesting (blockMarker or type10 hit)
    if (DEBUG_PARSER && (blockAt !== -1 || type10At !== -1)) {
      console.log(`[parser] feed ${buf.length} bytes dir=${direction} blockMarker=${blockAt} type10=${type10At} first32=${buf.slice(0,32).toString('hex')}`);
    }
    // Dump state-bearing buffers for offline analysis. Avoid descriptor/key-command
    // noise here; those can be captured separately if needed.
    if (_dumpCount < DUMP_LIMIT && containsStateBlock(buf)) {
      const fname = path.join(DUMP_DIR, `eucon-buf-${String(_dumpCount).padStart(2,'0')}-${direction.replace('→','-')}-${buf.length}.bin`);
      try { fs.writeFileSync(fname, buf); } catch(_) {}
      _dumpCount++;
    }
    if (buf.length < 16) return;

    this._scanMessages(buf, direction);

    // ── Registration packets ─────────────────────────────────────────────────
    // Scan the buffer for registration messages (variable length, may be multiple
    // concatenated). Each starts with a 4-byte length, type 0x10, then class 0x003c0003.
    this._scanRegistrations(buf);

    // ── State block packets ──────────────────────────────────────────────────
    // May be present in any packet that contains 136-byte blocks.
    const blocks = this._parseBlocks(buf);
    if (blocks.length > 0) {
      this.emit('stateBlocks', blocks, direction);
    }
  }

  // ── Registration parsing ───────────────────────────────────────────────────

  _scanRegistrations(buf) {
    // Walk through buffer looking for packets with CLASS_REGISTRATION at offset 0x10.
    // The total-length field at offset 0 tells us how far to advance.
    let offset = 0;
    let scanHits = 0;
    while (offset + MIN_REG_LEN <= buf.length) {
      const totalLen = buf.readUInt32BE(offset);
      const msgType  = buf.readUInt32BE(offset + 0x04);
      const msgClass = buf.readUInt32BE(offset + 0x10);

      // Log first few hits per class to identify what's in the data
      if (DEBUG_PARSER && msgType === MSG_TYPE_NORMAL && scanHits++ < 3) {
        console.log(`[parser] type10 hit at +${offset}: totalLen=0x${totalLen.toString(16)} class=0x${msgClass.toString(16).padStart(8,'0')}`);
      }

      if (msgType === MSG_TYPE_NORMAL && msgClass === CLASS_REGISTRATION) {
        // Update session magic opportunistically
        if (!this.sessionMagic) {
          const magic = buf.readUInt32BE(offset + 0x08);
          if (magic !== 0 && magic !== 0xffffffff) {
            this.sessionMagic = magic;
            this.emit('sessionMagic', magic);
          }
        }
        const end = offset + totalLen + 4; // 4-byte length field not counted in value
        const slice = buf.slice(offset, Math.min(end, buf.length));
        this._parseRegistrationPacket(slice);
        // Advance past this packet; ensure forward progress
        const advance = totalLen > 0 ? totalLen + 4 : 1;
        offset += advance;
      } else {
        offset++;
      }
    }
  }

  _scanMessages(buf, direction) {
    const messages = [];
    let offset = 0;
    while (offset + 20 <= buf.length) {
      const totalLen = buf.readUInt32BE(offset);
      const msgType = buf.readUInt32BE(offset + 0x04);
      const magic = buf.readUInt32BE(offset + 0x08);
      const msgClass = buf.readUInt32BE(offset + 0x10);

      const plausibleLen = totalLen >= 0x10 && totalLen <= MAX_TRACE_MSG_LEN;
      const plausibleClass = (msgClass & 0xffff) === 0x0003;
      if (msgType === MSG_TYPE_NORMAL && plausibleLen && plausibleClass) {
        const end = Math.min(buf.length, offset + totalLen + 4);
        const slice = buf.slice(offset, end);
        messages.push({
          offset,
          totalLen,
          msgType,
          magic,
          msgClass,
          previewHex: slice.slice(0, 256).toString('hex'),
          previewText: printableText(slice.slice(0, 512)),
        });
        offset += Math.max(totalLen + 4, 1);
        continue;
      }
      offset++;
    }

    if (messages.length) {
      this.emit('messages', messages, direction);
    }
  }

  _parseRegistrationPacket(buf) {
    if (buf.length < MIN_REG_LEN) return;

    const paramId = buf.readUInt32BE(0x18);

    // Path is length-prefixed (verified against live pcap):
    //   +0x4c: path byte-length (uint32 BE)
    //   +0x50: UTF-16-BE path bytes (no null terminator — length is exact)
    const pathLen = buf.readUInt32BE(REG_PATH_LEN_OFFSET);
    if (pathLen < 4 || pathLen > 512 || REG_PATH_DATA_OFFSET + pathLen > buf.length) return;

    const path = decodeUtf16BE(buf, REG_PATH_DATA_OFFSET, REG_PATH_DATA_OFFSET + pathLen);
    if (!path) return;

    // After path, search for display-name length marker:
    //   00 05 00 00 00 NN  (where NN = character count of display name)
    let displayName = null;
    const afterPath = REG_PATH_DATA_OFFSET + pathLen;
    for (let s = afterPath; s + 5 < buf.length; s++) {
      if (
        buf[s]     === 0x00 &&
        buf[s + 1] === 0x05 &&
        buf[s + 2] === 0x00 &&
        buf[s + 3] === 0x00 &&
        buf[s + 4] === 0x00
      ) {
        const nameCharCount = buf[s + 5];
        if (nameCharCount > 0 && nameCharCount < 100) {
          const nameStart = s + 6;
          const nameEnd   = nameStart + nameCharCount * 2;
          if (nameEnd <= buf.length) {
            displayName = decodeUtf16BE(buf, nameStart, nameEnd);
          }
        }
        break;
      }
    }

    this.emit('registration', { paramId, path, displayName });
  }

  _hashParamId(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    // Keep synthetic descriptor IDs out of the observed low EUCON range.
    return 0x70000000 | (h & 0x0fffffff);
  }

  // ── Block parsing ─────────────────────────────────────────────────────────

  // Byte-by-byte scan for framed state messages.
  // Early captures suggested a fixed 136-byte block (`totalLen=0x84`), but live
  // output changes also emit valid `0x86`, `0x88`, and `0x8a` state messages
  // carrying speaker labels/metadata. Parse by the framed length instead.
  // Returns array of parsed block objects.
  _parseBlocks(buf) {
    const blocks = [];
    for (let i = 0; i <= buf.length - 20; i++) {
      const totalLen = buf.readUInt32BE(i);
      if (totalLen < 0x40 || totalLen > 0x200) continue;
      if (buf.readUInt32BE(i + 0x04) !== MSG_TYPE_NORMAL) continue;

      const end = i + totalLen + 4;
      if (end > buf.length) continue;

      const magic = buf.readUInt32BE(i + 0x08);
      if (magic === 0 || magic === 0xffffffff) continue;
      if (this.sessionMagic && magic !== this.sessionMagic) continue;
      const msgClass = buf.readUInt32BE(i + 0x10);
      if (msgClass !== CLASS_STATE) continue;
      // Detect session magic from first valid block
      if (!this.sessionMagic) {
        this.sessionMagic = magic;
        this.emit('sessionMagic', magic);
      }

      // paramId at +0x18 — full 4 bytes.
      // For source/output selection: fullParamId equals the registered param ID directly.
      // For level: the LOW BYTE of paramId (+0x1b) carries the step value;
      //   high 3 bytes (paramId >> 8) identify the level parameter family.
      const paramId   = buf.readUInt32BE(i + 0x18);
      const stateVal  = buf.readUInt8(i + 0x33); // 0x00 or 0x01 for bool params
      const levelStep = buf.readUInt8(i + 0x1b); // low byte of paramId (level params)
      const words = [];
      for (let off = 0x18; i + off + 4 <= end; off += 4) {
        words.push(buf.readUInt32BE(i + off));
      }

      blocks.push({
        blockOffset: i,
        totalLen,
        msgClass,
        paramId,
        stateVal,
        levelStep,
        words,
        // Convenience: the high-3-byte family ID used to match registered level params
        paramFamily: paramId >>> 8,
      });
      i = end - 1;
    }
    return blocks;
  }

  // ── Level table parsing ───────────────────────────────────────────────────
  // TODO: level table parsing — the actual table lives in class 0x006a0003 large
  // packets (first packet of stream 52520→52663 in pcap, ~71KB). Format not yet
  // reverse-engineered. Disabled until decoded.
}

function printableText(buf) {
  return buf
    .toString('latin1')
    .replace(/[^\x20-\x7e]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

module.exports = { Parser, BLOCK_SIZE, BLOCK_MARKER, CLASS_REGISTRATION, CLASS_STATE };
