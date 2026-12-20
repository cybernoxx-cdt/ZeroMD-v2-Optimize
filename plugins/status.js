// Zero MD v2 — Status category plugin (replaces upstatus.js,
// statusmention.js and channelstatus.js — all three are removed).
//
//   .status            — category menu (Button card, 3 replies)
//   .upstatus          — THE upload command: text, photo, video and
//                        voice note ALL in one (HD, no quality drop).
//                        .upstatus <text> [--font NAME] [--bg #hex]
//                        [--color #hex] | reply to a photo/video/
//                        voice note | .upstatus <media-url> [caption]
//                        (the old separate .stext / .simage / .svideo /
//                        .svoice commands were removed 2026-12-18 at
//                        the user's word — one command does it all)
//   .smention @947... <text>
//   .ssticker <type> <args>  — reply to an image/video
//   .sgroup <group-jid-or-name> <text>
//   .sclose <text>     — close-friends-only text status
//   .saudience <list> <text> | save <list> <numbers...> | lists
//   .sautoseen on|off|status   .sautoreact on|off|status [emoji]
//   .sseen / .sreact [emoji]   — reply to a status message
//   .schannel <channel-jid> <text>
//   .schreact <channel-jid> <server-id> [emoji]
//   .schlist <channel-jid> [count]
//
// Every command is ownerOnly. Success = ✅ react only, never a success
// text (menu / usage / list replies are the command's own output, not
// success notices). Every status post does the server-ack wait AND the
// 30s echo check ported from upstatus.js — a clean ack alone is fake
// success (2026-12-17: ack OK, no status anywhere), so a post that
// never echoes back is reported as FAILED, never as uploaded.
//
// WIRING NOTE (index.js, parent's job): the library's socket option
// autoStatus is captured once at socket creation and CANNOT be toggled
// at runtime, so the bot implements auto seen/react itself: index.js
// must call registerStatusAutoHook(sock) once per socket (next to the
// AntiVV hook) AND leave the library's autoStatus socket option FALSE,
// or every status gets seen/reacted twice (once by the library, once
// by this hook). Defaults here match the old socket defaults: seen ON,
// react ON with ❤️.
//
// Library facts verified against installed @dnuzi/baileys 0.2.3 source:
//  - sock.sendStatus(content, { statusJidList, ...options }) is real
//    (socket-builder.js ~127; also re-attached by foundation/ai-rich.js).
//    The previous engine's 3-arg form sendStatus(content, recipientJids, options)
//    does NOT exist — the audience goes in options.statusJidList.
//    options.font / options.backgroundColor flow into generateWAMessage
//    (utils/message-compose.js ~1075-1076); options.textColor is NOT
//    read anywhere — --color is parsed but silently ignored by Dnuz.
//    options.additionalAttributes flow through sendMessage into
//    relayMessage and are spread into the stanza attrs — postStatus
//    uses this to set addressing_mode (2026-12-18 server-400 fix, then
//    server-479 fix: on LID-migrated accounts a LID sender identity +
//    PN participants with no addressing_mode is rejected with ack 400.
//    But 'lid' declared on a PN-ONLY audience is rejected with ack 479:
//    with LID addressing declared, PN participants do not resolve, the
//    fan-out collapses to self-only. Rule: mode must match the audience
//    — 'lid' when the audience has a LID JID, 'pn' when it is PN-only,
//    none on a non-LID account). The owner's LID is resolved via
//    signalRepository.lidMapping.getLIDForPN (cache -> keys store ->
//    live USync) and added to the audience alongside the owner PN,
//    restoring the shape of the old working upstatus: LID-preferred
//    audience + owner PN.
//  - Text-status font values are the WAProto ExtendedTextMessage
//    FontType enum (SYSTEM 0, SYSTEM_TEXT 1, FB_SCRIPT 2, SYSTEM_BOLD 6,
//    MORNINGBREEZE_REGULAR 7, CALISTOGA_REGULAR 8, EXO2_EXTRABOLD 9,
//    COURIERPRIME_BOLD 10) — Dnuz exports no StatusFont, so the map
//    below is defined locally from those verified numbers.
//  - sock.sendStatusMention does NOT exist in Dnuz either. A status
//    mention is a normal status whose content carries
//    contextInfo.mentionedJid (same as the previous engine).
//  - Status STICKERS are NOT supported by Dnuz: no statusStickers
//    content handling exists in message-compose.js, and the
//    locationSticker / linkSticker / channelSticker / musicSticker
//    builders do not exist. .ssticker therefore replies that stickers
//    are unavailable instead of sending a sticker-less status.
//  - Close-friends audience: Dnuz has no options.audience — it is a
//    CONTENT key `statusAudience` ('Close friends' by default), carried
//    into contextInfo.statusAudienceMetadata by
//    prepareModernMessageContent (utils/modern-messages.js).
//  - sock.sendGroupStatus(jid, content) does NOT exist. Dnuz has
//    sock.sendGroupStatusMessage(jid, content, opts), which returns the
//    relayMessage message-ID STRING (not a message object) — the ack
//    waiter takes that string directly.
//  - sock.readStatus([keys]) exists; sock.reactToStatus does NOT —
//    Dnuz names it sock.reactStatus (alias sock.statusReact).
//  - sock.ws DOES exist (socket-core returns it) and emits
//    'CB:ack,class:message' for every ack — the ack waiter listens on
//    it (plus a messages.update ERROR second path, since the library's
//    handleBadAck also emits one for a bad ack). The 400/479 detection
//    is preserved.
//  - Channel: sock.newsletterSendStatus(jid, content, options) (returns
//    the full generated message), sock.newsletterReactStatus(jid,
//    serverId, emoji), sock.newsletterFetchStatus(jid, { count }) —
//    the last returns a RAW IQ binary node, parsed defensively below.
//    The previous engine's names sendNewsletterStatus /
//    sendNewsletterStatusReaction / getNewsletterStatuses do NOT exist.
import mongoose from 'mongoose';
import {
    Button,
    downloadContentFromMessage,
    getBinaryNodeChild,
    getBinaryNodeChildren,
} from '@dnuzi/baileys';
import { getMenuImage } from '../lib/menu-media.js';
import { sendButton } from '../lib/reply.js';
import { prepareButtonImage } from '../lib/dnuz-compat.js';

// Dnuz exports no StatusFont — local map from the WAProto
// ExtendedTextMessage.FontType enum (verified in WAProto/index.js).
const StatusFont = {
    SYSTEM: 0,
    SYSTEM_TEXT: 1,
    FB_SCRIPT: 2,
    SYSTEM_BOLD: 6,
    MORNINGBREEZE_REGULAR: 7,
    CALISTOGA_REGULAR: 8,
    EXO2_EXTRABOLD: 9,
    COURIERPRIME_BOLD: 10,
};

const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
const FOOTER = '▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱';
const SETTINGS_FILE = 'data/status.json';

// ---------------------------------------------------------------- helpers
function clean(value, max = 500) {
    return String(value ?? '')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ').trim().slice(0, max);
}
function cleanNumber(value) {
    const digits = String(value || '').replace(/\D/g, '');
    return digits.length >= 7 && digits.length <= 15 ? digits : null;
}
async function react(sock, jid, m, emoji) {
    try { await sock.sendMessage(jid, { react: { text: emoji, key: m.key } }, {}); } catch {}
}

