# How the Ring integration works

How the parts adapted from Ring's Watchtower sample work today: account linking, sign-in, live view, token refresh, webhooks, stored data, and what to harden before real families use DoorCheck. Setup steps are in the [README](../README.md).

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `npm run deploy` fails with `This stack uses assets... requires bootstrapping` | The AWS account and region haven't been CDK-bootstrapped | Run `npm run bootstrap` once, then deploy again |
| Deploy says `... is still the example value from .env.example` | `.env` still has a placeholder | Replace it in `.env`, then deploy again |
| Deploy says `Missing RING_CLIENT_ID` (or another variable) | `.env` isn't filled in | Copy `.env.example` to `.env` and set `RING_CLIENT_ID`, `RING_CLIENT_SECRET`, `RING_HMAC_SIGNING_KEY`, `SES_FROM_EMAIL`, `SUPPORT_EMAIL` |
| Sign-in code email never arrives | SES is in the sandbox (verified recipients only), or `SES_FROM_EMAIL` isn't verified | Verify the sender and recipient in SES, or request SES production access |
| Account linking fails, or "This link is missing information" | The Account Link or Token Exchange URL in the Ring console doesn't match the deployed stage, or the HMAC signing key differs | Re-copy the four stack outputs into the console and confirm `RING_HMAC_SIGNING_KEY` matches the app |
| Live view says it isn't available, or didn't start | The camera is offline, it accepted the connection but sent no picture within 15 seconds, the browser blocked WebRTC, or Ring rate-limited the WHEP handshake | Check the device in the Ring app, press **Reconnect**, and make sure no extension or VPN blocks WebRTC |
| Webhook calls return 401 | The `X-Signature` HMAC didn't verify (wrong key, or something re-encoded the body) | Make sure `RING_HMAC_SIGNING_KEY` matches the console and nothing rewrites the request body |
| Home shows "No Ring devices connected yet" | No devices were shared during linking, or the signed-in user has no claimed token | Run the link flow again from the Ring Appstore and pick the doorbell |
| "Unable to validate URL" when saving a URL in the console | The console checks each URL with a GET and it isn't reachable | Paste the exact URL from the deploy output. These endpoints answer the GET with 200; a 404 usually means a typo or an old stage's URL |
| Home says "Reconnect DoorCheck to Ring" | DoorCheck was removed in Ring My Apps, or the link lapsed after about 30 days without a token refresh | Add DoorCheck again from the Ring Appstore. The daily refresh job (DC-006) prevents the lapse |

For anything deeper, check CloudWatch Logs (log group `/doorcheck/<stage>/api`). The backend logs linking, webhook, and streaming errors there, and keeps them for 30 days.

## Architecture today

```
┌──────────────┐      HTTPS       ┌───────────────┐     ┌────────────┐
│  Browser SPA │ ───────────────▶ │  API Gateway  │ ──▶ │   Lambda   │
│ (dashboard)  │ ◀─ SDP answer ── │  (HTTP API)   │     │  (Express) │
└──────┬───────┘                  └───────────────┘     └─────┬──────┘
       │                                                      │
       │ WebRTC/WHEP media (peer ⇄ Ring)                      │ Bearer token
       ▼                                                      ▼
┌──────────────────────┐                           ┌────────────────────┐
│  Ring Amazon Vision  │ ◀── token refresh ─────── │   DynamoDB (one    │
│ api.amazonvision.com │ ─── webhooks ───────────▶ │   single table)    │
└──────────────────────┘                           └────────────────────┘
```

The target design, with the visit pipeline, is in [ARCHITECTURE.md](ARCHITECTURE.md).

## Account linking (passwordless, one-way)

1. The customer installs DoorCheck in the Ring Appstore and picks devices.
2. Ring POSTs an authorization code to **`/oauth/token`** (form-encoded). The backend exchanges it at `https://oauth.ring.com/oauth/token`, calls `GET /v1/users/me` for the `account_id` and the customer's email, and stores the token as **unclaimed** (keyed by `account_id`, 15-minute TTL) with the email cached on it.
3. Ring redirects the customer to **`/ring/link?nonce=...&time=...`**. The backend checks that the time is fresh (under 600 seconds) and forwards to the dashboard, which finalizes on its own. There's no form.
4. The dashboard calls **`POST /api/link`** with just the `nonce` and `time`. This endpoint checks freshness again (Ring requires it everywhere `nonce` and `time` are used) and ignores unclaimed tokens past their TTL, since DynamoDB deletes expired items lazily.
5. The backend recomputes `HMAC-SHA256(key, "<time>:<account_id>")` for each unclaimed token and compares it to the nonce in constant time to find the account.
6. It provisions the user from the Ring-provided email (no password), calls `POST /v1/accounts/me/app-integrations` (nonce check) and then `PATCH ... {status: "completed"}`, and promotes the token to **claimed**. The `account_identifier` sent to Ring is the masked email (`u***r@example.com`).

