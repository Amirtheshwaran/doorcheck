# Ring platform notes

Last checked 2026-12-10. Ring's docs change often (watch the release notes). For anything not here, check Ring's docs and add what you learn.

## Links

- Challenge onboarding kit: https://developer.amazon.com/docs/ring/ring-app-challenge-onboarding-kit.html
- Getting started: https://developer.amazon.com/docs/ring/get-started.html
- API docs: https://developer.amazon.com/docs/ring/api-documentation.html
- UX design guide: https://developer.amazon.com/docs/ring/ux-design-guide.html
- Billing: https://developer.amazon.com/docs/ring/billing.html
- Certify: https://developer.amazon.com/docs/ring/certify.html
- Publish: https://developer.amazon.com/docs/ring/publish.html
- Content policy: https://developer.amazon.com/docs/ring/content-policy.html
- Program requirements: https://developer.amazon.com/docs/ring/program-requirements.html
- Computer vision guidelines: https://developer.amazon.com/docs/ring/computer-vision-guidelines.html
- FAQ: https://developer.amazon.com/docs/ring/developer-faq.html
- Release notes: https://developer.amazon.com/docs/ring/release-notes.html
- Console: https://developer.amazon.com/ring/console/apps
- Playground: https://developer.amazon.com/ring/console/playground
- Watchtower sample: https://github.com/AmazonAppDev/ring-appstore-watchtower-sample
- Forum: https://community.amazondeveloper.com/c/ring/53
- Support case: https://developer.amazon.com/support/cases/new

## Basics