// --- message unwrapping / quoted media (ported from upstatus.js) -------
function unwrap(message) {
    let current = message || {};
    for (let i = 0; i < 10; i++) {
        const next = current.ephemeralMessage?.message || current.viewOnceMessageV2?.message
            || current.viewOnceMessage?.message || current.documentWithCaptionMessage?.message;
        if (!next) break;
        current = next;
    }
    return current;
}
function getContext(message) {
    const inner = unwrap(message);
    for (const type of ['extendedTextMessage', 'imageMessage', 'videoMessage', 'documentMessage', 'audioMessage']) {
        const context = inner?.[type]?.contextInfo;
        if (context?.quotedMessage) return context;
    }
    return null;
}
function getMedia(message) {
    const inner = unwrap(message);
    if (inner.imageMessage) return { type: 'image', node: inner.imageMessage };
    if (inner.videoMessage) return { type: 'video', node: inner.videoMessage };
    if (inner.audioMessage) return { type: 'audio', node: inner.audioMessage };
    if (inner.documentMessage) {
        const node = inner.documentMessage;
        const mime = String(node.mimetype || '').toLowerCase();
        if (mime.startsWith('image/')) return { type: 'image', downloadType: 'document', node };
        if (mime.startsWith('video/')) return { type: 'video', downloadType: 'document', node };
        return { type: 'document', node };
    }
    return null;
}
async function downloadBuffer(node, type) {
    if (!node?.url && !node?.directPath) throw new Error('No media download path found.');
    const stream = await downloadContentFromMessage(node, type);
    const chunks = []; let total = 0;
    for await (const part of stream) {
        total += part.length;
        if (total > MAX_MEDIA_BYTES) throw new Error('Media file exceeds the 100 MB limit.');
        chunks.push(Buffer.from(part));
    }
    const buffer = Buffer.concat(chunks);
    if (!buffer.length) throw new Error('Media file is empty.');
    return buffer;
}
async function downloadUrlMedia(url) {
    const response = await fetch(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(30000),
        headers: { 'user-agent': 'Zero-MD/1.0' },
    });
    if (!response.ok) throw new Error('Download failed (HTTP ' + response.status + ').');
    const declared = Number(response.headers.get('content-length') || 0);
    if (declared > MAX_MEDIA_BYTES) throw new Error('Media file exceeds the 100 MB limit.');
    const buffer = Buffer.from(await response.arrayBuffer());
    if (!buffer.length) throw new Error('Media file is empty.');
    if (buffer.length > MAX_MEDIA_BYTES) throw new Error('Media file exceeds the 100 MB limit.');
    const mime = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    return { buffer, mime };
}

// --- ack waiter + echo check (ported from upstatus.js) ------------------
export async function waitForStatusEcho(getCachedStatus, messageId, timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            if (getCachedStatus && getCachedStatus(messageId)) return true;
        } catch {}
        await new Promise(r => setTimeout(r, 1000));
    }
    return false;
}
function createAckWaiter(sock) {
    // Dnuz ack model (verified): sock.ws EXISTS (socket-core returns
    // it) and emits 'CB:ack,class:message' for EVERY ack — the library's
    // own messages-recv.js registers the same event and its handleBadAck
    // only ACTS on error acks, but the event itself fires for clean acks
    // too, so this listener sees both. A messages.update ERROR listener
    // is kept as a second path: handleBadAck also emits one for a bad
    // ack (status ERROR, messageStubParameters[0] = the code, e.g.
    // 400/479). Either path delivers; the first one wins.
    const pending = new Map();
    let waiter = null;
    let closed = false;
    let timer = null;
    const cleanup = () => {
        if (closed) return;
        closed = true;
        if (timer) clearTimeout(timer);
        try { sock.ws?.off?.('CB:ack,class:message', onAck); } catch {}
        try { sock.ev?.off?.('messages.update', onUpdate); } catch {}
    };
    const deliver = (id, result) => {
        if (!id) return;
        if (waiter && waiter.id === String(id)) {
            const current = waiter;
            waiter = null;
            cleanup();
            current.resolve(result);
            return;
        }
        pending.set(String(id), result);
        if (pending.size > 100) pending.delete(pending.keys().next().value);
    };
    const onAck = (node) => {
        const attrs = node?.attrs || {};
        if (!attrs.id) return;
        deliver(attrs.id, attrs.error
            ? { ok: false, error: String(attrs.error) }
            : { ok: true });
    };
    const onUpdate = (updates) => {
        for (const update of updates || []) {
            const id = update?.key?.id;
            if (!id) continue;
            const state = update?.update?.status;
            if (state === 'ERROR' || update?.update?.messageStubParameters?.length) {
                const code = update?.update?.messageStubParameters?.[0];
                deliver(id, { ok: false, error: code ? String(code) : 'server-error' });
            }
        }
    };
    sock.ws?.on?.('CB:ack,class:message', onAck);
    sock.ev?.on?.('messages.update', onUpdate);
    return {
        wait: (messageId, timeoutMs = 15000) => {
            const id = String(messageId);
            if (pending.has(id)) {
                const result = pending.get(id);
                pending.delete(id);
                cleanup();
                return Promise.resolve(result);
            }
            return new Promise((resolve) => {
                waiter = { id, resolve };
                timer = setTimeout(() => {
                    waiter = null;
                    cleanup();
                    resolve({ ok: false, error: 'timeout' });
                }, timeoutMs);
            });
        },
        cancel: cleanup,
    };
}

// --- audience resolution (ported from upstatus.js, owner-PN fix) --------
// OWNER NUMBER (2026-12-18): config.number is BOT_NUMBER first — the
// bot's OWN session number, not the owner — so it must never be used as
// the owner. The owner is config.owners[0], then config.number, then the
// hardcoded owner number. Using config.number directly made the
// audience empty (the bot's own number is filtered out as "own") and
// every status failed with "No synced WhatsApp contacts".
export function resolveOwnerNumber(config) {
    const fromOwners = Array.isArray(config?.owners) ? config.owners[0] : null;
    const digits = String(fromOwners || config?.number || '94707085822').replace(/[^0-9]/g, '');
    return digits || '94707085822';
}
// Addressing rule for the status stanza (server 400 + 479, 2026-12-18):
// the declared addressing_mode must match the audience's identity type.
//   LID-migrated account + audience has a LID JID -> 'lid' (the 400 fix)
//   LID-migrated account + PN-only audience        -> 'pn' ('lid' with
//        zero LID participants is the 479: the fan-out collapses)
//   non-LID account                                -> null (no attr)
// Exported for the status-category test.
export function resolveStatusAddressingMode(meLid, viewers) {
    if (!meLid) return null;
    const hasLid = (viewers || []).some(v => typeof v === 'string' && (v.endsWith('@lid') || v.endsWith('@hosted.lid')));
    return hasLid ? 'lid' : 'pn';
}
export function resolveStatusJidList(sock, ownerPn) {
    const sources = [sock.contacts, sock.store?.contacts].filter(Boolean);
    const entries = [];
    for (const source of sources) {
        if (source instanceof Map) entries.push(...source.entries());
        else if (typeof source === 'object') entries.push(...Object.entries(source));
    }
    const ownIds = new Set([
        sock.user?.id,
        sock.user?.lid,
        sock.authState?.creds?.me?.id,
        sock.authState?.creds?.me?.lid,
    ].filter(value => typeof value === 'string').map(value =>
        value.replace(/:[0-9]+(?=@)/, '').split('@')[0]
    ));
    const viewers = new Set();
    const normalize = value => typeof value === 'string'
        ? value.trim().replace(/:[0-9]+(?=@)/, '')
        : '';
    for (const [key, contact] of entries) {
        const candidates = [
            contact?.lid,
            contact?.id,
            contact?.jid,
            key,
            contact?.phoneNumber,
            contact?.pn,
            contact?.remoteJidAlt,
        ].map(normalize).filter(Boolean);
        const jid = candidates.find(value => value.endsWith('@lid'))
            || candidates.find(value => value.endsWith('@s.whatsapp.net'));
        if (!jid) continue;
        if (ownIds.has(jid.split('@')[0])) continue;
        viewers.add(jid);
    }
    // OWNER FIX (2026-12-17): the owner must always see his own status —
    // his LID alone does not resolve back to him server-side, so always
    // include his PN too (the identity his phone actually uses).
    const ownerDigits = String(ownerPn || '').replace(/[^0-9]/g, '');
    if (ownerDigits) {
        const ownerJid = ownerDigits + '@s.whatsapp.net';
        if (!ownIds.has(ownerDigits)) viewers.add(ownerJid);
    }
    return [...viewers];
}

