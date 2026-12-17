// GOD VOIP MD — HD WhatsApp Status uploader
// Reply to an image/video with: .upstatus Your title here
import { downloadContentFromMessage } from '@dnuzi/baileys';

const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
function unwrap(message) {
  let current = message || {};
  for (let i = 0; i < 10; i++) {
    const next = current.ephemeralMessage?.message || current.viewOnceMessageV2?.message || current.viewOnceMessage?.message || current.documentWithCaptionMessage?.message;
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
    // Documents use WhatsApp's document media key/type even when their MIME is image/* or video/*.
    if (mime.startsWith('image/')) return { type: 'image', downloadType: 'document', node };
    if (mime.startsWith('video/')) return { type: 'video', downloadType: 'document', node };
    return { type: 'document', node };
  }
  return null;
}
async function download(node, type) {
  if (!node?.url && !node?.directPath) throw new Error('Media download path එක හමු වුණේ නැහැ.');
  const stream = await downloadContentFromMessage(node, type);
  const chunks = []; let total = 0;
  for await (const part of stream) {
    total += part.length;
    if (total > MAX_MEDIA_BYTES) throw new Error('Media file එක 100 MB සීමාව ඉක්මවා ඇත.');
    chunks.push(Buffer.from(part));
  }
  const buffer = Buffer.concat(chunks);
  if (!buffer.length) throw new Error('Media file එක හිස්.');
  return buffer;
}
function getViewers(sock) {
  const source = sock.contacts || sock.store?.contacts || {};
  const entries = source instanceof Map ? [...source.entries()] : Object.entries(source);
  const own = String(sock.user?.id || sock.user?.phoneNumber || '').split(':')[0];
  const jids = entries.map(([jid, contact]) => contact?.id || jid).filter(jid => typeof jid === 'string' && jid.endsWith('@s.whatsapp.net') && jid !== own && !jid.startsWith('status@'));
  return [...new Set(jids)];
}
function titleFrom(args) {
  return (Array.isArray(args) ? args.join(' ') : String(args || '')).replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
}
// sendStatus() only proves the stanza was written to the socket, not that
// WhatsApp accepted it — so a dropped/rejected status still reports
// "Uploaded" (fake success). Arm this BEFORE sending and wait for the
// server ack for the sent message id: a clean ack means accepted, an ack
// error (400/479/463) means rejected, a timeout means unverified.
function waitForAck(sock, messageId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.ws?.off?.('CB:ack,class:message', onAck); } catch {}
      try { sock.ev?.off?.('messages.update', onUpdate); } catch {}
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), timeoutMs);
    const onAck = (node) => {
      const attrs = node?.attrs || {};
      if (String(attrs.id || '') !== String(messageId)) return;
      if (attrs.error) finish({ ok: false, error: String(attrs.error) });
      else finish({ ok: true });
    };
    const onUpdate = (updates) => {
      for (const u of updates || []) {
        if (String(u?.key?.id || '') !== String(messageId)) continue;
        const status = u?.update?.status;
        if (status === 'ERROR' || u?.update?.messageStubParameters?.length) {
          const code = u?.update?.messageStubParameters?.[0];
          finish({ ok: false, error: code ? String(code) : 'server-error' });
          return;
        }
      }
    };
    try { sock.ws?.on?.('CB:ack,class:message', onAck); } catch {}
    try { sock.ev?.on?.('messages.update', onUpdate); } catch {}
    // No ws (or no ack listener support): do not fake-verify — resolve as
    // unverified so the caller reports it honestly instead of claiming success.
    if (!sock?.ws?.on) finish({ ok: false, error: 'no-ack-channel' });
  });
}
export default {
  name: 'upstatus', aliases: ['ups', 'statusup'],
  desc: 'Upload a replied photo/video to WhatsApp Status in original quality with a title',
  ownerOnly: true,
  async run(ctx) {
    const { sock, jid, m, args, reply, isOwner, isSudo } = ctx;
    if (!isOwner && !isSudo) return reply('❌ Owner only.');
    const context = getContext(m?.message);
    const media = context?.quotedMessage ? getMedia(context.quotedMessage) : null;
    if (!media) return reply('📤 *HD STATUS UPLOADER*\n\nPhoto/video එකකට reply කරලා title එකත් එක්ක command එක යවන්න.\n\nExamples:\n.upstatus My New Photo\n.upstatus Night Vibes 🌙\n\nImage/video files document විදිහට එව්වත් support කරනවා.');
    if (media.type === 'document') return reply('❌ මේ document එක image/video එකක් නෙවෙයි. PDF හෝ වෙනත් document එකක් photo/video status එකක් විදිහට upload කරන්න බැහැ.');
    const title = titleFrom(args);
    try {
      await sock.sendMessage(jid, { react: { text: '⏳', key: m.key } }).catch(() => {});
      const buffer = await download(media.node, media.downloadType || media.type);
      const mime = String(media.node.mimetype || (media.type === 'image' ? 'image/jpeg' : 'video/mp4'));
      const caption = title ? { caption: title } : {};
      const payload = media.type === 'image'
        ? { image: buffer, mimetype: mime, ...caption }
        : { video: buffer, mimetype: mime, gifPlayback: false, ...caption };
      const viewers = getViewers(sock);
      if (!viewers.length) {
        throw new Error('WhatsApp contact list has not synced yet. Wait for contact sync after reconnecting, then try again.');
      }

      // @dnuzi/baileys documents sendStatus() for status stories.
      // Do not fall back to a fabricated self-JID or a normal chat send.
      // sent.key.id alone is NOT proof WhatsApp accepted it — wait for the
      // server ack for that id and only claim success on a clean ack.
      const sent = await sock.sendStatus(payload, { statusJidList: viewers });
      if (!sent?.key?.id) {
        throw new Error('WhatsApp did not return a status message ID; upload cannot be confirmed.');
      }
      const ack = await waitForAck(sock, sent.key.id, 15000);
      if (!ack.ok) {
        if (ack.error === 'timeout') throw new Error('WhatsApp did not confirm the status (no server ack within 15s). Not uploaded.');
        if (ack.error === 'no-ack-channel') throw new Error('Could not verify the status upload (no ack channel). Not confirmed as uploaded.');
        throw new Error('WhatsApp rejected the status (server ack error ' + ack.error + '). Not uploaded.');
      }
      await sock.sendMessage(jid, { react: { text: '✅', key: m.key } }).catch(() => {});
      return reply('✅ *WhatsApp Status Uploaded*' + (title ? '\n📝 *Title:* ' + title : '') + '\n🖼️ *Type:* ' + (media.type === 'image' ? 'HD Photo' : 'HD Video') + '\n✦ Original media quality preserved where WhatsApp allows.');
    } catch (error) {
      await sock.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {});
      return reply('❌ *Status upload failed:* ' + String(error?.message || error).slice(0, 240));
    }
  }
};