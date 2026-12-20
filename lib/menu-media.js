// Resilient Zero MD menu media delivery.
// Download remote media into Buffers before handing it to Baileys. This avoids
// Baileys' "Failed to fetch stream from URL" path and gives us explicit fallbacks.
import sharp from 'sharp';
import { Button } from '@dnuzi/baileys';
import { prepareButtonImage } from './dnuz-compat.js';
import { sendReply, sendButton } from './reply.js';

const MENU_IMAGE_URL = "https://file.dnuz.top/66nz0j.png"; // ZERO MD v2 redesigned menu (teal/cyan, v2 + Optimized Version)

// Kept as a compatibility export for modules that import this helper.
// The menu now always uses the single image configured above.
export function randomMenuImage() {
    return MENU_IMAGE_URL;
}
const MENU_GIF_URL = "https://file.dnuz.top/jz91ua.mp4";
const MENU_VOICE_URL = "https://file.dnuz.top/qzro53.opus"; // production v2 menu song (user-provided)
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const MAX_AUDIO_BYTES = 24 * 1024 * 1024;
const MAX_VIDEO_BYTES = 28 * 1024 * 1024;
const cache = new Map();
// Processed (sharp rotate + JPEG encode) menu image, cached for the life
// of the process — see getMenuImage(). The SVG fallback is deterministic
// too (seed 0), so it is cached the same way.
let processedImageCache = null;
let fallbackImageCache = null;

async function downloadBuffer(url, maxBytes, attempts = 2, timeoutMs = 18000) {
    if (!url) throw new Error('URL not configured');
    const cached = cache.get(url);
    if (cached) return cached;
    // Header rotation (batch 11 pattern): file.dnuz.top's Cloudflare
    // fronting 403s the old single stub UA ('Zero-MD/1.0') from the
    // GitHub runner — the same block that broke the .set-video preload.
    // Rotate one header set per attempt instead of retrying the same
    // stub UA. The bundled menu image (lib/menu-image-data.js) means
    // this path is only a fallback now, but it must still work when used.
    const origin = (() => { try { return new URL(url).origin; } catch { return ''; } })();
    const headerSets = [
        { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36', 'accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8', 'accept-language': 'en-US,en;q=0.9', ...(origin ? { referer: origin + '/', origin } : {}) },
        { 'user-agent': 'curl/8.5.0', 'accept': '*/*' },
        { 'user-agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36', 'accept': 'image/*,*/*;q=0.8', ...(origin ? { referer: origin + '/' } : {}) },
        { 'user-agent': 'Zero-MD/1.0', 'accept': '*/*' },
    ];
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt++) {
        try {
            const response = await fetch(url, {
                redirect: 'follow',
                signal: AbortSignal.timeout(timeoutMs),
                headers: headerSets[attempt % headerSets.length]
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const declaredLength = Number(response.headers.get('content-length') || 0);
            if (declaredLength > maxBytes) throw new Error('Media exceeds size limit');
            const data = Buffer.from(await response.arrayBuffer());
            if (!data.length) throw new Error('Empty media response');
            if (data.length > maxBytes) throw new Error('Media exceeds size limit');
            cache.set(url, data);
            return data;
        } catch (error) {
            lastError = error;
            if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, 700 * (attempt + 1)));
        }
    }
    throw lastError || new Error('Media download failed');
}

