# DoorCheck architecture

## Where things stand (v0.1.0)

| Piece | State |
| --- | --- |
| Ring account linking, sign-in, devices, live view | Working (adapted from Ring's Watchtower sample) |
| Webhook receiver, event queue, and worker | Working. Presses start or join visits, motion is added to the open visit, and subscription events update the saved plan. Other events are only logged |
| Visit logic (`backend/src/doorcheck/`) | Built, used by the visit pipeline (`visitFlow.js`) |
| Household setup: doorbells, parent details, owner as first member | Built (`backend/src/doorcheck/household.js`, `routes/household.js`) |
| Settings (how long photos are kept) and past visits | Built (`backend/src/routes/settings.js`, `doorcheck/photoRules.js`) |
| Family circle: invitations, alert order, member settings | Built (`backend/src/doorcheck/family.js`, `routes/family.js`) |
| Visits: household storage, press to visit, timers, answers, visit page, pretend Echo (staging) | Built (`backend/src/visitFlow.js`) |
| Family alerts: web push, email, notification setup page | Built (`backend/src/notifier.js`) |
| Public privacy, terms, and support pages | Built (`backend/src/routes/policies.js`) |
| Alexa skill | Not in v1 (D-032) |
| Infra | One stack per stage: HTTP API, six Lambdas (API, worker, visit timer, photos, daily link renewal, weekly summary), Step Functions, SQS FIFO queue with a DLQ, S3, DynamoDB, log groups |

## Target design

```mermaid
flowchart LR
  subgraph Ring
    RA[Ring Appstore and account linking]
    WH[Webhooks: button_press, motion, lifecycle, subscription]
    API[Partner API: devices, snapshots, live view]
  end
  subgraph AWS[DoorCheck on AWS]
    GW[API Gateway]
    WL[Webhook handler: verify, enqueue]
    Q[(SQS FIFO + DLQ)]
    VD[Visit decider]
    SF[Step Functions: visit timers]
    DB[(DynamoDB)]
    S3[(S3 snapshots, 30-day expiry)]
    NT[Notifier]
    APP[Family web app on CloudFront]
    AX[Alexa skill, us-east-1]
    RJ[Daily token refresh, EventBridge]
  end
  RA --> GW
  WH --> GW --> WL --> Q --> VD
  VD --> DB
  VD --> SF --> NT
  VD --> API --> S3
  NT --> PUSH[Web push]
  NT --> SES[SES email]
  NT --> AX --> EG[Alexa Event Gateway] --> ECHO[Parent's Echo routine]
  APP --> GW
  RJ --> API
```

## Components

| Component | Job | State |
| --- | --- | --- |
| Account linking (`routes/accountLinking.js`) | Token exchange URL, account link URL, nonce check, claim + PATCH completed | Working |
| Token refresh (`ringClient.js`) | On-demand refresh with a per-account DynamoDB lock and conditional writes | Working |
| Daily token refresh | EventBridge rule that refreshes every linked household through `getValidToken`, so links don't lapse after 30 quiet days | Built (`renewal.js`) |
| Webhook handler (`routes/webhooks.js`) | Verify `X-Signature` on the raw body, queue the event, answer 200 | Working |
| Event worker (`worker.js`, `eventWorker.js`) | One event at a time per device or account. Skips handled `meta.request_id`s and accounts that aren't linked, and on `subscription_*` saves the plan and tells the family if DoorCheck paused or came back. Deletes everything on `app_integration_removed`, and tells the owner on `device_removed` (`doorbells.js`). Four tries, then the DLQ | Working |
| Visit decider | Map device to household, create or merge the visit, classify it, start the timer, request the snapshot | Built (`visitFlow.js`, `visitStore.js`) |
| Visit timers (Step Functions) | Each tick runs `dueActions()`: escalate at 60s, NO_ANSWER at 120s, close 15 minutes after the last ring | Built (`timer.js`) |
| Offline doorbells (Step Functions) | Wait 30 minutes after `device_offline`, then queue a check. The worker asks Ring, and tells the owner if it's still offline | Built (`doorbells.js`) |
| Notifier | Sends the family's messages from the visit timeline by push and email, records each send there, and logs the time since the ring. The visit timer retries what failed, and a failed "{Member} answered" message gets a short timer run of its own | Built (`notifier.js`, `push.js`, `email.js`). Alexa is DC-021 |
| Snapshot worker | `POST .../media/image/download`, follow the 303, retry up to 30s, store in S3, save the key on the visit | Built (`snapshot.js`, `photoStore.js`) |
| Live view proxy (`routes/devices.js`, `routes/visits.js`) | Relays the WHEP SDP offer and answer between the browser and Ring. Tokens stay on the server. An alert link only reaches the doorbell of its own visit, while that visit is open | Working |
| Visit links | Signed, expiring tokens naming one visit and one member | Built (`doorcheck/visitLinks.js`) |
| Family web app (`frontend/`) | Vite and plain JavaScript, served by the API Lambda | Built |
| Weekly summary | One Lambda, run every hour on Sundays and Mondays UTC. It emails homes where it's Sunday from 6:30 pm to midnight, and claims each member first so later runs skip them. Members who chose monthly get the whole month on its first Sunday (`backend/src/weeklySummary.js`) | DC-024 |
| Alarms | Emails the support address when the daily renewal fails three times, when several Ring links are lost at once, or when an event failed every try (`infra/lib/doorcheck-stack.ts`) | DC-035 |
| Alexa skill | Smart home skill exposing four virtual contact sensors per household; sends ChangeReports | DC-021 |

## Unexpected visit timing budget

| Step | Target |
| --- | --- |
| Ring webhook to our 200 | under 1s |
| Webhook to visit classified | under 2s |
| Webhook to parent message sent (Alexa ChangeReport) | under 5s |
| Webhook to first family push sent | under 5s |
| Snapshot visible on the visit page | under 30s |

## Data model (DynamoDB single table)

Existing items (from the Watchtower foundation):

| PK | SK | Item |
| --- | --- | --- |
| `UNCLAIMED#<accountId>` | `TOKEN` | Token waiting for the account link, 15-minute TTL |
| `USER#<userId>` | `TOKEN` | Claimed Ring token pair, `status = CLAIMED` |
| `USER#<userId>` | `PLAN` | Subscription status from Ring. Missing means "ask Ring" |
| `FREE#<hash of Ring email>` | `ACCESS` | Works without a plan until its TTL (`npm run free-access`) |
| `USER#<userId>` | `SIGNEDOUT` | When they last signed out on all devices. Older sessions are ignored. 7-day TTL |
| `EMAIL#<email>` | `USER` | App user |
| `PASSCODE#<email>` | `CODE` | Sign-in code, 10-minute expiry |
| `PASSCODE#<email>` | `SENT` | How many codes went out that day, 2-day TTL |
| `WEBHOOK#<requestId>` | `SEEN` | Dedupe marker, 24-hour TTL |
| `REFRESHLOCK#<userId>` | `LOCK` | 70-second lease while a token refreshes |

GSI `StatusIndex` (partition key `status`) lists unclaimed tokens and finds claimed tokens by Ring account.

Items DoorCheck adds:

| PK | SK | Item |
| --- | --- | --- |
| `HH#<householdId>` | `META` | Household ID (the owner's user ID), time zone, parent, picked doorbells (ID, name, location ID), new ones to suggest (`newDoorbells`), whether DoorCheck can speak on their Echo, settings, how long photos are kept (`photoDays`) and any unfinished change to that (`photoChange`), snooze, the test ring it's waiting for and when the last one was, members, open invitations, windows, today's count of invitation and confirmation emails, and a version for safe edits. |
| `HH#<householdId>` | `PUSH#<memberId>#<endpoint hash>` | One browser where a member turned notifications on. Deleted with the household, or when the push service says it's gone or the member leaves |
| `HH#<householdId>` | `SUMMARY#<date>#<memberId>` | That member got the weekly summary for the week ending on that date. Expires after 14 days |
| `HH#<householdId>` | `VISIT#<firstRingAt>#<event hash>` | The visit object from `doorcheck/visits.js`, plus timeline, handled event hashes, and a version number for safe concurrent writes |
| `WAITLIST#<email hash>` | `SIGNUP` | An email address from the landing page and when it was added. Expires after 170 days. Deleted with the account that has the same address |
| `WAITLIST#<date>` | `COUNT` | That day's signups, capped at 500 |
| `TIMER#<timerId>` | `VISIT` | The visit or offline doorbell a timer run belongs to. Step Functions only sees this random ID |
| `HH#<householdId>` | `OFFLINE#<deviceId>` | When a doorbell went offline and if the owner was told. Deleted when it's back |
| `HH#<householdId>` | `OUTAGE#<until>#<deviceId>` | When a doorbell was offline for half an hour or more, for the weekly summary. Expires after 45 days |
| `USER#<userId>` | `DELETING` | Blocks saving a household or linking again while the account is being deleted. Gone with the link, or ignored after a minute |
| `USER#<userId>` | `STEPS` | When the home first reached each step, from linking to paying, and the week it linked. Deleted with the link |
| `FUNNEL#<week>` | `COUNT` | How many homes that linked that week reached each step or removed DoorCheck. Only numbers, kept after accounts are gone (`npm run funnel`) |
| `DELETION#<reference>` | `RECORD` | When someone asked to delete an account in DoorCheck or the Ring app, and when it was finished. Never who. The reference is random, or Ring's request ID for a removal in the Ring app. Kept for 2 years after the account is gone (`npm run deletions`) |
| `HH#<householdId>` | `DEVICE#<deviceId>` | Ring name, capabilities, E2EE flag, online status |
| `ALEXA#<alexaUserId>` | `LINK` | Household ID, encrypted Alexa event gateway tokens |

Events find their household through the linked Ring account, so no index on `deviceId` is needed while each user has one household.

## Alexa skill (not in v1, D-032)

- Smart home skill, Lambda in us-east-1 (the region Alexa's docs list for US English). The main stack runs in us-east-2, so this is a separate stack.
- Account linking: OAuth 2.0 authorization code flow into DoorCheck. Pick Amazon Cognito or a minimal authorize/token endpoint in DC-021 and log the choice.
- `Alexa.Authorization` AcceptGrant: store the grant's tokens to call the Alexa Event Gateway.
- Discovery returns four endpoints per household, each `Alexa.ContactSensor` + `Alexa.EndpointHealth`, display category `CONTACT_SENSOR`: "DoorCheck Visitor", "DoorCheck OK", "DoorCheck Don't Open", "DoorCheck No Answer".
- To speak: send a ChangeReport setting `detectionState` to `DETECTED`, then back to `NOT_DETECTED` after about 10 seconds so the next event can fire.
- The family creates four routines (When: that sensor opens. Then: Alexa says the phrase from `alexaPhrases()`, on the parent's Echo). The setup page shows each phrase with a copy button and a "Send test" button.
- Later: Alexa's Custom Triggers for Routines preview could make these one-tap, prebuilt routines.

## Security

- Tokens never reach the browser or the logs. The backend encrypts them with AES-256-GCM before they're stored, tied to the record they belong to.
- Secrets are encrypted parameters under `/doorcheck/<stage>/` in SSM Parameter Store, loaded at cold start. The stack only knows the path (D-021).
- Visit links: HMAC-signed, one visit and one member, 30-minute expiry. First answer wins in storage.
- Least-privilege IAM per Lambda. They can only send email from `SES_FROM_EMAIL`.
- Static egress IP through a NAT only if Ring returns 406 for Lambda IPs (ask Ring support first).

## Environments and delivery

- `DOORCHECK_STAGE` picks the stack: `DoorCheck-staging` or `DoorCheck-prod`, each with its own table, Lambda, logs, and URLs. Prod keeps its table and logs if the stack is deleted.
- Each stage needs its own Ring endpoint settings (staging vs production in the Ring Developer Console) and its own Alexa skill stage.
- CI (GitHub Actions) runs install, syntax check, unit tests, app build, and infra type check on every push and PR. Deploying staging from CI with AWS OIDC is DC-002. Prod deploys stay manual.
- CloudWatch alarms: events given up on, failed renewals, lost Ring links, and alerts that took over 10s from the webhook or failed to send. To add: webhook 5xx.
