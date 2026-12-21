// ============================================================
//  ▱ ▰ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰ ▱
//  Pair code (logs) → session saved in MongoDB • Auto call + .vcall / .acall (multi-call, auto convert)
// ============================================================

import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    makeCacheableSignalKeyStore,
    Browsers,
    Button,
} from '@dnuzi/baileys';
import fs from 'fs';
import crypto from 'crypto';
import path from 'path';
import mongoose from 'mongoose';
import express from 'express';
import { spawn } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import config from './config.js';
import { loadSession, sessionHash, validateSessionDir, encryptSessionData, decryptSessionData } from './session.js';
import { unwrapMessage } from './lib/unwrap.js';
import { extractCommandText } from './lib/extract-command.js';
import { isOwnerNumber, findOwnerNumber } from './lib/owner-match.js';
import { isExtraOwner, loadExtraOwners } from './lib/owners.js';
import { sendReply, sendButton } from './lib/reply.js';
import { downloadToFile } from './lib/download.js';
import { MSG_CACHE_MAX, VOIP_SLOT_TIMEOUT_MS } from './lib/constants.js';
import { validateMediaFile } from './security.js';
import { getLatestCallMedia, getCallMediaPlaylist } from './lib/media-store.js';
import { sendMenuMedia, getMenuImage } from './lib/menu-media.js';
import { sendConnectNotice, scheduleConnectRetry, isConnectNoticeSent, markConnectNoticeSent } from './lib/connect-notice.js';
import { prepare as prepareConverted, setBinaries, cleanCache } from './lib/media-convert.js';
import { getReconnectDelay } from './lib/reconnect-policy.js';
import { prepareButtonImage } from './lib/dnuz-compat.js';
import { createVoipAdapter } from './lib/dnuz-voip.js';
import { createCallScreener } from './lib/call-screener.js';

// ---- Safe, concise logging: never print Signal ratchet/session objects ----
const _rawLog = console.log.bind(console);
const _rawWarn = console.warn.bind(console);
const _rawError = console.error.bind(console);
const _logSeen = new Map();

function safeLog(level, args) {
    const first = args.find(v => typeof v === 'string') || '';
    const joined = args.map(v => typeof v === 'string' ? v : '').join(' ');
    // Baileys may print full Signal SessionEntry objects while pruning old sessions.
    // These objects contain ratchet keys and must never reach Actions logs.
    const ratchetDump = /(?:Closing|Removing)(?: old closed)? session:\s*SessionEntry|Closing open session in favor of incoming prekey bundle/i.test(joined)
        || (/(?:Closing|Removing)(?: old closed)? session:/i.test(first) && args.some(v => v && typeof v === 'object'));
    if (ratchetDump) {
        const key = 'signal-ratchet';
        const now = Date.now();
        if (now - (_logSeen.get(key) || 0) > 600000) {
            _logSeen.set(key, now);
            _rawWarn('🔐 [SECURITY] WhatsApp encryption session updated. Sensitive session data suppressed.');
        }
        return;
    }

    const closedSignalSession = /Decrypted message with closed session/i.test(joined);
    if (closedSignalSession) {
        const key = 'closed-signal-session';
        const now = Date.now();
        if (now - (_logSeen.get(key) || 0) > 60000) {
            _logSeen.set(key, now);
            _rawWarn('⚠️ [WHATSAPP SESSION] A message referenced a closed encryption session. Keeping current credentials; repeated old-session events are rate-limited in logs.');
        }
        return;
    }

    const badMac = /Bad MAC|Failed to decrypt message with any known session/i.test(joined);
    if (badMac) {
        const key = 'bad-mac', now = Date.now();
        if (now - (_logSeen.get(key) || 0) > 600000) {
            _logSeen.set(key, now);
            _rawWarn('⚠️ [SECURITY] A message could not be decrypted. Check linked-device session if this repeats.');
        }
        return;
    }

    const safeArgs = args.map(value => {
        if (value instanceof Error) return value.message;
        if (value && typeof value === 'object') return '[object details suppressed]';
        if (typeof value === 'string') {
            // Redact secrets unconditionally (S10), not only in GitHub Actions.
            let out = value.replace(/(mongodb(?:\+srv)?:\/\/)[^\s'"]+/gi, '$1[REDACTED]');
            out = out.replace(/\b(SESSION_ID\w*|MONGODB_URI|[A-Z_]*API_KEY)\s*=\s*[^\s'"]+/g, '$1=[REDACTED]');
            out = out.replace(/\b\d{8,15}\b/g, n => n.slice(0, 3) + 'xxxxxx' + n.slice(-2));
            return out;
        }
        return value;
    });
    (level === 'error' ? _rawError : level === 'warn' ? _rawWarn : _rawLog)(...safeArgs);
}
console.log = (...args) => safeLog('log', args);
console.info = (...args) => safeLog('log', args);
console.debug = (...args) => safeLog('log', args);
console.warn = (...args) => safeLog('warn', args);
console.error = (...args) => safeLog('error', args);

// Parent supervisor watchdog: proves the worker event loop is still responsive.
setInterval(() => console.log('BOT_HEARTBEAT'), 30000).unref();

// ================= SETTINGS =================
const { prefix, texts } = config;
// Concurrent call limit: CALL_LIMIT env > config.voip.maxConcurrentCalls (default 10, hard cap 50)
const configuredCallLimit = Number(process.env.CALL_LIMIT || config.voip?.maxConcurrentCalls || 1);
// Concurrent call limit: CALL_LIMIT env > config.voip.maxConcurrentCalls (default 1, hard cap 50).
// Honoured (was hardcoded to 1, ignoring the config key).
const MAX_CONCURRENT_CALLS = Math.max(1, Math.min(50, configuredCallLimit));
const clean = (n) => String(n).replace(/[^0-9]/g, '');
const NUMBER = clean(config.number);
const OWNER_NUMBER_LIST = String(process.env.OWNER_NUMBERS || process.env.OWNER_NUMBER || '').split(/[ ,;]+/).map(clean).filter(Boolean);
// STRICT owner list: only the configured OWNER NUMBER(s). The bot session's
// own number (NUMBER) is deliberately NOT here — a session on any other
// number must grant owner to nobody, not even its own account (fromMe) or
// its self-chat. Run #880 proved the old list wrong: every Session 2
// command was fromMe, so a non-owner session's own number passed as owner
// in Private mode. The owner sends commands from his owner number, so
// matching the sender's verified phone number against this list is
// sufficient — including on the session that runs on the owner number
// itself (there, NUMBER is the owner number, so it matches).
const OWNERS = [...new Set([...(config.owners || []).map(clean), ...OWNER_NUMBER_LIST].filter(Boolean))];
let OWN_NUMBER = ''; // this session's own phone number, set on connect (sock.user.id)
const MONGODB_URI = config.mongodbUri;
const SESSION_KEY = config.sessionKey;
const AUDIO_URL = String(config.audioUrl || '').trim();
const VIDEO_URL = String(config.videoUrl || '').trim();
const SESSION_LABEL = process.env.SESSION_INDEX ? `[Session ${process.env.SESSION_INDEX}]` : '[Session 1]';
console.log(`${SESSION_LABEL} 🧩 ${config.botName} starting`);

// ================= BAILEYS EXPORTS =================
// @dnuzi/baileys 0.2.3: direct named imports (ESM, main src/index.js).
// The package ships NO key/license validation in socket-core.js (no
// key/vipKey/licenseKey anywhere) — do NOT add a `key` option to
// makeWASocket. If the socket throws "Unauthorized" at runtime, that is
// a library-side blocker to report, not something to work around with
// a key. NOTE: importing the package prints a colourful Dnuz banner to
// stdout — harmless.
if (typeof makeWASocket !== 'function' || typeof useMultiFileAuthState !== 'function') {
    console.log('❌ @dnuzi/baileys exports missing makeWASocket/useMultiFileAuthState');
    process.exit(1);
}

let FFPROBE = 'ffprobe';
try {
    const m = await import('ffprobe-static');
    FFPROBE = m.default?.path || m.path || 'ffprobe';
} catch {}

let FFMPEG = 'ffmpeg';
try {
    const m = await import('ffmpeg-static');
    FFMPEG = m.default || FFMPEG;
} catch {}

// make bundled ffmpeg/ffprobe visible to the voip library (it searches PATH)
for (const bin of [FFMPEG, FFPROBE]) {
    if (bin && bin.includes(path.sep)) {
        process.env.PATH = path.dirname(path.resolve(bin)) + path.delimiter + process.env.PATH;
    }
}

setBinaries({ ffmpeg: FFMPEG, ffprobe: FFPROBE });
cleanCache();

// ================= PLAIN EMOJI REACTIONS =================
// v2: sticker reactions removed — one react stanza replaces a remote WebP
// fetch + sharp animated resize + generateWAMessage + waUploadToServer +
// relayMessage (a full media upload) per command. Same shape alwaysoffline.js
// already uses for its 👻 react.
// Instead of the same ✅ on every command, each success gets a random
// beautiful emoji that matches it: the plugin's own set (reactEmojis),
// otherwise a random pick from the global pool below.
const REACTION_EMOJIS = ['✨', '💫', '🌟', '⭐', '🔥', '💖', '💎', '🚀', '🎉', '🎊', '💯', '🌈', '🫶', '🎯', '💚', '💙'];
const pickReaction = (pool) => {
    const list = Array.isArray(pool) && pool.length ? pool : REACTION_EMOJIS;
    return list[Math.floor(Math.random() * list.length)];
};
const reactionPoolFor = (plugin) => plugin?.reactEmojis || null;
async function sendEmojiReaction(sock, jid, key, pool) {
    try {
        await sock.sendMessage(jid, { react: { text: pickReaction(pool), key } }, {});
    } catch {}
}

// ================= MESSAGE STYLES =================
const statusIcon = () => (CALL_ON ? '🟢 *ON*' : '🔴 *OFF*');

const MENU_TEXT = () => [
    `📞 *${config.botName} — Call Menu*`,
    '',
    '*📡 Auto call*',
    `▫️ \`${prefix}call on\` — Enable auto call`,
    `▫️ \`${prefix}call off\` — Disable auto call`,
    `▫️ \`${prefix}call\` — Check status (${CALL_ON ? '🟢 ON' : '🔴 OFF'})`,
    '',
    '*📲 Outgoing calls · Owner*',
    `▫️ \`${prefix}vcall 94771234567\` — Video call`,
    `▫️ \`${prefix}acall 94771234567\` — Audio call`,
    `▫️ \`${prefix}acall 9477...,9476...\` — Multiple calls`,
    `▫️ \`${prefix}acall 94771234567 <url1> <url2>\` — Playlist (up to 5 links)`,
    '',
    '*🎛️ In-call controls · Owner*',
    `▫️ \`${prefix}call-mute [on|off]\` — Mute the mic`,
    `▫️ \`${prefix}call-silence [on|off]\` — Silence media playback`,
    `▫️ \`${prefix}call-react 👍\` — React on the live call`,
    `▫️ \`${prefix}call-video\` — Upgrade to a video call`,
    '',
    '*⚙️ Settings*',
    `▫️ \`${prefix}mode self|inbox|group|both\``,
    `▫️ \`${prefix}tourl\` — Save replied media URL`,
    `▫️ \`${prefix}c-ping\` — Check call system speed`,
    '',
    `> ${config.botName}`,
].join('\n');

const STATUS_TEXT = () =>
`📞 *Auto Call:* ${statusIcon()}

${CALL_ON
    ? 'Configured media auto-plays only for incoming one-to-one calls.'
    : 'The bot ignores calls until you turn it ON.'}

Use ${prefix}callhelp for all commands.

${texts.footer}`;

// ================= SETTINGS (ON/OFF) =================
// Saved in MongoDB if available, otherwise ./data/settings.json
const Setting = mongoose.models.Setting || mongoose.model('Setting', new mongoose.Schema({
    key: { type: String, unique: true },
    value: mongoose.Schema.Types.Mixed,
}, { collection: 'settings', autoIndex: true }));
const SETTINGS_FILE = './data/settings.json';
const dbOn = () => mongoose.connection.readyState === 1;

// Session-alive heartbeat for the admin panel (NOT Mega auto-start —
// the bot does not start sessions from Mega any more). While this
// session is connected, write `sessionAlive:<own-number>` to the
// MongoDB `settings` collection every 60s so the pair site's admin
// panel can show which sessions are non-logout (active) and which
// have gone quiet. Harmless when MongoDB is down (dbOn() is false).
async function writeSessionAlive() {
    // (OWN_NUMBER is empty until the socket connects). Fire-and-forget,
    // never throws.
    if (!dbOn() || !OWN_NUMBER) return;
    try { await Setting.findOneAndUpdate({ key: `sessionAlive:${OWN_NUMBER}` }, { value: Date.now() }, { upsert: true }); } catch {}
}
const sessionAliveTimer = setInterval(() => { void writeSessionAlive(); }, 60000);
sessionAliveTimer.unref?.();
let CALL_ON = config.autoCallDefault;
// Bot mode is stored per session in MongoDB (one mode per connected
// number). Default is Private.
const BOT_MODE_KEY = `botMode:${SESSION_KEY}`;
const BOT_MODE_CONFIGURED_KEY = `botModeConfigured:${SESSION_KEY}`;
let BOT_MODE = 'self';
let ACTIVE_SOCKET = null;
const DEFAULT_CONNECT_IMAGE = 'https://file.dnuz.top/kz3402.jpeg';
const DEFAULT_MENU_IMAGE = 'https://file.dnuz.top/4bo96s.jpg';
let CONNECT_IMAGE_URL = DEFAULT_CONNECT_IMAGE;
let MENU_IMAGE_URL = DEFAULT_MENU_IMAGE;

// Connect notice delivery lives in lib/connect-notice.js (Button
// card, richest first, then image card, then text; the guard is
// set ONLY on a successful send). CONNECT_IMAGE_URL below is still the
// per-session image override consumed by loadSettings() and the plugin
// state — the helper receives it via opts at the call site.

async function loadSettings() {
    try {
        if (dbOn()) {
            const st = await Setting.findOne({ key: 'autoCall' });
            if (st) CALL_ON = !!st.value;
            const mode = await Setting.findOne({ key: BOT_MODE_KEY });
            const modeConfigured = await Setting.findOne({ key: BOT_MODE_CONFIGURED_KEY });
            if (modeConfigured?.value === true && ['self', 'inbox', 'group', 'both'].includes(mode?.value)) {
                BOT_MODE = mode.value;
            } else {
                BOT_MODE = ['self', 'inbox', 'group', 'both'].includes(process.env.BOT_MODE)
                    ? process.env.BOT_MODE : 'self';
                await Setting.findOneAndUpdate({ key: BOT_MODE_KEY }, { value: BOT_MODE }, { upsert: true });
                await Setting.findOneAndUpdate({ key: BOT_MODE_CONFIGURED_KEY }, { value: true }, { upsert: true });
            }
            const menuImage = await Setting.findOne({ key: 'menuImageUrl' });
            // Always use the newly requested connect artwork across sessions.
            CONNECT_IMAGE_URL = DEFAULT_CONNECT_IMAGE;
            MENU_IMAGE_URL = menuImage?.value || DEFAULT_MENU_IMAGE;
        } else if (fs.existsSync(SETTINGS_FILE)) {
            const j = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
            if (typeof j.autoCall === 'boolean') CALL_ON = j.autoCall;
            if (j[BOT_MODE_CONFIGURED_KEY] === true && ['self', 'inbox', 'group', 'both'].includes(j[BOT_MODE_KEY])) {
                BOT_MODE = j[BOT_MODE_KEY];
            } else {
                BOT_MODE = ['self', 'inbox', 'group', 'both'].includes(process.env.BOT_MODE)
                    ? process.env.BOT_MODE : 'self';
                fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...j, [BOT_MODE_KEY]: BOT_MODE, [BOT_MODE_CONFIGURED_KEY]: true }, null, 2));
            }
            CONNECT_IMAGE_URL = DEFAULT_CONNECT_IMAGE;
            MENU_IMAGE_URL = j.menuImageUrl || DEFAULT_MENU_IMAGE;
        }
    } catch (e) {
        console.log('Settings load error (running on defaults):', e?.message || e);
    }
    await saveImageSettings();
    console.log('📞 Auto call:', CALL_ON ? 'ON' : 'OFF');
    // Per-session mode is visible at startup: a non-owner reply is only
    // possible when this session's mode is not Private, so the mode must
    // be checkable in the Actions log without running .mode.
    console.log(`🔐 Bot mode: ${BOT_MODE} (session ${SESSION_KEY})`);
}

// Always Offline is owned entirely by plugins/alwaysoffline.js
// (SHAVIYA-XMD's plugin, ported): it keeps the bot offline by
// re-asserting 'unavailable' on every incoming message, on toggle,
// and on connect. index.js only wires it in — see the connection
// 'open' handler, which calls applySavedOfflineState(sock,
// SESSION_KEY). No presence logic lives here, and no privacy calls
// (updateLastSeenPrivacy / updateOnlinePrivacy) exist anywhere.
async function setCallOn(v) {
    CALL_ON = v;
    try {
        if (dbOn()) {
            await Setting.findOneAndUpdate({ key: 'autoCall' }, { value: v }, { upsert: true });
        } else {
            fs.mkdirSync('./data', { recursive: true });
            const current = fs.existsSync(SETTINGS_FILE) ? JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) : {};
            fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...current, autoCall: v, [BOT_MODE_KEY]: BOT_MODE }, null, 2));
        }
    } catch (e) { console.log('Settings save error:', e.message); }
}