function makeFallbackSvg(seed = 0) {
    const themes = [
        ['#071b2d', '#126e82', '#58d6c7'],
        ['#17132f', '#56318b', '#d6a5ff'],
        ['#101820', '#244b63', '#f4c95d'],
        ['#24131d', '#8b3152', '#ffb3c6']
    ];
    const [a, b, accent] = themes[seed % themes.length];
    return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
      <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs>
      <rect width="1280" height="720" fill="url(#g)"/>
      <circle cx="1030" cy="160" r="250" fill="${accent}" opacity=".13"/>
      <circle cx="220" cy="700" r="330" fill="${accent}" opacity=".10"/>
      <path d="M0 520 Q320 380 640 530 T1280 480 V720 H0Z" fill="#000" opacity=".16"/>
      <text x="640" y="320" text-anchor="middle" font-family="Arial,sans-serif" font-size="76" font-weight="700" fill="#fff">▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱</text>
      <text x="640" y="395" text-anchor="middle" font-family="Arial,sans-serif" font-size="30" letter-spacing="8" fill="${accent}">OFFICIAL MENU</text>
      <rect x="510" y="440" width="260" height="6" rx="3" fill="${accent}"/>
    </svg>`);
}

export async function getMenuImage() {
    // SPEED: the sharp rotate + JPEG re-encode used to run on EVERY .menu
    // even though the downloaded bytes were already cached — wasted CPU
    // on the hot path. The processed JPEG is deterministic for the
    // configured image, so cache it (and the SVG fallback) for the life
    // of the process, exactly like the raw download cache above.
    if (processedImageCache) return processedImageCache;
    // BUNDLED FIRST (batch 14): the processed menu JPEG ships in the
    // repo as base64 (lib/menu-image-data.js, same pattern as the menu
    // voice note) — the card image never depends on a runtime download
    // from file.dnuz.top, which 403s stub-UA requests from the GitHub
    // runner (the same Cloudflare block that broke the .set-video
    // preload, batch 11). A failed download used to be the only path to
    // the runtime SVG fallback; now the real artwork is always local.
    try {
        const { MENU_IMAGE_BASE64 } = await import('./menu-image-data.js');
        const bundled = Buffer.from(String(MENU_IMAGE_BASE64 || ''), 'base64');
        if (bundled.length > 1000 && bundled[0] === 0xFF && bundled[1] === 0xD8) {
            processedImageCache = bundled;
            return processedImageCache;
        }
        console.error('[MENU IMAGE] Bundled menu image invalid; trying remote download.');
    } catch (error) {
        console.error('[MENU IMAGE] Bundled menu image unavailable; trying remote download:', error?.message || error);
    }
    try {
        // Use the exact same configured menu image every time; no random rotation.
        const data = await downloadBuffer(MENU_IMAGE_URL, MAX_IMAGE_BYTES, 2, 10000);
        processedImageCache = await sharp(data).rotate().jpeg({ quality: 88 }).toBuffer();
        return processedImageCache;
    } catch (error) {
        console.error('[MENU IMAGE] Configured image unavailable; using branded fallback:', error?.message || error);
        if (!fallbackImageCache) {
            fallbackImageCache = await sharp(makeFallbackSvg(0)).jpeg({ quality: 88 }).toBuffer();
        }
        return fallbackImageCache;
    }
}

let localVoiceCache = null;
const deadUrls = new Set();
async function getMenuVoice() {
    // Bundled original menu song (Opus OGG) — plays as a real voice note.
    // The remote .mpeg sent with an ogg mimetype never played.
    if (localVoiceCache) return localVoiceCache;
    try {
        const { MENU_VOICE_BASE64 } = await import('./menu-voice-data.js');
        localVoiceCache = Buffer.from(MENU_VOICE_BASE64, 'base64');
        return localVoiceCache;
    } catch {}
    const candidates = [MENU_VOICE_URL, process.env.DEFAULT_AUDIO_URL].filter(Boolean);
    let lastError;
    for (const url of [...new Set(candidates)]) {
        if (deadUrls.has(url)) continue;
        try {
            return await downloadBuffer(url, MAX_AUDIO_BYTES, 1, 8000);
        } catch (error) {
            lastError = error;
            if (/HTTP 404/.test(error?.message || '')) deadUrls.add(url);
        }
    }
    throw lastError || new Error('No menu voice-note source configured');
}


function xmlEscape(value) {
    return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function wrapMenuText(menuText, maxChars = 52) {
    const output = [];
    for (const raw of String(menuText || '').split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) {
            output.push({ text: '', type: 'space' });
            continue;
        }
        const heading = /^\*.+\*$/.test(line);
        const cleaned = line.replace(/^\*/, '').replace(/\*$/, '').replace(/`/g, '').replace(/^>\s*/, '').trim();
        const type = heading ? 'heading' : (cleaned.startsWith('▫️') ? 'command' : 'normal');
        let remaining = cleaned;
        while (remaining.length > maxChars) {
            let cut = remaining.lastIndexOf(' ', maxChars);
            if (cut < Math.floor(maxChars * 0.55)) cut = maxChars;
            output.push({ text: remaining.slice(0, cut), type });
            remaining = (type === 'command' ? '   ' : '  ') + remaining.slice(cut).trim();
        }
        output.push({ text: remaining, type });
    }
    return output;
}

