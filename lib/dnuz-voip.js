// Adapter between Zero MD's call commands and @dnuzi/baileys 0.1.8's
// BUILT-IN Voip class (`@dnuzi/baileys/voip`).
//
// This replaces lib/elaina-voip.js. The old adapter drove calls through an
// external @roamhq/wrtc relay (makeVoipClient + playlist feeder + tcToken
// handling). Dnuz needs NONE of that: no wrtc, no baileys-voip, no native
// module — ffmpeg/ffprobe only. One `Voip` instance per socket, created
// after the socket opens; a reconnect gets a new socket, so index.js must
// create a fresh adapter (and call end() on the stale one) on every
// reconnect, exactly as it did for the Elaina adapter.
//
// ---------------------------------------------------------------------------
// .gcall — READ THIS: Dnuz has NO group-call API. `callGroup()` below is
// MULTI-DIAL, not a group call: it dials every group member (except the
// bot itself) as a SEPARATE 1:1 call via `voip.callMany()`. The members do
// NOT join one shared call and cannot hear each other; each member gets
// their own private call from the bot playing the same media. This is a
// deliberate, honest stand-in for `.gcall`, NOT a true WhatsApp group call.
// If a true group call is ever required, it cannot be built on this
// library as shipped — do not relabel this as one.
// ---------------------------------------------------------------------------
//
// Exported interface (SAME names/signatures as lib/elaina-voip.js, so the
// index.js wiring changes are minimal — see the notes at the bottom):
//   buildCallOptions(file, kind)     — compat shim, returns a media descriptor
//   createVoipAdapter(sock, opts)    — async, returns the adapter object
// Adapter object:
//   .client / .voip                  — the underlying Dnuz Voip instance
//   .sock                            — the Baileys socket
//   .activeCall()                    — first live call, or null
//   .activeCount()                   — number of live calls (adapter-tracked)
//   .call(number, file, kind)        — outgoing 1:1 audio/video call
//   .callGroup(groupJid, file, kind) — MULTI-DIAL (see header); returns a
//                                      GroupCallHandle (EventEmitter), NOT a
//                                      single VoipCall
//   .acceptIncoming({ id, from, isVideo }) — answer an incoming 1:1 offer
//                                      on silence; use playIncoming() for media
//   .playIncoming(call, file, isVideo)     — swap real media into an
//                                      already-answered incoming call
//   .hangup(callId)                  — hang up one call (or all, if no id)
//   .reject(callId, from)            — reject a ringing incoming call
//   .end()                           — hang up everything; discard adapter
//   .onIncoming(listener) / .on(event, listener) — passthroughs to Voip
//   .mute(callId, value) / .silent(callId, value) / .upgradeToVideo(callId)
//                                      — extra in-call controls (new in Dnuz)
//
// Dnuz API facts this file relies on (verified against
// node_modules/@dnuzi/baileys/src/voip/index.js, v0.1.8 — class `Voip`
// ~line 404, `VoipCall` ~line 164; audit copy /tmp/dnuz-audit/package/):
//   new Voip(sock, { ffprobePath, voipLogLevel, tmpDir, maxConcurrentCalls })
//   voip.call(jid, media, resolution?, options?) -> VoipCall
//     media: local path | URL (Dnuz downloads it; audio <=20 MB, video
//     <=50 MB) | { audio } | { video } | playlist array. No media = silence.
//   voip.accept(callId, media?, resolution?, options?) -> VoipCall (with media)
//   voip.acceptCall(callId) / voip.rejectCall(callId, reason) — bare accept/reject
//   voip.reject(callId, reason) — same, but calls listen() first
//   voip.hangup(callId) -> coordinator.endCall(callId)
//   voip.callMany([targets], media, resolution?, options?)
//     -> [{ jid, call } | { jid, error }] (Promise.allSettled)
//   voip.listen() — connects the client; safe to call twice
//   voip.on(event, listener) — coordinator events; throws unless listen() ran
//   voip.onIncoming(listener) — normalized { callId, jid, creator, isVideo,
//     canAccept, info } for 'call_incoming'
//   voip.calls — live VoipCall array; voip.coordinator — WaVoipCoordinator
//     (loadAudio/loadVideo/startVideoMidCall/stopVideoMidCall/setMute/...)
//   voip.end(force) — hangs up all calls (force only clears the set)
//   VoipCall events: ringing, connected, ended(reason), error, item,
//     playlist_looped, playlist_ended, downgraded, silent, peer_mute,
//     hand_raise, reaction, screen_share, peer_video, inbound_audio,
//     inbound_video, audio_finished
//   VoipCall methods: hangup(), end(), silent(value), mute(value),
//     raiseHand(), react(), shareScreen(), upgradeToVideo(),
//     .callId, .target, .isVideoDowngraded, .isSilenced
//
// Dnuz quirks this adapter works around (all read from the source above):
//   1. VoipCall has NO numeric `.state`, NO `_ended`, NO `waitForEnd()` and
//      NO `play()`/`playVideo()`. index.js reads `call.state` (watchCallState
//      polls it) and `call._ended`, and calls `call.waitForEnd()` for
//      incoming calls. The adapter adds all three as shims on every call it
//      returns (synthetic state: 2 = ringing/dialing, 6 = connected,
//      0 = ended — the same numbers Elaina used for those states).
//   2. Dnuz has a per-call SAFETY TIMEOUT (105 s, then per-item: audio
//      max(duration, 45 s) + 60 s; video 10 min). When it fires it emits
//      'error' on the VoipCall AND deletes the call from `voip.calls`
//      WITHOUT ending the real call. Two consequences: (a) an 'error' event
//      with no listener throws (EventEmitter) — the adapter ALWAYS attaches
//      a logging 'error' listener to every call; (b) `voip.calls` undercounts
//      after a timeout — the adapter therefore tracks live calls in its OWN
//      Set and `activeCount()` reads that, never `voip.calls.length`.
//      A silence-accepted incoming call never advances its playlist, so its
//      safety window is ~180 s: a long incoming call logs one benign
//      "Safety timeout" error line but STAYS UP (the adapter keeps it in its
//      own set until the real 'ended' event).
//   3. `voip.callMany()` asserts capacity per dial: with maxConcurrentCalls
//      = 1 every member after the first fails with "Maximum concurrent
//      calls reached". `callGroup()` therefore reports per-member results
//      and only dials up to the configured capacity — it never pretends the
//      undialled members were called.
//   4. `voip.accept(callId, media)` exists, but index.js answers incoming
//      calls IMMEDIATELY and prepares media afterwards (conversion can take
//      seconds), and it calls `acceptIncoming()` SYNCHRONOUSLY (no await)
//      and uses the returned call straight away (`call.once('ended', …)`).
//      Dnuz's accept is async, so `acceptIncoming()` returns a PendingCall:
//      a synchronous EventEmitter stand-in (callId/target/state/_ended/
//      waitForEnd()/hangup() all present) that forwards the real VoipCall's
//      events once the accept resolves, and ends itself with an 'error' +
//      'ended' if the accept fails — so index.js needs NO change at that
//      call site. `playIncoming()` swaps media in afterwards through
//      `coordinator.loadAudio` / `loadVideo` + `startVideoMidCall` — the
//      same answer-first shape Elaina's adapter had.
//   5. Dnuz strips a dialled JID to digits (`String(jid).replace(/\D/g,'')`)
//      — index.js already passes digit-only numbers, so nothing changes.
import { EventEmitter } from 'node:events';
import path from 'node:path';
import Voip from '@dnuzi/baileys/voip';

