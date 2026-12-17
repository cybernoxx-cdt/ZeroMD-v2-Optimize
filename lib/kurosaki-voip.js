// Adapter between Zero MD's call commands and kurosaki-baileys 1.0.8's
// CallManager (`sock.calls`, the whatsapp-rust/WASM engine).
//
// This replaces lib/dnuz-voip.js. Read the decision first — it is load-
// bearing and was verified against the installed source:
//
//   USE `sock.calls` (CallManager), NEVER `sock.voip` (VoipClient).
//   VoipClient never creates an ActiveCall for an INCOMING call, so
//   acceptCall() cannot play media into one and there is no inbound-audio
//   event for it — incoming auto-answer AND the call screener would both
//   be broken. CallManager's `incoming.accept()` returns a real `Call`
//   with `subscribe(player)` (outgoing audio) and
//   `call.receiver.subscribe()` (inbound PCM s16le mono 16 kHz).
//   `sock.calls` and `sock.voip` are mutually exclusive per socket:
//   this file touches ONLY `sock.calls`.
//
// ---------------------------------------------------------------------------
// .gcall — TRUE GROUP CALL. Unlike Dnuz (which had no group-call API and
// multi-dialled members as separate 1:1 calls), Kurosaki's
// `calls.placeGroupCall(groupJid)` rings every member of the group into
// ONE shared call, so members hear each other. If the server rejects the
// group offer with 427, the manager itself falls back to a call link
// (verified in node_modules/kurosaki-baileys/lib/CallManager/dist/
// manager.js: `placeGroupCall` with `linkFallback: true` creates a link,
// joins it, and sends the link text to the group). The adapter passes
// `linkFallback: true` on every group call.
// ---------------------------------------------------------------------------
//
// Exported interface (SAME names/signatures as lib/dnuz-voip.js, so the
// index.js wiring changes are minimal):
//   buildCallOptions(file, kind)     — compat shim, returns a media descriptor
//   createVoipAdapter(sock, opts)    — async, returns the adapter object
// Adapter object:
//   .calls / .manager                — the underlying CallManager
//   .sock                            — the Baileys socket
//   .activeCall()                    — first live call, or null
//   .activeCount()                   — number of live calls (adapter-tracked)
//   .call(number, file, kind)        — outgoing 1:1 audio/video call
//   .callGroup(groupJid, file, kind) — TRUE group call (see header);
//                                      returns the single augmented Call
//                                      (with `.results` for index.js compat)
//   .acceptIncoming({ id, from, isVideo }) — answer an incoming 1:1 offer
//                                      on silence; use playIncoming() for media
//   .playIncoming(call, file, isVideo)     — swap real media into an
//                                      already-answered incoming call
//   .hangup(callId)                  — hang up one call (or all, if no id)
//   .reject(callId, from)            — reject a ringing incoming call
//   .end()                           — hang up everything; discard adapter
//   .onIncoming(listener) / .on(event, listener) — passthroughs to the
//                                      CallManager
//   .mute(callId, value) / .silent(callId, value) / .upgradeToVideo(callId)
//   .react(callId, emoji)            — in-call controls
//
// Kurosaki API facts this file relies on (verified against the installed
// node_modules/kurosaki-baileys 1.0.8 source, lib/CallManager/dist/*.d.ts
// and manager.js — NOT against the mapping agent's notes alone):
//   sock.calls — lazy CallManager (created on first access; do NOT call
//     createCallManager yourself unless sock.calls is absent). Never
//     use sock.voip on the same socket.
//   Calls namespace (import { Calls } from 'kurosaki-baileys'):
//     createAudioPlayer(), createAudioResource(input, { inputType? }),
//     createVideoResource(input, { width, height, fps? }),
//     createVideoPlayer(), entersState(target, status, timeoutMs),
//     CallStatus { Offering, Ringing, Waiting, Connecting, Active, Ended },
//     AudioPlayerStatus { Idle, Buffering, Playing, Paused, AutoPaused }.
//     (These live ONLY under the Calls namespace / CallManager submodule —
//     they are NOT top-level exports of 'kurosaki-baileys'.)
//   CallManager events: 'incoming' (IncomingCall), 'missed',
//     'endedElsewhere', 'groupCallNotice', 'error'.
//   IncomingCall: .id/.from (device jid)/.caller (user jid)/.callerPn/
//     .name/.isVideo/.isGroup/.groupJid/.participants;
//     .accept({ video?, fps? }) -> Call; .reject().
//     NOTE: accept({ video: true }) THROWS for a voice call — answer it
//     as voice, then startVideo().
//   calls.place(jid, { video?, fps? }) -> Call (resolves in Offering;
//     wait for Active with entersState).
//   calls.placeGroupCall(targets, { video?, fps?, group?, linkFallback? })
//     — targets is a '@g.us' JID (rings every member) or a list of user
//     JIDs. linkFallback IS honoured by the shipped manager.js (the .d.ts
//     omits it): on a 427 rejection it creates + joins a call link and
//     sends the link to the group.
//   Call: .id/.peer/.creator/.kind/.state { status, endReason? }/
//     .status/.muted/.videoEnabled/.participants/.groupState;
//     .subscribe(audioPlayer | videoPlayer); .setMuted(bool);
//     .startVideo({ fps? }) (1:1: asks the peer to upgrade);
//     .acceptVideo(); .resumeVideo(); .stopVideo(); .invite(jid);
//     .ring(jid); .raiseHand(); .react(emoji) (group calls);
//     .startScreenShare()/.stopScreenShare(); .stats(); .hangup();
//     .destroy() (alias of hangup); .receiver.subscribe(jid?, { end? })
//     -> Readable of PCM s16le mono 16 kHz; .receiver.video(jid);
//     .receiver.speaking ('start'/'end' per jid).
//     Events: 'stateChange(oldState, newState)' plus one event per
//     status name ('offering'/'ringing'/'waiting'/'connecting'/
//     'active'/'ended'), 'error', 'debug', 'participantJoin',
//     'participantLeave', 'handRaised', 'reaction', 'screenShare',
//     'waitingRoom', 'videoUpgradeRequest', 'peerVideo'.
//     THERE IS NO 'connected' EVENT — 'active' is the connected state.
//     This adapter translates Active -> 'connected' and Ringing ->
//     'ringing' so index.js keeps working unchanged.
//   sock.ev.on('call') ALSO fires with status 'offer' for the same
//     offer. index.js must use ONE offer path: `sock.calls.on('incoming')`
//     via this adapter (see setupVoip). The sock.ev 'call' handler in
//     index.js handles ONLY terminate/reject/timeout, and IGNORES offers.
//   sock.rejectCall(callId, callFrom) exists (raw reject).
//   The relay is dialled with node-datachannel (optional peer dep of
//   kurosaki-baileys, installed as a direct dependency here).
//
// Kurosaki quirks this adapter works around:
//   1. Call has NO numeric `.state`, NO `_ended`, NO `waitForEnd()` and
//      NO `play()`. index.js reads `call.state` (watchCallState polls
//      it) and `call._ended`, and calls `call.waitForEnd()` for incoming
//      calls. The adapter adds all three as shims (synthetic state:
//      2 = ringing/dialing, 5 = connecting/answered, 6 = connected,
//      0 = ended — the same numbers Elaina/Dnuz used). NOTE: `Call.state`
//      is a prototype GETTER, so the shim is installed with
//      Object.defineProperty (a plain assignment would throw in ESM
//      strict mode); same for `target` where needed.
//   2. There is NO built-in playlist: one AudioPlayer plays one resource
//      at a time. The adapter builds the queue itself — on the player's
//      'idle' event it starts the next item. `call()` / `callGroup()`
//      auto-hangup when the queue is exhausted (mirrors Dnuz
//      autoEndCall: true); `playIncoming()` does NOT (the screener plays
//      prompts one at a time into a call that must stay up).
//   3. There is NO per-call media-silence API. `silent()` pauses the
//      call's outgoing AudioPlayer (and VideoPlayer) — the closest
//      equivalent: the peer hears nothing, the mic stays live unless
//      muted. If no player exists yet (answered on silence), the flag is
//      stored and applied when the first media is played. Documented in
//      the method; index.js reports it as "media playback silenced".
//   4. `react()` is a group-call control in the engine; on a 1:1 call it
//      may throw or be ignored — the adapter catches that and returns
//      false so index.js can report "not connected / not supported"
//      instead of crashing.
//   5. Video needs explicit dimensions: createVideoResource requires
//      width/height. callResolution ('480p' etc.) maps to 854x480 etc.
//      Audio and video of one file play as TWO resources in parallel
//      (one AudioResource + one VideoResource from the same file).
//   6. The engine's media clock is 60 ms PCM frames (16 kHz mono s16le)
//      both ways; createAudioResource with an arbitrary file decodes it
//      with FFmpeg (FFMPEG_PATH env or ffmpeg on PATH).
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Calls } from 'kurosaki-baileys';