// --- settings (MongoDB Setting model, same pattern as antivv.js) --------
const Setting = mongoose.models.Setting || mongoose.model('Setting', new mongoose.Schema({
    key: { type: String, unique: true },
    value: mongoose.Schema.Types.Mixed,
}, { collection: 'settings', autoIndex: true }));

let settingsCache = { data: {}, checkedAt: 0 };
async function readSettings(force = false) {
    if (!force && Date.now() - settingsCache.checkedAt < 10000) return settingsCache.data;
    let data = {};
    try {
        if (mongoose.connection.readyState === 1) {
            const rows = await Setting.find({ key: /^status:/ }).lean();
            for (const row of rows) data[row.key] = row.value;
        } else {
            const fs = await import('node:fs');
            const path = await import('node:path');
            const file = path.resolve(SETTINGS_FILE);
            if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, 'utf8'));
        }
    } catch (error) {
        console.log('[STATUS] Settings read failed:', error?.message || error);
    }
    settingsCache = { data, checkedAt: Date.now() };
    return data;
}
async function writeSetting(key, value) {
    try {
        if (mongoose.connection.readyState === 1) {
            await Setting.findOneAndUpdate(
                { key },
                { $set: { value } },
                { upsert: true, new: true },
            );
        } else {
            const fs = await import('node:fs');
            const path = await import('node:path');
            const file = path.resolve(SETTINGS_FILE);
            fs.mkdirSync(path.dirname(file), { recursive: true });
            let data = {};
            if (fs.existsSync(file)) {
                try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
            }
            data[key] = value;
            fs.writeFileSync(file, JSON.stringify(data, null, 2));
        }
    } catch (error) {
        console.log('[STATUS] Settings write failed:', error?.message || error);
        throw error;
    }
    settingsCache = { data: { ...settingsCache.data, [key]: value }, checkedAt: Date.now() };
}

// --- shared post flow: USync pre-flight + ack + echo + ✅ ---------------
async function postStatus(ctx, payload, options = {}, viewersOverride) {
    const { sock, jid, m, config, getCachedStatus } = ctx;
    let viewers = viewersOverride ?? resolveStatusJidList(sock, resolveOwnerNumber(config));
    if (!viewers.length) {
        // NEVER fail with "no contacts": the owner can always see his own
        // status, so fall back to owner-only rather than erroring out.
        const ownerJid = resolveOwnerNumber(config) + '@s.whatsapp.net';
        console.log('[STATUS] Audience empty (no synced contacts) — falling back to owner-only:', ownerJid);
        viewers = [ownerJid];
    }
    let deviceCount = -1;
    try {
        const devices = await sock.getUSyncDevices(viewers, true, false);
        deviceCount = Array.isArray(devices) ? devices.length : 0;
    } catch (e) {
        console.log('[STATUS] USync pre-flight failed (proceeding, ack will decide):', e?.message || e);
    }
    if (deviceCount === 0) {
        throw new Error('No devices found for your contacts (USync returned none). WhatsApp would reject the status (479). Let contacts finish syncing, then retry.');
    }
    // 479 FIX (2026-12-18): the 400 fix set addressing_mode 'lid' on a
    // PN-only audience, and the server then 479s — with LID addressing
    // declared, PN participants do not resolve, the fan-out collapses
    // to self-only, and the server rejects the stanza (the exact
    // condition the old upstatus USync comment warned about). The old
    // working upstatus had LID JIDs in the audience (synced contacts,
    // LID-preferred) + owner PN. So: resolve the owner's LID and put
    // it in the audience alongside the owner PN. The USync pre-flight
    // above already seeded the LID mapping store (getUSyncDevices
    // stores LID<->PN mappings for every queried user), so
    // getLIDForPN usually hits the store; on a miss it does a live
    // USync lookup itself. If it cannot be resolved, the audience
    // stays PN-only and the addressing rule below falls back to 'pn'.
    const ownerPnJid = resolveOwnerNumber(config) + '@s.whatsapp.net';
    let ownerLid = null;
    try {
        const rawLid = await sock.signalRepository?.lidMapping?.getLIDForPN?.(ownerPnJid);
        if (typeof rawLid === 'string' && rawLid.trim()) {
            ownerLid = rawLid.trim().replace(/:[0-9]+(?=@)/, '');
        }
    } catch (e) {
        console.log('[STATUS] Owner LID lookup failed (PN-only audience, mode pn):', e?.message || e);
    }
    if (ownerLid && !viewers.includes(ownerLid)) {
        viewers = [ownerLid, ...viewers];
    }
    // ADDRESSING RULE (400 + 479): the declared mode must match the
    // audience's identity type — 'lid' when the audience has a LID
    // JID (the 400 fix), 'pn' when it is PN-only on a LID-migrated
    // account ('lid' with zero LID participants is the 479), no
    // addressing_mode at all on a non-LID account (unchanged).
    const meLid = sock.user?.lid || sock.authState?.creds?.me?.lid;
    const addressingMode = resolveStatusAddressingMode(meLid, viewers);
    const payloadType = payload?.image ? 'image' : payload?.video ? 'video' : payload?.audio ? 'audio' : 'text';
    // Close-friends audience is a CONTENT key on Dnuz, not an option:
    // translate the previous-engine-style options.audience into
    // payload.statusAudience ('Close friends'), carried into
    // contextInfo.statusAudienceMetadata by the library.
    if (options?.audience === 'close_friends' && !payload?.statusAudience) {
        payload = { ...payload, statusAudience: 'Close friends' };
    }
    const { audience: _droppedAudience, ...statusOptions } = options || {};
    const sendOptions = addressingMode
        ? { ...statusOptions, additionalAttributes: { ...(statusOptions.additionalAttributes || {}), addressing_mode: addressingMode } }
        : statusOptions;
    console.log('[STATUS] Posting ' + payloadType + ' status to ' + viewers.length + ' viewer(s): ' + viewers.join(', ')
        + ' | LID viewers: ' + viewers.filter(v => typeof v === 'string' && (v.endsWith('@lid') || v.endsWith('@hosted.lid'))).length
        + ' | ownerLID: ' + (ownerLid || 'unresolved')
        + ' | USync devices: ' + deviceCount
        + ' | addressing_mode: ' + (addressingMode || 'none')
        + ' (' + (!meLid ? 'non-LID account' : addressingMode === 'lid' ? 'LID audience' : 'PN-only audience on LID account') + ')'
        + ' | options: ' + Object.keys(sendOptions).join(','));
    const ackWaiter = createAckWaiter(sock);
    let sent;
    try {
        // Dnuz sendStatus(content, { statusJidList, ...options }) — the
        // Previous-engine 3-arg form (content, viewers, options) does not exist.
        // font/backgroundColor/textColor ride in options (font + bg are
        // honoured by Dnuz, textColor is ignored); addressing_mode rides
        // in options.additionalAttributes.
        sent = await sock.sendStatus(payload, { ...sendOptions, statusJidList: viewers });
    } catch (sendError) {
        ackWaiter.cancel();
        throw sendError;
    }
    if (!sent?.key?.id) {
        ackWaiter.cancel();
        throw new Error('WhatsApp did not return a status message ID; upload cannot be confirmed.');
    }
    const ack = await ackWaiter.wait(sent.key.id, 15000);
    if (!ack.ok) {
        if (String(ack.error) === '400' || String(ack.error) === '479') {
            console.log('[STATUS] Server rejected the status (' + ack.error + '). Audience: ' + viewers.join(', ') + ' | payload: ' + payloadType + ' | options: ' + JSON.stringify(sendOptions) + ' | meLid: ' + (meLid || 'none') + ' | ownerLid: ' + (ownerLid || 'unresolved') + ' | USync devices: ' + deviceCount);
        }
        if (ack.error === 'timeout') throw new Error('WhatsApp did not confirm the status (no server ack within 15s). Not uploaded.');
        throw new Error('WhatsApp rejected the status (server ack error ' + ack.error + '). Not uploaded.');
    }
    // A clean ack only proves the stanza reached the server — wait for
    // the status to echo back via status@broadcast, the only proof it
    // is live (fake success, 2026-12-17).
    const echoed = await waitForStatusEcho(getCachedStatus, sent.key.id, 30000);
    if (!echoed) {
        console.log('[STATUS] Clean ack but the status never echoed back — publication NOT confirmed for', sent.key.id);
        throw new Error('WhatsApp accepted the status but it did not appear back in the feed within 30s — publication not confirmed. Check your Status tab; if it is missing, the audience did not resolve on WhatsApp\u2019s side. Not reported as uploaded.');
    }
    await react(sock, jid, m, '✅');
    return sent;
}
async function failPost(ctx, error) {
    await react(ctx.sock, ctx.jid, ctx.m, '❌');
    return ctx.reply('❌ *Status failed:* ' + String(error?.message || error).slice(0, 240));
}

