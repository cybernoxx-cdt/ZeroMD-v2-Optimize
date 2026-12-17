// Zero MD v2 — WhatsApp Status uploader (.upstatus)
// Reply to an image/video with: .upstatus Your title here
//
// METHOD (deep research 2026-12-17, baileys.wiki + upstream Baileys 7.2.3):
//   sock.sendMessage('status@broadcast',
//     { image|video, caption, contextInfo: { featureEligibilities: { canBeReshared: true } } },
//     { broadcast: true, statusJidList: audience })
// statusJidList is REQUIRED in Baileys 7.x — it IS the delivery list
// (omitted/empty = invisible). It is built here from the bot's live
// contact cache (sock.contacts, bound by index.js from contacts.upsert /
// messaging-history), group participants, the owner numbers (always, so
// the owner can see it) and the bot's own JID (so it appears in My
// Status). The account's Status privacy list (whitelist/blacklist) is
// applied on top via a status IQ query. There is no API to fetch the
// phone's contact book, so the list only grows as the bot sees contacts.
//
// HD / QUALITY (research finding — be honest about this):
// WhatsApp Help Center: "HD media isn't supported for statuses" and
// status quality "may be lower than the original". WhatsApp re-encodes
// status media server-side; NO proto flag disables it, and the chat HD /
// HEVC dual-upload association is REJECTED with 400 for status — so this
// plugin never uses it. The only lever is a clean pre-encode: MP4, H.264
// High, yuv420p, AAC, 9:16 canvas. Two measured approaches conflict —
// StatusClear measured >~1.4 Mbps re-encoded down to 360x640 and
// recommends 720x1280 at <=1.3 Mbps, while SeavxBot recommends a
// 1080x1920 ~6 Mbps clean master. This plugin uses the clean-master
// approach (1080x1920 max, CRF 18, same as v1) — if a posted status
// looks blurry, try the 720p / 1.3 Mbps variant (one-line change in
// prepareVideo: scale 720:1280, -b:v 1300k -maxrate 1300k).
// Photos are sent from the original buffer (no re-encode) so WhatsApp's
// re-encode starts from the cleanest input.
//
// ADDRESSING (research finding — Dnuz-specific):
// Upstream PR #2841 (issue #2794) resolves status recipients to LID and
// keeps the audience homogeneous (LID audience + sender LID, PN audience
// + sender PN); mixed LID + unmapped-PN audiences are what the server
// rejects with 400/479. Dnuz 0.1.8 does NOT contain #2841 (verified in
// node_modules: no status-broadcast resolution; its messages-send.js
// defaults addressing_mode to 'lid' and reads additionalAttributes
// FIRST). So on Dnuz the audience is built as pure PN and the sender
// identity is forced to PN via additionalAttributes, giving a
// homogeneous PN stanza — the same approach that fixed the 400 on
// Elaina. If the server rejects with 479, the plugin retries owner-only;
// if that also fails the stanza is invalid on this library version.
//
// LIMITS: video <=90s (official, still current) — longer videos are
// split into 90s parts posted in order (WhatsApp only shares the first
// 90s, it does not split). Caption capped at 700 chars (sources disagree
// 700 vs 1024; 700 is safe on both). Text status 700 chars. 24h expiry.
//
// VERIFICATION: relayMessage only writes the stanza to the socket, so a
// resolved sendMessage proves NOTHING. After every send this plugin
// waits for the server <ack> for the message id (sock.waitForMessage).
// Only a clean ack counts as success — then the dispatcher's react and
// nothing else. No ack / ack with an error = error reply. There is
// deliberately NO success message.
import { downloadContentFromMessage } from '@dnuzi/baileys';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';

// WhatsApp status video: re-encode to WhatsApp-safe H.264/AAC (max
// 1080x1920, CRF 18) with a real thumbnail + dimensions. Raw document
// videos (HEVC/TikTok exports) render black on the sender's own status.
// Longer than 90s splits into 90s parts posted in order.
const STATUS_VIDEO_MAX_SECONDS = 90;
const STATUS_ACK_TIMEOUT_MS = 25000;

