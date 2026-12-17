// Adapter between Zero MD's call commands and supunfernando-vip-baileys
// 0.0.9's VoIP layer (lib/Voip/index.js).
//
// WHICH API THIS IS BUILT ON — read before "fixing" it. The package
// exposes THREE call APIs and only one fits this adapter; verified
// against the installed node_modules/supunfernando-vip-baileys source:
//
//   1. `Voip` (lib/Voip/index.js, `new Voip(sock, opts)`) — THE ONE USED
//      HERE. A playlist wrapper around the raw client: it adds the
//      playlist + autoEndCall, `accept(callId, media, resolution, opts)`
//      with media, `reject(callId, reason)`, `callMany(targets, ...)`
//      multi-dial, `onIncoming(listener)`, `listen()`, and a `calls`
//      getter. Its `VoipCall` has native mute / silent / react /
//      upgradeToVideo / shareScreen / hangup / end, emits
//      'ringing'/'connected'/'ended'/'error' (+ forwarded
//      'inbound_audio' PCM), and auto-hangs-up when its playlist ends.
//   2. `makeVoipClient(sock)` (same file, :627) — returns the RAW
//      `VoipClient` (lib/Voip/voipClient.js), NOT the class above.
//      `.call(phoneNumber, { audioSource, isVideo, videoSource,
//      videoConfig, durationMs })` plays ONE file only; there is NO
//      playlist, NO accept-with-media, NO reject, NO onIncoming, NO
//      callMany. Building on it would mean re-implementing everything
//      the `Voip` wrapper already does — so the adapter injects /
//      constructs the `Voip` class instead, and `makeVoipClient` is only
//      the inner client `Voip` creates for itself.
//   3. `makeCallEngine(sock, { ffmpegPath })` (lib/Socket/call.js:2116)
//      — returns `{ call, hangup, end }` only: OUTGOING single-file
//      calls, no incoming/accept/reject/playlist/group. Wrong fit.
//
//   DO NOT "simplify" this to makeVoipClient or makeCallEngine.
//
// ---------------------------------------------------------------------------
// .gcall — NO TRUE GROUP CALL in this library (REGRESSION vs Kurosaki,
// same as the Dnuz era). `voip.callGroup` / `voip.joinGroupCall` appear
// ONLY as commented-out examples in the package README; a grep over
// lib/ finds no such method on Voip, VoipClient, or WaVoipCoordinator.
// `callGroup()` below therefore falls back to `callMany()` multi-dial:
// one 1:1 call per group member (members do NOT hear each other), the
// first successful call is returned with `.results` (the callMany
// result list) so index.js dialGroup()'s "no member dialled" check
// keeps working. `.multiDial` is true, `.isGroupCall` is true.
// ---------------------------------------------------------------------------
//
// README CLAIMS THAT ARE WRONG in the shipped 0.0.9 (verified in
// source, do not rely on them):
//   - `voip.call(jid, media, resolution, options)` — TRUE, but only on
//     the `Voip` class, NOT on what makeVoipClient returns.
//   - `call.startScreenShare()` / `call.stopScreenShare()` — do NOT
//     exist. Screen share is `call.shareScreen(value = true)`.
//   - `call.enqueue()` / `call.skip()` — do NOT exist. There is no
//     public playlist-mutation API on VoipCall.
//   - `call.waitForEnd()` — exists on the raw ActiveCall, NOT on
//     VoipCall. The adapter adds it as a shim (see augmentCall).
//   - `callGroup` / `joinGroupCall` — do NOT exist (see above).
//
// LID DIALING — how a LID target is resolved/dialled:
//   `Voip.call()` digits-strips its jid argument, and the inner
//   VoipClient resolves PN→LID itself (`resolvePeerLid` in
//   voipClient.js: `sock.signalRepository.lidMapping.getLIDForPN`).
//   So the adapter dials with the PHONE-NUMBER digits and lets the
//   library re-resolve to the LID — passing LID digits instead would
//   break the lookup (the library would treat the LID digits as a
//   phone number). The adapter still does its OWN PN→LID resolution
//   before dialling, because that is what the session migration and
//   the USync pre-flight need (see below).
//
// KEEP THE HARD-WON FIXES from the Kurosaki era (they are the reason
// calls failed with "No devices could be keyed"):
//   - Resolve target PN→LID before dialling (via
//     sock.signalRepository.lidMapping.getLIDForPN).
//   - Before dialling, call sock.signalRepository.migrateSession(PN→LID)
//     when the LID has no session yet (validateSession check); a failed
//     migration is non-fatal. The library does NOT migrate sessions
//     itself — without this, the call encrypts under the LID while the
//     bot's working Signal session lives under the PN, the pre-key
//     fetch for the LID returns nothing, and every encrypt fails.
//   - Always-on logDiag diagnostics (never gated on debug): peer JID,
//     USync device count + list, per-device session YES/NO, migration
//     result, and the FULL error (message + stack + cause) when the
//     call placement fails, before re-throwing.
//
// UDP is BLOCKED on GitHub Actions, so even a working call setup shows
// "reconnecting" with no media — that is a network limit, not a code
// bug. Do not chase it here; the UDP self-test lives in index.js.
//
// Exported interface (SAME names/signatures as lib/dnuz-voip.js and
// lib/kurosaki-voip.js, so index.js, plugins/gcall.js and
// lib/call-screener.js need no changes):
//   buildCallOptions(file, kind)     — compat shim, returns a media descriptor
//   createVoipAdapter(sock, opts)    — async, returns the adapter object
// Adapter object:
//   .calls / .manager                — the underlying Voip client
//   .sock                            — the Baileys socket
//   .activeCall()                    — first live call, or null
//   .activeCount()                   — number of live calls (adapter-tracked)
//   .call(number, file, kind)        — outgoing 1:1 audio/video call
//   .callGroup(groupJid, file, kind) — MULTI-DIAL group call (see header);
//                                      returns the first successful call
//                                      (with `.results` for index.js compat)
//   .acceptIncoming({ id, from, isVideo }) — answer an incoming 1:1 offer
//                                      on silence; use playIncoming() for media
//   .playIncoming(call, file, isVideo)     — swap real media into an
//                                      already-answered incoming call
//   .hangup(callId)                  — hang up one call (or all, if no id)
//   .reject(callId, from)            — reject a ringing incoming call
//   .end()                           — hang up everything; discard adapter
//   .onIncoming(listener) / .on(event, listener) — incoming offers in the
//                                      Kurosaki shape ({ id, from, caller,
//                                      callerPn, isVideo, isGroup, groupJid })
//   .mute(callId, value) / .silent(callId, value) / .upgradeToVideo(callId)
//   .react(callId, emoji)            — in-call controls
//   .inboundStream(call, jid)        — Readable of inbound s16le PCM
//                                      (from the call's 'inbound_audio' events)
//
// Supun VoipCall facts this file relies on (verified against the
// installed 0.0.9 source — NOT against the README alone):
//   Voip constructor: new Voip(conn, { ffprobePath, voipLogLevel,
//     maxConcurrentCalls, tmpDir }). listen() connects the inner
//     VoipClient (must be awaited before onIncoming/accept/reject).
//   voip.call(jid, media, resolution, options) -> VoipCall. jid is
//     digits-stripped; media is one item or an ARRAY (a playlist —
//     played in order, auto-hangup when it ends, autoEndCall defaults
//     true); each item is a path/URL string or { audio } / { video }
//     (the object form FORCES the kind; a string is kind-detected from
//     its extension). URLs are downloaded to tmp (20 MB audio / 50 MB
//     video caps). Buffers are NOT accepted — the adapter writes them
//     to temp files first. resolution is '480p' etc. (or an object).
//   voip.accept(callId, media, resolution, options) -> VoipCall.
//     media 'silence' answers on silence. Throws 'Unknown call' /
//     'cannot be accepted right now' when the offer is gone.
//   voip.reject(callId, reason) -> coordinator.rejectCall.
//   voip.callMany(targets, media, resolution, options) ->
//     [{ jid, call } | { jid, error }] (Promise.allSettled).
//   voip.onIncoming(listener) — listener gets { callId, jid, creator,
//     isVideo, canAccept, info } (info is the coordinator CallInfo:
//     .peerJid/.callCreator/.callerPn/.groupJid/.mediaType).
//   voip.coordinator — the WaVoipCoordinator: .loadAudio(callId, path),
//     .loadVideo(callId, path), .startVideoMidCall(callId),
//     .setMute(callId, muted), .getCall(callId), .rejectCall(callId),
//     .endCall(callId). playIncoming() uses these directly: VoipCall
//     has NO public media-swap API (no enqueue/skip).
//   VoipCall: .callId (getter, null until attached), .target (getter —
//     the DIGITS string, shadowed by the adapter with the JID),
//     .mute(value), .silent(value) -> bool, .react(emoji),
//     .upgradeToVideo(), .shareScreen(value), .hangup(), .end(),
//     .isSilenced; events 'ringing'/'connected'/'ended'/'error'/
//     'item'/'playlist_ended'/'silent'/'downgraded' + forwarded
//     'peer_mute'/'hand_raise'/'reaction'/'screen_share'/'peer_video'/
//     'inbound_audio' (PCM Buffer) / 'inbound_video'/'audio_finished'.
//     THERE IS NO waitForEnd() — the adapter adds it as a shim, and
//     NO numeric `.state` — the adapter adds the synthetic
//     2 = ringing/dialing, 6 = connected, 0 = ended states index.js
//     polls (5 = connecting is never emitted; the 'connected' event
//     covers it).
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { Voip } from 'supunfernando-vip-baileys';