async function saveImageSettings() {
    try {
        if (dbOn()) {
            await Promise.all([
                Setting.findOneAndUpdate({ key: 'connectImageUrl' }, { value: CONNECT_IMAGE_URL }, { upsert: true }),
                Setting.findOneAndUpdate({ key: 'menuImageUrl' }, { value: MENU_IMAGE_URL }, { upsert: true }),
            ]);
        } else {
            fs.mkdirSync('./data', { recursive: true });
            const current = fs.existsSync(SETTINGS_FILE) ? JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) : {};
            fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...current, connectImageUrl: CONNECT_IMAGE_URL, menuImageUrl: MENU_IMAGE_URL }, null, 2));
        }
    } catch (e) { console.log('Image settings save error:', e.message); }
}

// Mode refresh (60s TTL): a mode change on one session must reach the
// other running sessions without a restart, or a non-owner can keep using
// a session the owner already set to Private. Each session re-reads its
// own mode key from MongoDB at most once a minute.
let LAST_MODE_REFRESH = 0;
// C2: never await the Mongo read on the command path — when the 60 s TTL
// has expired, stamp the refresh time and fire the DB read in the
// background, returning immediately with the cached BOT_MODE. (loadSettings()
// at startup already loaded the mode, so the cache is warm.)
function refreshBotMode() {
    const now = Date.now();
    if (now - LAST_MODE_REFRESH < 60000) return;
    LAST_MODE_REFRESH = now;
    if (!dbOn()) return;
    void refreshBotModeFromDb();
}
async function refreshBotModeFromDb() {
    try {
        const st = await Setting.findOne({ key: BOT_MODE_KEY });
        if (st && ['self', 'inbox', 'group', 'both'].includes(st.value) && st.value !== BOT_MODE) {
            BOT_MODE = st.value;
            if (ACTIVE_SOCKET) ACTIVE_SOCKET.public = BOT_MODE !== 'self';
            console.log(`🔐 Bot mode refreshed: ${BOT_MODE} (session ${SESSION_KEY})`);
        }
    } catch {}
}

async function setBotMode(mode) {
    BOT_MODE = ['self', 'inbox', 'group', 'both'].includes(mode) ? mode : 'self';
    try {
        if (dbOn()) {
            await Setting.findOneAndUpdate({ key: BOT_MODE_KEY }, { value: BOT_MODE }, { upsert: true });
            await Setting.findOneAndUpdate({ key: BOT_MODE_CONFIGURED_KEY }, { value: true }, { upsert: true });
            // Private is a lock-down, not a per-session preference: a
            // non-owner used .jet on a session the owner believed was
            // Private, because the mode was only set on one session and
            // the other sessions kept their own (non-Private) mode. So
            // setting Private writes it to EVERY session's mode key —
            // no session stays open to non-owners. Other modes stay
            // per-session, so a Public/Inbox/Groups session is still
            // possible on its own. Running sessions pick the change up
            // within a minute via refreshBotMode(); a restart applies it
            // immediately.
            if (BOT_MODE === 'self') {
                try {
                    const ids = await Session.distinct('sessionId');
                    const targets = [...new Set([...(ids || []), SESSION_KEY])].filter(Boolean);
                    for (const id of targets) {
                        if (id === SESSION_KEY) continue;
                        await Setting.findOneAndUpdate({ key: `botMode:${id}` }, { value: 'self' }, { upsert: true });
                        await Setting.findOneAndUpdate({ key: `botModeConfigured:${id}` }, { value: true }, { upsert: true });
                    }
                    if (targets.length > 1) console.log(`🔐 Bot mode: self — synced to ${targets.length} session(s)`);
                } catch (e) { console.log('Bot mode sync error (current session still Private):', e.message); }
            }
        }
        else {
            fs.mkdirSync('./data', { recursive: true });
            const current = fs.existsSync(SETTINGS_FILE) ? JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) : {};
            fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...current, [BOT_MODE_KEY]: BOT_MODE, [BOT_MODE_CONFIGURED_KEY]: true }, null, 2));
        }
    } catch (e) { console.log('Bot mode save error:', e.message); }
    if (ACTIVE_SOCKET) ACTIVE_SOCKET.public = BOT_MODE !== 'self';
    console.log('🔐 Bot mode:', BOT_MODE);
}

// ================= MEDIA =================
const endedCalls = new Set();
const waiters = new Map();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));


// Download (if URL) + convert ANY audio/video to a call-friendly file.
// audio -> .ogg (Opus) | video -> .mp4 (H.264 baseline). Type is detected from real content, not the URL extension.
async function prepareMedia(url, wantVideo) {
    const r = await prepareConverted(url, { wantVideo, maxSeconds: 900 });
    // Validate the converted file on the real media path (Q1 — validateMediaFile
    // was imported but never called, so the security module was dead code).
    try { await validateMediaFile(r.file); } catch (e) { throw new Error('Media validation failed: ' + e.message); }
    console.log(`🎛️ [MEDIA] converted → ${r.kind}: ${path.basename(r.file)} (${r.duration.toFixed(1)}s)`);
    return { file: r.file, kind: r.kind, duration: r.duration };
}

// real duration of a media file in ms (0 if unknown)
function mediaDurationMs(file) {
    return new Promise((resolve) => {
        const p = spawn(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
        let out = '';
        p.stdout.on('data', d => out += d);
        p.on('error', () => resolve(0));
        p.on('close', () => { const n = parseFloat(out); resolve(isNaN(n) ? 0 : Math.ceil(n * 1000)); });
    });
}

// Logs the whole life of a call so we can see exactly where video stops (send these lines when reporting a problem)
function watchCall(call, label) {
    for (const ev of ['ringing', 'connected', 'track', 'trackend', 'videotrack', 'videotrackend', 'idle']) {
        call.on(ev, (info) => console.log(`🔎 [${label}] ${ev}`, info !== undefined ? JSON.stringify(info) : ''));
    }
}


// The library's VoIP Call has no native numeric state — the adapter
// fakes one (2 ringing / 6 connected / 0 ended; see lib/dnuz-voip.js).
// States 4 (AcceptSent) / 5 (AcceptReceived) never occur on Dnuz — the
// "answered" branch below is dead code on this engine; the 'connected'
// event covers it.
function watchCallState(call, onState) {
    let last = -1;
    const timer = setInterval(() => {
        const state = Number(call?.state);
        if (!Number.isFinite(state) || state === last) return;
        last = state;
        onState(state);
        if (state === 0 || state === 6 || state === 13) clearInterval(timer);
    }, 1000);
    timer.unref?.();
    call.on('ended', () => clearInterval(timer));
    return timer;
}

// Make sure the call really ends when the media is over (library has no end-timer for video + loops audio).
// startNow=true for incoming calls (already connected); otherwise the timer starts when the other side answers.
// totalDurationMs: for a playlist, the summed duration of all items — the
// watchdog then covers the whole playlist instead of ffprobing only the
// first item. Null = ffprobe the single file as before.
async function armAutoHangup(call, file, label, startNow = false, totalDurationMs = null) {
    // A connected event may be emitted more than once. Lock before awaiting
    // ffprobe so duplicate events can never create competing hangup timers.
    let mediaTimer = null;
    let answerTimer = null;
    let mediaTimerStarting = false;
    let finished = false;

    const clearTimers = () => {
        if (mediaTimer) clearTimeout(mediaTimer);
        if (answerTimer) clearTimeout(answerTimer);
        mediaTimer = null;
        answerTimer = null;
    };

    const safeHangup = async (reason) => {
        if (finished) return;
        finished = true;
        clearTimers();
        console.log(`⏹️ ${label}: ${reason} → hangup`);
        try {
            await (call.end ? call.end() : call.hangup());
        } catch (error) {
            console.log(`⚠️ ${label}: hangup failed:`, error?.message || error);
        }
    };

    const startMediaTimer = async () => {
        if (finished || mediaTimer || mediaTimerStarting) return;
        mediaTimerStarting = true;
        if (answerTimer) {
            clearTimeout(answerTimer);
            answerTimer = null;
        }

        try {
            const ms = totalDurationMs != null ? totalDurationMs : await mediaDurationMs(file);
            if (finished || mediaTimer) return;

            // The media validator allows files up to 15 minutes. Do not cap
            // the watchdog at 10 minutes, otherwise longer audio is cut short.
            const fallbackMs = 15 * 60 * 1000;
            const playbackMs = ms > 0 ? ms : fallbackMs;
            mediaTimer = setTimeout(() => {
                void safeHangup(ms > 0 ? 'media duration elapsed' : 'maximum call duration reached');
            }, playbackMs + 15000);

            console.log(`⏱️ ${label}: playback watchdog armed for ${Math.ceil(playbackMs / 1000)}s`);
        } catch (error) {
            console.log(`⚠️ ${label}: duration check failed:`, error?.message || error);
            if (!finished && !mediaTimer) {
                mediaTimer = setTimeout(() => {
                    void safeHangup('maximum call duration reached');
                }, 15 * 60 * 1000);
            }
        } finally {
            mediaTimerStarting = false;
        }
    };

    call.on('connected', () => {
        void startMediaTimer();
    });

    call.on('ended', () => {
        finished = true;
        clearTimers();
    });

    // Answered-but-stuck-on-Connecting watchdog: ringing fired (preaccept)
    // but the call never became Active (relay/media never opened).
    if (!startNow) {
        call.once('ringing', () => {
            setTimeout(() => {
                if (!finished && call.state !== undefined && Number(call.state) !== 6) {
                    const st = Number(call.state);
                    console.log(`⚠️ ${label}: ${st === 5 ? 'answered but media path never opened' : 'ringing but never connected'} (state=${st}) — relay/media path did not open`);
                }
            }, 45000).unref?.();
        });
        // Poll for accept (states 4/5): cancel the 90s answer timer once the
        // callee answers — only media/relay failure should end it after that.
        watchCallState(call, (state) => {
            if (finished) return;
            if (state === 4 || state === 5) {
                console.log(`📞 ${label}: answered (state=${state}) — waiting for media/relay`);
                if (answerTimer) { clearTimeout(answerTimer); answerTimer = null; }
            }
        });
    }
    // If the remote party never answers, release the call slot.
    if (!startNow) {
        answerTimer = setTimeout(() => {
            void safeHangup('answer timeout (90s)');
        }, 90 * 1000);
    } else {
        void startMediaTimer();
    }
}
// Incoming-call playback is handled by the VoIP adapter
// (lib/dnuz-voip.js: playIncoming → coordinator loadAudio/loadVideo).

// ================= SESSION =================
const SESSION_DIR = process.env.SESSION_DIR || (fs.existsSync('./auth_baileys/creds.json') ? './auth_baileys' : './session');
const SESSION_SRC = path.join(SESSION_DIR, '.session.src');
const Session = mongoose.models.Session || mongoose.model('Session', new mongoose.Schema({
    sessionId: { type: String, unique: true },
    data: { type: Object, default: {} },
    src: { type: String, default: '' },
}, { minimize: false, collection: 'sessions', autoIndex: false }));
let CURRENT_SRC = '';

async function getSavedSession() {
    if (!dbOn()) return null;
    try {
        const st = await Session.findOne({ sessionId: SESSION_KEY });
        // saveSession stores an encryption envelope ({__encrypted|__plaintext}),
        // not a raw filename map; accept both (legacy raw docs included).
        const data = st?.data;
        const usable = data && (data['creds.json'] || data.__encrypted || data.__plaintext);
        return usable ? st : null;
    } catch (e) {
        // A MongoDB query throwing here (Atlas blip, Mongoose buffer
        // timeout after a mid-run drop) must not become an unhandled
        // rejection that kills the worker — fall back to the config
        // sessionId instead.
        console.log(`${SESSION_LABEL} ⚠️ Could not read saved session from MongoDB (${e.message}) — using config sessionId.`);
        return null;
    }
}

async function restoreSession(st) {
    if (!st) return false;
    validateSessionDir(SESSION_DIR);
    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    // Decrypt the session envelope if it was stored encrypted (S6).
    let data = st.data;
    try { data = decryptSessionData(st.data); } catch (e) { console.log('❌ Session decrypt error:', e.message); return false; }
    // Sanitise filenames from MongoDB: only basenames ending in .json are
    // written, so a poisoned record can never path-traverse out of SESSION_DIR.
    for (const f in data) {
        const name = path.basename(String(f));
        if (!name.endsWith('.json') || name !== String(f)) continue;
        fs.writeFileSync(path.join(SESSION_DIR, name), data[f]);
    }
    console.log('✅ Session restored from MongoDB');
    return true;
}

async function saveSession() {
    if (!dbOn()) return;
    if (saveInFlight) {
        debouncedSave();
        return;
    }
    try {
        if (!fs.existsSync(SESSION_DIR)) return;
        const data = {};
        for (const f of fs.readdirSync(SESSION_DIR)) {
            const full = path.join(SESSION_DIR, f);
            if (fs.statSync(full).isFile() && f.endsWith('.json')) data[f] = fs.readFileSync(full, 'utf-8');
        }
        const digest = crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');
        if (digest === lastSavedDigest) return;
        // Avoid hammering MongoDB while credentials are rotating rapidly.
        if (Date.now() - lastSaveAt < 10000) { debouncedSave(); return; }
        saveInFlight = true;
        // Encrypt the session at rest in MongoDB (S6); plaintext only when
        // SESSION_ENCRYPTION_KEY is unset, with a warning logged by the helper.
        const stored = encryptSessionData(data);
        await Session.findOneAndUpdate(
            { sessionId: SESSION_KEY },
            { $set: { data: stored, src: CURRENT_SRC, updatedAt: new Date() } },
            { upsert: true, setDefaultsOnInsert: true }
        );
        // ZERO MD MINI workers also refresh the panel's durable session record.
        // Heroku's filesystem is ephemeral, so the panel must restore the latest
        // Signal/app-state keys, not only the original pairing snapshot.
        if (String(process.env.SESSION_INDEX || '').startsWith('MINI-') && OWN_NUMBER) {
            await mongoose.connection.db.collection('zero_md_mini_sessions').updateOne(
                { number: OWN_NUMBER },
                { $set: { number: OWN_NUMBER, auth: stored, updatedAt: new Date(), lastSeenAt: new Date() } },
                { upsert: true }
            );
        }
        lastSavedDigest = digest;
        lastSaveAt = Date.now();
        if (Date.now() - lastSaveLogAt >= 600000) {
            console.log('💾 Session saved to MongoDB');
            lastSaveLogAt = Date.now();
        }
    } catch (e) {
        console.log('Session save error:', e.message);
    } finally {
        saveInFlight = false;
    }
}

let saveTimer;
let saveInFlight = false;
let lastSavedDigest = '';
let lastSaveAt = 0;
let lastSaveLogAt = 0;
const debouncedSave = () => {
    // Use a bounded trailing throttle, not a pure debounce: continuous Signal
    // key traffic must not postpone MongoDB persistence forever.
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
        saveTimer = null;
        void saveSession();
    }, 5000);
};