// --- quoted status key (for .sseen / .sreact) ---------------------------
function quotedStatusKey(m) {
    const context = getContext(m?.message);
    if (!context?.stanzaId) return null;
    const key = {
        remoteJid: 'status@broadcast',
        id: context.stanzaId,
        fromMe: false,
    };
    if (context.participant) key.participant = context.participant;
    return key;
}

// --- auto seen / react (bot-side; see the wiring note at the top) -------
const hookedSockets = new WeakSet();
export async function readAutoSettings(force = false) {
    const data = await readSettings(force);
    const seen = data['status:autoSeen'];
    const reactValue = data['status:autoReact'];
    return {
        // Defaults match the old socket defaults: seen ON, react ON ❤️.
        seen: seen === undefined ? true : seen !== false,
        react: reactValue === undefined ? '❤️' : (reactValue === false ? false : String(reactValue)),
    };
}
export function registerStatusAutoHook(sock) {
    if (!sock || hookedSockets.has(sock)) return;
    hookedSockets.add(sock);
    sock.ev.on('messages.upsert', ({ messages }) => {
        for (const msg of messages || []) {
            if (!msg?.message || msg.key?.fromMe) continue;
            if (msg.key?.remoteJid !== 'status@broadcast') continue;
            void (async () => {
                const { seen, react: emoji } = await readAutoSettings();
                try {
                    if (seen && typeof sock.readStatus === 'function') {
                        await sock.readStatus([msg.key]);
                    }
                } catch (error) {
                    console.log('[STATUS] Auto-seen failed:', error?.message || error);
                }
                try {
                    // Dnuz names it reactStatus (alias statusReact) —
                    // there is no sock.reactToStatus.
                    const reactFn = typeof sock.reactStatus === 'function'
                        ? sock.reactStatus.bind(sock)
                        : (typeof sock.statusReact === 'function' ? sock.statusReact.bind(sock) : null);
                    if (emoji && reactFn) {
                        await reactFn(msg.key, emoji);
                    }
                } catch (error) {
                    console.log('[STATUS] Auto-react failed:', error?.message || error);
                }
            })();
        }
    });
    console.log('[STATUS] Auto seen/react hook registered');
}

// --- Button menus --------------------------------------------------------
async function sendStatusMenu(ctx, which) {
    const { sock, jid, m, prefix } = ctx;
    const p = prefix || '.';
    let body;
    let buttons;
    if (which === 'post') {
        body = '📝 *POST STATUS*\n\nOne command uploads everything — text, photo, video, voice (HD, no quality drop):\n\n'
            + '▫️ ' + p + 'upstatus <text> — styled text status\n'
            + '▫️ ' + p + 'upstatus — reply to a photo / video / voice note\n'
            + '▫️ ' + p + 'upstatus <image-or-video-url> [caption] — post from a link\n'
            + '▫️ ' + p + 'upstatus <text> --font NAME --bg #hex --color #hex\n'
            + '▫️ ' + p + 'smention @947... <text> — mention users';
        buttons = [
            ['📤 Upload Status', p + 'upstatus'],
            ['📣 Mention', p + 'smention'],
            ['👥 Group Status', p + 'sgroup'],
        ];
    } else if (which === 'style') {
        body = '🎨 *STYLE & AUDIENCE*\n\nPick one — or type the command directly:\n\n'
            + '▫️ ' + p + 'ssticker <type> <args> — sticker on a replied photo/video\n'
            + '▫️ ' + p + 'sclose <text> — close friends only\n'
            + '▫️ ' + p + 'sgroup <group> <text> — group status\n'
            + '▫️ ' + p + 'saudience <list> <text> — your custom list';
        buttons = [
            ['✨ Stickers', p + 'ssticker'],
            ['💜 Close Friends', p + 'sclose'],
            ['👥 Group Status', p + 'sgroup'],
        ];
    } else if (which === 'auto') {
        body = '⚙️ *AUTO & CHANNEL*\n\nPick one — or type the command directly:\n\n'
            + '▫️ ' + p + 'sautoseen on|off — auto-mark statuses seen\n'
            + '▫️ ' + p + 'sautoreact on|off [emoji] — auto-react to statuses\n'
            + '▫️ ' + p + 'schannel <channel-jid> <text> — channel status\n'
            + '▫️ ' + p + 'sseen / ' + p + 'sreact — reply to a status to mark/react\n'
            + '▫️ ' + p + 'schlist <channel-jid> — recent channel statuses';
        buttons = [
            ['👁️ Auto Seen', p + 'sautoseen'],
            ['❤️ Auto React', p + 'sautoreact'],
            ['📢 Channel', p + 'schannel'],
        ];
    } else {
        body = '📱 *STATUS*\n\nPost, style and manage WhatsApp statuses.\n\n'
            + '▫️ Post a status — text, photo, video, voice, mention\n'
            + '▫️ Style & audience — stickers, close friends, group, custom lists\n'
            + '▫️ Auto & channel — auto seen/react, channel statuses';
        buttons = [
            ['📝 Post Status', p + 'status post'],
            ['🎨 Style & Audience', p + 'status style'],
            ['⚙️ Auto & Channel', p + 'status auto'],
        ];
    }
    try {
        const image = await getMenuImage();
        const headerImage = await prepareButtonImage(sock, image);
        const btn = new Button(sock)
            .setBody(body)
            .setFooter(FOOTER)
            .setImage(headerImage.url, headerImage);
        for (const [label, id] of buttons) btn.reply(label, id);
        await sendButton(btn, jid, m);
    } catch (error) {
        console.log('[STATUS] Menu button failed, falling back to text:', error?.message || error);
        const lines = buttons.map(([label, id]) => label + ' — ' + id).join('\n');
        await ctx.reply(body + '\n\n' + lines);
    }
}

