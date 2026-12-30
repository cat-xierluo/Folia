#!/usr/bin/env bash
set -euo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
icon_dir="$repo/src-tauri/icons/macos"
temporary_dir="$(mktemp -d -t folia-icon)"
trap 'rm -rf "$temporary_dir"' EXIT

# Keep Icon Composer's modern resource separate from the legacy ICNS fallback.
xcrun actool "$icon_dir/Icon.icon" \
  --compile "$temporary_dir" \
  --output-format human-readable-text --notices --warnings \
  --output-partial-info-plist "$temporary_dir/assetcatalog_generated_info.plist" \
  --app-icon Icon --include-all-app-icons \
  --enable-on-demand-resources NO --development-region en \
  --target-device mac --minimum-deployment-target 26.0 --platform macosx

test -s "$temporary_dir/Assets.car"
test "$(plutil -extract CFBundleIconName raw -o - "$temporary_dir/assetcatalog_generated_info.plist")" = Icon
cp "$temporary_dir/Assets.car" "$icon_dir/Assets.car"
