// Anti-delete archive inspired by the user's SHAVIYA-XMD implementation.
// Caches ordinary incoming messages and their media locally before a revoke event.
// View-once content is deliberately excluded.
import mongoose from 'mongoose';
import { downloadContentFromMessage } from 'supunfernando-vip-baileys';
import fs from 'node:fs';
import path from 'node:path';

const CACHE_TTL = 2 * 60 * 60 * 1000;
const MAX_MESSAGES = 1200;
const MAX_MEDIA_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_MEDIA_BYTES = 160 * 1024 * 1024;
const cache = new Map();
let totalMediaBytes = 0;
let enabledCache = { value: true, checkedAt: 0 };
const SETTINGS_FILE = path.resolve('data/antidelete.json');
const Setting = mongoose.models.Setting || mongoose.model('Setting', new mongoose.Schema({
  key: { type: String, unique: true },
  value: mongoose.Schema.Types.Mixed,
}, { collection: 'settings', autoIndex: true }));

const clean = (value, max = 300) => String(value ?? '')
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);

// Preserve the sender's original paragraph layout in captions.
const cleanCaption = (value, max = 1000) => String(value ?? '')
  .replace(/\r\n?/g, '\n')
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  .split('\n')
  .map(line => line.replace(/[\t ]+/g, ' ').trim())
  .join('\n')
  .trim()
  .slice(0, max);

function unwrap(message) {
  let current = message || {};
  for (let i = 0; i < 8; i++) {
    const next = current.ephemeralMessage?.message ||
      current.documentWithCaptionMessage?.message ||
      current.deviceSentMessage?.message;
    if (!next) break;
    current = next;
  }
  return current;
}

function hasViewOnce(message, depth = 0) {
  if (!message || typeof message !== 'object' || depth > 8) return false;
  if (message.viewOnceMessage || message.viewOnceMessageV2 ||
      message.viewOnceMessageV2Extension) return true;
  return Object.values(message).some(value =>
    value && typeof value === 'object' && hasViewOnce(value, depth + 1));
}

function mediaOf(content) {
  for (const type of ['image', 'video', 'audio', 'sticker', 'document']) {
    const node = content?.[type + 'Message'];
    if (node) return { type, node };
  }
  return null;
}

function jidNumber(jid) {
  return String(jid || '').split('@')[0].split(':')[0].replace(/\D/g, '');
}

function senderOf(message, sock) {
  const key = message.key || {};
  if (key.fromMe) return sock.user?.phoneNumber || sock.user?.id || '';
  if (key.remoteJid?.endsWith('@g.us')) {
    return key.participantAlt || key.participant || message.participantPn ||
      message.participant || '';
  }
  return key.remoteJidAlt || key.remoteJid || '';
}

async function readEnabled(force = false) {
  if (!force && Date.now() - enabledCache.checkedAt < 10000) return enabledCache.value;
  try {
    if (mongoose.connection.readyState === 1) {
      const row = await Setting.findOne({ key: 'antidelete:enabled' }).lean();
      enabledCache = { value: row ? row.value !== false : true, checkedAt: Date.now() };
      return enabledCache.value;
    }
    if (fs.existsSync(SETTINGS_FILE)) {
      const data = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
      enabledCache = { value: data.enabled !== false, checkedAt: Date.now() };
      return enabledCache.value;
    }
  } catch (error) {
    console.log('[ANTIDELETE] Settings read failed:', error?.message || error);
  }
  enabledCache = { value: true, checkedAt: Date.now() };
  return true;
}

async function writeEnabled(value) {
  if (mongoose.connection.readyState === 1) {
    await Setting.findOneAndUpdate(
      { key: 'antidelete:enabled' },
      { $set: { value: !!value } },
      { upsert: true, new: true }
    );
  } else {
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ enabled: !!value }, null, 2));
  }
  enabledCache = { value: !!value, checkedAt: Date.now() };
}

function removeEntry(id) {
  const old = cache.get(id);
  if (old?.media?.length) totalMediaBytes = Math.max(0, totalMediaBytes - old.media.length);
  cache.delete(id);
}

function trimCache() {
  const cutoff = Date.now() - CACHE_TTL;
  for (const [id, item] of cache) {
    if (item.timestamp < cutoff) removeEntry(id);
  }
  while (cache.size > MAX_MESSAGES || totalMediaBytes > MAX_TOTAL_MEDIA_BYTES) {
    const oldest = cache.keys().next().value;
    if (!oldest) break;
    removeEntry(oldest);
  }
}

