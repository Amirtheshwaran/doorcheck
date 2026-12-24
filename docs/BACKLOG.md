# Backlog

What's left. Finished work is in the git history, the behavior is in [PRODUCT_SPEC.md](PRODUCT_SPEC.md), and the reasons are in [DECISIONS.md](DECISIONS.md).

Commit to `main`. Use a branch only for big or risky changes, and delete it once merged.

## Before submitting (by February 15, 2027)

- **DC-000 Email for everyone.** Get a domain, then SES production access. Until then, email only reaches verified addresses.
- **DC-002 Deploy staging from GitHub Actions**, with AWS OIDC, on every push to `main`.
- **DC-025 Pilot.** 5 households using DoorCheck for 2 weeks. It also covers a press on a real doorbell, an encrypted doorbell, and timing a family's setup (goal: under 10 minutes without help).
- **DC-031 Screen readers.** VoiceOver on an iPhone and TalkBack on an Android phone: sign in, answer a visit, turn on notifications, add a visitor.
- **DC-015 Phones.** Live view and joining a family on a real iPhone, alerts on a real Android phone, and H.265 video.
- **DC-023 Door card.** Print it from a phone.
- **DC-014 Photos.** Watch the first ones expire after 30 days.
- **DC-034 Setup video.** Get it approved by Ring PR.
- **DC-036 Submission.** Price, privacy questionnaire, free access for reviewers, and the reviewer notes.
- **DC-035 Preflight.** Run [CERTIFICATION_CHECKLIST.md](CERTIFICATION_CHECKLIST.md) once more.

## After Ring approves the app

- **DC-040 Landing page.** Move it to the domain, swap the waitlist for the Ring Appstore badge, email the list once, and delete it. It can't be advertised before approval.
- **DC-042 Sharing.** Set `RING_LISTING_URL` and deploy.
- **DC-030 Plans.** Go through a real trial and purchase in Ring's beta.

## Later

- **DC-024** Doorbell offline time in the summary email.
- **DC-020** Phone calls to the parent (D-020).
- **DC-021, DC-022** Alexa announcements and their setup guide (D-032). They need a Lambda in us-east-1.
- **DC-050** Door opened during an unchecked visit. Ring's sensor access isn't generally available yet.