- Base URL `https://api.amazonvision.com`, JSON:API. Token endpoint `https://oauth.ring.com/oauth/token`.
- Required headers: `Authorization: Bearer <token>`, `Content-Type`, `User-Agent` (`DoorCheck/<version>`), `Hardware_Id` (a UUID). Missing headers can return 406.
- Server-to-server only; browsers are blocked by CORS.
- Cloud datacenter IPs can get 406 (WAF). Ring support can allowlist a static egress IP.
- Rate limit 100 TPS per `client_id`. On 429 honor `Retry-After`, then exponential backoff from 1s with jitter.
- Refresh tokens last about 30 days, and each refresh replaces the old one. Ring recommends refreshing every 24 hours in a background job.
- A refresh with an unknown token gets 401 `invalid_grant`. With an unknown token and a wrong client secret, the answer is the same, so it doesn't prove the customer's link is broken (tried Dec 22, 2026; not in Ring's docs).
- No official SDK.
- Client ID, Client Secret, and HMAC signing key are shown once. Save them immediately. If they're lost or leaked, Ring support can reissue them. Staging and production share the same set.
- Staging and production have separate endpoint settings.

## Account linking (one-way, Ring-driven)

1. Customer installs from the Ring Appstore, selects devices, confirms.
2. Ring POSTs form-encoded `code` and `client_id` to the Token Exchange URL. Exchange within 60 seconds. Return 200 only after tokens are stored; non-2xx fails the link and Ring doesn't retry. Must be idempotent: a new code arrives on every link, even for an existing account.
3. Call `GET /v1/users/me` for the Ring account ID. Store the token as UNCLAIMED with that ID.
4. Ring redirects the browser to the Account Link URL with `nonce` and `time`. Nonce = HMAC-SHA256(hmacKey, `"<time>:<account_id>"`), URL-safe Base64 without padding, time in milliseconds, valid 600 seconds.
5. Recompute for each UNCLAIMED token and compare in constant time. Never claim before the user is signed in.
6. `POST /v1/accounts/me/app-integrations` (moves to `awaiting`), then `PATCH /v1/accounts/me/app-integrations` with `"status": "completed"`. Both are required.

- Passwordless linking is recommended: prefill the email from the Users API, never block on email verification.
- Clean up stale UNCLAIMED tokens after 10 to 15 minutes.
- Ring: "Mismatched nonces are a common certification failure."
- Partner-initiated OAuth (PKCE) is invitation only. Not for us.

## Tokens

- Access token about 4 hours (`expires_in` 14400). Refresh token about 30 days, rotates on every refresh, old one invalidated. Read `expires_in`; never hard-code.
- Refresh tokens can't be used as Bearer tokens.
- 401: refresh if possible, else prompt relink.

## Devices

- `GET /v1/devices?include=status,capabilities,location,configurations`
- `GET /v1/devices/{id}`, `/status`, `/capabilities`, `/location` (coarse `country` and `state`, like `US` and `GA`; the location ID tells homes apart), `/configurations` (motion zones, privacy zones, image settings)
- Doorbells return `capabilities.button_press.supported: true` (since Nov 4, 2026). Other devices omit `button_press`.
- `configurations.e2e_encryption.enabled === true` (JSON boolean): video requests succeed but return unreadable content (TAKE). E2EE devices aren't returned by any API.
- Removed devices return 404; `device_removed` may not arrive. Ring sends none when the customer deletes the device from their Ring account (a known issue).
- Capability values are read-only; partners can't control device settings.

## Webhooks

- Signature: HMAC-SHA256 in `X-Signature`, hex with `sha256=` prefix, over the raw body. Constant-time compare.
- Return 200 within 5 seconds or it counts as a failure. Ack, enqueue, process async.
- Retries on 5xx or timeout: immediate, 1s, 5s, 30s, 2m, 10m, 1h (7 attempts total), then a dead letter queue kept 72 hours (replay through your Ring contact). 4xx isn't retried; persistent 4xx can disable your endpoint.
- Envelope: `meta.version`, `meta.time` (ISO 8601), `meta.request_id` (idempotency key), `meta.account_id`; `data.id` = `<device_id>_<event_type>_<timestamp>`; `data.type`; `data.attributes.source` (device ID), `source_type` (`devices`), `timestamp` (epoch ms).
- Types: `button_press`, `motion_detected`, `device_added`, `device_removed`, `device_online` (heartbeat), `device_offline` (can lag), `app_integration_added`, `app_integration_removed`, `subscription_activated`, `subscription_deactivated`.
- `device_removed` comes once for each scope that gave access to the device, each with its own `request_id`. Confirm with `GET /v1/devices` before cleaning up: if the device is still listed, we still have access.
- `app_integration_removed` has the account ID in `source` and `source_type: "users"`. The tokens are already revoked, so make no Ring calls.
- Subscription events have `source: "subscriptions"` (not a device ID), `source_id`, `sub_type` (`paid` or `trial`), and `plan_id` (null for trials). `expires_at` is only on activation. A paid renewal also sends `subscription_activated`. Ring recommends confirming with the Subscriptions API before revoking access.
- `motion_detected.attributes.sub_type`: `motion` when Smart Alerts are off; with Smart Alerts on, `human`, `vehicle`, `package_delivery`, `other_motion`. Treat as open-ended.
- Motion only fires inside configured motion zones.
- Event history: `GET /v1/history/devices/{device_id}/events` (times are in `start` and `end`), `event_types` in `ding`, `motion.human`, `motion.vehicle`, `motion.animal`, `motion.other_motion`, `on_demand`. Epoch ms. No date range; page backward with `page[key]`.

## Media

- Snapshot: `POST /v1/devices/{id}/media/image/download`, then GET the 303 `Location`. JPEG or PNG.
  - It never takes a new picture. It returns a frame the camera already recorded, so without a recording there is no photo.
  - Search with `at_timestamp` (epoch ms, finds a frame within 10 seconds) or `latest_in_range` (24 hours at most). Turn off automatic redirects, and don't send the token to the 303 address.
  - Bad requests fail on the POST. Media problems fail on the GET: 416 `MEDIA_NOT_FOUND`, 425 `RECORDING_NOT_READY`, 422 `CORRUPT_RECORDING`, 503 `SERVER_BUSY`.
  - A time or range that starts before the customer linked returns 403 `TIME_RANGE_NOT_AUTHORIZED`.
  - `X-Media-Timestamp` has the real time of the picture, and `X-Media-Origin` is `recording` or `snapshot`.
  - Measured on staging, 2026-12-22: 1920x1080 JPEGs are about 100 KB and take 0.8 to 1.5 seconds. The download address lasts 15 minutes. An Indoor Cam had a frame from 3 seconds earlier, and Ring Emulator's doorbell has pictures of its presses.
- Clip: `POST /v1/devices/{id}/media/video/download` returns MP4. Retry the unchanged request on retryable recent-media errors.
- A `button_press` webhook can arrive before its recording exists. Only `motion_detected` and `button_press` have footage. The webhook timestamp is event time, not media-ready time.
- Live view (WHEP): `POST /v1/devices/{id}/media/streaming/whep/sessions` with `Content-Type: application/sdp`; `DELETE .../whep/sessions/{session_id}` to end.
  - Audio is optional and receive-only. Two-Way Talk is a separate endpoint and scope.
  - Ring ends a session after 30 seconds on battery devices and 60 on wired ones. Close it before that, and tell the person watching.
  - Errors: 503 when the device is offline, 400 `UNSUPPORTED_HEVC_SDP_OFFER` from cameras that only send HEVC (newer 4K models). The `video.codecs` capability lists what a device records, which can differ from what it streams, so read the answer instead. Ring's guide says to add H.265 to the browser's offer on the server. A camera that can send H.264 still picks it. One of the cameras in Ring's certification check only answers with H.265, and the check's browser can't play it (2026-12-24). Ring's guide decodes it with WebCodecs on desktop Chrome and Edge. That still needs an H.265 decoder on the computer, so we show the newest picture instead (`latest_in_range`).
  - An offline Ring Emulator doorbell still answers 201 but never sends video, so the browser needs its own time limit. Seen on staging, 2026-12-22.
- RTSP (server side): `rtsps://video.rtsp.amazonvision.com:322/v1/devices/{id}/stream`
- Mandatory watermark (Ring logo, device ID, app name, timestamp). Request 1920x1080 to keep it small.
- Multi-camera devices: `component_id` query param; clips and snapshots take a `components` array with exactly one ID, and need it, because Ring doesn't say which camera you get without it. Skip components whose `component_type` isn't `lens`. The docs list only Ring Elite 140, 180, 270, and 360, all cameras. If a doorbell ever has several, `downloadSnapshot` has to send `components`. (Checked 2026-12-23.)

## Sensors and chimes (Early Access)

- Scopes picked at app creation: Cameras and Doorbells, Sensors, Chimes. They can be changed until certification; after that they can be added but only Ring support can remove one. Account and Lifecycle are always granted. Ring: "Dynamic-scope apps can publish only after general availability."
- Contact sensor: `contact_detection.faulted` true means open. Events `contact_sensor_faulted` and `contact_sensor_cleared`. Also `tamper_detected` / `tamper_cleared`.
- Battery: `battery_status.percentage`; no battery webhook. Sensor events can't be queried later, so persist on receipt.
- Chimes: identify by `audio.customizable_slots` > 0. Play with `POST /v1/devices/{id}/media/audio/playback`, `data.type: "audio"`, `data.attributes.audio_ref` from the slot. Chime Pro slots: `ring-appstore-event-1`, `ring-appstore-event-2`. Preset audio only; the user assigns slot audio in the Ring app.

## Billing and subscriptions

- One plan per app at a fixed monthly price for each camera or doorbell (billing guide, read 2026-12-23). Sensors are free. A subscription can still cover a location. No annual or tiered plans. Trial of 1 to 30 days, or none.
- A price change takes effect 45+ days later. Pick carefully before submitting.
- Sell only through the Ring Billing System. Ring fee: 10% of the price. Payouts via Stripe; needs a US legal entity and a US bank account.
- Setup arrives by email: billing onboarding form, tax interview, Stripe onboarding. A paid app can't be approved and published until billing setup is complete.
- `GET /v1/accounts/me/subscriptions` (relationships include `devices` and `locations`). A plan for a location may list no devices, so read both. Webhooks `subscription_activated` / `subscription_deactivated`.
- `subscription_deactivated` gives no reason. It's also sent when the customer's Ring plan is cancelled or a payment fails. Nothing says whether an active plan is set to renew.
- Staging accounts always get an empty list. Ring suggests an allowlist for our own test accounts.
- Subscriptions can't be fully tested before certification: staging users get no subscription webhooks. Trigger them from Ring Emulator, describe behavior in reviewer notes, then run a beta rollout (up to 10 testers) through the real trial and purchase flow.
- Cancelling a paid plan takes effect at period end. A cancelled or suspended trial is deactivated at once, and Ring says to revoke access immediately. Don't build subscription management; send users to Ring's My Apps.

## Testing, private apps, rollout

- Staging users (up to 10) authorize on the Test page with no purchase, but each needs a US Ring account and a Ring Protect plan. Authorizing alone didn't call our Token Exchange URL (seen 2026-12-22); the user still has to install the app from the Ring Appstore.
- Ring Emulator (Test page) creates virtual users, cameras, and doorbells, links them through our staging URLs, and sends signed events on demand, including subscription and trial events. It doesn't create real subscriptions. No Ring account or device needed.
  - Ring support confirmed on 2026-12-23 that the Emulator is fine for testing doorbell presses. Challenge finalists can't get extra devices, exchanges, or loans.
- Virtual user emails must be unique across all developers. In our first emulator test, one triggered `button_press` came with a `motion_detected` about a second earlier, so visit logic can't treat them as two visitors.
- The Test page's Validate account linking tab runs linking end to end. "Production settings validated" is required on the Certify page. The tab was not showing on 2026-12-22 with only staging URLs saved; it appeared once the production URLs were in.
- That run also reviews the questionnaire and the app's screens (5 to 10 minutes, seen 2026-12-23). Those two can say "Needs Improvement" while linking passes. The report is under Results. It links an account from `certagent.developer.ring.com` with two offline cameras. The first run left that account linked. The second ended with `app_integration_removed`, which deleted it. The third left one linked again. That account has no DoorCheck plan, so prod treated it as paused. Its email domain now has free access (D-040).
- "Validate staging settings" only checks linking. The questionnaire and screen reviews came only with production runs (seen 2026-12-23).
- Chrome doesn't autoplay a video that's out of view, even muted and with pictures arriving. Call `play()` yourself.
- The listing form's public name allows 30 characters, though Ring's guide says 50. Its text fields reject straight quotes and apostrophes and accept curly ones. The four categories are AI analytics, Workflow automations, Security and Access Control, and Business system integration (seen 2026-12-23).
- The certification questionnaire stays locked until the listing and Pricing and billing are complete (seen 2026-12-23).
- Private apps skip certification and listing, allow up to 5 Ring accounts (each with a paid Ring plan or active trial; checked 2026-12-22), and can't be converted to public. A public app is a new app that can reuse the same backend.
- Rollout options: Beta (up to 10 testers via link), Gradual (10/30/70/100%), Full. US only, nationwide or chosen states.
- Weekly metrics reports (engagement, trials, subscriptions, revenue, cancellation reasons) are for public apps only.
- Who can buy: the Ring account's country (set at creation, can't change) must be US, it needs a US location, and devices must be on a Ring Protect plan.

