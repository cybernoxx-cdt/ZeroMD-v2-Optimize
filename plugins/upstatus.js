// GOD VOIP MD — HD WhatsApp Status uploader
// Reply to an image/video with: .upstatus Your title here
// Or post a text status: .upstatus Your text here (no reply needed)
import { downloadContentFromMessage } from 'supunfernando-vip-baileys';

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
  if (!node?.url && !node?.directPath) throw new Error('No media download path found.');
  const stream = await downloadContentFromMessage(node, type);
  const chunks = []; let total = 0;
  for await (const part of stream) {
    total += part.length;
    if (total > MAX_MEDIA_BYTES) throw new Error('Media file exceeds the 100 MB limit.');
    chunks.push(Buffer.from(part));
  }
  const buffer = Buffer.concat(chunks);
  if (!buffer.length) throw new Error('Media file is empty.');
  return buffer;
}
// After a clean server ack, verify the status ACTUALLY published: the
// server fans your own status back to you via status@broadcast (index.js
// caches it — getCachedStatus). A clean ack only proves the stanza
// reached the server; the status can still fail to publish (audience
// not resolving server-side) while the ack stays clean — that is the
// fake-success reported live 2026-12-17 (ack OK, no status anywhere).
// Poll the cache for the sent ID; the echo is the only proof the status
// is live. Video statuses take a few seconds to process server-side, so
// allow up to 30s. Exported for the integration test.
export async function waitForStatusEcho(getCachedStatus, messageId, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (getCachedStatus && getCachedStatus(messageId)) return true;
    } catch {}
    await new Promise(r => setTimeout(r, 1000));
  }
  return false;
}
// Build the audience from the synced contacts cache. Prefer the LID when
// WhatsApp supplied one, otherwise the PN JID. The audience is passed to
// sock.sendStatus as the recipient JID list (see the send block below);
// the sender's own IDs are excluded.
//
// OWNER FIX (2026-12-17): the status published (other numbers could see
// it) but the OWNER (94707085822) could not see it in his Updates tab.
// Root cause: the owner is in the audience only as his LID (the
// LID-preference above), and that LID does not resolve back to him
// server-side, so the status is never delivered to his phone. Always
// include the owner as a PN too — the PN is the identity his phone
// actually uses, so he is guaranteed to see his own status. Exported
// for the integration test.
export function resolveStatusJidList(sock, ownerPn) {
  const sources = [sock.contacts, sock.store?.contacts].filter(Boolean);
  const entries = [];
  for (const source of sources) {
    if (source instanceof Map) entries.push(...source.entries());
    else if (typeof source === 'object') entries.push(...Object.entries(source));
  }

  const ownIds = new Set([
    sock.user?.id,
    sock.user?.lid,
    sock.authState?.creds?.me?.id,
    sock.authState?.creds?.me?.lid
  ].filter(value => typeof value === 'string').map(value =>
    value.replace(/:[0-9]+(?=@)/, '').split('@')[0]
  ));

  const viewers = new Set();
  const normalize = value => typeof value === 'string'
    ? value.trim().replace(/:[0-9]+(?=@)/, '')
    : '';

  for (const [key, contact] of entries) {
    const candidates = [
      contact?.lid,
      contact?.id,
      contact?.jid,
      key,
      contact?.phoneNumber,
      contact?.pn,
      contact?.remoteJidAlt
    ].map(normalize).filter(Boolean);

    // Prefer the LID when WhatsApp supplied one; otherwise use the PN JID.
    const jid = candidates.find(value => value.endsWith('@lid'))
      || candidates.find(value => value.endsWith('@s.whatsapp.net'));
    if (!jid) continue;
    if (ownIds.has(jid.split('@')[0])) continue;
    viewers.add(jid);
  }

  // The owner must always see his own status: add his PN explicitly.
  // (His LID may already be in the list; the PN is the fallback his
  // phone actually resolves. If the mixed audience ever 479s, the ack
  // waiter below reports it and this line is the first suspect.)
  const ownerDigits = String(ownerPn || '').replace(/[^0-9]/g, '');
  if (ownerDigits) {
    const ownerJid = ownerDigits + '@s.whatsapp.net';
    if (!ownIds.has(ownerDigits)) viewers.add(ownerJid);
  }
  return [...viewers];
}

