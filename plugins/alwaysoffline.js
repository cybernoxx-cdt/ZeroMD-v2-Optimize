// ============================================================
//  alwaysoffline.js — SHAVIYA-XMD always-offline, ported to Zero MD
//  👻 Always Offline / Invisible Mode Plugin
//  ✅ MongoDB persistence — state saved after restart
//  ✅ File fallback — saves to data/offline_state.json
//  ✅ Startup hook — presence applied on connect
//  Source: cybernoxx-cdt/SHAVIYA-XMD plugins/always-offline.js
//  (SHA 89e0d0aa) — mechanism kept intact, adapted to Zero MD:
//    * ESM (Zero MD plugins are ESM, not CommonJS)
//    * sid comes from the caller (index.js passes SESSION_KEY, the
//      command passes ctx.state.sessionKey) — Zero MD has one socket
//      per worker, no global._activeConns map to look the sid up in
//    * hook guard is a per-socket WeakSet, not a module-level flag —
//      start() runs on every reconnect with a NEW socket, so a
//      once-ever flag would lose the hook after the first reconnect
//    * the 4s setTimeout startup load is replaced by
//      applySavedOfflineState(conn, sid), called by index.js in the
//      connection 'open' handler (socket is connected then, so the
//      initial sendPresenceUpdate actually lands)
//    * Default is ON (SHAVIYA defaults OFF) — Zero MD's convention,
//      and the owner wants it always on
//    * State lives in SHAVIYA's own `bot_offline_state` collection
//      + the file fallback — NOT Zero MD's old
//      `alwaysOffline:<SESSION_KEY>` settings key (that key is now
//      orphaned; nothing reads it). A fresh install starts ON.
//  How it keeps the account offline (SHAVIYA's model): the plugin
//  re-asserts 'unavailable' on EVERY incoming message, on toggle,
//  and on connect. That re-assert is what corrects the library leak
//  (Elaina sends a bare <presence> with no type — i.e. 'available'
//  — when the push name changes, bypassing all app logic). The bot's
//  'unavailable' does NOT hide the phone's 'available' — presence is
//  per-device — so Online still shows when the owner opens WhatsApp
//  on the phone, and only then. Presence-silence (sending nothing)
//  was tried and FAILED: with no re-assert, the leaked 'available'
//  was never corrected and the account stayed Online.
//  Presence ONLY — no updateLastSeenPrivacy / updateOnlinePrivacy
//  calls, no privacy setting changes.
//  `.alwaysoffline on | off | status` (aliases .aoffline,
//  .offlinemode). Owner-only. 👻 react on invocation.
// ============================================================

import mongoose from 'mongoose';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ─── FILE FALLBACK PATH ──────────────────────────────────────
const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
function getFallbackFile(sid) { return path.join(DATA_DIR, `offline_state_${sid}.json`); }

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ─── MONGOOSE MODEL ──────────────────────────────────────────
let _OfflineModel = null;

function getModel() {
    if (_OfflineModel) return _OfflineModel;
    try {
        if (mongoose.connection.readyState !== 1) return null;
        const schema = new mongoose.Schema(
            { _id: String, value: Boolean },
            { collection: 'bot_offline_state' }
        );
        _OfflineModel = mongoose.models.BotOfflineState ||
                        mongoose.model('BotOfflineState', schema);
        return _OfflineModel;
    } catch (_) {
        return null;
    }
}

// ─── READ STATE ──────────────────────────────────────────────
async function readState(sessionId = 'main') {
    // 1. MongoDB first
    try {
        const Model = getModel();
        if (Model) {
            const doc = await Model.findById(sessionId);
            if (doc) return doc.value;
        }
    } catch (e) {
        console.error('[OFFLINE] MongoDB read error:', e.message);
    }

    // 2. File fallback
    try {
        const ff = getFallbackFile(sessionId);
        if (fs.existsSync(ff)) {
            const raw = fs.readFileSync(ff, 'utf-8');
            return JSON.parse(raw).alwaysOffline === true;
        }
    } catch (_) {}

    return true; // default = ON (Zero MD convention; SHAVIYA defaults OFF)
}

// ─── WRITE STATE ─────────────────────────────────────────────
async function writeState(value, sessionId = 'main') {
    // 1. MongoDB
    try {
        const Model = getModel();
        if (Model) {
            await Model.findByIdAndUpdate(
                sessionId,
                { value },
                { upsert: true, new: true }
            );
        }
    } catch (e) {
        console.error('[OFFLINE] MongoDB write error:', e.message);
    }

    // 2. File fallback (always write — double safety)
    try {
        fs.writeFileSync(getFallbackFile(sessionId), JSON.stringify({ alwaysOffline: value }, null, 2));
    } catch (e) {
        console.error('[OFFLINE] File write error:', e.message);
    }
}

// ─── GLOBAL STATE ────────────────────────────────────────────
if (!global._alwaysOfflineMap) global._alwaysOfflineMap = {};
// Helper
function isOffline(sid) { return global._alwaysOfflineMap[sid] === true; }
function setOffline(sid, val) { global._alwaysOfflineMap[sid] = val; }

