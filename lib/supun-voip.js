// Adapter between Zero MD's call commands and supunfernando-vip-baileys
// 0.0.9's VoIP layer — rebuilt from scratch on `makeVoipClient`, the
// entry point the package README documents.
//
// WHY THIS FILE EXISTS (Dec 18): the previous adapter
// (lib/kurosaki-voip.js) was a port of the Kurosaki `Voip` playlist
// wrapper. Calls placed but never connected (no ringing/connected
// visibility), and the adapter had accumulated Kurosaki-era patches.
// The user asked for a full rebuild "supun baileys eke kiyala thiyana
// widihata" — exactly as Supun Baileys documents it. This file drives
// the RAW client `makeVoipClient(sock)` returns, exactly as the README
// shows: one client, `voip.call(phone, opts)`, events
// 'ringing'/'connected'/'ended', `await call.waitForEnd()`, controls
// `call.end()` / `call.mute()` / `call.enqueue()` / `call.skip()` /
// screen share. The playlist / multi-dial / incoming-offer /
// silence features the README implies but the raw client does not
// ship are implemented HERE, in the adapter, on top of the client's
// real primitives (see "README CLAIMS THAT ARE WRONG" below).
//
// VERIFIED AGAINST THE SHIPPED 0.0.9 SOURCE (not the README alone):
//   makeVoipClient(sock, opts) -> new VoipClient({ existingSocket: sock,
//   ...opts })  (lib/Voip/index.js:627). The VoipClient is the RAW
//   engine; the `Voip` playlist class is a wrapper around it.
//   VoipClient:
//     .connect() — MUST be awaited before call()/answer(); otherwise
//       "Not connected. Call connect() first."
//     .call(phoneNumber, opts) -> ActiveCall. opts:
//       { audioSource, isVideo, videoSource, videoConfig,
//         durationMs } — durationMs DEFAULTS TO 120000 (2 min auto-end!),
//       so the adapter ALWAYS passes durationMs: 0 (the `Voip` class
//       does the same). ONE file only — no playlist.
//     .answer(callId, opts) -> ActiveCall. opts:
//       { audioSource, videoSource, durationMs } (durationMs defaults
//       0). audioSource 'silence' (or omitted) answers on silence.
//     .disconnect() — ends all active calls.
//     .coordinator — the WaVoipCoordinator: loadAudio/loadVideo/
//       startVideoMidCall/stopVideoMidCall/setMute/setScreenShare/
//       sendReaction/getCall/getCalls/rejectCall/endCall, and the
//       events 'call_incoming' / 'call_state' / 'call_ended' /
//       'call_error' / 'call_inbound_audio' / 'call_outbound_audio_finished'.
//     .activeCalls — array of live ActiveCalls.
//   ActiveCall (what client.call()/answer() return):
//     .callId, .setMute(muted), .raiseHand(), .shareScreen(sharing),
//     .react(emoji), .upgradeToVideo(), .end(), .waitForEnd(),
//     events 'ringing'/'connected'/'ended'/'error' + forwarded
//     'peer_mute'/'hand_raise'/'reaction'/'screen_share'/'peer_video'/
//     'inbound_audio'/'inbound_video'/'audio_finished',
//     getters .connected / .ended. THERE IS NO .mute() (it is
//     setMute), NO .hangup() (it is end()), NO .silent(), NO
//     .enqueue()/.skip()/.startScreenShare() — the adapter adds those.
//
// README CLAIMS THAT ARE WRONG in the shipped 0.0.9 (do not rely on
// them — the adapter implements the missing pieces itself):
//   - `voip.call(phone, { playlist, video, videoPlaylist, idleGraceMs,
//     durationMs })` — the raw client takes NO playlist / videoPlaylist
//     / idleGraceMs. Its call is (phoneNumber, { audioSource, isVideo,
//     videoSource, videoConfig, durationMs }). Playlist is implemented
//     in THIS adapter (dial first item, advance on 'audio_finished').
//   - `call.enqueue()` / `call.skip()` — do NOT exist. Implemented in
//     this adapter on the call's playlist queue.
//   - `call.startScreenShare()` / `call.stopScreenShare()` — do NOT
//     exist. The real method is `call.shareScreen(bool)`; the adapter
//     adds start/stop shims that call it.
//   - `call.mute(true)` — the real method is `call.setMute(bool)`; the
//     adapter adds a mute() shim.
//   - `voip.callGroup()` / `voip.joinGroupCall()` — do NOT exist (only
//     commented-out README examples). .gcall keeps the multi-dial
//     fallback (one 1:1 call per member via Promise.allSettled, the
//     same shape the `Voip` class's callMany used); members do NOT
//     hear each other. `.multiDial` is true, `.isGroupCall` is true.
//   - `call.silent()` — does NOT exist on ActiveCall. Implemented in
//     this adapter from the `Voip` class's recipe: setMute(true) +
//     stopVideoMidCall (video only); unsilence reverses it.
//
// LID DIALING — how a LID target is resolved/dialled:
//   The raw client resolves PN→LID itself (`resolvePeerLid` in
//   voipClient.js: `sock.signalRepository.lidMapping.getLIDForPN`).
//   So the adapter dials with the PHONE-NUMBER digits and lets the
//   client re-resolve to the LID — passing LID digits instead would
//   break the lookup. The adapter still does its OWN PN→LID resolution
//   before dialling, because that is what the session migration and
//   the USync pre-flight need (see prepareDial).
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
// (Note: the Dec 18 run log showed "✅ UDP OK", so the relay path may
// work on the current runner — retest live.)
//
// Exported interface (SAME names/signatures as lib/kurosaki-voip.js,
// so index.js, plugins/gcall.js and lib/call-screener.js need no
// changes — only the import line in index.js changed):
//   buildCallOptions(file, kind)     — compat shim, returns a media descriptor
//   createVoipAdapter(sock, opts)    — async, returns the adapter object
// Adapter object:
//   .calls / .manager                — the underlying VoipClient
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
// Augmented call (what call()/acceptIncoming() return) additionally has:
//   .state (2 ringing / 6 connected / 0 ended — the numeric state
//     index.js polls), .target (JID), ._ended, .waitForEnd(),
//     .mute() / .silent() / .shareScreen() / .startScreenShare() /
//     .stopScreenShare() / .enqueue(file, kind) / .skip() / .end() /
//     .hangup(), and a playlist queue (._playlist) when dialled with
//     more than one item.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { makeVoipClient } from 'supunfernando-vip-baileys';