// --- quoted / URL media of ANY type, for .upstatus -----------------------
// Accepts image, video or audio (quoted or from a URL) and returns
// { buffer, mime, type, caption }. HD: the buffer goes straight to
// sendStatus — no re-encode, no resize, no quality drop.
async function quotedOrUrlAnyMedia(ctx) {
    const { m, args = [] } = ctx;
    const context = getContext(m?.message);
    const media = context?.quotedMessage ? getMedia(context.quotedMessage) : null;
    if (media) {
        if (media.type === 'document') throw new Error('Documents cannot be posted as a status — reply to a photo, video or voice note instead.');
        const buffer = await downloadBuffer(media.node, media.downloadType || media.type);
        const mime = String(media.node.mimetype || (media.type === 'image' ? 'image/jpeg' : media.type === 'video' ? 'video/mp4' : 'audio/ogg; codecs=opus'));
        return { buffer, mime, type: media.type, caption: clean(args.join(' '), 500) };
    }
    const url = String(args[0] || '').trim();
    if (/^https?:\/\//i.test(url)) {
        const { buffer, mime } = await downloadUrlMedia(url);
        const type = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : null;
        if (!type) throw new Error('That URL is not an image, video or audio file (' + (mime || 'unknown type') + ').');
        return { buffer, mime: mime || (type === 'image' ? 'image/jpeg' : type === 'video' ? 'video/mp4' : 'audio/ogg; codecs=opus'), type, caption: clean(args.slice(1).join(' '), 500) };
    }
    return null;
}

// --- font / colour flags for .upstatus text ---------------------------------
const FONT_NAMES = {
    system: StatusFont.SYSTEM,
    system_text: StatusFont.SYSTEM_TEXT,
    systemtext: StatusFont.SYSTEM_TEXT,
    fb_script: StatusFont.FB_SCRIPT,
    fbscript: StatusFont.FB_SCRIPT,
    script: StatusFont.FB_SCRIPT,
    system_bold: StatusFont.SYSTEM_BOLD,
    bold: StatusFont.SYSTEM_BOLD,
    morningbreeze: StatusFont.MORNINGBREEZE_REGULAR,
    morningbreeze_regular: StatusFont.MORNINGBREEZE_REGULAR,
    calistoga: StatusFont.CALISTOGA_REGULAR,
    exo2: StatusFont.EXO2_EXTRABOLD,
    exo2_extrabold: StatusFont.EXO2_EXTRABOLD,
    courierprime: StatusFont.COURIERPRIME_BOLD,
    courierprime_bold: StatusFont.COURIERPRIME_BOLD,
    courier: StatusFont.COURIERPRIME_BOLD,
};
function parseTextFlags(args) {
    const words = [...(args || [])];
    const options = {};
    const textWords = [];
    for (let i = 0; i < words.length; i++) {
        const word = words[i];
        if (word === '--font' && words[i + 1]) {
            const key = String(words[++i]).toLowerCase().replace(/-/g, '_');
            const value = FONT_NAMES[key];
            if (value === undefined) throw new Error('Unknown font "' + words[i] + '". Fonts: system, system_text, fb_script, system_bold, morningbreeze, calistoga, exo2, courierprime.');
            options.font = value;
        } else if ((word === '--bg' || word === '--color') && words[i + 1]) {
            const hex = String(words[++i]);
            if (!/^#?([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(hex)) {
                throw new Error('Bad colour "' + hex + '". Use #RRGGBB, e.g. #1a2b3c.');
            }
            const value = hex.startsWith('#') ? hex : '#' + hex;
            if (word === '--bg') options.backgroundColor = value;
            else options.textColor = value;
        } else {
            textWords.push(word);
        }
    }
    return { text: clean(textWords.join(' '), 500), options };
}

// --- channel JID validation (ported from channelstatus.js) ---------------
const isNewsletterJid = (value) => typeof value === 'string' && value.endsWith('@newsletter');

// =========================================================================
// Commands
// =========================================================================
const statusCommand = {
    name: 'status',
    aliases: ['statusmenu'],
    desc: 'Status menu — post, style and manage WhatsApp statuses',
    category: 'status',
    ownerOnly: true,
    reactEmojis: ['📱', '✨'],
    async run(ctx) {
        const sub = String(ctx.args?.[0] || '').toLowerCase();
        if (sub === 'post' || sub === 'style' || sub === 'auto') return sendStatusMenu(ctx, sub);
        return sendStatusMenu(ctx, null);
    },
};