// ─── PRESENCE HOOK ───────────────────────────────────────────
// Keeps the bot offline on every incoming message. Guard is per-socket
// (a WeakSet): start() runs on every reconnect with a NEW socket, so a
// once-ever module flag would lose the hook after the first reconnect.
//
// SPEED (Finding 8): the re-assert used to fire on EVERY incoming
// message, adding one stanza per message to the same socket's send
// queue (and queueing serially in a busy group). 'unavailable' is a
// persistent state — re-asserting it for every single message is
// redundant. Debounce per chat: at most once per 5 s per remoteJid.
// The on-connect and on-toggle asserts are untouched (they are the
// ones that actually correct the leak).
const _hookedConns = new WeakSet();
const _lastPresenceAt = new Map();
const PRESENCE_DEBOUNCE_MS = 5000;

export function registerOfflineHook(conn, sid = 'main') {
    if (!conn || _hookedConns.has(conn)) return;
    _hookedConns.add(conn);

    conn.ev.on('messages.upsert', async ({ messages }) => {
        if (!isOffline(sid)) return;
        for (const msg of messages) {
            const jid = msg.key?.remoteJid;
            if (!jid) continue;
            const now = Date.now();
            const last = _lastPresenceAt.get(jid) || 0;
            if (now - last < PRESENCE_DEBOUNCE_MS) continue;
            _lastPresenceAt.set(jid, now);
            try {
                await conn.sendPresenceUpdate('unavailable', jid);
            } catch (_) {}
        }
    });

    console.log('[OFFLINE] Presence hook registered');
}

// ─── APPLY SAVED STATE (on connect) ──────────────────────────
// Loads the saved state for this session, registers the hook, and sends
// the initial presence. Called by index.js in the connection 'open'
// handler — the socket is connected then, so the send lands. This
// replaces SHAVIYA's 4s setTimeout startup load (which iterated
// global._activeConns — Zero MD has one socket per worker, no such map).
export async function applySavedOfflineState(conn, sid = 'main') {
    // Register the hook first (synchronous) so no message can slip
    // through before the state read finishes.
    registerOfflineHook(conn, sid);
    try {
        const saved = await readState(sid);
        setOffline(sid, saved);
        if (saved) {
            try { await conn.sendPresenceUpdate('unavailable'); } catch (_) {}
        } else {
            try { await conn.sendPresenceUpdate('available'); } catch (_) {}
        }
    } catch (e) {
        console.error('[OFFLINE] Apply saved state error:', e.message);
    }
}

// ─────────────────────────────────────────────────────────────
// CMD — .alwaysoffline on / off / status
// ─────────────────────────────────────────────────────────────
export default {
    name: 'alwaysoffline',
    aliases: ['aoffline', 'offlinemode'],
    category: 'owner',
    ownerOnly: true,
    reactEmojis: ['👻'],
    description: 'Always Offline / Invisible mode (MongoDB saved, default ON)',
    async run(ctx) {
        const { sock, args, reply, state, jid, m } = ctx;
        const conn = sock;
        const sessionId = state?.sessionKey || 'main';

        // SHAVIYA's `react: '👻'` — acknowledge the command on invocation.
        try { await sock.sendMessage(jid, { react: { text: '👻', key: m.key } }); } catch {}

        // Register hook on first command use (safety — index.js also
        // registers it on connect via applySavedOfflineState).
        registerOfflineHook(conn, sessionId);

        const arg = String(args?.[0] || '').trim().toLowerCase();

        // ── ON ──
        if (arg === 'on') {
            setOffline(sessionId, true);
            await writeState(true, sessionId);
            await conn.sendPresenceUpdate('unavailable');
            return reply(
                '👻 *Always Offline Mode — ON*\n\n'
                + '✅ _Saved to MongoDB_\n'
                + '✅ _Stays ON after restart_\n\n'
                + '_Bot will now appear Offline/Invisible in all chats._\n\n'
                + '> © 𝗭𝗘𝗥𝗢 𝗠𝗗'
            );
        }

        // ── OFF ──
        if (arg === 'off') {
            setOffline(sessionId, false);
            await writeState(false, sessionId);
            await conn.sendPresenceUpdate('available');
            return reply(
                '✅ *Always Offline Mode — OFF*\n\n'
                + '✅ _Saved to MongoDB_\n'
                + '✅ _Stays OFF after restart_\n\n'
                + '_Bot will now appear with normal Online status._\n\n'
                + '> © 𝗭𝗘𝗥𝗢 𝗠𝗗'
            );
        }

        // ── STATUS ──
        const status = isOffline(sessionId)
            ? '👻 *ON* — Offline / Invisible'
            : '🟢 *OFF* — Normal Online';

        return reply(
            '👻 *Always Offline Mode*\n\n'
            + `📡 *Current Status:* ${status}\n\n`
            + '━━━━━━━━━━━━━━━━━━━━━\n'
            + '*Usage:*\n'
            + '`.alwaysoffline on` — Enable offline mode\n'
            + '`.alwaysoffline off` — Disable offline mode\n'
            + '`.alwaysoffline` — Check current status\n\n'
            + '💡 _State saved to MongoDB — survives restarts_\n\n'
            + '> © 𝗭𝗘𝗥𝗢 𝗠𝗗'
        );
    },
};