// ================= VOIP =================
const handled = new Set();      // calls already played / playing (prevents duplicates)
const accepting = new Set();
let VOIP = null;                // current VoIP adapter (set after connect)
let SCREENER = null;            // Sinhala AI call screener (set after VoIP setup)
let voipInitPromise = null;     // resolves only after the VoIP client connects
let voipRetryTimer = null;      // C4: retries VoIP setup 60s after a failure
let dialStartQueue = Promise.resolve(); // serialize call-slot checks so parallel targets cannot race

function getActiveVoipCalls(voip) {
    // The adapter tracks live calls in its own Set; up to
    // maxConcurrentCalls can be live.
    return typeof voip?.activeCount === 'function' ? voip.activeCount() : 0;
}

async function waitForVoipSlot(voip, timeoutMs = 120000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (VOIP !== voip) throw new Error('WhatsApp VoIP connection changed; retry the command.');
        const active = getActiveVoipCalls(voip);
        if (active < MAX_CONCURRENT_CALLS) return;
        await sleep(500);
    }
    const active = getActiveVoipCalls(voip);
    throw new Error(`Call slots are still full (${active}/${MAX_CONCURRENT_CALLS}). A call is still active or has not emitted its ended event; check the call logs and connection.`);
}

function queueVoipDial(voip, number, file, kind) {
    const task = dialStartQueue.then(async () => {
        await waitForVoipSlot(voip);
        if (VOIP !== voip) throw new Error('VoIP connection changed before dialing.');
        // Adapter call: the media file (and video track for .vcall) comes
        // from the same converted file; the adapter plays the playlist in
        // order and hangs up when it ends (autoEnd) or the watchdog hangs up.
        return voip.call(number, file, kind);
    });
    dialStartQueue = task.then(() => undefined, () => undefined);
    return task;
}

function markCallEnded(callId, reason = '') {
    if (!callId) return;
    console.log('📴 Call ended', callId, '| reason:', reason || '');
    endedCalls.add(callId);
    waiters.get(callId)?.();
    waiters.delete(callId);
    if (endedCalls.size > 500) endedCalls.delete(endedCalls.values().next().value);
}

// Answer incoming one-to-one calls and play the configured/.tourl media
// through the VoIP adapter (acceptIncoming returns a PendingCall shim;
// playIncoming swaps real media in — see lib/dnuz-voip.js).
async function answerIncoming(voip, sock, callInfo) {
    const callId = callInfo.id;
    const from = callInfo.from || callInfo.chatId;
    const isVideo = callInfo.isVideo === true;
    if (handled.has(callId) || accepting.has(callId)) return;
    accepting.add(callId);
    let call = null;
    try {
        if (endedCalls.has(callId)) return;
        // Answer immediately on silence/black; real media is swapped in
        // below once prepared, so a slow conversion never leaves the
        // caller ringing.
        call = voip.acceptIncoming({ id: callId, from, isVideo });
        handled.add(callId);
        call.once('ended', reason => markCallEnded(callId, reason));
        console.log('✅ Incoming call accepted immediately:', callId);

        const latest = getLatestCallMedia()?.file || '';
        // Batch 13: the WhatsApp-set default is the first candidate — an
        // incoming call must play the default the owner set, not just the
        // latest .tourl save or the static config URL.
        const saved = await getSavedDefaultMedia();
        const savedUrl = isVideo ? saved.videoUrl : saved.audioUrl;
        const configured = isVideo ? VIDEO_URL : AUDIO_URL;
        const candidates = [...new Set([savedUrl, latest, configured].filter(Boolean))];
        let prepared = null;
        const errors = [];
        for (const candidate of candidates) {
            try {
                prepared = await prepareMedia(candidate, isVideo);
                console.log('📦 Incoming call media ready:', prepared.kind, path.basename(prepared.file));
                break;
            } catch (error) {
                errors.push(error?.message || String(error));
                console.log('⚠️ Incoming call media candidate failed:', error?.message || error);
            }
        }

        if (!prepared) {
            const mediaType = isVideo ? 'video' : 'audio';
            const hint = candidates.length
                ? 'Saved .tourl media and configured URL were both unavailable or invalid.'
                : 'Reply to audio/video and send .tourl, or configure DEFAULT_AUDIO_URL / DEFAULT_VIDEO_URL.';
            const reason = `Incoming ${mediaType} call answered, but playback media is unavailable. ${hint} ${errors.join(' | ')}`;
            console.log('⚠️', reason);
            try { await sock.sendMessage(from, { text: `${texts.fail}\n${reason}\n\n${texts.footer}` }); } catch {}
            await voip.hangup(callId).catch(() => {});
            return;
        }

        if (endedCalls.has(callId) || call._ended) return;
        if (isVideo && prepared.kind !== 'video') {
            console.log('⚠️ Video playback media is not video; refusing silent audio-only downgrade.');
            try { await sock.sendMessage(from, { text: `${texts.fail}\n\n${texts.footer}` }); } catch {}
            await voip.hangup(callId).catch(() => {});
            return;
        }

        voip.playIncoming(call, prepared.file, isVideo);
        console.log('▶️ Playing incoming call media:', callId, prepared.kind);
        // Playlist end closes the call; this race is only a watchdog.
        const watchdogMs = Math.max(30, Number(prepared.duration) || 0) * 1000 + 20000;
        await Promise.race([call.waitForEnd(), sleep(watchdogMs)]);
        if (!call._ended) await voip.hangup(callId).catch(() => {});
    } catch (e) {
        console.log('❌ Incoming call error:', e?.message || e);
        try {
            if (call) await voip.hangup(callId);
            else await voip.reject(callId, from);
        } catch {}
        try {
            await sock.sendMessage(from, {
                text: `${texts.fail}\n${e?.message || 'Unknown call error'}\n\n${texts.footer}`
            });
        } catch {}
    } finally {
        accepting.delete(callId);
        setTimeout(() => handled.delete(callId), 60000);
    }
}

// UDP self-test: VoIP media (DTLS/SCTP/RTP) needs outbound UDP to the
// WhatsApp relay. Sandboxed/cloud hosts often block it — when blocked, a
// call dials fine but the phone shows "reconnecting" and the call drops,
// because the DTLS media handshake can never complete. This test runs
// once at VoIP setup and logs the verdict, so the cause is visible in
// the Actions log instead of a mystery "reconnecting".
async function testUdpConnectivity() {
    try {
        const dgram = await import('node:dgram');
        const sock = dgram.createSocket('udp4');
        const req = Buffer.alloc(20);
        req.writeUInt16BE(0x0001, 0); // STUN Binding Request
        req.writeUInt16BE(0x0000, 2);
        req.writeUInt32BE(0x2112A442, 4); // magic cookie
        crypto.randomFillSync(req, 8, 12);
        const ok = await new Promise((resolve) => {
            const done = (v) => { clearTimeout(timer); try { sock.close(); } catch {} resolve(v); };
            const timer = setTimeout(() => done(false), 5000);
            sock.once('message', () => done(true));
            sock.once('error', () => done(false));
            sock.send(req, 19302, 'stun.l.google.com', (err) => { if (err) done(false); });
        });
        if (ok) {
            console.log(`${SESSION_LABEL} ✅ UDP OK — outbound UDP reachable, VoIP media path can open`);
        } else {
            console.log(`${SESSION_LABEL} ⚠️ UDP BLOCKED — outbound UDP got no response in 5s. VoIP calls will dial but the phone shows "reconnecting" and the call drops, because the DTLS media handshake can never complete. Run the bot on a host with working UDP (a VPS) for VoIP calls.`);
        }
    } catch (e) {
        console.log(`${SESSION_LABEL} ⚠️ UDP self-test failed:`, e?.message || e);
    }
}

async function setupVoip(sock) {
    // Phase 4: the VoIP adapter (lib/dnuz-voip.js) drives the Dnuz VoIP
    // engine (@dnuzi/baileys/voip — Voip/VoipController, no @roamhq/wrtc
    // relay, no tcToken, no native module beyond ffmpeg/ffprobe).
    // Setup failure is caught + retried by the C4 timer. index.js only
    // drives the adapter through onIncoming/acceptIncoming — those call
    // sites are unchanged by this migration.
    // ffmpeg/ffprobe only (already on PATH via start()).
    fs.mkdirSync(process.env.TMP_DIR || './tmp', { recursive: true });
    // Fire-and-forget: the verdict lands in the log, it never blocks VoIP.
    void testUdpConnectivity();
    const voip = await createVoipAdapter(sock, {
        ffmpegPath: FFMPEG,
        ffprobePath: FFPROBE,
        debug: String(config.voip.logLevel || '').toLowerCase() === 'debug',
        // Honour the configured call limit (CALL_LIMIT env > config, cap 50).
        maxConcurrentCalls: MAX_CONCURRENT_CALLS,
        callResolution: config.voip?.callResolution || '480p',
        // Default media URLs for .accept / .vcall-play / .vidcall-play
        // when no URL is given (persisted settings override these).
        audioUrl: AUDIO_URL,
        videoUrl: VIDEO_URL,
    });
    VOIP = voip;
    console.log(`${SESSION_LABEL} 📡 VoIP listening (Zero MD)`);
    console.log('BOT_STATE=online');
    console.log('🎞️ Media loader ready (on-demand; saved uploads preferred).');

    // Sinhala AI call screener: answers unknown callers with a Sinhala
    // prompt, records + transcribes their reply, and asks the owner what
    // to do. OFF by default; owner enables it with `.screen on`.
    // Persisted in MongoDB (Setting `callScreen`) with a file fallback,
    // mirroring setCallOn.
    try {
        SCREENER = createCallScreener({
            sock, voip, config,
            ownerJid: OWNERS[0] ? `${OWNERS[0]}@s.whatsapp.net` : null,
            ffmpegPath: FFMPEG,
            tmpDir: process.env.TMP_DIR || './tmp',
            getEnabled: async () => {
                if (dbOn()) {
                    const st = await Setting.findOne({ key: 'callScreen' });
                    return !!st?.value;
                }
                if (fs.existsSync(SETTINGS_FILE)) {
                    const j = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
                    return !!j.callScreen;
                }
                return false;
            },
            setEnabled: async (v) => {
                if (dbOn()) {
                    await Setting.findOneAndUpdate({ key: 'callScreen' }, { value: v }, { upsert: true });
                } else {
                    fs.mkdirSync('./data', { recursive: true });
                    const current = fs.existsSync(SETTINGS_FILE) ? JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) : {};
                    fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...current, callScreen: v }, null, 2));
                }
            },
        });
        await SCREENER.loadEnabled();
        console.log(`${SESSION_LABEL} 📞 Call screener ready (screening ${SCREENER.isEnabled() ? 'ON' : 'OFF'} — owner enables with .screen on)`);
    } catch (e) {
        console.log(`${SESSION_LABEL} ⚠️ Call screener failed to start:`, e?.message || e);
        SCREENER = null;
    }

    // Incoming offers — the ONLY offer path — arrive through the
    // adapter's onIncoming(). The adapter normalises the engine's
    // offer into its own shape ({ id, caller/from, isVideo, isGroup,
    // groupJid }) and enforces the blocklist + call-mode filter before
    // forwarding; the handler below accepts BOTH shapes, so a
    // pass-through adapter shape also works. `sock.ev.on('call')` ALSO
    // fires an 'offer' for the same call (Dnuz emits 'call' from
    // messages-recv.js), so the ev handler below handles ONLY
    // terminate/reject/timeout and IGNORES offers; answering from both
    // would double-handle (and the second accept would fail: the offer
    // stops ringing once the first accept starts). The adapter's
    // acceptIncoming() answers on silence (see lib/dnuz-voip.js).
    voip.onIncoming(async (incoming) => {
        try {
            const callId = incoming?.callId ?? incoming?.id;
            if (!callId) return;
            const from = incoming?.jid ?? incoming.caller ?? incoming.from;
            // Group calls are intentionally never auto-accepted.
            if (incoming.isGroup || incoming.groupJid || String(from || '').endsWith('@g.us')) {
                console.log('⏭️ Group call ignored (one-to-one calls only):', callId);
                try { await voip.reject(callId, from); } catch {}
                return;
            }
            if (!CALL_ON) {
                console.log('⏸️ auto call OFF → ignore:', from);
                return;
            }
            if (getActiveVoipCalls(voip) >= MAX_CONCURRENT_CALLS) {
                console.log('⏭️ Call slot busy; rejecting incoming call:', callId);
                try { await voip.reject(callId, from); } catch {}
                return;
            }
            console.log(`📞 INCOMING one-to-one ${incoming.isVideo ? 'video' : 'audio'} call | ${from}`);
            const callInfo = {
                id: callId, from, chatId: from,
                isVideo: incoming.isVideo === true,
                isGroup: incoming.isGroup === true, groupJid: incoming.groupJid,
            };
            // Sinhala AI call screener: unknown callers get the Sinhala
            // prompt + transcription flow instead of the normal
            // auto-answer media playback.
            if (SCREENER?.shouldScreen(from)) {
                console.log(`📞 Screening incoming call | ${from}`);
                await SCREENER.screenCall(callInfo);
                return;
            }
            await answerIncoming(voip, sock, callInfo);
        } catch (error) {
            console.log('Call event error:', error?.message || error);
        }
    });

    // Termination notices only — offers are handled above via onIncoming.
    sock.ev.on('call', async (calls) => {
        for (const callInfo of calls || []) {
            try {
                const callId = callInfo.id;
                if (!callId) continue;
                if (['terminate', 'reject', 'timeout'].includes(callInfo.status)) {
                    markCallEnded(callId, callInfo.status);
                }
                // status 'offer' is intentionally ignored here (see above).
            } catch (error) {
                console.log('Call event error:', error?.message || error);
            }
        }
    });

    return voip;
}

