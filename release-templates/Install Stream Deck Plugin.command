#!/bin/zsh
set -euo pipefail

cd "$(dirname "$0")"

PLUGIN_SRC="$PWD/com.bryand.mio-monitor.sdPlugin"
PLUGIN_DST="$HOME/Library/Application Support/com.elgato.StreamDeck/Plugins/com.bryand.mio-monitor.sdPlugin"
PLUGINS_DIR="$(dirname "$PLUGIN_DST")"

echo "Installing MIO Monitor Stream Deck plugin..."

if [[ ! -d "$PLUGIN_SRC" ]]; then
  echo "ERROR: Plugin folder missing:"
  echo "  $PLUGIN_SRC"
  exit 1
fi

mkdir -p "$PLUGINS_DIR"
rm -rf "$PLUGIN_DST"
cp -R "$PLUGIN_SRC" "$PLUGIN_DST"

echo ""
echo "Installed:"
echo "  $PLUGIN_DST"
echo ""
echo "Restarting Stream Deck..."
/usr/bin/osascript -e 'tell application "Stream Deck" to quit' 2>/dev/null || true
sleep 2
/usr/bin/open -a "Stream Deck" 2>/dev/null || true

echo ""
echo "Done. You should see MIO Monitor in the Stream Deck actions list."
echo ""
read -r "?Press Return to close this window."
