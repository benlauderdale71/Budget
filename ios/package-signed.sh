#!/usr/bin/env bash
set -euo pipefail

case "$BHQ_IOS_SCHEME" in
  BudgetHQ) config=Release ;;
  BudgetHQ-FinanceKit) config=FinanceKit ;;
  *) exit 2 ;;
esac
case "$BHQ_IOS_METHOD" in
  debugging) identity='Apple Development' ;;
  app-store-connect) identity='Apple Distribution' ;;
  *) exit 2 ;;
esac
if [[ ! "$BHQ_IOS_TEAM" =~ ^[A-Z0-9]{10}$ || ! "$BHQ_IOS_BUILD" =~ ^[1-9][0-9]{0,3}(\.[0-9]{1,2}){0,2}$ ]]; then
  echo 'Configure IOS_TEAM_ID and enter a valid Apple build number.' >&2
  exit 2
fi
: "${BHQ_IOS_CERTIFICATE:?Configure IOS_CERTIFICATE_BASE64}"
: "${BHQ_IOS_CERTIFICATE_PASSWORD:?Configure IOS_CERTIFICATE_PASSWORD}"
: "${BHQ_IOS_APP_PROFILE:?Configure IOS_APP_PROFILE_BASE64}"
: "${BHQ_IOS_WIDGET_PROFILE:?Configure IOS_WIDGET_PROFILE_BASE64}"

umask 077
work=$(mktemp -d "$RUNNER_TEMP/budgethq-ios.XXXXXX")
keychain="$work/signing.keychain-db"
cleanup() {
  security delete-keychain "$keychain" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
password=$(openssl rand -hex 24)
printf '%s' "$BHQ_IOS_CERTIFICATE" | base64 -D > "$work/certificate.p12"
printf '%s' "$BHQ_IOS_APP_PROFILE" | base64 -D > "$work/app.mobileprovision"
printf '%s' "$BHQ_IOS_WIDGET_PROFILE" | base64 -D > "$work/widget.mobileprovision"
unset BHQ_IOS_CERTIFICATE BHQ_IOS_APP_PROFILE BHQ_IOS_WIDGET_PROFILE

for target in app widget; do
  security cms -D -i "$work/$target.mobileprovision" > "$work/$target.plist"
done

python3 - "$work" "$config" "$identity" <<'PY'
import datetime
import os
import pathlib
import plistlib
import shutil
import sys

work = pathlib.Path(sys.argv[1])
configuration, identity = sys.argv[2:]
team, method = os.environ["BHQ_IOS_TEAM"], os.environ["BHQ_IOS_METHOD"]
profiles = {}
profile_dir = pathlib.Path.home() / "Library/Developer/Xcode/UserData/Provisioning Profiles"
profile_dir.mkdir(parents=True, exist_ok=True)
for target, bundle in [("app", "com.budgethqpro.ios"), ("widget", "com.budgethqpro.ios.widget")]:
    profile = plistlib.loads((work / f"{target}.plist").read_bytes())
    permissions = profile.get("Entitlements", {})
    development = method == "debugging"
    if (team not in profile.get("TeamIdentifier", [])
            or permissions.get("application-identifier") != f"{team}.{bundle}"
            or "group.com.budgethqpro.ios" not in permissions.get("com.apple.security.application-groups", [])
            or profile["ExpirationDate"] <= datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)
            or bool(permissions.get("get-task-allow")) != development
            or bool(profile.get("ProvisionedDevices")) != development
            or profile.get("ProvisionsAllDevices")):
        sys.exit(f"Provisioning profile for {bundle} has the wrong app, App Group, distribution type, team or validity dates.")
    if target == "app" and configuration == "FinanceKit" and not permissions.get("com.apple.developer.financekit"):
        sys.exit("Apple's FinanceKit entitlement is missing from the app provisioning profile.")
    shutil.copyfile(work / f"{target}.mobileprovision", profile_dir / f'{profile["UUID"]}.mobileprovision')
    profiles[bundle] = profile["Name"]
    (work / f"{target}-profile-name").write_text(profile["Name"])

options = dict(method=method, signingStyle="manual", signingCertificate=identity, teamID=team,
               provisioningProfiles=profiles, manageAppVersionAndBuildNumber=False)
(work / "export.plist").write_bytes(plistlib.dumps(options))
PY

security create-keychain -p "$password" "$keychain"
security set-keychain-settings -lut 1800 "$keychain"
security unlock-keychain -p "$password" "$keychain"
security list-keychains -d user -s "$keychain"
security import "$work/certificate.p12" -k "$keychain" -P "$BHQ_IOS_CERTIFICATE_PASSWORD" -T /usr/bin/codesign
unset BHQ_IOS_CERTIFICATE_PASSWORD
security set-key-partition-list -S apple-tool:,apple: -s -k "$password" "$keychain" >/dev/null

xcodebuild -project ios/BudgetHQ.xcodeproj -scheme "$BHQ_IOS_SCHEME" -configuration "$config" \
  -destination 'generic/platform=iOS' -archivePath "$work/BudgetHQ.xcarchive" \
  CODE_SIGN_STYLE=Manual CODE_SIGN_IDENTITY="$identity" DEVELOPMENT_TEAM="$BHQ_IOS_TEAM" \
  CURRENT_PROJECT_VERSION="$BHQ_IOS_BUILD" BHQ_APP_PROFILE="$(cat "$work/app-profile-name")" \
  BHQ_WIDGET_PROFILE="$(cat "$work/widget-profile-name")" archive

xcodebuild -exportArchive -archivePath "$work/BudgetHQ.xcarchive" \
  -exportPath "$RUNNER_TEMP/budgethq-ios-export" -exportOptionsPlist "$work/export.plist"

shopt -s nullglob
packages=("$RUNNER_TEMP/budgethq-ios-export/"*.ipa)
if [[ ${#packages[@]} -ne 1 ]]; then
  echo 'Expected one signed IPA from Xcode.' >&2
  exit 2
fi
ditto -x -k "${packages[0]}" "$work/exported"
apps=("$work/exported/Payload/"*.app)
if [[ ${#apps[@]} -ne 1 ]]; then
  echo 'Expected one app in the exported IPA.' >&2
  exit 2
fi
widgets=("${apps[0]}/PlugIns/"*.appex)
if [[ ${#widgets[@]} -ne 1 ]]; then
  echo 'Expected one widget in the exported app.' >&2
  exit 2
fi
codesign --verify --deep --strict "${apps[0]}"
for target in "${apps[0]}" "${widgets[0]}"; do
  codesign -dv "$target" 2>&1 | grep -Fx "TeamIdentifier=$BHQ_IOS_TEAM" >/dev/null
  /usr/libexec/PlistBuddy -c 'Print CFBundleVersion' "$target/Info.plist" | grep -Fx "$BHQ_IOS_BUILD" >/dev/null
  test -s "$target/embedded.mobileprovision"
done
/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "${apps[0]}/Info.plist" | grep -Fx 'com.budgethqpro.ios' >/dev/null
/usr/libexec/PlistBuddy -c 'Print CFBundleIdentifier' "${widgets[0]}/Info.plist" | grep -Fx 'com.budgethqpro.ios.widget' >/dev/null