// ================= MANUAL CALLS (.vcall / .acall) =================
const isHttpUrl = (u) => /^https?:\/\/\S+$/i.test(u || '');

async function waitForVoip() {
    const readyDeadline = Date.now() + 30000;
    while (!VOIP && Date.now() < readyDeadline) {
        if (voipInitPromise) { try { await Promise.race([voipInitPromise, sleep(1000)]); } catch {} }
        else await sleep(500);
    }
    if (!VOIP) throw new Error('VoIP did not initialize. Check the logs for "Voip setup error" or "Voip listening".');
    return VOIP;
}

// Batch 13: the WhatsApp-set default media (.set-audio/.set-video), read
// from the adapter's MongoDB-backed settings — NOT the static AUDIO_URL /
// VIDEO_URL constants (config.js env), which is why a default set from
// WhatsApp never played on .acall/.vcall with no URL. The adapter loads
// the saved settings from MongoDB non-blocking at boot, so await that
// load (bounded 3 s) before reading — otherwise a dial right after a
// restart races the load and wrongly reports "no default set". Returns
// '' for both when the adapter is not up yet; callers fall back to the
// static config constants.
async function getSavedDefaultMedia() {
    try {
        const voip = VOIP;
        if (!voip) return { audioUrl: '', videoUrl: '' };
        await voip.awaitSettingsLoaded?.(3000);
        const s = voip.getSettings?.() || {};
        return {
            audioUrl: typeof s.audioUrl === 'string' ? s.audioUrl.trim() : '',
            videoUrl: typeof s.videoUrl === 'string' ? s.videoUrl.trim() : '',
        };
    } catch {
        return { audioUrl: '', videoUrl: '' };
    }
}

// Pick the media source (command link > saved default > config link > latest .tourl) and convert it ONCE.
// Audio always ends up as .ogg, video as .mp4 - whatever the original extension was.
// With no URL and a saved .tourl PLAYLIST (>1 item), the whole playlist is
// returned as an array of prepared items so one call plays them back-to-back.
async function resolveDialMedia(kind, url) {
    let source = url; let sourceLabel = 'command URL';
    if (!source) {
        // Batch 13: the WhatsApp-set default (.set-audio/.set-video,
        // MongoDB-backed) wins; the static config URL is only the fallback.
        const saved = await getSavedDefaultMedia();
        const savedUrl = kind === 'video' ? saved.videoUrl : saved.audioUrl;
        const configured = savedUrl || (kind === 'video' ? VIDEO_URL : AUDIO_URL);
        if (configured) { source = configured; sourceLabel = savedUrl ? 'saved default media URL' : 'config.js media URL'; }
        else {
            // Saved .tourl playlist first: several stacked saves play in order.
            const playlist = getCallMediaPlaylist();
            if (playlist.length > 1) {
                const items = [];
                for (const entry of playlist) {
                    if (!fs.existsSync(entry.file)) continue;
                    items.push(await prepareMedia(entry.file, kind === 'video'));
                }
                if (!items.length) throw new Error(`Set ${kind === 'video' ? 'videoUrl' : 'audioUrl'} in config.js or save .tourl media.`);
                console.log('[MEDIA] Source: saved .tourl playlist (' + items.length + ' items)');
                return items;
            }
            const latest = getLatestCallMedia();
            if (!latest?.file) throw new Error(`Set ${kind === 'video' ? 'videoUrl' : 'audioUrl'} in config.js or save .tourl media.`);
            source = latest.file; sourceLabel = 'latest .tourl local media';
        }
    }
    if (!isHttpUrl(source) && !fs.existsSync(source)) throw new Error('Media source not found. Send .tourl again.');
    console.log('[MEDIA] Source:', sourceLabel);
    const prepared = await prepareMedia(source, kind === 'video');
    const size = fs.statSync(prepared.file).size;
    const limit = (kind === 'video' ? 50 : 20) * 1024 * 1024;
    if (size > limit) throw new Error(`Converted ${kind} media is ${(size / 1048576).toFixed(1)} MB (limit ${limit / 1048576} MB). Use a shorter file.`);
    return prepared;
}

// Convert several command URLs into a playlist (max 5 items — each item is
// downloaded + converted, so the cap bounds the wait before dialling).
async function resolveDialPlaylist(kind, urls) {
    const list = [...new Set(urls)].slice(0, 5);
    const items = [];
    for (const url of list) {
        const prepared = await prepareMedia(url, kind === 'video');
        const size = fs.statSync(prepared.file).size;
        const limit = (kind === 'video' ? 50 : 20) * 1024 * 1024;
        if (size > limit) throw new Error(`Converted ${kind} media is ${(size / 1048576).toFixed(1)} MB (limit ${limit / 1048576} MB). Use a shorter file.`);
        items.push(prepared);
    }
    console.log('[MEDIA] Source: command playlist (' + items.length + ' items)');
    return items;
}

async function dialPrepared(kind, number, prepared, sock = null) {
    await waitForVoip();
    console.log(`📞 Starting outgoing ${kind} call to ${number}`);
    const voip = VOIP;
    // `prepared` is one converted item, or an ARRAY of them (a playlist —
    // saved .tourl stack or several command URLs). A playlist dials once
    // and the adapter plays the items in order in that same call.
    const items = Array.isArray(prepared) ? prepared : [prepared];
    if (kind === 'video' && items.some(item => item.kind !== 'video')) {
        throw new Error('Video call requires MP4 video files; media conversion did not produce video.');
    }
    const media = items.length === 1 ? items[0].file : items.map(item => item.file);
    const totalDurationMs = items.reduce((sum, item) => sum + Math.max(0, Number(item.duration) || 0) * 1000, 0);
    const call = await queueVoipDial(voip, number, media, items[0].kind);
    const callId = call?.callId ?? call?.id;
    console.log('📡 VOIP.call returned:', callId || 'no callId', '| target:', call?.target || number, items.length > 1 ? `| playlist(${items.length} items)` : '');
    if (!callId) throw new Error('VOIP.call() did not return a callId; inspect VOIP call_error logs.');
    watchCall(call, `manual ${kind}`);
    call.on('ringing', () => console.log(`📳 ${kind} call is ringing:`, callId));
    call.on('connected', () => console.log(`✅ ${kind} call connected:`, callId));

    call.on('ended', reason => console.log(`📴 ${kind} call ended:`, reason || ''));
    call.on('error', error => console.error(`❌ ${kind} call error:`, error?.message || error));
    await armAutoHangup(call, items[0].file, `manual ${kind} ${callId}`, false, totalDurationMs > 0 ? totalDurationMs : null);
    return call;
}

// Group multi-dial (.gcall plugin): Dnuz has NO true group-call API,
// so callGroup() dials every group member as a separate 1:1 call
// (see lib/dnuz-voip.js) — members do NOT hear each other. The
// per-member outcome lives on call.results. Same conversion / limits
// as one-to-one manual calls.
async function dialGroup(groupJid, url) {
    const voip = await waitForVoip();
    if (getActiveVoipCalls(voip) >= MAX_CONCURRENT_CALLS) {
        throw new Error('A call is already active; wait for it to end first.');
    }
    const kind = /\.(mp4|mov|webm|mkv)(\?|$)/i.test(String(url || '')) ? 'video' : 'audio';
    const prepared = await resolveDialMedia(kind, url);
    const call = await voip.callGroup(groupJid, prepared.file, prepared.kind);
    const callId = call?.callId ?? call?.id;
    if (!callId) throw new Error('Group call did not return a callId.');
    // Multi-dial: if the handle came back without a live call attached
    // (all members failed), fail loudly instead of reporting a started
    // call. The per-target result lives on call.results.
    if (call.results && !call.results.some(r => r.call)) {
        const firstErr = call.results.find(r => r.error)?.error;
        throw new Error('No group member could be dialled' + (firstErr ? `: ${firstErr.message || firstErr}` : '.'));
    }
    watchCall(call, 'group call');
    call.on('ringing', () => console.log('📳 Group call is ringing:', callId));
    call.on('connected', () => console.log('✅ Group call connected:', callId));
    call.on('error', error => console.error('❌ Group call error:', error?.message || error));
    call.once('ended', reason => { console.log('📴 Group call ended:', reason || ''); markCallEnded(callId, reason); });
    await armAutoHangup(call, prepared.file, `group call ${callId}`);
    return call;
}

async function handleDial(sock, m, jid, kind, rawArgs, reply) {
    // Batch 11 (2026-12-20): the 30s outgoing-call cooldown
    // (MANUAL_DIAL_COOLDOWN_MS / lastManualDialAt) was REMOVED at the
    // user's explicit order. It armed on EVERY handleDial entry — before
    // number validation, before the audioUrl check, before any dial — so
    // a FAILED attempt blocked the next redial with "Please wait 20s"
    // even though no call was ever placed. There is now no wait between
    // dials: a failed attempt and a finished call both allow an immediate
    // redial. (Capacity is still guarded separately: waitForVoipSlot
    // refuses only while maxConcurrentCalls are actually live.)
    const label = kind === 'video' ? 'Video' : 'Audio';
    const cmd = kind === 'video' ? 'vcall' : 'acall';
    const input = rawArgs.join(' ').trim();
    // Strip ALL media URLs FIRST, then parse numbers from the remainder (L9):
    // a URL's digits (ports, paths, query strings) must never be mistaken
    // for phone numbers. Several URLs = a playlist: the adapter
    // plays them in order in one call (max 5, see resolveDialPlaylist).
    const urls = [...new Set(input.match(/https?:\/\/\S+/gi) || [])];
    let numberPart = input;
    for (const u of urls) numberPart = numberPart.replace(u, ' ');
    numberPart = numberPart.trim();
    const numbers = [...new Set([...numberPart.matchAll(/\+?\d[\d\s-]{6,17}\d/g)].map(x => clean(x[0])))];
    const residue = numberPart.replace(/[()+\s,;\d-]/g, '');
    if (residue || numbers.length < 1 || numbers.length > MAX_CONCURRENT_CALLS || numbers.some(n => n.length < 8 || n.length > 15)) {
        await reply(`❌ Wrong number format. Give 1 to ${MAX_CONCURRENT_CALLS} numbers.

*Examples:*
${prefix}${cmd} 94771234567
${prefix}${cmd} 94771234567,94777654321
${prefix}${cmd} 94771234567 94777654321 https://site.com/any-audio-link
${prefix}${cmd} 94771234567 <url1> <url2> — playlist (up to 5 links, plays in order)

${texts.footer}`);
        return;
    }
    const latest = getLatestCallMedia();
    const savedPlaylist = getCallMediaPlaylist();
    // Batch 13: the WhatsApp-set default counts here — a default saved
    // with .set-audio/.set-video must not hit the "Set audioUrl in
    // config.js" error. (Static config is the fallback inside the read.)
    const saved = await getSavedDefaultMedia();
    const configuredDefault = (kind === 'video' ? saved.videoUrl : saved.audioUrl)
        || (kind === 'video' ? VIDEO_URL : AUDIO_URL);
    if (!urls.length && !configuredDefault && !latest?.file && !savedPlaylist.length) return reply(`❌ Set ${kind === 'video' ? 'videoUrl' : 'audioUrl'} in config.js, give a link, or save .tourl media.`);

    // Send ONE status message and edit it as the batch progresses.
    // This avoids flooding the chat with one WhatsApp message per target.
    let statusMessage;
    const statusText = (stage, lines = []) => [
        `╭━━〔 ✦ ${label.toUpperCase()} CALLS 〕━━╮`,
        '',
        `📡 *Status:* ${stage}`,
        `👥 *Targets:* ${numbers.length}`,
        `✅ *Processed:* ${lines.length}/${numbers.length}`,
        '',
        ...numbers.map((number, index) => {
            const result = lines[index];
            return result ? result : `⏳ +${number} — waiting`;
        }),
        '',
        texts.footer,
    ].join('\n');
    const updateStatus = async (stage, lines = []) => {
        const text = statusText(stage, lines);
        if (!statusMessage) {
            statusMessage = await reply(text);
            return;
        }
        try {
            await sock.sendMessage(jid, { text, edit: statusMessage.key });
        } catch (error) {
            // Keep the original status message as the single source of truth.
            console.log('[CALL STATUS EDIT] Could not edit status message:', error?.message || error);
        }
    };

    await updateStatus('Preparing media…');

    let prepared;
    try { prepared = urls.length > 1 ? await resolveDialPlaylist(kind, urls) : await resolveDialMedia(kind, urls[0]); }
    catch (e) {
        await updateStatus(`Media preparation failed: ${e.message}`);
        return;
    }

    const lines = numbers.map(number => `⏳ +${number} — waiting`);
    const activeCalls = new Set();
    let finishedCount = 0;
    let batchFinished = false;
    const finishBatchIfReady = async () => {
        if (batchFinished && finishedCount >= numbers.length) {
            await updateStatus('Completed', lines);
        }
    };
    const setTargetStatus = async (index, value, terminal = false) => {
        lines[index] = value;
        if (terminal && !lines[index].startsWith('⏳')) finishedCount++;
        await updateStatus(batchFinished ? 'Call updates' : `Calling · ${activeCalls.size} active`, lines);
        await finishBatchIfReady();
    };

    await updateStatus('Starting calls…', lines);
    for (let index = 0; index < numbers.length; index++) {
        const number = numbers[index];
        try {
            const call = await Promise.race([
                dialPrepared(kind, number, prepared, sock),
                sleep(VOIP_SLOT_TIMEOUT_MS).then(() => { throw new Error('Call slot wait timed out after 30s'); }),
            ]);
            activeCalls.add(call);
            let terminal = false;
            const setLive = async (value, isTerminal = false) => {
                if (terminal) return;
                lines[index] = value;
                if (isTerminal) {
                    terminal = true;
                    activeCalls.delete(call);
                    finishedCount++;
                }
                await updateStatus(batchFinished ? 'Call updates' : `Calling · ${activeCalls.size} active`, lines);
                await finishBatchIfReady();
            };
            call.on('ringing', () => { void setLive(`📳 +${number} — ringing`); });
            watchCallState(call, (state) => {
                if (state === 4 || state === 5) void setLive(`📞 +${number} — answered, connecting media…`);
            });
            call.on('connected', () => { void setLive(`✅ +${number} — answered / connected`); });
            let answered = false;
            call.on('connected', () => { answered = true; });
            call.on('ended', reason => {
                const detail = String(reason?.reason || reason?.status || reason || '').toLowerCase();
                const declined = /reject|declin|busy|refus/.test(detail);
                const elsewhere = /elsewhere/.test(detail);
                const noAnswer = !answered && /timeout|no.?answer|unanswered|ended|remote_end/.test(detail);
                const label = declined ? 'declined' : elsewhere ? 'answered on another device' : noAnswer ? 'no answer' : 'ended';
                void setLive(`${declined ? '🚫' : '📴'} +${number} — ${label}${detail ? ' (' + detail.slice(0, 70) + ')' : ''}`, true);
            });
            call.on('rejected', reason => { void setLive(`🚫 +${number} — declined${reason ? ' (' + String(reason).slice(0, 70) + ')' : ''}`, true); });
            call.on('declined', reason => { void setLive(`🚫 +${number} — declined${reason ? ' (' + String(reason).slice(0, 70) + ')' : ''}`, true); });
            call.on('error', error => { void setLive(`❌ +${number} — ${error?.message || 'call error'}`, true); });
            await setLive(`📡 +${number} — dialing`);
        } catch (e) {
            await setTargetStatus(index, `❌ +${number} — ${e?.message || 'Call failed'}`, true);
        }
    }
    batchFinished = true;
    if (finishedCount >= numbers.length) await updateStatus('Completed', lines);
    else await updateStatus('Calls in progress', lines);
}

