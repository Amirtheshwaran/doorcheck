# Decisions

Settled choices. Don't reopen them without a new entry that says why. Add new ones at the bottom.

| ID | Date | Decision | Why |
| --- | --- | --- | --- |
| D-001 | 2026-12-10 | Visits start on `button_press` only | Motion would fire every time the parent leaves their own home |
| D-002 | 2026-12-10 | No "say yes" step for the parent; Alexa announces and checks with family automatically | One less thing for a senior to do under pressure |
| D-003 | 2026-12-10 | Family gets two choices (OK to open, Don't open) plus a call link | Keeps Alexa setup to four routines |
| D-004 | 2026-12-10 | $7.99/month per location, 7-day free trial | $4.99 x 100 accounts = $499, short of the $500 MRR minimum. Price changes take 45+ days, so lock it before submitting |
| D-005 | 2026-12-10 | Start from Ring's Watchtower sample (MIT-0) | Linking, signed webhooks, and live view already work and pass most of Ring's preflight checklist |
| D-006 | 2026-12-10 | Alexa through a self-hosted smart home skill with four virtual contact sensors that trigger family-made routines | Third-party skills can't speak on demand. Proactive Events only make notifications, and ProactiveNotificationSource only has fixed templates |
| D-007 | 2026-12-10 | Replaced by D-020. Twilio toll-free number for texts and calls in v1 | Fastest setup. Toll-free verification is needed for texts, so start it early January |
| D-008 | 2026-12-10 | Contact sensor features stay behind a flag until Ring's Sensors scope is generally available. The scope choice at app creation waits for office hours answers | Apps with Early Access scopes can't publish before general availability |
| D-009 | 2026-12-10 | No facial recognition or visitor identification, ever | Ring's content policy, privacy, and trust |
| D-010 | 2026-12-10 | Snapshots only, 30-day default retention (7-day option). No stored video | Keep as little data as possible |
| D-011 | 2026-12-10 | The visit page opens from a signed link (30 minutes, one visit, one member) | Family must be able to answer in seconds without logging in |
| D-012 | 2026-12-10 | The family app is a React + TypeScript PWA. No native apps in v1 | Ring recommends web first; time budget |
| D-013 | 2026-12-10 | Alexa phrases use the member's name for one-member households and "your family" otherwise; phone calls always use names | Routine phrases can't change per visit |
| D-014 | 2026-12-21 | A visitor window beats quiet hours. Quiet hours only mark a ring as late | Families need to be able to expect a night aide |
| D-015 | 2026-12-21 | Unit tests use `node:test`, built into Node 22 | No test framework to install or maintain |
| D-016 | 2026-12-21 | Keep the Watchtower developer dashboard until the React family app replaces it (DC-015) | Linking and live view work end to end from day one |
| D-017 | 2026-12-21 | One CDK stack per stage, picked by `DOORCHECK_STAGE`. Staging deletes its data on teardown; prod keeps it | Testing never touches real families' data |
| D-018 | 2026-12-21 | Phone calls say: "Hello {Parent}, this is DoorCheck." then the message, then "Once more:" and the message again | Older adults often miss the first few seconds of a call |
| D-019 | 2026-12-21 | Answers count on expected visits too | If the snapshot doesn't look like the aide, the family can still say "Don't open" |
| D-020 | 2026-12-22 | No texts or automated phone calls in v1. The family gets web push with email as backup, and the parent hears Alexa. Homes without an Echo get family alerts only | No budget for a phone number or per-message fees. Trade-off: parents without an Echo aren't told to wait automatically, and iPhone users must add the app to the Home Screen. Revisit once subscriptions can pay for calls |
| D-021 | 2026-12-22 | Secrets live in SSM Parameter Store, and the backend encrypts Ring tokens itself (AES-256-GCM) with a key kept there | Same encryption at rest as Secrets Manager without a monthly fee per secret or a customer-managed KMS key. Trade-off: rotation is manual, and losing the token key means every customer links again |
| D-022 | 2026-12-22 | Ring events go through one SQS FIFO queue, one event per worker call. Removing DoorCheck is the exception and deletes data before we answer Ring | A press isn't lost if handling fails, and one doorbell can't hold up another. Trade-off: a failing event delays that doorbell's later events by up to about two minutes before it moves to the dead-letter queue |
| D-023 | 2026-12-22 | Each message is added to the visit's timeline in the same versioned write as the step that caused it, and one Step Functions run per visit does the timed steps | Retries, timers, and two people answering at once can't repeat or contradict a message. Trade-off: sending (push, email, Alexa) has to work from the timeline |
| D-024 | 2026-12-22 | A press that arrives more than 2 minutes late is saved but not announced | Ring can retry for over an hour. A stale "Someone's at the door" would worry the parent for nothing |
| D-025 | 2026-12-22 | Family alerts use standard web push (VAPID), sent straight from the Lambda that handled the step, and turned on through a signed link per family member | No app store, no push vendor, and no cost. A missed alert matters more than a repeated one, so a message can go out twice if a Lambda dies while sending. Trade-off: iPhone users have to add DoorCheck to the Home Screen |
| D-026 | 2026-12-22 | The parent hears "I've let {Member} know", not that a picture was sent | Ring only has frames the camera already recorded, so some rings have no photo. The parent should never hear something untrue |
| D-027 | 2026-12-22 | An alert link can open live view, but only for its own visit's doorbell, only while the visit is open, on a tap, and without sound | The family needs to see the door without signing in. These limits keep a forwarded link from becoming a camera feed, and save doorbell batteries |
| D-028 | 2026-12-22 | Setup adds the account owner as the first family member. An Echo counts only once DoorCheck can speak on it, whatever the owner answers | A household with nobody to alert would miss every ring. Until the Alexa skill is linked (DC-021), alerts must say the parent hasn't been told to wait, so someone calls |
| D-029 | 2026-12-22 | A family member's email gets alerts only once they've shown it's theirs, by joining from the emailed invitation or opening a confirmation link. A household can send 20 of these emails a day | An alert link lets its reader see the photo and answer the door, so a typo must not send it to a stranger. The limit keeps DoorCheck from being used to email strangers |
| D-030 | 2026-12-22 | An unexpected ring starts its own visit instead of joining a snoozed or expected one | Otherwise a stranger who rings twice as a pause or visitor window ends would never raise an alert |
| D-031 | 2026-12-22 | A ring after a visit is answered starts a new visit | The answer was about the first person. Someone else ringing a minute later would raise no alert, right after the parent heard it's fine to open. Trade-off: an impatient visitor who rings again alerts the family twice |
| D-032 | 2026-12-23 | v1 ships without Alexa. The family gets the alert and calls the parent | US smart home skills need a Lambda in us-east-1, and our AWS account only allows us-east-2. Trade-off: nothing tells the parent to wait, so the door card and a quick call matter more, and saving the parent's phone number helps. The Alexa rules and messages stay in the code, switched off by `hasEcho` |
| D-033 | 2026-12-22 | If Ring can't say whether there's a plan, alerts keep going | A missed alert is worse than a free one. Trade-off: some customers get a little service they haven't paid for |
| D-034 | 2026-12-22 | Plans are only required on prod, and for one test family on staging | Ring gives staging accounts no subscriptions, so requiring one would pause all our testing |