## Certification

- Reviewers check: functionality matches the listing, nonce-validated linking, prompt webhook handling, HMAC verification, token storage, HTTPS, content policy, UX and error handling, privacy practices matching your policy.
- Pre-submission: metadata (name, description, screenshots, privacy policy URL), live backend, real-device testing, end-to-end OAuth and webhook checks, reviewer notes, automated security scan.

## UX guide must-dos

- Explain linking before the redirect; confirmation screen after (devices, expectations, link onward).
- Use "Create Account" or "Sign Up" as the primary registration action.
- Never block linking on email verification.
- Skippable first-visit tutorial with progress.
- Show devices by their Ring name with online/offline; offline is dimmed, not hidden.
- Send users to the Ring app for settings we can't change (motion zones, Smart Alerts).
- Never show tokens, device IDs, account IDs, or subscription IDs.
- Refresh tokens silently; prompt only when needed.
- In-app data deletion with confirmation.
- At most one routine email or text per day; critical alerts are exempt. Let users "opt down," not just opt out.
- WCAG 2.2 AA.
- Listing: plain benefit-first description, screenshots of onboarding, device dashboard, and notifications; short setup video; privacy and deletion policy links; support contact.
- Listing limits (read 2026-12-23): name 50 characters, short description 125, detailed description 500, latest release 300, features 400, requirements 500, developer info 400. Icon, main image, and 1 to 5 more images are 1024x1024 PNG or JPEG, at most 2 MB each. The video is optional: MP4, up to 30 seconds, at least 720p, at most 5 MB, with the Ring Appstore badge in its first and last frames.