// ================= PLUGINS =================
// Every file in ./plugins (not starting with "_") is loaded as a command.
const PLUGINS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'plugins');
const PLUGIN_LIST = [];
const REPLY_PLUGIN_LIST = []; // only plugins that handle numeric / conversational replies
const PLUGIN_MAP = new Map(); // name / alias -> plugin

async function loadPlugins() {
    if (!fs.existsSync(PLUGINS_DIR)) return;
    const files = fs.readdirSync(PLUGINS_DIR).filter(f => f.endsWith('.js') && !f.startsWith('_'));
    for (const f of files) {
        try {
            const mod = await import(pathToFileURL(path.join(PLUGINS_DIR, f)).href);
            // A plugin file may export one command or an array of commands.
            const entries = Array.isArray(mod.default) ? mod.default : [mod.default];
            for (const p of entries) {
                if (!p?.name || typeof p.run !== 'function') {
                    console.log(`⚠️ plugin skipped (needs name + run): ${f}`);
                    continue;
                }
                p.name = String(p.name).toLowerCase();
                const names = [p.name, ...(p.aliases || []).map(a => String(a).toLowerCase())];
                for (const n of names) {
                    if (PLUGIN_MAP.has(n)) console.log(`⚠️ plugin command "${n}" overridden by ${f}`);
                    PLUGIN_MAP.set(n, p);
                }
                PLUGIN_LIST.push(p);
                if (typeof p.onMessage === 'function') REPLY_PLUGIN_LIST.push(p);
            }
        } catch (e) {
            console.log(`❌ plugin load error (${f}):`, e.message);
        }
    }
    console.log(`🔌 Plugins loaded: ${PLUGIN_LIST.length} (${PLUGIN_LIST.map(p => p.name).join(', ')})`);
}

// ================= COMMANDS =================
// unwrapMessage lives in lib/unwrap.js (single shared copy, Q4).

// extractCommandText lives in lib/extract-command.js (moved there in
// batch 9 so the tap-replay test imports the real function). It is
// imported at the top of this file.

const LID_PN_CACHE = new Map(); // lid -> { num, at } (1h per-entry TTL, 5000 cap)
function senderNumbers(m) {
    const key = m.key || {};
    const candidates = [
        key.participant,
        key.participantAlt,
        key.participantPn,
        key.remoteJidAlt,
        key.remoteJid,
        m.participant,
        m.participantPn,
        m.sender,
        m.senderPn,
    ];
    // Only phone-number identities count for owner matching. An @lid value
    // is an opaque id, not a phone number: its digits must never be compared
    // against owner numbers (Dnuz exposes the PN form as *Alt/*Pn fields).
    return [...new Set(candidates.filter(Boolean).filter(value => {
        const text = String(value);
        return !text.includes('@') || text.endsWith('@s.whatsapp.net');
    }).map(value =>
        clean(String(value).split('@')[0].split(':')[0])
    ).filter(Boolean))];
}

// Recent message cache: WhatsApp strips url/mediaKey/directPath from QUOTED media,
// so plugins (.vv / .link) need the ORIGINAL message the bot received earlier.
const MSG_CACHE = new Map();
const STATUS_CACHE = new Map();
function cacheStatus(m) {
    if (m?.key?.remoteJid !== 'status@broadcast' || !m.key?.id || !m.message) return;
    const inner = unwrapMessage(m.message);
    if (!(inner.imageMessage || inner.videoMessage || inner.audioMessage || inner.documentMessage)) return;
    STATUS_CACHE.set(m.key.id, m);
    if (STATUS_CACHE.size > 500) STATUS_CACHE.delete(STATUS_CACHE.keys().next().value);
}
const getCachedStatus = (id) => id ? STATUS_CACHE.get(id) || null : null;
function cacheMessage(m) {
    const id = m?.key?.id;
    if (!id || !m.message) return;
    const inner = unwrapMessage(m.message);
    if (!(inner.imageMessage || inner.videoMessage || inner.audioMessage || inner.documentMessage || inner.stickerMessage || m.message.viewOnceMessage || m.message.viewOnceMessageV2)) return;
    MSG_CACHE.delete(id);
    MSG_CACHE.set(id, m);
    if (MSG_CACHE.size > MSG_CACHE_MAX) MSG_CACHE.delete(MSG_CACHE.keys().next().value);
}
const getCachedMessage = (id) => (id ? MSG_CACHE.get(id) || null : null);

