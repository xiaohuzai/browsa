#!/usr/bin/env bash
# Run on an unpacked release ZIP, with a throwaway Chrome profile.
set -euo pipefail
: "${1:?usage: bash test/pdf-chrome.sh UNPACKED_EXTENSION [EXTRA_PDF ...]}"
export PROFILE
if lsof -nP -iTCP:9286 -sTCP:LISTEN; then exit 1; fi
PROFILE=$(mktemp -d /tmp/browsa-pdf-XXXXXX)
cleanup_pdf_chrome() {
  pkill -f "[b]${PROFILE#/tmp/b}" || true
  if lsof -nP -iTCP:9286 -sTCP:LISTEN; then exit 1; fi
  rm -rf -- "$PROFILE"
}
trap cleanup_pdf_chrome EXIT
node "$(dirname "$0")/pdf-chrome.mjs" "$@"
