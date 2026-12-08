#!/bin/bash
# =============================================================================
# ACE client demo: deploy IAM role ACE-DemoHandlerRole, Lambda ACE-DemoHandler,
# one integration and the /demo/* routes on the existing HTTP API.
# Touches nothing owned by other Lambdas. See DEMO-SETUP.md.
#   infra/deploy-demo.sh --plan   print what would be done, make no AWS calls
# =============================================================================
set -euo pipefail
PLAN=0; [ "${1:-}" = "--plan" ] && PLAN=1
REGION="us-east-1"; ACCOUNT="463470937777"; API_ID="zuq0ae5dqf"
BUCKET="ace-client-demos-463470937777"; FN="ACE-DemoHandler"; ROLE="ACE-DemoHandlerRole"
ORIGINS="https://admin.atlantacreativeexchange.com,https://portal.atlantacreativeexchange.com"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"; SRC="$SCRIPT_DIR/lambda/demo"
FN_ARN="arn:aws:lambda:$REGION:$ACCOUNT:function:$FN"

run() { if [ $PLAN = 1 ]; then echo "PLAN: $*"; else "$@"; fi; }
say() { echo "== $*"; }
lookup() { if [ $PLAN = 1 ]; then echo "PLAN (read-only lookup): $*" >&2; echo None; else "$@"; fi; }

if [ $PLAN = 0 ]; then
  [ "$(aws sts get-caller-identity --query Account --output text)" = "$ACCOUNT" ] || { echo "Wrong AWS account. Aborting." >&2; exit 1; }
fi

say "IAM role $ROLE (S3 read on demos/* only)"
NEW_ROLE=0
if [ $PLAN = 1 ] || ! aws iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
  NEW_ROLE=1
  run aws iam create-role --role-name "$ROLE" --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
  run aws iam attach-role-policy --role-name "$ROLE" --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
fi
run aws iam put-role-policy --role-name "$ROLE" --policy-name demo-s3-read --policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":[\"s3:GetObject\"],\"Resource\":\"arn:aws:s3:::$BUCKET/demos/*\"}]}"

say "Lambda $FN (nodejs20.x; auth.mjs manifest.mjs index.mjs only)"
ENV="Variables={DEMO_BUCKET=$BUCKET,ALLOWED_ORIGINS=\"$ORIGINS\"}"
if [ $PLAN = 1 ]; then
  echo "PLAN: zip -q -j <tmp>/demo.zip $SRC/auth.mjs $SRC/manifest.mjs $SRC/index.mjs"
  echo "PLAN: aws lambda create-function or update-function-code/configuration for $FN (256 MB, 10 s, env $ENV)"
else
  TMP="$(mktemp -d)"; (cd "$SRC" && zip -q -j "$TMP/demo.zip" auth.mjs manifest.mjs index.mjs)
  if aws lambda get-function --function-name "$FN" --region $REGION >/dev/null 2>&1; then
    aws lambda update-function-code --function-name "$FN" --zip-file "fileb://$TMP/demo.zip" --region $REGION >/dev/null
    aws lambda wait function-updated --function-name "$FN" --region $REGION
    aws lambda update-function-configuration --function-name "$FN" --region $REGION --environment "$ENV" >/dev/null
  else
    [ $NEW_ROLE = 1 ] && sleep 10
    aws lambda create-function --function-name "$FN" --region $REGION --runtime nodejs20.x --handler index.handler --timeout 10 --memory-size 256 \
      --role "arn:aws:iam::$ACCOUNT:role/$ROLE" --zip-file "fileb://$TMP/demo.zip" --environment "$ENV" >/dev/null
  fi
fi

say "API Gateway $API_ID: CORS check, integration, routes"
if [ $PLAN = 1 ]; then
  echo "PLAN (read-only): aws apigatewayv2 get-api (CORS is only extended if the portal origin is not already allowed)"
else
  CORS_ORIGINS=$(aws apigatewayv2 get-api --api-id $API_ID --region $REGION --query "CorsConfiguration.AllowOrigins" --output text)
  echo "CORS AllowOrigins now: $CORS_ORIGINS"
  case " $CORS_ORIGINS " in
    *" * "*|*" https://portal.atlantacreativeexchange.com "*) echo "Portal origin already allowed; CORS unchanged." ;;
    *) echo "Portal origin missing: add it manually after reviewing the CORS config." >&2; exit 1 ;;
  esac
fi
AUTH_ID=$(lookup aws apigatewayv2 get-authorizers --api-id $API_ID --region $REGION --no-paginate --query "Items[?Name=='ace-cognito'].AuthorizerId | [0]" --output text)
if [ $PLAN = 1 ]; then AUTH_ID="<ace-cognito authorizer id>"
elif [ "$AUTH_ID" = "None" ] || [ -z "$AUTH_ID" ]; then echo "Authorizer 'ace-cognito' not found. Aborting." >&2; exit 1; fi
INT_ID=$(lookup aws apigatewayv2 get-integrations --api-id $API_ID --region $REGION --no-paginate --query "Items[?IntegrationUri=='$FN_ARN'].IntegrationId | [0]" --output text)
if [ $PLAN = 1 ]; then
  run aws apigatewayv2 create-integration --api-id $API_ID --region $REGION --integration-type AWS_PROXY --payload-format-version 2.0 --integration-uri "$FN_ARN"
  INT_ID="<integration id>"
elif [ "$INT_ID" = "None" ] || [ -z "$INT_ID" ]; then
  INT_ID=$(aws apigatewayv2 create-integration --api-id $API_ID --region $REGION --integration-type AWS_PROXY --payload-format-version 2.0 \
    --integration-uri "$FN_ARN" --query IntegrationId --output text)
fi
if [ $PLAN = 1 ]; then
  run aws lambda add-permission --function-name "$FN" --statement-id apigw-demo --source-arn "arn:aws:execute-api:$REGION:$ACCOUNT:$API_ID/*/*/demo/*"
else
  aws lambda add-permission --function-name "$FN" --region $REGION --statement-id apigw-demo --action lambda:InvokeFunction \
    --principal apigateway.amazonaws.com --source-arn "arn:aws:execute-api:$REGION:$ACCOUNT:$API_ID/*/*/demo/*" >/dev/null 2>&1 || true
fi
have() { lookup aws apigatewayv2 get-routes --api-id $API_ID --region $REGION --no-paginate --query "Items[?RouteKey=='$1'].RouteId | [0]" --output text; }
R="OPTIONS /demo/{proxy+}"
[ "$(have "$R")" = "None" ] && run aws apigatewayv2 create-route --api-id $API_ID --region $REGION --route-key "$R" --target "integrations/$INT_ID" --query RouteId --output text
for R in "GET /demo/client/mine" "GET /demo/admin/list" "GET /demo/admin/get"; do
  [ "$(have "$R")" = "None" ] && run aws apigatewayv2 create-route --api-id $API_ID --region $REGION --route-key "$R" \
    --target "integrations/$INT_ID" --authorization-type JWT --authorizer-id "$AUTH_ID" --query RouteId --output text
done
[ $PLAN = 1 ] && echo "Plan only: no AWS calls were made."
echo "Done."
