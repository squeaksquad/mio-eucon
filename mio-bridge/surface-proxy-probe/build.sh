#!/bin/sh
set -eu

OUT="${1:-./surface-proxy-probe}"
MACOS_DEPLOYMENT_TARGET="${MACOS_DEPLOYMENT_TARGET:-13.0}"

MACOSX_DEPLOYMENT_TARGET="$MACOS_DEPLOYMENT_TARGET" clang++ -std=c++17 -fobjc-arc \
  -mmacosx-version-min="$MACOS_DEPLOYMENT_TARGET" \
  -o "$OUT" \
  ./proxy-probe.mm \
  -framework Foundation
