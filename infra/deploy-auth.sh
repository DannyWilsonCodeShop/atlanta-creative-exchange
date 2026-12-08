#!/bin/bash
# =============================================================================
# ACE forgot-password: deploy (NOT run by the build task; review `--plan` first).
# Creates, idempotently: IAM role ACE-AuthHandlerRole, Lambda ACE-AuthHandler, one
# AWS_PROXY integration and the public routes POST /auth/forgot, POST /auth/reset,
# OPTIONS /auth/{proxy+} on the existing HTTP API (no authorizer).
# Uses the existing ACE-Booking table (RESET#, RESETTOKEN#, RL# key prefixes, TTL attribute `ttl`).
#   infra/deploy-auth.sh --plan   print what would be done, make no AWS calls
# =============================================================================
set -euo pipefail
PLAN=0; [ "${1:-}" = "--plan" ] && PLAN=1
REGION="us-east-1"; ACCOUNT="463470937777"; API_ID="zuq0ae5dqf"
POOL="us-east-1_tWSqSwGLe"; TABLE="ACE-Booking"; FN="ACE-AuthHandler"; ROLE="ACE-AuthHandlerRole"
FROM_EMAIL="info@atlantacreativeexchange.com"; SITE_URL="https://atlantacreativeexchange.com"
LOGO_URL="https://atlantacreativeexchange.com/Resources/optimized/logo-email.png"; ALLOWED_ORIGIN="https://atlantacreativeexchange.com"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"; SRC="$SCRIPT_DIR/lambda/auth"
FN_ARN="arn:aws:lambda:$REGION:$ACCOUNT:function:$FN"

# run: execute the command, or in --plan mode only print it.
run() { if [ $PLAN = 1 ]; then echo "PLAN: $*"; else "$@"; fi; }
say() { echo "== $*"; }
# lookup: read-only AWS query; in --plan mode print it (no AWS call) and return "None".
lookup() { if [ $PLAN = 1 ]; then echo "PLAN (read-only lookup): $*" >&2; echo None; else "$@"; fi; }
# exists: true if the read-only command succeeds; in --plan mode print it and report "missing".
exists() { if [ $PLAN = 1 ]; then echo "PLAN (read-only lookup): $*" >&2; return 1; else "$@" >/dev/null 2>&1; fi; }

say "IAM role $ROLE (least privilege)"
NEW_ROLE=0
if ! exists aws iam get-role --role-name "$ROLE"; then
  NEW_ROLE=1
  run aws iam create-role --role-name "$ROLE" --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
  run aws iam attach-role-policy --role-name "$ROLE" --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