async function executeCommand(sock, m) {
    // Receipt stamp for .ping / .c-ping: the single-send Pong measures
    // receipt → reply dispatch (the part code controls). Stamped here,
    // before any mode/owner/LID work, so the number is honest.
    const receivedAt = Date.now();
    const body = extractCommandText(m.message);
    const trimmed = String(body || '').trim();
    const jid = m.key.remoteJid;
    if (!jid || jid === 'status@broadcast') return;

    // Pick up a mode change made on another session (e.g. Private synced
    // to this session by .mode) without waiting for a restart — the gate
    // below must see the current mode, not the one from startup.
    // Background refresh (C2): never blocks the command on a Mongo read.
    refreshBotMode();

    // Keep URLs case-sensitive; normalize only the command name.
    const parts = trimmed.slice(prefix.length).trim().split(/\s+/);
    const name = (parts[0] || '').toLowerCase();
    const rawArgs = parts.slice(1);
    const arg = rawArgs[0]?.toLowerCase();
    const extra = rawArgs[1];

    const isCall = name === 'call' && !extra && (arg === undefined || arg === 'on' || arg === 'off');
    const isMenu = ['call-menu', 'callmenu'].includes(name) && arg === undefined;
    const isPing = name === 'c-ping' && arg === undefined;
    const isVcall = name === 'vcall';
    const isAcall = name === 'acall';
    // In-call controls (VoIP Call features, owner-only): mute the mic,
    // silence media playback, send an emoji reaction on the live call, or
    // upgrade an audio call to video. They act on the currently active call.
    const isCallMute = name === 'call-mute';
    const isCallSilence = name === 'call-silence';
    const isCallReact = name === 'call-react';
    const isCallVideo = name === 'call-video';
    const isMode = name === 'mode';
    const isSelf = name === 'self';
    const isPublic = name === 'public';
    const plugin = PLUGIN_MAP.get(name);

    // STRICT sender: for a fromMe message the sender is the bot account
    // itself — key.remoteJid is the RECIPIENT there, not the sender, so it
    // must never be counted (a fromMe message to the owner would otherwise
    // falsely match ownerNumber). For incoming messages the sender comes
    // from senderNumbers() + LID resolution (round-trip verified).
    // (Group messages identify the sender via participant; newer Baileys
    // builds may expose the PN JID as participantAlt when the primary is
    // an LID.)
    const senders = m.key?.fromMe === true
        ? (clean(NUMBER) ? [clean(NUMBER)] : [])
        : senderNumbers(m);
    // LID-only senders: Dnuz defaults to LID addressing, so the owner's
    // DM can arrive as @lid with no PN alt — then owner matching (PN-based)
    // fails and self mode silently drops every command. Resolve LID->PN
    // from the Signal store so both sessions recognise the owner again.
    // Skip the round-trip entirely when senderNumbers() already yielded a
    // PN (C2) — the LID lookup is only needed for LID-only senders.
    try {
        // Resolve LID→PN whenever the owner is NOT yet recognised — not
        // only when senders is empty (batch 10): a non-matching entry in
        // senders (bare LID digits, a stale PN) used to skip this block
        // entirely, so the true owner PN was never found and every
        // ownerOnly command died silently at the `allowed` gate.
        if (m.key?.fromMe !== true && !senders.some((n) => isOwnerNumber(n, OWNERS))) {
        const lidCandidates = [m.key?.participant, m.key?.participantAlt, m.key?.remoteJid, m.key?.remoteJidAlt, m.participant, m.sender]
            .filter(v => typeof v === 'string' && v.endsWith('@lid'));
        for (const lid of [...new Set(lidCandidates)]) {
            const cached = LID_PN_CACHE.get(lid);
            let num = (cached && Date.now() - cached.at < 3600000) ? cached.num : undefined;
            if (num === undefined) {
                const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(lid);
                num = clean(String(pn || '').split('@')[0].split(':')[0]) || null;
                // Verify the mapping round-trips: a stale/corrupt LID store
                // can resolve a stranger's LID to the owner's (or the bot's)
                // number, which would grant owner status to a non-owner in
                // Private mode. Only distrust on a POSITIVE mismatch — if
                // the reverse lookup has no mapping at all, keep the
                // forward resolution so the owner's LID-only DM still works.
                if (num && pn) {
                    try {
                        const back = await sock.signalRepository?.lidMapping?.getLIDForPN?.(pn);
                        if (back) {
                            const backUser = clean(String(back).split('@')[0].split(':')[0]);
                            const lidUser = clean(String(lid).split('@')[0].split(':')[0]);
                            if (backUser && backUser !== lidUser) num = null;
                        }
                    } catch {}
                }
                if (LID_PN_CACHE.size > 5000) LID_PN_CACHE.clear();
                LID_PN_CACHE.set(lid, { num, at: Date.now() });
            }
            if (num && !senders.includes(num)) senders.push(num);
        }
        } // end if (!fromMe)
    } catch {}

    // STRICT owner: only the configured OWNER NUMBER is owner. No fromMe,
    // no self-chat, no bot-number shortcut — those are what let a non-owner
    // session's own number pass as owner in Private mode (run #880: every
    // Session 2 command arrived as fromMe). The owner sends commands from
    // his owner number, so this single check is sufficient. The reason is
    // logged with every command so a non-owner must never show owner=true.
    // Matching is format-tolerant (lib/owner-match.js): exact digits, or
    // a suffix match for national vs international format — the live log
    // showed owner=false for the owner's own number (batch 10).
    // Extra owners (added with .addowner, stored in MongoDB) have the
    // same powers as the main owner number: they can use every
    // owner-only command. isExtraOwner() is SYNC (cache + background
    // reload, lib/owners.js) so the gate never awaits. isMainOwner is
    // true only for the configured owner — .addowner/.delowner are
    // main-owner-only (an extra owner running them is silently dropped).
    const ownerMatch = findOwnerNumber(senders, OWNERS);
    const extraMatch = !ownerMatch && senders.find((n) => isExtraOwner(n));
    const ownerReason = ownerMatch ? 'ownerNumber' : extraMatch ? 'extraOwner' : 'none';
    const isOwner = ownerReason !== 'none';
    const isMainOwner = !!ownerMatch;

    if (trimmed.startsWith(prefix)) {
        const maskNum = (n) => { const s = String(n || ''); return s.length > 4 ? s.slice(0, 2) + '…' + s.slice(-2) : s; };
        console.log(`CMD_SEEN ${SESSION_LABEL} 📩 Command received: ${name || '(empty)'} | mode=${BOT_MODE} | owner=${isOwner} (${ownerReason}) | sender=${senders.map(maskNum).join(',') || '?'} | plugin=${!!plugin}`);
    }

    const isGroupChat = jid.endsWith('@g.us');
    const inAllowedChat = BOT_MODE === 'both'
        || (BOT_MODE === 'inbox' && !isGroupChat)
        || (BOT_MODE === 'group' && isGroupChat)
        || BOT_MODE === 'self';

    // Numeric replies to the menu must be routed BEFORE the mode/owner
    // gate: in self mode a non-owner's plain "2" reply was dropped here,
    // so the menu selection could never complete.
    if (trimmed && !trimmed.toLowerCase().startsWith(prefix)) {
        const isNumericReply = /^\d{1,3}$/.test(trimmed);
        // B4: numeric replies are the only plain-text input that is a
        // command — log them (CMD_SEEN) so the supervisor can see the
        // worker is responsive. Other group chatter stays unlogged.
        if (isNumericReply) console.log(`CMD_SEEN ${SESSION_LABEL} 📩 Numeric reply received: ${trimmed}`);
        // Self mode: non-owners get no response at all, not even through
        // plain-text selection replies.
        // Self mode: silently drop non-owner plain messages — no log line
        // (every group chat message was spamming the log).
        if (!isOwner && BOT_MODE === 'self') {
            // C2: rate-limited log for a dropped menu-number attempt only
            // (max once per 60 s) — the silent drop is otherwise invisible.
            if (isNumericReply) {
                const dropKey = 'numeric-drop';
                const now = Date.now();
                if (now - (_logSeen.get(dropKey) || 0) > 60000) {
                    _logSeen.set(dropKey, now);
                    console.log('🔇 Numeric reply dropped (mode=self, owner=false)');
                }
            }
            return;
        }
        // Route plain-text selections to every plugin that owns an active
        // conversation (the menu number reply, and other reply plugins).
        const reply = (t) => sendReply(sock, jid, { text: t }, m);
        for (const activePlugin of REPLY_PLUGIN_LIST) {
            try {
                const handled = await activePlugin.onMessage({
                    sock, m, jid, config, prefix, reply, text: trimmed,
                    args: [], isOwner, isMainOwner,
                    getCachedMessage, getCachedStatus,
                    state: { plugins: PLUGIN_LIST, pluginCount: PLUGIN_LIST.length }
                });
                if (handled) {
                    // Reactions are cosmetic: one react stanza, never held up.
                    // Plugins that opt out never get one.
                    if (!activePlugin.noStickerReaction) void sendEmojiReaction(sock, jid, m.key, reactionPoolFor(activePlugin));
                    return;
                }
            } catch (error) {
                console.log(`[PLUGIN REPLY ROUTER: ${activePlugin.name}]`, error?.message || error);
            }
        }
        return;
    }

    // TAP-DROPPED (batch 9): a tap/pick that no handler claims is a
    // defect, not silence — log the tap kind, what it extracted and the
    // raw paramsJson so a dead button is visible in the run log instead
    // of looking like the user never tapped. Plain-text chatter stays
    // unlogged; only interactive responses are logged here.
    const knownCommand = plugin || isCall || isMenu || isPing || isVcall || isAcall || isCallMute || isCallSilence || isCallReact || isCallVideo || isSelf || isPublic || isMode;
    if (!knownCommand) {
        const _c = unwrapMessage(m.message);
        const _kind = _c.buttonsResponseMessage ? 'buttons'
            : _c.templateButtonReplyMessage ? 'template'
            : _c.listResponseMessage ? 'list'
            : _c.interactiveResponseMessage ? 'native_flow' : '';
        if (_kind) {
            const _raw = (() => {
                try { return String(_c.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson || '').slice(0, 200); } catch { return ''; }
            })();
            console.log(`[TAP-DROPPED] kind=${_kind} extracted=${JSON.stringify(trimmed)} raw=${_raw}`);
        }
    }

    // Ignore unknown prefixed text silently. Only registered commands are executable.
    // This prevents random dot-prefixed messages from triggering misleading replies.
    if (!knownCommand) {
        return;
    }

    // Self mode: silently ignore non-owner commands. Keep a compact diagnostic
    // for prefixed commands so a missing reply can be traced to mode/owner gates.
    // The configured owner is allowed to control EVERY session regardless
    // of its self/inbox/group mode. Mode restrictions apply to non-owners only.
    // Silent commands (group management): non-owners get no response at all.
    if (!isOwner && plugin?.silent) return;
    if (!isOwner && (!inAllowedChat || BOT_MODE === 'self')) {
        // Non-owners get NO reply in ANY mode — not even a notice. The
        // block is only logged to the console, never sent to the chat.
        // (Before this, inbox/group mode sent a "🔒 Owner-only mode is
        // enabled" message into the group/inbox, which must never go out.)
        console.log(`${SESSION_LABEL} 🔒 Command blocked (mode=${BOT_MODE}, owner=false, group=${isGroupChat})`);
        return;
    }

    const publicAllowed = BOT_MODE !== 'self'
        && ((plugin && !plugin.ownerOnly) || isMenu || isPing || (isCall && arg !== 'on' && arg !== 'off'));
    const allowed = isOwner || publicAllowed;
    if (!allowed) {
        // Owner-gated commands must never vanish without a trace (batch
        // 10): log the masked sender + masked configured owners so a
        // broken owner check (wrong OWNER_NUMBER secret, national format,
        // unmapped LID) is visible in the run log. The chat stays silent
        // for non-owners — only the console learns why.
        const mask = (n) => { const s = String(n || ''); return s.length > 4 ? s.slice(0, 2) + '…' + s.slice(-2) : s; };
        console.log(`${SESSION_LABEL} 🔒 Command blocked (owner-gate): ${name || '(empty)'} | sender=${senders.map(mask).join(',') || '?'} | owners=${OWNERS.map(mask).join(',') || '(none)'}`);
        return;
    }

    const reply = (t) => sendReply(sock, jid, { text: t }, m);

    if (isMode || isSelf || isPublic) {
        if (!isOwner) return;
        const requested = isMode ? rawArgs.join('').toLowerCase().replace(/\s+/g, '') : (isSelf ? 'self' : 'both');
        const aliases = { 'inbox&group': 'both', 'inbox+group': 'both', 'inboxandgroup': 'both', 'public': 'both', 'private': 'self', 'groups': 'group', 'groupsonly': 'group', 'inboxonly': 'inbox' };
        const nextMode = aliases[requested] || requested;
        const modeNames = { self: 'Private', inbox: 'Inbox Only', group: 'Groups Only', both: 'Public' };
        if (!['self', 'inbox', 'group', 'both'].includes(nextMode)) {
            // Beautiful mode card — no boxes, `code` + **bold**, Zero MD style —
            // plus BUTTONS (his instruction, 2026-12-15): the four modes as
            // quick replies on ONE Button message, no native list/menu.
            // EVERYTHING in one message (his instruction, 2026-12-15): the
            // card text lives in the Button body — no separate card message.
            //
            // MODE BUTTONS FIX (2026-12-18): the old picker used
            // `.setTitle()` with NO image, and the buttons never rendered.
            // A header title with no media attachment
            // (hasMediaAttachment: false) is not a shape WhatsApp renders
            // — the proven shapes (menu card, connect notice) both carry
            // an image and NO title. So this picker now matches them:
            // image + body (title line inside the body) + footer +
            // quick replies, no setTitle. The fallback is a plain text
            // card (no single_select list — nativeFlow lists drop
            // silently in the self-chat, so a list fallback is useless).
            const cardBody = `✨ *Zero MD — Mode Config*\n\n📌 *Current Mode:* \`${modeNames[BOT_MODE]}\`\n\n*Pick a mode below:*\n• *Public* — \`Everyone, everywhere\`\n• *Private* — \`Owner only\`\n• *Groups Only* — \`Groups only\`\n• *Inbox Only* — \`Inbox only\``;
            try {
                const modeImage = await getMenuImage();
                // Dnuz Button.setImage() stores the URL verbatim (no
                // upload), so the Buffer must be uploaded first — see
                // lib/dnuz-compat.js prepareButtonImage().
                const modeHeader = await prepareButtonImage(sock, modeImage);
                const modeButtons = new Button(sock)
                    .setBody(cardBody)
                    .setFooter('▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱')
                    .setImage(modeHeader.url, modeHeader)
                    .reply('🌍 Public', `${prefix}mode both`)
                    .reply('🔒 Private', `${prefix}mode self`)
                    .reply('👥 Groups Only', `${prefix}mode group`)
                    .reply('📥 Inbox Only', `${prefix}mode inbox`);
                await sendButton(modeButtons, jid, m);
                console.log('[MODE] Mode picker buttons sent');
            } catch (e) {
                console.log('[MODE] Buttons failed, falling back to text card:', e.message);
                const card = `${cardBody}\n\n▫️ \`${prefix}mode both\` — Public\n▫️ \`${prefix}mode self\` — Private\n▫️ \`${prefix}mode group\` — Groups Only\n▫️ \`${prefix}mode inbox\` — Inbox Only\n\n▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱`;
                try { await sendReply(sock, jid, { text: card }, m); } catch {}
            }
            return;
        }
        await setBotMode(nextMode);
        const labels = { self: 'PRIVATE', inbox: 'INBOX ONLY', group: 'GROUPS ONLY', both: 'PUBLIC' };
        return reply(`✅ *Mode updated:* \`${labels[BOT_MODE]}\`\n\n📌 *Current Mode:* \`${modeNames[BOT_MODE]}\`\n\n${texts.footer}`);
    }

    if (isVcall || isAcall) {
        if (!isOwner) return reply(`${texts.ownerOnly}\n\n${texts.footer}`);
        await handleDial(sock, m, jid, isVcall ? 'video' : 'audio', rawArgs, reply);
        return;
    }

    // In-call controls on the currently active call (owner-only, VoIP
    // Call features — mute / silence / react / upgrade-to-video). Silence
    // pauses the outgoing media player (the mic stays live unless muted);
    // react is a group-call control and may fail on a 1:1 call; video
    // upgrade asks the peer, who must accept.
    if (isCallMute || isCallSilence || isCallReact || isCallVideo) {
        if (!isOwner) return reply(`${texts.ownerOnly}\n\n${texts.footer}`);
        const voip = await waitForVoip().catch(e => null);
        const call = voip?.activeCall?.();
        if (!voip || !call || call._ended) {
            return reply(`❌ No active call right now.\n\nStart one first:\n▫️ \`${prefix}acall 94771234567\`\n▫️ \`${prefix}vcall 94771234567\``);
        }
        if (isCallMute) {
            const off = String(arg || '').toLowerCase() === 'off';
            await voip.mute(call.callId, !off);
            return reply(off ? '🔊 *Mic unmuted* on the active call.' : '🔇 *Mic muted* on the active call.');
        }
        if (isCallSilence) {
            const off = String(arg || '').toLowerCase() === 'off';
            await voip.silent(call.callId, !off);
            return reply(off ? '🔊 *Media playback resumed* on the active call.' : '🔇 *Media playback silenced* on the active call (mic stays live — use .call-mute to mute it).');
        }
        if (isCallReact) {
            const emoji = String(rawArgs.join(' ').trim() || '👍').slice(0, 8);
            const sent = await voip.react(call.callId, emoji);
            return reply(sent ? `${emoji} *Reaction sent* on the active call.` : '⚠️ The reaction could not be sent — reactions are a group-call feature and may not work on a 1:1 call, or the call is not connected yet.');
        }
        if (isCallVideo) {
            const ok = await voip.upgradeToVideo(call.callId);
            return reply(ok ? '📹 *Upgrading the active call to video…* (the peer must accept).' : '⚠️ The active call could not be upgraded to video (it may already be video, or the peer rejected the upgrade).');
        }
        return;
    }

    if (plugin) {
        const ctx = {
            sock, m, jid, config, prefix, isOwner, isMainOwner, getCachedMessage, getCachedStatus,
            receivedAt,
            args: rawArgs,
            command: name,
            text: rawArgs.join(' '),
            reply,
            state: { dialGroup, callOn: CALL_ON, sessionKey: SESSION_KEY, pluginCount: PLUGIN_LIST.length, plugins: PLUGIN_LIST, dbConnected: dbOn(), menuImageUrl: MENU_IMAGE_URL, connectImageUrl: CONNECT_IMAGE_URL, screener: SCREENER },
        };
        try {
            await plugin.run(ctx);
        } catch (e) {
            console.log(`plugin error (${plugin.name}):`, e.message);
            try { await ctx.reply(`⚠️ *${prefix}${plugin.name}* error: ${e.message}`); } catch {}
        } finally {
            // Plain ✅ react only — no sticker download/resize/upload.
            // Plugins that opt out never get a reaction.
            if (!plugin?.noStickerReaction) void sendEmojiReaction(sock, jid, m.key, reactionPoolFor(plugin));
        }
        return;
    }

    if (isMenu) {
        await sendMenuMedia(sock, jid, m, MENU_TEXT());
        return;
    }

    if (isCall) {
        if (arg === 'on') await setCallOn(true);
        if (arg === 'off') {
            await setCallOn(false);
        }
        await reply(STATUS_TEXT());
        return;
    }

    if (isPing) {
        // SINGLE SEND (same fix as plugins/ping.js): the old Pinging... +
        // edit was two round-trips. One Pong, measured receipt → dispatch.
        const ms = Date.now() - receivedAt;
        const result = `🏓 *Pong!*\n⚡ Speed: *${ms} ms*\n\n${texts.footer}`;
        await sendReply(sock, jid, { text: result }, m);
    }
}

// Instrument command duration without blocking the WhatsApp event listener.
async function handleCommand(sock, m) {
    const startedAt = performance.now();
    try {
        await executeCommand(sock, m);
    } catch (error) {
        const message = String(error?.message || 'Unknown command error').slice(0, 240);
        console.log(`${SESSION_LABEL} ❌ Command handler failed:`, message);
        const jid = m?.key?.remoteJid;
        if (jid && jid !== 'status@broadcast') {
            try { await sendReply(sock, jid, { text: `⚠️ Command failed: ${message}\n\n${texts.footer}` }, m); } catch {}
        }
    } finally {
        const elapsed = Math.round(performance.now() - startedAt);
        if (elapsed >= 500) {
            const body = extractCommandText(m?.message);
            const label = String(body || '').trim().split(/\s+/)[0] || 'message';
            console.log(`[CMD PERF] ${label} completed in ${elapsed}ms`);
        }
    }
}

// ================= WEB SERVER (health check only) =================
function startServer() {
    if (process.env.DISABLE_SERVER === 'true') return;
    const app = express();
    app.get('/', (req, res) => res.send(`${config.botName} is running ✅`));
    // A listen failure (e.g. EADDRINUSE on a shared host) must not kill
    // the worker: the health server is cosmetic, WhatsApp is the job.
    // Without this handler the server's 'error' event is uncaught and
    // takes the whole session down into a supervisor restart loop.
    const server = app.listen(config.port, '0.0.0.0', () => console.log(`🌐 Server listening on 0.0.0.0:${config.port}`));
    server.on('error', (e) => console.log(`⚠️ Health server unavailable (port ${config.port}: ${e?.message || e}); continuing without it.`));
}

