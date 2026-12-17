#!/bin/bash
# Only install our own signed app, on a single connected, paired iPhone.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ ! -x .venv/bin/python ]]; then
  echo 'Please run first npm run setup:capture' >&2
  exit 1
fi
device="$(.venv/bin/python tools/phone.py --select)"
team="${DEVELOPMENT_TEAM:-}"
if [[ -z "$team" ]]; then
  team="$(security find-certificate -c 'Apple Development:' -p 2>/dev/null \
    | openssl x509 -noout -subject -nameopt multiline 2>/dev/null \
    | awk '/organizationalUnitName/ {print $NF; exit}' || true)"
fi
if ! [[ "$team" =~ ^[A-Z0-9]{10}$ ]]; then
  echo 'Please be here first Xcode of Apple Accounts login, select a development team, or use DEVELOPMENT_TEAM Assign Team.' >&2
  exit 1
fi
project=ios/WorldCapture.xcodeproj
derived=.cache/phone/device
if [[ ! -f "$project/project.pbxproj" ]]; then
  xcodegen generate --spec ios/project.yml
fi
if ! xcodebuild -quiet -project "$project" -scheme WorldCapture -configuration Debug \
  -derivedDataPath "$derived" -destination "id=$device" DEVELOPMENT_TEAM="$team" \
  -allowProvisioningUpdates -allowProvisioningDeviceRegistration build; then
  echo 'Build not completed. If you see it, No Accounts, Use Xcode → Settings → Apple Accounts Central login, retry.' >&2
  exit 1
fi
app="$derived/Build/Products/Debug-iphoneos/WorldCapture.app"
xcrun devicectl device install app --device "$device" "$app" --timeout 120
# Use the existing paired cable to introduce this Mac to this app. A new
# installation also works without a running workbench, via the two-screen code.
if [[ "${WORLD_PRESERVE_WIFI:-}" == 1 ]]; then
  echo 'Keep this one iPhone of Wi-Fi Pair.'
elif /usr/bin/curl --silent --fail --noproxy '*' --max-time 50 -X POST \
  -H "X-World-Workshop: 1" "http://127.0.0.1:${WORLD_WORKSHOP_PORT:-5186}/api/workshop/wifi/usb" >/dev/null; then
  echo 'Passed USB Pair Wi-Fi Connect.Allow local network access for the first time.'
else
  echo 'Not adopted USB Done Wi-Fi Pair.Openable Mac Workstation, in“World Capture”Matching.'
fi
xcrun devicectl device process launch --device "$device" ai.worldsimulator.roomcapture --timeout 30
echo 'Install complete. Use iPhone of“World Capture”Start record once.'
