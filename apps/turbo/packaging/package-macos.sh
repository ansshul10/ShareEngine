#!/usr/bin/env bash
set -euo pipefail

# Build unsigned macOS .app bundle and .dmg installer (Phase 4)
# Signing + notarization happen in Phase 5 once Apple Developer certificates are configured.

ROOT_DIR="$(cd "$(dirname "$0")/../../.." && pwd)"
OUT_DIR="${1:-${ROOT_DIR}/dist-packages/macos}"
APP_DIR="${OUT_DIR}/ShareEngine Turbo.app"
DMG_PATH="${OUT_DIR}/ShareEngineTurbo-macos-unsigned.dmg"

cd "${ROOT_DIR}"
cargo build --release -p turbo

rm -rf "${APP_DIR}" "${DMG_PATH}"
mkdir -p "${APP_DIR}/Contents/MacOS" "${APP_DIR}/Contents/Resources"
cp "${ROOT_DIR}/target/release/shareengine-turbo" "${APP_DIR}/Contents/MacOS/shareengine-turbo"
cp "${ROOT_DIR}/apps/turbo/packaging/icons/shareengine-turbo.icns" "${APP_DIR}/Contents/Resources/shareengine-turbo.icns"
chmod +x "${APP_DIR}/Contents/MacOS/shareengine-turbo"

cat <<'EOF' > "${APP_DIR}/Contents/Info.plist"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>ShareEngine Turbo</string>
  <key>CFBundleIdentifier</key>
  <string>app.shareengine.turbo</string>
  <key>CFBundleVersion</key>
  <string>1.0.1</string>
  <key>CFBundleIconFile</key>
  <string>shareengine-turbo</string>
  <key>CFBundleExecutable</key>
  <string>shareengine-turbo</string>
  <key>CFBundleURLTypes</key>
  <array>
    <dict>
      <key>CFBundleURLName</key>
      <string>app.shareengine.turbo</string>
      <key>CFBundleURLSchemes</key>
      <array>
        <string>shareengine</string>
      </array>
    </dict>
  </array>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
EOF

if command -v hdiutil >/dev/null 2>&1; then
  hdiutil create -volname "ShareEngine Turbo" -srcfolder "${APP_DIR}" -ov -format UDZO "${DMG_PATH}"
  echo "Created unsigned macOS DMG: ${DMG_PATH}"
else
  echo "hdiutil unavailable on non-macOS host; staged .app bundle at ${APP_DIR}"
fi

