// Connect notice delivery (@dnuzi/baileys 0.2.3).
// Moved out of index.js so the richest-first attempt chain lives in one
// place. Contract (same as the old inline code):
// - sendConnectNotice() returns true ONLY on a real send, false otherwise.
// - 3 attempts, richest first; the guard is set ONLY on success.
// - scheduleConnectRetry() retries after 30s, up to 3 times, then stops.
// - The notice always goes to the bot session's own connected-number
//   inbox (selfJid) — never to configured owner numbers.
//
// FORMAT DECISION (Dec 17): attempt 1 is a Dnuz Button (image + body
// + MENU / ALIVE quick replies) — the richest format KNOWN to render
// in a self-chat (the same shape as the working v2 menu card). The AI
// Rich unified-response formats (sendTable / sendRichMessage) render as
// Meta-AI-style botForwardedMessage payloads; whether WhatsApp renders
// one in a self-chat is UNVERIFIED without a live test, so they are NOT
// in the default chain.
// sendConnectNoticeAiRich() below is a clearly marked optional variant —
// try it live once, and only promote it to attempt 1 if the self-chat
// screenshot shows it rendered.
import { Button } from '@dnuzi/baileys';
import { prepareButtonImage } from './dnuz-compat.js';

export const CONNECT_BODY = '⚡ *ZERO MD v2 — Connected* ⚡\n\n✅ Bot is now online and ready!\n\n🤖 Version: v2.0.0 • Optimized\n📡 Engine: @dnuzi/baileys 0.2.3\n🎙️ VoIP Calls: Ready\n⚡ Response: Ultra Fast\n\n📋 Tap MENU below to begin';
export const CONNECT_FOOTER = '▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱';
export const DEFAULT_CONNECT_IMAGE_URL = 'https://file.dnuz.top/kz3402.jpeg';

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const RETRY_DELAY_MS = 30000;
const MAX_RETRIES = 3;

let connectNoticeSent = false;
let connectRetryCount = 0;
let connectRetryTimer = null;

export function isConnectNoticeSent() {
    return connectNoticeSent;
}

export function markConnectNoticeSent() {
    connectNoticeSent = true;
}

async function downloadConnectImage(imageUrl) {
    try {
        const response = await fetch(imageUrl, {
            redirect: 'follow',
            signal: AbortSignal.timeout(15000),
            headers: { 'user-agent': 'Zero-MD/2.0' },
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const contentLength = Number(response.headers.get('content-length') || 0);
        if (contentLength > MAX_IMAGE_BYTES) throw new Error('Connect image exceeds 12 MB');
        const imageBuffer = Buffer.from(await response.arrayBuffer());
        if (!imageBuffer.length || imageBuffer.length > MAX_IMAGE_BYTES) {
            throw new Error('Invalid or oversized connect image');
        }
        const isJpeg = imageBuffer[0] === 0xff && imageBuffer[1] === 0xd8 && imageBuffer[2] === 0xff;
        if (!isJpeg) throw new Error('Connect image URL did not return a valid JPEG');
        return imageBuffer;
    } catch (error) {
        console.log('[CONNECT IMAGE] Download failed:', error?.message || error);
        return null;
    }
}

export async function sendConnectNotice(sock, selfJid, opts = {}) {
    const prefix = opts.prefix || '.';
    const imageUrl = opts.imageUrl || DEFAULT_CONNECT_IMAGE_URL;
    const imageBuffer = await downloadConnectImage(imageUrl);

    if (imageBuffer) {
        // Attempt 1 (richest KNOWN-good): Button card — image + body +
        // MENU / ALIVE quick replies. Same shape as the working menu card.
        // Dnuz Button.setImage() takes a URL, not a Buffer (no internal
        // upload), so the image is uploaded first via prepareButtonImage.
        try {
            const headerImage = await prepareButtonImage(sock, imageBuffer);
            const notice = new Button(sock)
                .setBody(CONNECT_BODY)
                .setFooter(CONNECT_FOOTER)
                .setImage(headerImage.url, headerImage)
                .reply('📋 𝐌𝐄𝐍𝐔', `${prefix}menu`)
                .reply('🌧️ 𝐀𝐋𝐈𝐕𝐄', `${prefix}alive`);
            await notice.send(selfJid);
            return true;
        } catch (error) {
            console.log('[CONNECT] Button card failed; retrying image card:', error?.message || error);
        }

        // Attempt 2: plain image card, no buttons.
        try {
            await sock.sendMessage(selfJid, {
                image: imageBuffer,
                mimetype: 'image/jpeg',
                caption: CONNECT_BODY + '\n\n' + CONNECT_FOOTER,
            });
            return true;
        } catch (error) {
            console.log('[CONNECT] Image card failed; retrying text:', error?.message || error);
        }
    }

    // Attempt 3: plain text.
    try {
        await sock.sendMessage(selfJid, { text: CONNECT_BODY + '\n\n' + CONNECT_FOOTER });
        return true;
    } catch (error) {
        console.log('[CONNECT] Notice delivery failed:', error?.message || error);
        return false;
    }
}

// Retry the connect notice after a delay when every attempt failed.
// The guard is only set on success, so a reconnect retries too.
export function scheduleConnectRetry(sock, selfJid, opts = {}) {
    if (connectNoticeSent || connectRetryCount >= MAX_RETRIES) return;
    connectRetryCount++;
    if (connectRetryTimer) clearTimeout(connectRetryTimer);
    connectRetryTimer = setTimeout(async () => {
        if (connectNoticeSent) return;
        const label = opts.label ? opts.label + ' ' : '';
        console.log(`${label}🔄 Retrying connect notice (attempt ${connectRetryCount + 1}/4)...`);
        try {
            const sent = await sendConnectNotice(sock, selfJid, opts);
            if (sent) {
                connectNoticeSent = true;
                console.log(`${label}📬 Connect notice sent to ${selfJid}`);
            } else {
                scheduleConnectRetry(sock, selfJid, opts);
            }
        } catch {
            scheduleConnectRetry(sock, selfJid, opts);
        }
    }, RETRY_DELAY_MS);
    if (typeof connectRetryTimer.unref === 'function') connectRetryTimer.unref();
}

// ─── OPTIONAL AI RICH VARIANT — NOT in the default chain ─────────────
// Same text as the Button notice, but as an AI Rich table (Meta-AI-style
// unified response via Dnuz's sendTable). Rendering in a self-chat is
// UNVERIFIED — WhatsApp may show it, show it as a plain fallback, or
// drop it. Live-test once and check the screenshot before promoting it.
// Returns true only on a real send (relay did not throw).
// NOTE: Dnuz has NO sendTableV2 — sendTable(jid, title, headers, rows,
// quoted, opts) is the equivalent, and it takes no text/footer params,
// so the body/footer travel only as table rows here.
export async function sendConnectNoticeAiRich(sock, selfJid, opts = {}) {
    if (typeof sock?.sendTable !== 'function') {
        throw new Error('sendTable is not available on this socket');
    }
    const headers = ['Status', 'Detail'];
    const rows = [
        ['Bot', 'Online ✅'],
        ['Version', 'v2.0.0 Optimized'],
        ['Engine', '@dnuzi/baileys 0.2.3'],
        ['VoIP', 'Ready'],
        ['Response', 'Ultra Fast'],
    ];
    await sock.sendTable(selfJid, '⚡ ZERO MD v2 — Connected ⚡', headers, rows, null);
    return true;
}
