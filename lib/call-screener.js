// Sinhala AI call screener + voicemail for Zero MD v2
// (supunfernando-vip-baileys).
// --------------------------------------------------------
// Flow (owner enables with `.screen on`):
//   1. Unknown (non-owner) incoming call -> bot answers with a Sinhala
//      prompt ("who are you, why are you calling?").
//   2. Caller's reply is captured from the VoIP adapter's
//      inbound-audio stream (`voip.inboundStream(call)` — PCM s16le
//      mono 16 kHz), recorded, and transcribed with a Sinhala Whisper
//      fine-tune (Aadhil96/whisper-small-sinhala) when available.
//   3. Owner gets a WhatsApp message: caller number + transcript (if
//      any) + the recording as a voice note.
//   4. Owner replies `.screen accept <id>` / `.screen reject <id>` /
//      `.screen voicemail <id>`:
//        accept    -> plays "owner will call you back", hangs up.
//        reject    -> hangs up immediately.
//        voicemail -> plays "leave a message", records up to 60s,
//                     forwards the voice note + transcript, hangs up.
//   5. No owner reply in 120s -> plays the callback prompt, hangs up.
// Transcription is best-effort: if faster-whisper / the model is not
// available on the host, the screener still works and forwards the
// voice note without a transcript (never blocks on STT).
// NOTE: VoIP media needs working outbound UDP (see the UDP self-test).
// If UDP is blocked on the host, calls dial but show "reconnecting"
// and the screener cannot hear the caller either.
//
// SUPUN PORT (from the Dnuz version in ~/workspace/bot-v2/lib/):
//   - The new library emits inbound audio on the VoIP coordinator
//     ('call_inbound_audio' / VoipCall 'inbound_audio'); the adapter
//     exposes it as `voip.inboundStream(call)`, a Readable of Buffer
//     chunks (PCM s16le, mono, 16 kHz). recordInbound() subscribes
//     through the adapter and converts each chunk to Float32Array for
//     the RMS / silence logic, while keeping the raw s16le bytes for
//     the WAV.
//   - The adapter's `voip.inboundStream(call)` helper is used when
//     present, with a direct `call._real.receiver.subscribe()` fallback
//     kept only as a legacy path — under the new library a VoipCall has
//     no `_real`/`receiver`, so that fallback simply yields no stream
//     and recordInbound() ends gracefully.
//   - Everything else (prompts, silence detection, WAV/OGG,
//     transcription helper, owner notify, decide accept/reject/
//     voicemail, 120s decision timeout) is unchanged from the Dnuz
//     version.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFile } from 'node:child_process';
import {
    SCREEN_PROMPT_SCREEN_BASE64,
    SCREEN_PROMPT_VOICEMAIL_BASE64,
    SCREEN_PROMPT_CALLBACK_BASE64,
    SCREEN_PROMPT_HOLD_BASE64,
} from './screen-prompts-data.js';

const SAMPLE_RATE = 16000; // Adapter inbound audio: 16 kHz PCM, 60 ms frames.
const SILENCE_RMS = 0.015; // below this counts as silence
const SILENCE_MS = 3000; // 3 s of silence ends the recording
const MAX_RECORD_MS = 30000; // screening answer cap
const MAX_VOICEMAIL_MS = 60000; // voicemail cap
const DECISION_TIMEOUT_MS = 120000; // wait for owner decision
const TRANSCRIBE_TIMEOUT_MS = 90000;

function b64ToFile(b64, file) {
    fs.writeFileSync(file, Buffer.from(b64, 'base64'));
    return file;
}

function floatTo16BitPCM(floats) {
    const out = Buffer.alloc(floats.length * 2);
    for (let i = 0; i < floats.length; i++) {
        const s = Math.max(-1, Math.min(1, floats[i] || 0));
        out.writeInt16LE(s < 0 ? s * 0x8000 : s * 0x7fff, i * 2);
    }
    return out;
}

// Adapter inbound audio arrives as s16le Buffer chunks. Convert one
// chunk to Float32Array in [-1, 1] for the RMS / silence logic (the raw
// bytes are kept separately for the WAV).
function s16leToFloat32(buf) {
    const n = Math.floor(buf.length / 2);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(i * 2) / 0x8000;
    return out;
}

function rmsOf(floats) {
    if (!floats || !floats.length) return 0;
    let sum = 0;
    for (let i = 0; i < floats.length; i++) sum += floats[i] * floats[i];
    return Math.sqrt(sum / floats.length);
}