// Synthetic Elaina/Dnuz/Kurosaki-compatible call states, for the
// index.js code that polls `call.state` (watchCallState / armAutoHangup).
const STATE_RINGING = 2;
const STATE_CONNECTING = 5;
const STATE_CONNECTED = 6;
const STATE_ENDED = 0;

// Media limits enforced by index.js resolveDialMedia() (same 20/50 MB
// as the old adapter, and the same caps the old Voip wrapper enforced
// on URL downloads, so the limits agree).
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

const isUrl = (s) => /^https?:\/\//i.test(String(s || ''));
const digitsOnly = (n) => String(n || '').replace(/\D/g, '');

// callResolution ('480p') stays a plain string here — it is mapped to a
// videoConfig { width, height } for the raw client's startCall (the
// engine spreads it over its own defaults, so a partial config is
// fine). An unknown string falls back to 480p.
const RESOLUTION_DIMS = {
    '240p': { width: 426, height: 240 },
    '360p': { width: 640, height: 360 },
    '480p': { width: 854, height: 480 },
    '720p': { width: 1280, height: 720 },
    '1080p': { width: 1920, height: 1080 },
};
function videoConfigFor(callResolution) {
    const key = String(callResolution || '480p').toLowerCase();
    return RESOLUTION_DIMS[key] || RESOLUTION_DIMS['480p'];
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
// Per-call shims: make a raw ActiveCall look like the call object index.js
// already handles (numeric .state, JID .target, ._ended, .waitForEnd(),
// .mute()/.silent()/.enqueue()/.skip()/screen-share shims).
// ---------------------------------------------------------------------------
function augmentCall(call, target, ctx) {
    const { client, log, onEnded, toLocalFile } = ctx;
    if (!call) return call;
    const coordinator = client?.coordinator || null;
    const callId = call.callId || call.id || null;
    // ActiveCall.target does not exist (the raw client has no .target) —
    // set the JID form index.js logs and the screener/dial code expect.
    try {
        Object.defineProperty(call, 'target', { value: target || null, writable: true, configurable: true });
    } catch {
        call.target = target || null;
    }
    call.state = STATE_RINGING;
    if (callId && !call.id) call.id = callId;
    call._ended = false;
    call._endReason = undefined;
    call._silenced = false;
    call._currentKind = null;
    call._playlist = null; // { items: [{ kind, source }], index } — set by call() for playlists
    const dialledAt = Date.now();
    if (typeof call.waitForEnd !== 'function') {
        call.waitForEnd = () => new Promise((resolve) => {
            if (call._ended) return resolve(call._endReason || 'ended');
            call.once('ended', (reason) => resolve(reason || 'ended'));
        });
    }
    // ActiveCall has .end() but no .hangup() — index.js and the adapter
    // call both. (ActiveCall.end() ends via coordinator.endCall.)
    if (typeof call.hangup !== 'function') {
        call.hangup = () => call.end();
    }
    if (typeof call.end !== 'function' && typeof call.hangup === 'function') {
        call.end = () => call.hangup();
    }
    // ActiveCall has .setMute(), not .mute() (the README's name).
    if (typeof call.mute !== 'function') {
        call.mute = async (value = true) => {
            if (typeof call.setMute === 'function') { await call.setMute(!!value); return true; }
            if (coordinator && typeof coordinator.setMute === 'function') { coordinator.setMute(callId, !!value); return true; }
            return false;
        };
    }
    // ActiveCall has NO .silent() — implemented from the `Voip` class's
    // recipe: mute the mic + stop the video track; unsilence reverses
    // both. Returns the NEW silenced state (like the old VoipCall).
    if (typeof call.silent !== 'function') {
        call.silent = async (value) => {
            if (call._ended) return call._silenced;
            const next = value === undefined ? !call._silenced : !!value;
            if (next === call._silenced) return call._silenced;
            call._silenced = next;
            try {
                if (next) {
                    if (typeof call.setMute === 'function') await call.setMute(true);
                    else if (coordinator) coordinator.setMute(callId, true);
                    if (call._currentKind === 'video' && coordinator && typeof coordinator.stopVideoMidCall === 'function') {
                        await coordinator.stopVideoMidCall(callId, { keepSource: true });
                    }
                } else {
                    if (typeof call.setMute === 'function') await call.setMute(false);
                    else if (coordinator) coordinator.setMute(callId, false);
                    if (call._currentKind === 'video' && coordinator && typeof coordinator.startVideoMidCall === 'function') {
                        await coordinator.startVideoMidCall(callId);
                    }
                }
                call.emit('silent', call._silenced);
            } catch (e) {
                call._silenced = !next;
                call.emit('error', new Error(`Failed to ${next ? 'silence' : 'resume'} call: ${e?.message || e}`));
            }
            return call._silenced;
        };
    }
    Object.defineProperty(call, 'isSilenced', { get() { return !!call._silenced; }, configurable: true });
    // Screen share: ActiveCall has .shareScreen(bool); the README's
    // start/stop names are shims over it.
    if (typeof call.startScreenShare !== 'function') {
        call.startScreenShare = async () => {
            if (typeof call.shareScreen === 'function') return call.shareScreen(true);
            if (coordinator && typeof coordinator.setScreenShare === 'function') return coordinator.setScreenShare(callId, true);
            return false;
        };
    }
    if (typeof call.stopScreenShare !== 'function') {
        call.stopScreenShare = async () => {
            if (typeof call.shareScreen === 'function') return call.shareScreen(false);
            if (coordinator && typeof coordinator.setScreenShare === 'function') return coordinator.setScreenShare(callId, false);
            return false;
        };
    }
    // Playlist controls (README names; the raw client has neither).
    // enqueue() appends to this call's playlist queue — the item is
    // resolved (Buffer/URL → local file) when its turn comes.
    // skip() jumps to the next queued item now (or hangs up when the
    // queue is exhausted — same autoEndCall rule as playlist end).
    if (typeof call.enqueue !== 'function') {
        call.enqueue = (file, kind = 'audio') => {
            if (!file) return false;
            if (!call._playlist) call._playlist = { items: [], index: -1 };
            call._playlist.items.push({ kind: kind === 'video' ? 'video' : 'audio', source: file });
            return true;
        };
    }
    if (typeof call.skip !== 'function') {
        call.skip = () => ctx.advancePlaylist(call);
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
    };
    call.on('ringing', () => {
        if (!call._ended) {
            call.state = STATE_RINGING;
            log(`call ringing: ${callId || target}`);
        }
    });
    call.on('connected', () => {
        if (!call._ended) {
            call.state = STATE_CONNECTED;
            log(`call connected: ${callId || target} (${Date.now() - dialledAt}ms after dial)`);
        }
    });
    call.on('ended', (reason) => {
        log(`call ended: ${callId || target} (${Date.now() - dialledAt}ms) reason=${reason || 'ended'}`);
        finish(reason || 'ended');
    });
    // Playlist advance: the engine fires 'audio_finished' when the
    // current outbound item ends. (If the engine ever stops emitting
    // it, index.js's armAutoHangup watchdog still ends the call after
    // the media duration, so a missed event degrades to a late hangup,
    // never a stuck call.)
    call.on('audio_finished', () => {
        if (!call._ended && call._playlist) void ctx.advancePlaylist(call);
    });
    // ALWAYS attach an 'error' listener: an EventEmitter 'error' with no
    // listener throws and can kill the worker. Callers may add their own
    // listeners too; this one only logs.
    call.on('error', (error) => {
        log(`call error (${callId || target}):`, error?.message || error);
    });
    return call;
}

// ---------------------------------------------------------------------------
// PendingCall — synchronous stand-in for a Call whose accept has not
// resolved yet. index.js calls acceptIncoming() WITHOUT await and uses the
// returned object immediately (call.once('ended'), call._ended, waitForEnd,
// playIncoming), so the adapter cannot return a Promise here. Same shape
// as the old adapter's PendingCall.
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
                    try { void real.end?.(); } catch {}
                }
                for (const ev of ['ringing', 'connected', 'ended', 'error', 'stateChange',
                    'participantJoin', 'participantLeave', 'handRaised', 'reaction',
                    'screenShare', 'peerVideo', 'videoUpgradeRequest', 'inbound_audio',
                    'inbound_video', 'item', 'playlist_ended', 'silent', 'audio_finished']) {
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
        if (this._real) return this._real.end();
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
    // Injectable VoIP client for tests: a VoipClient-shaped instance (or
    // a factory returning one). Defaults to a real client from
    // makeVoipClient(sock) — the README's entry point.
    voipClient,
} = {}) {
    // The media sessions decode with ffmpeg (already on PATH via
    // index.js start()); this is a belt-and-braces fallback.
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
    const videoConfig = videoConfigFor(callResolution);
    const workTmpDir = tmpDir || process.env.TMP_DIR || os.tmpdir();
    try { fs.mkdirSync(workTmpDir, { recursive: true }); } catch {}

    // The ONE VoIP engine on this socket: the raw client from
    // makeVoipClient, exactly as the README shows. (The old adapter
    // used the `Voip` playlist wrapper around this same client; this
    // rebuild drives the client directly.)
    let client = null;
    if (voipClient) {
        client = typeof voipClient === 'function' ? await voipClient(sock) : voipClient;
    } else {
        client = makeVoipClient(sock, {
            maxConcurrentCalls: capacity,
            voipLogLevel: debug ? 'debug' : (logLevel || 'warn'),
        });
    }
    if (!client || typeof client.call !== 'function' || typeof client.answer !== 'function') {
        throw new Error('supunfernando-vip-baileys makeVoipClient did not return a VoipClient (missing call()/answer()) — the injected voipClient is not VoipClient-shaped.');
    }
    // connect() wires the socket into the coordinator; call()/answer()
    // throw "Not connected" until it has run. (The `Voip` wrapper's
    // listen() does the same thing.)
    if (typeof client.connect === 'function') {
        await client.connect();
    }
    const coordinator = client.coordinator || null;
    if (!coordinator) {
        throw new Error('VoIP client connected but has no coordinator — calls cannot be placed.');
    }

    const live = new Set();
    const ringing = new Map(); // callId -> translated incoming offer (still ringing)
    const incomingListeners = new Set();
    let pendingDials = 0; // in-flight dials (capacity counts live + pending, like the old Voip class)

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
    // The raw client takes a local path (audioSource / videoSource) —
    // Buffers are NOT accepted, so write them to temp files first.
    // URLs are downloaded here (the client does not download them).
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
        return file; // local path — the client validates it exists
    }

    // Build the adapter's media items: [{ kind, source }] — the object
    // form FORCES the kind instead of letting anything guess it from
    // the extension. `file` may be one path/URL/Buffer or an ARRAY of
    // them (a playlist, played in order in the same call).
    async function toMediaItems(file, kind) {
        const list = (Array.isArray(file) ? file : [file]).filter((f) => f !== null && f !== undefined && f !== '');
        if (!list.length) throw new Error('No media file for the call.');
        const items = [];
        for (const f of list) {
            const local = await toLocalFile(f, kind);
            items.push({ kind: kind === 'video' ? 'video' : 'audio', source: local });
        }
        return items;
    }

    // Playlist advance (adapter-level — the raw client has no playlist).
    // Loads the next queued item into the live call via the coordinator;
    // when the queue is exhausted the call auto-hangs-up (autoEndCall
    // semantics, same as the old `Voip` wrapper). Returns true when an
    // item was loaded, false when the call ended / had no queue.
    async function advancePlaylist(call) {
        const pl = call?._playlist;
        if (!call || call._ended || !pl) return false;
        const next = pl.items[pl.index + 1];
        if (!next) {
            log(`playlist ended (${call.callId || call.id}): auto-hangup`);
            try { await call.end(); } catch {}
            return false;
        }
        pl.index += 1;
        try {
            const local = await toLocalFile(next.source, next.kind);
            call._currentKind = next.kind;
            if (next.kind === 'video') {
                await coordinator.loadVideo(call.callId, local);
                await coordinator.loadAudio(call.callId, local);
                if (typeof coordinator.startVideoMidCall === 'function') {
                    await coordinator.startVideoMidCall(call.callId);
                }
            } else {
                await coordinator.loadAudio(call.callId, local);
            }
            call.emit('item', { index: pl.index, kind: next.kind, source: local });
            return true;
        } catch (e) {
            log(`playlist advance failed (${call.callId || call.id}):`, e?.message || e);
            call.emit('error', e);
            return false;
        }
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
    // The raw client has NO onIncoming — the `Voip` wrapper added it by
    // listening to the coordinator's 'call_incoming' event. This adapter
    // does the same thing directly: the listener receives the
    // coordinator's CallInfo, translated into the Kurosaki shape
    // index.js reads ({ id, from, caller, callerPn, isVideo, isGroup,
    // groupJid }), stored in the ringing registry, and fanned out to
    // the adapter's own onIncoming listeners. sock.ev 'call' offers are
    // ignored in index.js so an offer is never answered twice.
    coordinator.on('call_incoming', (info) => {
        try {
            const callId = info?.callId;
            if (!callId) return;
            const offer = {
                callId,
                jid: info.peerJid || null,
                creator: info.callCreator || null,
                isVideo: info.mediaType === 'video',
                canAccept: info.canAccept !== false,
                info,
            };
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
    log(`Supun VoipClient ready (maxConcurrentCalls=${capacity}, resolution=${callResolution})`);

    const ctx = {
        client,
        log,
        onEnded: null,
        toLocalFile,
        advancePlaylist: null, // set below (needs `adapter` for nothing — direct fn)
    };
    ctx.advancePlaylist = advancePlaylist;

    // Internal dial: one outgoing 1:1 call through the raw client.
    // `bypassCapacity` is for callGroup members only — the group dial
    // checks capacity once up front (like the old `Voip` callMany,
    // which asserted capacity per member from the same live+pending
    // count), so members share the one check instead of each failing
    // on the first member's reservation.
    async function dialOne(number, items, kind, bypassCapacity = false) {
        const target = digitsOnly(number);
        if (!target) throw new Error('Invalid phone number.');
        if (!items?.length) throw new Error('No media file for the call.');
        if (!bypassCapacity && live.size + pendingDials >= capacity) {
            throw new Error(`Maximum concurrent calls reached (${capacity}).`);
        }
        const isVideo = kind === 'video';
        // LID-first diagnostics + session migration (see prepareDial).
        // NOTE: the dial itself still uses the PN digits — the client's
        // own resolvePeerLid re-resolves PN→LID internally, and passing
        // LID digits instead would break that lookup.
        const jid = await prepareDial(target);
        const first = items[0];
        // Place the call. durationMs: 0 is REQUIRED — the raw client
        // defaults it to 120000 (2 min auto-end); the old `Voip` class
        // passed 0 too. On failure, log the FULL error (message +
        // stack + cause) — the library swallows the per-device encrypt
        // errors into a no-op logger and only surfaces the generic "No
        // devices could be keyed", so without this the run log never
        // shows the real reason.
        let call;
        pendingDials += 1;
        try {
            call = await client.call(target, {
                audioSource: first.source,
                isVideo,
                ...(isVideo ? { videoSource: first.source } : {}),
                videoConfig: isVideo ? videoConfig : undefined,
                durationMs: 0,
            });
        } catch (e) {
            const cause = e?.cause ? ` | cause: ${e.cause?.message || e.cause}` : '';
            const stack = e?.stack ? `\n${String(e.stack).slice(0, 1500)}` : '';
            logDiag(`call ${target}: voip.call FAILED — ${e?.message || e}${cause}${stack}`);
            throw e;
        } finally {
            pendingDials -= 1;
        }
        track(augmentCall(call, jid, ctx));
        // Set AFTER augmentCall: it initialises _currentKind/_playlist
        // to null, so setting them before would be wiped. The playlist
        // is ALWAYS initialised (even for a single item) so that
        // enqueue()/skip() work on any live call and 'audio_finished'
        // auto-hangs-up when the queue is exhausted.
        call._currentKind = first.kind;
        call._playlist = { items, index: 0 };
        // The first item starts playing when the call connects (not at
        // dial time — listeners are attached after call() returns, so a
        // synchronous emit here would be unobservable). Later items are
        // emitted by advancePlaylist() as they start.
        call.once('connected', () => {
            if (!call._ended) call.emit('item', { index: 0, kind: first.kind, source: first.source });
        });
        log(`dialling ${target} (${kind || 'audio'}) callId=${call.callId || call.id}${items.length > 1 ? ` playlist(${items.length} items)` : ''}`);
        return call;
    }

    const adapter = {
        calls: client,
        manager: client,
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
        // ARRAY of them (a playlist — the adapter plays the items in
        // order in the same call and auto-hangs-up when it ends).
        async call(number, file, kind) {
            const isVideo = kind === 'video';
            const items = await toMediaItems(file, isVideo ? 'video' : 'audio');
            return dialOne(number, items, kind);
        },

        // GROUP CALL — multi-dial fallback (see file header: the library
        // ships NO true group-call API). Every member is dialled as a
        // separate 1:1 call via Promise.allSettled (the same shape the
        // old `Voip` class's callMany used); members do NOT hear each
        // other. `file` may be a single path/URL/Buffer or a playlist
        // array. Returns the first successful call with `.results`
        // attached (the callMany result list) so index.js dialGroup()'s
        // "no member dialled" check keeps working; throws when no
        // member could be dialled at all.
        async callGroup(groupJid, file, kind) {
            if (!file || (Array.isArray(file) && !file.length)) throw new Error('No media file for the call.');
            if (!groupJid || !String(groupJid).endsWith('@g.us')) throw new Error('callGroup needs a group JID (...@g.us).');
            if (adapter.activeCount() + pendingDials >= capacity) throw new Error(`Maximum concurrent calls reached (${capacity}).`);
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
                    // client.call() digits-strips its argument, so a LID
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
                const settled = await Promise.allSettled(
                    uniqueTargets.map((t) => dialOne(t, items, kind, true)),
                );
                results = settled.map((result, index) => result.status === 'fulfilled'
                    ? { jid: uniqueTargets[index], call: result.value }
                    : { jid: uniqueTargets[index], error: result.reason });
            } catch (e) {
                const cause = e?.cause ? ` | cause: ${e.cause?.message || e.cause}` : '';
                const stack = e?.stack ? `\n${String(e.stack).slice(0, 1500)}` : '';
                logDiag(`callGroup ${groupJid}: multi-dial FAILED — ${e?.message || e}${cause}${stack}`);
                throw e;
            }
            const firstOk = (Array.isArray(results) ? results : []).find(r => r?.call);
            if (!firstOk) {
                const firstErr = (Array.isArray(results) ? results : []).find(r => r?.error)?.error;
                throw new Error('No group member could be dialled' + (firstErr ? `: ${firstErr.message || firstErr}` : '.'));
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
        // old adapter did: the caller is answered immediately and
        // playIncoming() swaps real media in once it has been prepared.
        // SYNCHRONOUS by design (index.js calls it without await):
        // returns a PendingCall that forwards the real Call once the
        // async accept resolves. The offer itself comes from the
        // adapter's ringing registry (populated from the coordinator's
        // 'call_incoming' event) — the caller only passes the id, never
        // the offer object.
        acceptIncoming({ id, from, isVideo = false } = {}) {
            if (!id) throw new Error('Incoming call has no call id.');
            if (adapter.activeCount() + pendingDials >= capacity) {
                throw new Error('Another call is already active.');
            }
            const incoming = ringing.get(id);
            const pending = new PendingCall(id, from, (async () => {
                if (!incoming) throw new Error(`Incoming call ${id} is not ringing (offer already answered, rejected, or missed).`);
                // Answer on silence: no audioSource means the client
                // loads no audio file, so the caller hears nothing until
                // playIncoming() swaps real media in. The offer's own
                // media type decides audio vs video, not the caller's
                // flag (answering a voice offer as video throws).
                const call = await client.answer(id, { durationMs: 0 });
                ringing.delete(id);
                track(augmentCall(call, from || incoming.caller, ctx));
                // Set AFTER augmentCall (it initialises _currentKind).
                call._currentKind = incoming.isVideo ? 'video' : 'audio';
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
        // old playIncoming() contract). The raw client has NO media-swap
        // API, so this goes through the coordinator directly — the same
        // calls the client's own call() path makes: loadAudio (+
        // loadVideo and startVideoMidCall for video). Plays the file (or
        // playlist array — only the FIRST item is loaded; the screener
        // plays prompts one at a time) through the live call; does NOT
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
                // No id: hang up everything (matches the old adapter's
                // resetCallState() path).
                await Promise.allSettled([...live].map((call) => { try { return call.end?.(); } catch { return null; } }));
                return true;
            }
            const call = findLive(callId);
            if (call) {
                await call.end();
                return true;
            }
            // Ringing incoming offer the adapter never tracked as live.
            if (ringing.has(callId)) {
                try { await adapter.reject(callId); ringing.delete(callId); return true; } catch { return false; }
            }
            // Last resort: the coordinator can end a call by id even
            // when the adapter never tracked it.
            if (coordinator && typeof coordinator.endCall === 'function') {
                try { await coordinator.endCall(callId); return true; } catch { return false; }
            }
            return false;
        },

        async reject(callId, from) {
            // The raw client has NO reject() — the coordinator's
            // rejectCall is the primary path (the old `Voip` wrapper's
            // reject() did exactly this). Fall back to the socket's raw
            // rejectCall when present, then to hangup.
            if (coordinator && typeof coordinator.rejectCall === 'function' && callId) {
                try {
                    await coordinator.rejectCall(callId);
                    ringing.delete(callId);
                    return true;
                } catch (e) {
                    log(`coordinator.rejectCall failed (${callId}):`, e?.message || e);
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

        // Mute the bot's mic on a live call (ActiveCall.setMute — the
        // engine tells the other side, like the mute button in the app).
        async mute(callId, value = true) {
            const call = findLive(callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            if (typeof call.mute === 'function') {
                await call.mute(value);
                return true;
            }
            if (typeof call.setMute === 'function') {
                await call.setMute(value);
                return true;
            }
            return false;
        },

        // Silence media playback. Implemented from the old `Voip` class's
        // recipe (see augmentCall): mutes the mic and stops the video
        // track; un-silencing resumes both. Returns true when the call
        // accepted the change (the old contract: true = silenced state
        // changed, false = no live call or the call refused). If the
        // call has no media yet (answered on silence), it just records
        // the flag — the first media played in via playIncoming() is
        // unaffected, since that path loads through the coordinator
        // directly.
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

        // Upgrade an audio call to video (ActiveCall.upgradeToVideo — in
        // a 1:1 call this asks the peer to upgrade; the peer must accept).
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
        // coordinator's events. Listeners get the translated
        // Kurosaki-shaped offer (see the coordinator listener above).
        onIncoming(listener) {
            if (typeof listener !== 'function') return () => {};
            incomingListeners.add(listener);
            return () => { incomingListeners.delete(listener); };
        },

        on(event, listener) {
            if (coordinator && typeof coordinator.on === 'function') return coordinator.on(event, listener);
            return adapter;
        },

        off(event, listener) {
            if (coordinator && typeof coordinator.off === 'function') return coordinator.off(event, listener);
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
        // creates a new socket, and each socket gets its own VoipClient.
        async end() {
            await Promise.allSettled([...live].map((call) => { try { return call.end(); } catch { return null; } }));
            live.clear();
            ringing.clear();
            incomingListeners.clear();
            try { client.disconnect?.(); } catch {}
        },
    };

    return adapter;
}

export { MAX_AUDIO_BYTES, MAX_VIDEO_BYTES };
