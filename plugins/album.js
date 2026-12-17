// .album — collect 2+ photos/videos and send them as ONE WhatsApp album.
// Kurosaki note: makeHelper() (which adds sock.sendAlbum /
// sock.sendAlbumMessage) is exported but NEVER called by the library or
// by index.js, so those helpers do not exist on the bot's socket. This
// plugin therefore re-implements the album send with public API only:
// generateWAMessageFromContent (albumMessage header) +
// generateWAMessage + sock.relayMessage for each item (the same
// algorithm as the fork's sendAlbumMessage, against public exports).
//
// Flow (two steps — WhatsApp delivers each photo as its own message, so
// there is no single message to reply to that holds 2+ photos):
//   1. `.album [caption]` — starts collecting for this chat. Photos and
//      videos sent after this are collected automatically (up to 10).
//      Replying to a photo/video with `.album` adds that media at once.
//   2. `.album done [caption]` — sends everything collected as one album.
//   `.album cancel` clears the collection. Collections expire after
//   10 minutes. Caption-less photos ARE collected: the hook listens to
//   messages.upsert directly, not to command text.
import { downloadContentFromMessage, generateWAMessage, generateWAMessageFromContent, generateMessageIDV2 } from 'supunfernando-vip-baileys';
import crypto from 'node:crypto';
import { unwrapMessage } from '../lib/unwrap.js';

const MAX_ITEMS = 10;
const MAX_ITEM_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const COLLECT_TTL_MS = 10 * 60 * 1000;

const collections = new Map(); // chatJid -> { items, caption, startedAt, timer }
const hookedSockets = new WeakSet();
let hookPrefix = '.';

function collectionFor(jid) {
    const existing = collections.get(jid);
    if (existing && Date.now() - existing.startedAt < COLLECT_TTL_MS) return existing;
    if (existing) collections.delete(jid);
    return null;
}

function startCollection(jid) {
    const existing = collectionFor(jid);
    if (existing) return existing;
    const entry = { items: [], caption: '', startedAt: Date.now(), timer: null };
    entry.timer = setTimeout(() => collections.delete(jid), COLLECT_TTL_MS);
    if (typeof entry.timer.unref === 'function') entry.timer.unref();
    collections.set(jid, entry);
    return entry;
}

function clearCollection(jid) {
    const entry = collections.get(jid);
    if (entry?.timer) clearTimeout(entry.timer);
    collections.delete(jid);
}

function mediaOf(message) {
    const inner = unwrapMessage(message);
    if (!inner) return null;
    if (inner.imageMessage) return { type: 'image', node: inner.imageMessage };
    if (inner.videoMessage) return { type: 'video', node: inner.videoMessage };
    return null;
}

async function downloadMedia(node, type) {
    if (!node?.mediaKey || (typeof node.mediaKey === 'string' && !node.mediaKey.length)) {
        throw new Error('No media key — send the media again.');
    }
    if (!node?.url && !node?.directPath) throw new Error('No media download path.');
    const stream = await downloadContentFromMessage(node, type);
    const chunks = [];
    let size = 0;
    for await (const chunk of stream) {
        const part = Buffer.from(chunk);
        size += part.length;
        if (size > MAX_ITEM_BYTES) throw new Error('Media exceeds the 64 MB album limit.');
        chunks.push(part);
    }
    if (!size) throw new Error('Empty media stream.');
    return Buffer.concat(chunks, size);
}

async function addMedia(jid, message) {
    const entry = collectionFor(jid);
    if (!entry) return false;
    const found = mediaOf(message?.message || message);
    if (!found) return false;
    if (entry.items.length >= MAX_ITEMS) return false;
    const total = entry.items.reduce((sum, item) => sum + item.buffer.length, 0);
    if (total >= MAX_TOTAL_BYTES) return false;
    try {
        const buffer = await downloadMedia(found.node, found.type);
        if (total + buffer.length > MAX_TOTAL_BYTES) return false;
        entry.items.push({
            buffer,
            type: found.type,
            mimetype: found.node.mimetype || (found.type === 'image' ? 'image/jpeg' : 'video/mp4'),
            caption: found.node.caption || '',
        });
        return true;
    } catch (error) {
        console.log('[ALBUM] Collect failed:', error?.message || error);
        return false;
    }
}

// Collect media arriving after `.album` started. Registered lazily on the
// first `.album` use (same WeakSet-guard pattern as alwaysoffline).
export function registerAlbumHook(sock) {
    if (!sock || hookedSockets.has(sock)) return;
    hookedSockets.add(sock);
    sock.ev.on('messages.upsert', ({ messages }) => {
        for (const m of messages || []) {
            if (!m?.message || m.key?.fromMe) continue;
            const jid = m.key?.remoteJid;
            if (!jid || !collectionFor(jid)) continue;
            // Never collect the bot's own command messages.
            const text = unwrapMessage(m.message)?.conversation ||
                unwrapMessage(m.message)?.extendedTextMessage?.text || '';
            if (typeof text === 'string' && text.trim().startsWith(hookPrefix)) continue;
            void addMedia(jid, m);
        }
    });
}

