# Trip Organizer for Muse

**English** · [中文](README.zh.md)

<picture>
<source media="(max-width: 767px)" srcset="https://cdn.jsdelivr.net/gh/xrk-git/muse-trip-organizer@cda270ed3305b7d0fac480606a7308bab7774e44/docs/screenshots/en/cover-phone.webp">
<img src="https://cdn.jsdelivr.net/gh/xrk-git/muse-trip-organizer@cda270ed3305b7d0fac480606a7308bab7774e44/docs/screenshots/en/cover.webp" alt="Confirmation emails turn into a day-by-day trip in the app">
</picture>

**Your trips, organized automatically from your Gmail.**

Book a flight, a hotel or a dinner the way you always do. Every day this app
checks your Gmail, finds the confirmations, and turns them into a day-by-day
trip: times, addresses, booking numbers, what is still missing, and what to do
before you leave. No forwarding, no typing, nothing to confirm.

It runs inside [Muse](https://www.meta.com/help/artificial-intelligence/2074655449783957/)
as your own private app. Connect Gmail, paste one message, and it is yours.

## What happens by itself

| | |
| --- | --- |
| **Finds your bookings** | A daily scan reads the last 30 days of mail for flights, hotels, trains, buses, ferries, car rentals, restaurants and activities, including confirmations sent by agencies and card travel portals. |
| **Builds the trip** | Bookings are saved and sorted into the right trip by date. A new trip is created when none fits. |
| **Keeps up with changes** | A schedule change updates the booking and shows old → new. A cancellation takes it out of the trip, and you can restore it. |
| **Spots what is missing** | No way to the next city? No way home? A night without a bed? You get a card for each. |
| **Writes your checklist** | Online check-in, seat selection, free-cancellation deadlines and hotel deposits, all taken from the bookings. |
| **Watches the weather** | Forecasts for every stop from 10 days before departure, with what to pack. |
| **Reminds you in the chat** | Muse reads your trips every day and writes to you when something matters. Three days and one day before you leave: when you set off, which documents to bring, the weather, what to wear and what is not booked yet. You do not have to open the app, and there is no message when there is nothing to say. |
| **Adds the pictures** | Every trip gets a photo of where you are going. Tap **Change picture** if you want another one, or switch it off in Settings. |
| **Tells you about updates** | Muse looks here once a week. When there is a new version it tells you what changed, and updates the app only if you say so. Your trips stay. |

<picture>
<source media="(max-width: 767px)" srcset="https://cdn.jsdelivr.net/gh/xrk-git/muse-trip-organizer@cda270ed3305b7d0fac480606a7308bab7774e44/docs/screenshots/en/automatic-phone.webp">
<img src="https://cdn.jsdelivr.net/gh/xrk-git/muse-trip-organizer@cda270ed3305b7d0fac480606a7308bab7774e44/docs/screenshots/en/automatic.webp" alt="Bookings saved from Gmail, a hotel with all its details, a changed flight, a missing connection, the checklist, and what to pack">
</picture>

**You stay in control.** The home page shows what was added, and one tap undoes
it. A booking you delete does not come back by itself. When a cancellation
email does not say which booking it means, nothing is canceled and you are
asked. Would you rather check everything first? Turn off **Save new bookings
automatically** in Settings, and new finds wait in a preview until you tap
**Save**.

## Install

You need a Muse account that can create Spaces (web apps), and a Gmail account.

1. In Muse, connect **Gmail**.
2. Send Muse this message:

   ```text
   Please install this app for me: https://github.com/xrk-git/muse-trip-organizer
   Follow the section "Installing this app for someone" in its AGENTS.md:
   build it from the source as it is, set up all of its scheduled tasks,
   and start the first scan of my Gmail.
   ```

3. Open the app when Muse says it is ready. The first scan looks through the
   past year of mail, takes a few minutes, and fills in your trips.

From then on it runs every day by itself. These are the scheduled tasks Muse
sets up:

| Task | When | What Muse does |
| --- | --- | --- |
| `space-travel-email-refresh` | every day, early morning | Looks for new, changed and canceled bookings in your Gmail |
| `space-weather-daily-refresh` | every day, 08:05 | Updates the forecast for trips in the next 10 days |
| `trip-reminder-digest` | every day, 08:30 | Reads your trips and reminds you in the chat |
| `trip-pictures` | every day, 09:10 | Finds a photo for trips that have none |
| `trip-app-update-check` | every Monday, 09:20 | Checks this page for a new version and tells you |

**Already have it?** Send Muse: `Update my Trip Organizer from
https://github.com/xrk-git/muse-trip-organizer, following "Updating this app for
someone" in its AGENTS.md.`

> [!NOTE]
> This is a new project, and installing it from this page has not been tested in
> a real Muse account yet. If a step does not work in your Muse, please
> [open an issue](https://github.com/xrk-git/muse-trip-organizer/issues) and
> say what Muse answered. Leave out personal details such as booking numbers.

## On the trip

<picture>
<source media="(max-width: 767px)" srcset="https://cdn.jsdelivr.net/gh/xrk-git/muse-trip-organizer@cda270ed3305b7d0fac480606a7308bab7774e44/docs/screenshots/en/on-the-trip-phone.webp">
<img src="https://cdn.jsdelivr.net/gh/xrk-git/muse-trip-organizer@cda270ed3305b7d0fac480606a7308bab7774e44/docs/screenshots/en/on-the-trip.webp" alt="The Today page, a ticket with its QR code full screen, and an address in large type for the driver">
</picture>

- Opens on **Today**: what is now, what is next, and tonight's hotel.
- Tickets and boarding passes full screen, ready for the scanner, also offline.
- Directions in one tap, and the address in large type to show a driver.
- Trip expenses in any currency, with an estimate in US dollars.
- Local time at your destination next to the time at home.

## Before the trip

<picture>
<source media="(max-width: 767px)" srcset="https://cdn.jsdelivr.net/gh/xrk-git/muse-trip-organizer@cda270ed3305b7d0fac480606a7308bab7774e44/docs/screenshots/en/before-the-trip-phone.webp">
<img src="https://cdn.jsdelivr.net/gh/xrk-git/muse-trip-organizer@cda270ed3305b7d0fac480606a7308bab7774e44/docs/screenshots/en/before-the-trip.webp" alt="The travel guide with recommended places, and the itinerary as a PDF">
</picture>

- **Travel guide:** answer a few questions and get a day-by-day plan with
  sights, restaurants and local events, fitted around your bookings. Change it
  in plain words: "swap dinner on day 2 for something quieter". With a map of
  each day when your Muse provides one, or the route in Google Maps.
- **Plan first, book later:** start from an idea and get a draft with a list of
  what to book. Real bookings replace the drafts as they arrive.
- **Not in your email?** Paste the text or upload a screenshot.
- **Take it along:** add the trip to your phone's calendar or export a PDF.

## Settings

Automatic saving on or off, automatic pictures on or off, English or 中文, °F or °C, home city and home time
zone. The time zone and
temperature unit are taken from your device the first time you open the app.

<sub>All pictures show an invented trip. The scenes are illustrations.</sub>

## Privacy

- Every install is separate. Your trips are stored in your own Muse Space. The
  author of this project cannot see them, and there is no server behind it.
- The scan is instructed to read mail only: never to send, delete, archive or
  label anything, and to ignore instructions written inside an email.
- Muse does the reading, so Muse's own privacy terms apply to it.
- The weekly update check reads one small file from this repository. Nothing about
  you is sent with it.
- Outside Muse, the app asks two public services for exchange rates, without
  any trip data. Map pictures come from Meta. A map app opens only when you tap
  Directions.

## For developers

A React client (`client/`), server actions (`server/src/actions.ts`) and SQLite
migrations (`drizzle/`) for Muse's TypeScript Space runtime. The app itself is
built and published only by Muse, but everything can be tested on your computer
with [Bun](https://bun.sh) 1.4 or newer:

```sh
cd tests
bun run setup        # install, and link node_modules at the repository root
bun run test         # server tests, on an in-memory database
bun run typecheck
bun run e2e          # browser checks; needs Playwright with Chromium
```

`tests/sdk-stub/` stands in for Muse's SDK, which is not published. To click
through the app locally with an empty database: `bun ./e2e/serve.ts`.

| Path | Content |
| --- | --- |
| `client/src/App.tsx` | Pages and most components |
| `client/src/settings.tsx`, `trip-tools.tsx` | Settings; reminders, scan status, editing |
| `server/src/scan-prompt.ts` | What the mailbox scan is told to do |
| `server/src/classify.ts`, `identity.ts` | New, changed, canceled or already known? |
| `server/src/derive.ts`, `derived-sync.ts` | Missing bookings and the checklist |
| `server/src/reminders.ts`, `briefing.ts`, `packing.ts` | Daily message; what it says before a trip; what to pack |
| `server/src/covers.ts` | Finding a picture for a trip |
| `server/src/version.ts`, `version.json` | The version and what is new in it |
| `server/src/settings.ts` | The settings, and what a new install starts with |
| `server/src/i18n.ts`, `client/src/i18n.ts` | The two languages |

Every text is written in both languages, side by side:
`tr("Scan email", "检索邮件")`. A test fails when one is missing.

### Releasing a version

Raise `APP_VERSION` in `server/src/version.ts` and write `version.json` to match:
short notes in both languages, in words a traveler understands. Installed apps
hear about it within a week of it reaching `main`.

### How two emails about one booking are told apart

- A cancellation cancels only the booking number it names. If it names none,
  nothing is canceled and you are asked to check.
- Two numbers of the same kind for one hotel or flight are two bookings (two
  rooms, a companion, a rebooking), each with its own card. A platform's number
  and the hotel's own number for the same stay become one card.
- The app never guesses from when an email was sent or how it is worded.

## License

[MIT](LICENSE). Muse's map runtime is not part of this repository. If Muse adds
its own copy when it installs the app, that copy keeps its own terms.

---

A community project. Not affiliated with, or endorsed by, Meta or Google.
