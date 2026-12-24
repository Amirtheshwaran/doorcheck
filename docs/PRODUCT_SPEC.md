# DoorCheck product spec (v1)

v1 is submitted for certification by February 15, 2027. Any change to what it does needs an entry in `DECISIONS.md`.

## 1. The job

When someone rings an older adult's Ring Video Doorbell and nobody is expected, DoorCheck:

1. Alerts the family, with a snapshot, a live view link, and two choices: OK to open or Don't open.
2. Asks whoever answers to call the parent, and tells the rest of the family it's handled.

Alexa announcements aren't in v1 (D-032). Rules below that mention Alexa or an Echo apply only once a home has one connected, which v1 never does.

DoorCheck is a second check before the door opens. It is not a security system, alarm, or emergency service, and it never identifies visitors.

## 2. People

| Role | Who | Uses DoorCheck through |
| --- | --- | --- |
| Parent | Older adult living in the home with the doorbell | The printed door card and a call from family. Never needs the app. |
| Family member | Adult child, sibling, or caregiver. 1 to 5 per household. | Push notifications, email, the family web app |
| Account owner | Whoever owns the Ring account at the parent's home (often a family member) | Installs DoorCheck from the Ring Appstore and links it |

## 3. Requirements

- US Ring account with a Ring Video Doorbell (`capabilities.button_press.supported: true`) covered by a Ring Protect plan.
- End-to-end encryption off on that doorbell (E2EE devices are invisible to the API). Setup detects this and explains it.
- DoorCheck doesn't talk to the parent in v1. The family gets the alert and calls them; setup and the listing say so plainly.
- Each family member turns on notifications. On iPhone that means iOS 16.4 or later with DoorCheck added to the Home Screen. They can turn them off on their other devices, such as a lost phone.
- Optional: the parent's phone number, for the Call {Parent} button.

## 4. Visit flow

A visit is one stretch of doorbell activity. The rules below are implemented in `backend/src/doorcheck/` (`schedule.js`, `visits.js`, `messages.js`).

### 4.1 Creating a visit

- On `button_press`: if an open visit exists for that doorbell and its first ring was under 3 minutes ago, add a ring to it. Otherwise create a new visit. A ring after someone has answered is always a new visit, because it may be someone else.
- An unexpected ring never joins a snoozed or expected visit. It starts its own visit, so the family is alerted. This happens when alerts come back on, or a visitor window ends, between two rings.
- When a family member watches live video, the visit's timeline says who, once per person. The owner also sees it in Past visits.
- When a family member taps Call {Parent}, the others see it on their visit page, with the time: "{Member} started calling {Parent} at {time}. If you don't hear from {Member} soon, call too." It isn't an answer, and alerts go on, because we can't tell if anyone picked up.
- Motion events are stored on the visit timeline if one is open, but never start a visit in v1.
- A press that reaches us more than 2 minutes after it happened starts no alerts or announcements. It's saved in the visit log as arriving late (Ring retries deliveries for over an hour, and "Someone's at the door" would be wrong by then).

### 4.2 Classifying a visit (in this order)

1. **Snoozed:** the family paused alerts (1 hour, 4 hours, or until 8:00 am tomorrow, home time). Log only.
2. **Expected:** the ring falls inside an active visitor window.
3. Otherwise **unexpected**.

Separately, a ring during **quiet hours** (default 9:00 pm to 7:00 am, home time) is marked late. An unexpected late ring uses the FAMILY_LATE message. A visitor window still wins over quiet hours, so a family can expect a night aide.

### 4.3 Expected visits

- Fetch the snapshot.
- Send the quiet note (FAMILY_EXPECTED) to members who opted in. Default: push only, no email.
- No parent announcement.
- The visit page still offers both buttons. If the snapshot doesn't look like the expected visitor, whoever answers "Don't open" is asked to call {Parent}.

### 4.4 Unexpected visits

Within 5 seconds of the webhook, in parallel:

- **Parent:** send VISITOR through Alexa. If the household has no Echo, skip this step and the family alert adds "Call {Parent} now, before the door opens."
- **Family:** alert member #1 in the escalation order (push + email). No decision in 60 seconds: alert member #2, and so on. With "alert everyone at once" on, all members get it immediately.
- **Snapshot:** request it right away. If the media isn't ready, retry with backoff for up to 30 seconds. The visit page shows "Photo loading" until it lands. Ring only has pictures the camera recorded, so if there isn't one, the page says so. Photos are only shown on the visit page, never in a notification or email.

Decision rules:

- A visit keeps the alert order and settings it started with. Changes apply to the next visit.
- First member to tap wins. Choices: `OK_TO_OPEN`, `DONT_OPEN`.
- Relay to the parent through Alexa: OK or DONT_OPEN. With no Echo, the visit page asks the member who answered to call {Parent}.
- Tell the other members with FAMILY_ANSWERED.
- No decision 120 seconds after the first ring: the parent gets NO_ANSWER (Echo households) and all members get FAMILY_NO_ANSWER. A later decision is still relayed.
- Escalation stops as soon as anyone answers.
- The visit closes 15 minutes after its last ring. Answers after that are refused.

### 4.5 Messages (exact copy)

`{Parent}` is the parent's first name or nickname. `{Member}` is the family member's first name. `{They}` is that member's pronoun choice at setup (She, He, They).

**To the parent:**

| Key | Text |
| --- | --- |
| VISITOR | Someone's at the door, and I wasn't told anyone was coming. I've let {Member} know. Please wait for {Member}'s answer before you open the door. |
| OK | {Member} says it's fine to open the door. |
| DONT_OPEN | {Member} says please don't open the door. {They}'ll call you. |
| NO_ANSWER | {Member} hasn't answered yet. You can talk through the door. A real bank, government office, or tech company will never send someone to collect cash or gold. |

**Phone calls** are not in v1 (D-020). If they come back, they use the same words: `Hello {Parent}, this is DoorCheck. {message} Once more: {message}`

**Alexa routine phrases** are static, so setup generates them once per household. One family member: the messages above with that person's name. Two or more:

| Key | Text |
| --- | --- |
| VISITOR | Someone's at the door, and I wasn't told anyone was coming. I've let your family know. Please wait for their answer before you open the door. |
| OK | Your family says it's fine to open the door. |
| DONT_OPEN | Your family says please don't open the door. Someone will call you. |
| NO_ANSWER | Your family hasn't answered yet. You can talk through the door. A real bank, government office, or tech company will never send someone to collect cash or gold. |

**To the family:**