## Content policy and program rules that matter here

- No identifying strangers. Facial recognition only for people the customer explicitly enrolled (DoorCheck doesn't do it at all).
- No vigilante tools, community watchlists, or public shaming.
- No standing law enforcement access to cameras or recordings.
- No apps directed at children.
- Data from Ring devices can't be used for marketing.
- Consent before sharing personal data. Deletion covers all copies and backups.
- Not for safety-critical uses where failure could lead to death, injury, or property damage (2.8).
- Provide an abuse report path (2.14) and an easy deletion request (2.11).
- Product name can't include or resemble "Ring" or "Amazon."
- Press releases or videos describing the Ring integration go to Ring PR (rbks-pr-team@amazon.com) 10 to 12 business days before publishing. Follow the Marketing Guidelines for badges.
- Marketing Guidelines (read 2026-12-23). Write "compatible with Ring cameras", "integrates with Ring devices", or "in the Ring Appstore" (never "on"). Don't write "built with Ring" or "powered with Ring", or claim to be "first", "best", or "only". Use Ring's own product images if a Ring device is shown. One unmodified badge per page, linked to the listing with UTM parameters, and only once we're listed.
- Ring Appstore Schedule, section 4 (read 2026-12-23): an in-app product can't be sold, made available, or promoted before Ring approves it. The docs don't say whether a waitlist page counts, so assume it does.

- Preflight checklist: Ring keeps a scored one on the certify page (version 2.16.2 on 2026-12-23). It expects 429 retries that follow `Retry-After`, a choice to get routine messages less often, a log of who watched, and live video only when someone asks for it.

## Challenge dates and counting rules

- Office hours: Tue Dec 15, 11:00 am PT; Tue Dec 22, 12:00 pm PT (registration links in the onboarding kit).
- Submit by Feb 15, 2027 (Ring's recommendation). Must pass certification by Mar 1, 2027. Stay live through May 1, 2027, 11:59 pm ET.
- MRR counts paid subscriptions only. Grand Prize needs 100+ paying accounts and $500+ MRR; $25 per account per month cap.
- Counted accounts must be at least 2 months old, not connected to the team, and not cancelled or refunded within 2 weeks after the close.
