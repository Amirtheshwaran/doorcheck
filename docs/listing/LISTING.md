# Appstore listing

Text and images for the listing in the Ring Developer Portal. `npm run listing` checks the lengths below against Ring's limits and makes the images again. Every name, number, and visit in the images is made up.

## Public name (50)

DoorCheck

## Short description (125)

When your parent's doorbell rings and nobody's expected, your family gets an alert, takes a look, and calls them.

## Detailed description (500)

When someone rings an older parent's doorbell and nobody's expected, DoorCheck alerts your family. Look at the photo or watch live, choose "OK to open" or "Don't open", and call your parent. No answer? The next person is alerted.

We use your Ring email, doorbell events, photos, and video to alert the family you invite. We never sell your data.

DoorCheck doesn't speak to your parent or identify visitors. Alerts can be late or missed. In an emergency, or if you feel unsafe, call 911.

## Features (400)

- Alerts on your phone, with email as a backup
- A photo of the visit when there is one, and live view
- Up to five family members, alerted in the order you choose
- Quiet at times you expect a visit, whoever rings
- A large-print card for your parent's door
- No facial recognition and no video recording by DoorCheck
- Photos kept 7 or 30 days, then deleted within 2 days

## Requirements (500)

- A Ring Video Doorbell at a home in the US, with end-to-end encryption off
- A Ring subscription for that doorbell
- A web browser for each person. iPhone notifications need iOS 16.4 or later and DoorCheck on the Home Screen.
- A plan: $7.99 a month per device after a 7-day free trial, which becomes paid unless you cancel. It includes every feature for the whole family. Without a plan, DoorCheck is paused and sends no alerts.
- Ring charges for each device you share, so share only the doorbell.

## Latest release (300)

The first release: doorbell alerts for the whole family, photos and live view, expected visits, and a printable card for your parent's door.

## Developer info (400)

Amirtheshwaran Navaneethakrishnan, independent developer

## Links

Add the production address once it exists (DC-036). Staging addresses don't go in the listing.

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

`npm run listing:video` makes `local/setup.mp4`: 30 seconds, 1080p, no sound. Everything is said in words on the screen. The file isn't in the repo, because Ring's PR team has to see it before it's published (10 to 12 business days) and its badge is only true once we're listed.

What it says:

1. When Mom's doorbell rings, you can look too. Compatible with Ring Video Doorbells.
2. Link your doorbell. Add DoorCheck in the Ring app and share the doorbell.
3. Add your details. Pick the doorbell and say who lives there. It takes about two minutes.
4. Turn on alerts. Then invite your family, up to five people in all.
5. Someone rings, and nobody's expected. Your family gets an alert.
6. Look, then answer. See the photo or watch live. Choose OK to open or Don't open.
7. Then call. DoorCheck doesn't speak to your parent. You do.
8. Look before the door opens. Alerts can be late or missed. In an emergency, call 911.
