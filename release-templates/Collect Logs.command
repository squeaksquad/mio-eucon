#!/bin/zsh
set -euo pipefail

STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="$HOME/Desktop/mio-bridge-logs-$STAMP"
ZIP="$OUT.zip"

mkdir -p "$OUT"

echo "Collecting MIO Bridge logs..."

if [[ -d "$HOME/Library/Logs/mio-bridge" ]]; then
  cp -R "$HOME/Library/Logs/mio-bridge" "$OUT/"
fi

if [[ -d "$HOME/Library/Application Support/com.elgato.StreamDeck/Plugins/com.bryand.mio-monitor.sdPlugin" ]]; then
  /bin/ls -la "$HOME/Library/Application Support/com.elgato.StreamDeck/Plugins/com.bryand.mio-monitor.sdPlugin" > "$OUT/streamdeck-plugin-listing.txt" 2>&1 || true
fi

/bin/launchctl print "gui/$(id -u)/com.bryand.mio-bridge" > "$OUT/launchctl-mio-bridge.txt" 2>&1 || true
/bin/ps aux | /usr/bin/grep -E 'mio-bridge|MIO Bridge|StreamDeck|MIOConsole|EuControl' | /usr/bin/grep -v grep > "$OUT/processes.txt" 2>&1 || true
/usr/sbin/lsof -i TCP -n -P > "$OUT/lsof-tcp.txt" 2>&1 || true

cd "$HOME/Desktop"
/usr/bin/zip -qry "$ZIP" "$(basename "$OUT")"
rm -rf "$OUT"

echo ""
echo "Created:"
echo "  $ZIP"
echo ""
echo "Send this zip when asking for help."
echo ""
read -r "?Press Return to close this window."
