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
function getViewers(sock, config) {
  const source = sock.contacts || sock.store?.contacts || {};
  const entries = source instanceof Map ? [...source.entries()] : Object.entries(source);
  // Audience MUST be homogeneous: all @s.whatsapp.net (PN). Mixing
  // @lid and PN in one status stanza is what upstream Baileys #2794 /
  // PR #2841 says WhatsApp "drops or rejects with 400 / 479" — and
  // Dnuz 0.1.8 has no resolver for it, so the caller must keep the
  // list single-domain. LID contacts are dropped here (PN is the
  // domain the owner/bot JIDs use).
  const jids = entries.map(([jid, contact]) => contact?.id || jid).filter(jid => typeof jid === 'string' && jid.endsWith('@s.whatsapp.net') && !jid.startsWith('status@'));
  const out = [...new Set(jids)];
  // Fallback: sock.contacts is only filled by contacts.upsert /
  // messaging-history.set, so it can be empty right after a restart
  // (that is the "contact list has not synced yet" failure). The owner
  // number and the bot number are always known, so the audience is
  // never empty.
  const toJid = (n) => {
    const d = String(n || '').replace(/\D/g, '');
    return d ? d + '@s.whatsapp.net' : null;
  };
  for (const n of (config?.owners || [])) { const j = toJid(n); if (j && !out.includes(j)) out.push(j); }
  const botJid = toJid(config?.number);
  if (botJid && !out.includes(botJid)) out.push(botJid);
  // Last resort: the bot's own connected JID (always known after connect).
  const ownRaw = String(sock.user?.id || sock.user?.phoneNumber || '');
  const ownNum = ownRaw.split(':')[0].split('@')[0].replace(/\D/g, '');
  const ownJid = ownNum ? ownNum + '@s.whatsapp.net' : null;
  if (ownJid && !out.includes(ownJid)) out.push(ownJid);
  return out;
}
// Arm an ack capture BEFORE sending. sendStatus only relays the
// stanza and returns a locally-generated id — that id alone does NOT
// prove WhatsApp accepted the status (the "Uploaded" reply was a fake
// success). The server replies <ack id=... class="message">, optionally
// with error="400|479|463". This starts listening immediately (so no
// ack is missed) and returns { waitFor(id), cleanup() } so the caller
// can look the ack up once sendStatus resolves with the id.
// waitFor returns the ack node, null on timeout (not verified), or
// { skipped: true } when there is no ws to listen on.
function armAckCapture(sock) {
  const ackById = new Map();
  const onAck = (node) => { if (node?.attrs?.id) ackById.set(node.attrs.id, node); };
  const onUpdate = (updates) => {
    for (const u of updates || []) {
      if (u?.key?.id && u?.update?.status === 0) {
        ackById.set(u.key.id, { error: u.update?.messageStubParameters?.[0] });
      }
    }
  };
  let done = false;
  const cleanup = () => {
    if (done) return; done = true;
    try { sock.ws?.off?.('CB:ack,class:message', onAck); } catch {}
    try { sock.ev?.off?.('messages.update', onUpdate); } catch {}
  };
  const available = typeof sock?.ws?.on === 'function';
  if (available) {
    try { sock.ws.on('CB:ack,class:message', onAck); } catch {}
    try { sock.ev?.on?.('messages.update', onUpdate); } catch {}
  }
  const waitFor = (id, timeoutMs = 15000) => new Promise((resolve) => {
    if (!available) return resolve({ skipped: true });
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (ackById.has(id) || Date.now() - t0 > timeoutMs) {
        clearInterval(timer);
        resolve(ackById.get(id) ?? null);
      }
    }, 50);
  });
  return { waitFor, cleanup, available };
}
function titleFrom(args) {
  return (Array.isArray(args) ? args.join(' ') : String(args || '')).replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
}
export default {
  name: 'upstatus', aliases: ['ups', 'statusup'],
  desc: 'Upload a replied photo/video to WhatsApp Status in original quality with a title',
  ownerOnly: true,
  async run(ctx) {
    const { sock, jid, m, args, reply, isOwner, isSudo, config } = ctx;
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
      const viewers = getViewers(sock, config);
      if (!viewers.length) {
        throw new Error('WhatsApp contact list has not synced yet. Wait for contact sync after reconnecting, then try again.');
      }

      // @dnuzi/baileys documents sendStatus() for status stories.
      // Do not fall back to a fabricated self-JID or a normal chat send.
      // addressing_mode 'pn' is REQUIRED here: Dnuz defaults the status
      // sender identity to meLid whenever the account has a LID, even
      // when the whole audience is @s.whatsapp.net — that mixed
      // LID-sender + PN-audience stanza is what WhatsApp drops or
      // rejects with 400/479 (upstream #2794). Forcing 'pn' makes the
      // sender identity meId, matching the all-PN audience.
      // The ack capture MUST be armed BEFORE sending — sendStatus only
      // relays the stanza and returns a locally-generated id, which
      // proves nothing. Only a clean server ack proves acceptance.
      const ackCapture = armAckCapture(sock);
      const sent = await sock.sendStatus(payload, { statusJidList: viewers, additionalAttributes: { addressing_mode: 'pn' } });
      if (!sent?.key?.id) {
        ackCapture.cleanup();
        throw new Error('WhatsApp did not return a status message ID; upload cannot be confirmed.');
      }
      const ack = await ackCapture.waitFor(sent.key.id, 15000);
      ackCapture.cleanup();
      if (!ack) {
        throw new Error('Status NOT confirmed — no server ack in 15 s. Not assuming uploaded.');
      }
      if (ack.skipped) {
        // No ws to listen on: fall back to the id check, but say so
        // instead of claiming a verified upload.
        await sock.sendMessage(jid, { react: { text: '✅', key: m.key } }).catch(() => {});
        return reply('✅ *WhatsApp Status Sent*' + (title ? '\n📝 *Title:* ' + title : '') + '\n🖼️ *Type:* ' + (media.type === 'image' ? 'HD Photo' : 'HD Video') + '\n👥 *Viewers:* ' + viewers.length + '\n⚠️ Server ack could not be verified on this connection.');
      }
      if (ack.attrs?.error || ack.error) {
        const code = ack.attrs?.error ?? ack.error;
        throw new Error('WhatsApp rejected the status (server ack error ' + code + '). Not uploaded.');
      }
      await sock.sendMessage(jid, { react: { text: '✅', key: m.key } }).catch(() => {});
      return reply('✅ *WhatsApp Status Uploaded*' + (title ? '\n📝 *Title:* ' + title : '') + '\n🖼️ *Type:* ' + (media.type === 'image' ? 'HD Photo' : 'HD Video') + '\n👥 *Viewers:* ' + viewers.length + '\n✦ Original media quality preserved where WhatsApp allows.');
    } catch (error) {
      await sock.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {});
      return reply('❌ *Status upload failed:* ' + String(error?.message || error).slice(0, 240));
    }
  }
};