fi
run aws iam put-role-policy --role-name "$ROLE" --policy-name auth-access --policy-document "{
 \"Version\":\"2012-10-17\",\"Statement\":[
  {\"Effect\":\"Allow\",\"Action\":[\"cognito-idp:AdminGetUser\",\"cognito-idp:AdminSetUserPassword\"],\"Resource\":\"arn:aws:cognito-idp:$REGION:$ACCOUNT:userpool/$POOL\"},
  {\"Effect\":\"Allow\",\"Action\":[\"dynamodb:GetItem\",\"dynamodb:PutItem\",\"dynamodb:UpdateItem\",\"dynamodb:DeleteItem\"],\"Resource\":\"arn:aws:dynamodb:$REGION:$ACCOUNT:table/$TABLE\",\"Condition\":{\"ForAllValues:StringLike\":{\"dynamodb:LeadingKeys\":[\"RESET#*\",\"RESETTOKEN#*\",\"RL#*\"]}}},
  {\"Effect\":\"Allow\",\"Action\":[\"ses:SendEmail\"],\"Resource\":\"arn:aws:ses:$REGION:$ACCOUNT:identity/atlantacreativeexchange.com\",\"Condition\":{\"StringEquals\":{\"ses:FromAddress\":\"$FROM_EMAIL\"}}}]}"

say "Lambda $FN (nodejs20.x; index.mjs tokens.mjs ratelimit.mjs mail.mjs)"
ENV="Variables={USER_POOL_ID=$POOL,TABLE=$TABLE,FROM_EMAIL=$FROM_EMAIL,SITE_URL=$SITE_URL,LOGO_URL=$LOGO_URL,ALLOWED_ORIGIN=$ALLOWED_ORIGIN}"
if [ $PLAN = 1 ]; then
  echo "PLAN: zip -q -j <tmp>/auth.zip $SRC/index.mjs $SRC/tokens.mjs $SRC/ratelimit.mjs $SRC/mail.mjs"
  echo "PLAN (read-only lookup): aws lambda get-function --function-name $FN"
  echo "PLAN: aws lambda update-function-code (if $FN exists) else aws lambda create-function --runtime nodejs20.x --handler index.handler --timeout 15 --memory-size 256 --role arn:aws:iam::$ACCOUNT:role/$ROLE --environment $ENV"
else
  TMP="$(mktemp -d)"; (cd "$SRC" && zip -q -j "$TMP/auth.zip" index.mjs tokens.mjs ratelimit.mjs mail.mjs)
  if aws lambda get-function --function-name "$FN" --region $REGION >/dev/null 2>&1; then
    aws lambda update-function-code --function-name "$FN" --zip-file "fileb://$TMP/auth.zip" --region $REGION >/dev/null
    aws lambda wait function-updated --function-name "$FN" --region $REGION
    aws lambda update-function-configuration --function-name "$FN" --region $REGION --environment "$ENV" >/dev/null
  else
    [ $NEW_ROLE = 1 ] && sleep 10 # IAM role propagation
    aws lambda create-function --function-name "$FN" --region $REGION --runtime nodejs20.x --handler index.handler --timeout 15 --memory-size 256 \
      --role "arn:aws:iam::$ACCOUNT:role/$ROLE" --zip-file "fileb://$TMP/auth.zip" --environment "$ENV" >/dev/null
  fi
fi

say "API Gateway $API_ID: integration and public routes (no authorizer)"
INT_ID=$(lookup aws apigatewayv2 get-integrations --api-id $API_ID --region $REGION --no-paginate --query "Items[?IntegrationUri=='$FN_ARN'].IntegrationId | [0]" --output text)
if [ $PLAN = 1 ]; then
  run aws apigatewayv2 create-integration --api-id $API_ID --region $REGION --integration-type AWS_PROXY --payload-format-version 2.0 --integration-uri "$FN_ARN"
  INT_ID="<integration id>"
elif [ "$INT_ID" = "None" ] || [ -z "$INT_ID" ]; then
  INT_ID=$(aws apigatewayv2 create-integration --api-id $API_ID --region $REGION --integration-type AWS_PROXY --payload-format-version 2.0 \
    --integration-uri "$FN_ARN" --query IntegrationId --output text)
fi
if [ $PLAN = 1 ]; then
  run aws lambda add-permission --function-name "$FN" --statement-id apigw-auth --action lambda:InvokeFunction --principal apigateway.amazonaws.com --source-arn "arn:aws:execute-api:$REGION:$ACCOUNT:$API_ID/*/*/auth/*"
else
  aws lambda add-permission --function-name "$FN" --region $REGION --statement-id apigw-auth --action lambda:InvokeFunction \
    --principal apigateway.amazonaws.com --source-arn "arn:aws:execute-api:$REGION:$ACCOUNT:$API_ID/*/*/auth/*" >/dev/null 2>&1 || true
fi
have() { lookup aws apigatewayv2 get-routes --api-id $API_ID --region $REGION --no-paginate --query "Items[?RouteKey=='$1'].RouteId | [0]" --output text; }
for R in "POST /auth/forgot" "POST /auth/reset" "OPTIONS /auth/{proxy+}"; do
  if [ "$(have "$R")" = "None" ]; then
    run aws apigatewayv2 create-route --api-id $API_ID --region $REGION --route-key "$R" --target "integrations/$INT_ID" --authorization-type NONE --query RouteId --output text
  fi
done

[ $PLAN = 1 ] && echo "Plan only: no AWS calls were made."
echo "Done. Verify with the owner's test user as described in the portal-signin-modal design."