// ================= START =================
let pairRequested = false;
let pairAttempts = 0;
let reconnectTimer = null;
let starting = false;
let reconnectAttempts = 0;
let connectedAt = 0;
let socketGeneration = 0;
const MAX_PAIR_CODES = 6;

async function start() {
    if (starting) return;
    starting = true;
    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR);

    // Reserve this WhatsApp identity with the multi-session supervisor BEFORE
    // opening a socket. This prevents two different exports of the same account
    // from racing each other and causing WhatsApp 401 stream conflicts.
    const authIdentity = String(state.creds?.me?.id || state.creds?.me?.jid || '').trim();
    if (authIdentity && typeof process.send === 'function') {
        const accountFingerprint = crypto.createHash('sha256')
            .update(authIdentity.split(':')[0].toLowerCase())
            .digest('hex').slice(0, 16);
        // Tri-state preflight: 'approved' / 'denied' / 'timeout'. A timeout
        // (supervisor busy, IPC hiccup) is NOT a duplicate account — retry
        // once, then exit 1 (restartable) instead of 78 (terminal).
        const requestPreflight = () => new Promise(resolve => {
            const timer = setTimeout(() => {
                process.off('message', onMessage);
                resolve('timeout');
            }, 12000);
            const onMessage = message => {
                if (message?.type !== 'session-preflight-result') return;
                clearTimeout(timer);
                process.off('message', onMessage);
                resolve(message.allowed === true ? 'approved' : 'denied');
            };
            process.on('message', onMessage);
            process.send({ type: 'session-preflight', fingerprint: accountFingerprint });
        });
        let preflight = await requestPreflight();
        if (preflight === 'timeout') {
            console.log(`${SESSION_LABEL} ⚠️ Session identity preflight timed out (supervisor did not answer in 12s); retrying once.`);
            preflight = await requestPreflight();
        }
        if (preflight === 'denied') {
            console.error('AUTH_CONFLICT: duplicate or unapproved WhatsApp account identity; socket startup blocked.');
            process.exit(78);
        }
        if (preflight === 'timeout') {
            console.error('AUTH_PREFLIGHT_TIMEOUT: supervisor did not answer the session identity preflight twice; exiting 1 so the supervisor restarts this worker.');
            process.exit(1);
        }
        console.log(`${SESSION_LABEL} 🔐 Session identity preflight approved.`);
    }

    // Dnuz live-syncs the WhatsApp Web version (fetchLiveWaWebVersion:
    // true, the package default) instead of pinning a bundled version.
    // Never allow Baileys/libsignal to dump Signal SessionEntry ratchet objects.
    // A no-op logger is stricter than relying on the package's pino level handling.
    const logger = {
        level: 'silent',
        trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
        child() { return this; },
    };

    // Bounded media cache (Dnuz reads config.mediaCache; it does not put
    // one on the socket). Map-compatible get/set with a hard entry cap.
    const mediaCacheStore = new Map();
    const mediaCache = {
        get: key => mediaCacheStore.get(key),
        set: (key, value) => {
            mediaCacheStore.delete(key);
            mediaCacheStore.set(key, value);
            while (mediaCacheStore.size > 64) {
                mediaCacheStore.delete(mediaCacheStore.keys().next().value);
            }
        },
    };

    const generation = ++socketGeneration;
    // SPEED (Finding 5): the library caches a recipient's device list
    // for only 5 min by default, so the first send after each expiry
    // pays a USync IQ round-trip (~100-300 ms) behind a mutex. Device
    // lists rarely change and a stale entry is corrected by the retry
    // path, so keep them 30 min instead. Interface matches what
    // messages-send.js uses (mget/mset preferred, get/set fallback).
    const userDevicesCacheStore = new Map();
    const USER_DEVICES_TTL_MS = 30 * 60 * 1000;
    const userDevicesCache = {
        get: (key) => {
            const entry = userDevicesCacheStore.get(key);
            if (!entry || Date.now() - entry.at > USER_DEVICES_TTL_MS) { userDevicesCacheStore.delete(key); return undefined; }
            return entry.value;
        },
        set: (key, value) => { userDevicesCacheStore.set(key, { value, at: Date.now() }); },
        mget: (keys) => (Array.isArray(keys) ? keys : [keys]).map(key => userDevicesCache.get(key)),
        mset: (entries) => { for (const entry of entries || []) userDevicesCache.set(entry.key, entry.value); },
    };
    const sock = makeWASocket({
        logger,
        mediaCache,
        userDevicesCache,
        getMessage: async (key) => getCachedMessage(key?.id)?.message || getCachedStatus(key?.id)?.message,
        // SPEED: Dnuz performanceMode 'high' is the latency-focused
        // preset (aggressive caching/coalescing, enlarged signal cache).
        // There is NO 'ultra-low-latency' mode in Dnuz ('balanced' |
        // 'high' | 'low-memory' | 'nano' only). `syncFullHistory` is
        // TRUE on purpose: the Status feature NEEDS the contacts list.
        // With syncFullHistory false, WhatsApp never sends the full
        // history, `sock.contacts` stays empty, the status audience is
        // PN-only, and the server 479s the status (Dec 18). Full sync
        // makes startup slower (one-time per run) but commands stay fast,
        // and contacts arrive with their LID mappings — the shape the
        // status audience needs. The bot still only acts on NEW incoming
        // messages; it never reads back old history.
        // `emitOwnEvents: true` is kept explicitly: the message cache /
        // antidelete relies on seeing the bot's own sent messages.
        performanceMode: 'high',
        // Dnuz has NO antiban wrapper and NO `antiban` option at all —
        // the previous engine's baileys-antiban wrapper (whose sendMessage read
        // `options.circuitBreaker` without defaulting `options`, breaking
        // every 2-arg send) does not exist here. Nothing to disable; the
        // bot has its own dispatch/rate handling. lib/reply.js still
        // passes an explicit {} as the 3rd sendMessage argument.
        emitOwnEvents: true,
        // Dnuz has NO internal auto-reconnect (no autoReconnect /
        // reconnectInitialDelayMs / reconnectMaxDelayMs /
        // maxReconnectAttempts options): end() destroys the socket and
        // emits connection 'close' once. index.js restarts via start()
        // on the reconnect-policy backoff for every non-terminal close
        // (see the connection.update 'close' handler below).
        // Status auto seen/react are NOT done by the library here — the
        // library captures the option once at socket creation and it
        // cannot be toggled at runtime. The bot's own hook
        // (plugins/status.js, registerStatusAutoHook) owns auto-seen/
        // react now, so `.sautoseen` / `.sautoreact` are real toggles.
        // Leave this OFF or every status is seen/reacted twice. (Dnuz
        // name for the old statusAutoSeen/statusAutoReact pair is the
        // single `autoStatus` option.)
        autoStatus: false,
        // Dnuz name for the old viewOnceCache option (default true
        // except in 'nano' mode); kept explicit so quoted view-once
        // replies can still be decrypted.
        cacheViewOnce: true,
        // Browser identity — EXPLICIT Android tuple. ['Chrome',
        // 'Android', '15'] puts 'Chrome' in the OS slot, so WhatsApp
        // sees a web browser, not a phone, and WITHHOLDS view-once
        // media (AntiVV/.vv then have nothing to capture). This tuple
        // ['Android', 'Chrome', '11'] puts 'Android' in the OS slot —
        // the same tuple that made view-once work on Kurosaki.
        // `androidLogin: true` is Dnuz's equivalent of the old
        // autoAndroidIdentity: it logs in as an Android phone device
        // (without affecting pairing) so WhatsApp delivers view-once
        // media keys. Caveat: a FRESH pair (QR/code) is rejected under
        // an Android identity, so if a session ever needs re-pairing,
        // temporarily revert to `browser: Browsers.macOS('Chrome')`.
        // The bot's sessions are Mega secrets (already registered), so
        // pairing is not used in production.
        browser: ['Android', 'Chrome', '11'],
        androidLogin: true,
        keepAliveIntervalMs: 15000,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        markOnlineOnConnect: false,
        syncFullHistory: true,
        ...(NUMBER.startsWith('94') ? { countryCode: 'LK' } : {}),
        auth: {
            creds: state.creds,
            // Baileys' multi-file helper persists keys locally. Mirror every key
            // mutation to MongoDB as well; creds.update alone is NOT sufficient.
            keys: makeCacheableSignalKeyStore({
                get: (...args) => state.keys.get(...args),
                set: async data => {
                    await state.keys.set(data);
                    debouncedSave();
                },
            }, logger),
        },
    });

    ACTIVE_SOCKET = sock;
    sock.mediaCache = mediaCache;
    sock.public = BOT_MODE !== 'self';

    // NOTE: sock.sendPresenceUpdate is left as the library's own — the
    // SHAVIYA always-offline plugin (plugins/alwaysoffline.js) calls it
    // directly to re-assert 'unavailable'. Do NOT neutralise it here:
    // the presence-silence attempt (da63735) did exactly that, and with
    // no re-assert the library's bare presence node on a push-name
    // change (no type = 'available') was never corrected, so the
    // account stayed Online.

    // Keep a live PN/LID contact cache for status audience construction.
    const statusContacts = new Map();
    sock.contacts = statusContacts;
    const addStatusContacts = (items = []) => {
        for (const contact of items || []) {
            const candidates = [
                contact?.lid,
                contact?.id,
                contact?.jid,
                contact?.phoneNumber,
                contact?.pn,
                contact?.remoteJidAlt,
                contact?.senderPn
            ].filter(value => typeof value === 'string').map(value =>
                value.trim().replace(/:[0-9]+(?=@)/, '')
            );
            const lid = candidates.find(value => value.endsWith('@lid'));
            const pn = candidates.find(value => value.endsWith('@s.whatsapp.net'));
            for (const jid of new Set(candidates.filter(value =>
                value.endsWith('@lid') || value.endsWith('@s.whatsapp.net')
            ))) {
                statusContacts.set(jid, {
                    ...contact,
                    id: jid,
                    lid: lid || contact?.lid,
                    phoneNumber: pn || contact?.phoneNumber
                });
            }
        }
    };
    const addStatusChats = (chats = []) => {
        addStatusContacts(chats);
    };
    sock.ev.on('contacts.upsert', addStatusContacts);
    sock.ev.on('contacts.update', addStatusContacts);
    sock.ev.on('chats.upsert', addStatusChats);
    sock.ev.on('chats.update', addStatusChats);
    sock.ev.on('messaging-history.set', ({ contacts = [], chats = [] } = {}) => {
        addStatusContacts(contacts);
        addStatusChats(chats);
    });

    // If there is no session, the pair code for the config.js number is shown in the logs
    if (!sock.authState.creds.registered && !pairRequested) {
        pairRequested = true;
        if (process.env.GITHUB_ACTIONS) {
            console.log('🔐 GitHub Actions: pairing code output is disabled. Add SESSION_ID as a repository secret or provide auth_baileys/creds.json in a private runtime.');
            // W8: an unregistered session in GitHub Actions can never pair —
            // nobody can scan a QR code here — so Baileys would loop forever
            // on QR refs (408 "QR refs attempts ended" → reconnect → 408 …)
            // with no cap on attempts. Fail fast as terminal instead, so the
            // supervisor marks this slot logged-out/invalid and stops it.
            console.log('⛔ No registered session for this slot in GitHub Actions — exiting (terminal). Re-pair and set SESSION_ID as a secret.');
            process.exit(78);
        } else {
            pairAttempts++;
            await sleep(3000);
            try {
                const customPairingCode = String(process.env.PAIRING_CODE || '').trim();
                if (customPairingCode && customPairingCode.length !== 8) {
                    throw new Error('PAIRING_CODE must be exactly 8 characters.');
                }
                const code = customPairingCode
                    ? await sock.requestPairingCode(NUMBER, customPairingCode)
                    : await sock.requestPairingCode(NUMBER);
                const pretty = code?.match(/.{1,4}/g)?.join('-') || code;
                console.log('\n🔑 PAIRING CODE: ' + pretty);
                console.log('→ WhatsApp → Linked Devices → Link with phone number instead\n');
            } catch (e) {
                pairRequested = false;
                console.log('Pairing code error:', e.message);
            }
        }
    }

    sock.ev.on('creds.update', async () => {
        try { await saveCreds(); } catch (e) { console.log('Credentials write error:', e.message); }
        debouncedSave();
    });

    // Deduplicate event replays and never await slow plugins / media APIs
    // inside Baileys' messages.upsert event. One slow command must not block
    // other commands or numeric replies arriving on the same socket.
    const recentlyDispatched = new Map();
    const antiDeletePlugin = PLUGIN_MAP.get('antidelete');
    sock.ev.on('messages.update', (updates = []) => {
        if (antiDeletePlugin?.onDelete) {
            void antiDeletePlugin.onDelete(sock, updates);
        }
    });

    sock.ev.on('messages.upsert', ({ messages }) => {
        for (const m of messages || []) {
            if (!m?.message) {
                continue;
            }
            // Direct conversations are another reliable source of recipient
            // JIDs, even when the contacts sync event is absent.
            addStatusContacts([{ id: m.key?.remoteJid, remoteJidAlt: m.key?.remoteJidAlt, participant: m.key?.participant, participantAlt: m.key?.participantAlt, senderPn: m.key?.senderPn }]);
            if (m.key?.remoteJid === 'status@broadcast') {
                cacheStatus(m);
                continue;
            }
            cacheMessage(m);
            const antiDeletePlugin = PLUGIN_MAP.get('antidelete');
            if (antiDeletePlugin?.cacheMessage) {
                void antiDeletePlugin.cacheMessage(sock, m);
            }

            const messageId = m.key?.id;
            if (messageId) {
                if (recentlyDispatched.has(messageId)) continue;
                recentlyDispatched.set(messageId, Date.now());
                if (recentlyDispatched.size > 2000) {
                    const cutoff = Date.now() - 120000;
                    for (const [id, at] of recentlyDispatched) {
                        if (at < cutoff || recentlyDispatched.size > 1500) recentlyDispatched.delete(id);
                        else break;
                    }
                }
            }

            void handleCommand(sock, m).catch(error => {
                console.log('cmd error:', error?.message || error);
            });
        }
    });

    let voipReady = false;
    // C4: retry VoIP setup on a 60 s timer after a failure (previously
    // nothing retried until the next reconnect). Retries stop automatically
    // on reconnect (generation check) or when VoIP succeeds (VOIP set).
    const scheduleVoipRetry = (retrySock, retryGeneration) => {
        if (voipRetryTimer) return;
        voipRetryTimer = setTimeout(() => {
            voipRetryTimer = null;
            if (ACTIVE_SOCKET !== retrySock || retryGeneration !== socketGeneration || VOIP) return;
            console.log(`${SESSION_LABEL} 🔁 Retrying VoIP setup (60s timer)…`);
            voipReady = true;
            voipInitPromise = setupVoip(retrySock).catch((e) => {
                VOIP = null;
                voipReady = false;
                console.log('Voip setup error:', e.message);
                scheduleVoipRetry(retrySock, retryGeneration);
                throw e;
            });
        }, 60000);
    };
    sock.ev.on('connection.update', async ({ connection, lastDisconnect }) => {
        // Ignore late events from a socket replaced during reconnect.
        if (ACTIVE_SOCKET !== sock || generation !== socketGeneration) return;
        if (connection === 'connecting') {
            // Dnuz emits 'connecting' once per socket creation (it never
            // emits isReconnecting / reconnectAttempt / reconnectDelayMs,
            // and it has no internal auto-reconnect). Nothing to do but
            // wait for 'open'; restarts are scheduled in the 'close'
            // handler below via start().
            console.log(`${SESSION_LABEL} 🔌 Connecting to WhatsApp…`);
            return;
        }
        if (connection === 'open') {
            starting = false;
            connectedAt = Date.now();
            if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
            pairRequested = false;
            pairAttempts = 0;
            console.log(`${SESSION_LABEL} ✅ Connected: ${sock.user?.id || 'WhatsApp account'}`);
            OWN_NUMBER = String(sock.user?.id || sock.user?.jid || '').split(':')[0].replace(/[^0-9]/g, '');
            const accountFingerprint = crypto.createHash('sha256')
                .update(String(sock.user?.id || sock.user?.jid || 'unknown-account').split(':')[0])
                .digest('hex').slice(0, 16);
            console.log(`${SESSION_LABEL} BOT_ACCOUNT_FINGERPRINT=${accountFingerprint}`);
            console.log('BOT_STATE=whatsapp_connected');
            // SHAVIYA-XMD always-offline (plugins/alwaysoffline.js):
            // register the per-message 'unavailable' hook synchronously
            // FIRST so no message can slip through before the state read
            // finishes. The state read + initial presence run AFTER VoIP
            // setup (fire-and-forget below) — a slow MongoDB read must
            // never delay VoIP or break the connect flow.
            let offMod = null;
            try {
                offMod = await import(pathToFileURL(path.join(PLUGINS_DIR, 'alwaysoffline.js')).href);
                if (typeof offMod.registerOfflineHook === 'function') {
                    offMod.registerOfflineHook(sock, SESSION_KEY);
                }
            } catch (e) {
                console.log('Always-offline hook failed:', e?.message || e);
            }
            // AntiVV (plugins/antivv.js): register the automatic view-once
            // capture hook on every connect so it survives reconnects.
            // AntiVV is ON by default (no stored setting = enabled); the
            // hook itself checks the stored setting and stays quiet when
            // the owner ran `.antivv off`.
            try {
                const vvMod = await import(pathToFileURL(path.join(PLUGINS_DIR, 'antivv.js')).href);
                if (typeof vvMod.registerAntiVVHook === 'function') {
                    vvMod.registerAntiVVHook(sock);
                }
            } catch (e) {
                console.log('AntiVV hook failed:', e?.message || e);
            }
            // Status auto seen/react (plugins/status.js): the bot's own
            // hook owns these (`.sautoseen` / `.sautoreact`), because the
            // library's socket options are captured once at socket creation
            // and cannot be toggled. Defaults match the old socket options:
            // seen ON, react ON with ❤️. Registered on every connect so it
            // survives reconnects. The library options above stay OFF so
            // statuses are not seen/reacted twice.
            try {
                const stMod = await import(pathToFileURL(path.join(PLUGINS_DIR, 'status.js')).href);
                if (typeof stMod.registerStatusAutoHook === 'function') {
                    stMod.registerStatusAutoHook(sock);
                }
            } catch (e) {
                console.log('Status auto hook failed:', e?.message || e);
            }
            await saveSession();
            // Send the connection card to this connected WhatsApp account's own inbox.
            // Never route this notification to configured owner numbers.
            // The guard is set ONLY on a successful send — a failed send
            // retries after 30s (up to 3 times) and again on reconnect.
            if (!isConnectNoticeSent()) {
                const rawSelfJid = sock.user?.id || sock.user?.jid || '';
                const selfJid = String(rawSelfJid).replace(/:[0-9]+(?=@)/, '');
                if (selfJid && selfJid.includes('@')) {
                    const noticeOpts = { prefix, label: SESSION_LABEL, imageUrl: CONNECT_IMAGE_URL };
                    const sent = await sendConnectNotice(sock, selfJid, noticeOpts).catch(() => false);
                    if (sent) {
                        markConnectNoticeSent();
                        console.log(`${SESSION_LABEL} 📬 Connect notice sent to ${selfJid}`);
                    } else {
                        scheduleConnectRetry(sock, selfJid, noticeOpts);
                    }
                } else {
                    console.log(`${SESSION_LABEL} ⚠️ Own WhatsApp JID unavailable; connect notice skipped.`);
                }
            }
            if (!voipReady) {
                voipReady = true;
                voipInitPromise = setupVoip(sock).catch((e) => {
                    VOIP = null;
                    voipReady = false;
                    console.log('Voip setup error:', e.message);
                    scheduleVoipRetry(sock, generation);
                    throw e;
                });
                try { await voipInitPromise; }
                catch {}
            }
            // C3: state read + initial presence AFTER VoIP setup,
            // fire-and-forget (the hook was already registered above).
            if (offMod && typeof offMod.applySavedOfflineState === 'function') {
                void offMod.applySavedOfflineState(sock, SESSION_KEY).catch((e) => {
                    console.log('Always-offline apply failed:', e?.message || e);
                });
            }
        }

        if (connection === 'close') {
            const closeCode = lastDisconnect?.error?.output?.statusCode ?? lastDisconnect?.error?.statusCode ?? 'unknown';
            const closeReason = String(lastDisconnect?.error?.message || 'socket closed').slice(0, 140);
            const wsCode = lastDisconnect?.error?.data?.wsCode ?? lastDisconnect?.error?.output?.payload?.statusCode ?? 'unknown';
            const wsReason = String(lastDisconnect?.error?.data?.wsReason || lastDisconnect?.error?.output?.payload?.message || '').slice(0, 140);
            console.log(`${SESSION_LABEL} 🔌 Connection closed (code=${closeCode}, wsCode=${wsCode}, reason=${closeReason}, wsReason=${wsReason || 'n/a'})`);
            console.log('BOT_STATE=reconnecting');
            if (connectedAt && Date.now() - connectedAt >= 5 * 60 * 1000) reconnectAttempts = 0;
            connectedAt = 0;
            // Detach and shut down the old VoIP engine so its calls/slots/listeners
            // cannot leak into the next WhatsApp socket after reconnect.
            const staleVoip = VOIP;
            VOIP = null;
            voipInitPromise = null;
            voipReady = false;
            if (voipRetryTimer) { clearTimeout(voipRetryTimer); voipRetryTimer = null; }
            if (staleVoip) {
                try { await staleVoip.end(); }
                catch (error) { console.log('Old VoIP cleanup error:', error?.message || error); }
            }
            for (const [callId, resolve] of waiters) {
                try { resolve(); } catch {}
                waiters.delete(callId);
                endedCalls.add(callId);
            }
            handled.clear();
            accepting.clear();
            const code = lastDisconnect?.error?.output?.statusCode ?? lastDisconnect?.error?.statusCode;
            const conflict = /conflict|stream errored/i.test(closeReason);
            if (code === DisconnectReason.loggedOut && conflict) {
                // A 401 conflict can be caused by another live socket for the
                // same WhatsApp account. Do not destroy MongoDB/local auth data:
                // preserve it for diagnosis and require an explicit fresh link
                // only after the account/session conflict has been resolved.
                console.log(`${SESSION_LABEL} ⛔ AUTH_CONFLICT: WhatsApp rejected this socket with a stream conflict (401). Session credentials were preserved; stop every other runner using this account, then relink this device if WhatsApp shows it as logged out.`);
                process.exit(78);
            }
            if (code === DisconnectReason.loggedOut) {
                console.log(`${SESSION_LABEL} ❌ WhatsApp revoked this linked session (401). Credentials are preserved; automatic reconnect is disabled. Stop duplicate runners and pair a fresh linked-device session before restarting.`);
                process.exit(78);
            }
            if (code === DisconnectReason.connectionReplaced) {
                console.log(`${SESSION_LABEL} ⛔ WhatsApp reports this session is active elsewhere (440 connectionReplaced). Credentials are preserved; stop the other runner/device before restarting.`);
                process.exit(78);
            }
            if (code === DisconnectReason.badSession) {
                // badSession is terminal in Baileys semantics (stale/corrupt
                // auth, never heals by reconnecting) — exit 78 so the
                // supervisor marks this slot logged-out/invalid and stops it.
                console.log(`${SESSION_LABEL} ⛔ Bad session (stale/corrupt auth — terminal). Credentials are preserved; pair a fresh linked-device session before restarting.`);
                process.exit(78);
            }
            // if the code expires before pairing, a new one (max ${MAX_PAIR_CODES} times)
            if (!sock.authState.creds.registered) {
                pairRequested = false;
                if (pairAttempts >= MAX_PAIR_CODES) {
                    // B1: pair-code exhaustion is terminal (a new code can
                    // never be scanned in GitHub Actions) — exit 78 so the
                    // supervisor stops this slot instead of restart-looping.
                    console.log('❌ Pair code expired ' + MAX_PAIR_CODES + ' times. Restart the bot and try again.');
                    process.exit(78);
                }
            }
            starting = false;
            // RECONNECT (Dnuz): the library does NOT auto-reconnect —
            // end() destroys the socket, so a transient close leaves
            // the bot dead unless index.js restarts it. Every
            // non-terminal close below schedules start() on the
            // reconnect-policy backoff (10s base, 180s cap). Creating
            // the new socket here would race nothing: the old socket
            // is already destroyed, and the generation guard above
            // ignores its late events.
            if (!reconnectTimer) {
                reconnectAttempts++;
                const delay = getReconnectDelay(reconnectAttempts, 10000, 180000);
                console.log(`${SESSION_LABEL} 🔁 Reconnect scheduled in ${Math.ceil(delay / 1000)}s (attempt ${reconnectAttempts})`);
                reconnectTimer = setTimeout(() => {
                    reconnectTimer = null;
                    start().catch(e => { starting = false; console.log('Restart error:', e.message); });
                }, delay);
            }
        }
    });
}