// Synthetic Elaina-compatible call states, for the index.js code that polls
// `call.state` (watchCallState / armAutoHangup). Dnuz itself has no states.
const STATE_RINGING = 2;
const STATE_CONNECTED = 6;
const STATE_ENDED = 0;

// Media limits enforced by Dnuz when IT downloads a URL (local files are
// not capped by Dnuz; index.js resolveDialMedia() already caps converted
// files at the same 20/50 MB, so the two limits agree).
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

const isUrl = (s) => /^https?:\/\//i.test(String(s || ''));
const digitsOnly = (n) => String(n || '').replace(/\D/g, '');

function makeLogger(debug) {
    return (...args) => {
        const line = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
        if (debug || /ERROR|error|ended|rejected/i.test(line)) {
            console.log('[DNUZ-VOIP]', line.slice(0, 400));
        }
    };
}

/**
 * Compat shim for the Elaina-era export. Elaina consumed a playlist-options
 * object; Dnuz takes the media + kind directly, so this just normalises the
 * pair into a descriptor. Kept so existing imports do not break; index.js
 * never calls it directly.
 *
 * `file` may be a single media path/URL or an ARRAY of them (a playlist —
 * Dnuz plays the items in order in one call). `kind` is the call kind
 * ('audio'|'video'); for a mixed playlist the video items still play as
 * video, the resolution applies to them.
 */