| Key | Channel | Text |
| --- | --- | --- |
| FAMILY_ALERT | Push + email | Someone rang {Parent}'s doorbell at {time}. Nobody's expected. See who's there: {link} |
| FAMILY_LATE | Push + email | Late ring at {Parent}'s door, {time}. Nobody's expected. See who's there: {link} |
| FAMILY_EXPECTED | Push (email optional) | Doorbell at {time}, during {window label}'s window. {link} |
| FAMILY_ANSWERED | Push | {Member} answered the {time} ring: {OK to open / Don't open}. |
| FAMILY_NO_ANSWER | Push + email | Nobody has answered for {Parent} yet. {link} |

`{time}` is home time, like "9:42 AM".

In homes without an Echo, which is every home in v1, FAMILY_ALERT, FAMILY_LATE, and FAMILY_NO_ANSWER also say "Call {Parent} now, before the door opens." before the link. The visit page says "{Parent} hasn't been told to wait. Call now, before the door opens."

Notifications leave out `{link}`, because tapping them opens it. Titles, also used as email subjects:

| Key | Title |
| --- | --- |
| FAMILY_ALERT | Someone's at {Parent}'s door |
| FAMILY_LATE | Late ring at {Parent}'s door |
| FAMILY_EXPECTED, FAMILY_ANSWERED | {Parent}'s door |
| FAMILY_NO_ANSWER | No answer yet for {Parent}'s door |

For a test ring (4.8), "Test: " goes before every title, and the texts change:

| Key | Text |
| --- | --- |
| FAMILY_ALERT | {Parent}'s doorbell rang at {time}. It's probably the test {Owner} started. If you don't know who it is, call {Parent} now. See who's there: {link} |
| FAMILY_ANSWERED | {Member} answered the {time} test ring: {OK to open / Don't open}. |
| FAMILY_NO_ANSWER | Nobody has answered the test ring yet. {link} |

An alert that can't be delivered within 5 minutes is dropped. Once someone answers, alerts that haven't gone out are dropped too, so the answer is always the last thing on the phone.

**About the plan** (4.11). Every member gets these once per change, on every channel they have, whatever their alert settings:

| Title | Text |
| --- | --- |
| DoorCheck is paused | You won't be alerted when someone rings {Parent}'s doorbell. |
| DoorCheck is back on | You'll be alerted when someone rings {Parent}'s doorbell. |

The email about a pause adds: "There's no active DoorCheck plan for this home. It may have ended, or the Ring plan it depends on may have. To turn alerts back on, {Owner} can check both plans in the Ring app. DoorCheck is under My Apps."

**Emails about joining** go to addresses that aren't confirmed yet, so they use `{Member}` and `{Parent}` only if they look like plain names. Otherwise they say "Someone in your family" and "your relative".

| Subject | Text |
| --- | --- |
| You're invited to DoorCheck | {Member} wants you to get an alert when someone rings {Parent}'s doorbell, so you can say if it's OK to open. Join here: {link} The link works for 7 days. If you weren't expecting this, ignore this email. |
| Confirm your email for DoorCheck | Open this link to get an email when someone rings {Parent}'s doorbell: {link} The link works for 7 days. If you didn't ask for this, ignore this email. |

### 4.6 Expected visitor windows

- Fields: label ("Home aide", up to 40 characters), type (weekly or one-time), days of week or a date, start time, end time, optional note.
- Up to 20 windows per household. Times use the home's time zone. The end time isn't included (9:30 to 10:30 doesn't cover 10:30). Windows can cross midnight. Daylight saving never shifts a window.
- Edits apply from the next ring. One-time windows disappear once they're over and don't count toward the 20.

### 4.7 Family app screens

1. **Visit page** (from the alert link; works without login for 30 minutes through a signed link for that visit and member): parent's name, time, number of rings, a Call {Parent} button (`tel:` link, shown when their phone number is saved, and kept if the link expires while the page is open), snapshot, Watch live, the two decision buttons, and a timeline of what happened. After the answer, an owner who's the only one alerted gets a link to invite someone. Live view starts on a tap, has no sound, and works only while the visit is open.
2. **Home:** what needs attention (doorbell offline and since when, or not shared, a new doorbell that isn't watched yet, alerts paused, no way to reach the owner, no plan), the setup steps that are left, today's visits, the next expected visitor, and live video, which starts only when asked. A camera Ring reports as offline says so and has its own "Try live video" button, because Ring's status can be out of date. "Start all video" leaves it out. Video that hasn't arrived after 15 seconds counts as failed. The camera then shows the newest picture Ring has from the last 24 hours, marked as not live and with its time. It asks up to three times over 15 seconds, because a new recording takes a while to arrive. DoorCheck doesn't keep that picture.
3. **Visitors:** list of windows, add, edit, and remove; pause alerts; quiet hours. Times are on the clock at the parent's home, and the page says so.
4. **Family:** members, escalation order, channels per member, invite, remove. The owner is told when someone joins. Members can also leave from their own setup link, and the owner is told. Both ask first.
5. **Parent setup:** name, nickname, phone.
6. **Settings:** the plan and its dates, how long photos are kept (7 or 30 days), sign out here or on all devices, delete the account and all data, and links to the owner's alert settings and the privacy page. Once Ring approves the app, also a link to share DoorCheck with a friend. Switching to 7 days asks first, then deletes older photos right away.
7. **Past visits** (account owner only): the last 30 days, newest first, with when someone rang, how it went, and the photo while it's kept. No live video, and answers can't be changed. The weekly summary is only an email.
8. **Door card:** pick who goes on it, type their numbers, and print (4.10).

### 4.8 Onboarding (target: under 10 minutes to the first test ring)

1. Before the Ring redirect, explain in one screen what linking does. The signed-out page does this.
2. Ring Appstore: the user picks the doorbell and confirms.
3. Account link page: creates the account by itself with the email from Ring's Users API. No form, no password, and nothing to verify.
4. Confirmation: linked devices by their Ring names, online status, what happens next. If no devices are listed yet, the page keeps looking for a few seconds. The next page repeats once, at the top, that the account is linked and which devices are connected.
5. Parent: name, nickname, phone, time zone (prefilled from the device's state). The page asks the owner to check with the parent first. The Family page says what an invited person will see.
6. Family: invite members, set the order. Each member turns on notifications and gets a test one (iPhone users are shown how to add DoorCheck to the Home Screen first).
7. Visitors: add regulars (suggest home aide, meal delivery, cleaner, therapist).
8. Test: "Ring the doorbell now." A TEST alert arrives.
9. Print the door card.

After step 5, Home lists the steps that are left and ticks them off. The owner can do them in any order or hide them. A short tutorial, which can be skipped, shows once: on the page after the confirmation, or on the first visit to Home. Settings offers the owner's alert choices before setup too. The browser keeps them until setup is saved.

**The test ring.** The owner starts it, and the first ring in the next 5 minutes is the test. It works like an unexpected ring, even while a visitor is expected or alerts are paused, and it goes to the family in the usual order. DoorCheck can't tell who rang, so if it's a stranger, the family still hears about it. A second press within 30 seconds joins the test. After that, a ring starts its own visit. The weekly summary leaves tests out.

### 4.9 Weekly summary (Sunday 6:30 pm home time, email)

Subject: `{Parent}'s door this week: {n} rings, {u} unexpected`

Body: rings, expected vs unexpected, rings while alerts were paused, decisions, median answer time, any unanswered visits, when the doorbell was offline, rings we heard about too late to alert anyone, next week's expected visitors, and a link to invite someone if the owner is the only one alerted. One short line on the courier scam pattern, with rotating tips. A week with no rings says so: `{Parent}'s door this week: no rings`.

- Goes to every member with a confirmed email. Each member chooses every Sunday (the default), the first Sunday of the month (covering the 4 or 5 weeks since the last one), or off, separately from alert emails. Each email links to the reader's settings, and has a link that only stops this email and works for 90 days.
- The week runs from Sunday 6:00 pm to Sunday 6:00 pm, and the email goes out half an hour later, when its last visits are over. A household's first week starts when it was set up. An email that fails is tried again every hour until midnight, then dropped.
- It lists each time the doorbell was offline for half an hour or more, so a quiet week isn't mistaken for a broken doorbell. If it's still offline, the subject ends with `, doorbell offline` and the email says what to check. DoorCheck keeps these times for 45 days.

### 4.10 Door card (letter size, 28pt text or larger)

Printed from the browser, which can also save it as a PDF. The owner picks who goes on it and types their numbers. Numbers stay on that page: DoorCheck never receives or stores them. An empty number prints a blank line to fill in by hand.

- "Not expecting anyone? Don't open yet. Wait for a call from {Member}, or call them." With two or more people, {Member} is "your family".
- "A real bank, government office, or tech company will never send someone to collect cash or gold."
- Family names and phone numbers.
- "If you feel unsafe, call 911."

### 4.11 Subscription states

Source of truth: `subscription_activated` / `subscription_deactivated` webhooks plus `GET /v1/accounts/me/subscriptions`.

| State | Behavior |
| --- | --- |
| Active paid plan | Full service. The menu and Settings show the date it's paid through, when it renews |
| Active trial | Full service. The menu and Settings show the date it becomes a paid plan |
| No plan, or an inactive one | Paused |
| A plan for a different home | Paused. The banner says to add this doorbell in the Ring Appstore |
| Ring can't be reached | Full service, and we ask again at the next ring |

- **Price:** $7.99 a month per device, because Ring charges for each camera or doorbell shared with DoorCheck. Tell people to share only the doorbell. A plan for any device at the home turns on alerts.
- **Paused** means rings aren't saved and there are no alerts, parent messages, photos, live video, or weekly emails. Every signed-in page has a banner that points to the Ring app. Setup, family settings, signing out, and deleting data still work.
- A visit that's already open when the plan ends goes on to its end.
- A cancelled trial ends right away, because Ring tells apps to stop access at once. A cancelled paid plan runs to the end of the paid month.
- Ring doesn't say why a plan ended, so one banner covers both reasons: the DoorCheck plan, or the Ring plan it depends on.
- Only a "no" from Ring in the last 30 seconds can pause anything. An unclear answer about which home a plan covers counts as covered.
- Ring's reviewers and our test accounts can be given free access for a limited time. The accounts Ring's automatic check uses (`@certagent.developer.ring.com`) always have it.

Never build subscription management in the app. Link to Ring's My Apps.

### 4.12 Privacy

- Stored: household details, family names and contact info, visitor windows, visit log, snapshots (30 days by default, 7-day option), Ring and Alexa tokens (encrypted before they're stored).
- Never stored: video, face data, anything identifying a visitor.
- Delete everything (including backups) on `app_integration_removed` or the in-app delete request. That covers every DoorCheck user linked to that Ring account.
- Keep a record of each deletion request made in DoorCheck or the Ring app for 2 years: when, from which, and a reference number. Never who. The owner sees the reference after deleting in DoorCheck.
- When a family member leaves or is removed, their name, email, settings, and browsers are deleted right away. Past visits say "Someone" instead.
- If Ring stops accepting DoorCheck's link to the account, tell the owner once how to reconnect.
- If the doorbell goes offline and Ring still says so 30 minutes later, tell the owner once, and once more when it's back. A ring or motion also means it's back. Shorter outages, like a router restart, aren't worth an alert.
- If the doorbell is no longer shared with DoorCheck, tell the owner once. It stays in the household, so sharing it again turns alerts back on.
- Visitor photos are never used for marketing.
- Public pages at `/about` (what DoorCheck is, and the waitlist), `/privacy` (with the data deletion policy), `/terms`, and `/support` (with the abuse report link).
- Waitlist: an email address, used for one email when DoorCheck is ready. It's deleted after that email, within 6 months, or when the account with that address is deleted.
- The public pages open without signing in. Update `/privacy` whenever we store, share, or keep something new.

### 4.13 Accessibility

WCAG 2.2 AA. Body text 18px or larger at the normal setting, and it grows with the text size set in the browser or phone (checked at twice the size), tap targets 44x44px or larger, visible focus, respects reduced motion, follows the phone's light or dark setting, plain language, captions on the setup video.

### 4.14 Metrics we log (no personal data in metrics)

- `webhook_to_family_alert_ms`, `webhook_to_parent_message_ms`
- `visits_total`, `visits_unexpected`, `decisions_ok`, `decisions_dont_open`, `no_answer_total`
- `answer_time_ms` (median and p90), from the first ring
- `setup_completed`, `alexa_setup_completed`, `first_test_ring`
- Funnel: linked, setup done, first test ring, first visit, first answer, trial, paid, removed (follow Ring's Customer Lifecycle Analytics guide). Each home counts once per step, in the week it linked. Only totals outlive an account

### 4.15 Not in v1

Alexa announcements (D-032), text messages, automated phone calls, contact sensor features, AI visit notes, chime tones, motion-started visits, native iOS/Android apps.
