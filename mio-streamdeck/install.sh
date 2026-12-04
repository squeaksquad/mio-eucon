#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# install.sh — Install the mio-monitor Stream Deck plugin
#
# Usage:
#   ./install.sh             # install / reinstall
#   ./install.sh --uninstall # remove
#
# The plugin is installed by symlinking the .sdPlugin bundle into:
#   ~/Library/Application Support/com.elgato.StreamDeck/Plugins/
#
# Stream Deck auto-detects new plugins on startup.  If the app is already
# running you'll need to quit and relaunch it once.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

PLUGIN_ID="com.bryand.mio-monitor"
PLUGIN_DIR="$(cd "$(dirname "$0")" && pwd)/${PLUGIN_ID}.sdPlugin"
PLUGINS_DIR="$HOME/Library/Application Support/com.elgato.StreamDeck/Plugins"
LINK_PATH="$PLUGINS_DIR/$PLUGIN_ID.sdPlugin"

# ── Uninstall ─────────────────────────────────────────────────────────────────
if [[ "${1:-}" == "--uninstall" ]]; then
  echo "Removing $LINK_PATH..."
  rm -rf "$LINK_PATH"
  echo "Done. Relaunch the Stream Deck app to complete removal."
  exit 0
fi

# ── Check Stream Deck is installed ────────────────────────────────────────────
if [[ ! -d "$PLUGINS_DIR" ]]; then
  echo "ERROR: Stream Deck plugins folder not found at:"
  echo "  $PLUGINS_DIR"
  echo "Make sure the Elgato Stream Deck app is installed."
  exit 1
fi

# ── Check node ────────────────────────────────────────────────────────────────
NODE_BIN="$(command -v node 2>/dev/null || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "ERROR: node not found in PATH. Install Node.js 20+ and re-run."
  exit 1
fi
echo "Using node: $NODE_BIN ($("$NODE_BIN" --version))"

# ── npm install ───────────────────────────────────────────────────────────────
if [[ ! -d "$PLUGIN_DIR/node_modules" ]]; then
  echo "Running npm install in $PLUGIN_DIR..."
  (cd "$PLUGIN_DIR" && npm install)
fi

# ── Symlink into Plugins folder ───────────────────────────────────────────────
# Remove stale link/copy if present
rm -rf "$LINK_PATH"
ln -s "$PLUGIN_DIR" "$LINK_PATH"
echo "Symlinked → $LINK_PATH"

# ── Done ──────────────────────────────────────────────────────────────────────
echo ""
echo "mio-monitor plugin installed."
echo ""
echo "Next steps:"
echo "  1. Quit and relaunch the Stream Deck app (or it picks up new plugins on next launch)."
echo "  2. Make sure mio-bridge is running:  cd ../mio-bridge && npm start"
echo "     (or use the LaunchAgent: ./mio-bridge/launchagent/install.sh)"
echo "  3. In the Stream Deck app, find 'MIO Monitor' in the actions panel."
echo "     - Drag 'Source / Output' onto any of the 8 key buttons."
echo "     - Drag 'Level / Mute' onto a dial."
echo "     - Click each button to open its property inspector and assign a source or output."
echo ""
echo "To uninstall: ./install.sh --uninstall"
