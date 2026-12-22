# MIO EUCON Bridge

Control the monitor controller in Metric Halo's MIOConsole3d from an Elgato
Stream Deck+ and an Intech Grid VSN1R: source and output selection, level,
mute, dim and mono, with live feedback on both devices.

MIOConsole3d exposes its monitor controller to Avid's EuControl over EUCON.
This project sits next to that connection on the same Mac, reads the monitor
state from it, and republishes it over a local WebSocket that the Stream Deck
plugin and the Grid bridge consume.

This is an unofficial hobby project. It is not affiliated with or endorsed by
Metric Halo, Avid, Elgato or Intech Studio, and it depends on undocumented
behaviour that can change with any update of those products.

## Requirements

- macOS 13 or later on Apple silicon
- MIOConsole3d and EuControl installed and working on the same Mac
- Node.js 20 or later
- Xcode command line tools (to build the menu bar app and the helper)
- Optional: Stream Deck+ with the Stream Deck app, Intech Grid VSN1R with
  Grid Editor

## What is in here

| Path | What it is |
| --- | --- |
| `mio-bridge/` | Node.js daemon. Tracks monitor state from the EUCON traffic, sends source/output/mute/dim commands, serves `ws://localhost:57432`. |
| `mio-bridge/surface-proxy-probe/` | Small Objective-C++ helper the daemon uses to appear to EuControl as a control surface. |
| `mio-grid/` | Node.js bridge between the WebSocket and the Grid VSN1R over MIDI, plus the VSN1R profile (`vsn1r-grid-config.json`) and its Lua sources. |
| `mio-streamdeck/` | Stream Deck plugin (`com.bryand.mio-monitor`). |
| `mio-bridge-menubar/` | Swift/AppKit menu bar app that installs and supervises the two daemons as launchd agents. |
| `release-templates/` | End-user README and helper scripts that go into the release DMG. |
| `*.md` in the root | Protocol notes and design write-ups. |

## How level control works

Monitor level does not go through EUCON. The Grid bridge publishes a virtual
MIDI source named **MIO Bridge**, and MIOConsole3d's own External Controller
Mapping applies the gain directly:

- Mapping: `Monitor > MC > Gain`, port `MIO Bridge`, channel 1, CC 40, mode
  Set, Min -97, Max 30. That range makes one CC step exactly 1.00 dB.
- The VSN1R knob sends absolute CC 40 on channel 1; the bridge forwards it to
  the virtual port. Stream Deck dial turns are converted to the same CC.
- The Grid bridge must be running for any level control, but a Grid does not
  have to be attached. It connects to one when it is plugged in.
- The bridge sends the actual gain back to the knob on CC 82 so the knob stays
  in sync when the level is changed elsewhere.
- The macOS volume keys and volume slider work too. The MHLink audio driver
  shows the monitor level as the device volume but does not apply a volume set
  from macOS, so the menu bar app watches the device volume and turns each
  macOS change into a 1 dB step in that direction (2 or 3 dB from the menu),
  whatever size macOS asked for. A key press would otherwise be 5 dB.

## Grid key assignment

By default the four VSN1R source keys select the first four Monitor Controller
sources and the three output keys the first three outputs, in console order.
MIOConsole3d adds new sources at the end of its list, so the menu bar app has
two menus for putting a different one on a key:

- **Grid Source Keys** and **Grid Output Keys** show each key with the
  console's current source or output names and a checkmark on the one
  assigned. Picking one that is already on another key swaps the two.
  **Reset to Console Order** restores the default.
- A change applies within about a second, without restarting the Grid bridge.
  The bridge sends names and the active selection to the VSN1R in key order,
  so the LCD labels and key LEDs follow without a Grid profile change.
- Any source can go on a source key. Only the first three console outputs can
  go on an output key, because the bridge can only command those three output
  slots over EUCON.
- Assignments are stored by name in
  `~/Library/Application Support/MIO Bridge/grid-keys.json`, for example
  `{ "sourceKeys": ["Main", "7.1.4", "REF", "AVR"] }`. An entry can also be a
  0-based console index. A missing or unknown entry, such as a source that was
  renamed in MIOConsole3d, leaves that key on its default.

`release-templates/README.html` has the full end-user setup, including the
Grid Editor steps.

## Build

```sh
cd mio-streamdeck/com.bryand.mio-monitor.sdPlugin && npm install && cd -
./build-release.sh
```

This builds `dist/MIO Bridge.app` and a release folder, zip and DMG under
`release/`. Node dependencies for the two daemons and the helper binary are
built on first run if they are missing.

To sign and notarize, set a Developer ID identity and a `notarytool` keychain
profile:

```sh
DEVELOPER_ID_APPLICATION="<identity hash>" NOTARY_PROFILE="<profile>" ./build-release.sh
```

Without those the app is ad-hoc signed, which is fine for local use.

## Run from source

```sh
cd mio-bridge && npm install && MIO_NATIVE_LEVEL=1 npm start
cd mio-grid && npm install && MIO_GRID_ECHO_GAIN=1 npm start
./mio-streamdeck/install.sh
```

The daemon needs permission to capture loopback traffic; see
`mio-bridge/launchagent/` for the scripts the menu bar app uses to set that
up.

## License

MIT. See [LICENSE](LICENSE).