function titleFrom(args) {
  return (Array.isArray(args) ? args.join(' ') : String(args || '')).replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 500);
}
// relayMessage() only proves the stanza was written to the socket, not that
// WhatsApp accepted it — so a dropped/rejected status still reports
// "Uploaded" (fake success). Arm this BEFORE sending and wait for the
// server ack for the sent message id: a clean ack means accepted, an ack
// error (400/479/463) means rejected, a timeout means unverified.
function createAckWaiter(sock) {
  const pending = new Map();
  let waiter = null;
  let closed = false;
  let timer = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    try { sock.ws?.off?.('CB:ack,class:message', onAck); } catch {}
    try { sock.ev?.off?.('messages.update', onUpdate); } catch {}
  };
  const deliver = (id, result) => {
    if (!id) return;
    if (waiter && waiter.id === String(id)) {
      const current = waiter;
      waiter = null;
      cleanup();
      current.resolve(result);
      return;
    }
    pending.set(String(id), result);
    if (pending.size > 100) pending.delete(pending.keys().next().value);
  };
  const onAck = (node) => {
    const attrs = node?.attrs || {};
    if (!attrs.id) return;
    deliver(attrs.id, attrs.error
      ? { ok: false, error: String(attrs.error) }
      : { ok: true });
  };
  const onUpdate = (updates) => {
    for (const update of updates || []) {
      const id = update?.key?.id;
      if (!id) continue;
      const state = update?.update?.status;
      if (state === 'ERROR' || update?.update?.messageStubParameters?.length) {
        const code = update?.update?.messageStubParameters?.[0];
        deliver(id, { ok: false, error: code ? String(code) : 'server-error' });
      }
    }
  };

  if (!sock?.ws?.on) {
    return {
      wait: async () => ({ ok: false, error: 'no-ack-channel' }),
      cancel: () => {}
    };
  }
  sock.ws.on('CB:ack,class:message', onAck);
  sock.ev?.on?.('messages.update', onUpdate);

  return {
    wait: (messageId, timeoutMs = 15000) => {
      const id = String(messageId);
      if (pending.has(id)) {
        const result = pending.get(id);
        pending.delete(id);
        cleanup();
        return Promise.resolve(result);
      }
      return new Promise((resolve) => {
        waiter = { id, resolve };
        timer = setTimeout(() => {
          waiter = null;
          cleanup();
          resolve({ ok: false, error: 'timeout' });
        }, timeoutMs);
      });
    },
    cancel: cleanup
  };
}
export default {
  name: 'upstatus', aliases: ['ups', 'statusup'],
  desc: 'Upload a replied photo/video to WhatsApp Status in original quality with a title',
  ownerOnly: true,
  async run(ctx) {
    const { sock, jid, m, args, reply, isOwner, isSudo, getCachedStatus } = ctx;
    if (!isOwner && !isSudo) return reply('❌ Owner only.');
    const context = getContext(m?.message);
    const media = context?.quotedMessage ? getMedia(context.quotedMessage) : null;
    const title = titleFrom(args);
    // Text status: no quoted media, but text was given — post it as a text status.
    const isTextStatus = !media && !!title;
    if (!media && !isTextStatus) return reply('📤 *HD STATUS UPLOADER*\n\nReply to a photo/video with a title, or send text with the command for a text status.\n\nExamples:\n.upstatus My New Photo\n.upstatus Night Vibes 🌙\n\nDocuments sent as image/video are also supported.');
    if (media?.type === 'document') return reply('❌ This document is not an image or video. A PDF or other document cannot be uploaded as a photo/video status.');
    try {
      await sock.sendMessage(jid, { react: { text: '⏳', key: m.key } }).catch(() => {});
      // supunfernando-vip-baileys sendStatus(content, recipientJids, options):
      // content is the message content object ({ image, video, text, caption, ... });
      // the recipient JID list IS the audience (passed through as statusJidList).
      // options.audience === 'close_friends' adds statusAudienceMetadata; there is
      // no other audience option — the JID list decides who sees it.
      let payload;
      let label;
      if (isTextStatus) {
        payload = { text: title };
        label = 'Text';
      } else {
        const buffer = await download(media.node, media.downloadType || media.type);
        const mime = String(media.node.mimetype || (media.type === 'image' ? 'image/jpeg' : 'video/mp4'));
        const caption = title ? { caption: title } : {};
        payload = media.type === 'image'
          ? { image: buffer, mimetype: mime, ...caption }
          : { video: buffer, mimetype: mime, gifPlayback: false, ...caption };
        label = media.type === 'image' ? 'HD Photo' : 'HD Video';
      }
      const viewers = resolveStatusJidList(sock, ctx.config?.number);
      if (!viewers.length) {
        throw new Error('No synced WhatsApp contacts (PN or LID) were found. Let WhatsApp finish syncing chats and contacts, then retry.');
      }

      // USync pre-flight: verify the audience actually has devices BEFORE
      // sending. Zero devices = the fan-out collapses to self-only and the
      // server 479s — abort with a clear message instead of a doomed stanza.
      // A pre-flight QUERY failure is best-effort: proceed and let the
      // ack waiter be the verdict.
      let deviceCount = -1;
      try {
        const devices = await sock.getUSyncDevices(viewers, true, false);
        deviceCount = Array.isArray(devices) ? devices.length : 0;
      } catch (e) {
        console.log('[UPSTATUS] USync pre-flight failed (proceeding, ack will decide):', e?.message || e);
      }
      if (deviceCount === 0) {
        throw new Error('No devices found for your contacts (USync returned none). WhatsApp would reject the status (479). Let contacts finish syncing, then retry.');
      }
      const ackWaiter = createAckWaiter(sock);
      let sent;
      try {
        // sock.sendStatus delegates to sendMessage('status@broadcast',
        // payload, { statusJidList: viewers }) with the socket's own
        // userJid + meLid + addressingMode handling intact.
        sent = await sock.sendStatus(payload, viewers);
      } catch (sendError) {
        ackWaiter.cancel();
        throw sendError;
      }
      if (!sent?.key?.id) {
        ackWaiter.cancel();
        throw new Error('WhatsApp did not return a status message ID; upload cannot be confirmed.');
      }
      const ack = await ackWaiter.wait(sent.key.id, 15000);
      if (!ack.ok) {
        if (ack.error === 'timeout') throw new Error('WhatsApp did not confirm the status (no server ack within 15s). Not uploaded.');
        if (ack.error === 'no-ack-channel') throw new Error('Could not verify the status upload (no ack channel). Not confirmed as uploaded.');
        throw new Error('WhatsApp rejected the status (server ack error ' + ack.error + '). Not uploaded.');
      }
      // Ack is clean — but the ack only proves the stanza reached the
      // server, NOT that the status published (fake success, 2026-12-17:
      // clean ack, no status anywhere). Wait for the status to echo back
      // via status@broadcast — that is the only proof it is live.
      const echoed = await waitForStatusEcho(getCachedStatus, sent.key.id, 30000);
      if (!echoed) {
        console.log('[UPSTATUS] Clean ack but the status never echoed back — publication NOT confirmed for', sent.key.id);
        throw new Error('WhatsApp accepted the status but it did not appear back in the feed within 30s — publication not confirmed. Check your Status tab; if it is missing, the audience did not resolve on WhatsApp\u2019s side. Not reported as uploaded.');
      }
      await sock.sendMessage(jid, { react: { text: '✅', key: m.key } }).catch(() => {});
      return reply('✅ *WhatsApp Status Uploaded*' + (title ? '\n📝 *Title:* ' + title : '') + '\n🖼️ *Type:* ' + label + '\n✦ Original media quality preserved where WhatsApp allows.');
    } catch (error) {
      await sock.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {});
      return reply('❌ *Status upload failed:* ' + String(error?.message || error).slice(0, 240));
    }
  }
};
