// .asticker — turn a replied audio/voice note into a sticker-audio
// message (plays the audio with a sticker, Kurosaki sendStickerAudio).
//   Reply to an audio/voice message with .asticker
//   (Optional: send .asticker as the caption of an image to attach that
//   image as the sticker.)
// The quoted audio is fetched from the bot's message cache first —
// WhatsApp strips the media key from quoted messages, so the cached
// original is required to download it (same pattern as .link / .vv).
import { downloadContentFromMessage } from 'supunfernando-vip-baileys';
import { unwrapMessage } from '../lib/unwrap.js';

const MAX_AUDIO_BYTES = 16 * 1024 * 1024;

function quotedAudioOf(ctx) {
    const own = unwrapMessage(ctx.m?.message);
    const context = own?.extendedTextMessage?.contextInfo ||
        own?.imageMessage?.contextInfo || own?.videoMessage?.contextInfo ||
        own?.audioMessage?.contextInfo || own?.documentMessage?.contextInfo;
    const quotedId = context?.stanzaId;
    const cached = quotedId && typeof ctx.getCachedMessage === 'function'
        ? ctx.getCachedMessage(quotedId) : null;
    const source = unwrapMessage((cached || {}).message || context?.quotedMessage || {});
    if (source?.audioMessage) return { node: source.audioMessage, type: 'audio' };
    return null;
}

async function download(node, type, maxBytes) {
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
        if (size > maxBytes) throw new Error('Media exceeds the size limit.');
        chunks.push(part);
    }
    if (!size) throw new Error('Empty media stream.');
    return Buffer.concat(chunks, size);
}

export default {
    name: 'asticker',
    aliases: ['audiosticker', 'stickeradio'],
    desc: 'Send a replied voice note as sticker-audio (.asticker)',
    category: 'media',
    ownerOnly: false,
    reactEmojis: ['🎵', '✨'],

    async run(ctx) {
        const { sock, jid, m, reply, prefix } = ctx;
        if (typeof sock.sendStickerAudio !== 'function') {
            return reply('❌ Sticker-audio is not available on this socket.');
        }
        const audio = quotedAudioOf(ctx) || (() => {
            const own = unwrapMessage(ctx.m?.message);
            return own?.audioMessage ? { node: own.audioMessage, type: 'audio' } : null;
        })();
        if (!audio) {
            return reply('❌ Reply to a voice note / audio message with ' + prefix + 'asticker');
        }
        const own = unwrapMessage(ctx.m?.message);
        const stickerNode = own?.imageMessage || null;
        try {
            const audioBuffer = await download(audio.node, 'audio', MAX_AUDIO_BYTES);
            let stickerBuffer;
            if (stickerNode) {
                stickerBuffer = await download(stickerNode, 'image', 4 * 1024 * 1024);
            }
            await sock.sendStickerAudio(jid, {
                audio: audioBuffer,
                ...(stickerBuffer ? { sticker: stickerBuffer } : {}),
                ptt: !!audio.node.ptt,
            });
        } catch (error) {
            return reply('❌ Sticker-audio failed: ' + (error?.message || 'Unknown error') +
                '\nNote: this uses ffmpeg on the host — if ffmpeg is missing, the send cannot run.');
        }
    },
};
