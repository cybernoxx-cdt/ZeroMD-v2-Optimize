// .alive — premium Zero MD status card with native actions and audio.
//
// FAST BY DESIGN: the Alive image and voice note are STATIC assets (same
// URLs every time), so they are fetched + converted ONCE and cached in
// memory for the life of the process. The first `.alive` warms the cache
// (image + audio fetched in PARALLEL, audio converted once); every call
// after that sends the card + voice note straight from memory — no
// re-download, no re-convert, no waiting. A failed fetch is never cached,
// so the next call retries it. The card still falls back to text if the
// image is unavailable, and the voice note is still optional (its failure
// never cancels the card).
import { formatUptime } from '../lib/plugin-utils.js';
import { Button } from '@dnuzi/baileys';
import { prepareButtonImage } from '../lib/dnuz-compat.js';
import { sendReply, sendButton } from '../lib/reply.js';
import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';

const ALIVE_IMAGE_URL = 'https://file.dnuz.top/cz8mi0.jpg'; // ZERO MD v2 redesigned alive (crimson/black/gold, v2 + Optimized Version)
const ALIVE_AUDIO_URL = 'https://file.dnuz.top/0aj49q.opus'; // production alive song (user-provided, already OGG Opus)
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_AUDIO_BYTES = 18 * 1024 * 1024;

// In-memory cache for the static assets. The image is the card header,
// the voice is the pre-converted OGG voice note (converted once, not on
// every call). `warmupPromise` dedupes concurrent first calls so only
// one download + one ffmpeg conversion ever happens.
let cachedImage = null;
let cachedVoice = null;
let warmupPromise = null;

async function convertToVoiceNote(input) {
    if (!ffmpegPath) throw new Error('FFmpeg binary is unavailable');
    return new Promise((resolve, reject) => {
        const ffmpeg = spawn(ffmpegPath, [
            '-hide_banner', '-loglevel', 'error',
            '-i', 'pipe:0',
            '-vn', '-ac', '1', '-ar', '48000',
            '-c:a', 'libopus', '-b:a', '32k',
            '-vbr', 'on', '-application', 'voip',
            '-f', 'ogg', 'pipe:1',
        ], { stdio: ['pipe', 'pipe', 'pipe'] });

        const output = [];
        let outputSize = 0;
        let errorOutput = '';
        ffmpeg.stdout.on('data', chunk => {
            outputSize += chunk.length;
            if (outputSize > MAX_AUDIO_BYTES) {
                ffmpeg.kill('SIGKILL');
                reject(new Error('Converted voice note exceeds size limit'));
                return;
            }
            output.push(chunk);
        });
        ffmpeg.stderr.on('data', chunk => {
            errorOutput = (errorOutput + chunk.toString()).slice(-4000);
        });
        ffmpeg.once('error', reject);
        ffmpeg.once('close', code => {
            if (code !== 0) return reject(new Error(`FFmpeg conversion failed (${code}): ${errorOutput}`));
            const result = Buffer.concat(output);
            if (!result.length || result.toString('ascii', 0, 4) !== 'OggS') {
                return reject(new Error('FFmpeg did not produce a valid OGG voice note'));
            }
            resolve(result);
        });
        ffmpeg.stdin.on('error', error => {
            if (error.code !== 'EPIPE') reject(error);
        });
        ffmpeg.stdin.end(input);
    });
}

