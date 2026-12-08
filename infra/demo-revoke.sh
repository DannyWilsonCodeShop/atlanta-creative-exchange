#!/usr/bin/env bash
# Revoke a client login's access to a demo.
# Usage: demo-revoke.sh <demoId> <email> [--disable] [--dry-run]
set -euo pipefail

REGION="us-east-1"
POOL="${DEMO_USER_POOL:-us-east-1_tWSqSwGLe}"
BUCKET="ace-client-demos-463470937777"
INDEX_KEY="demos/index.json"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VALIDATOR="$HERE/lambda/demo/manifest.mjs"

DRY=0; DISABLE=0; ARGS=()
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    --disable) DISABLE=1 ;;
    *) ARGS+=("$a") ;;
  esac
done
if [ "${#ARGS[@]}" -ne 2 ]; then
  echo "Usage: $0 <demoId> <email> [--disable] [--dry-run]" >&2; exit 2
fi
DEMO_ID="${ARGS[0]}"
EMAIL="$(printf '%s' "${ARGS[1]}" | tr '[:upper:]' '[:lower:]')"

[[ "$DEMO_ID" =~ ^[A-Za-z0-9_-]{6,64}$ ]] || { echo "Invalid demoId format." >&2; exit 2; }
[[ "$EMAIL" =~ ^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$ ]] || { echo "Invalid email format." >&2; exit 2; }

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
IDX="$WORK/index.json"
NEWIDX="$WORK/index.new.json"

echo "Reading s3://$BUCKET/$INDEX_KEY"
if ! aws s3 cp "s3://$BUCKET/$INDEX_KEY" "$IDX" --region "$REGION" --only-show-errors; then
  echo "Could not read demos/index.json." >&2; exit 1
fi

DEMO_ID="$DEMO_ID" IDX="$IDX" node -e '
const i = JSON.parse(require("fs").readFileSync(process.env.IDX, "utf8"));
if (!Array.isArray(i) || !i.some(e => e.demoId === process.env.DEMO_ID)) process.exit(1);
' || { echo "Demo not found in index." >&2; exit 1; }

SUB="$(aws cognito-idp admin-get-user --region "$REGION" --user-pool-id "$POOL" --username "$EMAIL" \
  --query "UserAttributes[?Name=='sub'].Value | [0]" --output text)" || { echo "User not found." >&2; exit 1; }
if [ -z "$SUB" ] || [ "$SUB" = "None" ]; then echo "User has no sub." >&2; exit 1; fi

CHANGED="$(SUB="$SUB" DEMO_ID="$DEMO_ID" IDX="$IDX" NEWIDX="$NEWIDX" node -e '
const fs = require("fs");
const i = JSON.parse(fs.readFileSync(process.env.IDX, "utf8"));
const d = i.find(e => e.demoId === process.env.DEMO_ID);
const before = d.viewers.length;
d.viewers = d.viewers.filter(s => s !== process.env.SUB);
fs.writeFileSync(process.env.NEWIDX, JSON.stringify(i, null, 2));
console.log(before !== d.viewers.length ? "yes" : "no");
')"

VALIDATOR="$VALIDATOR" NEWIDX="$NEWIDX" node --input-type=module -e '
import fs from "node:fs";
import { pathToFileURL } from "node:url";
const { validateIndex } = await import(pathToFileURL(process.env.VALIDATOR).href);
const r = validateIndex(JSON.parse(fs.readFileSync(process.env.NEWIDX, "utf8")));
if (!r.ok) { console.error("Index validation failed: " + r.rule); process.exit(1); }
'

if [ "$DRY" = 1 ]; then
  echo "[dry-run] Planned calls (no writes made):"
  echo "  viewer removal needed: $CHANGED"
  echo "  aws s3 cp index.json s3://$BUCKET/$INDEX_KEY --sse AES256 --content-type application/json"
  if [ "$DISABLE" = 1 ]; then echo "  aws cognito-idp admin-disable-user --user-pool-id $POOL --username $EMAIL"; fi
  exit 0
fi

if [ "$CHANGED" = "yes" ]; then
  aws s3 cp "$NEWIDX" "s3://$BUCKET/$INDEX_KEY" --region "$REGION" --sse AES256 --content-type application/json --only-show-errors
  echo "Removed $EMAIL from the viewers of demo $DEMO_ID."
else
  echo "$EMAIL was not a viewer of demo $DEMO_ID; index unchanged."
fi

if [ "$DISABLE" = 1 ]; then
  aws cognito-idp admin-disable-user --region "$REGION" --user-pool-id "$POOL" --username "$EMAIL" >/dev/null
  echo "Disabled Cognito user $EMAIL."
fi
