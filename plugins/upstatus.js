// GOD VOIP MD — HD WhatsApp Status uploader
// Reply to an image/video with: .upstatus Your title here
//
// Method: upstream Baileys issue #2794 / PR #2841 (§6 "ultimate" method,
// researched 2026-12-17). There is NO shipped Baileys fix for the 479
// (smax-invalid) status bug in any version/fork — PR #2841 was closed
// unmerged, and 7.2.2 does not fix it. So the fix is applied here, at
// plugin level:
//  1. resolveStatusJidList — PR #2841's exact resolver: all-LID audience,
//     own LID included, unmapped PNs FAIL LOUDLY (never a mixed PN/LID
//     list, never a silent PN fallback — a PN whose devices can't be
//     resolved via LID is what collapses the fan-out to self-only and
//     gets the stanza rejected 479).
//  2. Pre-flight getUSyncDevices — prove devices resolve BEFORE sending;
//     zero devices = abort instead of sending a doomed stanza.
//  3. Send via generateWAMessage + sock.relayMessage (caller-chosen id)
//     with addressing_mode 'lid', and verify the server ack before
//     reporting "Uploaded". (Dnuz has no awaitServerAck, so the ack is
//     captured by hand — same as before.)
import { downloadContentFromMessage, generateWAMessage, isHostedLidUser, isHostedPnUser, isLidUser, isPnUser, jidNormalizedUser } from '@dnuzi/baileys';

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
// PR #2841's resolveStatusJidList, adapted as a plugin helper (exact
// logic from the PR diff). Never send a PN the mapping store can't
// resolve — fail loudly instead of emitting a mixed list. Own LID is
// included (needed for "My status" on own devices). If the account is
// not LID-migrated (no meLid), legacy PN behaviour is kept.
async function resolveStatusJidList({ statusJidList, meLid, getLIDsForPNs }) {
  const recipients = statusJidList.map(jidNormalizedUser);
  if (!meLid) return [...new Set(recipients)];
  recipients.push(jidNormalizedUser(meLid));
  const pnRecipients = [...new Set(recipients.filter(j => isPnUser(j) || isHostedPnUser(j)))];
  const mappings = pnRecipients.length ? (await getLIDsForPNs(pnRecipients)) || [] : [];
  const lidByPn = new Map(mappings.map(({ pn, lid }) => [jidNormalizedUser(pn), jidNormalizedUser(lid)]));
  const resolved = recipients.map(jid => {
    if (isLidUser(jid) || isHostedLidUser(jid)) return jid;
    if (isPnUser(jid) || isHostedPnUser(jid)) {
      const lid = lidByPn.get(jid);
      if (!lid) throw new Error(`Could not resolve LID for status recipient ${jid} — warm the LID mapping first (a 1:1 exchange with them, or an incoming message), then retry.`);
      return lid;
    }
    throw new Error(`Invalid status recipient JID: ${jid}`);
  });
  return [...new Set(resolved)];
}
// Build the raw audience (PN JIDs) from the bot's contact cache, then
// resolve it to all-LID via resolveStatusJidList. Returns
// { viewers, realCount } — viewers is the all-LID list (own LID
// included), realCount is the number of viewers other than self.
async function buildAudience(sock, config) {
  const source = sock.contacts || sock.store?.contacts || {};
  const entries = source instanceof Map ? [...source.entries()] : Object.entries(source);
  const rawJids = entries.map(([jid, contact]) => contact?.id || jid).filter(jid => typeof jid === 'string' && (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')) && !jid.startsWith('status@'));
  const toJid = (n) => {
    const d = String(n || '').replace(/\D/g, '');
    return d ? d + '@s.whatsapp.net' : null;
  };
  const ownerPn = toJid(config?.owners?.[0]);
  const botPn = toJid(config?.number);
  const ownRaw = String(sock.user?.id || sock.user?.phoneNumber || '');
  const ownNum = ownRaw.split(':')[0].split('@')[0].replace(/\D/g, '');
  const ownPn = ownNum ? ownNum + '@s.whatsapp.net' : null;
  // Raw audience: contacts' PNs + owner/bot/own PN (the resolver turns
  // them into LIDs; unmapped ones throw). LID entries from the contact
  // cache are passed through as-is by the resolver.
  const raw = [...new Set([...rawJids, ownerPn, botPn, ownPn].filter(Boolean))];
  const meLid = sock.user?.lid || sock.authState?.creds?.me?.lid || null;
  const lidMapping = sock.signalRepository?.lidMapping;
  const viewers = await resolveStatusJidList({
    statusJidList: raw,
    meLid,
    getLIDsForPNs: (pns) => lidMapping?.getLIDsForPNs?.(pns),
  });
  const ownLidNorm = meLid ? jidNormalizedUser(meLid) : null;
  const realCount = viewers.filter(j => j !== ownLidNorm).length;
  return { viewers, realCount, meLid };
}
// Arm an ack capture BEFORE sending. relayMessage only relays the
// stanza and returns a locally-generated id — that id alone does NOT
// prove WhatsApp accepted the status (the "Uploaded" reply was a fake
// success). The server replies <ack id=... class="message">, optionally
// with error="400|479|463". This starts listening immediately (so no
// ack is missed) and returns { waitFor(id), cleanup() } so the caller
// can look the ack up once the send resolves with the id.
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
      // §6 step 1 — resolve the audience to all-LID (PR #2841). Never
      // a mixed list, never a silent PN fallback.
      const { viewers, realCount } = await buildAudience(sock, config);
      if (!viewers.length || realCount === 0) {
        throw new Error('No real status viewers yet — WhatsApp contact list has not synced. Wait for contact sync after reconnecting, then try again. (An audience of only this account is rejected by WhatsApp.)');
      }
      // §6 step 2 — pre-flight: prove the devices resolve BEFORE
      // sending. The #2794 failure mode is an empty USync device list
      // for PN contacts; an empty list here means the send would 479.
      if (typeof sock.getUSyncDevices === 'function') {
        const devices = await sock.getUSyncDevices(viewers, true, false).catch(() => null);
        if (devices && !devices.length) {
          throw new Error('USync returned zero devices for the resolved LID audience — mappings are stale; aborting instead of sending a doomed stanza. Warm the LID mapping (a 1:1 exchange with a viewer, or an incoming message), then retry.');
        }
      }
      // §6 step 3 — send via generateWAMessage + relayMessage with a
      // caller-chosen id (not sendStatus/sendMessage, which swallow the
      // ack). addressing_mode 'lid' matches the all-LID audience.
      // The ack capture MUST be armed BEFORE sending — only a clean
      // server ack proves acceptance.
      const fullMsg = await generateWAMessage('status@broadcast', payload, {
        userJid: sock.user.id,
        upload: sock.waUploadToServer,
      });
      const ackCapture = armAckCapture(sock);
      await sock.relayMessage('status@broadcast', fullMsg.message, {
        messageId: fullMsg.key.id,
        statusJidList: viewers,
        additionalAttributes: { addressing_mode: 'lid' },
      });
      const ack = await ackCapture.waitFor(fullMsg.key.id, 15000);
      ackCapture.cleanup();
      if (!ack) {
        throw new Error('Status NOT confirmed — no server ack in 15 s. Not assuming uploaded.');
      }
      if (ack.skipped) {
        // No ws to listen on: fall back to the id check, but say so
        // instead of claiming a verified upload.
        await sock.sendMessage(jid, { react: { text: '✅', key: m.key } }).catch(() => {});
        return reply('✅ *WhatsApp Status Sent*' + (title ? '\n📝 *Title:* ' + title : '') + '\n🖼️ *Type:* ' + (media.type === 'image' ? 'HD Photo' : 'HD Video') + '\n👥 *Viewers:* ' + realCount + ' (lid)' + '\n⚠️ Server ack could not be verified on this connection.');
      }
      if (ack.attrs?.error || ack.error) {
        const code = ack.attrs?.error ?? ack.error;
        throw new Error('WhatsApp rejected the status (server ack error ' + code + '). Not uploaded.');
      }
      await sock.sendMessage(jid, { react: { text: '✅', key: m.key } }).catch(() => {});
      return reply('✅ *WhatsApp Status Uploaded*' + (title ? '\n📝 *Title:* ' + title : '') + '\n🖼️ *Type:* ' + (media.type === 'image' ? 'HD Photo' : 'HD Video') + '\n👥 *Viewers:* ' + realCount + ' (lid)' + '\n✦ Original media quality preserved where WhatsApp allows.');
    } catch (error) {
      await sock.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {});
      return reply('❌ *Status upload failed:* ' + String(error?.message || error).slice(0, 240));
    }
  }
};
