// Zero MD — reply-based WhatsApp Status uploader.
// Reply to a photo/video (including image/video sent as a document), then use .ups [caption].
import { downloadContentFromMessage } from '@dnuzi/baileys';

const MAX_MEDIA_BYTES = 100 * 1024 * 1024;

function unwrap(message) {
  let current = message || {};
  for (let i = 0; i < 10; i++) {
    const next = current.ephemeralMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.viewOnceMessage?.message ||
      current.documentWithCaptionMessage?.message;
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
  if (inner.documentMessage) {
    const node = inner.documentMessage;
    const mime = String(node.mimetype || '').toLowerCase();
    if (mime.startsWith('image/')) return { type: 'image', downloadType: 'document', node };
    if (mime.startsWith('video/')) return { type: 'video', downloadType: 'document', node };
  }
  return null;
}

async function download(node, type) {
  if (!node?.url && !node?.directPath) throw new Error('Media download path not found. Please resend the media.');
  const stream = await downloadContentFromMessage(node, type);
  const chunks = [];
  let total = 0;
  for await (const part of stream) {
    total += part.length;
    if (total > MAX_MEDIA_BYTES) throw new Error('Media file exceeds the 100 MB limit.');
    chunks.push(Buffer.from(part));
  }
  const buffer = Buffer.concat(chunks);
  if (!buffer.length) throw new Error('Downloaded media is empty.');
  return buffer;
}

function normalizeJid(value) {
  return typeof value === 'string' ? value.replace(/:\\d+(?=@)/, '') : '';
}

function getViewers(sock) {
  const sources = [sock.contacts, sock.store?.contacts, sock.contactStore].filter(Boolean);
  const ownRaw = normalizeJid(sock.user?.id || sock.user?.jid || '');
  const ownNumber = String(sock.user?.id || sock.user?.phoneNumber || '')
    .split('@')[0].split(':')[0].replace(/\\D/g, '');
  const ownJids = new Set([ownRaw, ownNumber ? ownNumber + '@s.whatsapp.net' : ''].filter(Boolean));
  const jids = new Set();

  for (const source of sources) {
    const entries = source instanceof Map ? [...source.entries()] : Object.entries(source);
    for (const [key, contact] of entries) {
      const jid = normalizeJid(contact?.id || contact?.jid || key);
      if (!jid || ownJids.has(jid) || jid.startsWith('status@')) continue;
      if (jid.endsWith('@s.whatsapp.net')) jids.add(jid);
    }
  }

  return [...jids];
}

async function waitForViewers(sock, timeoutMs = 20000) {
  const current = getViewers(sock);
  if (current.length) return current;
  if (!sock.ev?.on) return [];

  return new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      const viewers = getViewers(sock);
      if (!viewers.length) return;
      settled = true;
      clearTimeout(timer);
      for (const event of events) sock.ev.off?.(event, check);
      resolve(viewers);
    };
    const check = () => finish();
    const events = ['contacts.upsert', 'contacts.update', 'messaging-history.set'];
    for (const event of events) sock.ev.on(event, check);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      for (const event of events) sock.ev.off?.(event, check);
      resolve(getViewers(sock));
    }, timeoutMs);
  });
}

function titleFrom(args) {
  return (Array.isArray(args) ? args.join(' ') : String(args || ''))
    .replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
}

export default {
  name: 'upstatus',
  aliases: ['ups', 'statusup'],
  desc: 'Upload a replied photo or video to WhatsApp Status',
  ownerOnly: true,
  async run(ctx) {
    const { sock, jid, m, args, reply, isOwner, isSudo } = ctx;
    if (!isOwner && !isSudo) return reply('❌ Owner only.');
    if (!sock || typeof sock.sendStatus !== 'function') return reply('❌ This Baileys connection does not support sendStatus().');

    const context = getContext(m?.message);
    const media = context?.quotedMessage ? getMedia(context.quotedMessage) : null;
    if (!media) {
      return reply('📤 *WHATSAPP STATUS UPLOADER*\n\nPhoto/video එකකට reply කරලා .ups යවන්න. Caption එකක් අවශ්‍ය නම් command එකට පසුව ලියන්න.\n\nExamples:\n.ups My New Photo\n.ups Night Vibes 🌙\n\nPhoto/video එක document විදිහට එව්වත් support කරනවා.');
    }

    const title = titleFrom(args);
    try {
      await sock.sendMessage(jid, { react: { text: '⏳', key: m.key } }).catch(() => {});
      const buffer = await download(media.node, media.downloadType || media.type);
      const mime = String(media.node.mimetype || (media.type === 'image' ? 'image/jpeg' : 'video/mp4'));
      const payload = media.type === 'image'
        ? { image: buffer, mimetype: mime, ...(title ? { caption: title } : {}) }
        : { video: buffer, mimetype: mime, gifPlayback: false, ...(title ? { caption: title } : {}) };

      // Contact/history sync can arrive after the socket opens. Wait briefly
      // for the live contact cache to populate instead of failing immediately.
      const viewers = await waitForViewers(sock);
      if (!viewers.length) {
        throw new Error('No WhatsApp contacts were received after waiting for contact sync. Reconnect the linked device, allow WhatsApp to finish syncing, then retry.');
      }

      const sent = await sock.sendStatus(payload, { statusJidList: viewers });
      if (!sent?.key?.id) throw new Error('WhatsApp did not return a status message ID; upload cannot be confirmed.');

      await sock.sendMessage(jid, { react: { text: '✅', key: m.key } }).catch(() => {});
      return reply('✅ *WhatsApp Status Uploaded*' +
        (title ? '\n📝 *Caption:* ' + title : '') +
        '\n📁 *Type:* ' + (media.type === 'image' ? 'Photo' : 'Video') +
        '\n✦ Original media quality preserved where WhatsApp allows.');
    } catch (error) {
      await sock.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {});
      return reply('❌ *Status upload failed:* ' + String(error?.message || error).slice(0, 240));
    }
  },
};
