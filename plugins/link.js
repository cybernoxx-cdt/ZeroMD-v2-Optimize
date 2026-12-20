// .link — upload replied WhatsApp media to DNUZ and return its public URL.
import { downloadContentFromMessage } from '@dnuzi/baileys';

const BASE = ((ctx) => (ctx?.config?.hosts?.dnuzApiBase || process.env.DNUZ_API_BASE || 'https://db.dnuz.top'));
const LINK_EXPIRY_SECONDS = 7 * 24 * 3600; // links expire after 7 days (was: never)
const ALLOWED_MIME_PREFIXES = ['image/', 'audio/', 'video/'];

function containsViewOnce(message, depth = 0) {
    if (!message || typeof message !== 'object' || depth > 8) return false;
    if (message.viewOnceMessage || message.viewOnceMessageV2 || message.viewOnceMessageV2Extension) return true;
    return Object.values(message).some(v => v && typeof v === 'object' && containsViewOnce(v, depth + 1));
}
const KEY = process.env.DNUZ_API_KEY || '';

function unwrap(message) {
    let current = message || {};
    for (let i = 0; i < 8; i++) {
        const next = current.ephemeralMessage?.message ||
            current.documentWithCaptionMessage?.message ||
            current.viewOnceMessage?.message ||
            current.viewOnceMessageV2?.message;
        if (!next) break;
        current = next;
    }
    return current;
}

function getMedia(ctx) {
    // View Once media must never be made permanent/public (C5).
    if (containsViewOnce(ctx.m.message)) return { viewOnce: true };
    const _ctxInfo = ctx.m.message?.extendedTextMessage?.contextInfo;
    if (_ctxInfo?.quotedMessage && containsViewOnce(_ctxInfo.quotedMessage)) return { viewOnce: true };
    const own = unwrap(ctx.m.message);
    const keys = ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage'];
    for (const key of keys) if (own?.[key]) return { node: own[key], type: key.replace('Message', '') };

    const context = own?.extendedTextMessage?.contextInfo ||
        own?.imageMessage?.contextInfo || own?.videoMessage?.contextInfo ||
        own?.audioMessage?.contextInfo || own?.documentMessage?.contextInfo;
    const quoted = unwrap(context?.quotedMessage);
    for (const key of keys) if (quoted?.[key]) return { node: quoted[key], type: key.replace('Message', '') };
    return null;
}

async function download(found) {
    if (!found.node?.mediaKey || (typeof found.node.mediaKey === 'string' && !found.node.mediaKey.length)) {
        throw new Error('Media download key not found. Send the media again from WhatsApp.');
    }
    if (!found.node?.url && !found.node?.directPath) {
        throw new Error('Media download path not found. Send the media again from WhatsApp.');
    }
    const stream = await downloadContentFromMessage(found.node, found.type);
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
        total += chunk.length;
        if (total > 150 * 1024 * 1024) throw new Error('The file exceeds the 150 MB limit.');
        chunks.push(Buffer.from(chunk));
    }
    const buffer = Buffer.concat(chunks);
    if (!buffer.length) throw new Error('Downloaded media is empty.');
    return buffer;
}

export default {
    name: 'link',
    aliases: ['uploadlink'],
    desc: 'Upload replied media to DNUZ and return a public URL',
    ownerOnly: true,
    reactEmojis: ['🔗', '✨'],

    async run(ctx) {
        if (!KEY) return ctx.reply('❌ Add DNUZ_API_KEY to the hosting environment secrets.');
        const found = getMedia(ctx);
        if (found?.viewOnce) return ctx.reply('🔒 .link upload is not supported for View Once media. Ask the sender to share it again as normal media.');
        if (!found) return ctx.reply('📎 Reply to an image / video / audio / document and send .link');
        const _mime = found.node.mimetype || '';
        if (!ALLOWED_MIME_PREFIXES.some(p => _mime.startsWith(p))) return ctx.reply('❌ Only image, audio and video media can be uploaded.');

        const status = await ctx.reply('⏳ Uploading media to DNUZ...');
        try {
            const buffer = await download(found);
            const mime = found.node.mimetype || 'application/octet-stream';
            const ext = mime.split('/')[1]?.split(';')[0]?.replace(/[^a-z0-9.+-]/gi, '') || 'bin';
            const name = String(found.node.fileName || `whatsapp-${Date.now()}.${ext}`).slice(0, 150);
            const base = BASE(ctx);
            const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + KEY };

            const presignResponse = await fetch(base + '/api/presign', {
                method: 'POST',
                headers,
                body: JSON.stringify({ name, size: buffer.length, type: mime }),
                signal: AbortSignal.timeout(30000),
            });
            const presign = await presignResponse.json().catch(() => ({}));
            if (!presignResponse.ok || !presign.uploadUrl || !presign.key || !presign.url) {
                throw new Error(presign.error || `DNUZ presign failed (HTTP ${presignResponse.status})`);
            }

            const uploadResponse = await fetch(presign.uploadUrl, {
                method: 'PUT',
                headers: { 'Content-Type': presign.contentType || mime },
                body: buffer,
                signal: AbortSignal.timeout(120000),
            });
            if (!uploadResponse.ok) throw new Error('DNUZ upload failed: HTTP ' + uploadResponse.status);

            const completeResponse = await fetch(base + '/api/complete', {
                method: 'POST',
                headers,
                body: JSON.stringify({ key: presign.key, name, expires: LINK_EXPIRY_SECONDS }),
                signal: AbortSignal.timeout(30000),
            });
            const complete = await completeResponse.json().catch(() => ({}));
            if (!completeResponse.ok || complete.error) {
                throw new Error(complete.error || `DNUZ complete failed (HTTP ${completeResponse.status})`);
            }

            // Batch 11: persist the bytes just uploaded in the VoIP media
            // cache under the minted URL, so .set-audio/.set-video (and
            // dial-time playback) find the file locally instead of
            // re-downloading it from file.dnuz.top (which 403s the runner
            // intermittently). Best-effort only — a failure here never breaks
            // the upload reply, and the cache only ever holds real bytes.
            try {
                if (found.type === 'audio' || found.type === 'video') {
                    const { getVoipRuntime } = await import('../lib/dnuz-voip.js');
                    getVoipRuntime()?.registerCachedMedia?.(presign.url, buffer, found.type);
                }
            } catch {}

            await ctx.reply(`✅ *Upload completed*

📁 Type: ${found.type.toUpperCase()}
📦 Size: ${(buffer.length / 1024 / 1024).toFixed(2)} MB

🔗 *Your link:*
${presign.url}

> ✦ ${ctx.config.botName}`);
        } catch (error) {
            await ctx.reply('❌ *.link* error: ' + (error?.message || 'Unknown upload error'));
        }
    },
};