async function makeCompleteMenuImage(menuText) {
    const header = await getMenuImage();
    const width = 1080;
    const headerHeight = 430;
    const rows = wrapMenuText(menuText, 52);
    const lineHeight = 43;
    const top = 62;
    const bottom = 65;
    const panelHeight = Math.max(500, top + rows.reduce((sum, row) => sum + (row.type === 'space' ? 19 : row.type === 'heading' ? 58 : lineHeight), 0) + bottom);
    const height = headerHeight + panelHeight;

    let y = top;
    const textNodes = [];
    for (const row of rows) {
        if (row.type === 'space') {
            y += 19;
            continue;
        }
        if (row.type === 'heading') {
            y += 17;
            textNodes.push('<text x="72" y="' + y + '" font-family="Arial, Noto Sans, sans-serif" font-size="34" font-weight="700" fill="#8fe9ff">' + xmlEscape(row.text) + '</text>');
            y += 41;
            continue;
        }
        const isCommand = row.type === 'command';
        textNodes.push('<text x="76" y="' + y + '" font-family="Arial, Noto Sans, sans-serif" font-size="29" font-weight="' + (isCommand ? '500' : '400') + '" fill="#f4f7fb">' + xmlEscape(row.text) + '</text>');
        y += lineHeight;
    }

    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + panelHeight + '" viewBox="0 0 ' + width + ' ' + panelHeight + '">' +
      '<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#071b2b"/><stop offset="1" stop-color="#123d4b"/></linearGradient><linearGradient id="accent" x1="0" y1="0" x2="1" y2="0"><stop stop-color="#16b9d4"/><stop offset="1" stop-color="#7b61ff"/></linearGradient></defs>' +
      '<rect width="100%" height="100%" rx="28" fill="url(#bg)"/><rect x="0" y="0" width="' + width + '" height="12" fill="url(#accent)"/>' +
      '<rect x="48" y="30" width="984" height="' + (panelHeight - 60) + '" rx="22" fill="#0c2938" opacity=".76"/>' +
      textNodes.join('') +
      '<rect x="72" y="' + (panelHeight - 35) + '" width="936" height="4" rx="2" fill="url(#accent)" opacity=".8"/></svg>'
    );

    const headerBuffer = await sharp(header).resize(width, headerHeight, { fit: 'cover' }).jpeg({ quality: 88 }).toBuffer();
    return sharp({
        create: { width, height, channels: 3, background: '#071b2b' }
    }).composite([
        { input: headerBuffer, top: 0, left: 0 },
        { input: svg, top: headerHeight, left: 0 }
    ]).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
}


// Cache the complete menu image keyed by the menu text (Finding 2).
// The text only changes when CALL_ON flips or the command list changes,
// so rebuilding the sharp composite (resize + SVG + JPEG encode,
// ~300-800 ms) on every .call-menu is wasted CPU. Keep it small — the
// menu text has few distinct values.
const completeImageCache = new Map();
async function getCompleteMenuImage(menuText) {
    const key = String(menuText || '');
    const cached = completeImageCache.get(key);
    if (cached) return cached;
    const image = await makeCompleteMenuImage(menuText);
    if (completeImageCache.size > 8) completeImageCache.clear();
    completeImageCache.set(key, image);
    return image;
}

// Fire-and-forget the optional voice note (Finding 3): the card is the
// command's reply; the voice note must not gate it. `void` + .catch so
// a failed background send never becomes an unhandled rejection.
function sendVoiceNoteInBackground(sock, jid, m, audioPromise) {
    audioPromise.then(audio => {
        void sendReply(sock, jid, {
            audio,
            mimetype: 'audio/ogg; codecs=opus',
            ptt: true
        }, m).catch(error => {
            console.error('[MENU VOICE] Optional voice note unavailable:', error?.message || error);
        });
    }).catch(error => {
        console.error('[MENU VOICE] Optional voice note unavailable:', error?.message || error);
    });
}

// Native-flow single_select rows carry `id` — NOT `rowId` (classic
// listMessage rows use `rowId`). Dnuz passes sections verbatim into
// the single_select paramsJson (builders.js resolveNativeFlowButtons /
// Button.select), so a row sent with only `rowId` has no id for the
// WhatsApp client to echo back in the tap's paramsJson — the client
// cannot open the picker, and tapping the MENU button silently does
// nothing (live report Dec 20 ~21:01). The dispatcher's tap parser
// reads params.id (Dnuz's own extractFastText does the same), so the
// round trip only works when rows carry `id`. Emit both fields: `id`
// is what the native-flow client needs, `rowId` is kept for any
// classic-list consumer. Exported for the tap-replay test.
export function toNativeSelectSections(sections) {
    return (sections || []).map(section => ({
        title: section.title || 'COMMAND CATEGORIES',
        rows: (section.rows || []).map(row => {
            const id = String(row.id || row.rowId || '');
            return {
                title: String(row.title || ''),
                description: String(row.description || ''),
                id,
                rowId: id,
            };
        }),
    }));
}