export function buildCallOptions(file, kind) {
    const isVideo = kind === 'video';
    return { media: file, kind: isVideo ? 'video' : 'audio', isVideo };
}

// ---------------------------------------------------------------------------
// Per-call shims: make a Dnuz VoipCall look like the Elaina call object
// index.js already handles (see quirk 1 in the header).
// ---------------------------------------------------------------------------
function augmentCall(call, target, log, onEnded) {
    if (!call) return call;
    // Dnuz VoipCall defines `target` as a getter-only property (no setter)
    // — assigning to it throws "Cannot set property target of #<VoipCall>
    // which has only a getter" (the live .acall failure: call dialled but
    // no sound, "Couldn't make call"). The call already carries the dialled
    // target: voip.call()/callMany()/accept() construct the VoipCall with
    // `target: <jid>` in opts, so call.target already returns it. Only
    // assign when the property is actually writable (e.g. a plain shim).
    const targetDesc = Object.getOwnPropertyDescriptor(call, 'target')
        ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(call), 'target');
    if (!targetDesc || targetDesc.writable || typeof targetDesc.set === 'function') {
        call.target = target || call.target;
    }
    // Synthetic numeric state (2 ringing, 6 connected, 0 ended).
    call.state = STATE_RINGING;
    call._ended = false;
    if (typeof call.hangup !== 'function' && typeof call.end === 'function') {
        call.hangup = () => call.end();
    }
    if (typeof call.end !== 'function' && typeof call.hangup === 'function') {
        call.end = () => call.hangup();
    }
    // waitForEnd(): index.js awaits this for incoming calls. Resolves with
    // the ended reason; resolves immediately if the call already ended.
    if (typeof call.waitForEnd !== 'function') {
        call.waitForEnd = () => new Promise((resolve) => {
            if (call._ended) return resolve(call._endReason || 'ended');
            call.once('ended', (reason) => resolve(reason || 'ended'));
        });
    }
    call.on('ringing', () => { call.state = STATE_RINGING; });
    call.on('connected', () => { call.state = STATE_CONNECTED; });
    call.once('ended', (reason) => {
        call.state = STATE_ENDED;
        call._ended = true;
        call._endReason = reason;
        // index.js handleDial() listens for 'rejected'/'declined' — Dnuz
        // never emits those; translate the ended reason into them so the
        // per-target status lines still say "declined" instead of "ended".
        const detail = String(reason?.reason || reason?.status || reason || '').toLowerCase();
        if (/reject|declin|busy|refus/.test(detail)) call.emit('rejected', reason);
        else if (/elsewhere/.test(detail)) call.emit('declined', reason);
        try { onEnded?.(call, reason); } catch {}
    });
    // ALWAYS attach an 'error' listener: Dnuz's safety timeout emits
    // 'error' on the call, and an EventEmitter 'error' with no listener
    // throws and can kill the worker (quirk 2). Callers may add their own
    // listeners too; this one only logs.
    call.on('error', (error) => {
        log(`call error (${call.callId || target}):`, error?.message || error);
    });
    return call;
}

