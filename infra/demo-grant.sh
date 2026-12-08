#!/usr/bin/env bash
# Grant a client login access to a demo.
# Usage: demo-grant.sh <demoId> <email> [--dry-run]
set -euo pipefail

REGION="us-east-1"
POOL="${DEMO_USER_POOL:-us-east-1_tWSqSwGLe}"
BUCKET="ace-client-demos-463470937777"
INDEX_KEY="demos/index.json"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VALIDATOR="$HERE/lambda/demo/manifest.mjs"

DRY=0; ARGS=()
for a in "$@"; do
  if [ "$a" = "--dry-run" ]; then DRY=1; else ARGS+=("$a"); fi
done
if [ "${#ARGS[@]}" -ne 2 ]; then
  echo "Usage: $0 <demoId> <email> [--dry-run]" >&2; exit 2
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
  echo "Could not read demos/index.json. Run the upload script first." >&2; exit 1
fi

DEMO_ID="$DEMO_ID" IDX="$IDX" node -e '
const i = JSON.parse(require("fs").readFileSync(process.env.IDX, "utf8"));
if (!Array.isArray(i) || !i.some(e => e.demoId === process.env.DEMO_ID)) process.exit(1);
' || { echo "Demo not found in index. Run the upload script first." >&2; exit 1; }

gen_password() {
  local base up lo di sy
  base="$(openssl rand -base64 24 | tr -dc 'A-Za-z0-9' | cut -c1-14)"
  up="$(openssl rand -base64 12 | tr -dc 'A-Z' | cut -c1)"
  lo="$(openssl rand -base64 12 | tr -dc 'a-z' | cut -c1)"
  di="$(openssl rand -base64 12 | tr -dc '0-9' | cut -c1)"
  sy="$(openssl rand -base64 24 | tr -dc '!@#%^*_+=-' | cut -c1)"
  [ -n "$up" ] || up="K"; [ -n "$lo" ] || lo="m"; [ -n "$di" ] || di="7"; [ -n "$sy" ] || sy="!"
  printf '%s%s%s%s%s' "$base" "$up" "$sy" "$lo" "$di"
}

EXISTED=0
if aws cognito-idp admin-get-user --region "$REGION" --user-pool-id "$POOL" --username "$EMAIL" >/dev/null 2>&1; then
  EXISTED=1
fi

TEMP_PW=""
if [ "$DRY" = 1 ]; then
  echo "[dry-run] Planned calls (no writes made):"
  if [ "$EXISTED" = 1 ]; then
    echo "  user exists: would reuse (password untouched)"
  else
    echo "  aws cognito-idp admin-create-user --user-pool-id $POOL --username $EMAIL --user-attributes email=$EMAIL email_verified=true --message-action SUPPRESS --temporary-password <generated>"
  fi
  echo "  aws cognito-idp admin-add-user-to-group --user-pool-id $POOL --username $EMAIL --group-name customer"
  echo "  read user's sub; refuse if viewer of another demo; add to viewers of $DEMO_ID"
  echo "  validateIndex, then aws s3 cp index.json s3://$BUCKET/$INDEX_KEY --sse AES256 --content-type application/json"
  exit 0
fi

CREATED=0
disable_new_user() {
  if [ "$CREATED" = 1 ]; then
    echo "Disabling the newly created user because the grant did not complete." >&2
    if aws cognito-idp admin-disable-user --region "$REGION" --user-pool-id "$POOL" --username "$EMAIL" >/dev/null 2>&1; then
      echo "New user disabled." >&2
    else
      echo "WARNING: could not disable the new user; disable it manually." >&2
    fi
  fi
}
fail_step() { echo "$1" >&2; disable_new_user; exit 1; }

if [ "$EXISTED" = 0 ]; then
  TEMP_PW="$(gen_password)"
  aws cognito-idp admin-create-user --region "$REGION" --user-pool-id "$POOL" --username "$EMAIL" \
    --user-attributes "Name=email,Value=$EMAIL" "Name=email_verified,Value=true" \
    --message-action SUPPRESS --temporary-password "$TEMP_PW" >/dev/null
  CREATED=1
fi

aws cognito-idp admin-add-user-to-group --region "$REGION" --user-pool-id "$POOL" --username "$EMAIL" --group-name customer \
  || fail_step "Could not add user to the customer group."

SUB="$(aws cognito-idp admin-get-user --region "$REGION" --user-pool-id "$POOL" --username "$EMAIL" \
  --query "UserAttributes[?Name=='sub'].Value | [0]" --output text)" || fail_step "Could not read user sub."
if [ -z "$SUB" ] || [ "$SUB" = "None" ]; then fail_step "User has no sub."; fi

SUB="$SUB" DEMO_ID="$DEMO_ID" IDX="$IDX" NEWIDX="$NEWIDX" node -e '
const fs = require("fs");
const i = JSON.parse(fs.readFileSync(process.env.IDX, "utf8"));
const { SUB: sub, DEMO_ID: id } = process.env;
for (const e of i) if (e.demoId !== id && e.viewers.includes(sub)) { console.error("This user already views a different demo."); process.exit(3); }
const d = i.find(e => e.demoId === id);
if (!d.viewers.includes(sub)) d.viewers.push(sub);
fs.writeFileSync(process.env.NEWIDX, JSON.stringify(i, null, 2));
' || fail_step "Index update refused."

VALIDATOR="$VALIDATOR" NEWIDX="$NEWIDX" node --input-type=module -e '
import fs from "node:fs";
import { pathToFileURL } from "node:url";
const { validateIndex } = await import(pathToFileURL(process.env.VALIDATOR).href);
const r = validateIndex(JSON.parse(fs.readFileSync(process.env.NEWIDX, "utf8")));
if (!r.ok) { console.error("Index validation failed: " + r.rule); process.exit(1); }
' || fail_step "Updated index failed validation."

aws s3 cp "$NEWIDX" "s3://$BUCKET/$INDEX_KEY" --region "$REGION" --sse AES256 --content-type application/json --only-show-errors \
  || fail_step "Could not upload index.json."

echo
echo "Access granted for demo $DEMO_ID."
echo "Sign-in link: https://portal.atlantacreativeexchange.com"
echo "  (fallback:  https://admin.atlantacreativeexchange.com)"
echo "Email: $EMAIL"
if [ "$EXISTED" = 1 ]; then
  echo "User already existed; password was not changed."
else
  echo "Temporary password (shown once, valid 7 days): $TEMP_PW"
fi