let lastAntideleteWarnAt = 0;
// SPEED (Finding 7): bound background media downloads so they cannot
// saturate the runner's link while a command reply is in flight.
// Max 2 concurrent downloads; the rest wait in a small queue. The
// cache still works — it just cannot hog the connection.
const MAX_CONCURRENT_DOWNLOADS = 2;
let activeDownloads = 0;
const downloadQueue = [];
function acquireDownloadSlot() {
  if (activeDownloads < MAX_CONCURRENT_DOWNLOADS) {
    activeDownloads++;
    return Promise.resolve();
  }
  return new Promise(resolve => downloadQueue.push(resolve));
}
function releaseDownloadSlot() {
  activeDownloads = Math.max(0, activeDownloads - 1);
  const next = downloadQueue.shift();
  if (next) { activeDownloads++; next(); }
}
async function downloadMedia(node, type) {
  // Media without a media key can never decrypt (deleted/stale or a
  // protocol-only message): skip silently instead of logging bad-decrypt.
  if (!node?.mediaKey || (typeof node.mediaKey === 'string' && !node.mediaKey.length)) {
    throw Object.assign(new Error('No media key'), { silent: true });
  }
  if (!node?.url && !node?.directPath) throw new Error('No media download path');
  await acquireDownloadSlot();
  try {
    const stream = await downloadContentFromMessage(node, type);
    const chunks = [];
    let size = 0;
    for await (const chunk of stream) {
      const part = Buffer.from(chunk);
      size += part.length;
      if (size > MAX_MEDIA_BYTES) throw new Error('Media exceeds the 64 MB anti-delete cache limit');
      chunks.push(part);
    }
    if (!size) throw new Error('Empty media stream');
    return Buffer.concat(chunks, size);
  } finally {
    releaseDownloadSlot();
  }
}

