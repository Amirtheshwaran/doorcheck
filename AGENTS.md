# AGENTS.md

Instructions for coding agents working in this repo. The same rules apply to people.

## What DoorCheck does

When someone rings an older adult's Ring Video Doorbell and nobody is expected, DoorCheck:

1. Alerts the family, with a photo, live view, and a button to call the parent.
2. Gives them two choices: OK to open or Don't open. The first answer goes to the rest of the family.

Telling the parent to wait through Alexa isn't in v1 (D-032). The code for it stays, switched off by `hasEcho`.

Expected visitors are time windows the family sets ("Home aide, Tue and Thu, 9:30 to 10:30"). DoorCheck never identifies who is at the door.

## Where the truth lives

| Question | File |
| --- | --- |
| What should it do? | `docs/PRODUCT_SPEC.md` |
| How is it built? | `docs/ARCHITECTURE.md` |
| How does the Ring integration work today? | `docs/ring-integration.md` |
| What does Ring's API actually do? | `docs/RING_PLATFORM_NOTES.md`, then Ring's docs (MCP server: `https://knowledge.appstore-mcp.ring.amazon.dev/mcp`) |
| What's next? | `docs/BACKLOG.md` |
| What's already decided? | `docs/DECISIONS.md` |
| Are we ready to submit? | `docs/CERTIFICATION_CHECKLIST.md` |

If the spec and the code disagree, the spec wins. If the spec looks wrong, stop and ask the owner (Amir). Don't improvise product behavior.

## Repo map

| Path | Contents |
| --- | --- |
| `backend/src/routes/` | Ring account linking, webhooks, devices and live view, sign-in |
| `backend/src/ringClient.js` | Ring API client with serialized token refresh |
| `backend/src/db.js` | DynamoDB single-table access |
| `backend/src/doorcheck/` | Visit logic: windows, visit rules, message copy, signed links. Pure functions, no AWS calls |
| `backend/test/` | Unit tests (`node:test`) |
| `frontend/` | Developer dashboard (Vite, vanilla JS). The family app replaces it (DC-015) |
| `infra/` | AWS CDK stack, one per stage (`DOORCHECK_STAGE`) |

## Hard rules

1. **No secrets in git, logs, or chat.** Ring Client Secret, HMAC signing key, web push and Alexa credentials live in a gitignored `.env` locally and in SSM Parameter Store on AWS (`npm run secrets`). `.env.example` holds names only.
2. **Ring calls are server-to-server only.** The browser never receives Ring tokens, device IDs, account IDs, or subscription IDs.
3. **Webhooks:** verify the HMAC-SHA256 signature on the raw body with a constant-time compare, dedupe on `meta.request_id`, and return 200 within 5 seconds. Slow work goes on a queue.
4. **Account linking:** validate the nonce exactly as documented, never claim a token before the user is signed in, and always finish with both the claim POST and the PATCH to `completed`.
5. **Privacy:** no facial recognition, no identifying or describing who a visitor is, no stored video (snapshots only), snapshots expire after 30 days (7 if the owner chooses), and everything is deleted on `app_integration_removed` or a user's delete request, backups included.
6. **Positioning:** DoorCheck is "a second check before the door opens." Never call it a security system, alarm, or emergency service. User-facing copy says "If you feel unsafe, call 911" where it fits.
7. **Copy:** messages come from `backend/src/doorcheck/messages.js`, which mirrors `docs/PRODUCT_SPEC.md` 4.5 word for word. Change the spec first. Parent messages stay under 35 words.
8. **Accessibility:** the family app meets WCAG 2.2 AA. Body text at least 18px, tap targets at least 44px, never color alone.
9. **Dependencies:** don't add one without saying why in the PR. Prefer what's already in the stack.
10. **Deploys:** agents may deploy staging only. Never deploy with `DOORCHECK_STAGE=prod`.

## Commands

```bash
npm install              # all workspaces
npm test                 # unit tests (backend, node:test)
npm run dev              # backend on :3000 + dashboard on :5173 (needs .env and a deployed table)
npm run build            # build the dashboard
npm run test:accessibility  # check every screen in Chrome (build first)
npm run typecheck:infra  # type-check the CDK app
npm run secrets          # save the stage's secrets from .env to Parameter Store
npm run deploy           # deploy the stage in DOORCHECK_STAGE (default staging)
```

## Definition of done

- Meets every acceptance criterion on the ticket in `docs/BACKLOG.md`.
- Tests added or updated, all passing. Webhook changes include a signed-payload test.
- No secrets, tokens, or Ring IDs in browser responses or logs.
- UI work passes `npm run test:accessibility`, with new screens added to `frontend/test/screens.js`, and works with a keyboard alone.
- `docs/` updated if behavior changed. New choices go in `docs/DECISIONS.md`.
- The PR says what changed, how to test it on the real doorbell, and the risks.
- Ticket status updated in `docs/BACKLOG.md`.
