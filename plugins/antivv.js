// AntiVV — AUTOMATIC view-once capture.
// When a view-once message arrives (any chat the bot can read), download
// the media and forward it to the bot session's own connected-number
// inbox — the SAME destination as manual .vv. Nothing is ever forwarded
// to any other chat. Owner-only toggle, DEFAULT OFF.
//   .antivv on | off | status
//   .vv — manual recovery: reply to a view-once message (v2 had no .vv
//   command; this file adds it so the manual flow exists alongside the
//   automatic one).
//
// Recovery uses the library's view-once path first: the arrival cache
// (sock.getViewOnce) and sock.downloadViewOnce, with a direct
// downloadContentFromMessage fallback on the inner media node. Live
// upsert messages still carry their mediaKey; quoted view-once messages
// do NOT (WhatsApp strips it), so .vv reads the original from the bot's
// message cache first.
//
// WIRING NOTE: index.js must call registerAntiVVHook(sock) once per
// socket (next to the alwaysoffline hook in the connection 'open'
// handler) for automatic capture to run. `.antivv on` also registers the
// hook on the current socket as a safety net, exactly like alwaysoffline.
import mongoose from 'mongoose';
import { downloadContentFromMessage } from 'supunfernando-vip-baileys';
import fs from 'node:fs';
import path from 'node:path';
import { unwrapMessage, containsViewOnce } from '../lib/unwrap.js';

const MAX_MEDIA_BYTES = 64 * 1024 * 1024;
const SETTINGS_FILE = path.resolve('data/antivv.json');
const Setting = mongoose.models.Setting || mongoose.model('Setting', new mongoose.Schema({
    key: { type: String, unique: true },
    value: mongoose.Schema.Types.Mixed,
}, { collection: 'settings', autoIndex: true }));

let enabledCache = { value: false, checkedAt: 0 };
const hookedSockets = new WeakSet();

const clean = (value, max = 300) => String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, max);

function jidNumber(jid) {
    return String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

function ownInbox(sock) {
    for (const value of [sock.user?.phoneNumber, sock.user?.id, sock.user?.jid]) {
        const raw = String(value || '').replace(/:\d+(?=@)/, '');
        if (raw.endsWith('@s.whatsapp.net')) return raw;
        const number = jidNumber(raw);
        if (number.length >= 7) return number + '@s.whatsapp.net';
    }
    return '';
}

function senderOf(message, sock) {
    const key = message.key || {};
    if (key.fromMe) return sock.user?.phoneNumber || sock.user?.id || '';
    if (key.remoteJid?.endsWith('@g.us')) {
        return key.participantAlt || key.participant || message.participantPn || message.participant || '';
    }
    return key.remoteJidAlt || key.remoteJid || '';
}

async function readEnabled(force = false) {
    if (!force && Date.now() - enabledCache.checkedAt < 10000) return enabledCache.value;
    try {
        if (mongoose.connection.readyState === 1) {
            const row = await Setting.findOne({ key: 'antivv:enabled' }).lean();
            enabledCache = { value: row ? row.value === true : false, checkedAt: Date.now() };
            return enabledCache.value;
        }
        if (fs.existsSync(SETTINGS_FILE)) {
            const data = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
            enabledCache = { value: data.enabled === true, checkedAt: Date.now() };
            return enabledCache.value;
        }
    } catch (error) {
        console.log('[ANTIVV] Settings read failed:', error?.message || error);
    }
    enabledCache = { value: false, checkedAt: Date.now() };
    return false;
}

async function writeEnabled(value) {
    if (mongoose.connection.readyState === 1) {
        await Setting.findOneAndUpdate(
            { key: 'antivv:enabled' },
            { $set: { value: !!value } },
            { upsert: true, new: true },
        );
    } else {
        fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
        fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ enabled: !!value }, null, 2));
    }
    enabledCache = { value: !!value, checkedAt: Date.now() };
}

function mediaOf(content) {
    for (const type of ['image', 'video', 'audio']) {
        const node = content?.[type + 'Message'];
        if (node) return { type, node };
    }
    return null;
}

// Library view-once cache (supunfernando-vip-baileys): the socket captures
// view-once media as it arrives when the viewOnceCache socket option is
// set (index.js). sock.getViewOnce(messageId) returns the cached entry
// { key, mediaType, mimetype, caption, buffer, capturedAt } or undefined
// (cache disabled, entry expired after ~5 min, or media withheld).
// Returns a { type, node, buffer } triple in the shape forwardViewOnce
// expects, or null when there is no usable cache entry.
function cachedViewOnce(sock, messageId) {
    if (!sock || typeof sock.getViewOnce !== 'function' || !messageId) return null;
    let entry = null;
    try { entry = sock.getViewOnce(messageId); } catch { return null; }
    if (!entry?.buffer?.length) return null;
    const type = entry.mediaType === 'image' || entry.mediaType === 'video' || entry.mediaType === 'audio'
        ? entry.mediaType : null;
    if (!type) return null;
    return {
        type,
        node: { caption: entry.caption || '', mimetype: entry.mimetype || '', gifPlayback: false, ptt: false },
        buffer: Buffer.from(entry.buffer),
    };
}