async function cacheMessage(sock, message) {
  if (!message?.key?.id || !message.message || message.key.remoteJid === 'status@broadcast') return;
  if (!await readEnabled()) return;
  if (hasViewOnce(message.message)) return;

  const content = unwrap(message.message);
  // REVOKE via upsert — THE fix (v1 c4805e7, ported): a delete arrives
  // as a protocolMessage through messages.upsert, and this library
  // never emits messages.update for a revoke (no REVOKE handler in
  // messages-recv.js emits it), so the messages.update path alone
  // NEVER fires and deletes were silently lost. Catch the REVOKE here
  // and recover the cached message. The cache entry is removed inside
  // recoverDeleted, so a later messages.update for the same revoke
  // (if one ever arrives) is a no-op — no double-send.
  const protoMsg = content?.protocolMessage;
  if (protoMsg && (protoMsg.type === 0 || protoMsg.type === 'REVOKE')) {
    const revokedId = protoMsg.key?.id;
    if (revokedId) {
      console.log('[ANTIDELETE] Revoke seen via upsert: ' + revokedId);
      const deleterRaw = message.key?.participantAlt || message.key?.participant ||
        (!String(message.key?.remoteJid || '').endsWith('@g.us') ? message.key?.remoteJid : '');
      try { await recoverDeleted(sock, revokedId, deleterRaw); }
      catch (error) { console.log('[ANTIDELETE] Upsert-revoke recovery failed:', error?.message || error); }
    }
    return;
  }
  if (!content || content.protocolMessage || content.senderKeyDistributionMessage) return;
  const keys = Object.keys(content);
  if (keys.length === 1 && keys[0] === 'messageContextInfo') return;

  const id = message.key.id;
  const senderJid = senderOf(message, sock);
  const media = mediaOf(content);
  const record = {
    id,
    chat: message.key.remoteJid || '',
    isGroup: String(message.key.remoteJid || '').endsWith('@g.us'),
    senderJid,
    senderNumber: jidNumber(senderJid),
    pushName: clean(message.pushName || jidNumber(senderJid) || 'Unknown', 80),
    fromMe: message.key.fromMe === true,
    content,
    media: null,
    mediaError: '',
    timestamp: Date.now(),
  };
  removeEntry(id);
  cache.set(id, record);

  if (media) {
    record.mediaPromise = downloadMedia(media.node, media.type).then(buffer => {
      if (!cache.has(id)) return;
      while (totalMediaBytes + buffer.length > MAX_TOTAL_MEDIA_BYTES && cache.size > 1) {
        const oldest = cache.keys().next().value;
        if (oldest === id) break;
        removeEntry(oldest);
      }
      if (totalMediaBytes + buffer.length <= MAX_TOTAL_MEDIA_BYTES) {
        record.media = buffer;
        totalMediaBytes += buffer.length;
      } else {
        record.mediaError = 'Cache memory limit reached';
      }
    }).catch(error => {
      record.mediaError = clean(error?.message || 'Media download failed', 160);
      if (!error?.silent && Date.now() - lastAntideleteWarnAt > 300000) {
        lastAntideleteWarnAt = Date.now();
        console.log('[ANTIDELETE] Media cache failed:', record.mediaError);
      }
    });
  }
  trimCache();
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

async function buildInfo(sock, item, deleterRaw) {
  let chatName = item.isGroup ? item.chat.split('@')[0] : 'Private chat';
  if (item.isGroup) {
    try { chatName = (await sock.groupMetadata(item.chat)).subject || chatName; } catch {}
  }
  const deleterNumber = jidNumber(deleterRaw);
  const time = new Date(item.timestamp).toLocaleString('en-GB', {
    timeZone: 'Asia/Colombo', dateStyle: 'medium', timeStyle: 'medium'
  });
  return [
    '🛡️ *ANTI DELETE — MESSAGE REMOVED*',
    '',
    '👤 *Sender:* ' + (item.pushName || 'Unknown'),
    '📱 *Number:* ' + (item.senderNumber ? '+' + item.senderNumber : 'Unavailable'),
    item.isGroup ? '🗑️ *Deleted by:* ' + (deleterNumber ? '+' + deleterNumber : 'Unknown') : '',
    (item.isGroup ? '👥 *Group:* ' : '💬 *Chat:* ') + clean(chatName, 120),
    '🕒 *Received:* ' + time,
    '✦ Zero MD',
  ].filter(Boolean).join('\n');
}

// Shared recovery — used by BOTH revoke paths (upsert + messages.update).
// Looks the message up, removes the cache entry IMMEDIATELY (so a revoke
// seen via both paths cannot double-send), then forwards the recovered
// content to the bot's own inbox. Returns true when a message was sent.
async function recoverDeleted(sock, id, deleterRaw) {
  if (!id) return false;
  const item = cache.get(id);
  if (!item || item.fromMe) return false;
  removeEntry(id);
  const inbox = ownInbox(sock);
  if (!inbox) return false;
  if (item.mediaPromise) await item.mediaPromise;
  const info = await buildInfo(sock, item, deleterRaw);
  const content = item.content;
  const media = mediaOf(content);
  const sendText = text => sock.sendMessage(inbox, { text: info + '\n\n' + text });

  if (content.conversation || content.extendedTextMessage) {
    const body = content.conversation || content.extendedTextMessage?.text || '(empty text)';
    await sendText('💬 *Content:*\n' + body);
  } else if (media && item.media) {
    const caption = cleanCaption(media.node.caption || '', 1000);
    const textCaption = info + '\n\n' + (caption ? '📝 *Caption:* ' + caption : '');
    if (media.type === 'image') await sock.sendMessage(inbox, { image: item.media, caption: textCaption });
    else if (media.type === 'video') await sock.sendMessage(inbox, { video: item.media, caption: textCaption, mimetype: media.node.mimetype || 'video/mp4', gifPlayback: !!media.node.gifPlayback });
    else if (media.type === 'audio') await sock.sendMessage(inbox, { audio: item.media, mimetype: media.node.mimetype || 'audio/ogg; codecs=opus', ptt: !!media.node.ptt });
    else if (media.type === 'sticker') await sock.sendMessage(inbox, { sticker: item.media });
    else await sock.sendMessage(inbox, {
      document: item.media,
      mimetype: media.node.mimetype || 'application/octet-stream',
      fileName: clean(media.node.fileName || 'deleted-file', 120),
      caption: textCaption,
    });
    if (media.type === 'audio' || media.type === 'sticker') await sendText('📎 ' + (media.type === 'audio' ? 'Deleted audio/voice note' : 'Deleted sticker') + (caption ? '\n📝 ' + caption : ''));
  } else if (media) {
    const caption = cleanCaption(media.node.caption || '', 1000);
    await sendText('⚠️ *' + media.type.toUpperCase() + ' deleted, but media could not be cached.*\n' +
      (caption ? '📝 *Caption:* ' + caption + '\n' : '') +
      (item.mediaError ? 'Reason: ' + item.mediaError : 'Media data unavailable.'));
  } else if (content.contactMessage) {
    await sendText('👤 *Contact:* ' + clean(content.contactMessage.displayName || 'Unknown', 160));
  } else if (content.contactsArrayMessage) {
    const contacts = content.contactsArrayMessage.contacts || [];
    await sendText('👥 *Contacts:* ' + contacts.map(c => clean(c.displayName || c.vcard || 'Contact', 100)).join('\n'));
  } else if (content.locationMessage || content.liveLocationMessage) {
    const loc = content.locationMessage || content.liveLocationMessage;
    await sendText('📍 *Location:* ' + loc.degreesLatitude + ', ' + loc.degreesLongitude +
      '\nhttps://maps.google.com/?q=' + loc.degreesLatitude + ',' + loc.degreesLongitude);
  } else if (content.pollCreationMessage || content.pollCreationMessageV3) {
    const poll = content.pollCreationMessage || content.pollCreationMessageV3;
    await sendText('📊 *Poll:* ' + clean(poll.name || 'Poll', 500));
  } else {
    await sendText('📦 *Deleted message type:* ' + clean(Object.keys(content)[0] || 'unknown', 100));
  }
  console.log('[ANTIDELETE] Recovered deleted message ' + id);
  return true;
}

// messages.update path — thin wrapper: detect the revoke, extract the
// revoked id + deleter, hand off to recoverDeleted.
async function sendDeleted(sock, update) {
  const proto = update.update?.message?.protocolMessage;
  const revoke = proto?.type === 0 || proto?.type === 'REVOKE' ||
    update.update?.message === null || update.update?.messageStubType === 1;
  if (!revoke) return;
  const id = proto?.key?.id || update.key?.id;
  if (!id) return;
  const deleterRaw = update.key?.participantAlt || update.key?.participant ||
    update.key?.remoteJid || '';
  await recoverDeleted(sock, id, deleterRaw);
}

const cleanupTimer = setInterval(trimCache, 15 * 60 * 1000);
cleanupTimer.unref?.();

export default {
  name: 'antidelete',
  aliases: ['antidel'],
  desc: 'Cache incoming messages and report deleted messages to the connected account',
  ownerOnly: true,
  reactEmojis: ['🛡️', '💎'],

  async run({ args, reply, prefix, isOwner }) {
    if (!isOwner) return reply('❌ Owner only command.');
    const action = String(args[0] || 'status').toLowerCase();
    if (action === 'on') {
      await writeEnabled(true);
      return reply('🛡️ *Anti-delete enabled*\nNew incoming text and supported media will be cached and sent to this connected account if deleted. View-once media is excluded.');
    }
    if (action === 'off') {
      await writeEnabled(false);
      return reply('🔕 *Anti-delete disabled.*');
    }
    if (action === 'status') {
      const enabled = await readEnabled(true);
      return reply('🛡️ *Anti-delete:* ' + (enabled ? 'ON ✅' : 'OFF ❌') +
        '\n📦 Cache: internal message buffer (same approach as SHAVIYA-XMD)\n⏱️ Retention: up to 2 hours\n🎞️ Media cache: up to 64 MB per item / 160 MB total\n\nUsage: ' + prefix + 'antidelete on|off');
    }
    return reply('Usage: ' + prefix + 'antidelete on|off|status');
  },

  async cacheMessage(sock, message) {
    try { await cacheMessage(sock, message); }
    catch (error) { console.log('[ANTIDELETE] Cache error:', error?.message || error); }
  },

  async onDelete(sock, updates) {
    if (!await readEnabled()) return;
    for (const update of updates || []) {
      const id = update.update?.message?.protocolMessage?.key?.id || update.key?.id;
      try {
        await sendDeleted(sock, update);
        if (id) removeEntry(id);
      } catch (error) {
        console.log('[ANTIDELETE] Restore error:', error?.message || error);
      }
    }
  },
};
