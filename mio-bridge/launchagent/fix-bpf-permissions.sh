#!/bin/sh
# Grants the access_bpf group read+write access to BPF capture devices.
# Run by the com.bryand.bpf-permissions LaunchDaemon at boot (as root).
set -eu

GROUP="access_bpf"
USER_NAME="$(stat -f %Su /dev/console 2>/dev/null || true)"

if ! /usr/bin/dscl . -read "/Groups/$GROUP" >/dev/null 2>&1; then
  NEXT_GID="$(/usr/bin/dscl . -list /Groups PrimaryGroupID | /usr/bin/awk '{print $2}' | /usr/bin/sort -n | /usr/bin/tail -1 | /usr/bin/awk '{print $1 + 1}')"
  /usr/bin/dscl . -create "/Groups/$GROUP"
  /usr/bin/dscl . -create "/Groups/$GROUP" PrimaryGroupID "$NEXT_GID"
  /usr/bin/dscl . -create "/Groups/$GROUP" Password '*'
fi

if [ -n "$USER_NAME" ] && [ "$USER_NAME" != "root" ]; then
  /usr/sbin/dseditgroup -o edit -a "$USER_NAME" -t user "$GROUP" >/dev/null 2>&1 || true
fi

chgrp access_bpf /dev/bpf*
chmod g+rw /dev/bpf*