// Download a view-once message, best path first:
//   1. the library's arrival cache via sock.getViewOnce (no download needed);
//   2. sock.downloadViewOnce(fullMessage, 'buffer') — the library's own
//      path, which re-uploads/requests the media if the key is missing;
//   3. direct downloadContentFromMessage on the inner media node (works
//      only when the node still carries a mediaKey + url/directPath).
// Throws when all paths fail; the caller decides the user-facing result.
async function downloadViewOnceBuffer(sock, message, media) {
    const cached = cachedViewOnce(sock, message?.key?.id);
    if (cached) return cached;
    if (sock && typeof sock.downloadViewOnce === 'function' && message?.message) {
        try {
            const buffer = await sock.downloadViewOnce(message, 'buffer');
            if (buffer?.length) {
                if (Buffer.byteLength(buffer) > MAX_MEDIA_BYTES) throw new Error('Media exceeds the 64 MB AntiVV limit');
                return { type: media.type, node: media.node, buffer: Buffer.from(buffer) };
            }
        } catch (error) {
            console.log('[ANTIVV] downloadViewOnce failed, falling back to direct download:', error?.message || error);
        }
    }
    const buffer = await downloadMedia(media.node, media.type);
    return { type: media.type, node: media.node, buffer };
}

async function downloadMedia(node, type) {
    if (!node?.mediaKey || (typeof node.mediaKey === 'string' && !node.mediaKey.length)) {
        // The server withheld the media (view-once is not delivered to
        // this device class). Log it (rate-limited) instead of failing
        // fully silent, so the run log shows WHY nothing was captured.
        const now = Date.now();
        if (now - (downloadMedia._lastNoKeyLog || 0) > 60000) {
            downloadMedia._lastNoKeyLog = now;
            console.log('[ANTIVV] View-once arrived but the server sent no media key (media withheld for this device class).');
        }
        throw Object.assign(new Error('No media key'), { silent: true });
    }
    if (!node?.url && !node?.directPath) throw new Error('No media download path');
    const stream = await downloadContentFromMessage(node, type);
    const chunks = [];
    let size = 0;
    for await (const chunk of stream) {
        const part = Buffer.from(chunk);
        size += part.length;
        if (size > MAX_MEDIA_BYTES) throw new Error('Media exceeds the 64 MB AntiVV limit');
        chunks.push(part);
    }
    if (!size) throw new Error('Empty media stream');
    return Buffer.concat(chunks, size);
}

export { forwardViewOnce };

async function forwardViewOnce(sock, message, media, buffer) {
    const inbox = ownInbox(sock);
    if (!inbox) return false;
    const senderJid = senderOf(message, sock);
    const chatJid = message.key?.remoteJid || '';
    const isGroup = chatJid.endsWith('@g.us');
    let chatName = isGroup ? chatJid.split('@')[0] : 'Private chat';
    if (isGroup) {
        try { chatName = (await sock.groupMetadata(chatJid)).subject || chatName; } catch {}
    }
    const time = new Date((message.messageTimestamp || Date.now() / 1000) * 1000).toLocaleString('en-GB', {
        timeZone: 'Asia/Colombo', dateStyle: 'medium', timeStyle: 'medium',
    });
    const caption = [
        '👁️ *ANTI VIEW-ONCE — MEDIA CAPTURED*',
        '',
        '👤 *Sender:* ' + clean(message.pushName || jidNumber(senderJid) || 'Unknown', 80),
        '📱 *Number:* ' + (jidNumber(senderJid) ? '+' + jidNumber(senderJid) : 'Unavailable'),
        (isGroup ? '👥 *Group:* ' : '💬 *Chat:* ') + clean(chatName, 120),
        '🕒 *Received:* ' + time,
        media.node.caption ? '📝 *Caption:* ' + clean(media.node.caption, 1000) : '',
        '✦ Zero MD',
    ].filter(Boolean).join('\n');
    if (media.type === 'image') await sock.sendMessage(inbox, { image: buffer, caption });
    else if (media.type === 'video') await sock.sendMessage(inbox, { video: buffer, caption, mimetype: media.node.mimetype || 'video/mp4', gifPlayback: !!media.node.gifPlayback });
    else await sock.sendMessage(inbox, { audio: buffer, mimetype: media.node.mimetype || 'audio/ogg; codecs=opus', ptt: !!media.node.ptt });
    return true;
}

