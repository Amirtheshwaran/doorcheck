# DoorCheck backlog

Work top to bottom. One ticket at a time, with all tests passing. Commit to `main`; use a branch only for big or risky changes, and delete it once merged. Update `Status` in the same commit.

Status values: `todo`, `in progress`, `done`, `blocked`.

## M0 Foundations (Dec 10 to Dec 20)

### DC-000 Accounts and access
Status: in progress
- Done: Ring Developer Portal, Amazon Developer, and AWS accounts, with an AWS profile for CDK. AWS emails us when a month's usage passes $25 and $75, before credits.
- Left: the domain, and SES production access.
- Domain for the landing page and the sender address. The GitHub Student Developer Pack lists domains that are free for students (seen 2026-12-22); check the renewal price first.
- SES production access once the domain is verified. Until then, email only reaches verified addresses.
- Office hours questions submitted.

### DC-001 Foundation and first staging deploy
Status: in progress
- Done: Watchtower sample adapted and rebranded (linking, webhooks, live view, sign-in, deletion); stage-aware CDK stack; Ring account and device IDs kept out of the logs, with signed webhook tests. Ring app created, staging deployed to us-east-2, URLs saved in the Ring console. A virtual doorbell linked through Ring Emulator: the PATCH to `completed` returned 200, `button_press` reached the logs, and live video played. A real Ring Indoor Cam (2nd Gen) then linked from the Ring Appstore, with live video and a motion event reaching staging. SES sender verified.
- Left: a press on a real doorbell, which waits for the pilot (DC-025). The Indoor Cam has no button, and Ring Emulator's presses already reach staging.
- Acceptance: linking from the Ring Appstore completes, the PATCH to `completed` succeeds, and a doorbell press shows up in the staging logs. We don't have a real doorbell, so the press comes from Ring Emulator.

### DC-002 CI and environments
Status: in progress
- Done: CI runs install, syntax check, unit tests, dashboard build, and infra type check; `staging` and `prod` stacks.
- Left: deploy staging from GitHub Actions with AWS OIDC on merge to `main`.
- Acceptance: merging to `main` deploys staging without manual steps.

### DC-003 Secrets out of environment variables
Status: in progress
- Done: the Client Secret, HMAC signing key, and token key are encrypted parameters in SSM Parameter Store, saved with `npm run secrets` and loaded at cold start. Ring tokens are encrypted before they reach DynamoDB (D-021). Known package vulnerabilities fixed. On staging, both linked accounts, a token refresh, live video, and a virtual doorbell press work with the encrypted storage.
- Left: remove the two staging templates from before this change from the CDK assets bucket. They still contain the old plain-text values.
- Web push and Alexa credentials go to the same place when those features land.
- Acceptance: no secret values in Lambda environment variables, CDK output, logs, or git history.

### DC-004 Webhook queue
Status: done
- Signature check on the raw body, then an SQS FIFO queue (one group per device or account) with a DLQ and a worker Lambda. `app_integration_removed` goes through it too (D-039).
- `subscription_*` events make the worker ask Ring for the current plan and save it. No saved plan means "ask Ring", and linking clears it, because one user can relink with a different Ring account.
- Ring Emulator's `button_press` and subscription events go through the queue on staging.
- Measured on staging: p95 17 ms over 100 signed deliveries to a warm Lambda. A cold start adds about 0.7 s.
- An alarm goes off when the API crashes or refuses signed events 3 times in an hour, which is also how we'd notice a wrong signing key.
- The worker handles up to 20 events at once, one at a time per doorbell. It was 2 while the AWS account could only run 10 Lambdas.
- Acceptance: signed sample payload tests for every event type; an invalid signature returns 401 and enqueues nothing; p95 handler time under 300 ms; duplicate deliveries processed once.

### DC-005 Static IP check
Status: done, not needed
- Ring has never returned 406 to our Lambdas: none in the staging or prod logs (checked 2026-12-23), and linking, token renewal, photos, and live video all work from them.
- If it ever does, request an allowlisted static egress IP from Ring support and add a NAT path.

