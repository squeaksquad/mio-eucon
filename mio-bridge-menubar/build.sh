#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="$ROOT/dist/MIO Bridge.app"
CONTENTS="$APP_DIR/Contents"
MACOS="$CONTENTS/MacOS"
RESOURCES="$CONTENTS/Resources"
BRIDGE_DIR="$ROOT/mio-bridge"
GRID_DIR="$ROOT/mio-grid"
BUILD_DIR="$ROOT/.build/menubar"
ICON_PNG="$BUILD_DIR/MIOBridgeIcon.png"
ICONSET="$BUILD_DIR/MIOBridgeIcon.iconset"
MACOS_DEPLOYMENT_TARGET="${MACOS_DEPLOYMENT_TARGET:-13.0}"
SWIFT_TARGET="${SWIFT_TARGET:-arm64-apple-macos${MACOS_DEPLOYMENT_TARGET}}"
SIGN_IDENTITY="${SIGN_IDENTITY:-${DEVELOPER_ID_APPLICATION:-}}"
if [[ -z "$SIGN_IDENTITY" ]]; then
  SIGN_IDENTITY="-"
fi

rm -rf "$APP_DIR"
mkdir -p "$MACOS" "$RESOURCES" "$BUILD_DIR/module-cache"

export CLANG_MODULE_CACHE_PATH="$BUILD_DIR/module-cache"
export MACOSX_DEPLOYMENT_TARGET="$MACOS_DEPLOYMENT_TARGET"
swiftc \
  -target "$SWIFT_TARGET" \
  "$ROOT/mio-bridge-menubar/Sources/main.swift" \
  "$ROOT/mio-bridge-menubar/Sources/VolumeForwarder.swift" \
  -framework AppKit \
  -framework CoreAudio \
  -o "$MACOS/MIO Bridge"

swift "$ROOT/mio-bridge-menubar/Sources/generate_icon.swift" "$ICON_PNG"
rm -rf "$ICONSET"
mkdir -p "$ICONSET"
sips -z 16 16     "$ICON_PNG" --out "$ICONSET/icon_16x16.png" >/dev/null
sips -z 32 32     "$ICON_PNG" --out "$ICONSET/icon_16x16@2x.png" >/dev/null
sips -z 32 32     "$ICON_PNG" --out "$ICONSET/icon_32x32.png" >/dev/null
sips -z 64 64     "$ICON_PNG" --out "$ICONSET/icon_32x32@2x.png" >/dev/null
sips -z 128 128   "$ICON_PNG" --out "$ICONSET/icon_128x128.png" >/dev/null
sips -z 256 256   "$ICON_PNG" --out "$ICONSET/icon_128x128@2x.png" >/dev/null
sips -z 256 256   "$ICON_PNG" --out "$ICONSET/icon_256x256.png" >/dev/null
sips -z 512 512   "$ICON_PNG" --out "$ICONSET/icon_256x256@2x.png" >/dev/null
sips -z 512 512   "$ICON_PNG" --out "$ICONSET/icon_512x512.png" >/dev/null
sips -z 1024 1024 "$ICON_PNG" --out "$ICONSET/icon_512x512@2x.png" >/dev/null
node "$ROOT/mio-bridge-menubar/Sources/make_icns.js" "$ICONSET" "$RESOURCES/MIOBridgeIcon.icns"

# The surface proxy helper is a compiled binary that is not checked in.
if [[ ! -x "$BRIDGE_DIR/surface-proxy-probe/surface-proxy-probe" ]]; then
  (cd "$BRIDGE_DIR/surface-proxy-probe" && sh ./build.sh)
fi
for pkg in "$BRIDGE_DIR" "$GRID_DIR"; do
  if [[ ! -d "$pkg/node_modules" ]]; then
    (cd "$pkg" && npm install)
  fi
done

cp -R "$BRIDGE_DIR" "$RESOURCES/mio-bridge"
rm -rf "$RESOURCES/mio-bridge/cache"
cp -R "$GRID_DIR" "$RESOURCES/mio-grid"

sed "s|__MIO_BRIDGE_DIR__||g" \
  "$ROOT/mio-bridge-menubar/Info.plist.in" \
  > "$CONTENTS/Info.plist"

chmod +x "$MACOS/MIO Bridge"

if command -v codesign >/dev/null 2>&1; then
  sign_args=(--force --sign "$SIGN_IDENTITY")
  if [[ "$SIGN_IDENTITY" != "-" ]]; then
    sign_args+=(--options runtime)
  fi

  codesign "${sign_args[@]}" "$MACOS/MIO Bridge" >/dev/null
  for helper in \
    "$RESOURCES/mio-bridge/surface-proxy-probe/surface-proxy-probe" \
    "$RESOURCES/mio-bridge/sdk-probe/eucon-probe"; do
    if [[ -f "$helper" ]]; then
      codesign "${sign_args[@]}" "$helper" >/dev/null
    fi
  done
  while IFS= read -r native_module; do
    codesign "${sign_args[@]}" "$native_module" >/dev/null
  done < <(find "$RESOURCES" -type f -name '*.node' -print)
  codesign "${sign_args[@]}" "$APP_DIR" >/dev/null
fi

echo "Built: $APP_DIR"
echo "Open it with:"
echo "  open '$APP_DIR'"