// Synthetic Elaina/Dnuz/Kurosaki-compatible call states, for the
// index.js code that polls `call.state` (watchCallState / armAutoHangup).
const STATE_RINGING = 2;
const STATE_CONNECTING = 5;
const STATE_CONNECTED = 6;
const STATE_ENDED = 0;

// Media limits enforced by index.js resolveDialMedia() (same 20/50 MB
// as the Dnuz/Kurosaki adapters, and the same caps the Voip wrapper
// enforces on URL downloads, so the limits agree).
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

const isUrl = (s) => /^https?:\/\//i.test(String(s || ''));
const digitsOnly = (n) => String(n || '').replace(/\D/g, '');

// callResolution ('480p') stays a plain string here — the Voip wrapper
// resolves it against its own RESOLUTION_PRESETS (240p/360p/480p/720p/
// 1080p); an unknown string makes the library throw, so normalise to
// a known preset instead of passing garbage through.
const KNOWN_RESOLUTIONS = new Set(['240p', '360p', '480p', '720p', '1080p']);
function resolutionFor(callResolution) {
    const key = String(callResolution || '480p').toLowerCase();
    return KNOWN_RESOLUTIONS.has(key) ? key : '480p';
}

function makeLogger(debug) {
    return (...args) => {
        const line = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
        if (debug || /ERROR|error|ended|rejected/i.test(line)) {
            console.log('[SUPUN-VOIP]', line.slice(0, 400));
        }
    };
}

