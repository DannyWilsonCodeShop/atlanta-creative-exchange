# ACE call booking: setup

Code: `infra/lambda/booking/` (Lambda ACE-BookingHandler), `book.html/.css/.js` (public page), admin page `ace-platform/src/pages/Availability.tsx`.
Deploy: review then run `infra/deploy-booking.sh` (creates table ACE-Booking, role, Lambda, `/booking/*` routes, JWT authorizer). Tests: `node --test infra/lambda/booking/booking.test.mjs`.

Before booking links go out: if the API Gateway CORS config is set on the API itself, make sure it allows the origins `https://atlantacreativeexchange.com` and `https://admin.atlantacreativeexchange.com`, methods GET/POST/PUT/OPTIONS and headers Content-Type, Authorization. SES must be able to send from info@atlantacreativeexchange.com (verified domain) and the account must be out of the SES sandbox for prospect emails.

## Google Meet and calendar setup (one time, about 20 minutes)

You need a Google Workspace super admin login for atlantacreativeexchange.com.

1. Go to console.cloud.google.com, signed in as the Workspace admin. Click the project picker, then New Project. Name it "ACE Booking" and create it.
2. In that project open APIs & Services, Library. Search "Google Calendar API" and click Enable.
3. Open IAM & Admin, Service Accounts, Create service account. Name it `ace-booking`. Skip the optional role and user-access steps and finish.
4. Open the new service account. On the Details tab, copy the numeric **Unique ID** (the "client ID"). Under Keys, click Add key, Create new key, JSON. A JSON file downloads. Treat it like a password.
5. Go to admin.google.com, Security, Access and data control, API controls, Manage Domain Wide Delegation, Add new. Paste the Client ID from step 4 and, as the OAuth scope, exactly: `https://www.googleapis.com/auth/calendar.events`. Authorize.
6. In AWS (us-east-1) open Secrets Manager, Store a new secret, type "Other type of secret", Plaintext. Paste the downloaded JSON, then add two fields at the end of the object: `"impersonate": "info@atlantacreativeexchange.com"` and `"calendarId": "primary"`. Name the secret exactly `ace/google-calendar`.
7. Delete the downloaded JSON file from your computer.
8. IAM permission: the Lambda role `ACE-BookingHandlerRole` needs `secretsmanager:GetSecretValue` on `arn:aws:secretsmanager:us-east-1:463470937777:secret:ace/google-calendar-*`. The deploy script adds it. The Lambda reads the secret name from env var `GOOGLE_SECRET_ID`.

Domain-wide delegation can take up to a few minutes (rarely longer) to take effect. Until the secret exists, or if Google rejects a call, bookings still succeed: the call becomes a phone call and the SES email carries an .ics attachment. The admin Bookings list shows "Phone call" for those.
If your Workspace org blocks service account key creation (org policy "Disable service account key creation"), tell me and we switch to an OAuth refresh token, which the code also supports (`client_id`, `client_secret`, `refresh_token` in the same secret).

## Behavior notes

- Slots are every 35 minutes inside each weekly window (30-minute call + 5-minute buffer); a call must end by the window end. Minimum notice defaults to **Next day**: no same-day bookings, and the earliest slot is 00:00 Eastern on the next calendar day (DST-safe). In admin you can switch to **Hours of notice** with a number; saved configs that only have a numeric notice (`minNoticeMin`, or legacy `minNoticeHours`) keep working as hours. The booking page shows the next 7 (or 14) days starting from that first day.
- Each booking locks 35 minutes in 5-minute cells with one DynamoDB transaction, so overlapping or duplicate bookings fail atomically.
- Google event: title "Atlanta Creative Exchange: App Planning Call", prospect added as attendee, `sendUpdates=all`. Cancel deletes the event with `sendUpdates=all`.
- Rate limit: 5 booking attempts per IP per hour. Honeypot field `honeypot` silently drops bots.
- Booking page link: `https://atlantacreativeexchange.com/book.html`.

## 1-hour reminders
Booking creates a one-time EventBridge Scheduler schedule (group `ace-booking-reminders`, name `ace-rem-<bookingId>`) that invokes the Lambda 1 hour before the call with `{action:"reminder",bookingId,start}`. It emails the prospect and texts the owner. Env vars: `REMINDER_SCHEDULER_ROLE_ARN` (role `ACE-BookingReminderSchedulerRole`, needs `lambda:InvokeFunction` on the handler), `REMINDER_SCHEDULE_GROUP` (default `ace-booking-reminders`), `REMINDER_TARGET_ARN` (default the ACE-BookingHandler ARN). The Lambda role needs `scheduler:CreateSchedule`, `scheduler:DeleteSchedule` and `iam:PassRole` on the scheduler role. `@aws-sdk/client-scheduler` is bundled in the nodejs20.x runtime.

