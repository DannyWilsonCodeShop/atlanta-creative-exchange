#!/bin/bash
# =============================================================================
# ACE NDA feature: deploy (NOT run by the build task; review `--plan` first).
# Creates, idempotently: S3 bucket ace-nda-463470937777, DynamoDB table ACE-NDA,
# IAM role ACE-NDAHandlerRole, Lambda ACE-NDAHandler, and the /nda/admin/* routes
# on the existing HTTP API. Touches nothing owned by ACE-QuoteHandler or
# ACE-BookingHandler. See NDA-SETUP.md.
#   infra/deploy-nda.sh --plan   print what would be done, make no AWS calls
# =============================================================================
set -euo pipefail
PLAN=0; [ "${1:-}" = "--plan" ] && PLAN=1
REGION="us-east-1"; ACCOUNT="463470937777"; API_ID="zuq0ae5dqf"
BUCKET="ace-nda-463470937777"; TABLE="ACE-NDA"; FN="ACE-NDAHandler"; ROLE="ACE-NDAHandlerRole"
QUOTE_TABLE="Quote-7zcql4kvqrbfrax5eqpq3t3hmu-NONE"; FROM_EMAIL="info@atlantacreativeexchange.com"
TEMPLATE_KEY="nda/template/ACE_Mutual_NDA.pdf"; TEMPLATE_SRC="/Users/dannywilson/Documents/ACE Legal/ACE_Mutual_NDA_Final.pdf"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"; SRC="$SCRIPT_DIR/lambda/nda"
FN_ARN="arn:aws:lambda:$REGION:$ACCOUNT:function:$FN"

# run: execute the command, or in --plan mode only print it.
run() { if [ $PLAN = 1 ]; then echo "PLAN: $*"; else "$@"; fi; }
# say: print a step heading (both modes).
say() { echo "== $*"; }
# lookup: run a read-only AWS query; in --plan mode print it and return "None" (nothing found).
lookup() { if [ $PLAN = 1 ]; then echo "PLAN (read-only lookup): $*" >&2; echo None; else "$@"; fi; }

say "S3 bucket $BUCKET (private, encrypted, versioned, TLS only)"
if [ $PLAN = 1 ] || ! aws s3api head-bucket --bucket "$BUCKET" >/dev/null 2>&1; then
  run aws s3api create-bucket --bucket "$BUCKET" --region $REGION
fi
run aws s3api put-public-access-block --bucket "$BUCKET" --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
run aws s3api put-bucket-ownership-controls --bucket "$BUCKET" --ownership-controls 'Rules=[{ObjectOwnership=BucketOwnerEnforced}]'
run aws s3api put-bucket-encryption --bucket "$BUCKET" --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
run aws s3api put-bucket-versioning --bucket "$BUCKET" --versioning-configuration Status=Enabled
run aws s3api put-bucket-policy --bucket "$BUCKET" --policy "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Sid\":\"DenyInsecureTransport\",\"Effect\":\"Deny\",\"Principal\":\"*\",\"Action\":\"s3:*\",\"Resource\":[\"arn:aws:s3:::$BUCKET\",\"arn:aws:s3:::$BUCKET/*\"],\"Condition\":{\"Bool\":{\"aws:SecureTransport\":\"false\"}}}]}"
run aws s3api put-bucket-cors --bucket "$BUCKET" --cors-configuration '{"CORSRules":[{"AllowedOrigins":["https://admin.atlantacreativeexchange.com","http://localhost:5173"],"AllowedMethods":["PUT","GET","HEAD"],"AllowedHeaders":["content-type"],"MaxAgeSeconds":3000}]}'

