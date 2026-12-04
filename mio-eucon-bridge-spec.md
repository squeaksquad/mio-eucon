# MIO Monitor Controller → Stream Deck+ Bridge Daemon

## Project Goal

Build a Node.js bridge daemon that passively reads the EUCON protocol between MIOConsole3d and EuControl on macOS, exposing monitor controller state (source selection, output selection, level, mute, dim) over a local WebSocket for a Stream Deck+ plugin to consume. The daemon must be config-resilient: it discovers its parameter map at startup from MIOConsole3d's own registration messages rather than hardcoding anything.

---

## Architecture

```
MIOConsole3d ←→ EuControl (TCP, localhost)
       ↑
   [passive TCP tap — read-only]
       ↓
  bridge-daemon (Node.js)
  - self-discovery parser on connect
  - state machine tracking all params
  - WebSocket server (ws://localhost:57432)
       ↓
  Stream Deck+ plugin (Node.js, SD SDK)
  - connects to bridge WS
  - renders source/output buttons + level encoder
```

The daemon **never writes** to the MIO↔EuControl socket. It is a passive listener only.

---

## Protocol Facts (Reverse Engineered)

### TCP Channel

The relevant TCP connection is between MIOConsole3d and EuControl on **localhost**. Ports are ephemeral and change each session. The daemon must discover them by watching `lsof` or by sniffing all localhost TCP traffic and identifying the channel by its magic bytes.

**Channel identification:** Look for packets containing the byte sequence `c4 bd 36 00` at offset 8–11 in the TCP payload. This is the session magic that appears in all state blocks.

### Block Structure

All state data is carried in **136-byte blocks** (132 bytes of content + 4 bytes padding):

```
Offset  Size  Content
0x00    4     0x00000084  (block length marker — identifies block start)
0x04    4     0x00000010  (message type)
0x08    4     0xc4bd3600  (session magic — varies per run, must be detected)
0x0c    4     0x00000000  (reserved)
0x10    4     0x00460003  (message class)
0x14    4     Session/app ID (varies)
0x18    4     PARAM_ID (big-endian 4 bytes, low byte carries the key value)
0x1c    4     Flags
0x20    4     Channel ID
0x24    12    Reserved (zeros)
0x30    4     STATE_VALUE (0x00000000 = off/deselected, 0x00000001 = on/selected)
0x34    4     Padding
```

**Detection**: Scan for `0x00 0x00 0x00 0x84` at every 136-byte boundary to find block starts.

### Source Input Tab Selection

Carried in **1360-byte packets** containing exactly 10 blocks (5 source pairs, each source has 2 identical blocks).

| ParamID    | Display Name | Blocks |
|------------|-------------|--------|
| 0x0779     | Main        | [0,1]  |
| 0x077a     | Main 7.1.4  | [2,3]  |
| 0x083f     | REF         | [4,5]  |
| 0x0bb2     | AVR         | [6,7]  |
| 0x0bb3     | Atmos 2.0   | [8,9]  |

**Selection rule**: The selected source has `block[0x33] == 0x01` in both its blocks. All others are `0x00`. A source change flips exactly 4 bytes: 2 blocks to 0 (deselected), 2 blocks to 1 (newly selected).

> ⚠️ **These param IDs are session-stable but config-dependent.** If the user changes their source configuration, the IDs will shift. The self-discovery parser (see below) must be used to build this map dynamically — do not hardcode it.

### Speaker Output Tab Selection

Carried in **852-byte packets** containing 6 blocks (3 output pairs).

| ParamID    | Display Name   | Blocks |
|------------|---------------|--------|
| 0x0023     | Atmos          | [0,1]  |
| 0x002a     | Atmos Gate     | [2,3]  |
| 0x002c     | 2.1            | [4,5]  |
| (dynamic)  | 2.0 Cal        | [6,7]* |

*2.0 Cal param ID was not directly captured. It must be resolved via self-discovery. The 852-byte output packet may expand as output tabs are added.

