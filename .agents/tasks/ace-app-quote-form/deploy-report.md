# Deploy report: ACE app/website quote form

Nothing below has been run. No deploy, push or real SES/SMS/table write happened.

## Verification done
- Lambda: `node --test *.test.mjs` in infra/lambda: 43 pass, 0 fail.
- Admin: `npm run build` OK, `npm test` 127 pass.
- Headless Chrome (mocked fetch) on index.html and faq.html at 390x844 and 1440x900: ALL PASS.
- Field contract: every key the form sends (currentWebsite, businessOffer, targetCustomers, preferredContact, bestCallTime, digitalServices, features, hasExisting, existingUrl, timeline, digitalBudget, howHeard, digitalNotes, projectDescription) appears in quoteHandler.mjs, the admin schema (amplify/data/resource.ts) and the admin queries (src/utils/api.ts). No seam fixes were needed.

## What needs deploying (in this order)
1. Lambda: `cd "/Users/dannywilson/DevOps/Atlanta Creative Exchange/infra" && ./deploy-live.sh` (read infra/README-DEPLOY.md first; never run deploy.sh.STALE-DO-NOT-RUN). Uploads quoteHandler.mjs as index.mjs to ACE-QuoteHandler.
2. Admin: push ace-platform main so Amplify deploys the schema change and UI. Do this with or before the site push, otherwise new fields are saved but not shown.
3. Site: `git push origin main` in the Atlanta Creative Exchange repo (Amplify deploys on push).

## Open points
- Budget range wording in the select (Not sure yet, show me packages / Keep it lean / Mid-range / Full custom build / Prefer not to say), and whether ranges count as "showing prices".
- Prospect confirmation email text as drafted.
- "Send quote to client" for app projects: it sends event-shaped data and terms (eventType, eventDates, venue, event deposit wording). The `/send-quote` route also runs after the spam filter in quoteHandler.mjs, so its body (no first/last name) is filtered and the handler returns success without sending, while the admin shows "Quote sent". Needs a rework: route above the filter as `/notify` is, a project-shaped template, and deposit/payment terms for app work.
- The owner email "View Full Details" link points to `http://localhost:3000/quotes/<id>`; it needs the real admin URL.
- PRICING_GUIDE keeps event and digital prices; only the event prompt uses it now.
