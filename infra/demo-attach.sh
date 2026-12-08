#!/usr/bin/env bash
# Attach a demo to a lead (or detach it). One demo per lead, one lead per demo.
# Usage: demo-attach.sh <demoId> <leadId> [--dry-run]
#        demo-attach.sh <demoId> --detach [--dry-run]
# The leadId is the id in the lead page URL: /quotes/<leadId>.
set -euo pipefail
REGION="us-east-1"
BUCKET="ace-client-demos-463470937777"
INDEX_KEY="demos/index.json"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VALIDATOR="$HERE/lambda/demo/manifest.mjs"
DRY=0; ARGS=()
for a in "$@"; do
  if [ "$a" = "--dry-run" ]; then DRY=1; else ARGS+=("$a"); fi
done
if [ "${#ARGS[@]}" -ne 2 ]; then
  echo "Usage: $0 <demoId> <leadId|--detach> [--dry-run]" >&2; exit 2
fi
DEMO_ID="${ARGS[0]}"; LEAD="${ARGS[1]}"
[[ "$DEMO_ID" =~ ^[A-Za-z0-9_-]{6,64}$ ]] || { echo "Invalid demoId format." >&2; exit 2; }
if [ "$LEAD" != "--detach" ]; then
  [[ "$LEAD" =~ ^[A-Za-z0-9_-]{1,64}$ ]] || { echo "Invalid leadId format." >&2; exit 2; }
fi
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
IDX="$WORK/index.json"
NEWIDX="$WORK/index.new.json"
aws s3 cp "s3://$BUCKET/$INDEX_KEY" "$IDX" --region "$REGION" --only-show-errors \
  || { echo "Could not read demos/index.json." >&2; exit 1; }
DEMO_ID="$DEMO_ID" LEAD="$LEAD" IDX="$IDX" NEWIDX="$NEWIDX" node -e '
const fs = require("fs");
const i = JSON.parse(fs.readFileSync(process.env.IDX, "utf8"));
const { DEMO_ID: id, LEAD: lead } = process.env;
const d = i.find(e => e.demoId === id);
if (!d) { console.error("Demo not found in index."); process.exit(1); }
if (lead === "--detach") delete d.leadId;
else {
  const other = i.find(e => e.demoId !== id && e.leadId === lead);
  if (other) { console.error("Lead already has demo " + other.demoId + ". Detach it first."); process.exit(3); }
  d.leadId = lead;
}
fs.writeFileSync(process.env.NEWIDX, JSON.stringify(i, null, 2));
' || exit 1
VALIDATOR="$VALIDATOR" NEWIDX="$NEWIDX" node --input-type=module -e '
import fs from "node:fs";
import { pathToFileURL } from "node:url";
const { validateIndex } = await import(pathToFileURL(process.env.VALIDATOR).href);
const r = validateIndex(JSON.parse(fs.readFileSync(process.env.NEWIDX, "utf8")));
if (!r.ok) { console.error("Index validation failed: " + r.rule); process.exit(1); }
' || exit 1
if [ "$DRY" = 1 ]; then
  echo "[dry-run] Would upload the updated index (no writes made):"
  diff "$IDX" "$NEWIDX" || true
  exit 0
fi
aws s3 cp "$NEWIDX" "s3://$BUCKET/$INDEX_KEY" --region "$REGION" --sse AES256 --content-type application/json --only-show-errors \
  || { echo "Could not upload index.json." >&2; exit 1; }
if [ "$LEAD" = "--detach" ]; then
  echo "Demo $DEMO_ID detached from its lead."
else
  echo "Demo $DEMO_ID attached to lead $LEAD."
fi
