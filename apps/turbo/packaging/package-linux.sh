#!/usr/bin/env bash
set -euo pipefail

# Build unsigned Linux .deb and AppDir/AppImage staging artifacts (Phase 4)
ROOT_DIR="$(cd "$(dirname "$0")/../../.." && pwd)"
OUT_DIR="${1:-${ROOT_DIR}/dist-packages/linux}"
ARCH="$(uname -m)"
DEB_ARCH="amd64"
if [[ "${ARCH}" == "aarch64" || "${ARCH}" == "arm64" ]]; then
  DEB_ARCH="arm64"
fi

cd "${ROOT_DIR}"
cargo build --release -p turbo

BIN_SRC="${ROOT_DIR}/target/release/shareengine-turbo"

# 1) Debian package staging
DEB_ROOT="${OUT_DIR}/deb-root"
rm -rf "${DEB_ROOT}"
mkdir -p "${DEB_ROOT}/DEBIAN" "${DEB_ROOT}/usr/bin" "${DEB_ROOT}/usr/share/applications" \
  "${DEB_ROOT}/usr/share/icons/hicolor/256x256/apps" \
  "${DEB_ROOT}/usr/share/icons/hicolor/512x512/apps"
cp "${BIN_SRC}" "${DEB_ROOT}/usr/bin/shareengine-turbo"
chmod 755 "${DEB_ROOT}/usr/bin/shareengine-turbo"
cp "${ROOT_DIR}/apps/turbo/packaging/icons/shareengine-turbo-256.png" \
  "${DEB_ROOT}/usr/share/icons/hicolor/256x256/apps/shareengine-turbo.png"
cp "${ROOT_DIR}/apps/turbo/packaging/icons/shareengine-turbo-512.png" \
  "${DEB_ROOT}/usr/share/icons/hicolor/512x512/apps/shareengine-turbo.png"

cat <<EOF > "${DEB_ROOT}/DEBIAN/control"
Package: shareengine-turbo
Version: 1.0.1
Section: net
Priority: optional
Architecture: ${DEB_ARCH}
Maintainer: ShareEngine Contributors
Description: High-speed LAN file transfer helper for ShareEngine
EOF

cat <<'EOF' > "${DEB_ROOT}/usr/share/applications/shareengine-turbo.desktop"
[Desktop Entry]
Type=Application
Name=ShareEngine Turbo
Icon=shareengine-turbo
Exec=shareengine-turbo %u
Terminal=false
Categories=Network;FileTransfer;
MimeType=x-scheme-handler/shareengine;
EOF

if command -v dpkg-deb >/dev/null 2>&1; then
  dpkg-deb --build "${DEB_ROOT}" "${OUT_DIR}/shareengine-turbo_1.0.1_${DEB_ARCH}-unsigned.deb"
fi

# 2) AppDir staging (+ optional appimagetool)
APPDIR="${OUT_DIR}/ShareEngineTurbo.AppDir"
rm -rf "${APPDIR}"
mkdir -p "${APPDIR}/usr/bin"
cp "${BIN_SRC}" "${APPDIR}/usr/bin/shareengine-turbo"
cp "${DEB_ROOT}/usr/share/applications/shareengine-turbo.desktop" "${APPDIR}/shareengine-turbo.desktop"
cp "${ROOT_DIR}/apps/turbo/packaging/icons/shareengine-turbo-256.png" "${APPDIR}/shareengine-turbo.png"
cp "${ROOT_DIR}/apps/turbo/packaging/icons/shareengine-turbo-256.png" "${APPDIR}/.DirIcon"
cat <<'EOF' > "${APPDIR}/AppRun"
#!/usr/bin/env bash
exec "$(dirname "$0")/usr/bin/shareengine-turbo" "$@"
EOF
chmod +x "${APPDIR}/AppRun"

if command -v appimagetool >/dev/null 2>&1; then
  ARCH="${ARCH}" appimagetool "${APPDIR}" "${OUT_DIR}/ShareEngineTurbo-${ARCH}-unsigned.AppImage"
fi

echo "Staged unsigned Linux artifacts in ${OUT_DIR}"