const upstatusCommand = {
    name: 'upstatus',
    aliases: ['statusupload'],
    desc: 'Post a status — text, photo, video or voice note, all in one (.upstatus <text> | reply to media | .upstatus <media-url> [caption])',
    category: 'status',
    ownerOnly: true,
    reactEmojis: ['📤', '✨'],
    async run(ctx) {
        const p = ctx.prefix || '.';
        const usage = '📤 *UPLOAD STATUS*\n\nOne command — text, photo, video or voice note (HD, no quality drop):\n\n'
            + p + 'upstatus <text> — styled text status\n'
            + p + 'upstatus <text> --font NAME --bg #hex --color #hex\n'
            + p + 'upstatus — reply to a photo / video / voice note (caption optional)\n'
            + p + 'upstatus <image-or-video-or-audio-url> [caption]\n\n'
            + 'Fonts: system, system_text, fb_script, system_bold, morningbreeze, calistoga, exo2, courierprime\n'
            + 'Example: ' + p + 'upstatus Good morning! --font system_bold --bg #1a2b3c';
        // 1) Quoted media or a media URL wins over plain text.
        let media;
        try {
            media = await quotedOrUrlAnyMedia(ctx);
        } catch (error) {
            return ctx.reply('❌ ' + String(error?.message || error).slice(0, 240));
        }
        if (media) {
            try {
                // HD: the downloaded buffer goes straight to sendStatus —
                // no re-encode, no resize, no quality drop.
                const payload = media.type === 'image'
                    ? { image: media.buffer, mimetype: media.mime, ...(media.caption ? { caption: media.caption } : {}) }
                    : media.type === 'video'
                        ? { video: media.buffer, mimetype: media.mime, gifPlayback: false, ...(media.caption ? { caption: media.caption } : {}) }
                        : { audio: media.buffer, mimetype: media.mime, ptt: true };
                await postStatus(ctx, payload);
            } catch (error) {
                return failPost(ctx, error);
            }
            return;
        }
        // 2) Plain text (with optional --font / --bg / --color flags).
        let parsed;
        try {
            parsed = parseTextFlags(ctx.args);
        } catch (error) {
            return ctx.reply('❌ ' + error.message);
        }
        if (!parsed.text) return ctx.reply(usage);
        try {
            await postStatus(ctx, { text: parsed.text }, parsed.options);
        } catch (error) {
            return failPost(ctx, error);
        }
    },
};

const smentionCommand = {
    name: 'smention',
    aliases: ['statusmention'],
    desc: 'Post a status mentioning users (.smention @947... <text>)',
    category: 'status',
    ownerOnly: true,
    reactEmojis: ['📣', '✨'],
    async run(ctx) {
        const raw = String(ctx.text || '').trim();
        const numbers = [...new Set([...raw.matchAll(/@?(\d{7,15})/g)].map(match => cleanNumber(match[1])).filter(Boolean))];
        const jids = numbers.map(number => number + '@s.whatsapp.net');
        const body = clean(raw.replace(/@?\d{7,15}/g, ' ').replace(/\s+/g, ' ').trim(), 500);
        if (!jids.length || !body) {
            return ctx.reply('📣 *STATUS MENTION*\n\nUsage: ' + (ctx.prefix || '.') + 'smention @94771234567 <text>\nExample: ' + (ctx.prefix || '.') + 'smention @94771234567 Good morning!');
        }
        try {
            // No sock.sendStatusMention exists in Dnuz — a status
            // mention is a normal status whose content carries
            // contextInfo.mentionedJid. The mentioned users are added to
            // the audience so the mention reaches them.
            const viewers = resolveStatusJidList(ctx.sock, resolveOwnerNumber(ctx.config));
            for (const jid of jids) if (!viewers.includes(jid)) viewers.push(jid);
            await postStatus(ctx, { text: body, contextInfo: { mentionedJid: jids } }, {}, viewers);
        } catch (error) {
            return failPost(ctx, error);
        }
    },
};

const sstickerCommand = {
    name: 'ssticker',
    aliases: ['statussticker'],
    desc: 'Add a sticker to a status photo/video (.ssticker location|link|channel|music ...)',
    category: 'status',
    ownerOnly: true,
    reactEmojis: ['✨', '📍'],
    async run(ctx) {
        const p = ctx.prefix || '.';
        const usage = '✨ *STATUS STICKER*\n\nReply to a photo or video with:\n'
            + p + 'ssticker location <lat> <lng> <name>\n'
            + p + 'ssticker link <url> [title]\n'
            + p + 'ssticker channel <channel-jid> [name]\n'
            + p + 'ssticker music <song-id-or-title> [author]\n\n'
            + 'Music needs a real Meta catalog song ID for artwork — a plain title is used as a best-effort song ID and may render without artwork.';
        // Dnuz 0.2.3 has NO statusStickers support (no statusStickers
        // content handling in message-compose.js, no location/link/
        // channel/music sticker builders) — the sticker cannot be
        // attached, so the command reports that instead of posting a
        // sticker-less status. Command name/aliases/usage preserved.
        return ctx.reply('❌ *Status stickers are not supported on this library (Dnuz Baileys 0.2.3 has no statusStickers API).*\n\n' + usage);
    },
};

const sgroupCommand = {
    name: 'sgroup',
    aliases: ['groupstatus', 'statusgroup'],
    desc: 'Post a status to a group (.sgroup <group-jid-or-name> <text>)',
    category: 'status',
    ownerOnly: true,
    reactEmojis: ['👥', '✨'],
    async run(ctx) {
        const p = ctx.prefix || '.';
        const target = String(ctx.args?.[0] || '').trim();
        const text = clean(ctx.args.slice(1).join(' '), 500);
        if (!target || !text) {
            return ctx.reply('👥 *GROUP STATUS*\n\nUsage: ' + p + 'sgroup <group-jid-or-name> <text>\nExample: ' + p + 'sgroup 1203630xxxxxxxxx@g.us Hello group!\nExample: ' + p + 'sgroup Family Hello everyone!');
        }
        let groupJid = null;
        try {
            if (target.endsWith('@g.us')) {
                groupJid = target;
            } else if (typeof ctx.sock.groupFetchAllParticipating === 'function') {
                const groups = await ctx.sock.groupFetchAllParticipating();
                const needle = target.toLowerCase();
                const matches = Object.values(groups || {}).filter(g =>
                    String(g?.subject || '').toLowerCase().includes(needle));
                if (!matches.length) return ctx.reply('❌ No group found matching "' + target + '". Give the full group JID or part of the group name.');
                if (matches.length > 1) {
                    const list = matches.slice(0, 10).map(g => '• ' + g.subject + '\n  ' + g.id).join('\n');
                    return ctx.reply('👥 Several groups match "' + target + '":\n\n' + list + '\n\nReply with the exact group JID:\n' + p + 'sgroup <group-jid> <text>');
                }
                groupJid = matches[0].id;
            } else {
                return ctx.reply('❌ Group lookup is not available on this connection. Give the full group JID.');
            }
            // Group statuses are group messages (not status@broadcast), so
            // there is no echo to wait for — the server ack is the check.
            // Dnuz sendGroupStatusMessage returns the relayMessage
            // message-ID STRING (not a message object) — the ack waiter
            // takes that string directly.
            const ackWaiter = createAckWaiter(ctx.sock);
            let sentId;
            try {
                sentId = await ctx.sock.sendGroupStatusMessage(groupJid, { text });
            } catch (sendError) {
                ackWaiter.cancel();
                throw sendError;
            }
            if (sentId) {
                const ack = await ackWaiter.wait(String(sentId), 15000);
                if (!ack.ok) throw new Error(ack.error === 'timeout'
                    ? 'WhatsApp did not confirm the group status (no server ack within 15s). Not posted.'
                    : 'WhatsApp rejected the group status (server ack error ' + ack.error + '). Not posted.');
            }
            await react(ctx.sock, ctx.jid, ctx.m, '✅');
        } catch (error) {
            return failPost(ctx, error);
        }
    },
};

