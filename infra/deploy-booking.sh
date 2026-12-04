#!/bin/bash
# =============================================================================
# ACE call booking: deploy (NOT run by the build task; review before use).
# Creates, idempotently: DynamoDB table ACE-Booking, IAM role, Lambda
# ACE-BookingHandler, and the /booking/* routes on the existing HTTP API.
# Touches nothing owned by ACE-QuoteHandler. See BOOKING-SETUP.md.
# =============================================================================
set -euo pipefail
REGION="us-east-1"; ACCOUNT="463470937777"; API_ID="zuq0ae5dqf"
TABLE="ACE-Booking"; FN="ACE-BookingHandler"; ROLE="ACE-BookingHandlerRole"
USER_POOL_ID="us-east-1_tWSqSwGLe"; SECRET_NAME="ace/google-calendar"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"; SRC="$SCRIPT_DIR/lambda/booking"

aws dynamodb describe-table --table-name "$TABLE" --region $REGION >/dev/null 2>&1 || {
  aws dynamodb create-table --table-name "$TABLE" --region $REGION --billing-mode PAY_PER_REQUEST \
    --attribute-definitions AttributeName=pk,AttributeType=S AttributeName=sk,AttributeType=S \
    --key-schema AttributeName=pk,KeyType=HASH AttributeName=sk,KeyType=RANGE
  aws dynamodb wait table-exists --table-name "$TABLE" --region $REGION
  aws dynamodb update-time-to-live --table-name "$TABLE" --region $REGION --time-to-live-specification Enabled=true,AttributeName=ttl
}

if ! aws iam get-role --role-name "$ROLE" >/dev/null 2>&1; then
  aws iam create-role --role-name "$ROLE" --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}'
  aws iam attach-role-policy --role-name "$ROLE" --policy-arn arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole
fi
aws iam put-role-policy --role-name "$ROLE" --policy-name booking-access --policy-document "{
 \"Version\":\"2012-10-17\",\"Statement\":[
  {\"Effect\":\"Allow\",\"Action\":[\"dynamodb:GetItem\",\"dynamodb:PutItem\",\"dynamodb:UpdateItem\",\"dynamodb:DeleteItem\",\"dynamodb:Query\"],\"Resource\":\"arn:aws:dynamodb:$REGION:$ACCOUNT:table/$TABLE\"},
  {\"Effect\":\"Allow\",\"Action\":[\"ses:SendRawEmail\"],\"Resource\":\"*\"},
  {\"Effect\":\"Allow\",\"Action\":[\"sms-voice:SendTextMessage\"],\"Resource\":\"*\"},
  {\"Effect\":\"Allow\",\"Action\":[\"secretsmanager:GetSecretValue\"],\"Resource\":\"arn:aws:secretsmanager:$REGION:$ACCOUNT:secret:$SECRET_NAME-*\"}]}"

TMP="$(mktemp -d)"; (cd "$SRC" && zip -q -j "$TMP/booking.zip" index.mjs slots.mjs store.mjs meeting.mjs notify.mjs)
ENV="Variables={BOOKING_TABLE=$TABLE,GOOGLE_SECRET_ID=$SECRET_NAME,OWNER_EMAIL=wilson.danny@me.com,OWNER_PHONE=+14048037330,FROM_EMAIL=info@atlantacreativeexchange.com}"
if aws lambda get-function --function-name "$FN" --region $REGION >/dev/null 2>&1; then
  aws lambda update-function-code --function-name "$FN" --zip-file "fileb://$TMP/booking.zip" --region $REGION >/dev/null
else
  sleep 10 # IAM role propagation
  aws lambda create-function --function-name "$FN" --region $REGION --runtime nodejs20.x --handler index.handler --timeout 20 --memory-size 256 \
    --role "arn:aws:iam::$ACCOUNT:role/$ROLE" --zip-file "fileb://$TMP/booking.zip" --environment "$ENV" >/dev/null
fi
FN_ARN="arn:aws:lambda:$REGION:$ACCOUNT:function:$FN"

# JWT authorizer for the admin routes (Cognito access tokens). Audience = the admin app client id.
AUTH_ID=$(aws apigatewayv2 get-authorizers --api-id $API_ID --region $REGION --query "Items[?Name=='ace-cognito'].AuthorizerId | [0]" --output text)
if [ "$AUTH_ID" = "None" ] || [ -z "$AUTH_ID" ]; then
  : "${USER_POOL_CLIENT_ID:?set USER_POOL_CLIENT_ID to the admin app Cognito app client id}"
  AUTH_ID=$(aws apigatewayv2 create-authorizer --api-id $API_ID --region $REGION --name ace-cognito --authorizer-type JWT \
    --identity-source '$request.header.Authorization' \
    --jwt-configuration "Audience=$USER_POOL_CLIENT_ID,Issuer=https://cognito-idp.$REGION.amazonaws.com/$USER_POOL_ID" --query AuthorizerId --output text)
fi

INT_ID=$(aws apigatewayv2 create-integration --api-id $API_ID --region $REGION --integration-type AWS_PROXY --payload-format-version 2.0 \
  --integration-uri "$FN_ARN" --query IntegrationId --output text)
aws lambda add-permission --function-name "$FN" --region $REGION --statement-id apigw-booking --action lambda:InvokeFunction \
  --principal apigateway.amazonaws.com --source-arn "arn:aws:execute-api:$REGION:$ACCOUNT:$API_ID/*/*/booking/*" 2>/dev/null || true

have() { aws apigatewayv2 get-routes --api-id $API_ID --region $REGION --query "Items[?RouteKey=='$1'].RouteId | [0]" --output text; }
for R in "GET /booking/slots" "POST /booking/reserve" "OPTIONS /booking/{proxy+}"; do
  [ "$(have "$R")" = "None" ] && aws apigatewayv2 create-route --api-id $API_ID --region $REGION --route-key "$R" --target "integrations/$INT_ID" >/dev/null
done
for R in "GET /booking/admin/config" "PUT /booking/admin/config" "GET /booking/admin/slots" "POST /booking/admin/block" \
         "POST /booking/admin/extra" "GET /booking/admin/bookings" "POST /booking/admin/cancel"; do
  [ "$(have "$R")" = "None" ] && aws apigatewayv2 create-route --api-id $API_ID --region $REGION --route-key "$R" \
    --target "integrations/$INT_ID" --authorization-type JWT --authorizer-id "$AUTH_ID" >/dev/null
done
echo "Done. Store the Google credentials in secret $SECRET_NAME (see BOOKING-SETUP.md)."
