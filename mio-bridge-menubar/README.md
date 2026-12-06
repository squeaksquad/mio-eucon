# MIO Bridge Menu Bar

Small native macOS menu-bar app for controlling the existing `mio-bridge`
LaunchAgent.

## Build

```sh
./mio-bridge-menubar/build.sh
```

The app is written in Swift/AppKit and has no npm or Electron dependency.

## Run

```sh
open "./dist/MIO Bridge.app"
```

The menu bar item is labelled `MIO`. It can:

- start, stop, and restart the `com.bryand.mio-bridge` LaunchAgent
- install/reinstall the LaunchAgent using `mio-bridge/launchagent/install.sh`
- open the log folder
- open `stdout.log` or `stderr.log`
- tail both logs in Terminal
- assign which source or output each VSN1R key selects (**Grid Source Keys**,
  **Grid Output Keys**)

Quitting the menu app does not stop the bridge.