const scloseCommand = {
    name: 'sclose',
    aliases: ['closestatus', 'closefriends'],
    desc: 'Post a close-friends-only text status (.sclose <text>)',
    category: 'status',
    ownerOnly: true,
    reactEmojis: ['💜', '✨'],
    async run(ctx) {
        const text = clean(ctx.text || '', 500);
        if (!text) {
            return ctx.reply('💜 *CLOSE FRIENDS STATUS*\n\nUsage: ' + (ctx.prefix || '.') + 'sclose <text>\nOnly your close friends list will see this status.');
        }
        try {
            await postStatus(ctx, { text }, { audience: 'close_friends' });
        } catch (error) {
            return failPost(ctx, error);
        }
    },
};

const saudienceCommand = {
    name: 'saudience',
    aliases: ['statusaudience'],
    desc: 'Post a status to a custom audience list (.saudience <list> <text> | save <list> <numbers...> | lists)',
    category: 'status',
    ownerOnly: true,
    reactEmojis: ['👥', '✨'],
    async run(ctx) {
        const p = ctx.prefix || '.';
        const sub = String(ctx.args?.[0] || '').toLowerCase();
        const usage = '👥 *CUSTOM AUDIENCE*\n\n'
            + p + 'saudience save <list-name> <number> <number> ... — save a list\n'
            + p + 'saudience lists — show your saved lists\n'
            + p + 'saudience <list-name> <text> — post a status to that list\n\n'
            + 'Example: ' + p + 'saudience save family 94771234567 94770000000\n'
            + 'Example: ' + p + 'saudience family Good morning!';
        if (sub === 'lists') {
            const data = await readSettings(true);
            const lists = Object.keys(data)
                .filter(key => key.startsWith('status:audience:'))
                .map(key => key.slice('status:audience:'.length));
            if (!lists.length) return ctx.reply('👥 No custom audience lists saved yet.\n\n' + usage);
            const lines = [];
            for (const name of lists) {
                const numbers = data['status:audience:' + name];
                lines.push('• *' + name + '* — ' + (Array.isArray(numbers) ? numbers.length : 0) + ' number(s)');
            }
            return ctx.reply('👥 *CUSTOM AUDIENCE LISTS*\n\n' + lines.join('\n') + '\n\nPost with: ' + p + 'saudience <list-name> <text>');
        }
        if (sub === 'save') {
            const name = clean(ctx.args[1] || '', 40).toLowerCase().replace(/[^a-z0-9_-]/g, '');
            const numbers = [...new Set((ctx.args.slice(2) || []).map(cleanNumber).filter(Boolean))];
            if (!name || !numbers.length) return ctx.reply('❌ Usage: ' + p + 'saudience save <list-name> <number> <number> ...\nExample: ' + p + 'saudience save family 94771234567 94770000000');
            await writeSetting('status:audience:' + name, numbers);
            return ctx.reply('👥 *Audience list saved:* ' + name + '\n' + numbers.length + ' number(s): ' + numbers.map(n => '+' + n).join(', '));
        }
        // Post to a list: .saudience <list-name> <text>
        const name = clean(ctx.args?.[0] || '', 40).toLowerCase().replace(/[^a-z0-9_-]/g, '');
        const text = clean(ctx.args.slice(1).join(' '), 500);
        if (!name || !text) return ctx.reply(usage);
        const data = await readSettings();
        const numbers = data['status:audience:' + name];
        if (!Array.isArray(numbers) || !numbers.length) {
            return ctx.reply('❌ No audience list named "' + name + '".\n\n' + usage);
        }
        try {
            const viewers = numbers.map(n => n + '@s.whatsapp.net');
            await postStatus(ctx, { text }, {}, viewers);
        } catch (error) {
            return failPost(ctx, error);
        }
    },
};

const sautoseenCommand = {
    name: 'sautoseen',
    aliases: ['statusautoseen', 'autoseen'],
    desc: 'Auto-mark incoming statuses as seen (.sautoseen on|off|status)',
    category: 'status',
    ownerOnly: true,
    reactEmojis: ['👁️', '✨'],
    async run(ctx) {
        const action = String(ctx.args?.[0] || 'status').toLowerCase();
        if (action === 'on' || action === 'off') {
            await writeSetting('status:autoSeen', action === 'on');
            if (action === 'on') registerStatusAutoHook(ctx.sock);
            return ctx.reply('👁️ *Auto Seen:* ' + (action === 'on' ? 'ON ✅' : 'OFF ❌')
                + '\nIncoming statuses will ' + (action === 'on' ? '' : 'no longer ') + 'be marked as seen automatically.');
        }
        if (action === 'status') {
            const { seen } = await readAutoSettings(true);
            return ctx.reply('👁️ *Auto Seen:* ' + (seen ? 'ON ✅' : 'OFF ❌')
                + '\n\nUsage: ' + (ctx.prefix || '.') + 'sautoseen on|off');
        }
        return ctx.reply('Usage: ' + (ctx.prefix || '.') + 'sautoseen on|off|status');
    },
};

const sautoreactCommand = {
    name: 'sautoreact',
    aliases: ['statusautoreact', 'autoreact'],
    desc: 'Auto-react to incoming statuses (.sautoreact on|off|status [emoji])',
    category: 'status',
    ownerOnly: true,
    reactEmojis: ['❤️', '✨'],
    async run(ctx) {
        const action = String(ctx.args?.[0] || 'status').toLowerCase();
        const emoji = String(ctx.args?.[1] || '').trim();
        if (action === 'on') {
            await writeSetting('status:autoReact', emoji || '❤️');
            registerStatusAutoHook(ctx.sock);
            return ctx.reply('❤️ *Auto React:* ON ✅' + (emoji ? '\nEmoji: ' + emoji : ' (❤️)')
                + '\nIncoming statuses will be reacted to automatically.');
        }
        if (action === 'off') {
            await writeSetting('status:autoReact', false);
            return ctx.reply('❤️ *Auto React:* OFF ❌');
        }
        if (action === 'status') {
            const { react: current } = await readAutoSettings(true);
            return ctx.reply('❤️ *Auto React:* ' + (current ? 'ON ✅ (' + current + ')' : 'OFF ❌')
                + '\n\nUsage: ' + (ctx.prefix || '.') + 'sautoreact on|off|status [emoji]');
        }
        return ctx.reply('Usage: ' + (ctx.prefix || '.') + 'sautoreact on|off|status [emoji]');
    },
};

const sseenCommand = {
    name: 'sseen',
    aliases: ['statusseen'],
    desc: 'Mark a replied-to status as seen (.sseen — reply to a status)',
    category: 'status',
    ownerOnly: true,
    noStickerReaction: true,
    async run(ctx) {
        const key = quotedStatusKey(ctx.m);
        if (!key) return; // silent: nothing to read
        try {
            await ctx.sock.readStatus([key]);
            await react(ctx.sock, ctx.jid, ctx.m, '✅');
        } catch {
            return; // silent on failure
        }
    },
};