const {
    createAudioPlayer,
    createAudioResource,
    createVideoResource,
    createVideoPlayer,
    createCallManager,
    CallStatus,
    AudioPlayerStatus,
} = Calls;

// Synthetic Elaina/Dnuz-compatible call states, for the index.js code
// that polls `call.state` (watchCallState / armAutoHangup).
const STATE_RINGING = 2;
const STATE_CONNECTING = 5;
const STATE_CONNECTED = 6;
const STATE_ENDED = 0;

// Media limits enforced by index.js resolveDialMedia() (same 20/50 MB
// as the Dnuz adapter, so the two limits agree).
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

const isUrl = (s) => /^https?:\/\//i.test(String(s || ''));
const digitsOnly = (n) => String(n || '').replace(/\D/g, '');

// callResolution ('480p') -> [width, height] for createVideoResource.
const RESOLUTIONS = {
    '360p': [640, 360],
    '480p': [854, 480],
    '720p': [1280, 720],
    '1080p': [1920, 1080],
};
function resolutionFor(callResolution) {
    const key = String(callResolution || '480p').toLowerCase();
    return RESOLUTIONS[key] || RESOLUTIONS['480p'];
}

function makeLogger(debug) {
    return (...args) => {
        const line = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
        if (debug || /ERROR|error|ended|rejected/i.test(line)) {
            console.log('[KUROSAKI-VOIP]', line.slice(0, 400));
        }
    };
}