// A fatal error must kill the process (C2) so the supervisor restarts it
// visibly instead of the bot silently running dead.
process.on('uncaughtException', (e) => { console.log('Uncaught exception:', e?.message ?? e); process.exit(1); });
process.on('unhandledRejection', (e) => { console.log('Unhandled rejection:', e?.message ?? e); process.exit(1); });

console.log(`🚀 ${config.botName} v${config.version}`);

if (!MONGODB_URI) {
    console.log(config.sessionId
        ? 'ℹ️ No MONGODB_URI - logging in with the config sessionId only.'
        : '⚠️ No MONGODB_URI - the session will not be saved (you will need to pair again after restart). Set mongodbUri in config.js.');
} else {
    try {
        await mongoose.connect(MONGODB_URI, { serverSelectionTimeoutMS: 10000 });
        console.log('✅ MongoDB connected');
    } catch (e) {
        // Do NOT exit here: a wrong MongoDB password used to kill every
        // worker in a crash loop (run #884, bad auth), so no session —
        // not even the secret-slot ones — could ever connect. The code
        // already guards every MongoDB read/write with dbOn() and falls
        // back to local file settings, so the bot runs fine without
        // MongoDB (settings just do not persist to the cloud, and the
        // admin panel / per-session toggles cannot see this session
        // until the password is fixed). Log loudly and carry on.
        console.log('⚠️ MongoDB connect failed (' + e.message + ') — continuing with local file settings only. Fix the MONGODB_URI password to restore cloud settings.');
    }
}

if (NUMBER.length < 8) {
    console.log('❌ Set the number in config.js (with country code, without "+").');
    process.exit(1);
}

// Login order:
//  1) config.js sessionId (if new) → connect with it directly
//  2) session saved in MongoDB
//  3) pair code (in logs)
const wantedSrc = sessionHash(config.sessionId);
const saved = await getSavedSession();
let haveSession = false;

if (config.sessionId && (!saved || saved.src !== wantedSrc)) {
    try {
        await loadSession(config.sessionId);
        CURRENT_SRC = wantedSrc;
        haveSession = true;
    } catch (e) {
        console.log(`${SESSION_LABEL} ❌ Configured session is invalid:`, e.message);
        // Do not silently fall back to a different MongoDB account/session.
        // A bad SESSION_ID secret can never heal by restarting, so exit 78
        // (terminal auth failure): the supervisor stops this session and
        // logs it as logged_out instead of restart-looping it forever.
        // A re-pair / corrected secret is the only remedy.
        process.exit(78);
    }
}
if (!haveSession && saved) {
    haveSession = await restoreSession(saved);
    if (haveSession) CURRENT_SRC = saved.src || '';
}
if (!haveSession) {
    console.log(`${SESSION_LABEL} ❌ No usable auth session found. Refusing to start an unlinked socket.`);
    process.exit(78);
}

await loadSettings();
// Warm the extra-owners cache in the background (non-blocking): the
// owner gate reads it synchronously, and a cold cache would drop an
// extra owner's first commands until the 60s TTL reload fires. If
// MongoDB is down the load fails silently and the configured owner
// still works.
void loadExtraOwners();
await loadPlugins();
// C1: keep-list assertion — the v2 slimming must never silently ship
// without a kept command (a missing plugin file would otherwise only
// surface as a dead command). Exit 1; the supervisor's B2 crash cap
// turns a persistent miss terminal after 5 fast restarts.
const REQUIRED_COMMANDS = ['alive', 'alwaysoffline', 'antidelete', 'check', 'link', 'tourl', 'menu', 'owner', 'pair', 'ping', 'restart', 'gcall'];
const missingCommands = REQUIRED_COMMANDS.filter(c => !PLUGIN_MAP.has(c));
if (missingCommands.length) {
    console.error('❌ FATAL: kept command(s) missing from PLUGIN_MAP: ' + missingCommands.join(', '));
    process.exit(1);
}
startServer();
start().catch((e) => { console.error('❌ Fatal startup error:', e?.message || e); process.exit(1); });
