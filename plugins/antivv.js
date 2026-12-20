// AntiVV — AUTOMATIC view-once capture.
// When a view-once message arrives (any chat the bot can read), download
// the media and forward it to the bot session's own connected-number
// inbox — the SAME destination as manual .vv. Nothing is ever forwarded
// to any other chat. Owner-only toggle, DEFAULT ON.
//   .antivv on | off | status
//   .vv — manual recovery: reply to a view-once message. Fully silent:
//   no emoji react, no text — the recovered media goes to the inbox
//   only, nothing is sent to the invoking chat either way.
//
// Recovery uses the library's view-once path first:
// sock.decryptViewOnce(msg, { type: 'buffer' }) — it unwraps the
// view-once message (including ephemeral/deviceSent wrappers), looks
// the original up in the socket's viewOnceCache when the quoted copy
// lost its mediaKey, and downloads + decrypts the media in one call.
// Direct downloadContentFromMessage on the inner media node is the
// fallback. Live upsert messages still carry their mediaKey; quoted
// view-once messages do NOT (WhatsApp strips it), so .vv reads the
// original from the bot's message cache first.
//
// WIRING NOTE: index.js must call registerAntiVVHook(sock) once per
// socket (next to the alwaysoffline hook in the connection 'open'
// handler) for automatic capture to run. `.antivv on` also registers the
// hook on the current socket as a safety net, exactly like alwaysoffline.
import mongoose from 'mongoose';
import { downloadContentFromMessage } from '@dnuzi/baileys';
import fs from 'node:fs';
import path from 'node:path';
import { unwrapMessage, containsViewOnce } from '../lib/unwrap.js';

const MAX_MEDIA_BYTES = 64 * 1024 * 1024;
const SETTINGS_FILE = path.resolve('data/antivv.json');
const Setting = mongoose.models.Setting || mongoose.model('Setting', new mongoose.Schema({
    key: { type: String, unique: true },
    value: mongoose.Schema.Types.Mixed,
}, { collection: 'settings', autoIndex: true }));

let enabledCache = { value: true, checkedAt: 0 };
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
            // DEFAULT ON: no stored row means enabled. A stored `false`
            // (owner ran `.antivv off`) is still respected.
            enabledCache = { value: row ? row.value !== false : true, checkedAt: Date.now() };
            return enabledCache.value;
        }
        if (fs.existsSync(SETTINGS_FILE)) {
            const data = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
            enabledCache = { value: data.enabled !== false, checkedAt: Date.now() };
            return enabledCache.value;
        }
    } catch (error) {
        console.log('[ANTIVV] Settings read failed:', error?.message || error);
    }
    // No stored setting anywhere — default ON.
    enabledCache = { value: true, checkedAt: Date.now() };
    return true;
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

// Dnuz view-once path (verified against installed @dnuzi/baileys
// 0.2.3, utils/view-once.js): the socket has NO getViewOnce(messageId)
// / downloadViewOnce(msg, 'buffer') methods — those were previous-engine-only.
// What Dnuz HAS is sock.decryptViewOnce(msg, { type: 'buffer' }), which
// does the whole old three-path chain in one call:
//   - unwrapToViewOnce is unnecessary: extractViewOnceMedia unwraps
//     ephemeral / deviceSent / document-with-caption wrappers itself
//     (the previous engine's top-level-only bug — a view-once wrapped in
//     ephemeralMessage throwing "message is not a view-once message"
//     — does not exist here);
//   - the quoted-copy case is handled internally: decryptViewOnce
//     looks the original up in sock.viewOnceCache (keyed by chatJid +
//     message id) when the quoted message lost its mediaKey;
//   - the cache stores the MESSAGE (not downloaded bytes) and is
//     filled synchronously on messages.upsert, so there is no
//     background-download race to wait out — the old 1.5 s re-check
//     is gone.
// Returns a { type, node, buffer } triple in the shape forwardViewOnce
// expects, or throws when all paths fail; the caller decides the
// user-facing result.
async function downloadViewOnceBuffer(sock, message, media) {
    if (sock && typeof sock.decryptViewOnce === 'function' && message?.message) {
        try {
            const result = await sock.decryptViewOnce(message, { type: 'buffer' });
            if (result?.buffer?.length) {
                if (result.buffer.length > MAX_MEDIA_BYTES) throw new Error('Media exceeds the 64 MB AntiVV limit');
                const kind = result.kind || result.type || '';
                const type = kind === 'imageMessage' ? 'image'
                    : kind === 'videoMessage' || kind === 'ptvMessage' ? 'video'
                    : kind === 'audioMessage' ? 'audio' : media.type;
                return {
                    type,
                    node: {
                        ...(result.node || media.node),
                        caption: result.caption ?? media.node.caption ?? '',
                        mimetype: result.mimetype || media.node.mimetype || '',
                        gifPlayback: !!result.node?.gifPlayback,
                        ptt: result.ptt ?? !!media.node.ptt,
                    },
                    buffer: Buffer.from(result.buffer),
                };
            }
        } catch (error) {
            console.log('[ANTIVV] decryptViewOnce failed, falling back to direct download:', error?.message || error);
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
    if (!media) {
        console.log('[ANTIVV] View-once seen but no image/video/audio node found, id:', message.key?.id || '');
        return false;
    }
    console.log('[ANTIVV] View-once seen, id:', message.key?.id || '', 'type:', media.type, 'chat:', message.key?.remoteJid || '');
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
    // Startup self-check: the capture paths depend on the library's
    // view-once support being attached to this socket. If decryptViewOnce
    // is missing, the library option was not applied and captures will
    // fall back to direct download only — log it once so the run log
    // shows the wiring state instead of silent failure.
    console.log('[ANTIVV] Hook registered (decryptViewOnce: ' + (typeof sock.decryptViewOnce === 'function') + ', viewOnceCache: ' + (typeof sock.viewOnceCache?.get === 'function') + ')');
    sock.ev.on('messages.upsert', ({ messages }) => {
        for (const m of messages || []) {
            if (!m?.message || m.key?.fromMe) continue;
            void captureViewOnce(sock, m);
        }
    });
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
    // FULLY SILENT: no emoji react, no text message — the recovered
    // media goes to the connected-number inbox on success and nothing
    // is sent to the invoking chat either way. noStickerReaction keeps
    // the dispatcher from adding a random-pool react on top of it.
    noStickerReaction: true,

    async run(ctx) {
        const { sock, m } = ctx;
        const source = quotedViewOnceOf(ctx);
        if (!source) return;
        const content = unwrapMessage(source.message);
        const media = mediaOf(content);
        if (!media) return;
        try {
            // The cached original is a full WAMessage, so the library's
            // decryptViewOnce can use it directly; the arrival cache
            // (viewOnceCache) is consulted inside decryptViewOnce first.
            const recovered = await downloadViewOnceBuffer(sock, source, media);
            await forwardViewOnce(sock, source, recovered, recovered.buffer);
            return;
        } catch (error) {
            return;
        }
    },
};

export default [antivvCommand, vvCommand];
