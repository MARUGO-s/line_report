#!/usr/bin/env bash
# Never repair or remove remote-only history. Validate the intended new migrations,
# reconcile remote-only history in the local temporary workspace, and dry-run first.
set -euo pipefail
if [ "$#" -ne 1 ]; then
  echo "A verified edge deployment plan is required; no migration history was changed." >&2
  exit 1
fi
exec node "$(dirname "$0")/safe-edge-deploy.mjs" migrate "$1"
