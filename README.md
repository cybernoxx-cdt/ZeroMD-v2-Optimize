# Zero MD v2 — Optimized

Zero MD is a WhatsApp bot with a VoIP call system, built on `@dnuzi/baileys` 0.1.8 (Dnuz).

This is the slimmed v2 build: only the core commands are kept. All media-download,
games, AI, and adult plugins from v1 were removed.

## Kept commands

| Command | What it does |
|---|---|
| `.menu` | Categorized command menu (also `.help`, `.commands`) |
| `.alive` | Status card + voice note (also `.online`, `.bot`) |
| `.ping` | Response-speed check (also `.speed`) |
| `.owner` | Owner contact card (also `.creator`) |
| `.pair` | Pairing code via the session-generator site (also `.getpair`, `.clonebot`) |
| `.link` | Upload replied media and get a public URL (also `.uploadlink`) |
| `.tourl` | Save replied audio/video as call media; stacks a playlist of up to 5 (also `.callmedia`; `.tourl clear` empties it) |
| `.check` | Check whether a WhatsApp number is active, banned, or needs the official app (owner-only; also `.bancheck`) |
| `.antidelete` | Report deleted messages to the bot inbox (also `.antidel`) |
| `.alwaysoffline` | Always-offline presence, on/off/status (also `.aoffline`, `.offlinemode`) |
| `.mode` | Switch bot mode: Public / Private / Groups Only / Inbox Only |
| `.restart` | Graceful restart (also `.reboot`, `.rebootbot`) |
| `.vcall` | Voice call a number with media (also playlists: several links in one call) |
| `.acall` | Audio call a number with media (also playlists: several links, or the saved `.tourl` playlist) |
| `.gcall` | Multi-dial group members (separate 1:1 calls, not a shared group call — Dnuz has no group-call API) |
| `.call` | Turn incoming-call auto-answer on/off/status |
| `.call-menu` | Call system menu (inline command) |
| `.c-ping` | Call-system ping (inline command) |
| `.call-mute` | Mute/unmute the mic on the active call (owner-only) |
| `.call-silence` | Silence/resume media playback on the active call (owner-only) |
| `.call-react` | Send an emoji reaction on the active call (owner-only) |
| `.call-video` | Upgrade the active audio call to video (owner-only) |

## Setup

1. Fork / clone this repo and add these **GitHub Secrets**:
   - `SESSION_ID` … `SESSION_ID_10` — one WhatsApp session export per slot
     (slot 1 = `SESSION_ID`, slots 2–11 = `SESSION_ID_1` … `SESSION_ID_10`).
   - `MONGODB_URI` — MongoDB Atlas connection string (settings, modes, sessions).
   - `OWNER_NUMBER` — owner WhatsApp number, digits only.
2. Push to `main`. The GitHub Actions workflow starts the bot (`node multi-session.js`).
3. A new session must be added as a GitHub secret; pairing alone does not start one.

## Multi-session

Up to 11 sessions run as separate workers (`SESSION_ID` = slot 1,
`SESSION_ID_1` = slot 2, …, `SESSION_ID_10` = slot 11). Each worker gets its
own session directory and `SESSION_KEY` (`god-voip-md-<n>`), so MongoDB
settings never collide. A worker that exits with code 78 is terminal
(logged out / revoked); other exits are restarted with backoff.

## Notes

- Baileys: `@dnuzi/baileys` 0.1.8 (Dnuz).
- Self mode is the default: only the owner number can run commands, and
  non-owners get no reply at all.
- All bot messages are in English. Branding is Zero MD only.
