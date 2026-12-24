# DoorCheck

DoorCheck is a Ring Appstore app for families of older adults. When someone rings a parent's Ring Video Doorbell and nobody is expected, the family gets an alert, sees who's there, and calls the parent. One tap, **OK to open** or **Don't open**, tells the rest of the family it's handled.

DoorCheck is a second check before the door opens. It doesn't identify visitors, and it isn't a security system or an emergency service.

## Status

Version 0.1.0, in development for the Ring App Challenge.

- **From Ring's Watchtower sample app, adapted for DoorCheck:** passwordless Ring account linking, signed and deduplicated webhooks, live view, email-code sign-in, and in-app data deletion.
- **Built for DoorCheck:** household setup, family invitations, visitor windows, push and email alerts, photos, the visit page, and daily token refresh.
- **Not in v1:** Alexa announcements (D-032 in [docs/DECISIONS.md](docs/DECISIONS.md)).
- **Next:** See [docs/BACKLOG.md](docs/BACKLOG.md).

## How it works

1. Someone presses the doorbell, and Ring sends DoorCheck a `button_press` webhook.
2. DoorCheck checks the family's visitor windows for that time.
3. If nobody's expected, the family gets a notification. It opens a page with the photo, live view, a call button, and two answers.
4. The first answer goes to the rest of the family, and whoever answered calls the parent.

The full behavior is in [docs/PRODUCT_SPEC.md](docs/PRODUCT_SPEC.md) and the design is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Project layout

| Path | What's inside |
| --- | --- |
| `backend/` | Express app on AWS Lambda: Ring account linking, webhooks, devices and live view API, sign-in |
| `backend/src/doorcheck/` | Visit logic: visitor windows, visit rules, message copy, signed links |
| `backend/test/` | Unit tests |
| `frontend/` | The family app (Vite, plain JavaScript): setup, alerts, visits, visitors, family, settings |
| `infra/` | AWS CDK stack: HTTP API, Lambdas, queue, timers, DynamoDB, photos, alarms |
| `docs/` | Spec, architecture, Ring notes, backlog, decisions, certification |

## Requirements

- Node.js 22 or newer
- An AWS account, with credentials set up (`aws configure` or `AWS_PROFILE`)
- A Ring Developer Console app: Client ID, Client Secret, and HMAC signing key
- An Amazon SES verified sender address for sign-in codes

## Setup

1. **Install and test.**
   ```bash
   npm install
   npm test
   ```
2. **Create the Ring app.** In the [Ring Developer Console](https://developer.amazon.com/ring/console/apps), create an app and save the Client ID, Client Secret, and HMAC signing key right away. Ring shows them once.
3. **Configure.** Copy `.env.example` to `.env` and fill in the Ring values, `SES_FROM_EMAIL`, and `SUPPORT_EMAIL`. Leave `DOORCHECK_STAGE=staging` for now.
4. **Deploy.**
   ```bash
   npm run bootstrap   # once per AWS account and region
   npm run secrets     # once per stage, and after changing a secret in .env
   npm run deploy
   ```
   CDK prints four URLs.
5. **Connect Ring.** Paste each URL into the app's Account linking page in the Ring Developer Console:

   | Ring Developer Console field | CDK output | Value |
   | --- | --- | --- |
   | Account Link URL | `AccountLinkUrl` | `https://<api-url>/ring/link` |
   | App Homepage URL | `AppHomepageUrl` | `https://<api-url>` |
   | Token Exchange URL | `TokenExchangeUrl` | `https://<api-url>/oauth/token` |
   | Webhook URL | `WebhookUrl` | `https://<api-url>/webhooks/ring` |

6. **Link a test account.** Add your Ring account as a test user, open the Ring Appstore in the Ring app, install DoorCheck, and pick your doorbell. You land on a confirmation page that leads into setup.

Production is a separate stack: run `npm run secrets` and `npm run deploy` with `DOORCHECK_STAGE=prod`. The prod table and logs are kept if the stack is ever deleted.

## Local development

`npm run dev` runs the backend on `localhost:3000` and the app on `localhost:5173`, using your `.env` and the deployed staging table. Account linking and webhooks still need the deployed URLs, because Ring can't call `localhost`.

## Scripts

| Command | What it does |
| --- | --- |
| `npm test` | Unit tests |
| `npm run test:accessibility` | Check every screen in Chrome (build first) |
| `npm run dev` | Backend and app locally |
| `npm run build` | Build the app |
| `npm run icons` | Make the app icons from `frontend/public/favicon.svg` |
| `npm run listing` | Check the Appstore listing text and make its images |
| `npm run listing:video` | Make the Appstore video (needs ffmpeg and Ring's badge) |
| `npm run typecheck:infra` | Type-check the CDK app |
| `npm run secrets` | Save the stage's secrets from `.env` to AWS, encrypted |
| `npm run deploy` | Build and deploy the stage in `DOORCHECK_STAGE` |
| `npm run destroy` | Delete the stage's stack |

## Docs

- [Product spec](docs/PRODUCT_SPEC.md): what DoorCheck does, including every message
- [Architecture](docs/ARCHITECTURE.md): AWS design, data model, timing budget
- [Ring integration](docs/ring-integration.md): how linking, sign-in, live view, token refresh, and webhooks work
- [Ring platform notes](docs/RING_PLATFORM_NOTES.md): API facts and gotchas, with sources
- [Backlog](docs/BACKLOG.md) and [decisions](docs/DECISIONS.md)
- [Certification checklist](docs/CERTIFICATION_CHECKLIST.md)

## License

Copyright (c) 2026 Amirtheshwaran Navaneethakrishnan. All rights reserved. Parts are adapted from Ring's Watchtower sample app (MIT-0); see [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