// ---------------------------------------------------------------------------
// PendingCall — synchronous stand-in for a VoipCall whose accept has not
// resolved yet. index.js calls acceptIncoming() WITHOUT await and uses the
// returned object immediately (call.once('ended'), call._ended, waitForEnd,
// playIncoming), so the adapter cannot return a Promise here. The proxy
// carries the known callId/target from the start, forwards the real call's
// events once the accept resolves, mirrors its state, and — if the accept
// FAILS (unknown call / cannot accept / capacity) — emits 'error' and then
// 'ended' so the caller's waitForEnd() watchdog unwinds instead of hanging.
// A default 'error' listener is always attached: an EventEmitter 'error'
// with no listener throws.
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
        // Default 'error' listener (see header): forwarded member errors
        // and accept failures must never become unhandled throws.
        this.on('error', (error) => {
            log(`incoming call error (${id}):`, error?.message || error);
        });
        this._ready = acceptPromise.then(
            (real) => {
                this._real = real;
                // Mirror state in case events fired before forwarding attached.
                if (typeof real.state === 'number') this.state = real.state;
                if (real._ended) {
                    this.state = STATE_ENDED;
                    this._ended = true;
                    this._endReason = real._endReason || 'ended';
                }
                if (this._hangupRequested && !this._ended) {
                    try { void real.hangup?.(); } catch {}
                }
                for (const ev of ['ringing', 'connected', 'ended', 'error', 'item',
                    'playlist_looped', 'playlist_ended', 'downgraded', 'silent',
                    'peer_mute', 'hand_raise', 'reaction', 'screen_share',
                    'peer_video', 'inbound_audio', 'inbound_video', 'audio_finished']) {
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
                // augmentCall() translates 'ended' reasons into these on the
                // real call; forward them so handleDial-style listeners work.
                real.on('rejected', (...args) => this.emit('rejected', ...args));
                real.on('declined', (...args) => this.emit('declined', ...args));
                if (real._ended) this.emit('ended', this._endReason);
                return real;
            },
            (error) => {
                // Accept failed: end the proxy so the caller unwinds.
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
        if (this._real) return this._real.silent(value);
        return false;
    }

    async mute(value = true) {
        if (this._real) return this._real.mute(value);
        return false;
    }
}

// ---------------------------------------------------------------------------
// GroupCallHandle — the return value of callGroup(). An EventEmitter that
// aggregates the separate 1:1 member calls from a multi-dial, with the
// subset of the VoipCall surface index.js uses (on/callId/target/hangup/
// end/_ended/state/waitForEnd). It is NOT a single call and NOT a group
// call: see the header. `results` holds the per-member outcome so the
// caller can report exactly who rang and who did not.
// ---------------------------------------------------------------------------
class GroupCallHandle extends EventEmitter {
    constructor(groupJid, results, log) {
        super();
        this.callId = groupJid;
        this.id = groupJid;
        this.target = groupJid;
        this.groupJid = groupJid;
        this.results = results; // [{ jid, call? , error? }]
        this.calls = results.filter(r => r.call).map(r => r.call);
        this.multiDial = true; // NOT a true WhatsApp group call.
        this.isGroupDial = true;
        this.state = this.calls.length ? STATE_RINGING : STATE_ENDED;
        this._ended = this.calls.length === 0;
        this._endReason = this.calls.length ? undefined : 'no members dialled';
        this._log = log;
        this._endedCount = 0;
        // A default 'error' listener: forwarded member errors must never
        // become unhandled 'error' throws on this handle.
        this.on('error', (error) => {
            log('group multi-dial error:', error?.message || error);
        });
        for (const { call, jid } of results) {
            if (!call) continue;
            call.on('ringing', () => { this.emit('ringing', { jid }); });
            call.on('connected', () => {
                if (this.state !== STATE_ENDED) this.state = STATE_CONNECTED;
                this.emit('connected', { jid });
            });
            call.on('error', (error) => { this.emit('error', { jid, error }); });
            call.once('ended', (reason) => {
                this._endedCount += 1;
                this.emit('member_ended', { jid, reason });
                if (this._endedCount >= this.calls.length) {
                    this.state = STATE_ENDED;
                    this._ended = true;
                    this._endReason = 'all member calls ended';
                    this.emit('ended', 'all member calls ended');
                }
            });
        }
    }

    async hangup() {
        await Promise.allSettled(this.calls.map((call) => call.hangup?.()));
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
        await Promise.allSettled(this.calls.map((call) => call.silent?.(value)));
        return true;
    }

    async mute(value = true) {
        await Promise.allSettled(this.calls.map((call) => call.mute?.(value)));
        return true;
    }
}

export async function createVoipAdapter(sock, {
    ffmpegPath,
    ffprobePath,
    debug = false,
    // Dnuz default is 1. index.js should pass config.voip.maxConcurrentCalls
    // (CALL_LIMIT env > config, hard cap 50) — with 1, callGroup() can only
    // dial ONE member; see callGroup() below.
    maxConcurrentCalls = 1,
    callResolution = '480p',
    tmpDir,
    logLevel,
} = {}) {
    // ffmpeg is spawned by Dnuz as bare `ffmpeg` from PATH (WaAudioEngine /
    // WaVideoEngine); ffprobe is the only binary path Dnuz takes as an
    // option. index.js already puts the ffmpeg-static/ffprobe-static dirs
    // on PATH, so this is a belt-and-braces fallback for a bare path.
    if (ffmpegPath && String(ffmpegPath).includes(path.sep)) {
        const dir = path.dirname(path.resolve(ffmpegPath));
        if (!process.env.PATH.split(path.delimiter).includes(dir)) {
            process.env.PATH = dir + path.delimiter + process.env.PATH;
        }
    }
    if (ffmpegPath) process.env.FFMPEG_PATH = process.env.FFMPEG_PATH || ffmpegPath;

    const log = makeLogger(debug);
    const voipLogLevel = logLevel || (debug ? 'debug' : 'warn');
    const voip = new Voip(sock, {
        ffprobePath: ffprobePath || 'ffprobe',
        voipLogLevel,
        tmpDir,
        maxConcurrentCalls: Math.max(1, Math.floor(Number(maxConcurrentCalls) || 1)),
    });
    // Connect the VoIP client now so incoming-call listening + coordinator
    // events are live before the first dial. Safe to call twice.
    await voip.listen();
    log(`Dnuz Voip ready (maxConcurrentCalls=${voip.maxConcurrentCalls}, resolution=${callResolution})`);

    // Adapter-owned live-call tracking (quirk 2): Dnuz drops a call from
    // `voip.calls` when its safety timeout fires, even though the real call
    // is still up. This Set only loses a call on its real 'ended' event.
    const live = new Set();
    const track = (call) => {
        if (!call) return call;
        live.add(call);
        call.once('ended', () => live.delete(call));
        return call;
    };
    const resolutionFor = (kind) => (kind === 'video' ? callResolution : undefined);

    const adapter = {
        client: voip,
        voip,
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
        // .mp4 video from lib/media-convert.js) or a URL (Dnuz downloads it
        // itself; audio <=20 MB, video <=50 MB). `kind` is 'audio'|'video'.
        // `file` may also be an ARRAY of paths/URLs — a Dnuz playlist,
        // played in order in the same call (see .acall/.vcall playlist).
        async call(number, file, kind) {
            const target = digitsOnly(number);
            if (!target) throw new Error('Invalid phone number.');
            if (!file || (Array.isArray(file) && !file.length)) throw new Error('No media file for the call.');
            const media = buildCallOptions(file, kind).media;
            const call = await voip.call(target, media, resolutionFor(kind), { autoEndCall: true });
            track(augmentCall(call, target, log));
            log(`dialling ${target} (${kind || 'audio'}) callId=${call.callId}${Array.isArray(media) ? ` playlist(${media.length} items)` : ''}`);
            return call;
        },

        // MULTI-DIAL, not a group call (see file header). Dials every group
        // member except the bot itself as a separate 1:1 call, all at once,
        // playing the same media. Returns a GroupCallHandle; inspect
        // `.results` for the per-member outcome — members beyond the
        // maxConcurrentCalls capacity come back as { jid, error } and are
        // NOT dialled. Throws only when the group has no other members.
        // `file` may be a single path/URL or a playlist array (same media
        // plays on every member's call).
        async callGroup(groupJid, file, kind) {
            if (!file || (Array.isArray(file) && !file.length)) throw new Error('No media file for the call.');
            const metadata = await sock.groupMetadata(groupJid);
            const bare = (jid) => String(jid || '').split(':')[0].split('@')[0];
            const selfIds = new Set([
                bare(sock.authState?.creds?.me?.id || sock.user?.id),
                bare(sock.authState?.creds?.me?.lid || sock.user?.lid),
            ].filter(Boolean));
            const participants = (metadata?.participants || [])
                .map(participant => participant.phoneNumber || participant.id)
                .filter(jid => jid && !selfIds.has(bare(jid)));
            if (!participants.length) throw new Error('No other members to call in this group.');
            const numbers = [...new Set(participants.map(digitsOnly).filter(Boolean))];
            if (!numbers.length) throw new Error('No diallable phone numbers in this group.');
            const media = buildCallOptions(file, kind).media;
            console.log(`[GCALL] Multi-dial (NOT a group call): calling ${numbers.length} member(s) of ${groupJid} as separate 1:1 calls (capacity ${voip.maxConcurrentCalls})`);
            const settled = await voip.callMany(numbers, media, resolutionFor(kind), { autoEndCall: true });
            const results = settled.map((entry) => {
                if (entry.call) {
                    track(augmentCall(entry.call, entry.jid, log));
                    return { jid: entry.jid, call: entry.call };
                }
                log(`member ${entry.jid} not dialled:`, entry.error?.message || entry.error);
                return { jid: entry.jid, error: entry.error };
            });
            const dialled = results.filter(r => r.call).length;
            console.log(`[GCALL] Multi-dial result: ${dialled}/${numbers.length} member(s) dialled${dialled < numbers.length ? ` — ${numbers.length - dialled} not dialled (capacity ${voip.maxConcurrentCalls}; raise CALL_LIMIT / config.voip.maxConcurrentCalls to dial more)` : ''}`);
            return new GroupCallHandle(groupJid, results, log);
        },

        // Answer an incoming one-to-one offer on silence/black, exactly as
        // the Elaina adapter did: the caller is answered immediately and
        // playIncoming() swaps real media in once it has been prepared.
        // SYNCHRONOUS by design (index.js calls it without await): returns
        // a PendingCall that forwards the real VoipCall once the async
        // Dnuz accept resolves. Dnuz's bare accept is voip.accept(id),
        // which wraps the accept into a VoipCall (silence playlist) so the
        // call can be tracked and hung up like any other call.
        acceptIncoming({ id, from, isVideo = false } = {}) {
            if (!id) throw new Error('Incoming call has no call id.');
            if (adapter.activeCount() >= voip.maxConcurrentCalls) {
                throw new Error('Another call is already active.');
            }
            const pending = new PendingCall(id, from, (async () => {
                const call = await voip.accept(id);
                track(augmentCall(call, from, log));
                log(`incoming call accepted (silence): ${id} from ${from || '?'}${isVideo ? ' [video]' : ''}`);
                return call;
            })(), log);
            return pending;
        },

        // Async incoming-answer convenience: same as acceptIncoming() but
        // resolves to the real VoipCall once the accept completes (or to the
        // ended PendingCall if the accept failed — check `._ended`).
        async acceptIncomingAsync(opts = {}) {
            const pending = adapter.acceptIncoming(opts);
            await pending._ready;
            return pending._real || pending;
        },

        // Swap real media into an already-answered incoming call (the
        // Elaina playIncoming() contract). Uses the Dnuz coordinator's media
        // loaders directly: for video, loadVideo + loadAudio + start the
        // video mid-call; for audio, loadAudio only. Returns false when the
        // call already ended or the coordinator is unavailable.
        async playIncoming(call, file, isVideo = false) {
            if (!call || call._ended) return false;
            const callId = call.callId;
            if (!callId) return false;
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
            const coordinator = voip.coordinator;
            if (!coordinator) return false;
            try {
                if (isVideo) {
                    await coordinator.loadVideo(callId, file);
                    await coordinator.loadAudio(callId, file);
                    await coordinator.startVideoMidCall(callId);
                } else {
                    await coordinator.loadAudio(callId, file);
                }
                log(`incoming call media playing: ${callId} (${isVideo ? 'video' : 'audio'})`);
                return true;
            } catch (error) {
                log(`playIncoming failed (${callId}):`, error?.message || error);
                return false;
            }
        },

        async hangup(callId) {
            const active = adapter.activeCall();
            if (active && (!callId || active.callId === callId)) {
                await active.hangup();
                return true;
            }
            if (callId) {
                // No tracked live call matches — it may be a ringing
                // incoming offer the coordinator still knows about.
                try {
                    await voip.hangup(callId);
                    return true;
                } catch {
                    return false;
                }
            }
            // No id and no live call: nothing to end, but report success
            // (matches the Elaina adapter's resetCallState() path).
            try { await voip.end(); } catch {}
            return true;
        },

        async reject(callId, from) {
            // Dnuz sockets expose sock.rejectCall(callId, callFrom) (same
            // shape as Elaina). Fall back to the Voip coordinator reject.
            if (typeof sock.rejectCall === 'function' && callId && from) {
                await sock.rejectCall(callId, from);
                return true;
            }
            if (callId) {
                await voip.rejectCall(callId);
                return true;
            }
            return adapter.hangup(callId);
        },

        // Extra in-call controls Dnuz provides (no Elaina equivalent):
        // mute the bot's mic, silence media playback, upgrade audio->video,
        // and send a call reaction (emoji) to the peer.
        async mute(callId, value = true) {
            const call = [...live].find(c => c.callId === callId) || adapter.activeCall();
            if (!call) return false;
            await call.mute(value);
            return true;
        },

        async silent(callId, value) {
            const call = [...live].find(c => c.callId === callId) || adapter.activeCall();
            if (!call) return false;
            await call.silent(value);
            return true;
        },

        async upgradeToVideo(callId) {
            const call = [...live].find(c => c.callId === callId) || adapter.activeCall();
            if (!call) return false;
            await call.upgradeToVideo();
            return true;
        },

        // Send an emoji reaction on a live call (Dnuz VoipCall.react —
        // returns false when the call is not connected yet). Returns the
        // raw result so the caller can report "not connected" honestly.
        async react(callId, emoji = '👍') {
            const call = [...live].find(c => c.callId === callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            try {
                return await call.react(emoji);
            } catch {
                return false;
            }
        },

        // Passthroughs for incoming-call listening. index.js currently uses
        // sock.ev.on('call') (Dnuz emits the same shape as Elaina), so
        // these are optional — provided for a future switch to the
        // coordinator's own 'call_incoming' event.
        onIncoming(listener) {
            return voip.onIncoming(listener);
        },

        on(event, listener) {
            return voip.on(event, listener);
        },

        off(event, listener) {
            return voip.off(event, listener);
        },

        // Reconnect cleanup: hang up every live call, then release the
        // Voip. The adapter MUST be discarded after this — a reconnect
        // creates a new socket, and Dnuz requires a new Voip per socket.
        async end() {
            try { await voip.end(); } catch {}
            live.clear();
        },
    };

    return adapter;
}

// ---------------------------------------------------------------------------
// index.js call sites that MUST change (the other agent owns index.js — do
// NOT edit it from here; this is the exact list):
//
//  1. Import: `import { createVoipAdapter } from './lib/elaina-voip.js'`
//     -> `from './lib/dnuz-voip.js'` (same exported name, no other change).
//
//  2. setupVoip(): DELETE the @roamhq/wrtc readiness check at the top
//     (Dnuz needs no wrtc; keeping the check makes setup log a bogus
//     FATAL). Pass the configured limits through:
//       createVoipAdapter(sock, {
//         ffmpegPath: FFMPEG,
//         ffprobePath: FFPROBE,                       // NEW (was unused)
//         debug: ...,
//         maxConcurrentCalls: configuredCallLimit,   // NEW — honours
//         callResolution: config.voip?.callResolution || '480p', // NEW
//       })
//     The sock.ev.on('call') handler inside setupVoip() can stay as-is:
//     Dnuz emits the same { id, from, chatId, status, isVideo, isGroup,
//     groupJid } shape Elaina did. The `voip.reject(callId, from)` calls
//     inside it keep working (adapter.reject prefers sock.rejectCall).
//
//  3. answerIncoming(): NO CHANGE REQUIRED. `voip.acceptIncoming({...})`
//     stays synchronous as today — it returns a PendingCall (callId,
//     target, `_ended` shim, `waitForEnd()`, `hangup()`) that forwards the
//     real Dnuz VoipCall once the async accept resolves. `handled.add`,
//     `call.once('ended', …)`, `call._ended`, `call.waitForEnd()` and
//     `playIncoming(call, file, isVideo)` all work against the PendingCall
//     exactly as they did against Elaina's ActiveCall. If the Dnuz accept
//     itself fails, the PendingCall emits 'error' then 'ended', so the
//     watchdog race in answerIncoming() still unwinds. (If a future
//     cleanup prefers awaiting the real call, `acceptIncomingAsync()`
//     exists — same guards, resolves to the real VoipCall.)
//
//  4. dialGroup(): `voip.callGroup()` now returns a GroupCallHandle, not a
//     single VoipCall. The existing code mostly works (handle has .callId,
//     .target, .on('ringing'/'connected'/'ended'/'error'), .hangup(),
//     waitForEnd via armAutoHangup's call.end/hangup). REQUIRED additions:
//     after the call, report the multi-dial truth to the owner —
//     `call.results` lists { jid, call } / { jid, error } per member — and
//     do NOT present it as one group call. Also `watchCallState(call, ...)`
//     polling is dead on Dnuz (see 5); drop that call in dialGroup().
//     NOTE: with the default maxConcurrentCalls = 1, only ONE member is
//     dialled; the rest come back as errors. Raising CALL_LIMIT /
//     config.voip.maxConcurrentCalls raises the dialled count.
//
//  5. watchCallState() (index.js, polls `call.state`): Dnuz VoipCall has
//     no native numeric state. The adapter FAKES one (2 ringing / 6
//     connected / 0 ended) so the existing polling keeps working, but
//     states 4/5 (AcceptSent/AcceptReceived) NEVER occur on Dnuz — the
//     "answered, connecting media..." branch in handleDial() and the
//     answered-poll in armAutoHangup() are dead code on Dnuz. The
//     'connected' event covers the same ground. Recommended: leave the
//     shim in place (harmless) and delete the state 4/5 branches in a
//     later cleanup, or keep them as no-ops.
//
//  6. watchCall(): subscribes to Elaina-only events ('track', 'trackend',
//     'videotrack', 'videotrackend', 'idle') — harmless on Dnuz (they just
//     never fire), but the log lines will be quieter. No change required.
//
//  7. armAutoHangup(): uses `call.end ? call.end() : call.hangup()` (both
//     exist on Dnuz), `call.on('connected'/'ended')` (exist), and the 45 s
//     ringing watchdog reads `call.state` (shimmed, works). No change
//     required. The 90 s answer timer + media-duration watchdog still work.
//     NOTE: Dnuz auto-ends a call when its playlist ends (autoEndCall),
//     so the watchdog is a backstop, not the primary ender.
//
//  8. handleDial(): listens for 'rejected'/'declined' on the call — the
//     adapter translates Dnuz 'ended' reasons into those events, so the
//     status lines keep working. `call.on('ringing'/'connected'/'ended'/
//     'error')` all exist on Dnuz. No change required. The `numbers.length
//     > MAX_CONCURRENT_CALLS` guard (MAX_CONCURRENT_CALLS = 1) still caps
//     manual multi-dial to 1 number — that cap is now also the Dnuz Voip
//     capacity unless configuredCallLimit is passed through (see 2).
//
//  9. Close handler: `await staleVoip.end()` already calls the adapter's
//     end() — works unchanged (hangs up all live calls). No change.
// ---------------------------------------------------------------------------
export { MAX_AUDIO_BYTES, MAX_VIDEO_BYTES };
