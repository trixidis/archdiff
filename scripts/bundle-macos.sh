#!/bin/sh
# Builds archdiff.app. With --install, copies it to /Applications.
set -eu
cd "$(dirname "$0")/.."
cargo build --release -p archdiff-app
app=target/release/bundle/archdiff.app
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
cp target/release/archdiff-app "$app/Contents/MacOS/archdiff"
sips -s format icns src-tauri/icons/icon.png --out "$app/Contents/Resources/icon.icns" >/dev/null
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>archdiff</string>
  <key>CFBundleIdentifier</key><string>dev.archdiff.desktop</string>
  <key>CFBundleExecutable</key><string>archdiff</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.2.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict></plist>
PLIST
codesign --force --sign - "$app" >/dev/null 2>&1
echo "$app"
if [ "${1:-}" = "--install" ]; then
  rm -rf /Applications/archdiff.app
  cp -R "$app" /Applications/
  echo "/Applications/archdiff.app"
fi
