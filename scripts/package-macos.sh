#!/usr/bin/env bash
# Build Bleed.app, ad-hoc sign it, and package a DMG, ZIP, and checksums.
#
# Usage: ./scripts/package-macos.sh [VERSION] [--install]
set -euo pipefail

export PATH="$HOME/.blood/bin:$PATH"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

VERSION="0.1.0"
INSTALL=0

usage() {
    cat <<'EOF'
Usage: ./scripts/package-macos.sh [VERSION] [--install]

  VERSION    Version stamped into Info.plist and artifact names (default: 0.1.0)
  --install  Copy Bleed.app to /Applications and link ~/.local/bin/bleed
EOF
}

for arg in "$@"; do
    case "$arg" in
        --install)
            INSTALL=1
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        -*)
            echo "error: unknown option: $arg" >&2
            usage >&2
            exit 2
            ;;
        *)
            VERSION="${arg#v}"
            ;;
    esac
done

if [[ ! "$VERSION" =~ ^[0-9A-Za-z._+-]+$ ]]; then
    echo "error: invalid version: $VERSION" >&2
    exit 2
fi

if [[ "$(uname -s)" != "Darwin" ]]; then
    echo "error: macOS is required to package Bleed.app" >&2
    exit 1
fi

if ! command -v blood >/dev/null 2>&1; then
    echo "error: blood was not found. Add \$HOME/.blood/bin to PATH." >&2
    exit 1
fi

APP="$ROOT/dist/Bleed.app"
DMG="$ROOT/dist/Bleed-${VERSION}-macos-arm64.dmg"
ZIP="$ROOT/dist/Bleed-${VERSION}-macos-arm64.zip"
SUMS="$ROOT/dist/Bleed-${VERSION}-macos-arm64.sha256"
STAGING=""

cleanup() {
    if [ -n "$STAGING" ] && [ -d "$STAGING" ]; then
        rm -rf "$STAGING"
    fi
}
trap cleanup EXIT

echo "==> Fetching Blood dependencies"
blood pkg fetch

echo "==> Building Bleed ${VERSION}"
mkdir -p "$ROOT/dist"
rm -rf "$APP" "$DMG" "$ZIP" "$SUMS"
blood build bleed.main -o "$ROOT/dist/bleed"

echo "==> Assembling Bleed.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$ROOT/dist/bleed" "$APP/Contents/MacOS/Bleed"
chmod 755 "$APP/Contents/MacOS/Bleed"

python3 "$ROOT/scripts/gen-icon.py" "$APP/Contents/Resources/AppIcon.icns"

cat > "$APP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDevelopmentRegion</key>
    <string>en</string>
    <key>CFBundleDisplayName</key>
    <string>Bleed</string>
    <key>CFBundleExecutable</key>
    <string>Bleed</string>
    <key>CFBundleIconFile</key>
    <string>AppIcon</string>
    <key>CFBundleIdentifier</key>
    <string>dev.sphericalkat.bleed</string>
    <key>CFBundleInfoDictionaryVersion</key>
    <string>6.0</string>
    <key>CFBundleName</key>
    <string>Bleed</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>${VERSION}</string>
    <key>CFBundleVersion</key>
    <string>${VERSION}</string>
    <key>LSApplicationCategoryType</key>
    <string>public.app-category.utilities</string>
    <key>LSMinimumSystemVersion</key>
    <string>15.0</string>
    <key>NSHighResolutionCapable</key>
    <true/>
    <key>NSSupportsAutomaticGraphicsSwitching</key>
    <true/>
</dict>
</plist>
EOF

plutil -lint "$APP/Contents/Info.plist"

echo "==> Signing Bleed.app (ad-hoc)"
codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict "$APP"

echo "==> Creating DMG"
STAGING="$(mktemp -d "${TMPDIR:-/tmp}/bleed-dmg.XXXXXX")"
ditto "$APP" "$STAGING/Bleed.app"
ln -s /Applications "$STAGING/Applications"
hdiutil create -volname "Bleed" -srcfolder "$STAGING" -ov -format UDZO "$DMG" >/dev/null

echo "==> Creating ZIP"
ditto -c -k --sequesterRsrc --keepParent "$APP" "$ZIP"

echo "==> Writing checksums"
(
    cd "$ROOT/dist"
    shasum -a 256 "Bleed-${VERSION}-macos-arm64.dmg" "Bleed-${VERSION}-macos-arm64.zip" > "Bleed-${VERSION}-macos-arm64.sha256"
)

if [ "$INSTALL" -eq 1 ]; then
    echo "==> Installing to /Applications/Bleed.app"
    DEST="/Applications/Bleed.app"
    rm -rf "$DEST"
    ditto "$APP" "$DEST"
    mkdir -p "$HOME/.local/bin"
    ln -sfn "$DEST/Contents/MacOS/Bleed" "$HOME/.local/bin/bleed"
    echo "==> Linked $HOME/.local/bin/bleed -> $DEST/Contents/MacOS/Bleed"
fi

echo
echo "Artifacts:"
ls -lh "$DMG" "$ZIP" "$SUMS" "$APP"
