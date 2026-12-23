# Reviewer notes

Text for the three fields on Ring's certification form (20 to 4000 characters each). Check it against the live app before submitting. Before that, give the reviewers' Ring accounts free access on prod: `DOORCHECK_STAGE=prod npm run free-access -- add <email> 60`.

## Create an account

There's no separate sign-up and no password. Adding DoorCheck from the Ring Appstore creates the account, using the email address of the Ring account, and signs you in. To sign in again later, enter that same email address on DoorCheck's sign-in page, and we email a 6-digit code that works for 10 minutes. An address that hasn't been linked doesn't get a code.

## Link the Ring account

1. Add DoorCheck from the Ring Appstore and share at least one doorbell.
2. Ring opens DoorCheck, which finishes linking by itself. When it says the account is linked, select "Set up DoorCheck".
3. Enter a name and phone number for the person who lives there, choose the doorbell, and save.
4. Select "Turn on notifications here" and turn them on. Alerts also arrive by email. On iPhone, notifications need DoorCheck on the Home Screen first; the page explains how.

## Test it

**A test ring.** On Home, select "Ring the doorbell", then "Start the test", and press the doorbell. The first ring in the next 5 minutes sends the usual alert, marked "Test".

**An unexpected visitor.** Press the doorbell. Within a few seconds, the family gets "Someone's at {name}'s door". Open it to see a photo, if Ring recorded one, and the live view. Choose "OK to open" or "Don't open". Other family members are told the answer. The person at home isn't told automatically, so the page asks the family to call them.

**An expected visitor.** On the Visitors page, add a visit that covers the current time and press the doorbell again. The visit is saved, but it doesn't raise an unexpected visitor alert.

**With a subscription or free trial.** Everything above works. The menu shows the plan and its renewal date, or the date the trial becomes a paid plan.

**Without one.** DoorCheck is paused. Rings aren't saved, and there are no alerts, photos, live video, or weekly emails. Every signed-in page says so and points to the Ring app. Each family member is told once when DoorCheck pauses and once when it's back. Household details, family settings, signing out, and deleting data still work. A visit that was already open can still be answered. A cancelled trial pauses right away. A cancelled paid plan works until the end of the paid month.

The Ring accounts you gave us work without a subscription for 60 days, so you can test everything. Their menu says "Free access" instead of a plan. To see the paused state, use a different Ring account or ask us to end the free access.

**Privacy controls.** Open the menu and select "Settings" to choose how long photos are kept (30 or 7 days), sign out, or delete the account and all its data. "Past visits" in the same menu shows the last 30 days to the account owner.

**Good to know.** DoorCheck never identifies who is at the door. If Ring can't tell us whether there's a plan, alerts keep going.