Same selection rule as sources: exactly one pair of blocks has `state=1`.

### Monitor Level

Carried in **272-byte packets** (2 blocks).

- `block[0x1b]` = absolute integer step of the level knob
- Integer maps to dB values (the fader position table is in the 16332-byte lookup packet sent on connect — parse this to build a step→dB map)
- Example: `0x18` (24) and `0x19` (25) correspond to adjacent fader detents

### Mute / Dim

Also in 272-byte packets, `block[0x33]`:
- `0x01` = ON (muted / dimmed)
- `0x00` = OFF

Mute and Dim appear in separate 272-byte packets, distinguishable by the packet's context (param IDs in the blocks differ between mute state and dim state based on the registration). Track which 272-byte packets carry which boolean via self-discovery.

---

## Self-Discovery (Critical)

On EuControl connection (or reconnect), MIOConsole3d sends a burst of UTF-16 registration messages. These contain the full parameter map with human-readable names. **The daemon must parse this burst to build its param_id → label mapping** so it works regardless of the user's source/output configuration.

### Registration Message Format

Variable-length packets (typically 200–240 bytes) with this structure:

```
[0x00-0x03]  Total length
[0x04-0x07]  0x00000010 (type)
[0x08-0x0b]  0xc4bd3600 (magic)
[0x10-0x13]  0x003c0003 (class — identifies registration messages)
[0x14-0x17]  Session app ID
[0x18-0x1b]  PARAM_ID (4 bytes BE)
...
[~0x50+]     UTF-16-BE path string: "com.mhlabs.MIOConsole/6179/MC Source/mc_src_0"
             followed by SEQ bytes
             followed by 0x00 0x05 0x00 0x00 0x00 NN (length prefix)
             followed by UTF-16-BE display name (e.g. "Main", "REF", "Atmos 2.0")
```

**Parsing algorithm:**

1. Detect registration packets by presence of class `0x003c0003` at offset `0x10`
2. Extract param ID from `[0x18:0x1c]` as big-endian uint32
3. Find the UTF-16-BE path string (starts with `\x00c\x00o\x00m\x00.\x00m\x00h\x00l`)
4. Decode the path; split on `/` to get the parameter name (last segment)
5. After the SEQ terminator, find `\x00\x05\x00\x00\x00NN` (length prefix) and decode the display name
6. Store: `paramMap[paramId] = { path, displayName, section }`

**Section detection**: The path reveals grouping:
- `MC Source/mc_src_N` → source input tab N
- `Speakers/mc_src_N` → speaker output tab N
- `MC Source` (no `/mc_src_N`) → source parent node
- `Speakers` (no suffix) → output parent node

**Level table**: The 16332-byte packet sent during init contains a full table of level step values → dB strings in ASCII. Parse this to map integer steps to dB display values.

---

## Daemon Implementation Spec

### File structure

```
mio-bridge/
├── package.json
├── src/
│   ├── index.js          # Entry point, startup, reconnect loop
│   ├── discovery.js      # Find the MIO↔EuControl TCP ports via lsof
│   ├── tap.js            # TCP tap (passive listener using net module)
│   ├── parser.js         # Packet parser: blocks, registration, level table
│   ├── state.js          # State machine: tracks current source/output/level/mute/dim
│   └── ws-server.js      # WebSocket server broadcasting state
└── test/
    └── parse-pcap.js     # Offline parser for testing against captured .pcap files
```

### WebSocket Protocol

The daemon broadcasts JSON messages to all connected clients on state changes.

#### Full state snapshot (sent on WS client connect):
```json
{
  "type": "snapshot",
  "state": {
    "source": "Main",
    "output": "Atmos",
    "level": -18.5,
    "levelStep": 24,
    "mute": false,
    "dim": false,
    "sources": ["Main", "Main 7.1.4", "REF", "AVR", "Atmos 2.0"],
    "outputs": ["Atmos", "Atmos Gate", "2.1", "2.0 Cal"]
  }
}
```

