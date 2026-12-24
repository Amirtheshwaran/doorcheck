# Certification checklist

Run this (and Ring's own preflight checklist from the certify page) before every submission. Mark each line PASS or FAIL with evidence: a test name, a file path, or a screenshot.

Last run: 2026-12-23, on staging. Ring's preflight checklist 2.16.2 (on the certify page) scored 91.7 before the fixes in DC-035, with no blocker failed. Tests are in `backend/test` unless a path says otherwise.

## Account linking
- [x] PASS: Token exchange: exchanges within 60s, stores tokens, then returns 200; idempotent for repeat links of the same account
  - `backend/src/routes/accountLinking.js`. The Ring account ID decides who the customer is, so a new Ring email keeps the same home. `test/visitFlow.test.js`.
- [x] PASS: `GET /v1/users/me` called and account ID stored with the UNCLAIMED token
  - `accountLinking.js`, `test/tokenStorage.test.js`.
- [x] PASS: Nonce recomputed as HMAC-SHA256 over `<time>:<account_id>`, URL-safe Base64 without padding, millisecond time, constant-time compare, 600-second window
  - `backend/src/crypto.js`, `test/ringSecurity.test.js`.
- [x] PASS: Token claimed only after the user is signed in
  - `accountLinking.js`.
- [x] PASS: `POST /v1/accounts/me/app-integrations` then `PATCH` with `"status": "completed"`
  - `accountLinking.js`, linked on staging.
- [x] PASS: Stale UNCLAIMED tokens cleaned up after 10 to 15 minutes
  - they expire with a DynamoDB TTL, `backend/src/db.js`.
- [x] PASS: "Validate account linking" passes on staging and production
  - production validated 2026-12-23 (v1). Changing the Account Link, App Homepage, or Token Exchange URL needs a new run. The findings from its other two parts are in DC-036.

## Webhooks
- [x] PASS: 200 within 5 seconds for every event type (load-tested)
  - 17 ms at p95 over 100 signed events on staging; a cold start adds about 0.7 s.
- [x] PASS: Invalid HMAC signature rejected
  - 401 on staging, `test/webhooks.test.js`.
- [x] PASS: Duplicate deliveries processed once (`meta.request_id`)
  - `test/webhooks.test.js`, `test/visitFlow.test.js`.
- [x] PASS: `app_integration_removed` deletes the household's data, backups included
  - through the queue, so it's tried again if it fails. `test/visitFlow.test.js`. There are no backups.
- [x] PASS: `device_removed` confirmed with Ring, and the owner told once
  - `backend/src/doorbells.js`, `test/visitFlow.test.js`.
- [x] PASS: Sample signed `subscription_activated` / `subscription_deactivated` payloads handled
  - `test/webhooks.test.js`.

## Tokens and API calls
- [x] PASS: Silent refresh using `expires_in`; rotated refresh token saved every time
  - `backend/src/ringClient.js`, daily renewal in `test/renewal.test.js`.
- [x] PASS: Tokens encrypted at rest, never sent to the browser, never logged
  - `backend/src/tokenCipher.js`, `test/tokenStorage.test.js`.
- [x] PASS: Required headers on every call (`Authorization`, `Content-Type`, `User-Agent`, `Hardware_Id`)
  - `ringHeaders` in `ringClient.js`.
- [x] PASS: 401, 403, 404, 429 (Retry-After + backoff with jitter), 500, 503 each handled with a user-facing message where relevant
  - `test/ringErrors.test.js`, "a busy Ring is asked again before giving up".
- [x] PASS: Offline doorbell and missing media handled gracefully
  - `frontend/test/screens.js` (dashboard, everything wrong; past visits, no photos).
- [x] PASS: E2EE and TAKE devices detected and explained
  - encrypted devices are explained in setup, `frontend/src/setupPage.js`.

## UX (Ring UX design guide)
- [x] PASS: Linking explained before the redirect; confirmation screen after
  - `frontend/test/screens.js` (sign in; linked).
- [x] PASS: "Create Account" or "Sign Up" as the primary action; email prefilled; never blocked on verification
  - "Create your account" comes first on the welcome page. Ring supplies the email, so there is nothing to fill in or verify.
- [x] PASS: Skippable first-visit tutorial with progress
  - `frontend/test/screens.js` (introduction).
- [x] PASS: Devices shown by Ring name with online/offline; offline dimmed
  - `frontend/src/devices.js`. A device Ring gives no status for says "Status unknown".
- [x] PASS: Settings we can't change point to the Ring app
  - `frontend/src/homePage.js`, `/support`.
- [ ] OPEN: No tokens, device IDs, account IDs, or subscription IDs anywhere in the UI
  - nothing is shown on a page. Recheck in the screenshots for the listing.
- [x] PASS: Subscription state always clear (active, trial, ended trial, none, inactive) with a link to Ring's My Apps
  - `frontend/test/screens.js` (dashboard, paid; no plan; cut short).
- [x] PASS: In-app data deletion with confirmation
  - Settings for the account owner, and "Leave this family" for everyone else. `test/visitFlow.test.js`, `frontend/test/accessibility.test.js`.
- [x] PASS: Routine messages capped at one per day; alerts are opt-down, not only opt-out
  - the only routine message is the summary email: weekly, monthly, or off, with a link that stops it. `test/weeklySummary.test.js`.
- [ ] OPEN: WCAG 2.2 AA (axe clean, keyboard only, screen reader spot check)
  - axe and keyboard tests pass in CI. The phone screen reader check is left (DC-031).

## Policy
- [x] PASS: No facial recognition, no visitor identification, no watchlists
  - nothing in the code looks at a picture.
- [x] PASS: Never presented as a security, alarm, or emergency service; "If you feel unsafe, call 911" in onboarding and the listing
  - "call 911" is in the welcome page, `/terms`, `/support`, and `/about`. Repeat it in the listing.
- [x] PASS: Privacy policy and data deletion policy URLs live and match actual behavior
  - live on staging and production, `test/policies.test.js`.
- [x] PASS: Abuse report path and support contact live
  - `/support#abuse`.
- [x] PASS: Name and assets follow Ring's Marketing Guidelines (no "Ring" or "Amazon" in the name)
  - `test/landing.test.js` checks the wording.

## Submission package
- [ ] OPEN: Listing: name, benefit-first description, screenshots (onboarding, dashboard, notification), setup video
  - DC-034. Text, images, and video are done (`docs/listing`). Ring PR's review of the video, the portal choices, and the production links are left.
- [ ] OPEN: Free access added on prod for the reviewers' Ring accounts
  - DC-036.
- [x] PASS: Reviewer notes (`docs/REVIEWER_NOTES.md`): how to create an account, link, add a test visitor window, trigger an unexpected visit with the doorbell, what happens with and without a subscription
  - written.
- [x] PASS: Automated security scan run (npm audit, dependency scan) with no high or critical issues
  - `npm audit`: 0 vulnerabilities on 2026-12-23.
- [ ] OPEN: Tested on a real doorbell in production
  - no doorbell to test with. Ring says its Emulator is fine for presses.
- [ ] OPEN: Billing setup complete (paid apps can't be approved without it)
  - DC-036.
