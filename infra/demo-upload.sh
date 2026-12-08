#!/usr/bin/env bash
# Generic client-demo uploader. Usage: demo-upload.sh <folder> [--dry-run]
# The folder name is the demoId. No client content lives in this script.
set -euo pipefail

BUCKET="ace-client-demos-463470937777"
REGION="us-east-1"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MANIFEST_MJS="$HERE/lambda/demo/manifest.mjs"

FOLDER=""; DRY=0
for a in "$@"; do
  case "$a" in
    --dry-run) DRY=1 ;;
    *) if [ -z "$FOLDER" ]; then FOLDER="$a"; else echo "usage: $0 <folder> [--dry-run]" >&2; exit 2; fi ;;
  esac
done
[ -n "$FOLDER" ] && [ -d "$FOLDER" ] || { echo "usage: $0 <folder> [--dry-run]" >&2; exit 2; }
FOLDER="$(cd "$FOLDER" && pwd)"
DEMO_ID="$(basename "$FOLDER")"

if git -C "$FOLDER" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "refused: folder is inside a git work tree" >&2; exit 1
fi
[ -f "$FOLDER/manifest.json" ] || { echo "missing manifest.json" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Denylist: report the number of matching terms only, never the content.
if [ -f "$FOLDER/denylist.txt" ]; then
  hits=0
  while IFS= read -r line || [ -n "$line" ]; do
    term="$(printf '%s' "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
    [ -z "$term" ] && continue
    if grep -qiF -- "$term" "$FOLDER/manifest.json"; then hits=$((hits+1)); fi
  done < "$FOLDER/denylist.txt"
  if [ "$hits" -gt 0 ]; then echo "denylist: $hits term(s) found in manifest.json" >&2; exit 1; fi
fi

# Validate manifest and key paths.
node --input-type=module -e '
import { readFileSync } from "node:fs";
const [mod, file, demoId] = process.argv.slice(1);
const { validateManifest } = await import(mod);
const m = JSON.parse(readFileSync(file, "utf8"));
const r = validateManifest(m, demoId);
if (!r.ok) { console.error("manifest invalid: rule " + r.rule); process.exit(1); }
const p = `demos/${demoId}/`;
if (m.before.key !== p + "before.jpg") { console.error("key mismatch: before"); process.exit(1); }
for (const t of m.themes) if (t.key !== `${p}themes/${t.id}.jpg`) { console.error("key mismatch: theme"); process.exit(1); }
console.log("manifest valid");
' "$MANIFEST_MJS" "$FOLDER/manifest.json" "$DEMO_ID"

# Image prep (fails if any source image is missing).
node "$HERE/demo-prep.mjs" "$FOLDER" "$TMP/out"
cp "$FOLDER/manifest.json" "$TMP/out/manifest.json"

COUNT="$(find "$TMP/out" -type f -name '*.jpg' | wc -l | tr -d ' ')"
if [ "$DRY" -eq 1 ]; then
  echo "dry-run: demoId=$DEMO_ID images=$COUNT (nothing uploaded)"
  exit 0
fi

DEST="s3://$BUCKET/demos/$DEMO_ID"
while IFS= read -r f; do
  rel="${f#"$TMP"/out/}"
  aws s3 cp "$f" "$DEST/$rel" --region "$REGION" --sse AES256 --content-type image/jpeg \
    --cache-control "private, max-age=300" --only-show-errors
done < <(find "$TMP/out" -type f -name '*.jpg')
aws s3 cp "$TMP/out/manifest.json" "$DEST/manifest.json" --region "$REGION" --sse AES256 \
  --content-type application/json --cache-control "private, max-age=300" --only-show-errors

# Update index (missing index is treated as empty).
if ! aws s3 cp "s3://$BUCKET/demos/index.json" "$TMP/index.json" --region "$REGION" --only-show-errors 2>/dev/null; then
  echo '[]' > "$TMP/index.json"
fi
node --input-type=module -e '
import { readFileSync, writeFileSync } from "node:fs";
const [mod, idxFile, manFile, demoId] = process.argv.slice(1);
const { validateIndex } = await import(mod);
const idx = JSON.parse(readFileSync(idxFile, "utf8"));
const m = JSON.parse(readFileSync(manFile, "utf8"));
const cur = idx.find((e) => e.demoId === demoId);
if (cur) cur.title = m.title; else idx.push({ demoId, title: m.title, viewers: [] });
const r = validateIndex(idx);
if (!r.ok) { console.error("index invalid: rule " + r.rule); process.exit(1); }
writeFileSync(idxFile, JSON.stringify(idx, null, 2));
' "$MANIFEST_MJS" "$TMP/index.json" "$TMP/out/manifest.json" "$DEMO_ID"
aws s3 cp "$TMP/index.json" "s3://$BUCKET/demos/index.json" --region "$REGION" --sse AES256 \
  --content-type application/json --cache-control "private, max-age=0" --only-show-errors

echo "uploaded: demoId=$DEMO_ID images=$COUNT"