If the token exchange in step 2 fails, `/oauth/token` answers 502, never a misleading 200.

## Sign-in (email code via SES)

Linking creates the user. After signing out, they sign back in with an email code:

1. They enter their email; the dashboard calls **`POST /api/auth/send-code`**.
2. The backend generates a 6-digit code, stores it (`PASSCODE#<email>`, 10-minute expiry, at most 5 attempts), and emails it through SES from `SES_FROM_EMAIL`. A new code goes out at most once a minute and 10 times a day per email. Signing in starts the count again. Unknown emails get the same `sent` response, so the endpoint doesn't reveal who has an account.
3. They enter the code; **`POST /api/auth/verify-code`** compares it in constant time, deletes the single-use code, and sets the signed, httpOnly session cookie.

## Live view (WHEP)

The browser creates a receive-only WebRTC offer and sends the SDP to **`POST /api/devices/:id/stream`**. The Lambda adds H.265 if the browser left it out, because newer cameras need it (`backend/src/sdp.js`), and sends it with the customer's bearer token to Ring's `POST /v1/devices/:id/media/streaming/whep/sessions` and returns the SDP answer. Media flows directly between the browser and Ring. On teardown the browser calls **`DELETE /api/stream`** so the Lambda closes the Ring session, which matters for battery doorbells. The Lambda only accepts Ring's own session URL there, because that URL comes back from the browser and gets the customer's token attached.

If Ring rate-limits a stream (429), the dashboard waits for `Retry-After` (or 1 second, doubling up to 60) before retrying. If Ring rejects the access token (401), the backend refreshes it and retries once. If the link itself is gone, the dashboard shows "Reconnect DoorCheck to Ring".

Video starts only when someone asks for it, on the dashboard and on the family's visit page, because streaming drains battery cameras.

The visit page uses **`POST /api/visit/stream`** and **`DELETE /api/visit/stream`**, authorized by the signed alert link. The backend picks the doorbell from the visit, so the browser never names a device, and it refuses once the visit is over. The browser only gets Ring's session ID, and the backend rebuilds the URL from it. A link can still stop a session for 2 minutes after it expires.

The page stops by itself after 58 seconds, when it's hidden or closed, or when no new picture has arrived for 5 seconds, so a frozen picture is never shown as live. If it's closed while Ring is still answering, nothing can end that session, and Ring's own limit does.

## Token refresh

Access tokens last about 4 hours. `getValidToken` refreshes one when it's within 5 minutes of expiry, or right after Ring rejects it. Ring rotates refresh tokens: each refresh returns a new one and invalidates the old one. If several requests refreshed at once, all but one would fail with `invalid_grant`, which looks like a broken link. So refreshes are serialized per customer:

1. One request takes a short lock: a conditional put on `REFRESHLOCK#<userId>` with a 70-second lease, a little longer than the 60 seconds a refresh may take.
2. Inside the lock it re-reads the token, calls Ring, and saves the new pair with a conditional write, so a stale write can never overwrite a newer pair.
3. Other requests wait for the stored token to change, then use it. After 8 seconds they answer with a temporary 503 instead of a reconnect prompt.

A refresh token lapses after about 30 days without use, and then only the customer can fix it, by adding DoorCheck again in the Ring app. So once a day (09:20 UTC) an EventBridge rule runs `backend/src/renewal.js`, which calls `getValidToken` for every linked customer, oldest first. If any link fails for a passing reason, or time runs out, the run fails and Lambda tries again up to twice. Links Ring rejects are logged and left as they are. If Ring rejects links and renews none, the run fails too, because a wrong client secret looks the same. Logs give the days since the last renewal, never the customer.

## Webhooks

`POST /webhooks/ring` verifies the signature over the raw bytes, puts the event on an SQS FIFO queue, and answers 200. If queueing fails or takes too long, it answers 500 so Ring retries. The worker (`backend/src/eventWorker.js`) then handles events one at a time per device, or per account for events that aren't about a device.