async function prepareVideo(buffer, secondsHint) {
    const ffmpeg = ffmpegPath;
    if (!ffmpeg) throw new Error('FFmpeg unavailable for status video.');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zero-status-'));
    const input = path.join(dir, 'input.media');
    await fs.writeFile(input, buffer);
    const run = (args) => new Promise((resolve, reject) => {
        const child = spawn(ffmpeg, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        let err = '';
        child.stderr.on('data', d => { err = (err + d.toString()).slice(-4000); });
        child.once('error', reject);
        child.once('close', code => resolve({ code, err }));
    });
    try {
        const probe = await run(['-i', input]);
        const durMatch = probe.err.match(/Duration: (\d+):(\d+):([\d.]+)/);
        const seconds = durMatch
            ? Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3])
            : Number(secondsHint || 0) || STATUS_VIDEO_MAX_SECONDS;
        // Audio: parse the stream line for presence, channel count and
        // sample rate. Some phone-downloaded videos carry a non-standard
        // channel layout (e.g. '2 channels (LFE+LFE2)' — two sub-bass
        // channels, no front speaker). libswresample's sane_layout()
        // rejects such layouts, so ANY rematrixing filter (aresample,
        // pan, aformat, -ac 2) fails with "Input channel layout ... is
        // not supported" / "Error reinitializing filters!".
        // Fix: relabel the audio to a STANDARD layout of the same
        // channel count BEFORE decoding, with the -channel_layout input
        // option (placed before -i). The decoder then hands the filter
        // clean stereo/mono/5.1, and SWR never sees the insane layout.
        // The layout MUST match the channel count, or ffmpeg refuses
        // the input ("Specified channel layout 'stereo' has 2 channels,
        // but input has 1 channels").
        // NOTE: a pure index pan (pan=stereo|c0=c0|c1=c1) does NOT fix
        // this on this ffmpeg build — the pan filter itself fails with
        // the same SWR error ("Failed to configure input pad on
        // Parsed_pan_0"), verified live. The input override is the fix.
        const audioLine = (probe.err.match(/Stream #\d+:\d+.*Audio:[^\n]*/) || [])[0] || '';
        const hasAudio = audioLine.length > 0;
        let channels = 2, sampleRate = 44100;
        if (hasAudio) {
            const chMatch = audioLine.match(/(\d+)\s*channels/);
            if (chMatch) channels = Number(chMatch[1]);
            else if (/stereo/.test(audioLine)) channels = 2;
            else if (/mono/.test(audioLine)) channels = 1;
            else if (/5\.1/.test(audioLine)) channels = 6;
            else if (/7\.1/.test(audioLine)) channels = 8;
            else if (/5\.0/.test(audioLine)) channels = 5;
            else if (/quad/.test(audioLine)) channels = 4;
            const srMatch = audioLine.match(/(\d+)\s*Hz/);
            if (srMatch) sampleRate = Number(srMatch[1]);
        }
        const stdLayout = { 1: 'mono', 2: 'stereo', 3: '2.1', 4: 'quad', 5: '5.0', 6: '5.1', 7: '6.1', 8: '7.1' }[channels] || 'stereo';
        // Audio filter by channel count (after the layout override the
        // stream is already a standard layout): mono is upmixed to
        // stereo with a pure index pan; stereo/surround is resampled
        // and downmixed to stereo with ochl=stereo.
        const audioFilter = !hasAudio ? null
            : channels === 1 ? 'pan=stereo|c0=c0|c1=c0,aresample=44100:ochl=stereo:async=1:first_pts=0'
            : 'aresample=44100:ochl=stereo:async=1:first_pts=0';
        const parts = [];
        for (let start = 0, i = 1; start < seconds; start += STATUS_VIDEO_MAX_SECONDS, i++) {
            const output = path.join(dir, 'part' + i + '.mp4');
            const thumbPath = path.join(dir, 'thumb' + i + '.jpg');
            const partSeconds = Math.min(STATUS_VIDEO_MAX_SECONDS, seconds - start);
            const inputArgs = hasAudio ? ['-channel_layout:a:0', stdLayout] : [];
            const audioArgs = hasAudio
                ? ['-c:a', 'aac', '-b:a', '160k', '-af', audioFilter]
                : ['-an'];
            let enc = await run(['-y', '-v', 'error', ...inputArgs, '-ss', String(start), '-i', input, '-t', String(STATUS_VIDEO_MAX_SECONDS),
                '-vf', "scale='min(1080,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2",
                '-c:v', 'libx264', '-profile:v', 'high', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
                ...audioArgs, '-movflags', '+faststart', output]);
            if (enc.code !== 0) {
                console.error('[UPSTATUS] primary encode failed (channels=' + channels + ', layout=' + stdLayout + '):', enc.err);
                // Fallback: the decoder may not respect the layout
                // override (decoder-dependent). Extract the audio as raw
                // PCM — raw samples carry NO layout metadata — then
                // encode the video with that layout-free audio.
                const pcmPath = path.join(dir, 'part' + i + '-audio.pcm');
                const ext = await run(['-y', '-v', 'error', '-ss', String(start), '-i', input, '-t', String(STATUS_VIDEO_MAX_SECONDS),
                    '-map', '0:a', '-c:a', 'pcm_s16le', '-f', 's16le', pcmPath]);
                if (ext.code === 0) {
                    enc = await run(['-y', '-v', 'error', '-ss', String(start), '-i', input,
                        '-f', 's16le', '-ar', String(sampleRate), '-ac', String(channels), '-i', pcmPath,
                        '-map', '0:v', '-map', '1:a', '-t', String(STATUS_VIDEO_MAX_SECONDS),
                        '-vf', "scale='min(1080,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2",
                        '-c:v', 'libx264', '-profile:v', 'high', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
                        '-c:a', 'aac', '-b:a', '160k', '-af', audioFilter, '-movflags', '+faststart', output]);
                }
                if (enc.code !== 0) {
                    console.error('[UPSTATUS] ffmpeg encode failed (fallback also failed):', enc.err);
                    throw new Error('Status video encode failed: ' + enc.err.slice(-400));
                }
            }
            await run(['-y', '-v', 'error', '-ss', String(start + Math.min(1, partSeconds / 2)), '-i', input,
                '-frames:v', '1', '-vf', 'scale=270:-2', '-q:v', '5', thumbPath]);
            const info = await run(['-i', output]);
            const dim = info.err.match(/Video:.*? (\d{2,5})x(\d{2,5})/);
            parts.push({
                buffer: await fs.readFile(output),
                jpegThumbnail: await fs.readFile(thumbPath).catch(() => undefined),
                width: dim ? Number(dim[1]) : undefined,
                height: dim ? Number(dim[2]) : undefined,
                seconds: Math.round(partSeconds),
            });
        }
        return parts;
    } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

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
    if (!node?.url && !node?.directPath) throw new Error('Media download path not found.');
    const stream = await downloadContentFromMessage(node, type);
    const chunks = []; let total = 0;
    for await (const part of stream) {
        total += part.length;
        if (total > MAX_MEDIA_BYTES) throw new Error('The media file exceeds the 100 MB limit.');
        chunks.push(Buffer.from(part));
    }
    const buffer = Buffer.concat(chunks);
    if (!buffer.length) throw new Error('The media file is empty.');
    return buffer;
}
const normalizePn = (jid) => {
    const value = String(jid || '').trim();
    if (!value) return null;
    if (/^\d+$/.test(value)) return value + '@s.whatsapp.net';
    if (!value.endsWith('@s.whatsapp.net')) return null;
    return value.split(':')[0].split('@')[0] + '@s.whatsapp.net';
};
// statusJidList IS the delivery list: omitted/empty = invisible. Build it
// from every PN we can prove — synced contacts, group participants, the
// owner numbers (always, so the tester can see the status), and our own
// JID (so it appears in My Status). The account's real Status privacy
// list is applied on top: whitelist = only those people, blacklist =
// everyone except those. The count is never printed anywhere — it is
// not a guarantee of who can see it (WhatsApp also enforces the
// account's privacy setting server-side).
async function getViewers(sock, owners) {
    const own = normalizePn(sock.user?.id || sock.user?.phoneNumber);
    const jids = new Set(own ? [own] : []);
    for (const owner of owners || []) {
        const pn = normalizePn(owner);
        if (pn) jids.add(pn);
    }
    const source = sock.contacts || sock.store?.contacts || {};
    const entries = source instanceof Map ? [...source.entries()] : Object.entries(source);
    for (const [jid, contact] of entries) {
        for (const candidate of [contact?.phoneNumber, contact?.id, contact?.jid, jid]) {
            const pn = normalizePn(candidate);
            if (pn) jids.add(pn);
        }
    }
    try {
        const groups = await sock.groupFetchAllParticipating();
        for (const group of Object.values(groups || {})) {
            for (const participant of group?.participants || []) {
                const pn = normalizePn(participant.phoneNumber || participant.id);
                if (pn) jids.add(pn);
            }
        }
    } catch (error) {
        console.warn('[UPSTATUS] Group participant harvest failed:', error?.message || error);
    }
    try {
        const result = await sock.query({
            tag: 'iq', attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'status' },
            content: [{ tag: 'privacy', attrs: {} }]
        });
        const findList = (node) => {
            if (!node || typeof node !== 'object') return null;
            if (node.tag === 'list') return node;
            for (const child of node.content || []) { const found = findList(child); if (found) return found; }
            return null;
        };
        const list = findList(result);
        const type = list?.attrs?.type;
        const listed = new Set((list?.content || []).map(u => normalizePn(u.attrs?.jid)).filter(Boolean));
        if (type === 'whitelist' && listed.size) {
            for (const jid of [...jids]) if (jid !== own && !listed.has(jid)) jids.delete(jid);
            for (const jid of listed) jids.add(jid);
        } else if (type === 'blacklist') {
            for (const jid of listed) if (jid !== own) jids.delete(jid);
        }
        console.log('[UPSTATUS] Status privacy:', type || 'contacts', '| audience:', jids.size);
    } catch (error) {
        console.warn('[UPSTATUS] Status privacy query failed, using harvested audience:', error?.message || error);
    }
    return [...jids];
}
// Wait for the server <ack> for a sent message stanza. sendMessage only
// proves the stanza was written to the socket — the ack is the only
// bot-side proof WhatsApp accepted the status. An ack carrying an error
// attribute, or no ack within the timeout, means it was NOT posted.
async function waitForServerAck(sock, messageId) {
    if (typeof sock.waitForMessage !== 'function') {
        throw new Error('Status verification is unavailable on this session.');
    }
    const ack = await sock.waitForMessage(messageId, STATUS_ACK_TIMEOUT_MS);
    if (!ack) throw new Error('WhatsApp did not acknowledge the status upload within 25 seconds. It was not posted.');
    if (ack.tag !== 'ack') throw new Error('Unexpected server response while posting the status.');
    const error = ack.attrs?.error;
    if (error) {
        // Carry the code on the error so the caller can retry on 479
        // (SMAX_INVALID) with the owner-only audience.
        const err = new Error('WhatsApp rejected the status upload (server error ' + error + ').');
        err.ackError = String(error);
        throw err;
    }
    return ack;
}
function titleFrom(args) {
    return (Array.isArray(args) ? args.join(' ') : String(args || '')).replace(/[\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 700);
}

export default {
    name: 'upstatus',
    aliases: ['ups', 'statusup'],
    desc: 'Upload a replied photo/video to WhatsApp Status (best quality)',
    ownerOnly: true,
    reactEmojis: ['📤', '✨', '🌟'],

    async run({ sock, jid, m, args, reply, isOwner, config }) {
        // Owner-only (the dispatcher also enforces this); stay silent for
        // non-owners, never reply here.
        if (!isOwner) return;
        const context = getContext(m?.message);
        const media = context?.quotedMessage ? getMedia(context.quotedMessage) : null;
        if (!media) return reply('📤 *STATUS UPLOADER*\n\nReply to a photo/video and send the command with a title.\n\nExamples:\n.upstatus My New Photo\n.upstatus Night Vibes 🌙\n\nImage/video files sent as documents are also supported.');
        if (media.type === 'document') return reply('❌ This document is not an image/video. A PDF or other document cannot be uploaded as a photo/video status.');
        const title = titleFrom(args);
        try {
            const buffer = await download(media.node, media.downloadType || media.type);
            const mime = String(media.node.mimetype || (media.type === 'image' ? 'image/jpeg' : 'video/mp4'));
            const caption = title ? { caption: title } : {};
            const owners = config?.owners || [];
            const viewers = await getViewers(sock, owners);
            if (!viewers.length) {
                throw new Error('No Status audience found yet (no synced contacts or groups). Add the bot to a group or chat with contacts first, then try again.');
            }
            const seconds = Number(media.node.seconds || 0);
            const parts = media.type === 'video'
                ? await prepareVideo(buffer, seconds)
                : [{ buffer }];
            // ONE send for the whole audience per part (the old v1 code sent
            // one status per 120-person chunk, i.e. duplicate statuses).
            // Only an EMFILE/ENFILE error splits the audience in halves,
            // and every send is gated on the server ack — no ack, no success.
            // 479 (SMAX_INVALID) RETRY: the server rejects the whole stanza
            // when ONE recipient device is stale (a removed linked device
            // still cached — upstream 7.2.1 fixed this by not failing the
            // whole send on a refused pre-key; Dnuz 0.1.8 has no such
            // handling). On a 479, retry the SAME part with the owner-only
            // audience (own JID + owners): if that acks, the status IS
            // posted (visible to the owner + in My Status) and the full
            // audience was the problem. If it also 479s, the stanza itself
            // is invalid and the error stands.
            const minimalViewers = (() => {
                const own = normalizePn(sock.user?.id || sock.user?.phoneNumber);
                const set = new Set(own ? [own] : []);
                for (const owner of owners || []) {
                    const pn = normalizePn(owner);
                    if (pn) set.add(pn);
                }
                return [...set];
            })();
            const sendStatusPart = async (payload, audience) => {
                try {
                    // addressing_mode 'pn' is REQUIRED on Dnuz (see header):
                    // without it the relay defaults the sender-key identity
                    // to meLid while the audience is PN, and WhatsApp nacks
                    // the stanza with 400.
                    const sent = await sock.sendMessage('status@broadcast',
                        { ...payload, contextInfo: { featureEligibilities: { canBeReshared: true } } },
                        { broadcast: true, statusJidList: audience, additionalAttributes: { addressing_mode: 'pn' } });
                    const id = sent?.key?.id;
                    if (!id) throw new Error('WhatsApp returned no message key for the status upload.');
                    await waitForServerAck(sock, id);
                    console.log('[UPSTATUS] Status part posted, server acked id:', id);
                    return sent;
                } catch (error) {
                    if (/EMFILE|ENFILE|too many open files/i.test(error?.message || '') && audience.length > 10) {
                        const half = Math.ceil(audience.length / 2);
                        console.warn('[UPSTATUS] EMFILE with audience', audience.length, '- retrying in halves');
                        await sendStatusPart(payload, audience.slice(0, half));
                        await new Promise(r => setTimeout(r, 1500));
                        return sendStatusPart(payload, audience.slice(half));
                    }
                    throw error;
                }
            };
            for (let i = 0; i < parts.length; i++) {
                const part = parts[i];
                const partPayload = media.type === 'image'
                    ? { image: part.buffer, mimetype: mime, ...caption }
                    : { video: part.buffer, mimetype: 'video/mp4', gifPlayback: false,
                        jpegThumbnail: part.jpegThumbnail, width: part.width, height: part.height, seconds: part.seconds,
                        ...(parts.length > 1 ? { caption: (title ? title + ' ' : '') + '(' + (i + 1) + '/' + parts.length + ')' } : caption) };
                try {
                    await sendStatusPart(partPayload, viewers);
                } catch (error) {
                    if (error?.ackError === '479' && viewers.length > minimalViewers.length) {
                        console.log('[UPSTATUS] Full audience rejected (479), retrying owner-only:', minimalViewers.length, 'viewers');
                        try {
                            await sendStatusPart(partPayload, minimalViewers);
                            console.log('[UPSTATUS] Owner-only retry acked — status posted to owner + self only; the full audience contains a stale device.');
                        } catch (retryError) {
                            if (retryError?.ackError === '479') {
                                throw new Error('WhatsApp rejected the status upload (server error 479 — stanza validation; the owner-only retry also failed, so the stanza itself is invalid on this library version).');
                            }
                            throw retryError;
                        }
                    } else {
                        throw error;
                    }
                }
            }
            // Success = dispatcher's react only. Never a success message,
            // never an audience count, never a quality claim.
            return;
        } catch (error) {
            return reply('❌ *Status upload failed:* ' + String(error?.message || error).slice(0, 240));
        }
    }
};
