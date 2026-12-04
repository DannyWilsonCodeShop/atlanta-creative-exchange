# NDA feature: setup

Lets the admin site email the mutual NDA to a lead, keep the signed copy, and show a history. Backed by the Lambda `ACE-NDAHandler` on the existing HTTP API (`zuq0ae5dqf`).

## What `infra/deploy-nda.sh` creates (idempotent)

- S3 bucket `ace-nda-463470937777`: Block Public Access (all four), default AES256 encryption, bucket-owner-enforced, versioning on, policy denying non-TLS, CORS for `https://admin.atlantacreativeexchange.com` and `http://localhost:5173`.
- DynamoDB table `ACE-NDA` (pk `pk`, sk `sk`, on-demand). Rows: pk `NDA`, sk `<createdAt>#<ndaId>`.
- IAM role `ACE-NDAHandlerRole`: basic Lambda logging; GetItem on the Quote table; GetItem/PutItem/UpdateItem/DeleteItem/Query on `ACE-NDA`; Get/Put/DeleteObject on `ace-nda-463470937777/nda/*`; `ses:SendRawEmail` on the `atlantacreativeexchange.com` identity only when the From address is `info@atlantacreativeexchange.com`.
- Lambda `ACE-NDAHandler` (nodejs20.x; files `index.mjs store.mjs mail.mjs`). Env: `NDA_BUCKET`, `NDA_TABLE`, `QUOTE_TABLE`, `FROM_EMAIL`, `TEMPLATE_KEY`.
- One integration for the Lambda (reused if it already exists), the invoke permission, and the routes below. It looks up the JWT authorizer named `ace-cognito` and aborts if it is missing.
- Seeds the template from `/Users/dannywilson/Documents/ACE Legal/ACE_Mutual_NDA_Final.pdf` only when the S3 key is absent.

Run `infra/deploy-nda.sh --plan` first. It prints every action and makes no AWS calls.

## Routes

All are JWT-protected (authorizer `ace-cognito`) and the handler also requires the Cognito group `owner` or `manager` (401 without a token, 403 for other groups). `OPTIONS /nda/{proxy+}` is open for CORS preflight.

| Route | Body / query | Success response |
| --- | --- | --- |
| `POST /nda/admin/send` | `{leadId, dryRun?}` | `{success, ndaId, to, sentAt}`; with `dryRun:true`: `{dryRun, to, subject, attachmentBytes}` and nothing is sent or recorded |
| `POST /nda/admin/upload-url` | `{leadId, kind:'signed'\|'client', size}` | `{ndaId, uploadUrl, headers:{'Content-Type':'application/pdf'}, expiresIn:300}` |
| `POST /nda/admin/confirm` | `{ndaId}` | `{success, ndaId, nda, leadStatus}` |
| `GET /nda/admin/list?leadId=` | optional `leadId` | `{items:[...], leadStatus?}` (`leadStatus` only with `leadId`) |
| `GET /nda/admin/download-url?ndaId=` | `ndaId` | `{url, expiresIn:300}` |
| `POST /nda/admin/template-upload-url` | `{size}` | `{uploadId, uploadUrl, headers, expiresIn:300}` |
| `POST /nda/admin/template-confirm` | `{uploadId}` | `{success:true}` |

The recipient of `send` is always the email stored on the Quote. Any `email` or `to` in the request is ignored. Uploads are PDF only, 1 byte to 10 MB (10485760).

## Replace the NDA template

In the admin site use "Replace NDA template", or from a terminal:

```
aws s3 cp new.pdf s3://ace-nda-463470937777/nda/template/ACE_Mutual_NDA.pdf --content-type application/pdf
```

Versioning is on, so the previous template stays recoverable.

## Deploy and code-only update

Full deploy (owner approval needed): `infra/deploy-nda.sh`.

Code-only update after the first deploy:

```
cd infra/lambda/nda && zip -q -j /tmp/nda.zip index.mjs store.mjs mail.mjs
aws lambda update-function-code --function-name ACE-NDAHandler --zip-file fileb:///tmp/nda.zip --region us-east-1
```

Do not re-run `deploy-booking.sh`.

## Tests

`node --test infra/lambda/nda/nda.test.mjs` (no AWS, no network). To run every suite on Node 22, pass globs: `node --test infra/lambda/*.test.mjs infra/lambda/*/*.test.mjs`.

## Safe verification after deploy

1. `curl` every `/nda/admin/*` route with no token and with a garbage token: expect 401.
2. `aws lambda invoke` with synthetic API Gateway events: no claims gives 401; group `crew` gives 403; group `owner` with `dryRun:true` on a test lead returns the stored email and `attachmentBytes` equal to the template size, with no SES send.
3. Add a temporary Quote row with `aws dynamodb put-item` on `Quote-7zcql4kvqrbfrax5eqpq3t3hmu-NONE` (email `wilson.danny@me.com`, id `nda-test-<timestamp>`, name "NDA Test"). Invoke a real send once and confirm one email with the PDF arrives. Invoke upload-url, PUT a tiny valid PDF with curl, confirm, list, and download-url (curl GET returns the bytes). Confirm a non-PDF upload is rejected.
4. Clean up: delete the temporary Quote item, the test `ACE-NDA` rows and the test S3 objects. Check `aws s3api get-public-access-block` shows all true and `get-bucket-encryption` shows AES256.
5. Log in to the admin site once and check the UI.