async function downloadAsset(url, maxBytes, attempts = 2) {
    // One retry: a transient 403/5xx from the file host (seen live on the
    // first .alive after the voice-notes push) must not cost the user the
    // voice note — the next .alive would retry anyway, but the first call
    // should already have it.
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt++) {
        try {
            const response = await fetch(url, {
                redirect: 'follow',
                signal: AbortSignal.timeout(15000),
                headers: { 'user-agent': 'Zero-MD/1.0' },
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const declaredLength = Number(response.headers.get('content-length') || 0);
            if (declaredLength > maxBytes) throw new Error('Asset exceeds configured size limit');
            const data = Buffer.from(await response.arrayBuffer());
            if (!data.length || data.length > maxBytes) throw new Error('Invalid or oversized asset');
            return data;
        } catch (error) {
            lastError = error;
            if (attempt + 1 < attempts) await new Promise(r => setTimeout(r, 1000));
        }
    }
    throw lastError || new Error('Asset download failed');
}

// Fetch + convert both static assets in parallel, once. Only successes
// are cached; a failure leaves that slot empty so the next call retries.
// The audio URL is already OGG Opus (user-provided .opus file), so it is
// used as-is after an OggS magic check — no ffmpeg re-encode (faster first
// call, no lossy re-encode). A non-Opus URL still goes through ffmpeg.
async function warmupAssets() {
    if (cachedImage && cachedVoice) return;
    if (!warmupPromise) {
        warmupPromise = (async () => {
            const audioStep = ALIVE_AUDIO_URL.endsWith('.opus')
                ? downloadAsset(ALIVE_AUDIO_URL, MAX_AUDIO_BYTES).then(buf => {
                    if (buf.toString('ascii', 0, 4) !== 'OggS') throw new Error('Downloaded audio is not a valid OGG voice note');
                    return buf;
                })
                : downloadAsset(ALIVE_AUDIO_URL, MAX_AUDIO_BYTES).then(convertToVoiceNote);
            const [imageResult, audioResult] = await Promise.allSettled([
                cachedImage ? null : downloadAsset(ALIVE_IMAGE_URL, MAX_IMAGE_BYTES),
                cachedVoice ? null : audioStep,
            ]);
            if (imageResult.status === 'fulfilled' && imageResult.value) {
                cachedImage = imageResult.value;
            } else if (imageResult.status === 'rejected') {
                console.warn('[ALIVE IMAGE] Download failed:', imageResult.reason?.message || imageResult.reason);
            }
            if (audioResult.status === 'fulfilled' && audioResult.value) {
                cachedVoice = audioResult.value;
            } else if (audioResult.status === 'rejected') {
                console.warn('[ALIVE AUDIO] Download/convert failed:', audioResult.reason?.message || audioResult.reason);
            }
        })().finally(() => { warmupPromise = null; });
    }
    await warmupPromise;
}

export default {
    name: 'alive',
    aliases: ['online', 'bot'],
    desc: 'Show Zero MD online status',
    ownerOnly: false,
    reactEmojis: ['🌧️', '💫', '✨'],

    async run({ sock, jid, m, config, prefix, state }) {
        const number = String(config.number || '').replace(/[^0-9]/g, '');
        const waLink = config.ownerUrl || (number ? `https://wa.me/${number}` : '');
        const caption = [
            `╭━━━〔 ▰▱ ${config.botName} ▰▱ 〕━━━╮`,
            '',
            '       ✨ *SYSTEM STATUS: ONLINE*',
            '',
            `├ 🟢 Status      : *ONLINE*`,
            `├ 📞 Auto Call  : *${state.callOn ? 'ON' : 'OFF'}*`,
            `├ ⏱️ Uptime     : *${formatUptime(process.uptime())}*`,
            `├ 🧩 Version    : *${config.version}*`,
            `├ 👑 Owner      : *${config.ownerName}*`,
            '',
            `Use *${prefix}menu* to explore commands.`,
            '',
            config.texts.footer,
        ].join('\n');

        // Warm the cache (first call only; later calls return instantly).
        // Image + audio are fetched in parallel, so the cold call costs
        // max(image, audio + convert) instead of the sum of both.
        await warmupAssets();

        // Dnuz Button builder — the Dnuz-style `{ image, caption,
        // nativeFlow }` sendMessage shape does NOT exist in this library
        // either: sendMessage silently drops the nativeFlow, so the card
        // arrived as image + text with NO buttons (reported live
        // 2026-12-17). The Button builder (.copy/.url/.reply) is the
        // only path that renders buttons — same as the connect notice +
        // menu card.
        // Build the card. NOTE (Finding 1, corrected): the image stays
        // the cached Buffer, NOT the URL. Dnuz Button.setImage(url,
        // imageMessage) stores the URL verbatim and never uploads, so
        // the Buffer is uploaded once here via prepareButtonImage
        // (lib/dnuz-compat.js) — the in-memory Buffer at least skips
        // the re-download. (The voice note below DOES go through plain
        // sendMessage, where the mediaCache works, so it is URL-based.)
        const buildCard = async (image) => {
            const btn = new Button(sock)
                .setBody(caption)
                .setFooter('▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱');
            if (image) {
                const headerImage = await prepareButtonImage(sock, image);
                btn.setImage(headerImage.url, headerImage);
            }
            if (number) btn.copy('📋 Copy Owner Number', `+${number}`);
            if (waLink) btn.url('💬 Open WhatsApp', waLink);
            btn.reply('🏓 Ping Test', `${prefix}ping`);
            btn.reply('📜 Command Menu', `${prefix}menu`);
            return btn;
        };
        try {
            await sendButton(await buildCard(cachedImage), jid, m);
        } catch (error) {
            console.warn('[ALIVE CARD] Button card failed; sending text fallback:', error?.message || error);
            await sendReply(sock, jid, { text: caption }, m);
        }

        // Voice note is optional and must not gate the command — fire it
        // in the background (Finding 3). Uses the cached Buffer (already
        // downloaded + converted once by warmupAssets), NOT the URL:
        // the URL-based send depends on the file host being reachable
        // from the runner at send time, and a slow/hung URL fetch
        // silently eats the voice note (the fallback only fires on a
        // throw, not a hang). The Buffer is already in memory, so the
        // only cost is a small re-upload — reliability over the cache win.
        if (cachedVoice) {
            void sendReply(sock, jid, {
                audio: cachedVoice,
                mimetype: 'audio/ogg; codecs=opus',
                ptt: true,
            }, m).catch(error => {
                console.warn('[ALIVE AUDIO] Send failed:', error?.message || error);
            });
        }
    },
};
