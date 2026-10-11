# ACE Quote/Payments backend — deploy notes (READ BEFORE DEPLOYING)

## TL;DR
- **To deploy the backend, run `infra/deploy-live.sh`.**
- **NEVER run `infra/deploy.sh.STALE-DO-NOT-RUN`** (the old `deploy.sh`). It would break the live gateway. It now hard-aborts if run, but don't rely on that — just don't use it.

## What's actually running (the live system)
- A single **Lambda `ACE-QuoteHandler`** (Node 20, handler `index.handler`, source = `infra/lambda/quoteHandler.mjs` deployed as `index.mjs`) that **path-routes internally** on the request path.
- Behind HTTP **API Gateway `zuq0ae5dqf`** (us-east-1), one AWS_PROXY integration → the Lambda, with these POST routes:
  `/quote`, `/notify`, `/create-user`, `/subscribe`, `/send-quote`,
  `/stripe/create-checkout`, `/stripe/create-subscription`,
  `/stripe/create-plan-invoice`, `/stripe/installment-schedule`, `/stripe/webhook`.
- Stripe runs in **TEST mode** (`STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` are set on the Lambda env as test keys). Swap to live keys on the Lambda at go-live.
- The Lambda is deployed by hand via `update-function-code`; routes were added via `apigatewayv2 create-route`. `deploy-live.sh` does exactly this, idempotently.

## The drift (why the old script is dangerous)
The HTTP API `zuq0ae5dqf` is still *owned* by the CloudFormation stack **`ACE-QuoteSystem`** (`template.yaml`), but that stack describes an **abandoned original design**: `API Gateway → Step Functions (ACE-QuoteProcessor) → DynamoDB (ACE-Quotes)`, with only ONE route/integration. The live gateway was hand-rewired away from that to the Lambda above, and the Lambda is **not in the stack** (no CloudFormation tags on it).

Running the old `deploy.sh` does `cloudformation deploy` with `template.yaml`, which would **reconcile the gateway back to the stale design** — deleting all the hand-added routes and repointing the integration to Step Functions. That breaks `/quote`, `/notify`, and every `/stripe/*` route (payment plans, invoices, subscriptions). Hence it is quarantined.

Leftover stack resources (`ACE-QuoteProcessor` state machine, `ACE-Quotes` table, the Step Functions / API Gateway roles) are **unused by the live Lambda** (which uses different tables via `AMPLIFY_QUOTE_TABLE` etc.). They are harmless as-is; do not delete the stack (it owns the live gateway shell).

## Future work (deferred — do NOT do casually)
Proper fix = bring the live Lambda + real routes under IaC: rewrite `template.yaml` to the Lambda-routed architecture and `cloudformation import` the existing gateway/Lambda, then a no-op deploy. This is a careful, dedicated task — any slip deploys changes to live production (payment routes). Tracked as a follow-up; `deploy-live.sh` is the safe interim.
