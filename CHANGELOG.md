# Changelog

## 0.1.0 (2026-12-21)

- Foundation adapted from Ring's Watchtower sample: passwordless account linking, signed and deduplicated webhooks, token refresh with a per-account lock, live view over WHEP, email-code sign-in, and in-app data deletion.
- CDK stack per stage (`DOORCHECK_STAGE`): staging cleans up on teardown, prod keeps its table and logs.
- Visit logic in `backend/src/doorcheck/`: visitor windows (weekly, one-time, overnight, daylight-saving safe), quiet hours, snooze, ring merging, escalation timing, and first-answer-wins decisions.
- Exact message wording for the parent (Alexa and phone) and the family (text and push).
- Signed, expiring links for family alerts.
- Unit tests with `node:test`, and CI that tests, builds, and type-checks.
- Product spec, architecture, Ring platform notes, backlog, decisions, certification checklist, and pilot plan.