function writeWav(pcm16, file) {
    const dataSize = pcm16.length;
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + dataSize, 4);
    header.write('WAVE', 8);
    header.write('fmt ', 12);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20); // PCM
    header.writeUInt16LE(1, 22); // mono
    header.writeUInt32LE(SAMPLE_RATE, 24);
    header.writeUInt32LE(SAMPLE_RATE * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(dataSize, 40);
    fs.writeFileSync(file, Buffer.concat([header, pcm16]));
    return file;
}

function toOggOpus(wavFile, ffmpegPath) {
    return new Promise((resolve, reject) => {
        const ogg = wavFile.replace(/\.wav$/i, '.ogg');
        const args = ['-y', '-v', 'error', '-i', wavFile, '-c:a', 'libopus', '-b:a', '48k', ogg];
        execFile(ffmpegPath || 'ffmpeg', args, (err) => {
            if (err) return reject(err);
            resolve(ogg);
        });
    });
}

function transcribe(wavFile, scriptPath, timeoutMs) {
    return new Promise((resolve) => {
        // Prefer the screener venv (installed by the workflow step);
        // fall back to system python3 (faster-whisper may be absent —
        // then transcription just reports unavailable, never blocks).
        const venvPy = process.env.SCREEN_VENV
            ? `${process.env.SCREEN_VENV}/bin/python`
            : '/tmp/screen-venv/bin/python';
        const python = fs.existsSync(venvPy) ? venvPy : 'python3';
        const child = spawn(python, [scriptPath, wavFile], { timeout: timeoutMs });
        let out = '';
        let done = false;
        const finish = (result) => { if (!done) { done = true; resolve(result); } };
        child.stdout.on('data', (d) => { out += d; });
        child.on('error', () => finish(null));
        child.on('close', (code) => {
            if (code !== 0) return finish(null);
            try {
                const parsed = JSON.parse(out.trim().split('\n').pop());
                if (parsed && parsed.text) return finish(parsed.text);
            } catch {}
            finish(null);
        });
        setTimeout(() => { try { child.kill(); } catch {} finish(null); }, timeoutMs);
    });
}

