#!/usr/bin/env bash
# Generic client-demo uploader. Usage: demo-upload.sh <folder> [--dry-run]
# The folder name is the demoId. No client content lives in this script.
set -euo pipefail

BUCKET="ace-client-demos-463470937777"
REGION="us-east-1"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MANIFEST_MJS="$HERE/lambda/demo/manifest.mjs"

USAGE="usage: $0 <folder> [--dry-run] [--keep-prep <dir>]"
FOLDER=""; DRY=0; KEEP=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --keep-prep)
      [ $# -ge 2 ] || { echo "$USAGE" >&2; exit 2; }
      KEEP="$2"; shift ;;
    *) if [ -z "$FOLDER" ]; then FOLDER="$1"; else echo "$USAGE" >&2; exit 2; fi ;;
  esac
  shift
done
[ -n "$FOLDER" ] && [ -d "$FOLDER" ] || { echo "$USAGE" >&2; exit 2; }
if [ -n "$KEEP" ]; then
  mkdir -p "$KEEP"
  KEEP="$(cd "$KEEP" && pwd)"
  if git -C "$KEEP" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    echo "refused: --keep-prep dir is inside a git work tree" >&2; exit 1
  fi
fi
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
if (m.before && m.before.key !== p + "before.jpg") { console.error("key mismatch: before"); process.exit(1); }
for (const t of m.themes || []) {
  if (t.key !== `${p}themes/${t.id}.jpg`) { console.error("key mismatch: theme"); process.exit(1); }
  if (t.swatch && t.swatch.key !== `${p}swatches/${t.id}.jpg`) { console.error("key mismatch: swatch"); process.exit(1); }
}
for (const s of m.scenes || []) {
  const keys = [s.before.key, ...s.themes.flatMap((t) => [t.key, ...(t.swatch ? [t.swatch.key] : [])])];
  for (const k of keys) if (!k.endsWith(".jpg")) { console.error("key mismatch: scene"); process.exit(1); }
}
for (const h of Object.values((m.brand && m.brand.handleImages) || {})) {
  if (!h.key.startsWith(p + "handles/") || !h.key.endsWith(".png")) { console.error("key mismatch: handle"); process.exit(1); }
}
console.log("manifest valid");
' "$MANIFEST_MJS" "$FOLDER/manifest.json" "$DEMO_ID"

# Image prep (fails if any source image is missing).
OUT="$TMP/out"
[ -n "$KEEP" ] && OUT="$KEEP"
node "$HERE/demo-prep.mjs" "$FOLDER" "$OUT"
cp "$FOLDER/manifest.json" "$OUT/manifest.json"

# Every manifest image key must exist among the produced files.
node --input-type=module -e '
import { readFileSync, existsSync } from "node:fs";
const [file, out, demoId] = process.argv.slice(1);
const m = JSON.parse(readFileSync(file, "utf8"));
const p = `demos/${demoId}/`;
const imgs = [m.before, ...(m.themes || [])];
for (const t of m.themes || []) if (t.swatch) imgs.push(t.swatch);
for (const s of m.scenes || []) {
  imgs.push(s.before);
  for (const t of s.themes) { imgs.push(t); if (t.swatch) imgs.push(t.swatch); }
}
imgs.push(...Object.values((m.brand && m.brand.handleImages) || {}));
for (const i of imgs.filter(Boolean)) {
  if (!existsSync(`${out}/${i.key.slice(p.length)}`)) { console.error("produced files do not match manifest keys"); process.exit(1); }
}
' "$OUT/manifest.json" "$OUT" "$DEMO_ID"

COUNT="$(find "$OUT" -type f \( -name '*.jpg' -o -name '*.png' \) | wc -l | tr -d ' ')"
if [ "$DRY" -eq 1 ]; then
  echo "dry-run: demoId=$DEMO_ID images=$COUNT (nothing uploaded)"
  if [ -n "$KEEP" ]; then find "$OUT" -type f \( -name '*.jpg' -o -name '*.png' \) | sort; fi
  exit 0
fi

DEST="s3://$BUCKET/demos/$DEMO_ID"
while IFS= read -r f; do
  rel="${f#"$OUT"/}"
  aws s3 cp "$f" "$DEST/$rel" --region "$REGION" --sse AES256 --content-type image/jpeg \
    --cache-control "private, max-age=300" --only-show-errors
done < <(find "$OUT" -type f -name '*.jpg')
while IFS= read -r f; do
  rel="${f#"$OUT"/}"
  aws s3 cp "$f" "$DEST/$rel" --region "$REGION" --sse AES256 --content-type image/png \
    --cache-control "private, max-age=300" --only-show-errors
done < <(find "$OUT" -type f -name '*.png')
aws s3 cp "$OUT/manifest.json" "$DEST/manifest.json" --region "$REGION" --sse AES256 \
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
' "$MANIFEST_MJS" "$TMP/index.json" "$OUT/manifest.json" "$DEMO_ID"
aws s3 cp "$TMP/index.json" "s3://$BUCKET/demos/index.json" --region "$REGION" --sse AES256 \
  --content-type application/json --cache-control "private, max-age=0" --only-show-errors

echo "uploaded: demoId=$DEMO_ID images=$COUNT"
