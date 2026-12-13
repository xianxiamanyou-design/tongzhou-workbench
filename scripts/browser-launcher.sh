#!/bin/sh
# Only the dedicated browser worker supplies this profile. No user command input.
set -eu
test -n "${RELAY_BROWSER_POLICY:-}"
exec /usr/bin/sandbox-exec -p "$RELAY_BROWSER_POLICY" '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' "$@"
