# Building this web artifact

This directory is a web artifact — a TypeScript space: a React client in
`client/`, server actions in `server/src/actions.ts`, the schema in
`server/src/schema.ts`, and Drizzle SQL migrations in `drizzle/` (see
`space.json` for its runtime and slug).

Build, audit, and ship it only through the web-artifact builder interface your
session provides — the exact plan → build → audit → submit flow, how to edit or
inspect an existing artifact, and the schema/migration commands are all in your
builder instructions and the artifacts skill, which stay current if that
interface ever changes. Do not hand-edit the
built bundle under `.space-build/`, and do not `bun run build`: neither
publishes the artifact.

If you are not the builder subagent (for example, the main assistant landed
here), do not build from this directory. List the existing artifacts and
request a change by describing the edit — that spawns a builder to do the
work.

## This artifact's data

This artifact's data lives in `app.db`, managed by the app: read it with the
artifact inspect data operations and change it through the app's own actions
(`artifact.invoke_action`) or an artifact edit, never by running sqlite or
scripts against the file.

## Installing this app for someone

Someone who asks you to install this app from its repository wants their own
working copy, not a new design. If you are the main assistant, hand steps 1
and 2 to a builder.

1. **Create a new web artifact from this source, as it is.** Take over
   `client/`, `server/` (with `server/.generated/`), `drizzle/`,
   `package.json`, `bun.lock`, `bunfig.toml`, `tsconfig.base.json`,
   `space.json` and `LICENSE`. Do not redesign, translate or regenerate the
   code, and do not copy `tests/` or `docs/`. Change only what your builder
   requires: the slug, the platform version, the path of `@hatch/space-sdk`.
   Always make a new artifact: never build over one the user already has.

   *Maps, if you can:* `client/src/assets/hatch-maps.js` and `hatch-maps.css`
   are stand-ins. Replace both with the files of the same names from the
   platform's map runtime (`/opt/muse/assets/artifacts/map-runtime/dist/`). If
   they are not there, leave the stand-ins: the app works without them and
   links to Google Maps.
2. **Build, audit and submit it** as described above. The database starts
   empty; do not add example trips.
3. **Check the Gmail connector.** If Gmail is not connected, ask the user to
   connect it before going on. The app only ever reads mail.
4. **Create three scheduled tasks**, in the user's time zone:

   | Name | When | Action | Arguments |
   | --- | --- | --- | --- |
   | `space-travel-email-refresh` | daily, early morning | `refreshFromEmail` | `{"lookbackDays": 30}` |
   | `space-weather-daily-refresh` | daily, 08:05 | `scheduledWeatherRefresh` | `{}` |
   | `trip-reminder-digest` | daily, 08:30 | `dailyReminderDigest` | `{}` |

   If the user already has tasks with these names for another copy of the app,
   leave those alone and add a suffix to the new names.
   The first two run silently. For the third, post the returned `message` to
   the chat, word for word, when `hasContent` is true, and nothing otherwise.
5. **Set the language** with `saveSettings`: `{"lang": "en"}`, or
   `{"lang": "zh"}` when the user writes Chinese. Time zone and temperature
   unit are filled in from their device when they open the app. A new install
   saves the bookings it finds automatically. If the user wants to check them
   first, add `"autoSave": false`.
6. **Start the first scan**: `refreshFromEmail` with `{}`. It searches further
   back than the daily one.
7. **Tell the user** how to open the app, that the first scan takes a few
   minutes, and that what it finds is saved to their trips automatically, with
   an undo on the home page and a switch in Settings. If any step could not be
   done, say which one and why.
