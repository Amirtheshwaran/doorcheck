# Certification checklist

Run this (and Ring's own preflight checklist from the certify page) before every submission. Mark each line PASS or FAIL with evidence: a test name, a file path, or a screenshot.

## Account linking
- [ ] Token exchange: exchanges within 60s, stores tokens, then returns 200; idempotent for repeat links of the same account
- [ ] `GET /v1/users/me` called and account ID stored with the UNCLAIMED token
- [ ] Nonce recomputed as HMAC-SHA256 over `<time>:<account_id>`, URL-safe Base64 without padding, millisecond time, constant-time compare, 600-second window
- [ ] Token claimed only after the user is signed in
- [ ] `POST /v1/accounts/me/app-integrations` then `PATCH` with `"status": "completed"`
- [ ] Stale UNCLAIMED tokens cleaned up after 10 to 15 minutes
- [ ] "Validate account linking" passes on staging and production; Certify page shows "Production settings validated"

## Webhooks
- [ ] 200 within 5 seconds for every event type (load-tested)
- [ ] Invalid HMAC signature rejected
- [ ] Duplicate deliveries processed once (`meta.request_id`)
- [ ] `app_integration_removed` deletes the household's data, backups included
- [ ] Sample signed `subscription_activated` / `subscription_deactivated` payloads handled

## Tokens and API calls
- [ ] Silent refresh using `expires_in`; rotated refresh token saved every time
- [ ] Tokens encrypted at rest, never sent to the browser, never logged
- [ ] Required headers on every call (`Authorization`, `Content-Type`, `User-Agent`, `Hardware_Id`)
- [ ] 401, 403, 404, 429 (Retry-After + backoff with jitter), 500, 503 each handled with a user-facing message where relevant
- [ ] Offline doorbell and missing media handled gracefully
- [ ] E2EE and TAKE devices detected and explained

## UX (Ring UX design guide)
- [ ] Linking explained before the redirect; confirmation screen after
- [ ] "Create Account" or "Sign Up" as the primary action; email prefilled; never blocked on verification
- [ ] Skippable first-visit tutorial with progress
- [ ] Devices shown by Ring name with online/offline; offline dimmed
- [ ] Settings we can't change point to the Ring app
- [ ] No tokens, device IDs, account IDs, or subscription IDs anywhere in the UI
- [ ] Subscription state always clear (active, trial, ended trial, none, inactive) with a link to Ring's My Apps
- [ ] In-app data deletion with confirmation
- [ ] Routine messages capped at one per day; alerts are opt-down, not only opt-out
- [ ] WCAG 2.2 AA (axe clean, keyboard only, screen reader spot check)

## Policy
- [ ] No facial recognition, no visitor identification, no watchlists
- [ ] Never presented as a security, alarm, or emergency service; "If you feel unsafe, call 911" in onboarding and the listing
- [ ] Privacy policy and data deletion policy URLs live and match actual behavior
- [ ] Abuse report path and support contact live
- [ ] Name and assets follow Ring's Marketing Guidelines (no "Ring" or "Amazon" in the name)

## Submission package
- [ ] Listing: name, benefit-first description, screenshots (onboarding, dashboard, notification), setup video
- [ ] Free access added on prod for the reviewers' Ring accounts
- [ ] Reviewer notes (`docs/REVIEWER_NOTES.md`): how to create an account, link, add a test visitor window, trigger an unexpected visit with the doorbell, what happens with and without a subscription
- [ ] Automated security scan run (npm audit, dependency scan) with no high or critical issues
- [ ] Tested on a real doorbell in production
- [ ] Billing setup complete (paid apps can't be approved without it)