say "DynamoDB table $TABLE"
if [ $PLAN = 1 ] || ! aws dynamodb describe-table --table-name "$TABLE" --region $REGION >/dev/null 2>&1; then
  run aws dynamodb create-table --table-name "$TABLE" --region $REGION --billing-mode PAY_PER_REQUEST \
    --attribute-definitions AttributeName=pk,AttributeType=S AttributeName=sk,AttributeType=S \
    --key-schema AttributeName=pk,KeyType=HASH AttributeName=sk,KeyType=RANGE
  run aws dynamodb wait table-exists --table-name "$TABLE" --region $REGION
fi

say "IAM role $ROLE (least privilege)"
NEW_ROLE=0
if [ $PLAN = 1 ] || ! aws iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
  NEW_ROLE=1
  run aws iam create-role --role-name "$ROLE" --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
  run aws iam attach-role-policy --role-name "$ROLE" --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
fi
run aws iam put-role-policy --role-name "$ROLE" --policy-name nda-access --policy-document "{
 \"Version\":\"2012-10-17\",\"Statement\":[
  {\"Effect\":\"Allow\",\"Action\":[\"dynamodb:GetItem\"],\"Resource\":\"arn:aws:dynamodb:$REGION:$ACCOUNT:table/$QUOTE_TABLE\"},
  {\"Effect\":\"Allow\",\"Action\":[\"dynamodb:GetItem\",\"dynamodb:PutItem\",\"dynamodb:UpdateItem\",\"dynamodb:DeleteItem\",\"dynamodb:Query\"],\"Resource\":\"arn:aws:dynamodb:$REGION:$ACCOUNT:table/$TABLE\"},
  {\"Effect\":\"Allow\",\"Action\":[\"s3:GetObject\",\"s3:PutObject\",\"s3:DeleteObject\"],\"Resource\":\"arn:aws:s3:::$BUCKET/nda/*\"},
  {\"Effect\":\"Allow\",\"Action\":[\"ses:SendRawEmail\"],\"Resource\":\"arn:aws:ses:$REGION:$ACCOUNT:identity/atlantacreativeexchange.com\",\"Condition\":{\"StringEquals\":{\"ses:FromAddress\":\"$FROM_EMAIL\"}}}]}"

say "Lambda $FN (nodejs20.x; index.mjs store.mjs mail.mjs)"
ENV="Variables={NDA_BUCKET=$BUCKET,NDA_TABLE=$TABLE,QUOTE_TABLE=$QUOTE_TABLE,FROM_EMAIL=$FROM_EMAIL,TEMPLATE_KEY=$TEMPLATE_KEY}"
if [ $PLAN = 1 ]; then
  echo "PLAN: zip -q -j <tmp>/nda.zip $SRC/index.mjs $SRC/store.mjs $SRC/mail.mjs"
  echo "PLAN: aws lambda update-function-code (if $FN exists) else aws lambda create-function --runtime nodejs20.x --handler index.handler --timeout 30 --memory-size 256 --role arn:aws:iam::$ACCOUNT:role/$ROLE --environment $ENV"
else
  TMP="$(mktemp -d)"; (cd "$SRC" && zip -q -j "$TMP/nda.zip" index.mjs store.mjs mail.mjs)
  if aws lambda get-function --function-name "$FN" --region $REGION >/dev/null 2>&1; then
    aws lambda update-function-code --function-name "$FN" --zip-file "fileb://$TMP/nda.zip" --region $REGION >/dev/null
    aws lambda wait function-updated --function-name "$FN" --region $REGION
    aws lambda update-function-configuration --function-name "$FN" --region $REGION --environment "$ENV" >/dev/null
  else
    [ $NEW_ROLE = 1 ] && sleep 10 # IAM role propagation
    aws lambda create-function --function-name "$FN" --region $REGION --runtime nodejs20.x --handler index.handler --timeout 30 --memory-size 256 \
      --role "arn:aws:iam::$ACCOUNT:role/$ROLE" --zip-file "fileb://$TMP/nda.zip" --environment "$ENV" >/dev/null
  fi
fi

say "API Gateway $API_ID: authorizer, integration, routes"
AUTH_ID=$(lookup aws apigatewayv2 get-authorizers --api-id $API_ID --region $REGION --query "Items[?Name=='ace-cognito'].AuthorizerId | [0]" --output text)
if [ $PLAN = 1 ]; then AUTH_ID="<ace-cognito authorizer id>"
elif [ "$AUTH_ID" = "None" ] || [ -z "$AUTH_ID" ]; then
  echo "Authorizer 'ace-cognito' not found on API $API_ID. Run deploy-booking.sh's authorizer setup first. Aborting." >&2; exit 1
fi
INT_ID=$(lookup aws apigatewayv2 get-integrations --api-id $API_ID --region $REGION --query "Items[?IntegrationUri=='$FN_ARN'].IntegrationId | [0]" --output text)
if [ $PLAN = 1 ]; then
  run aws apigatewayv2 create-integration --api-id $API_ID --region $REGION --integration-type AWS_PROXY --payload-format-version 2.0 --integration-uri "$FN_ARN"
  INT_ID="<integration id>"
elif [ "$INT_ID" = "None" ] || [ -z "$INT_ID" ]; then
  INT_ID=$(aws apigatewayv2 create-integration --api-id $API_ID --region $REGION --integration-type AWS_PROXY --payload-format-version 2.0 \
    --integration-uri "$FN_ARN" --query IntegrationId --output text)
fi
if [ $PLAN = 1 ]; then
  run aws lambda add-permission --function-name "$FN" --statement-id apigw-nda --source-arn "arn:aws:execute-api:$REGION:$ACCOUNT:$API_ID/*/*/nda/*"
else
  aws lambda add-permission --function-name "$FN" --region $REGION --statement-id apigw-nda --action lambda:InvokeFunction \
    --principal apigateway.amazonaws.com --source-arn "arn:aws:execute-api:$REGION:$ACCOUNT:$API_ID/*/*/nda/*" 2>/dev/null || true
fi
have() { lookup aws apigatewayv2 get-routes --api-id $API_ID --region $REGION --query "Items[?RouteKey=='$1'].RouteId | [0]" --output text; }
R="OPTIONS /nda/{proxy+}"
[ "$(have "$R")" = "None" ] && run aws apigatewayv2 create-route --api-id $API_ID --region $REGION --route-key "$R" --target "integrations/$INT_ID" --query RouteId --output text
for R in "POST /nda/admin/send" "POST /nda/admin/upload-url" "POST /nda/admin/confirm" "GET /nda/admin/list" \
         "GET /nda/admin/download-url" "POST /nda/admin/template-upload-url" "POST /nda/admin/template-confirm"; do
  [ "$(have "$R")" = "None" ] && run aws apigatewayv2 create-route --api-id $API_ID --region $REGION --route-key "$R" \
    --target "integrations/$INT_ID" --authorization-type JWT --authorizer-id "$AUTH_ID" --query RouteId --output text
done

say "Seed template $TEMPLATE_KEY (only if absent)"
if [ $PLAN = 1 ]; then
  echo "PLAN (read-only lookup): aws s3api head-object --bucket $BUCKET --key $TEMPLATE_KEY"
  echo "PLAN: aws s3 cp \"$TEMPLATE_SRC\" s3://$BUCKET/$TEMPLATE_KEY --content-type application/pdf  (only if absent)"
elif aws s3api head-object --bucket "$BUCKET" --key "$TEMPLATE_KEY" >/dev/null 2>&1; then
  echo "Template already present; leaving it alone."
else
  [ -f "$TEMPLATE_SRC" ] || { echo "Template source not found: $TEMPLATE_SRC" >&2; exit 1; }
  aws s3 cp "$TEMPLATE_SRC" "s3://$BUCKET/$TEMPLATE_KEY" --content-type application/pdf
fi
[ $PLAN = 1 ] && echo "Plan only: no AWS calls were made."
echo "Done. See NDA-SETUP.md for the safe verification recipe."