// Call-setup diagnostics MUST always reach the run log — the real error
// was invisible because the library logs to the socket's no-op logger
// and makeLogger above suppresses non-error lines unless debug is on.
// So the call path logs its diagnostics (resolved JID, USync devices,
// session state, migration, full error) through this always-on logger,
// never through makeLogger.
function logDiag(...args) {
    const line = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
    console.log('[SUPUN-VOIP]', line.slice(0, 2000));
}

/**
 * Compat shim for the Elaina/Dnuz/Kurosaki-era export. Kept so existing
 * imports do not break; index.js never calls it directly. `file` may be
 * a single media path/URL or an ARRAY of them (a playlist — the adapter
 * plays the items in order in one call). `kind` is 'audio'|'video'.
 */
export function buildCallOptions(file, kind) {
    const isVideo = kind === 'video';
    return { media: file, kind: isVideo ? 'video' : 'audio', isVideo };
}

// ---------------------------------------------------------------------------
// Per-call shims: make a supun VoipCall look like the call object index.js
// already handles (numeric .state, JID .target, ._ended, .waitForEnd()).
// ---------------------------------------------------------------------------
function augmentCall(call, target, log, onEnded, hooks = {}) {
    if (!call) return call;
    // VoipCall.target is a prototype GETTER (the digits string) — shadow
    // it with an own writable property (a plain assignment would throw in
    // ESM strict mode); same pattern the Kurosaki adapter used for
    // Call.state. The JID form is what index.js logs and what the
    // screener/dial code expect.
    try {
        Object.defineProperty(call, 'target', { value: target || call.peer || null, writable: true, configurable: true });
    } catch {
        call.target = target || call.peer || null;
    }
    call.state = STATE_RINGING;
    // .id is what findLive() and index.js fall back to when .callId is
    // missing; VoipCall only has .callId (null until attached — by the
    // time voip.call()/accept() resolve, it is attached and set).
    if (call.callId && !call.id) call.id = call.callId;
    call._ended = false;
    call._endReason = undefined;
    if (typeof call.waitForEnd !== 'function') {
        call.waitForEnd = () => new Promise((resolve) => {
            if (call._ended) return resolve(call._endReason || 'ended');
            call.once('ended', (reason) => resolve(reason || 'ended'));
        });
    }
    if (typeof call.end !== 'function' && typeof call.hangup === 'function') {
        call.end = () => call.hangup();
    }
    const finish = (reason) => {
        if (call._ended) return;
        call.state = STATE_ENDED;
        call._ended = true;
        call._endReason = reason;
        const detail = String(reason?.reason || reason?.status || reason || '').toLowerCase();
        if (/reject|declin|busy|refus/.test(detail)) call.emit('rejected', reason);
        else if (/elsewhere/.test(detail)) call.emit('declined', reason);
        try { onEnded?.(call, reason); } catch {}
        try { hooks.onEnded?.(call, reason); } catch {}
    };
    call.on('ringing', () => {
        if (!call._ended) call.state = STATE_RINGING;
    });
    call.on('connected', () => {
        if (!call._ended) call.state = STATE_CONNECTED;
    });
    call.on('ended', (reason) => finish(reason || 'ended'));
    // ALWAYS attach an 'error' listener: an EventEmitter 'error' with no
    // listener throws and can kill the worker. Callers may add their own
    // listeners too; this one only logs.
    call.on('error', (error) => {
        log(`call error (${call.callId || call.id || target}):`, error?.message || error);
    });
    return call;
}

// ---------------------------------------------------------------------------
// PendingCall — synchronous stand-in for a Call whose accept has not
// resolved yet. index.js calls acceptIncoming() WITHOUT await and uses the
// returned object immediately (call.once('ended'), call._ended, waitForEnd,
// playIncoming), so the adapter cannot return a Promise here. Same shape
// as the Dnuz/Kurosaki PendingCall.
// ---------------------------------------------------------------------------
class PendingCall extends EventEmitter {
    constructor(id, from, acceptPromise, log) {
        super();
        this.callId = id;
        this.id = id;
        this.target = from || null;
        this.state = STATE_RINGING;
        this._ended = false;
        this._endReason = undefined;
        this._real = null;
        this._hangupRequested = false;
        this._log = log;
        this.on('error', (error) => {
            log(`incoming call error (${id}):`, error?.message || error);
        });
        this._ready = acceptPromise.then(
            (real) => {
                this._real = real;
                if (typeof real.state === 'number') this.state = real.state;
                if (real._ended) {
                    this.state = STATE_ENDED;
                    this._ended = true;
                    this._endReason = real._endReason || 'ended';
                }
                if (this._hangupRequested && !this._ended) {
                    try { void real.hangup?.(); } catch {}
                }
                for (const ev of ['ringing', 'connected', 'ended', 'error', 'stateChange',
                    'participantJoin', 'participantLeave', 'handRaised', 'reaction',
                    'screenShare', 'peerVideo', 'videoUpgradeRequest', 'inbound_audio',
                    'inbound_video', 'item', 'playlist_ended', 'silent']) {
                    real.on(ev, (...args) => {
                        if (ev === 'connected') this.state = STATE_CONNECTED;
                        if (ev === 'ended') {
                            this.state = STATE_ENDED;
                            this._ended = true;
                            this._endReason = args[0];
                        }
                        this.emit(ev, ...args);
                    });
                }
                real.on('rejected', (...args) => this.emit('rejected', ...args));
                real.on('declined', (...args) => this.emit('declined', ...args));
                if (real._ended) this.emit('ended', this._endReason);
                return real;
            },
            (error) => {
                this.state = STATE_ENDED;
                this._ended = true;
                this._endReason = error?.message || String(error);
                this.emit('error', error);
                this.emit('ended', this._endReason);
                return null;
            },
        );
    }