async function sendAlbum(sock, jid, items, caption, quoted) {
    if (items.length === 1) {
        const only = items[0];
        const content = only.type === 'image'
            ? { image: only.buffer, caption: caption || only.caption || undefined }
            : { video: only.buffer, mimetype: only.mimetype, caption: caption || only.caption || undefined };
        await sock.sendMessage(jid, content, quoted ? { quoted } : undefined);
        return;
    }
    const userJid = sock.user?.jid || sock.user?.id;
    const album = generateWAMessageFromContent(jid, {
        messageContextInfo: { messageSecret: crypto.randomBytes(32) },
        albumMessage: {
            expectedImageCount: items.filter(item => item.type === 'image').length,
            expectedVideoCount: items.filter(item => item.type === 'video').length,
            ...(quoted ? {
                contextInfo: {
                    remoteJid: quoted.key.remoteJid,
                    fromMe: quoted.key.fromMe,
                    stanzaId: quoted.key.id,
                    participant: quoted.key.participant || quoted.key.remoteJid,
                    quotedMessage: quoted.message,
                },
            } : {}),
        },
    }, { userJid, upload: sock.waUploadToServer });
    await sock.relayMessage(album.key.remoteJid, album.message, { messageId: album.key.id });
    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const content = item.type === 'image'
            ? { image: item.buffer, caption: i === 0 ? (caption || item.caption || undefined) : undefined }
            : { video: item.buffer, mimetype: item.mimetype, caption: i === 0 ? (caption || item.caption || undefined) : undefined };
        const msg = await generateWAMessage(album.key.remoteJid, content, {
            ...(quoted ? { quoted } : {}),
            upload: sock.waUploadToServer,
        });
        msg.message.messageContextInfo = {
            messageSecret: crypto.randomBytes(32),
            messageAssociation: { associationType: 1, parentMessageKey: album.key },
        };
        await sock.relayMessage(msg.key.remoteJid, msg.message, { messageId: msg.key.id });
        await new Promise(resolve => setTimeout(resolve, 500));
    }
    return album;
}

export { sendAlbum };

function quotedMediaOf(ctx) {
    const own = unwrapMessage(ctx.m?.message);
    const context = own?.extendedTextMessage?.contextInfo ||
        own?.imageMessage?.contextInfo || own?.videoMessage?.contextInfo ||
        own?.audioMessage?.contextInfo || own?.documentMessage?.contextInfo;
    const quotedId = context?.stanzaId;
    const cached = quotedId && typeof ctx.getCachedMessage === 'function'
        ? ctx.getCachedMessage(quotedId) : null;
    return mediaOf((cached || {}).message || context?.quotedMessage || {});
}

export default {
    name: 'album',
    aliases: ['albums'],
    desc: 'Collect photos/videos and send them as one album (.album, then .album done)',
    category: 'media',
    ownerOnly: false,
    reactEmojis: ['🖼️', '📸'],

    async run(ctx) {
        const { sock, jid, m, args = [], reply, prefix } = ctx;
        if (prefix) hookPrefix = prefix;
        registerAlbumHook(sock);
        const sub = String(args[0] || '').toLowerCase();

        if (sub === 'done') {
            const entry = collectionFor(jid);
            if (!entry || entry.items.length === 0) {
                return reply('❌ No photos or videos collected yet.\n\nSend ' + prefix + 'album first, then send the photos/videos, then ' + prefix + 'album done [caption]');
            }
            const caption = args.slice(1).join(' ').trim() || entry.caption || '';
            const items = entry.items;
            clearCollection(jid);
            try {
                await sendAlbum(sock, jid, items, caption, m);
            } catch (error) {
                return reply('❌ Album send failed: ' + (error?.message || 'Unknown error'));
            }
            return;
        }

        if (sub === 'cancel') {
            clearCollection(jid);
            return reply('🗑️ Album collection cancelled.');
        }

        if (sub === 'status') {
            const entry = collectionFor(jid);
            return reply(entry
                ? `🖼️ *Album:* collecting — ${entry.items.length}/${MAX_ITEMS} items\nSend photos/videos now, then ${prefix}album done [caption]`
                : `🖼️ *Album:* not collecting.\nUsage: ${prefix}album [caption] → send photos/videos → ${prefix}album done [caption]`);
        }

        // Start (or continue) collecting. A quoted photo/video is added at once.
        const entry = startCollection(jid);
        const caption = args.join(' ').trim();
        if (caption) entry.caption = caption;
        const direct = quotedMediaOf(ctx) || mediaOf(ctx.m?.message || {});
        let added = 0;
        if (direct) {
            try {
                const buffer = await downloadMedia(direct.node, direct.type);
                entry.items.push({
                    buffer,
                    type: direct.type,
                    mimetype: direct.node.mimetype || (direct.type === 'image' ? 'image/jpeg' : 'video/mp4'),
                    caption: direct.node.caption || '',
                });
                added = 1;
            } catch (error) {
                return reply('❌ Could not download that media: ' + (error?.message || 'Unknown error'));
            }
        }
        return reply(`🖼️ *Album collecting* — ${entry.items.length}/${MAX_ITEMS} items${added ? ' (added the replied media ✅)' : ''}\n\nSend photos/videos now, then ${prefix}album done${caption ? ' — caption: ' + caption : ' [caption]'}\nExpires in 10 minutes. ${prefix}album cancel to stop.`);
    },
};