The worker records `meta.request_id` after the work is done, so a repeated delivery is skipped but a crashed attempt runs again. A failed event is retried every 30 seconds, and after four tries it moves to the dead-letter queue, where it's kept for up to 4 days. Events for accounts that aren't linked are dropped.

On `app_integration_removed` (the customer removed DoorCheck in Ring My Apps), Ring has already revoked the tokens, so the handler deletes everything stored for that customer: the claimed token, the saved plan, the user record, any sign-in code, and any unclaimed token.

## Stored data (today)

| Entity | PK | SK | Notes |
| --- | --- | --- | --- |
| Unclaimed token | `UNCLAIMED#<accountId>` | `TOKEN` | `status=UNCLAIMED`, 15-minute TTL |
| Claimed token | `USER#<userId>` | `TOKEN` | `status=CLAIMED` |
| Plan | `USER#<userId>` | `PLAN` | Subscription status from Ring; missing means "ask Ring" |
| App user | `EMAIL#<email>` | `USER` | DoorCheck's side of the link |
| Sign-in code | `PASSCODE#<email>` | `CODE` | 6-digit code, 10-minute expiry + TTL |
| Codes sent today | `PASSCODE#<email>` | `SENT` | Count for the day, 2-day TTL |
| Webhook seen | `WEBHOOK#<request_id>` | `SEEN` | Dedupe record, 24-hour TTL |
| Refresh lock | `REFRESHLOCK#<userId>` | `LOCK` | 70-second lease while a token refreshes |

The GSI `StatusIndex` (partition key `status`) lists unclaimed tokens during linking and finds a customer's claimed token by Ring account ID.

## Security notes

- Webhook signatures are verified over the raw request bytes before anything else.
- Requests that change something are refused if the browser says they come from another site (`backend/src/webSafety.js`), on top of the `SameSite=Lax` cookie.
- The API takes 100 requests a second at most, so a flood can't run up the bill.
- Nonces are compared with `crypto.timingSafeEqual`.
- Dashboard API routes require a signed, httpOnly, Secure session cookie, keyed from the stage's `SESSION_SECRET` (or `RING_CLIENT_SECRET` if that isn't set) and checked on every `/api` route.
- Every request to `api.amazonvision.com` and `oauth.ring.com` sends Ring's required headers: `User-Agent: DoorCheck/<version>` and a `Hardware_Id` UUID that's stable per customer (derived from their Ring account ID). Ring's firewall may answer requests without them with 406.
- Secrets live in `.env` locally and in SSM Parameter Store on AWS. `npm run secrets` copies them there and creates the token and push keys the first time; deploy again after changing one so running Lambdas pick it up.
- Ring tokens are encrypted before they're stored (`backend/src/tokenCipher.js`). Never delete or replace `TOKEN_ENCRYPTION_KEY`: every customer would have to link again.

## Ring UX guide coverage

Already in place: passwordless linking, a confirmation screen after linking, no verification step during linking, devices shown by name with online/offline as text plus color, offline devices dimmed with guidance and a way to try them, plain-language errors with a next step, distinct empty and error states, a skippable first-visit tutorial, subscription and trial status with a pointer to Ring My Apps, silent token refresh, and in-app data deletion.

Every screen in PRODUCT_SPEC 4.7 is built.

## Before real families use it

- **SES production access** and a verified domain with DKIM for `SES_FROM_EMAIL`.
- **Sessions:** a way to sign out one customer everywhere (a server-side revocation store). To sign everyone out, change the stage's `SESSION_SECRET` parameter and deploy.
- **IAM:** review the DynamoDB grant. Email can already only be sent from `SES_FROM_EMAIL`.
- **Lambda concurrency:** the account can run 1,000 at once (checked 2026-12-23), and the worker uses up to 20. New AWS accounts start at 10, so check again if the account changes.
- **Table protection:** prod keeps its table if the stack is deleted. No point-in-time recovery, on purpose (D-043).
- **CORS:** the API sends no CORS headers because the app and API share an origin. If the family app moves to its own origin, allow exactly that origin.
- **Alarms:** six exist already, for events we refuse, events given up on, failed renewals, lost Ring links, alerts that are late or don't send, and unusual traffic.

## A note on `npm audit`

`npm audit` may flag a moderate `minimatch` advisory bundled inside `aws-cdk-lib`. It's only used to deploy and never reaches the Lambda or the browser. Updating `aws-cdk-lib` picks up the fix once AWS ships it.

## Readiness checklist exceptions

[`.ring-readiness.json`](../.ring-readiness.json) lists Ring readiness checks that aren't met yet, with the reason. Right now there aren't any.