#### Incremental update (sent on any change):
```json
{
  "type": "update",
  "field": "source",
  "value": "REF"
}
```

Possible `field` values: `"source"`, `"output"`, `"level"`, `"levelStep"`, `"mute"`, `"dim"`

#### Commands (received from SD+ plugin):
```json
{ "type": "setSource", "value": "REF" }
{ "type": "setOutput", "value": "Atmos Gate" }
{ "type": "setMute", "value": true }
{ "type": "setDim", "value": true }
{ "type": "setLevel", "delta": 1 }
```

> Note: Command **injection** (writing back to the MIO socket) is a stretch goal. The read path is the priority. If injection is implemented, it requires opening a second connection to the EuControl TCP socket and sending correctly-formed blocks.

### Port Discovery (`discovery.js`)

```javascript
// Run: lsof -i -n -P | grep -i mio
// Parse output to find ESTABLISHED TCP connections to 127.0.0.1
// Filter to pairs where both sides are localhost (127.0.0.1)
// Identify the correct pair by sniffing for 0xc4bd3600 magic bytes
// Return: { mioPort, eucontrolPort, sessionMagic }
```

Use `child_process.exec` to run `lsof`. Parse lines matching:
- `MIOConsol` process with `TCP 127.0.0.1:XXXX->127.0.0.1:YYYY (ESTABLISHED)`

### TCP Tap (`tap.js`)

```javascript
// Use Node's net.createServer() or net.Socket to tap
// Option A: Connect as a second client to the EuControl listen port
//           (risky — may interfere with MIO's connection)
// Option B: Use a proxy approach — intercept and forward
// Option C: Use pcap npm package to passively sniff lo0
// RECOMMENDED: Option C (pcap) — truly passive, no interference risk
```

**Recommended approach**: Use the `pcap` npm package to capture on `lo0` with filter `tcp and host 127.0.0.1`. This is the same as `tcpdump` but in-process. Reassemble TCP streams by tracking sequence numbers per connection pair. Filter to the MIO↔EuControl port pair identified by `discovery.js`.

Alternatively, use `sudo tcpdump -i lo0 -w - | [pipe to parser]` as a child process if `pcap` npm module causes issues.

### Parser (`parser.js`)

```javascript
// parsePacket(buffer, portPair) → array of events

// Step 1: Identify packet direction (MIO→EuControl or EuControl→MIO)
// Step 2: Check for registration packet (class 0x003c0003 at offset 0x10)
//         → emit 'registration' event with { paramId, path, displayName }
// Step 3: Check for state block packet (contains 0x00000084 markers)
//         → parse all 136-byte blocks
//         → for each block: { paramId, state }
//         → emit 'stateBlock' events
// Step 4: Check for level table packet (length ~16332, contains dB strings)
//         → parse step→dB lookup table
//         → emit 'levelTable' event

// Block parser:
function parseBlocks(buf) {
  const blocks = [];
  let offset = 0;
  while (offset + 136 <= buf.length) {
    if (buf.readUInt32BE(offset) === 0x00000084) {
      const paramId = buf.readUInt32BE(offset + 0x18);
      const state = buf.readUInt8(offset + 0x33);
      blocks.push({ paramId, state, offset });
    }
    offset += 136;
  }
  return blocks;
}
```

### State Machine (`state.js`)

```javascript
class MIOState {
  constructor() {
    this.paramMap = {};        // paramId → { displayName, section, index }
    this.sourceParams = [];    // ordered list of source paramIds
    this.outputParams = [];    // ordered list of output paramIds
    this.levelTable = {};      // step → dB string
    this.current = {
      source: null,
      output: null,
      levelStep: null,
      mute: false,
      dim: false,
    };
  }

  onRegistration({ paramId, path, displayName }) {
    // Build paramMap from registration messages
    // Detect source vs output from path
    // Maintain ordered sourceParams / outputParams arrays
  }

  onStateBlocks(blocks) {
    // For each block, look up paramId in paramMap
    // If it's a source param and state=1 → update current.source
    // If it's an output param and state=1 → update current.output
    // If it's a level param → update current.levelStep
    // If it's mute/dim → update current.mute / current.dim
    // Emit change events only when value actually changes
  }
}
```