### DC-006 Daily token refresh job
Status: done (`backend/src/renewal.js`)
- [x] EventBridge rule, once a day, refreshes every linked household through `getValidToken` (shares the refresh lock).
- [x] TOK-02 removed from `.ring-readiness.json`.
- [x] Acceptance: a household with no doorbell activity for 31 days still works (simulated in `renewal.test.js`).
- [x] Tell the owner once when Ring rejects their link, so they know to add DoorCheck again. Only when the same run renews another link, because Ring gives the same answer when our own secret is wrong.
- [x] Get told when a run fails, or when several links are lost at once (alarms in `infra/lib/doorcheck-stack.ts`).

## M1 Core alert loop (Dec 21 to Jan 10)

### DC-010 Household setup
Status: done on staging (`doorcheck/household.js`, `routes/household.js`, `setupPage.js`)
- [x] Parent name, nickname, phone, time zone (suggested from the doorbell's state). The Echo question was removed with D-032. The same page edits them later.
- [x] Doorbell selection: only devices with `button_press.supported: true`, up to 5 at one home. Other devices are listed with the reason.
- [x] The account owner is the first person to alert (D-028).
- [x] Presses on doorbells that weren't picked are ignored.
- [x] A doorbell added in the Ring app later isn't watched until it's picked. Home suggests it, from Ring's `device_added` event, until setup is saved again. Not tried with a real doorbell.
- [ ] Try it with a real encrypted doorbell. Ring says it leaves them out of the device list, so the page explains that too.
- Acceptance: a new linked account can finish setup; non-doorbell and E2EE devices get clear explanations.

### DC-011 Family circle
Status: in progress (`doorcheck/family.js`, `routes/family.js`, `familyPage.js`, `joinPage.js`)
- [x] Invite by email or share link. Links last 7 days and work once. Open invitations count toward the 5 people.
- [x] Accept flow with name, pronoun, and an optional email. A typed email gets alerts only after it's confirmed (D-029).
- [x] Alert order and "alert everyone at once". Each visit keeps the order it started with.
- [x] Email and expected-visitor alerts per member, changed by the member or the owner. Notifications are turned on per device.
- [x] Remove a member, or leave. Both delete their contact details right away.
- [x] Tell the owner when someone joins, and how to remove them.
- [ ] When a second person joins, the Alexa routine phrases change to "your family" (DC-021 has to ask the owner to update them).
- [ ] Try joining on a real iPhone, including the Home Screen icon.
- Acceptance: up to 5 members; order changes apply to the next visit.

### DC-012 Visitor windows
Status: done (`routes/visitors.js`, `visitorsPage.js`)
- Done: `validateWindow`, `validateWindows`, `classifyRing`, snooze (`backend/src/doorcheck/schedule.js`) with tests for daylight saving, overnight windows, quiet hours, and snooze.
- Visits already use the windows and snooze saved on the household.
- Done: a Visitors page and API to add, edit, and remove windows, pause alerts, and set quiet hours. The dashboard says when alerts are paused.
- Acceptance: windows saved through the API classify real rings correctly.

### DC-013 Visit lifecycle
Status: done
- Presses start or join visits from the queue (`backend/src/visitFlow.js`), and a Step Functions run per visit does the timed steps.
- Every message is recorded on the visit's timeline and sent from there (family: DC-015, parent: DC-021).
- Staging has a pretend Echo at `#/test/echo`: a made-up family, a test press, and each family member's alerts. It speaks the parent's messages only for a home with an Echo. Real setup replaces the made-up family.
- `backend/test/visitFlow.test.js` drives every path. A no-answer visit with a late answer was also run on staging.
- Acceptance: an integration test drives a visit through every path (OK, Don't open, no answer then late answer, expected visit).

### DC-014 Snapshots
Status: done with Ring Emulator (a press on a real doorbell waits for the pilot, DC-025)
- A separate Lambda gets the photo (`backend/src/snapshot.js`), so alerts never wait for it. It retries for up to 30 seconds, and only one runs per visit at a time.
- Photos are in a private S3 bucket for 30 days, or 7 with `photoDays: 7` on the household (the owner picks in Settings, DC-037). The visit page uses links that expire after 5 minutes.
- Deleting an account or removing the app deletes its photos, including one still being saved.
- Checked on staging with Ring Emulator: the photo was saved about 3 seconds after the press, and the alert went out in 0.7 seconds.
- Left: watch the first photos expire after 30 days.
- Acceptance: the snapshot shows on the visit page for a real press; expired objects disappear.

### DC-015 Family alert and visit page
Status: in progress
- Done: message copy (`messages.js`, with the extra "Call them now" line for homes without an Echo), signed visit links (`visitLinks.js`), and a basic visit page with both answers.
- Done: push and email alerts with retries (`backend/src/notifier.js`), expired subscriptions dropped, and a setup page (`#/notify`) with a test notification and Home Screen steps for iPhone. Members get their setup link when they join.
- Checked on staging: a test ring reached a real Apple device by push, and an inbox by email, each sent within half a second.
- Done: Watch live, Call {Parent}, and "What happened" on the visit page (`liveView.js`, `doorcheck/history.js`). Checked on staging with Ring Emulator's doorbell.
- Later: DC-021 has to record `sent` on the parent's messages, or they won't appear in "What happened".
- Newer cameras that only send H.265: our server adds it to the browser's offer (`backend/src/sdp.js`), and the page says so if the browser can't play it. Ring's own test camera answers this way (2026-12-23). Not seen playing yet, because that browser couldn't.
- Not needed: choosing a camera on doorbells with several. Ring's docs list only the Elite cameras, and describe no doorbell like that.
- Left: try live view on a real iPhone; try alerts on a real Android phone, and check that the iPhone Home Screen icon opens the setup link; start the React family app.
- Acceptance: press to push received in under 5s on Android and iPhone (logged metric); the email backup arrives; the page passes axe; a decision is recorded once even if tapped twice.

### DC-016 Decisions and relays
Status: done
- Done: answers through the visit link; first answer wins, even at the same moment; the parent and the other members are told on the timeline.
- Speaking the answer to the parent moved to DC-021, which is not in v1 (D-032).
- Acceptance: two members tapping at once yields one decision and a clear message to the second.

## M2 Parent side and pilot (Jan 11 to Jan 24)

### DC-020 Phone calls to the parent
Status: blocked (not in v1, D-020)
- Voice calls with text-to-speech using `phoneScript()`.
- Acceptance: a real call reads each message with the right names; failures are logged and retried once.

### DC-021 Alexa smart home skill
Status: not in v1 (D-032)
- Blocker: a US smart home skill's Lambda has to be in us-east-1. The Alexa console refuses a us-east-2 function (tried Dec 22, 2026), and the current AWS account only allows us-east-2. Only a small forwarding Lambda needs us-east-1; everything else, including ChangeReports, can stay where it is. It needs a standard AWS account.
- Private development skill created. No endpoint yet.
- Done: a ring after an answer is a new visit (D-031), so "it's fine to open" never covers the next person.
- The Event Gateway only confirms it accepted an event, never that the Echo spoke. So alerts keep saying to call, and a failed send tells the family. Don't speak OK if the latest ring is more than 3 minutes old.
- Measure on a real Echo before building the rest: at least 50 triggers, aiming for speech within 5 seconds.
- Self-hosted Lambda in us-east-1. OAuth account linking into DoorCheck (Cognito or a minimal endpoint; log it in DECISIONS.md). AcceptGrant token storage. Discovery of four virtual contact sensors. ChangeReport DETECTED, then NOT_DETECTED after about 10s.
- Acceptance: with a test routine on a real Echo, a press makes the Echo speak within 5 seconds; disabling the skill cleans up the link.

### DC-022 Alexa setup guide
Status: not in v1 (D-032)
- Step-by-step page with screenshots for creating the four routines on the parent's Echo, phrases from `alexaPhrases()` with copy buttons, and a "Send test" button per sensor.
- Acceptance: someone who has never made a routine finishes in under 10 minutes (time it in the pilot).

### DC-023 Door card PDF
Status: done
- Letter size, 28pt+ text, family names and numbers, the cash-or-gold rule, "If you feel unsafe, call 911."
- Done: printed from the browser at `#/door-card` (`frontend/src/doorCardPage.js`). Phone numbers are typed there and never stored.
- Not tried on a real iPhone or printer yet. The iPhone Home Screen app likely can't print, so there the page says to use Safari or a computer.
- Acceptance: prints cleanly in black and white.

### DC-024 Weekly summary
Status: done
- Done: one hourly job emails each home on Sunday at 6:30 pm home time (`backend/src/weeklySummary.js`), with its own on/off setting. It uses at most half our SES sending speed and leaves a fifth of the daily limit, so doorbell alerts still go out.
- Later: doorbell offline time, once Ring's `device_online` and `device_offline` events are recorded.
- Acceptance: correct numbers for a seeded week of visits.

### DC-025 Private app pilot
Status: todo
- Create a private app (up to 5 Ring accounts) pointing at staging; recruit 5 to 10 real households; run `docs/PILOT_PLAN.md`.
- Acceptance: at least 5 households active for 2 weeks; findings logged as tickets.

## M3 Polish and certification (Jan 25 to Feb 1)

### DC-030 Subscription states
Status: done, except the real purchase flow
- Done: plan checks before each new visit (`plan.js`, `doorcheck/plan.js`), pausing, the family's paused and back-on messages, the banner and menu text, `npm run free-access`, and `docs/REVIEWER_NOTES.md`.
- Checked on staging with the made-up family (its `noPlan` scenario): rings ignored without a plan, alerts back once it had free access, and each member told once per change. Ring Emulator's signed subscription events work too.
- Left: a real trial and purchase, which need Ring's beta after certification. Before submitting, add free access on prod for the reviewers.
- States and banners per PRODUCT_SPEC 4.11; signed sample `subscription_*` payload tests; reviewer notes text.
- Acceptance: paused mode sends no parent messages; banners link to Ring's My Apps.

### DC-031 Accessibility pass
Status: in progress (only the phone screen reader checks are left)
- Done: `npm run test:accessibility` opens every screen in Chrome with made-up data, 96 states in all. It checks axe, text and tap target sizes, tab titles, the keyboard (every control reached, focus always visible), and zoom up to 400%. CI runs it on every push. Add new screens to `frontend/test/screens.js`.
- Left: VoiceOver on an iPhone and TalkBack on an Android phone: sign in, answer a visit, turn on notifications, add a visitor.
- Acceptance: no serious or critical axe findings; manual checks logged.

### DC-032 Onboarding polish
Status: in progress (only the timed run with a pilot family is left)
- Done: a signed-out page that explains DoorCheck and linking, a confirmation screen that leads into setup, a Home page with the steps that are left, today's visits, and the next expected visitor, a test ring, a doorbell tutorial, suggested visitors, and offline screens.
- Left: time a pilot family setting up on their own (DC-025).
- Acceptance: a pilot family completes setup unaided in under 10 minutes.

### DC-037 Settings and past visits
Status: done on staging
- `PUT /api/settings/photos` saves the choice first, then deletes or retags the photos already stored (`keepPhotosFor` in `backend/src/photoStore.js`). `photoChange` on the household marks a change that's running or didn't finish, so the owner can finish it from Settings.
- `GET /api/past-visits` returns the last 30 days, 20 at a time, only to the signed-in owner. Photo links expire after 5 minutes.
- Signing out and deleting the account moved from the menu to Settings, and deleting has its own confirmation page.
- Acceptance: switching to 7 days deletes older photos and nothing else, and another home's photos and visits can't be reached.

### DC-033 Privacy, deletion, support
Status: in progress
- In-app delete with confirmation; full deletion on unlink, backups included; public privacy policy, data deletion policy, abuse report link, support page.
- Done: public `/privacy`, `/terms`, and `/support` pages (`backend/src/routes/policies.js`), linked from the bottom of every page. The contact address is `SUPPORT_EMAIL`. In-app deletion covers the household, visits, photos, links, and Ring tokens, and there are no backups.
- Done: the record of deletion requests Ring asks for (`backend/src/deletionLog.js`, D-041), kept for 2 years without saying who asked. `npm run deletions` lists them. The page addresses are in the listing.
- Left: requests sent by email are answered by hand and aren't in the record.
- Acceptance: a deletion test proves no household data remains (tables, S3, logs scrubbed of personal data).

### DC-034 Listing assets
Status: in progress. The text and images are in `docs/listing`, and `npm run listing` checks the lengths and makes the images again. The setup video is made (`npm run listing:video`). Still to do: send the video to Ring PR by January 13, the category and device choices in the portal, and the production links (DC-036).
- Name, benefit-first description, screenshots (onboarding, dashboard, alert), setup video, support contact.
- Acceptance: matches Ring's UX guide listing list and Marketing Guidelines.

### DC-035 Preflight run
Status: in progress
- Run CERTIFICATION_CHECKLIST.md and Ring's preflight checklist; fix every failure.
- Done (first run, 2026-12-23): plain error pages, security headers, a wait and retry when Ring is busy, sign-in that lasts while DoorCheck is used, a weekly, monthly, or no summary email with a link that stops it, who watched live video on each visit, live video that only starts when asked, and alarms for lost Ring links and failed events.
- Done (2026-12-23): one home per Ring account when the email changes, deletion of everything tied to a Ring account with retries, leaving a family or removing someone, telling the owner when the doorbell is no longer shared, and price wording per device.
- Run it again before submitting.
- Acceptance: everything passes, with evidence.

### DC-036 Production and submission
Status: in progress
- Done: `DoorCheck-prod` is deployed with its own keys, table, and URLs. Checked with a made-up signed ring: queued, handled, and nothing saved for an account that isn't linked. Staging logins don't work on prod.
- Blocked on email: SES is in the sandbox, so sign-in codes and alert emails only reach verified addresses. Needs the domain (DC-000), then SES production access.
- Done: the prod URLs are in the Ring Developer Console, and Ring's account linking check passed on 2026-12-23.
- Done: a second run the same day, after screen fixes, cleared three findings: the tutorial (now shows right after linking), alert choices in Settings (now there before setup), and video captions (players are only added once started, and have no sound).
- Done: a third run the same day cleared "no confirmation screen after linking". The page after the confirmation now repeats what was linked. The name and descriptions are saved in the console.
- What its report still lists:
  - The Privacy & Legal questionnaire. The listing step is complete, and the console says the tax interview under Pricing and billing has to be done before the form opens. Ring also wants it to say how long each kind of data is kept, what happens when a plan ends or the app is removed, whether photos and video pass through our servers, and how family members get and lose access.
  - Live video. Ring's test account has no plan, and both of its cameras are offline. Ring asks for a plan and an online camera before the formal review. These accounts no longer need a plan (D-040), but the cameras are Ring's.
- Done: a fourth run the same day, with D-040 on prod. Linking passed and nothing is paused, so Ring tried live video. Its cameras were offline, and Ring answered 400 with a reason our log left out. The log now has it. It also wanted the plan, trial, and renewal date on the Settings or Home page, not only in the menu. They're on Settings now.
- Done: prod updated and a fifth run (2026-12-23). Linking passed, and the plan finding is gone. Left on the report: the questionnaire, and live video.
- Found in that run: signed-in requests that send something (live video, setup, settings, visitors, family) failed with a 500. serverless-express closes the request once the app first waits, and the "signed out everywhere" check waits on the database before the body was read. Bodies under `/api` are now read before that check, and the tests go through the same Lambda adapter, so this can't pass unnoticed again. Fixed on staging and prod.
- Done: a sixth run the same day, with the fix. Ring accepted live video from prod for the first time. Its garage camera answered with H.265 only, which the tester's browser can't play, so the page said so and closed the session. Both of Ring's cameras were also marked offline. Nothing left to fix on our side; tell the reviewers to use a browser that plays H.265, or a camera that sends H.264.
- Checked an ordinary camera with the same player (Indoor Cam, 2nd Gen): it still answers with H.264, 1280x720 at 15 frames a second, with a picture in about 3 seconds.
- Done: the rest of the listing is saved in the console (2026-12-23), except the video, which waits for Ring's PR team.
- Left: lock the price ($7.99/month per device, 7-day trial) and finish billing setup; give the reviewers free access; submit the app with reviewer notes.
- Target: submitted by Feb 1, 2027.

## M4 Launch and growth (Jan 15 to May 1)

### DC-040 Landing page and waitlist, by Jan 15
Status: in progress (on staging)
- Done: `/about` (`backend/src/routes/landing.js`), plain HTML from the server with a doorbell demo, and a waitlist (`backend/src/waitlist.js`) that holds an email address for at most 6 months.
- Don't share or advertise the page until Ring approves DoorCheck, or says in writing that a waitlist page is fine. The Ring Appstore Schedule (section 4) doesn't allow promoting an app before approval. Until then the page asks search engines to leave it out.
- Left: put it at a permanent address (needs prod, DC-036, and the domain, DC-000). Staging loses its data when it's torn down, so don't collect real signups there. At launch, email the list once, delete it, and replace the form with the Ring Appstore badge and link.
- Acceptance: the page follows Ring's Marketing Guidelines, says nothing DoorCheck doesn't do, and passes the accessibility checks.

### DC-041 Funnel analytics, by Feb 15
Status: done on staging, not yet on prod
- Events per Ring's Customer Lifecycle Analytics guide and a simple dashboard: linked, setup done, test ring, trial, paid.
- Done: `backend/src/funnel.js` counts each home once per step, by the week it linked (D-042). `npm run funnel` shows the table, and how far homes got before they removed DoorCheck. Homes from before this count from their next step.
- Left out: people who open the linking page and don't finish. Ring's weekly report has completed links once we're public.
- Alert speed, answer time and visit counts (spec 4.14): `npm run speed` reads them from the last 30 days of logs, which is as long as we keep them. An alarm goes off when 3 alerts in an hour are late or don't send. Test rings count toward alert speed, but not toward visits or answers.

### DC-042 Invite and share, by Mar 1
Status: done on staging, sharing off until Ring approves the app
- "Invite your siblings" from alerts and the weekly email; a share link for friends whose parents have Ring. No paid incentives.
- Done: an owner who gets the alerts alone sees an invitation link on the visit page (after the answer) and in the summary email. It goes away once they invite someone. Settings has "Share DoorCheck", a plain link to our Ring Appstore page with nothing about the family in it.
- Left: after approval, set `RING_LISTING_URL` and deploy. It stays hidden until then, because an app can't be promoted before Ring approves it.

### DC-043 Judge evidence pack, by Apr 15
Status: todo
- Real quotes with permission, usage numbers from logs, accessibility results, 2-minute demo video.

## Stretch (only when M0 to M3 are done)

### DC-050 Contact sensor: door opened during an unchecked visit
Status: blocked (Ring Sensors scope not generally available)

### DC-051 One-tap Alexa routines (Custom Triggers preview)
Status: blocked (needs the published Alexa skill)

### DC-052 AI visit note
Status: todo
- Rekognition labels mapped to a fixed vocabulary ("1 person, no package"), never identity, with the guardrails in Ring's computer vision guidelines, behind a flag.

### DC-053 Chime Pro pause tone
Status: blocked (chimes are Early Access)