    async hangup() {
        if (this._real) return this._real.hangup();
        this._hangupRequested = true;
        return true;
    }

    async end() {
        return this.hangup();
    }

    waitForEnd() {
        return new Promise((resolve) => {
            if (this._ended) return resolve(this._endReason || 'ended');
            this.once('ended', (reason) => resolve(reason || 'ended'));
        });
    }

    async silent(value) {
        if (this._real) return this._real.silent?.(value) ?? false;
        return false;
    }

    async mute(value = true) {
        if (this._real) return this._real.mute?.(value) ?? false;
        return false;
    }
}

export async function createVoipAdapter(sock, {
    ffmpegPath,
    ffprobePath,
    debug = false,
    maxConcurrentCalls = 1,
    callResolution = '480p',
    tmpDir,
    logLevel,
    // Injectable VoIP client for tests: a `Voip`-shaped instance (or a
    // factory returning one). Defaults to a real `Voip` bound to this
    // socket. NOTE: this is deliberately NOT `makeVoipClient(sock)` —
    // that returns the raw VoipClient (single file, no playlist, no
    // accept-with-media, no reject, no onIncoming, no callMany), which
    // is the wrong layer for this adapter; `Voip` wraps it.
    voipClient,
} = {}) {
    // The Voip wrapper probes media with ffprobe and its media sessions
    // decode with ffmpeg (both on PATH). index.js already puts the
    // ffmpeg-static / ffprobe-static dirs on PATH; this is a
    // belt-and-braces fallback.
    if (ffmpegPath && String(ffmpegPath).includes(path.sep)) {
        const dir = path.dirname(path.resolve(ffmpegPath));
        if (!process.env.PATH.split(path.delimiter).includes(dir)) {
            process.env.PATH = dir + path.delimiter + process.env.PATH;
        }
    }
    if (ffmpegPath) process.env.FFMPEG_PATH = process.env.FFMPEG_PATH || ffmpegPath;
    if (ffprobePath) process.env.FFPROBE_PATH = process.env.FFPROBE_PATH || ffprobePath;

    const log = makeLogger(debug);
    const capacity = Math.max(1, Math.floor(Number(maxConcurrentCalls) || 1));
    const resolution = resolutionFor(callResolution);
    const workTmpDir = tmpDir || process.env.TMP_DIR || os.tmpdir();
    try { fs.mkdirSync(workTmpDir, { recursive: true }); } catch {}

    // The ONE VoIP engine on this socket. `Voip` wraps the raw
    // VoipClient (makeVoipClient) with the playlist/accept/reject/
    // onIncoming layer this adapter is built on (see file header).
    let voip = null;
    if (voipClient) {
        voip = typeof voipClient === 'function' ? await voipClient(sock) : voipClient;
    } else {
        voip = new Voip(sock, {
            ffprobePath: ffprobePath || 'ffprobe',
            voipLogLevel: debug ? 'debug' : (logLevel || 'warn'),
            maxConcurrentCalls: capacity,
            tmpDir: workTmpDir,
        });
    }
    if (!voip || typeof voip.call !== 'function' || typeof voip.accept !== 'function') {
        throw new Error('supunfernando-vip-baileys Voip client is missing call()/accept() — the injected voipClient is not Voip-shaped.');
    }
    // listen() connects the inner VoipClient and creates the coordinator;
    // onIncoming/accept/reject all throw until it has run.
    if (typeof voip.listen === 'function') {
        await voip.listen();
    }

    const live = new Set();
    const ringing = new Map(); // callId -> translated incoming offer (still ringing)
    const incomingListeners = new Set();

    const track = (call) => {
        if (!call) return call;
        live.add(call);
        call.once('ended', () => live.delete(call));
        return call;
    };
    const findLive = (callId) => {
        if (!callId) return null;
        for (const call of live) if (call?.id === callId || call?.callId === callId) return call;
        return null;
    };

    // --- media helpers --------------------------------------------------
    // The Voip wrapper takes string paths/URLs (or { audio } / { video }
    // objects) — Buffers are NOT accepted, so write them to temp files
    // first. URLs are downloaded by the wrapper itself for outgoing
    // calls, but playIncoming() goes through the coordinator directly,
    // which takes a local path only — so URLs are downloaded here too.
    async function toLocalFile(file, kind) {
        if (Buffer.isBuffer(file)) {
            const ext = kind === 'video' ? '.mp4' : '.ogg';
            const tmp = path.join(workTmpDir, `voip_buf_${Date.now()}_${randomBytes(4).toString('hex')}${ext}`);
            await fs.promises.writeFile(tmp, file);
            return tmp;
        }
        if (isUrl(file)) {
            const maxBytes = kind === 'video' ? MAX_VIDEO_BYTES : MAX_AUDIO_BYTES;
            const response = await fetch(file, {
                headers: { 'User-Agent': 'Mozilla/5.0' },
                signal: AbortSignal.timeout(30000),
            });
            if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
            const declared = Number(response.headers.get('content-length') || 0);
            if (declared && declared > maxBytes) throw new Error(`Download too large: ${declared} bytes (max ${maxBytes})`);
            const data = Buffer.from(await response.arrayBuffer());
            if (data.length > maxBytes) throw new Error(`Download too large: ${data.length} bytes (max ${maxBytes})`);
            const ext = kind === 'video' ? '.mp4' : '.audio';
            const tmp = path.join(workTmpDir, `voip_${Date.now()}_${randomBytes(4).toString('hex')}${ext}`);
            await fs.promises.writeFile(tmp, data);
            return tmp;
        }
        return file; // local path — the wrapper validates it exists
    }

    // Build the media argument for voip.call()/accept()/callMany():
    // [{ audio: path } | { video: path }] — the object form FORCES the
    // kind instead of letting the wrapper guess it from the extension.
    async function toMediaItems(file, kind) {
        const list = (Array.isArray(file) ? file : [file]).filter((f) => f !== null && f !== undefined && f !== '');
        if (!list.length) throw new Error('No media file for the call.');
        const items = [];
        for (const f of list) {
            const local = await toLocalFile(f, kind);
            items.push(kind === 'video' ? { video: local } : { audio: local });
        }
        return items;
    }

    // --- LID resolution / session migration / USync pre-flight -----------
    // The hard-won Kurosaki-era fixes (see file header). Runs before
    // every outgoing dial; all diagnostics go through logDiag.
    async function prepareDial(target) {
        const pnJid = `${target}@s.whatsapp.net`;
        let jid = pnJid;
        try {
            const lid = await sock.signalRepository?.lidMapping?.getLIDForPN?.(pnJid);
            if (lid) {
                const lidUser = String(lid).split('@')[0].split(':')[0];
                if (lidUser) jid = lidUser + '@lid';
            }
        } catch (e) {
            logDiag(`call ${target}: LID lookup failed, dialling PN: ${e?.message || e}`);
        }
        logDiag(`call ${target}: peer JID = ${jid}`);
        // SESSION MIGRATION (the real fix for "No devices could be
        // keyed"): the call encrypts under the LID, but the bot's
        // WORKING Signal session with the peer lives under the PN.
        // Migrate the existing PN session(s) to the LID first, using
        // the library's own mechanism (signalRepository.migrateSession
        // — the same one learnIdentity uses). Only migrate when the LID
        // has no session yet; a failed migration is non-fatal (the call
        // falls back to the pre-key fetch).
        if (jid.endsWith('@lid')) {
            try {
                const lidHasSession = await sock.signalRepository?.validateSession?.(jid).catch(() => ({ exists: false }));
                logDiag(`call ${target}: LID session exists = ${!!lidHasSession?.exists}`);
                if (!lidHasSession?.exists) {
                    const result = await sock.signalRepository?.migrateSession?.(pnJid, jid);
                    logDiag(`call ${target}: session migration PN→LID = migrated ${result?.migrated ?? '?'}/${result?.total ?? '?'} (skipped ${result?.skipped ?? '?'})`);
                }
            } catch (e) {
                logDiag(`call ${target}: session migration FAILED (continuing, pre-key fetch will decide): ${e?.message || e}`);
            }
        }
        // PRE-FLIGHT (always logged): which devices does USync see for
        // this peer, and does each one have a Signal session? This is
        // the line that names the real cause when the call fails —
        // "0 devices" vs "N devices, 0 with sessions" vs "N devices,
        // M with sessions".
        try {
            const devices = await sock.getUSyncDevices?.([jid], true, false);
            const list = Array.isArray(devices) ? devices.map(d => (typeof d === 'string' ? d : d?.jid || d)) : [];
            logDiag(`call ${target}: USync devices for ${jid} = ${list.length} [${list.join(', ') || 'none'}]`);
            for (const deviceJid of list) {
                try {
                    const s = await sock.signalRepository?.validateSession?.(deviceJid).catch(() => ({ exists: false }));
                    logDiag(`call ${target}: session for ${deviceJid} = ${s?.exists ? 'YES' : 'NO'}${s?.reason ? ` (${s.reason})` : ''}`);
                } catch (e) {
                    logDiag(`call ${target}: session check failed for ${deviceJid}: ${e?.message || e}`);
                }
            }
        } catch (e) {
            logDiag(`call ${target}: USync pre-flight FAILED: ${e?.message || e}`);
        }
        return jid;
    }

    // --- incoming offers --------------------------------------------------
    // The ONLY offer path (see setupVoip in index.js). The supun
    // onIncoming shape ({ callId, jid, creator, isVideo, canAccept,
    // info }) is translated into the Kurosaki shape index.js reads
    // ({ id, from, caller, callerPn, isVideo, isGroup, groupJid }),
    // stored in the ringing registry, and fanned out to the adapter's
    // own onIncoming listeners. sock.ev 'call' offers are ignored in
    // index.js so an offer is never answered twice.
    if (typeof voip.onIncoming === 'function') {
        voip.onIncoming((offer) => {
            try {
                const callId = offer?.callId;
                if (!callId) return;
                const info = offer?.info || {};
                const translated = {
                    id: callId,
                    callId,
                    from: offer.jid || info.peerJid || null,
                    caller: offer.jid || info.peerJid || null,
                    callerPn: info.callerPn || offer.jid || info.peerJid || null,
                    creator: offer.creator || info.callCreator || null,
                    name: undefined,
                    isVideo: offer.isVideo === true,
                    isGroup: !!info.groupJid,
                    groupJid: info.groupJid || undefined,
                    canAccept: offer.canAccept !== false,
                    info,
                };
                ringing.set(callId, translated);
                for (const listener of [...incomingListeners]) {
                    try { listener(translated); } catch (e) { log('onIncoming listener failed:', e?.message || e); }
                }
            } catch (e) {
                log('onIncoming translate failed:', e?.message || e);
            }
        });
    }
    log(`Supun Voip ready (maxConcurrentCalls=${capacity}, resolution=${resolution})`);

    const adapter = {
        calls: voip,
        manager: voip,
        sock,

        activeCall() {
            for (const call of live) {
                if (call && !call._ended) return call;
            }
            return null;
        },

        activeCount() {
            let n = 0;
            for (const call of live) if (call && !call._ended) n += 1;
            return n;
        },

        // Outgoing 1:1 call. `file` is a prepared local path (.ogg audio /
        // .mp4 video from lib/media-convert.js), a URL, a Buffer, or an
        // ARRAY of them (a playlist, played in order in the same call by
        // the Voip wrapper — it auto-hangs-up when the playlist ends).
        async call(number, file, kind) {
            const target = digitsOnly(number);
            if (!target) throw new Error('Invalid phone number.');
            if (!file || (Array.isArray(file) && !file.length)) throw new Error('No media file for the call.');
            if (adapter.activeCount() >= capacity) throw new Error(`Maximum concurrent calls reached (${capacity}).`);
            const isVideo = kind === 'video';
            // LID-first diagnostics + session migration (see
            // prepareDial). NOTE: the dial itself still uses the PN
            // digits — the library's own resolvePeerLid re-resolves
            // PN→LID internally, and passing LID digits instead would
            // break that lookup (it would treat the LID as a phone
            // number).
            const jid = await prepareDial(target);
            const items = await toMediaItems(file, isVideo ? 'video' : 'audio');
            // Place the call. On failure, log the FULL error (message +
            // stack + cause) — the library swallows the per-device
            // encrypt errors into a no-op logger and only surfaces the
            // generic "No devices could be keyed", so without this the
            // run log never shows the real reason.
            let call;
            try {
                call = await voip.call(target, items, resolution, { autoEndCall: true });
            } catch (e) {
                const cause = e?.cause ? ` | cause: ${e.cause?.message || e.cause}` : '';
                const stack = e?.stack ? `\n${String(e.stack).slice(0, 1500)}` : '';
                logDiag(`call ${target}: voip.call FAILED — ${e?.message || e}${cause}${stack}`);
                throw e;
            }
            track(augmentCall(call, jid, log));
            log(`dialling ${target} (${kind || 'audio'}) callId=${call.callId || call.id}${items.length > 1 ? ` playlist(${items.length} items)` : ''}`);
            return call;
        },

        // GROUP CALL — multi-dial fallback (see file header: the library
        // ships NO true group-call API). Every member is dialled as a
        // separate 1:1 call via voip.callMany; members do NOT hear each
        // other. `file` may be a single path/URL/Buffer or a playlist
        // array. Returns the first successful call with `.results`
        // attached (the callMany result list) so index.js dialGroup()'s
        // "no member dialled" check keeps working; throws when no
        // member could be dialled at all.
        async callGroup(groupJid, file, kind) {
            if (!file || (Array.isArray(file) && !file.length)) throw new Error('No media file for the call.');
            if (!groupJid || !String(groupJid).endsWith('@g.us')) throw new Error('callGroup needs a group JID (...@g.us).');
            if (adapter.activeCount() >= capacity) throw new Error(`Maximum concurrent calls reached (${capacity}).`);
            const isVideo = kind === 'video';
            let participants = [];
            try {
                const meta = await sock.groupMetadata?.(groupJid);
                participants = Array.isArray(meta?.participants) ? meta.participants : [];
            } catch (e) {
                throw new Error(`callGroup: could not read group members: ${e?.message || e}`);
            }
            // The bot itself must not be dialled.
            const me = sock.authState?.creds?.me;
            const selfUsers = new Set(
                [me?.id, me?.lid].filter(Boolean).map((j) => String(j).split('@')[0].split(':')[0]),
            );
            const targets = [];
            for (const p of participants) {
                const pid = typeof p === 'string' ? p : p?.id;
                if (!pid) continue;
                const user = String(pid).split('@')[0].split(':')[0];
                if (selfUsers.has(user)) continue;
                if (String(pid).endsWith('@lid')) {
                    // voip.call() digits-strips its argument, so a LID
                    // cannot be dialled directly — resolve it back to a
                    // PN first; skip the member when that fails.
                    try {
                        const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(pid);
                        if (pn) targets.push(digitsOnly(pn));
                        else log(`callGroup: skipping LID-only member ${pid} (no PN mapping)`);
                    } catch (e) {
                        log(`callGroup: skipping LID-only member ${pid}: ${e?.message || e}`);
                    }
                } else {
                    targets.push(digitsOnly(pid));
                }
            }
            const uniqueTargets = [...new Set(targets.filter(Boolean))];
            if (!uniqueTargets.length) throw new Error('callGroup: no diallable group members (everyone is the bot, or LID-only with no PN mapping).');
            const items = await toMediaItems(file, isVideo ? 'video' : 'audio');
            let results;
            try {
                results = await voip.callMany(uniqueTargets, items, resolution, { autoEndCall: true });
            } catch (e) {
                const cause = e?.cause ? ` | cause: ${e.cause?.message || e.cause}` : '';
                const stack = e?.stack ? `\n${String(e.stack).slice(0, 1500)}` : '';
                logDiag(`callGroup ${groupJid}: voip.callMany FAILED — ${e?.message || e}${cause}${stack}`);
                throw e;
            }
            const firstOk = (Array.isArray(results) ? results : []).find(r => r?.call);
            if (!firstOk) {
                const firstErr = (Array.isArray(results) ? results : []).find(r => r?.error)?.error;
                throw new Error('No group member could be dialled' + (firstErr ? `: ${firstErr.message || firstErr}` : '.'));
            }
            // Track EVERY successful member dial (not just the first), so
            // activeCount()/end() cover the whole multi-dial.
            for (const r of results) {
                if (r?.call) track(augmentCall(r.call, `${digitsOnly(r.jid)}@s.whatsapp.net`, log));
            }
            const call = firstOk.call;
            call.groupJid = groupJid;
            call.isGroupCall = true;
            call.multiDial = true; // NOT a shared call: one 1:1 dial per member.
            call.results = results;
            log(`group call (multi-dial) started in ${groupJid} (${kind || 'audio'}) dialled=${uniqueTargets.length} ok=${results.filter(r => r?.call).length} callId=${call.callId || call.id}${items.length > 1 ? ` playlist(${items.length} items)` : ''}`);
            return call;
        },

        // Answer an incoming one-to-one offer on silence, exactly as the
        // Dnuz/Kurosaki adapters did: the caller is answered immediately
        // and playIncoming() swaps real media in once it has been
        // prepared. SYNCHRONOUS by design (index.js calls it without
        // await): returns a PendingCall that forwards the real Call once
        // the async accept resolves. The offer itself comes from the
        // adapter's ringing registry (populated from voip.onIncoming) —
        // the caller only passes the id, never the offer object.
        acceptIncoming({ id, from, isVideo = false } = {}) {
            if (!id) throw new Error('Incoming call has no call id.');
            if (adapter.activeCount() >= capacity) {
                throw new Error('Another call is already active.');
            }
            const incoming = ringing.get(id);
            const pending = new PendingCall(id, from, (async () => {
                if (!incoming) throw new Error(`Incoming call ${id} is not ringing (offer already answered, rejected, or missed).`);
                // Answer on silence: media 'silence' means the wrapper
                // loads no audio file, so the caller hears nothing until
                // playIncoming() swaps real media in. The offer's own
                // media type decides audio vs video, not the caller's
                // flag (answering a voice offer as video throws).
                const call = await voip.accept(id, 'silence', resolution, {});
                ringing.delete(id);
                track(augmentCall(call, from || incoming.caller, log));
                log(`incoming call accepted (silence): ${id} from ${from || incoming.caller || '?'}${incoming.isVideo ? ' [video]' : ''}`);
                return call;
            })(), log);
            return pending;
        },

        // Async incoming-answer convenience: same as acceptIncoming() but
        // resolves to the real Call once the accept completes (or to the
        // ended PendingCall if the accept failed — check `._ended`).
        async acceptIncomingAsync(opts = {}) {
            const pending = adapter.acceptIncoming(opts);
            await pending._ready;
            return pending._real || pending;
        },

        // Swap real media into an already-answered incoming call (the
        // Dnuz/Kurosaki playIncoming() contract). VoipCall has NO public
        // media-swap API (no enqueue/skip), so this goes through the
        // coordinator directly — the same calls the wrapper's own
        // playlist advance makes: loadAudio (+ loadVideo and
        // startVideoMidCall for video). Plays the file (or playlist
        // array — only the FIRST item is loaded; the screener plays
        // prompts one at a time) through the live call; does NOT
        // auto-hangup when it finishes — the caller (answerIncoming
        // watchdog / screener) owns the call lifetime. Returns false
        // when the call already ended.
        async playIncoming(call, file, isVideo = false) {
            if (!call || call._ended) return false;
            if (!file || (Array.isArray(file) && !file.length)) return false;
            // If this is a PendingCall whose accept has not resolved yet,
            // wait briefly for it (media prep usually takes longer than
            // the accept anyway). If the accept failed, _ended is true.
            if (call._ready && !call._real) {
                await Promise.race([
                    call._ready,
                    new Promise(r => setTimeout(r, 5000)),
                ]);
                if (call._ended) return false;
            }
            const real = call._real || call;
            if (!real || real._ended) return false;
            const callId = real.callId || real.id;
            if (!callId) return false;
            const coordinator = voip.coordinator;
            if (!coordinator || typeof coordinator.loadAudio !== 'function') return false;
            const first = Array.isArray(file) ? file[0] : file;
            let local;
            try {
                local = await toLocalFile(first, isVideo ? 'video' : 'audio');
            } catch (e) {
                log(`playIncoming: media resolve failed (${callId}):`, e?.message || e);
                return false;
            }
            try {
                if (isVideo) {
                    if (typeof coordinator.loadVideo === 'function') {
                        await coordinator.loadVideo(callId, local);
                    }
                    await coordinator.loadAudio(callId, local);
                    if (typeof coordinator.startVideoMidCall === 'function') {
                        await coordinator.startVideoMidCall(callId);
                    }
                } else {
                    await coordinator.loadAudio(callId, local);
                }
            } catch (e) {
                log(`playIncoming failed (${callId}):`, e?.message || e);
                return false;
            }
            log(`incoming call media playing: ${callId} (${isVideo ? 'video' : 'audio'})`);
            return true;
        },

        async hangup(callId) {
            if (!callId) {
                // No id: hang up everything (matches the Dnuz/Kurosaki
                // adapter's resetCallState() path).
                await Promise.allSettled([...live].map((call) => { try { return call.hangup?.(); } catch { return null; } }));
                return true;
            }
            const call = findLive(callId);
            if (call) {
                await call.hangup();
                return true;
            }
            // Ringing incoming offer the adapter never tracked as live.
            if (ringing.has(callId)) {
                try { await adapter.reject(callId); ringing.delete(callId); return true; } catch { return false; }
            }
            // Last resort: the Voip wrapper can end a call by id even
            // when the adapter never tracked it.
            if (typeof voip.hangup === 'function') {
                try { await voip.hangup(callId); return true; } catch { return false; }
            }
            return false;
        },

        async reject(callId, from) {
            // The Voip wrapper's reject() is the primary path
            // (coordinator.rejectCall). Fall back to the socket's raw
            // rejectCall when present, then to hangup.
            if (typeof voip.reject === 'function' && callId) {
                try {
                    await voip.reject(callId);
                    ringing.delete(callId);
                    return true;
                } catch (e) {
                    log(`voip.reject failed (${callId}):`, e?.message || e);
                }
            }
            if (typeof sock.rejectCall === 'function' && callId && from) {
                try {
                    await sock.rejectCall(callId, from);
                    ringing.delete(callId);
                    return true;
                } catch (e) {
                    log(`rejectCall failed (${callId}):`, e?.message || e);
                }
            }
            if (ringing.has(callId)) {
                ringing.delete(callId);
                return adapter.hangup(callId);
            }
            return false;
        },

        // Mute the bot's mic on a live call (VoipCall.mute — the engine
        // tells the other side, like the mute button in the app).
        async mute(callId, value = true) {
            const call = findLive(callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            if (typeof call.mute === 'function') {
                await call.mute(value);
                return true;
            }
            if (typeof call.setMuted === 'function') {
                await call.setMuted(value);
                return true;
            }
            return false;
        },

        // Silence media playback. VoipCall.silent() is native here (it
        // mutes the outgoing audio and stops video; un-silencing
        // resumes). NOTE: VoipCall.silent() returns the NEW silenced
        // state (a boolean), NOT a success flag — silent(false)
        // legitimately returns false — so the return value is ignored
        // and this method reports success/failure instead (the old
        // contract: true = silenced state changed, false = no live
        // call or the call refused). If the call has no media yet
        // (answered on silence), it just records the flag — the first
        // media played in via playIncoming() is unaffected, since that
        // path loads through the coordinator directly.
        async silent(callId, value) {
            const call = findLive(callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            if (typeof call.silent === 'function') {
                try {
                    await call.silent(value);
                    return true;
                } catch (e) {
                    log(`silent failed (${call.callId || call.id}):`, e?.message || e);
                    return false;
                }
            }
            return false;
        },

        // Upgrade an audio call to video (VoipCall.upgradeToVideo — in a
        // 1:1 call this asks the peer to upgrade; the peer must accept).
        // Returns false (instead of throwing) when the call is not in a
        // state that can upgrade, so index.js can report it honestly.
        async upgradeToVideo(callId) {
            const call = findLive(callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            if (call.videoEnabled) return true;
            try {
                await call.upgradeToVideo();
                return true;
            } catch (e) {
                log(`upgradeToVideo failed (${call.callId || call.id}):`, e?.message || e);
                return false;
            }
        },

        // Send an emoji reaction on a live call. Returns false (instead
        // of throwing) when the call does not support it, so index.js
        // can report "not connected / not supported" instead of crashing.
        async react(callId, emoji = '👍') {
            const call = findLive(callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            try {
                const res = call.react(emoji);
                return res !== false;
            } catch (e) {
                log(`react failed (${call.callId || call.id}):`, e?.message || e);
                return false;
            }
        },

        // Incoming-offer listening. index.js uses onIncoming() for offers
        // (the ONLY offer path — see setupVoip); `on`/`off` expose the
        // rest of the Voip client's events. Listeners get the translated
        // Kurosaki-shaped offer (see the onIncoming block above).
        onIncoming(listener) {
            if (typeof listener !== 'function') return () => {};
            incomingListeners.add(listener);
            return () => { incomingListeners.delete(listener); };
        },

        on(event, listener) {
            if (typeof voip.on === 'function') return voip.on(event, listener);
            return adapter;
        },

        off(event, listener) {
            if (typeof voip.off === 'function') return voip.off(event, listener);
            return adapter;
        },

        // Inbound audio for a live call: a Readable of PCM s16le mono
        // 16 kHz (the screener's recorder source), fed by the call's
        // 'inbound_audio' events. `call` may be a PendingCall (its
        // _real is used once the accept resolves).
        inboundStream(call, jid) {
            const real = call?._real || call;
            if (!real || typeof real.on !== 'function') return null;
            const stream = new Readable({ read() {} });
            const onAudio = (pcm) => {
                if (call._ended || real._ended) return;
                if (!pcm) return;
                try {
                    stream.push(Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm));
                } catch {}
            };
            const onEnded = () => {
                try { real.off?.('inbound_audio', onAudio); } catch {}
                stream.push(null);
            };
            const onError = (error) => {
                try { real.off?.('inbound_audio', onAudio); } catch {}
                stream.destroy(error instanceof Error ? error : new Error(String(error)));
            };
            real.on('inbound_audio', onAudio);
            real.once('ended', onEnded);
            real.once('error', onError);
            stream.once('close', () => {
                try { real.off?.('inbound_audio', onAudio); } catch {}
                try { real.off?.('ended', onEnded); } catch {}
                try { real.off?.('error', onError); } catch {}
            });
            return stream;
        },

        // Reconnect cleanup: hang up every live call, then discard the
        // adapter. The adapter MUST be discarded after this — a reconnect
        // creates a new socket, and each socket gets its own Voip client.
        async end() {
            await Promise.allSettled([...live].map((call) => { try { return call.hangup(); } catch { return null; } }));
            live.clear();
            ringing.clear();
            incomingListeners.clear();
            try { await voip.end?.(); } catch {}
        },
    };

    return adapter;
}

export { MAX_AUDIO_BYTES, MAX_VIDEO_BYTES };