### Reconnect Loop (`index.js`)

```javascript
// 1. Discover ports (retry if MIOConsole3d not running)
// 2. Start TCP tap on discovered ports
// 3. Wait for registration burst (timeout: 10s)
// 4. Start WebSocket server
// 5. On TCP disconnect: tear down, wait 3s, restart from step 1
// 6. On MIOConsole3d quit: same reconnect logic
```

---

## Known Param IDs (Session-Stable Reference)

These were reverse-engineered from the user's specific MIOConsole3d configuration. **They will differ on other systems.** Use self-discovery for production — these are for testing/validation only.

### Source Inputs
| ParamID  | Name        |
|----------|-------------|
| 0x0779   | Main        |
| 0x077a   | Main 7.1.4  |
| 0x083f   | REF         |
| 0x0bb2   | AVR         |
| 0x0bb3   | Atmos 2.0   |

### Speaker Outputs
| ParamID  | Name       |
|----------|------------|
| 0x0023   | Atmos      |
| 0x002a   | Atmos Gate |
| 0x002c   | 2.1        |
| TBD      | 2.0 Cal    |

### Infrastructure Params (from registration)
| ParamID  | Name               |
|----------|--------------------|
| 0x0037   | MC Source (parent) |
| 0x0039   | HPm Source         |
| 0x003c   | ULN Source         |
| 0x002f   | RME UC Source      |
| 0x003e   | Apple Dongle Source|
| 0x0027   | Foldown            |
| 0x0041   | Speakers (parent)  |

---

## Testing Approach

1. **Offline**: Write `test/parse-pcap.js` that replays the captured `.pcap` files through the parser and prints state changes. Validate against known actions.

2. **Live**: Run daemon, open MIOConsole3d, verify WebSocket emits correct events as you manually click sources/outputs and adjust level.

3. **Reconnect**: Kill and restart MIOConsole3d, verify daemon reconnects cleanly within 5 seconds.

---

## macOS Requirements

- Node.js 20+
- `pcap` npm package requires: Xcode CLI tools, libpcap (pre-installed on macOS)
- Daemon must run with `sudo` OR have been granted network capture permissions via:
  ```bash
  sudo chmod +r /dev/bpf*
  ```
  Or use the `tcpdump` child process approach to avoid sudo requirements in production.

- For production deployment: LaunchAgent plist to auto-start on login.

---

## Stream Deck+ Plugin Sketch (separate project)

The SD+ plugin (`com.bryand.mio-monitor`) connects to `ws://localhost:57432` and:

- **Encoder dial (top)**: Monitor level — turn to adjust (send `setLevel` delta), display shows dB value
- **Encoder LCD**: Shows current level as number + source name
- **Buttons row 1**: Source tabs (Main / Main 7.1.4 / REF / AVR / Atmos 2.0) — highlight active
- **Buttons row 2**: Output tabs (Atmos / Atmos Gate / 2.1 / 2.0 Cal) — highlight active  
- **Button**: Mute toggle (red when active)
- **Button**: Dim toggle (orange when active)

The plugin is a separate SD SDK project — build the bridge daemon first.

---

## Open Questions / Decisions

1. **pcap vs tcpdump child process**: `pcap` npm is cleaner but requires build tools. tcpdump pipe is more portable. Recommend trying `pcap` first.

2. **Write-back (command injection)**: Sending commands back to MIOConsole3d requires injecting correctly-formed blocks into the EuControl TCP stream. This is feasible but complex — defer until read path is solid.

3. **Level table**: The 16332-byte init packet contains the full step→dB string table. Parse it to display accurate dB values. Without it, display raw step integer.

4. **Mute vs Dim disambiguation**: Both use 272-byte packets with `block[0x33]`. They are in different packets with different param IDs — confirmed distinguishable once registration map is built.
