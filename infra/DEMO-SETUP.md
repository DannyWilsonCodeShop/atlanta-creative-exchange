# Client demo storage setup

Private S3 bucket that holds client demo content (manifests and images).
Account 463470937777, region us-east-1. Content never goes in git.

## Verify the account

```bash
aws sts get-caller-identity   # Account must be 463470937777
```

## Create the bucket (S3 bucket)

```bash
B=ace-client-demos-463470937777

# Skip if it already exists in this account
aws s3api head-bucket --bucket $B 2>&1
aws s3api create-bucket --bucket $B --region us-east-1

aws s3api put-public-access-block --bucket $B \
  --public-access-block-configuration \
  BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true

aws s3api put-bucket-encryption --bucket $B \
  --server-side-encryption-configuration \
  '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'

aws s3api put-bucket-versioning --bucket $B \
  --versioning-configuration Status=Enabled

aws s3api put-bucket-policy --bucket $B --policy '{"Version":"2012-10-17","Statement":[{"Sid":"DenyInsecureTransport","Effect":"Deny","Principal":"*","Action":"s3:*","Resource":["arn:aws:s3:::ace-client-demos-463470937777","arn:aws:s3:::ace-client-demos-463470937777/*"],"Condition":{"Bool":{"aws:SecureTransport":"false"}}}]}'

aws s3api put-bucket-cors --bucket $B --cors-configuration '{"CORSRules":[{"AllowedOrigins":["https://admin.atlantacreativeexchange.com","https://portal.atlantacreativeexchange.com"],"AllowedMethods":["GET","HEAD"],"AllowedHeaders":["*"],"MaxAgeSeconds":3000}]}'
```

## Verify

```bash
aws s3api get-public-access-block --bucket $B   # all four true
aws s3api get-bucket-encryption --bucket $B     # AES256
aws s3api get-bucket-versioning --bucket $B     # Enabled
aws s3api get-bucket-policy --bucket $B --query Policy --output text
aws s3api get-bucket-cors --bucket $B
```

## Layout

- `demos/index.json`
- `demos/{demoId}/manifest.json`
- `demos/{demoId}/before.jpg`
- `demos/{demoId}/themes/{themeId}.jpg`

## Lambda package
The deploy zip contains only the runtime modules: `auth.mjs`, `manifest.mjs` and `index.mjs`. Do not zip `package.json`, `node_modules` or `*.test.mjs`; they exist only for local tests (fast-check). The AWS SDK comes from the Node 20 runtime.

## Deploy the Lambda and routes
```bash
bash infra/deploy-demo.sh --plan   # print the steps, no AWS calls
bash infra/deploy-demo.sh          # create/update role, Lambda, integration, routes
```
Creates `ACE-DemoHandlerRole` (basic execution plus inline `demo-s3-read`: `s3:GetObject` on `demos/*` only), Lambda `ACE-DemoHandler` (nodejs20.x, 256 MB, 10 s), one AWS_PROXY integration, JWT routes `GET /demo/client/mine`, `GET /demo/admin/list`, `GET /demo/admin/get`, and the unauthenticated `OPTIONS /demo/{proxy+}`. The script is safe to rerun. It does not change API CORS: the API already allows origin `*` (headers authorization and content-type; methods GET, POST, PUT, OPTIONS), which covers the portal origin.

Quick checks:
```bash
curl -s -o /dev/null -w "%{http_code}\n" https://zuq0ae5dqf.execute-api.us-east-1.amazonaws.com/demo/client/mine   # 401
aws logs tail /aws/lambda/ACE-DemoHandler --since 15m
```
