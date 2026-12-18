#!/bin/sh
# Builds StreamHub.app for Intel and Apple silicon and zips it for release.
# Run on a Mac with Rust and the Xcode command line tools:
#
#   ./build-mac.sh                                    the real deployment
#   STREAMHUB_DESKTOP_URL=http://127.0.0.1:8080 ./build-mac.sh   a local server
#
# The result is ad-hoc signed: enough for Apple silicon to run it, not enough
# for Gatekeeper to wave it through on a machine it was downloaded to.
set -eu
cd "$(dirname "$0")"

VERSION=$(sed -n 's/^version = "\(.*\)"$/\1/p' Cargo.toml | head -1)
export MACOSX_DEPLOYMENT_TARGET=11.0

for target in aarch64-apple-darwin x86_64-apple-darwin; do
  cargo build --release --features custom-protocol --target "$target"
done

OUT=target/mac
APP=$OUT/StreamHub.app
rm -rf "$OUT"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

lipo -create -output "$APP/Contents/MacOS/StreamHub" \
  target/aarch64-apple-darwin/release/streamhub-desktop \
  target/x86_64-apple-darwin/release/streamhub-desktop

ICONSET=$OUT/StreamHub.iconset
mkdir -p "$ICONSET"
for size in 16 32 128 256 512; do
  sips -z $size $size icons/icon.png --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
  double=$((size * 2))
  sips -z $double $double icons/icon.png --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$APP/Contents/Resources/StreamHub.icns"
rm -rf "$ICONSET"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>StreamHub</string>
  <key>CFBundleDisplayName</key><string>StreamHub</string>
  <key>CFBundleIdentifier</key><string>com.streamhub.desktop</string>
  <key>CFBundleExecutable</key><string>StreamHub</string>
  <key>CFBundleIconFile</key><string>StreamHub</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.entertainment</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
  <key>NSCameraUsageDescription</key><string>To scan the pairing code shown on your television.</string>
</dict>
</plist>
PLIST

codesign --force --sign - "$APP"
ditto -c -k --keepParent "$APP" "$OUT/StreamHub-Mac-$VERSION.zip"
echo "Built $OUT/StreamHub-Mac-$VERSION.zip"
