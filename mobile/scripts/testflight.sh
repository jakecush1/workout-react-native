#!/bin/bash
# Builds mobile/build/RepRise.ipa, signed for TestFlight and the App Store.
#
#   cd mobile && scripts/testflight.sh
#   cd mobile && scripts/testflight.sh --sign-only    if only the signing failed, for example offline
#
# Then drag the .ipa into Apple's Transporter app and click Deliver.
#
# Apple takes each build number once, so after a successful build this script
# raises ios.buildNumber in app.json, ready for the next one. For a new version
# (1.0.0 -> 1.1.0) change "version" in app.json yourself.
#
# Needs Xcode, signed in to the team in app.json (Settings > Accounts), and
# CocoaPods (brew install cocoapods).
#
# The archive is built unsigned and signed when it is exported. Signing it the
# usual way needs a development profile, and Apple only makes one for a team
# with a registered device. Exporting needs just the distribution profile,
# which Xcode creates here.
set -euo pipefail
cd "$(dirname "$0")/.."

fail() { echo "$*" >&2; exit 1; }
command -v pod > /dev/null || fail "CocoaPods is missing. Run: brew install cocoapods"

# The address is baked into the app. Without it the app looks for a server on the computer.
api=${EXPO_PUBLIC_API_URL:-$(sed -n 's/^EXPO_PUBLIC_API_URL=//p' .env 2> /dev/null | tail -1)}
case "$api" in
    https://*) export EXPO_PUBLIC_API_URL="$api" ;;
    *) fail "Set EXPO_PUBLIC_API_URL in mobile/.env to the live server's https address first." ;;
esac

setting() { node -p "const e = require('./app.json').expo; e.$1"; }
version=$(setting version)
number=$(setting ios.buildNumber)
team=$(setting ios.appleTeamId)

work=$(mktemp -d)
cp package.json "$work/package.json"
# prebuild rewrites the "ios" and "android" scripts in package.json. Put them back whatever happens.
trap 'cp "$work/package.json" package.json; rm -rf "$work"' EXIT

archive=build/RepRise.xcarchive
if [ "${1:-}" != --sign-only ]; then
echo "Building RepRise $version ($number) for $api"
echo "1/3 Generating the Xcode project"
CI=1 npx expo prebuild --platform ios --clean > "$work/prebuild.log" 2>&1 || { tail -40 "$work/prebuild.log" >&2; exit 1; }

echo "2/3 Compiling (the slow part)"
mkdir -p build
rm -rf "$archive"
xcodebuild -workspace ios/RepRise.xcworkspace -scheme RepRise -configuration Release \
    -destination 'generic/platform=iOS' -archivePath "$archive" -derivedDataPath ios/build/DerivedData \
    -jobs 4 CODE_SIGNING_ALLOWED=NO archive > build/archive.log 2>&1 || {
    grep -E "error:|fatal|FAILED" build/archive.log | head -20 >&2
    fail "The full log is in mobile/build/archive.log"
}

fi

[ "$(/usr/libexec/PlistBuddy -c 'Print :ApplicationProperties:CFBundleVersion' "$archive/Info.plist" 2> /dev/null)" = "$number" ] ||
    fail "There is no compiled build $number to sign. Run scripts/testflight.sh without --sign-only."
echo "3/3 Signing"
rm -rf build/export
# The export copies the app's entitlements from its signature, so give it one first.
app="$archive/Products/Applications/RepRise.app"
codesign --force --sign - --entitlements ios/RepRise/RepRise.entitlements "$app"

cat > "$work/ExportOptions.plist" << PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>method</key><string>app-store-connect</string>
	<key>destination</key><string>export</string>
	<key>signingStyle</key><string>automatic</string>
	<key>teamID</key><string>$team</string>
	<key>manageAppVersionAndBuildNumber</key><false/>
</dict>
</plist>
PLIST
xcodebuild -exportArchive -archivePath "$archive" -exportPath build/export \
    -exportOptionsPlist "$work/ExportOptions.plist" -allowProvisioningUpdates > build/export.log 2>&1 || {
    if grep -q -- "-1009" build/export.log; then
        fail "No internet, so Apple couldn't sign it. Reconnect, then run: scripts/testflight.sh --sign-only"
    fi
    if grep -q "No Accounts" build/export.log; then
        fail "Xcode isn't signed in to Apple. Open Xcode > Settings > Accounts, sign in, then run: scripts/testflight.sh --sign-only"
    fi
    grep -v IDEDistributionLogging build/export.log | tail -30 >&2
    fail "The full log is in mobile/build/export.log"
}
mv -f build/export/RepRise.ipa build/RepRise.ipa

# Several gigabytes, and prebuild --clean throws it away next time anyway.
rm -rf ios/build
node -e "const f = require('fs'); const s = f.readFileSync('app.json', 'utf8'); f.writeFileSync('app.json', s.replace(/(\"buildNumber\": \")$number\"/, '\$1' + ($number + 1) + '\"'))"

echo "Built RepRise $version ($number): mobile/build/RepRise.ipa"
echo "Drag it into Transporter and click Deliver."
