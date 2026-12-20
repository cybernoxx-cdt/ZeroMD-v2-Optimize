import { downloadContentFromMessage } from '@dnuzi/baileys';
import { saveLatestCallMedia, saveCallMediaToPlaylist, clearCallMediaPlaylist, MAX_PLAYLIST_ITEMS } from '../lib/media-store.js';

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

function containsViewOnce(message, depth = 0) {
  if (!message || typeof message !== 'object' || depth > 8) return false;
  if (message.viewOnceMessage || message.viewOnceMessageV2 || message.viewOnceMessageV2Extension) return true;
  return Object.values(message).some(v => v && typeof v === 'object' && containsViewOnce(v, depth + 1));
}



function mediaFromMessage(message) {
  const node = unwrap(message);
  for (const key of ['videoMessage', 'audioMessage', 'documentMessage']) {
    if (node?.[key]) return { node: node[key], type: key.replace('Message', ''), key };
  }
  return null;
}

function findMedia(ctx) {
  const current = mediaFromMessage(ctx.m.message);
  if (current) return current;

  const outer = ctx.m.message || {};
  const context = outer.extendedTextMessage?.contextInfo ||
    outer.imageMessage?.contextInfo ||
    outer.videoMessage?.contextInfo ||
    outer.audioMessage?.contextInfo ||
    outer.documentMessage?.contextInfo;
  return mediaFromMessage(context?.quotedMessage);
}

// Stream the download straight to a temp file instead of buffering the
// whole file in RAM (P2), then read it back once for the local store.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
async function readStream(stream) {
  const tmp = path.join(os.tmpdir(), `tourl-${Date.now()}-${Math.random().toString(36).slice(2)}.bin`);
  const out = fs.createWriteStream(tmp);
  let size = 0;
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > 150 * 1024 * 1024) throw new Error('The media file exceeds the 150 MB limit.');
      if (!out.write(chunk)) await new Promise(r => out.once('drain', r));
    }
    await new Promise((res, rej) => { out.end(res); out.on('error', rej); });
    const buffer = fs.readFileSync(tmp);
    if (!buffer.length) throw new Error('WhatsApp media download is empty.');
    return buffer;
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

async function downloadMedia(found) {
  if (!found.node?.mediaKey || (typeof found.node.mediaKey === 'string' && !found.node.mediaKey.length)) {
    throw new Error('The quoted media has no download key. Ask the sender to send it again as normal media.');
  }
  if (!found.node?.url && !found.node?.directPath) {
    throw new Error('The quoted media has no WhatsApp download path. Ask the sender to send it again as normal media.');
  }
  return readStream(await downloadContentFromMessage(found.node, found.type));
}

export default {
  name: 'tourl',
  aliases: ['callmedia'],
  ownerOnly: true,
  reactEmojis: ['📦', '🎵'],
  desc: 'Prepare latest local audio/video media for .acall and .vcall (stacks a playlist, up to 5)',
  async run(ctx) {
    // `.tourl clear` empties the saved call-media playlist (and the latest
    // file) so the owner can start a fresh stack.
    const firstArg = String(ctx.args?.[0] || '').toLowerCase();
    if (firstArg === 'clear' || firstArg === 'reset') {
      const cleared = clearCallMediaPlaylist();
      return ctx.reply(`🗑️ *Call media cleared*\n\n${cleared} saved item(s) removed. Send .tourl on new media to start a fresh playlist.`);
    }
    // View Once media must never be saved as reusable call media (C5).
    if (containsViewOnce(ctx.m.message)) return ctx.reply('🔒 .tourl save is not supported for View Once media. Ask the sender to share it again as normal media.');
    const found = findMedia(ctx);
    if (!found) return ctx.reply('Reply to audio/video and send .tourl. Image files cannot be used as call media.');

    try {
      const buffer = await downloadMedia(found);
      const mime = found.node.mimetype || (found.type === 'video' ? 'video/mp4' : 'audio/ogg');
      const name = found.node.fileName || `whatsapp-${Date.now()}`;
      const saved = saveLatestCallMedia(buffer, mime, name);
      // Stack the same item onto the call playlist (max 5, oldest drops)
      // so several .tourl saves play back-to-back in one call.
      const stacked = saveCallMediaToPlaylist(buffer, mime, name);
      const sizeMb = (saved.size / 1024 / 1024).toFixed(2);
      return ctx.reply(
        `✅ *Call media ready*\n\n` +
        `📁 Type: ${found.type.toUpperCase()}\n` +
        `📦 Size: ${sizeMb} MB\n` +
        `🎵 Playlist: item ${stacked.position} of ${stacked.total} (max ${MAX_PLAYLIST_ITEMS})\n` +
        `🔒 Saved locally for this bot runtime — no DNUZ public URL needed.\n\n` +
        `Use:\n` +
        `▫️ .acall 94771234567 — plays the saved playlist\n` +
        `▫️ .vcall 94771234567 (if it is a video file)\n` +
        `▫️ .tourl clear — empty the playlist\n\n` +
        `Saving new media with .tourl replaces the latest media and adds it to the playlist.`
      );
    } catch (error) {
      return ctx.reply('⚠️ .tourl media download failed: ' + (error?.message || 'unknown error'));
    }
  }
};
