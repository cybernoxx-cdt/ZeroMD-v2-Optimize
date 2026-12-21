# ZERO MD MINI — powered by ZERO MD V2

ZERO MD MINI is a public, passwordless multi-user edition of the ZERO MD V2 WhatsApp bot. Anyone can open the panel and link their own WhatsApp account. It keeps the V2 command, plugin, media and VoIP engine, and adds a web dashboard with two independent linking methods:

- **Pairing Code** — enter a WhatsApp number with its country code and link using the code.
- **QR Pair** — generate a QR code and scan it from WhatsApp Linked Devices.

Each linked number runs in an isolated V2 worker. Full Baileys auth state (credentials and Signal keys) is encrypted and persisted in MongoDB so linked mini bots can be restored after a Heroku dyno restart. The panel does not require a shared password; a private browser client ID scopes each visitor's session list and remove actions.

## Public panel

- No panel password or login is required. Anyone with the Heroku URL can link a WhatsApp account.
- A visitor's browser stores a random client ID; session listing and removal are scoped to that ID.
- Pairing endpoints have per-IP request limits and each browser can have up to three active pairing attempts.

## Deploy to Heroku

1. Create a Heroku app and connect this repository. Select the `main` branch for deployment.
2. Choose the **Node.js** buildpack. The included `Procfile` starts the dashboard with `npm start`.
3. Add these Config Vars before deploying:

| Config Var | Required | Description |
|---|---:|---|
| `MONGODB_URI` | Yes | MongoDB Atlas connection string |
| `SESSION_ENCRYPTION_KEY` | No | Optional override; generated and persisted automatically when omitted |

| `OWNER_NUMBER` | Recommended | Main owner WhatsApp number, digits only; only this number can use `.addowner` and `.delowner` |
| `PREFIX` | Optional | Command prefix; defaults to `.` |
| `PORT` | No | Supplied automatically by Heroku |

The panel automatically generates a random 32-byte session encryption key on first startup and stores only its wrapped (encrypted) form in MongoDB. The wrapping key is derived from your private `MONGODB_URI`. Keep the MongoDB URI private and unchanged; losing or changing it can make existing encrypted mini-session records unavailable. You can still set `SESSION_ENCRYPTION_KEY` manually as an override if you need to manage the key yourself.

4. Deploy the app and scale exactly one web dyno:

```bash
heroku ps:scale web=1 -a YOUR_APP_NAME
```

5. Open the Heroku app URL. No panel password or login is needed.
6. Choose **Pairing Code** or **QR Pair**, connect a WhatsApp account, and wait for the dashboard to report that it is connected.

## Session management

- Every connected WhatsApp number runs as its own isolated `index.js` V2 worker.
- Session credentials and key files are encrypted with the automatically generated session key before being stored in the `zero_md_mini_sessions` MongoDB collection.
- At startup, the panel restores saved sessions from MongoDB and starts their workers.
- A worker that exits unexpectedly is restarted. A terminal WhatsApp authentication failure (exit code 78) is shown as logged out and requires a fresh link.
- Use the dashboard's **Remove** action to stop a worker and delete its saved mini-session record. This does not remotely unlink the device from WhatsApp; unlink it separately in WhatsApp Linked Devices if required.
- Keep one Heroku web dyno for this app. Running multiple dynos would create duplicate WhatsApp sockets for the same saved sessions.

## Security

- Keep `MONGODB_URI` and any manually supplied `SESSION_ENCRYPTION_KEY` private.
- The public panel uses a random browser client ID to scope each visitor's sessions; do not clear browser storage if you want the same session list on that device.
- Use HTTPS when opening the dashboard (Heroku provides HTTPS).
- Do not expose the dashboard password or session exports in logs, screenshots, or public repositories.

## V2 bot engine

The original ZERO MD V2 command and plugin engine remains in `index.js`; the mini dashboard starts one isolated worker per linked number. Existing V2 commands, including menu, alive, ping, owner, media/link tools, status utilities and VoIP commands, continue to be provided by that engine.

## GitHub Actions

The `ZERO MD MINI CI` workflow validates JavaScript syntax and the Heroku entrypoint on pushes to `main`. It does not start a second WhatsApp runner, avoiding duplicate sessions alongside Heroku.
