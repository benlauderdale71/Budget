#!/usr/bin/env bash
set -euo pipefail

: "${BHQ_ASC_KEY:?Configure IOS_ASC_KEY_BASE64}"
if [[ ! "${BHQ_ASC_KEY_ID:-}" =~ ^[A-Z0-9]{10}$ ||
      ! "${BHQ_ASC_ISSUER_ID:-}" =~ ^[a-fA-F0-9]{8}(-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$ ]]; then
  echo 'Configure the App Store Connect API key ID and issuer ID.' >&2
  exit 2
fi

shopt -s nullglob
packages=("$RUNNER_TEMP"/budgethq-ios-export/*.ipa)
if [[ "${#packages[@]}" -ne 1 ]]; then
  echo 'Expected exactly one signed iOS package.' >&2
  exit 2
fi

umask 077
work=$(mktemp -d "$RUNNER_TEMP/budgethq-asc.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
cd "$work"
mkdir private_keys
printf '%s' "$BHQ_ASC_KEY" | base64 -D > "private_keys/AuthKey_${BHQ_ASC_KEY_ID}.p8"
unset BHQ_ASC_KEY
openssl pkey -in "private_keys/AuthKey_${BHQ_ASC_KEY_ID}.p8" -check -noout >/dev/null

xcrun altool --validate-app -t ios -f "${packages[0]}" --apiKey "$BHQ_ASC_KEY_ID" --apiIssuer "$BHQ_ASC_ISSUER_ID"
xcrun altool --upload-app -t ios -f "${packages[0]}" --apiKey "$BHQ_ASC_KEY_ID" --apiIssuer "$BHQ_ASC_ISSUER_ID"