// Automatic capture entry point — call for every incoming message (or
// wire registerAntiVVHook once per socket). Returns true when a
// view-once message was captured and forwarded.
export async function captureViewOnce(sock, message) {
    if (!message?.message || message.key?.remoteJid === 'status@broadcast') return false;
    if (!await readEnabled()) return false;
    if (!containsViewOnce(message.message)) return false;
    const content = unwrapMessage(message.message);
    const media = mediaOf(content);
    if (!media) return false;
    try {
        const recovered = await downloadViewOnceBuffer(sock, message, media);
        const sent = await forwardViewOnce(sock, message, recovered, recovered.buffer);
        if (sent) console.log('[ANTIVV] View-once captured from ' + jidNumber(senderOf(message, sock)));
        return sent;
    } catch (error) {
        if (!error?.silent) console.log('[ANTIVV] Capture failed:', error?.message || error);
        return false;
    }
}

export function registerAntiVVHook(sock) {
    if (!sock || hookedSockets.has(sock)) return;
    hookedSockets.add(sock);
    sock.ev.on('messages.upsert', ({ messages }) => {
        for (const m of messages || []) {
            if (!m?.message || m.key?.fromMe) continue;
            void captureViewOnce(sock, m);
        }
    });
    console.log('[ANTIVV] Hook registered');
}

function quotedViewOnceOf(ctx) {
    const own = unwrapMessage(ctx.m?.message);
    const context = own?.extendedTextMessage?.contextInfo ||
        own?.imageMessage?.contextInfo || own?.videoMessage?.contextInfo ||
        own?.audioMessage?.contextInfo || own?.documentMessage?.contextInfo;
    const quotedId = context?.stanzaId;
    // The cached original still carries the mediaKey; the quoted copy does not.
    const cached = quotedId && typeof ctx.getCachedMessage === 'function'
        ? ctx.getCachedMessage(quotedId) : null;
    const source = cached || { message: context?.quotedMessage, key: { id: quotedId, remoteJid: ctx.jid } };
    if (!source?.message || !containsViewOnce(source.message)) return null;
    return source;
}

const antivvCommand = {
    name: 'antivv',
    aliases: ['antiviewonce', 'avv'],
    desc: 'Automatic view-once capture to your inbox (.antivv on|off|status)',
    category: 'owner',
    ownerOnly: true,
    reactEmojis: ['👁️', '🛡️'],

    async run({ sock, args = [], reply, prefix, state }) {
        const action = String(args[0] || 'status').toLowerCase();
        if (action === 'on') {
            registerAntiVVHook(sock);
            await writeEnabled(true);
            return reply('👁️ *AntiVV enabled*\nView-once photos, videos and voice notes will now be captured automatically and forwarded to this connected account only. Manual ' + prefix + 'vv still works.');
        }
        if (action === 'off') {
            await writeEnabled(false);
            return reply('🔕 *AntiVV disabled.*');
        }
        if (action === 'status') {
            const enabled = await readEnabled(true);
            return reply('👁️ *AntiVV:* ' + (enabled ? 'ON ✅' : 'OFF ❌') +
                '\n📥 Destination: this connected account only\n🎞️ Media limit: 64 MB per item\n\nUsage: ' + prefix + 'antivv on|off');
        }
        return reply('Usage: ' + prefix + 'antivv on|off|status');
    },
};

const vvCommand = {
    name: 'vv',
    aliases: ['viewonce'],
    desc: 'Recover a replied view-once message to your inbox (.vv)',
    category: 'owner',
    ownerOnly: true,
    reactEmojis: ['👁️', '✨'],
    // Emoji reply ONLY: no text message ever leaves this command — the
    // result is a single react on the invoking message (👁️ = recovered
    // to your inbox, ❌ = could not recover). The dispatcher must not
    // add a second (random-pool) react on top of it.
    noStickerReaction: true,

    async run(ctx) {
        const { sock, jid, m } = ctx;
        const react = (emoji) => sock.sendMessage(jid, { react: { text: emoji, key: m.key } }).catch(() => {});
        const source = quotedViewOnceOf(ctx);
        if (!source) {
            await react('❌');
            return;
        }
        const content = unwrapMessage(source.message);
        const media = mediaOf(content);
        if (!media) {
            await react('❌');
            return;
        }
        try {
            // The cached original is a full WAMessage, so the library's
            // downloadViewOnce can use it directly; the arrival cache
            // (getViewOnce) is tried first inside downloadViewOnceBuffer.
            const recovered = await downloadViewOnceBuffer(sock, source, media);
            const sent = await forwardViewOnce(sock, source, recovered, recovered.buffer);
            if (!sent) {
                await react('❌');
                return;
            }
            // Success: emoji react only — the recovered media went to the
            // connected-number inbox, nothing is sent to the invoking chat.
            await react('👁️');
            return;
        } catch (error) {
            await react('❌');
            return;
        }
    },
};

export default [antivvCommand, vvCommand];