const sreactCommand = {
    name: 'sreact',
    aliases: ['statusreact'],
    desc: 'React to a replied-to status (.sreact [emoji] — reply to a status)',
    category: 'status',
    ownerOnly: true,
    noStickerReaction: true,
    async run(ctx) {
        const key = quotedStatusKey(ctx.m);
        if (!key) return; // silent: nothing to react to
        const emoji = String(ctx.args?.[0] || '❤️').trim() || '❤️';
        try {
            // Dnuz: reactStatus (alias statusReact) — no reactToStatus.
            const reactFn = typeof ctx.sock.reactStatus === 'function'
                ? ctx.sock.reactStatus.bind(ctx.sock)
                : (typeof ctx.sock.statusReact === 'function' ? ctx.sock.statusReact.bind(ctx.sock) : null);
            if (!reactFn) throw new Error('Status react is not available on this socket.');
            await reactFn(key, emoji);
            await react(ctx.sock, ctx.jid, ctx.m, '✅');
        } catch {
            return; // silent on failure
        }
    },
};

const schannelCommand = {
    name: 'schannel',
    aliases: ['channelstatus', 'chstatus'],
    desc: 'Post a text status to a channel (.schannel <channel-jid> <text>)',
    category: 'status',
    ownerOnly: true,
    reactEmojis: ['📢', '✨'],
    async run(ctx) {
        const p = ctx.prefix || '.';
        const jid = String(ctx.args?.[0] || '').trim();
        const text = clean(ctx.args.slice(1).join(' '), 500);
        if (!isNewsletterJid(jid) || !text) {
            return ctx.reply('📢 *CHANNEL STATUS*\n\nUsage: ' + p + 'schannel <channel-jid> <text>\nExample: ' + p + 'schannel 120363012345678901@newsletter Hello channel!');
        }
        try {
            // Dnuz: newsletterSendStatus(jid, content, options) — returns
            // the full generated message. (The previous engine's sendNewsletterStatus
            // does not exist on Dnuz.)
            await ctx.sock.newsletterSendStatus(jid, { text }, {});
            await react(ctx.sock, ctx.jid, ctx.m, '✅');
        } catch (error) {
            return failPost(ctx, error);
        }
    },
};

const schreactCommand = {
    name: 'schreact',
    aliases: ['chstatusreact', 'chreact'],
    desc: 'React to a channel status (.schreact <channel-jid> <server-id> [emoji])',
    category: 'status',
    ownerOnly: true,
    reactEmojis: ['❤️', '✨'],
    async run(ctx) {
        const p = ctx.prefix || '.';
        const jid = String(ctx.args?.[0] || '').trim();
        const serverId = String(ctx.args?.[1] || '').trim();
        const emoji = String(ctx.args?.[2] || '❤️').trim();
        if (!isNewsletterJid(jid) || !serverId) {
            return ctx.reply('📢 *CHANNEL STATUS REACT*\n\nUsage: ' + p + 'schreact <channel-jid> <server-id> [emoji]');
        }
        try {
            // Dnuz: newsletterReactStatus(jid, serverId, emoji).
            // (The previous engine's sendNewsletterStatusReaction does not exist.)
            await ctx.sock.newsletterReactStatus(jid, serverId, emoji);
            await react(ctx.sock, ctx.jid, ctx.m, '✅');
        } catch (error) {
            return failPost(ctx, error);
        }
    },
};

// --- channel status list parsing (Dnuz returns a raw IQ node) --------
// Dnuz newsletterFetchStatus returns the raw IQ binary node, not a
// { statuses: [] } object. Walk it defensively: find the 'statuses'
// node, then its 'status' children. Each status node carries its server
// id / timestamp in attrs; the message body, when present, is a JSON
// string inside an 'enc' child (best-effort parse only — if it does not
// parse, the entry still lists with its id/time).
function parseNewsletterStatuses(result) {
    const out = [];
    const statusesNode = getBinaryNodeChild(result, 'statuses') || result;
    const nodes = getBinaryNodeChildren(statusesNode, 'status');
    for (const node of nodes) {
        const attrs = node?.attrs || {};
        const entry = {
            serverId: attrs.id || attrs.server_id || attrs.serverId || '',
            t: Number(attrs.t || attrs.timestamp || attrs.time || 0) || null,
            message: '',
            mediaType: attrs.type || attrs.media_type || '',
            viewsCount: attrs.views_count !== undefined ? Number(attrs.views_count) : undefined,
        };
        const enc = getBinaryNodeChild(node, 'enc');
        const raw = enc?.content;
        const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : (typeof raw === 'string' ? raw : '');
        if (text) {
            try {
                const parsed = JSON.parse(text);
                const msg = parsed?.message || parsed;
                entry.message = msg?.conversation || msg?.extendedTextMessage?.text
                    || msg?.imageMessage?.caption || msg?.videoMessage?.caption || '';
                if (!entry.mediaType) {
                    entry.mediaType = msg?.imageMessage ? 'image'
                        : msg?.videoMessage ? 'video'
                        : msg?.audioMessage ? 'audio' : 'text';
                }
            } catch {
                entry.message = text.slice(0, 200);
            }
        }
        out.push(entry);
    }
    return out;
}

const schlistCommand = {
    name: 'schlist',
    aliases: ['channellist', 'chlist'],
    desc: 'List recent channel statuses (.schlist <channel-jid> [count])',
    category: 'status',
    ownerOnly: true,
    reactEmojis: ['📢', '✨'],
    async run(ctx) {
        const p = ctx.prefix || '.';
        const jid = String(ctx.args?.[0] || '').trim();
        const count = Math.min(Math.max(parseInt(ctx.args?.[1] || '5', 10) || 5, 1), 20);
        if (!isNewsletterJid(jid)) {
            return ctx.reply('📢 *CHANNEL STATUS LIST*\n\nUsage: ' + p + 'schlist <channel-jid> [count]\nExample: ' + p + 'schlist 120363012345678901@newsletter 5');
        }
        try {
            // Dnuz: newsletterFetchStatus(jid, { count }) returns a raw
            // IQ node — parsed by parseNewsletterStatuses above.
            // (The previous engine's getNewsletterStatuses does not exist.)
            const result = await ctx.sock.newsletterFetchStatus(jid, { count });
            const list = parseNewsletterStatuses(result);
            if (!list.length) return ctx.reply('📢 No statuses found for this channel.');
            const lines = list.map((entry, index) => {
                const when = entry.t ? new Date(entry.t * 1000).toLocaleString('en-GB', { timeZone: 'Asia/Colombo', dateStyle: 'medium', timeStyle: 'short' }) : '';
                const body = typeof entry.message === 'string' ? entry.message : '';
                const kind = entry.mediaType || 'text';
                return (index + 1) + '. 🆔 ' + (entry.serverId || '?')
                    + (when ? ' — ' + when : '')
                    + '\n   ' + kind + (body ? ': ' + clean(body, 200) : '')
                    + (entry.viewsCount !== undefined && entry.viewsCount !== null ? '\n   👁️ ' + entry.viewsCount + ' views' : '');
            });
            return ctx.reply('📢 *CHANNEL STATUSES* (' + list.length + ')\n\n' + lines.join('\n\n'));
        } catch (error) {
            return ctx.reply('❌ Channel status list failed: ' + String(error?.message || error).slice(0, 200));
        }
    },
};

export default [
    statusCommand,
    upstatusCommand,
    smentionCommand,
    sstickerCommand,
    sgroupCommand,
    scloseCommand,
    saudienceCommand,
    sautoseenCommand,
    sautoreactCommand,
    sseenCommand,
    sreactCommand,
    schannelCommand,
    schreactCommand,
    schlistCommand,
];