### Reminder setup commands (run once, us-east-1, account 463470937777)
```bash
aws scheduler create-schedule-group --name ace-booking-reminders --region us-east-1
aws iam create-role --role-name ACE-BookingReminderSchedulerRole --assume-role-policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"scheduler.amazonaws.com"},"Action":"sts:AssumeRole","Condition":{"StringEquals":{"aws:SourceAccount":"463470937777"}}}]}'
aws iam put-role-policy --role-name ACE-BookingReminderSchedulerRole --policy-name invoke-booking-handler --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"lambda:InvokeFunction","Resource":"arn:aws:lambda:us-east-1:463470937777:function:ACE-BookingHandler"}]}'
aws iam put-role-policy --role-name ACE-BookingHandlerRole --policy-name booking-reminder-scheduler --policy-document '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["scheduler:CreateSchedule","scheduler:DeleteSchedule"],"Resource":"arn:aws:scheduler:us-east-1:463470937777:schedule/ace-booking-reminders/*"},{"Effect":"Allow","Action":"iam:PassRole","Resource":"arn:aws:iam::463470937777:role/ACE-BookingReminderSchedulerRole","Condition":{"StringEquals":{"iam:PassedToService":"scheduler.amazonaws.com"}}}]}'
# the zip must include reminder.mjs
cd infra/lambda/booking && zip -j /tmp/booking.zip index.mjs slots.mjs store.mjs meeting.mjs notify.mjs reminder.mjs
aws lambda update-function-code --function-name ACE-BookingHandler --region us-east-1 --zip-file fileb:///tmp/booking.zip
# read current env (get-function-configuration), merge these three, then update-function-configuration --environment file://env.json:
#   REMINDER_SCHEDULER_ROLE_ARN=arn:aws:iam::463470937777:role/ACE-BookingReminderSchedulerRole
#   REMINDER_SCHEDULE_GROUP=ace-booking-reminders
#   REMINDER_TARGET_ARN=arn:aws:lambda:us-east-1:463470937777:function:ACE-BookingHandler
```
Do not re-run `deploy-booking.sh` for code updates (it adds a duplicate API integration).
## Personal booking links (Book a call)
Booking needs a personal link `https://atlantacreativeexchange.com/book.html#t=<token>`. The info form (ACE-QuoteHandler) creates it on submit and returns it as `bookingUrl`; the admin lead page "Copy booking link" creates or reuses one. The token is `HMAC-SHA256(BOOKING_TOKEN_SECRET, 'ace-booking-link:' + leadId)` (base64url, 256 bits); only `sha256(token)` is stored, as `pk TOKEN#<hash>, sk lead` in ACE-Booking (leadId, first/last name, email, phone; `bookingId`/`bookingStart` while a call is booked). The token sits in the URL fragment, so it is not sent in requests or Referer headers.
- Routes (booking integration): public `POST /booking/link` `{token}` -> prefill + booked call (30 lookups per IP per hour); `POST /booking/reserve` now needs `{token}` (403 `invalid_link`, 409 `already_booked`); owner `POST /booking/admin/booking-link` `{leadId}` -> `{url, created}` (JWT authorizer).
- Env: `BOOKING_TOKEN_SECRET` (the same random value, at least 32 bytes, on both ACE-BookingHandler and ACE-QuoteHandler). Unset on the quote Lambda: quotes work, no link. Unset on the booking Lambda: Copy booking link returns 503.
- Revoking: tokens derive from the lead id, so one link cannot be revoked alone. Changing `BOOKING_TOKEN_SECRET` on both Lambdas invalidates every issued link (Copy booking link then issues new ones; stored old hashes simply stop matching new links).
- IAM: the ACE-QuoteHandler role needs `infra/lambda/booking/quote-token-policy.json` (PutItem on ACE-Booking, TOKEN# keys only).
- Zip: `zip -j /tmp/booking.zip index.mjs slots.mjs store.mjs meeting.mjs notify.mjs reminder.mjs leads.mjs token.mjs`.
- A link works until the person books; then it shows the booked call. Cancelling the booking frees the link again.
