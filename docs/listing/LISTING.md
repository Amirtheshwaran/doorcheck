# Appstore listing

Text and images for the listing in the Ring Developer Portal. `npm run listing` checks the lengths below against Ring's limits and makes the images again. Every name, number, and visit in the images is made up.

Everything here except the video is saved in the portal (2026-12-24). The customer type is Home, the supported device is Doorbell, and the category is Security and Access Control. The portal also requires a camera type, so that's Outdoor.

When you paste, change straight quotes and apostrophes to curly ones and leave out the dashes. The portal rejects straight quotes and adds its own bullets.

## Public name (30)

DoorCheck

## Short description (125)

When your parent's doorbell rings and nobody's expected, your family gets an alert, takes a look, and calls them.

## Detailed description (500)

When someone rings an older parent's doorbell and nobody's expected, DoorCheck alerts your family. See the photo or watch live, choose "OK to open" or "Don't open", and call your parent.

We use your Ring email, doorbell events, photos, and video. Photos stay 30 or 7 days, your choice. Video is never stored. Visit history and family details stay until you delete your account or remove DoorCheck.

DoorCheck doesn't identify visitors. Alerts can be late or missed. If you feel unsafe, call 911.

## Features (400)

- Alerts on your phone, with email as a backup
- A photo of the visit when there is one, and live view
- Up to five family members, alerted in the order you choose
- Quiet at times you expect a visit, whoever rings
- A large-print card for your parent's door
- No facial recognition and no video recording by DoorCheck
- Photos kept 30 or 7 days, your choice, then deleted within 2 days

## Requirements (500)

- A Ring Video Doorbell at a home in the US, with end-to-end encryption off
- A Ring subscription for that doorbell
- A web browser for each person. iPhone notifications need iOS 16.4 or later and DoorCheck on the Home Screen.
- A plan: 7.99 USD a month per device after a 7-day free trial, which becomes paid unless you cancel. It includes every feature for the whole family. Without a plan, DoorCheck is paused and sends no alerts.
- Ring charges for each device you share, so share only the doorbell.

## Latest release (300)

The first release: doorbell alerts for the whole family, photos and live view, expected visits, and a printable card for your parent's door.

## Developer info (400)

Amirtheshwaran Navaneethakrishnan, independent developer

## Links

These go after the production address. Change them in the portal when the domain changes. Staging addresses don't go in the listing.

- Website: `/about`
- Support: `/support`
- Privacy policy, including how to delete data: `/privacy`
- Terms of Service: `/terms`

## Images

| File | Used for |
|-|-|
| `icon.png` | Icon |
| `main.png` | Appstore main image |
| `1-alert.png` | The notification, and the page it opens |
| `2-setup.png` | The screen after linking |
| `3-home.png` | Home, with today's visits |
| `4-visitors.png` | Expected visits |
| `5-door-card.png` | The card for the parent's door |

Use `main.png` as the video thumbnail too.

## Video

`npm run listing:video` makes `local/setup.mp4`: 30 seconds, 1080p, with captions. The sound is made by the script, so there's no music to license. It mixes in the voice from `local/voice/1.wav` to `8.wav`, one for each line. That's a text-to-speech voice whose license (Apache 2.0) allows commercial use. The file isn't in the repo, because Ring's PR team has to see it before it's published (10 to 12 business days) and its badge is only true once we're listed.

What it says:

1. Mom's doorbell rings. She isn't expecting anyone.
2. And you're an hour away.
3. Meet DoorCheck.
4. When nobody's expected, your family gets an alert.
5. See a photo, or watch live.
6. Say if it's OK to open. Then call her.
7. Link your Ring doorbell, add your family, and you're ready.
8. DoorCheck. Look before the door opens.

The last screen also says: Alerts can be late or missed. In an emergency, call 911.