export async function sendNativeMenuIntro(sock, jid, m, caption, sections, prefix = '.') {
    // Native list menu for the categories, with the Alive + Ping buttons
    // back ON the same card (his instruction, 2026-12-15): the list
    // selector + two quick replies in one Dnuz `Button` message (a
    // single_select nativeFlow button + two quick-reply buttons —
    // exactly 3 buttons total). The old separate ButtonV2 below the
    // card is gone.
    // Dnuz Button API: `.select(title, sections)` + `.reply(text, id)`
    // (there is no addSelection/makeSection/makeRow/addReply). Sections
    // are passed verbatim into the single_select paramsJson — so rows
    // must use the NATIVE-FLOW field name `id` (see
    // toNativeSelectSections below). Because the card also has the two
    // quick replies, Button.build() keeps the interactiveMessage
    // nativeFlow shape — a lone single_select would be downgraded to a
    // listMessage instead.
    // Dnuz Button.setImage() stores the URL verbatim (no internal
    // upload), so the cached Buffer is uploaded first via
    // prepareButtonImage (lib/dnuz-compat.js). If the card drops, the
    // fallback below (image + caption + typed lines) still reaches him.
    const rows = (sections || []).flatMap(section => section.rows || []);
    const fallbackLines = rows.map(row => row.title + ' — ' + row.rowId).join('\n');
    try {
        try {
            // NOTE (Finding 1, corrected): the image stays a cached Buffer,
            // NOT the URL. The upload happens once here via
            // prepareWAMessageMedia; the in-memory processed Buffer
            // (getMenuImage) at least skips the re-download on every .menu.
            const image = await getMenuImage();
            const headerImage = await prepareButtonImage(sock, image);
            const selectSections = toNativeSelectSections(sections);
            const menuButton = new Button(sock)
                .setBody(caption)
                .setFooter('▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱')
                .setImage(headerImage.url, headerImage)
                .select('📋 𝐌𝐄𝐍𝐔', selectSections)
                .reply('🌧️ 𝐀𝐋𝐈𝐕𝐄', prefix + 'alive')
                .reply('🏓 𝐏𝐈𝐍𝐆', prefix + 'ping');
            await sendButton(menuButton, jid, m);
        } catch (error) {
            console.error('[MENU CARD] Button menu failed:', error?.message || error);
            // Text fallback: every category stays reachable by typing it.
            try {
                const image = await getMenuImage();
                await sendReply(sock, jid, {
                    image,
                    mimetype: 'image/jpeg',
                    caption: caption + '\n\n' + fallbackLines,
                }, m);
            } catch (fallbackError) {
                console.error('[MENU CARD] Image fallback failed:', fallbackError?.message || fallbackError);
                try {
                    await sendReply(sock, jid, {
                        text: caption + '\n\n' + fallbackLines,
                    }, m);
                } catch (textError) {
                    // LOUD (batch 14): every card path failed — the user
                    // gets nothing from the card. Log it with the chat so
                    // the run log names the failure, then rethrow so the
                    // dispatcher replies "⚠️ .menu error" to the user.
                    console.error('[MENU CARD] ALL menu delivery failed for', jid, ':', textError?.message || textError);
                    throw textError;
                }
            }
        }
    } finally {
        // Voice note is optional and must not gate the command — fire it
        // in the background after the card (Finding 3). In `finally`
        // (batch 14): a card-path throw used to skip this line entirely,
        // so a failed card also killed the voice. The voice attempt now
        // always happens, whatever the card did.
        sendVoiceNoteInBackground(sock, jid, m, getMenuVoice());
    }
}

export async function sendMenuMedia(sock, jid, m, menuText, { gif = false, voice = true } = {}) {
    // Artwork and the complete command list are combined into ONE image message.
    try {
        const completeImage = await getCompleteMenuImage(menuText);
        await sendReply(sock, jid, {
            image: completeImage,
            mimetype: 'image/jpeg',
            caption: '✨ ▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱'
        }, m);
    } catch (error) {
        console.error('[MENU IMAGE] Complete menu image failed:', error?.message || error);
        await sendReply(sock, jid, { text: menuText }, m);
    }

    if (gif) {
        try {
            const video = await downloadBuffer(MENU_GIF_URL, MAX_VIDEO_BYTES, 1, 7000);
            await sendReply(sock, jid, {
                video,
                gifPlayback: true,
                mimetype: 'video/mp4',
                caption: '✨ ▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱'
            }, m);
        } catch {
            console.warn('[MENU MEDIA] Optional GIF unavailable; menu image was already sent.');
        }
    }

    if (voice) {
        // Optional voice note — background, must not gate the command.
        sendVoiceNoteInBackground(sock, jid, m, getMenuVoice());
    }
}
