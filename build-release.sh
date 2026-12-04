#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
RELEASE_DIR="$ROOT/release/MIO-EUCON-Bridge"
ZIP_PATH="$ROOT/release/MIO-EUCON-Bridge.zip"
DMG_STAGING="$ROOT/release/dmg-staging"
DMG_PATH="$ROOT/release/MIO-EUCON-Bridge.dmg"
SIGN_IDENTITY="${SIGN_IDENTITY:-${DEVELOPER_ID_APPLICATION:-}}"
NOTARY_PROFILE="${NOTARY_PROFILE:-}"

"$ROOT/mio-bridge-menubar/build.sh"

rm -rf "$RELEASE_DIR" "$ZIP_PATH" "$DMG_STAGING" "$DMG_PATH"
mkdir -p "$RELEASE_DIR"

cp -R "$ROOT/dist/MIO Bridge.app" "$RELEASE_DIR/"
cp -R "$ROOT/mio-streamdeck/com.bryand.mio-monitor.sdPlugin" "$RELEASE_DIR/"
cp "$ROOT/release-templates/Install Stream Deck Plugin.command" "$RELEASE_DIR/"
cp "$ROOT/release-templates/Collect Logs.command" "$RELEASE_DIR/"
cp "$ROOT/release-templates/README.html" "$RELEASE_DIR/"
cp "$ROOT/mio-grid/vsn1r-grid-config.json" "$RELEASE_DIR/"

chmod +x "$RELEASE_DIR/Install Stream Deck Plugin.command"
chmod +x "$RELEASE_DIR/Collect Logs.command"

cd "$ROOT/release"
/usr/bin/zip -qry "$ZIP_PATH" "MIO-EUCON-Bridge"

mkdir -p "$DMG_STAGING"
cp -R "$RELEASE_DIR/MIO Bridge.app" "$DMG_STAGING/"
cp -R "$RELEASE_DIR/com.bryand.mio-monitor.sdPlugin" "$DMG_STAGING/"
cp "$RELEASE_DIR/Install Stream Deck Plugin.command" "$DMG_STAGING/"
cp "$RELEASE_DIR/Collect Logs.command" "$DMG_STAGING/"
cp "$RELEASE_DIR/README.html" "$DMG_STAGING/"
cp "$RELEASE_DIR/vsn1r-grid-config.json" "$DMG_STAGING/"
ln -s /Applications "$DMG_STAGING/Applications"

hdiutil create \
  -volname "MIO EUCON Bridge" \
  -srcfolder "$DMG_STAGING" \
  -ov \
  -format UDZO \
  "$DMG_PATH"

if [[ -n "$SIGN_IDENTITY" && "$SIGN_IDENTITY" != "-" ]]; then
  codesign --force --sign "$SIGN_IDENTITY" "$DMG_PATH"
fi

if [[ -n "$NOTARY_PROFILE" ]]; then
  xcrun notarytool submit "$DMG_PATH" --keychain-profile "$NOTARY_PROFILE" --wait
  xcrun stapler staple "$DMG_PATH"
fi

echo "Built release folder:"
echo "  $RELEASE_DIR"
echo "Built zip:"
echo "  $ZIP_PATH"
echo "Built dmg:"
echo "  $DMG_PATH"