// Call-setup diagnostics MUST always reach the run log — the real error
// was invisible because (a) the library's onUnexpectedError logs to the
// socket's no-op logger, and (b) makeLogger above suppresses non-error
// lines unless debug is on. So the call path logs its diagnostics
// (resolved JID, USync devices, session state, migration, full error)
// through this always-on logger, never through makeLogger.
function logDiag(...args) {
    const line = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
    console.log('[KUROSAKI-VOIP]', line.slice(0, 2000));
}

/**
 * Compat shim for the Elaina/Dnuz-era export. Kept so existing imports
 * do not break; index.js never calls it directly. `file` may be a single
 * media path/URL or an ARRAY of them (a playlist — the adapter plays the
 * items in order in one call). `kind` is 'audio'|'video'.
 */
export function buildCallOptions(file, kind) {
    const isVideo = kind === 'video';
    return { media: file, kind: isVideo ? 'video' : 'audio', isVideo };
}

function toResourceInput(file) {
    if (Buffer.isBuffer(file)) return Readable.from(file);
    return file; // local path or URL string — createAudioResource handles both
}

// ---------------------------------------------------------------------------
// Per-call shims: make a Kurosaki Call look like the call object index.js
// already handles (see quirk 1 in the header).
// ---------------------------------------------------------------------------
function augmentCall(call, target, log, onEnded, hooks = {}) {
    if (!call) return call;
    // Call.state is a prototype getter — shadow it with an own writable
    // property (a plain assignment throws in ESM strict mode).
    try {
        Object.defineProperty(call, 'state', { value: STATE_RINGING, writable: true, configurable: true });
    } catch {
        call.state = STATE_RINGING;
    }
    try {
        Object.defineProperty(call, 'target', { value: target || call.peer || null, writable: true, configurable: true });
    } catch {
        call.target = target || call.peer || null;
    }
    call._ended = false;
    call._endReason = undefined;
    if (typeof call.end !== 'function') {
        call.end = () => call.hangup();
    }
    if (typeof call.waitForEnd !== 'function') {
        call.waitForEnd = () => new Promise((resolve) => {
            if (call._ended) return resolve(call._endReason || 'ended');
            call.once('ended', (reason) => resolve(reason || 'ended'));
        });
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
    call.on('stateChange', (_oldState, newState) => {
        const status = newState?.status;
        if (status === CallStatus.Ringing || status === CallStatus.Offering || status === CallStatus.Waiting) {
            call.state = STATE_RINGING;
            call.emit('ringing');
        } else if (status === CallStatus.Connecting) {
            call.state = STATE_CONNECTING;
        } else if (status === CallStatus.Active) {
            call.state = STATE_CONNECTED;
            call.emit('connected');
        } else if (status === CallStatus.Ended) {
            finish(newState?.endReason || 'ended');
            call.emit('ended', call._endReason);
        }
    });
    // Belt-and-braces: the Call also emits one event per status name.
    call.on('ended', (reason) => finish(reason || 'ended'));
    // ALWAYS attach an 'error' listener: an EventEmitter 'error' with no
    // listener throws and can kill the worker. Callers may add their own
    // listeners too; this one only logs.
    call.on('error', (error) => {
        log(`call error (${call.id || target}):`, error?.message || error);
    });
    return call;
}

// ---------------------------------------------------------------------------
// PendingCall — synchronous stand-in for a Call whose accept has not
// resolved yet. index.js calls acceptIncoming() WITHOUT await and uses the
// returned object immediately (call.once('ended'), call._ended, waitForEnd,
// playIncoming), so the adapter cannot return a Promise here. Same shape
// as the Dnuz PendingCall.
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
                    'screenShare', 'peerVideo', 'videoUpgradeRequest']) {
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
} = {}) {
    // createAudioResource decodes arbitrary files with FFmpeg (FFMPEG_PATH
    // env or ffmpeg on PATH). index.js already puts the ffmpeg-static /
    // ffprobe-static dirs on PATH; this is a belt-and-braces fallback.
    if (ffmpegPath && String(ffmpegPath).includes(path.sep)) {
        const dir = path.dirname(path.resolve(ffmpegPath));
        if (!process.env.PATH.split(path.delimiter).includes(dir)) {
            process.env.PATH = dir + path.delimiter + process.env.PATH;
        }
    }
    if (ffmpegPath) process.env.FFMPEG_PATH = process.env.FFMPEG_PATH || ffmpegPath;
    if (ffprobePath) process.env.FFPROBE_PATH = process.env.FFPROBE_PATH || ffprobePath;
    void tmpDir;
    void logLevel;

    const log = makeLogger(debug);
    const capacity = Math.max(1, Math.floor(Number(maxConcurrentCalls) || 1));
    const [videoWidth, videoHeight] = resolutionFor(callResolution);
    const fps = 15;

    // The ONE VoIP engine on this socket. `sock.calls` is lazy — first
    // access creates the CallManager. Never touch `sock.voip` here.
    let manager = null;
    try {
        manager = sock.calls || null;
    } catch (e) {
        log('sock.calls access failed:', e?.message || e);
    }
    if (!manager) {
        if (typeof createCallManager !== 'function') throw new Error('kurosaki-baileys has no CallManager (sock.calls missing).');
        manager = createCallManager(sock);
    }

    const live = new Set();
    const ringing = new Map(); // callId -> IncomingCall (still ringing)
    // Per-call playback state: { audioPlayer, videoPlayer, queue, index,
    // autoEnd, silenced, session } — WeakMap so ended calls can GC.
    const playback = new WeakMap();

    const track = (call) => {
        if (!call) return call;
        live.add(call);
        call.once('ended', () => live.delete(call));
        return call;
    };
    const findLive = (callId) => {
        if (!callId) return null;
        for (const call of live) if (call?.id === callId || call?.callId === callId) return call;
        return manager.get?.(callId) || null;
    };

    // Incoming-offer registry: the ONLY offer path (see setupVoip in
    // index.js). sock.ev 'call' offers are ignored there so an offer is
    // never answered twice.
    manager.on('incoming', (incoming) => {
        if (incoming?.id) ringing.set(incoming.id, incoming);
    });
    manager.on('missed', (callId) => { if (callId) ringing.delete(callId); });
    manager.on('endedElsewhere', (callId) => { if (callId) ringing.delete(callId); });
    manager.on('error', (error) => {
        log('CallManager error:', error?.message || error);
    });
    log(`Kurosaki CallManager ready (maxConcurrentCalls=${capacity}, resolution=${callResolution} ${videoWidth}x${videoHeight})`);

    // --- media playback -------------------------------------------------
    // Plays `items` ([{ file, kind }]) in order into `call` through one
    // AudioPlayer (+ one VideoPlayer for video items). There is NO built-in
    // playlist on CallManager (quirk 2): the queue advances on the audio
    // player's 'idle' event. `autoEnd` (outgoing dials only) hangs up
    // when the queue is exhausted, mirroring Dnuz autoEndCall: true.
    // `silenced` pauses the players instead of playing (see silent()).
    function playItems(call, items, { autoEnd = false } = {}) {
        if (!call || call._ended) return false;
        const list = (Array.isArray(items) ? items : [items]).filter(Boolean);
        if (!list.length) return false;
        let state = playback.get(call);
        const session = (state?.session || 0) + 1;
        if (!state) {
            state = {
                audioPlayer: createAudioPlayer(),
                videoPlayer: createVideoPlayer(),
                queue: [], index: 0, autoEnd: false, silenced: false, session,
            };
            playback.set(call, state);
            try { call.subscribe(state.audioPlayer); } catch (e) { log('audio subscribe failed:', e?.message || e); }
            try { call.subscribe(state.videoPlayer); } catch (e) { log('video subscribe failed:', e?.message || e); }
            state.audioPlayer.on('error', (error) => {
                log(`player error (${call.id}):`, error?.message || error);
            });
            state.videoPlayer.on('error', (error) => {
                log(`video player error (${call.id}):`, error?.message || error);
            });
            state.audioPlayer.on('idle', () => {
                // Advance the queue when the current item finishes. The
                // _playingIndex token guards against a stale idle from a
                // resource that playItems() already replaced (e.g. the
                // screener playing its next prompt): only the item we
                // think is playing may advance the queue.
                if (state._playingIndex !== state.index) return;
                void advance(call);
            });
        }
        state.queue = list;
        state.index = 0;
        state.autoEnd = autoEnd;
        state.session = session;
        // If this call was silenced before any media existed, stay paused.
        void playCurrent(call, state);
        return true;
    }

    async function playCurrent(call, state) {
        if (call._ended || state.index >= state.queue.length) return;
        const item = state.queue[state.index];
        const isVideo = item.kind === 'video';
        state._playingIndex = state.index;
        try {
            const audioResource = createAudioResource(toResourceInput(item.file));
            state.audioPlayer.play(audioResource);
            if (isVideo) {
                try {
                    if (!call.videoEnabled) {
                        await Promise.race([
                            call.startVideo({ fps }),
                            new Promise(r => setTimeout(r, 10000)),
                        ]);
                    }
                    const videoResource = createVideoResource(toResourceInput(item.file), { width: videoWidth, height: videoHeight, fps });
                    state.videoPlayer.play(videoResource);
                } catch (e) {
                    log(`video start failed (${call.id}), audio-only:`, e?.message || e);
                }
            }
            if (state.silenced) {
                try { state.audioPlayer.pause(); } catch {}
                try { state.videoPlayer.pause(); } catch {}
            }
            log(`playing into ${call.id}: ${item.file}${state.queue.length > 1 ? ` (item ${state.index + 1}/${state.queue.length})` : ''}`);
        } catch (e) {
            log(`play failed (${call.id}):`, e?.message || e);
            void advance(call);
        }
    }

    async function advance(call) {
        const state = playback.get(call);
        if (!state || call._ended) return;
        state.index += 1;
        if (state.index < state.queue.length) {
            await playCurrent(call, state);
            return;
        }
        // Queue exhausted.
        state.queue = [];
        if (state.autoEnd) {
            log(`playlist finished, hanging up ${call.id}`);
            try { await call.hangup(); } catch {}
        }
    }

    function setSilenced(call, value) {
        const state = playback.get(call);
        if (state) {
            state.silenced = !!value;
            try { if (value) { state.audioPlayer.pause(); state.videoPlayer.pause(); } else { state.audioPlayer.unpause(); state.videoPlayer.unpause(); } } catch {}
        } else if (call) {
            // No player yet (answered on silence): remember it so the
            // first media played into this call starts paused.
            playback.set(call, {
                audioPlayer: null, videoPlayer: null, queue: [], index: 0,
                autoEnd: false, silenced: !!value, session: 0,
            });
        }
        return true;
    }

    const adapter = {
        calls: manager,
        manager,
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
        // ARRAY of them (a playlist, played in order in the same call).
        async call(number, file, kind) {
            const target = digitsOnly(number);
            if (!target) throw new Error('Invalid phone number.');
            if (!file || (Array.isArray(file) && !file.length)) throw new Error('No media file for the call.');
            if (adapter.activeCount() >= capacity) throw new Error(`Maximum concurrent calls reached (${capacity}).`);
            const isVideo = kind === 'video';
            let jid = `${target}@s.whatsapp.net`;
            // LID-first: on a LID-migrated account the canonical identity
            // is the LID. The CallManager keys the call by USync devices,
            // and USync-by-PN can return devices whose pre-keys can't be
            // fetched, so every encrypt fails ("No devices could be
            // keyed"). Resolve PN→LID and dial the LID when the mapping
            // exists; fall back to PN otherwise.
            try {
                const lid = await sock.signalRepository?.lidMapping?.getLIDForPN?.(jid);
                if (lid) {
                    const lidUser = String(lid).split('@')[0].split(':')[0];
                    if (lidUser) {
                        jid = lidUser + '@lid';
                    }
                }
            } catch (e) {
                logDiag(`call ${target}: LID lookup failed, dialling PN: ${e?.message || e}`);
            }
            logDiag(`call ${target}: peer JID = ${jid}`);
            // SESSION MIGRATION (the real fix for "No devices could be
            // keyed"): the call encrypts under the LID, but the bot's
            // WORKING Signal session with the peer lives under the PN
            // (a DM's remoteJid is the PN, so messaging sessions are
            // stored under the PN). With no LID session, the CallManager's
            // assertSessions must fetch pre-keys for the LID — and when
            // that fetch returns nothing, every encrypt fails and the
            // call dies with "No devices could be keyed". Migrate the
            // existing PN session(s) to the LID first, using the library's
            // own mechanism (signalRepository.migrateSession — the same
            // one learnIdentity uses). Only migrate when the LID has no
            // session yet; a failed migration is non-fatal (the call
            // falls back to the pre-key fetch).
            if (jid.endsWith('@lid')) {
                try {
                    const lidHasSession = await sock.signalRepository?.validateSession?.(jid).catch(() => ({ exists: false }));
                    logDiag(`call ${target}: LID session exists = ${!!lidHasSession?.exists}`);
                    if (!lidHasSession?.exists) {
                        const pnJid = `${target}@s.whatsapp.net`;
                        const result = await sock.signalRepository?.migrateSession?.(pnJid, jid);
                        logDiag(`call ${target}: session migration PN→LID = migrated ${result?.migrated ?? '?'}/${result?.total ?? '?'} (skipped ${result?.skipped ?? '?'})`);
                    }
                } catch (e) {
                    logDiag(`call ${target}: session migration FAILED (continuing, pre-key fetch will decide): ${e?.message || e}`);
                }
            }
            // PRE-FLIGHT (always logged): which devices does USync see
            // for this peer, and does each one have a Signal session?
            // This is the line that names the real cause when the call
            // fails — "0 devices" vs "N devices, 0 with sessions" vs
            // "N devices, M with sessions".
            try {
                const devices = await sock.getUSyncDevices?.([jid], true, false);
                const list = Array.isArray(devices) ? devices.map(d => d?.jid || d) : [];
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
            // Place the call. On failure, log the FULL error (message +
            // stack + cause) — the library swallows the per-device
            // encrypt errors into a no-op logger and only surfaces the
            // generic "No devices could be keyed", so without this the
            // run log never shows the real reason.
            let call;
            try {
                call = await manager.place(jid, { video: isVideo, fps });
            } catch (e) {
                const cause = e?.cause ? ` | cause: ${e.cause?.message || e.cause}` : '';
                const stack = e?.stack ? `\n${String(e.stack).slice(0, 1500)}` : '';
                logDiag(`call ${target}: manager.place FAILED — ${e?.message || e}${cause}${stack}`);
                throw e;
            }
            const items = (Array.isArray(file) ? file : [file]).map(f => ({ file: f, kind: isVideo ? 'video' : 'audio' }));
            track(augmentCall(call, jid, log, null, {
                onEnded: () => {
                    const st = playback.get(call);
                    try { st?.audioPlayer?.stop?.(); } catch {}
                    try { st?.videoPlayer?.stop?.(); } catch {}
                },
            }));
            // Dnuz shims index.js reads directly on the call object.
            call.silent = async (value) => { setSilenced(call, value); return true; };
            call.mute = async (value = true) => { await call.setMuted(value); return true; };
            playItems(call, items, { autoEnd: true });
            log(`dialling ${target} (${kind || 'audio'}) callId=${call.id}${items.length > 1 ? ` playlist(${items.length} items)` : ''}`);
            return call;
        },

        // TRUE GROUP CALL (see file header): one shared call, every
        // member of the group rings into it and members hear each other.
        // `file` may be a single path/URL/Buffer or a playlist array.
        // Returns the single augmented Call (with `.results` attached so
        // index.js dialGroup()'s "no member dialled" check keeps working:
        // results = [{ jid: groupJid, call }]).
        async callGroup(groupJid, file, kind) {
            if (!file || (Array.isArray(file) && !file.length)) throw new Error('No media file for the call.');
            if (!groupJid || !String(groupJid).endsWith('@g.us')) throw new Error('callGroup needs a group JID (...@g.us).');
            if (adapter.activeCount() >= capacity) throw new Error(`Maximum concurrent calls reached (${capacity}).`);
            const isVideo = kind === 'video';
            const call = await manager.placeGroupCall(groupJid, { video: isVideo, fps, linkFallback: true });
            const items = (Array.isArray(file) ? file : [file]).map(f => ({ file: f, kind: isVideo ? 'video' : 'audio' }));
            track(augmentCall(call, groupJid, log));
            call.silent = async (value) => { setSilenced(call, value); return true; };
            call.mute = async (value = true) => { await call.setMuted(value); return true; };
            call.groupJid = groupJid;
            call.isGroupCall = true;
            call.multiDial = false; // NOT a multi-dial: a real shared group call.
            call.results = [{ jid: groupJid, call }];
            playItems(call, items, { autoEnd: true });
            log(`group call started in ${groupJid} (${kind || 'audio'}) callId=${call.id}${items.length > 1 ? ` playlist(${items.length} items)` : ''}${call.link ? ` [427 link fallback: ${call.link}]` : ''}`);
            return call;
        },

        // Answer an incoming one-to-one offer on silence/black, exactly as
        // the Dnuz adapter did: the caller is answered immediately and
        // playIncoming() swaps real media in once it has been prepared.
        // SYNCHRONOUS by design (index.js calls it without await): returns
        // a PendingCall that forwards the real Call once the async accept
        // resolves. The offer itself comes from the adapter's ringing
        // registry (populated from `sock.calls.on('incoming')`) — the
        // caller only passes the id, never the IncomingCall object.
        acceptIncoming({ id, from, isVideo = false } = {}) {
            if (!id) throw new Error('Incoming call has no call id.');
            if (adapter.activeCount() >= capacity) {
                throw new Error('Another call is already active.');
            }
            const incoming = ringing.get(id);
            const pending = new PendingCall(id, from, (async () => {
                if (!incoming) throw new Error(`Incoming call ${id} is not ringing (offer already answered, rejected, or missed).`);
                // accept({ video: true }) throws for a voice call — the
                // IncomingCall's own isVideo is the truth, not the
                // caller's flag.
                const call = await incoming.accept({ video: incoming.isVideo === true, fps });
                ringing.delete(id);
                track(augmentCall(call, from || incoming.caller, log));
                call.silent = async (value) => { setSilenced(call, value); return true; };
                call.mute = async (value = true) => { await call.setMuted(value); return true; };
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
        // Dnuz playIncoming() contract). Plays the file (or playlist
        // array) through the call's AudioPlayer (+ VideoPlayer for
        // video); does NOT auto-hangup when it finishes — the caller
        // (answerIncoming watchdog / screener) owns the call lifetime.
        // Returns false when the call already ended.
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
            if (!real || real._ended || typeof real.subscribe !== 'function') return false;
            const items = (Array.isArray(file) ? file : [file]).map(f => ({ file: f, kind: isVideo ? 'video' : 'audio' }));
            const ok = playItems(real, items, { autoEnd: false });
            if (ok) log(`incoming call media playing: ${real.id} (${isVideo ? 'video' : 'audio'})`);
            return ok;
        },

        async hangup(callId) {
            if (!callId) {
                // No id: hang up everything (matches the Dnuz adapter's
                // resetCallState() path).
                await Promise.allSettled([...live].map((call) => call.hangup?.()));
                return true;
            }
            const call = findLive(callId);
            if (call) {
                await call.hangup();
                return true;
            }
            // Ringing incoming offer the adapter never tracked as live.
            const incoming = ringing.get(callId);
            if (incoming) {
                try { await incoming.reject(); ringing.delete(callId); return true; } catch { return false; }
            }
            return false;
        },

        async reject(callId, from) {
            // Kurosaki sockets expose sock.rejectCall(callId, callFrom)
            // (same shape as Elaina/Dnuz). Fall back to the ringing
            // offer's own reject().
            if (typeof sock.rejectCall === 'function' && callId && from) {
                try {
                    await sock.rejectCall(callId, from);
                    ringing.delete(callId);
                    return true;
                } catch (e) {
                    log(`rejectCall failed (${callId}):`, e?.message || e);
                }
            }
            const incoming = ringing.get(callId);
            if (incoming) {
                await incoming.reject();
                ringing.delete(callId);
                return true;
            }
            return adapter.hangup(callId);
        },

        // Mute the bot's mic on a live call (Call.setMuted — the engine
        // tells the other side, like the mute button in the app).
        async mute(callId, value = true) {
            const call = findLive(callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            await call.setMuted(value);
            return true;
        },

        // Silence media playback. There is NO true per-call silence API
        // on CallManager (quirk 3): this pauses the call's outgoing
        // AudioPlayer (+ VideoPlayer), so the peer hears nothing. The
        // mic stays live unless muted separately. If the call has no
        // player yet (answered on silence), the flag is stored and
        // applied when the first media is played.
        async silent(callId, value) {
            const call = findLive(callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            if (typeof call.silent === 'function' && call._real !== undefined) {
                // PendingCall shim — delegate to the real call when ready.
                return call.silent(value);
            }
            setSilenced(call, value);
            return true;
        },

        // Upgrade an audio call to video (Call.startVideo — in a 1:1 call
        // this asks the peer to upgrade; the peer must accept). Returns
        // false (instead of throwing) when the call is not in a state
        // that can upgrade, so index.js can report it honestly.
        async upgradeToVideo(callId) {
            const call = findLive(callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            if (call.videoEnabled) return true;
            try {
                await call.startVideo({ fps });
                return true;
            } catch (e) {
                log(`upgradeToVideo failed (${call.id}):`, e?.message || e);
                return false;
            }
        },

        // Send an emoji reaction on a live call. This is a group-call
        // control in the engine (quirk 4): on a 1:1 call it may throw or
        // be ignored — returns false in that case.
        async react(callId, emoji = '👍') {
            const call = findLive(callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            try {
                call.react(emoji);
                return true;
            } catch (e) {
                log(`react failed (${call.id}):`, e?.message || e);
                return false;
            }
        },

        // Passthroughs for incoming-call listening. index.js uses
        // onIncoming() for offers (the ONLY offer path — see setupVoip);
        // `on`/`off` expose the rest of the CallManager's events.
        onIncoming(listener) {
            return manager.on('incoming', listener);
        },

        on(event, listener) {
            return manager.on(event, listener);
        },

        off(event, listener) {
            return manager.off(event, listener);
        },

        // Inbound audio for a live call: PCM s16le mono 16 kHz Readable
        // (the screener's recorder source). `call` may be a PendingCall
        // (its _real is used once the accept resolves).
        inboundStream(call, jid) {
            const real = call?._real || call;
            if (!real?.receiver?.subscribe) return null;
            return real.receiver.subscribe(jid);
        },

        // Reconnect cleanup: hang up every live call, then discard the
        // adapter. The adapter MUST be discarded after this — a reconnect
        // creates a new socket, and each socket gets its own CallManager.
        // The manager itself is NOT destroyed: it belongs to the socket.
        async end() {
            await Promise.allSettled([...live].map((call) => { try { return call.hangup(); } catch { return null; } }));
            live.clear();
            ringing.clear();
        },
    };

    return adapter;
}

export { MAX_AUDIO_BYTES, MAX_VIDEO_BYTES };
