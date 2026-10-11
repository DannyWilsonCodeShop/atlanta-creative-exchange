#!/bin/bash
# =============================================================================
# ACE Quote/Payments backend — LIVE deploy (the REAL one).
#
# The live system is a single path-routing Lambda (ACE-QuoteHandler) behind the
# HTTP API Gateway zuq0ae5dqf. This script deploys it the way it actually runs:
#   1. zips infra/lambda/quoteHandler.mjs as index.mjs and update-function-code
#   2. ensures every required route exists on the gateway (idempotent — adds any
#      missing route pointing at the existing Lambda integration; never deletes)
#
# It does NOT touch CloudFormation. The old infra/deploy.sh (now
# deploy.sh.STALE-DO-NOT-RUN) deployed a different, abandoned Step-Functions
# design and would break the live routes — do not use it. See README-DEPLOY.md.
#
# Safe to re-run. Deploys to TEST-mode Stripe (the Lambda env holds the test
# secret); swap to live keys on the Lambda at go-live.
# =============================================================================
set -euo pipefail

REGION="us-east-1"
FUNCTION="ACE-QuoteHandler"
API_ID="zuq0ae5dqf"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SRC="$SCRIPT_DIR/lambda/quoteHandler.mjs"

# All routes the live Lambda dispatches on (path-match in its router). Keep this
# list in sync with the `path.includes(...)` checks in quoteHandler.mjs.
ROUTES=(
  "POST /quote"
  "POST /notify"
  "POST /create-user"
  "POST /subscribe"
  "POST /send-quote"
  "POST /stripe/create-checkout"
  "POST /stripe/create-subscription"
  "POST /stripe/create-plan-invoice"
  "POST /stripe/installment-schedule"
  "POST /stripe/webhook"
)

echo "🚀 ACE live backend deploy (Lambda + gateway routes) — region $REGION"
echo "   Function: $FUNCTION   API: $API_ID"
echo ""

# --- 1. Package + update the Lambda code ---
if [[ ! -f "$SRC" ]]; then echo "❌ source not found: $SRC" >&2; exit 1; fi
TMP="$(mktemp -d)"
cp "$SRC" "$TMP/index.mjs"
( cd "$TMP" && zip -q index.zip index.mjs )
echo "📦 Updating $FUNCTION code from quoteHandler.mjs ..."
aws lambda update-function-code \
  --function-name "$FUNCTION" \
  --zip-file "fileb://$TMP/index.zip" \
  --region "$REGION" \
  --query "{lastModified:LastModified,size:CodeSize}" --output table
rm -rf "$TMP"

# --- 2. Find the Lambda integration on the gateway (do not create a new one) ---
INT_ID="$(aws apigatewayv2 get-integrations --api-id "$API_ID" --region "$REGION" \
  --query "Items[?contains(IntegrationUri, '$FUNCTION')].IntegrationId | [0]" --output text)"
if [[ -z "$INT_ID" || "$INT_ID" == "None" ]]; then
  echo "❌ No gateway integration points at $FUNCTION. Aborting (manual check needed)." >&2
  exit 1
fi
echo ""
echo "🔗 Using existing integration: $INT_ID"

# --- 3. Ensure each route exists (idempotent — add only what's missing) ---
EXISTING="$(aws apigatewayv2 get-routes --api-id "$API_ID" --region "$REGION" \
  --query "Items[].RouteKey" --output text)"
echo "🧭 Ensuring routes..."
for rk in "${ROUTES[@]}"; do
  if grep -qF -- "$rk" <<< "$EXISTING"; then
    echo "   ✓ exists: $rk"
  else
    aws apigatewayv2 create-route --api-id "$API_ID" --region "$REGION" \
      --route-key "$rk" --target "integrations/$INT_ID" \
      --query "RouteId" --output text >/dev/null
    echo "   + added:  $rk"
  fi
done

echo ""
echo "✅ Live deploy complete. Routes forward to $FUNCTION (test-mode Stripe)."
echo "   This script NEVER deletes routes and NEVER touches CloudFormation."
