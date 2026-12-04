#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# install.sh — Install the mio-bridge LaunchAgent
#
# Usage: ./launchagent/install.sh [--uninstall]
#
# On first run:
#   1. Resolves absolute paths (bridge dir, node binary)
#   2. Stamps the plist template and copies it to ~/Library/LaunchAgents/
#   3. Creates the log directory
#   4. Loads the agent via launchctl (starts immediately)
#
# To uninstall:
#   ./launchagent/install.sh --uninstall
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

LABEL="com.bryand.mio-bridge"
PLIST_SRC="$(cd "$(dirname "$0")" && pwd)/com.bryand.mio-bridge.plist"
BPF_PLIST_SRC="$(cd "$(dirname "$0")" && pwd)/com.bryand.bpf-permissions.plist"
BPF_SCRIPT_SRC="$(cd "$(dirname "$0")" && pwd)/fix-bpf-permissions.sh"
PLIST_DST="$HOME/Library/LaunchAgents/$LABEL.plist"
BPF_LABEL="com.bryand.bpf-permissions"
BPF_PLIST_DST="/Library/LaunchDaemons/$BPF_LABEL.plist"
BPF_SCRIPT_DST="/Library/PrivilegedHelperTools/fix-bpf-permissions.sh"
LOG_DIR="$HOME/Library/Logs/mio-bridge"
BRIDGE_DIR="$(cd "$(dirname "$0")/.." && pwd)"

run_privileged() {
  local command="$1"
  if [[ -t 0 ]]; then
    sudo /bin/bash -c "$command"
    return
  fi

  if ! command -v osascript >/dev/null 2>&1; then
    echo "ERROR: administrator privileges are required, but no terminal or osascript prompt is available."
    return 1
  fi

  local escaped="$command"
  escaped="${escaped//\\/\\\\}"
  escaped="${escaped//\"/\\\"}"
  /usr/bin/osascript -e "do shell script \"$escaped\" with administrator privileges"
}

quote_arg() {
  printf '%q' "$1"
}

# ── Uninstall ─────────────────────────────────────────────────────────────────
if [[ "${1:-}" == "--uninstall" ]]; then
  echo "Unloading $LABEL..."
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  launchctl unload "$PLIST_DST" 2>/dev/null || true
  rm -f "$PLIST_DST"
  if [[ -f "$BPF_PLIST_DST" ]]; then
    run_privileged "$(
      printf '/bin/launchctl bootout %s 2>/dev/null || true; /bin/rm -f %s %s' \
        "$(quote_arg "system/$BPF_LABEL")" \
        "$(quote_arg "$BPF_PLIST_DST")" \
        "$(quote_arg "$BPF_SCRIPT_DST")"
    )"
  fi
  echo "Removed $PLIST_DST"
  echo "Log files left in $LOG_DIR (remove manually if desired)."
  exit 0
fi

# ── Detect node binary ────────────────────────────────────────────────────────
NODE_BIN="$(command -v node 2>/dev/null || true)"
if [[ -z "$NODE_BIN" ]]; then
  for candidate in \
    /opt/homebrew/bin/node \
    /usr/local/bin/node \
    /usr/bin/node \
    "$HOME/.nvm/current/bin/node" \
    "$HOME/.volta/bin/node" \
    "$HOME/.asdf/shims/node"; do
    if [[ -x "$candidate" ]]; then
      NODE_BIN="$candidate"
      break
    fi
  done
fi
if [[ -z "$NODE_BIN" ]]; then
  echo "ERROR: node not found. Install Node.js 20+ and re-run."
  echo "Checked PATH plus /opt/homebrew/bin/node and /usr/local/bin/node."
  exit 1
fi
NODE_VERSION="$("$NODE_BIN" --version)"
echo "Using node: $NODE_BIN ($NODE_VERSION)"

# ── Stamp plist ───────────────────────────────────────────────────────────────
mkdir -p "$LOG_DIR"
mkdir -p "$HOME/Library/LaunchAgents"

sed \
  -e "s|__MIO_BRIDGE_DIR__|$BRIDGE_DIR|g" \
  -e "s|__HOME__|$HOME|g" \
  -e "s|/usr/local/bin/node|$NODE_BIN|g" \
  "$PLIST_SRC" > "$PLIST_DST"

echo "Installed plist → $PLIST_DST"

# ── npm install if node_modules missing ──────────────────────────────────────
if [[ ! -d "$BRIDGE_DIR/node_modules" ]]; then
  echo "Running npm install in $BRIDGE_DIR..."
  (cd "$BRIDGE_DIR" && npm install)
fi

# ── Install privileged BPF permissions helper ────────────────────────────────
if [[ -f "$BPF_PLIST_SRC" && -f "$BPF_SCRIPT_SRC" ]]; then
  echo "Installing BPF permissions helper (may ask for your password)..."
  run_privileged "$(
    printf '/bin/mkdir -p /Library/PrivilegedHelperTools /Library/LaunchDaemons; /bin/cp %s %s; /usr/sbin/chown root:wheel %s; /bin/chmod 755 %s; /bin/cp %s %s; /usr/sbin/chown root:wheel %s; /bin/chmod 644 %s; /bin/launchctl bootout %s 2>/dev/null || true; /bin/launchctl bootstrap system %s 2>/dev/null || true; /bin/launchctl kickstart -k %s 2>/dev/null || true' \
      "$(quote_arg "$BPF_SCRIPT_SRC")" \
      "$(quote_arg "$BPF_SCRIPT_DST")" \
      "$(quote_arg "$BPF_SCRIPT_DST")" \
      "$(quote_arg "$BPF_SCRIPT_DST")" \
      "$(quote_arg "$BPF_PLIST_SRC")" \
      "$(quote_arg "$BPF_PLIST_DST")" \
      "$(quote_arg "$BPF_PLIST_DST")" \
      "$(quote_arg "$BPF_PLIST_DST")" \
      "$(quote_arg "system/$BPF_LABEL")" \
      "$(quote_arg "$BPF_PLIST_DST")" \
      "$(quote_arg "system/$BPF_LABEL")"
  )"
fi

# ── Load LaunchAgent ──────────────────────────────────────────────────────────
# Unload first in case it was already loaded (e.g. re-install).
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl unload "$PLIST_DST" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST_DST"
launchctl enable "gui/$(id -u)/$LABEL"
launchctl kickstart -k "gui/$(id -u)/$LABEL"

echo ""
echo "mio-bridge LaunchAgent installed and started."
echo "Logs: $LOG_DIR/stdout.log  /  stderr.log"
echo "To stop:    launchctl bootout gui/$(id -u)/$LABEL"
echo "To restart: launchctl kickstart -k gui/$(id -u)/$LABEL"
echo "To remove:  ./launchagent/install.sh --uninstall"