export function createCallScreener(deps) {
    const {
        sock, voip, config, log = console.log,
        ownerJid, // e.g. '94707085822@s.whatsapp.net'
        ffmpegPath = 'ffmpeg',
        tmpDir = process.env.TMP_DIR || './tmp',
        getEnabled, setEnabled, // async persistence (MongoDB/file); fallback in-memory
    } = deps;

    const dir = path.join(tmpDir, 'screen');
    fs.mkdirSync(dir, { recursive: true });

    let enabled = false;
    const pending = new Map(); // callId -> session
    let seq = 0;

    // --- persistence -------------------------------------------------
    async function loadEnabled() {
        try {
            if (getEnabled) { enabled = await getEnabled(); return; }
        } catch {}
        enabled = false;
    }
    async function saveEnabled(v) {
        enabled = v;
        try { if (setEnabled) await setEnabled(v); } catch {}
    }
    void loadEnabled();

    function isEnabled() { return enabled; }
    async function setScreening(v) { await saveEnabled(!!v); return enabled; }

    function isOwner(jid) {
        const num = String(jid || '').split('@')[0].replace(/[^0-9]/g, '');
        const ownerNum = String(ownerJid || '').split('@')[0].replace(/[^0-9]/g, '');
        return !!num && num === ownerNum;
    }

    function shouldScreen(callerJid) {
        return enabled && !isOwner(callerJid);
    }

    function listPending() {
        // pending is keyed by both screening id and call id — dedupe.
        return [...new Set(pending.values())].map((s) => ({
            id: s.id, callId: s.callId, caller: s.caller,
            state: s.state, transcript: s.transcript || null,
            createdAt: s.createdAt,
        }));
    }

    function promptFile(kind) {
        const map = {
            screen: SCREEN_PROMPT_SCREEN_BASE64,
            voicemail: SCREEN_PROMPT_VOICEMAIL_BASE64,
            callback: SCREEN_PROMPT_CALLBACK_BASE64,
            hold: SCREEN_PROMPT_HOLD_BASE64,
        };
        const file = path.join(dir, `prompt-${kind}-${Date.now()}.mp3`);
        return b64ToFile(map[kind], file);
    }

    // Record inbound audio for one call until silence or maxMs.
    // Returns { wav, ogg, ms, heardAnything }.
    // `call` is the PendingCall (or real Call) from screenCall/decide.
    // Subscribe via the adapter's voip.inboundStream() — a Readable of
    // s16le PCM Buffer chunks. The stream ends when the call ends.
    function recordInbound(call, maxMs) {
        return new Promise((resolve) => {
            const chunks = [];
            let lastSoundAt = Date.now();
            let heardAnything = false;
            const startedAt = Date.now();
            let finished = false;
            let stream = null;

            const finish = async () => {
                if (finished) return;
                finished = true;
                clearInterval(timer);
                try { stream?.destroy(); } catch {}
                try { stream?.removeAllListeners(); } catch {}
                const pcm16 = Buffer.concat(chunks);
                const stamp = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
                const wav = writeWav(pcm16, path.join(dir, `rec-${stamp}.wav`));
                let ogg = null;
                try { ogg = await toOggOpus(wav, ffmpegPath); } catch (e) {
                    log(`[SCREEN] ogg convert failed: ${e?.message || e}`);
                }
                resolve({ wav, ogg, ms: Date.now() - startedAt, heardAnything });
            };

            const onData = (chunk) => {
                if (finished) return;
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                if (!buf.length) return;
                chunks.push(buf);
                const arr = s16leToFloat32(buf);
                const rms = rmsOf(arr);
                if (rms > SILENCE_RMS) { heardAnything = true; lastSoundAt = Date.now(); }
            };

            const timer = setInterval(() => {
                const now = Date.now();
                if (now - startedAt >= maxMs) return finish();
                if (heardAnything && now - lastSoundAt >= SILENCE_MS) return finish();
            }, 200);

            (async () => {
                try {
                    // PendingCall: wait briefly for the real Call.
                    if (call?._ready && !call._real) {
                        await Promise.race([
                            call._ready,
                            new Promise(r => setTimeout(r, 5000)),
                        ]);
                    }
                    if (finished) return;
                    const real = call?._real || call;
                    if (!real || real._ended) return finish();
                    if (typeof voip?.inboundStream === 'function') {
                        stream = voip.inboundStream(real);
                    } else if (real.receiver?.subscribe) {
                        stream = real.receiver.subscribe();
                    }
                    if (!stream || typeof stream.on !== 'function') {
                        log('[SCREEN] inbound subscribe failed: no receiver stream');
                        return finish();
                    }
                    stream.on('data', onData);
                    stream.on('error', (e) => {
                        log(`[SCREEN] inbound stream error: ${e?.message || e}`);
                        void finish();
                    });
                    stream.on('end', () => void finish());
                    stream.on('close', () => void finish());
                    if (typeof real.once === 'function') real.once('ended', () => void finish());
                } catch (e) {
                    log(`[SCREEN] inbound_audio subscribe failed: ${e?.message || e}`);
                    return finish();
                }
            })();
        });
    }

    async function notifyOwner(session, note) {
        const owner = ownerJid;
        if (!owner) return;
        const lines = [
            '📞 *Call screened*',
            `👤 Caller: +${String(session.caller || '').split('@')[0]}`,
            `🆔 Screening ID: ${session.id}`,
        ];
        if (session.transcript) lines.push(`📝 Transcript: ${session.transcript}`);
        else lines.push('📝 Transcript: (unavailable — listen to the voice note)');
        if (note) lines.push('', note);
        lines.push('', 'Reply with one of:');
        lines.push(`.screen accept ${session.id} — owner will call back`);
        lines.push(`.screen reject ${session.id} — hang up`);
        lines.push(`.screen voicemail ${session.id} — record a voicemail`);
        try {
            await sock.sendMessage(owner, { text: lines.join('\n') });
            if (session.ogg) {
                await sock.sendMessage(owner, {
                    audio: fs.readFileSync(session.ogg),
                    mimetype: 'audio/ogg; codecs=opus', ptt: true,
                });
            }
        } catch (e) {
            log(`[SCREEN] notify owner failed: ${e?.message || e}`);
        }
    }

    async function screenCall(callInfo) {
        const callId = callInfo.id;
        const caller = callInfo.from || callInfo.chatId;
        const isVideo = callInfo.isVideo === true;
        const id = `S${++seq}-${String(callId).slice(-4)}`;
        log(`[SCREEN] screening ${id} from ${caller}`);

        // Answer on silence, then play the Sinhala prompt.
        const call = voip.acceptIncoming({ id: callId, from: caller, isVideo });
        const session = {
            id, callId, caller, call, state: 'screening',
            transcript: null, ogg: null, createdAt: Date.now(),
        };
        pending.set(id, session);
        pending.set(callId, session);
        call.once?.('ended', () => {
            if (pending.get(id) === session) { pending.delete(id); pending.delete(callId); }
        });

        try {
            const prompt = promptFile('screen');
            await call._ready.catch(() => {});
            if (call._ended) { pending.delete(id); pending.delete(callId); return null; }
            voip.playIncoming(call, prompt, isVideo);
            log(`[SCREEN] prompt playing for ${id}`);

            const rec = await recordInbound(call, MAX_RECORD_MS);
            session.ogg = rec.ogg;
            session.state = 'awaiting-decision';

            if (rec.heardAnything && rec.wav) {
                const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'transcribe-sinhala.py');
                session.transcript = await transcribe(rec.wav, script, TRANSCRIBE_TIMEOUT_MS);
                log(`[SCREEN] ${id} transcript: ${session.transcript ? 'yes' : 'no'}`);
            } else {
                log(`[SCREEN] ${id}: no speech heard`);
            }

            await notifyOwner(session, 'The caller is on hold. Reply within 2 minutes, or the bot will tell them the owner will call back.');

            // Play the hold prompt once, then wait for the owner's decision.
            try { voip.playIncoming(call, promptFile('hold'), isVideo); } catch {}
            session.decisionTimer = setTimeout(async () => {
                if (pending.get(id) !== session || session.state !== 'awaiting-decision') return;
                session.state = 'timeout';
                log(`[SCREEN] ${id}: owner decision timeout, playing callback prompt`);
                try { voip.playIncoming(call, promptFile('callback'), isVideo); } catch {}
                await new Promise((r) => setTimeout(r, 4000));
                try { await voip.hangup(callId); } catch {}
                pending.delete(id); pending.delete(callId);
            }, DECISION_TIMEOUT_MS);

            return session;
        } catch (e) {
            log(`[SCREEN] ${id} error: ${e?.message || e}`);
            try { await voip.hangup(callId); } catch {}
            pending.delete(id); pending.delete(callId);
            return null;
        }
    }

    async function decide(idOrCallId, decision) {
        const session = pending.get(idOrCallId)
            || [...pending.values()].find((s) => s.id === idOrCallId);
        if (!session) return { ok: false, error: 'No pending screening with that ID. Use .screen list to see open ones.' };
        if (session.state !== 'awaiting-decision') return { ok: false, error: `That screening is already ${session.state}.` };
        clearTimeout(session.decisionTimer);
        const { call, callId } = session;
        const isVideo = false;

        if (decision === 'reject') {
            session.state = 'rejected';
            try { await voip.hangup(callId); } catch {}
            pending.delete(session.id); pending.delete(callId);
            return { ok: true, text: `Screening ${session.id}: call rejected, hung up.` };
        }

        if (decision === 'accept') {
            session.state = 'accepted';
            try { voip.playIncoming(call, promptFile('callback'), isVideo); } catch {}
            await new Promise((r) => setTimeout(r, 4000));
            try { await voip.hangup(callId); } catch {}
            pending.delete(session.id); pending.delete(callId);
            return { ok: true, text: `Screening ${session.id}: caller told the owner will call back. Call the caller to talk to them.` };
        }

        if (decision === 'voicemail') {
            session.state = 'voicemail';
            try { voip.playIncoming(call, promptFile('voicemail'), isVideo); } catch {}
            await new Promise((r) => setTimeout(r, 1500));
            const rec = await recordInbound(call, MAX_VOICEMAIL_MS);
            let transcript = null;
            if (rec.heardAnything && rec.wav) {
                const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'transcribe-sinhala.py');
                transcript = await transcribe(rec.wav, script, TRANSCRIBE_TIMEOUT_MS);
            }
            try {
                const lines = [
                    '📬 *Voicemail*',
                    `👤 From: +${String(session.caller || '').split('@')[0]}`,
                    `🆔 Screening ID: ${session.id}`,
                ];
                if (transcript) lines.push(`📝 Transcript: ${transcript}`);
                else lines.push('📝 Transcript: (unavailable — listen to the voice note)');
                await sock.sendMessage(ownerJid, { text: lines.join('\n') });
                if (rec.ogg) {
                    await sock.sendMessage(ownerJid, {
                        audio: fs.readFileSync(rec.ogg),
                        mimetype: 'audio/ogg; codecs=opus', ptt: true,
                    });
                }
            } catch (e) {
                log(`[SCREEN] voicemail forward failed: ${e?.message || e}`);
            }
            try { await voip.hangup(callId); } catch {}
            pending.delete(session.id); pending.delete(callId);
            return { ok: true, text: `Screening ${session.id}: voicemail recorded and forwarded to you.` };
        }

        return { ok: false, error: 'Unknown decision. Use accept, reject, or voicemail.' };
    }

    return { isEnabled, setScreening, shouldScreen, screenCall, decide, listPending, loadEnabled };
}
