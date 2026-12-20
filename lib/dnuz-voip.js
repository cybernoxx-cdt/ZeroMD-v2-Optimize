// Adapter between Zero MD v2's call commands and @dnuzi/baileys 0.2.3's
// BUILT-IN Voip engine (`@dnuzi/baileys/voip`).
//
// Replaces the old VoIP adapter (previous engine 0.0.9 makeVoipClient). Dnuz needs NO
// wrtc relay, NO tcToken handling, NO native module beyond ffmpeg/ffprobe:
// one `Voip` instance per socket, created after the socket opens; a
// reconnect gets a new socket, so index.js creates a fresh adapter (and
// calls end() on the stale one) on every reconnect.
//
// Exported interface — SAME names/signatures as the old adapter, so
// index.js, plugins/gcall.js and lib/call-screener.js need no changes
// beyond the import line:
//   buildCallOptions(file, kind)     — compat shim, returns a media descriptor
//   createVoipAdapter(sock, opts)    — async, returns the adapter object
//   getVoipRuntime()                 — the current adapter (or null); the
//                                      VoIP plugins read the adapter through
//                                      this instead of index.js state.
// Adapter object:
//   .client / .voip / .manager       — the underlying Dnuz Voip instance
//   .sock                            — the Baileys socket
//   .controller                      — VoipController (settings + blocklist
//                                      store ONLY — it is NEVER started, so it
//                                      never auto-answers; index.js owns
//                                      auto-answer via CALL_ON + answerIncoming)
//   .activeCall()                    — first live call, or null
//   .activeCount()                   — number of live calls (adapter-tracked)
//   .getActiveCalls() / .getRinging()— live calls / ringing offers (normalized)
//   .call(number, file, kind)        — outgoing 1:1 audio/video call
//   .callMany(targets, file, kind)   — dial several numbers at once
//   .callGroup(groupJid, file, kind) — MULTI-DIAL (see header below)
//   .acceptIncoming({ id, from, isVideo }) — answer an incoming 1:1 offer
//                                      on silence; use playIncoming() for media
//   .acceptIncomingAsync(opts)       — async version (resolves to the real call)
//   .acceptOffer(callId, media)      — answer a ringing offer with media
//                                      (the .accept plugin path)
//   .rejectOffer(callId)             — reject a ringing offer
//   .playIncoming(call, file, isVideo) — swap real media into an
//                                      already-answered incoming call
//   .playAudio(callId, source) / .playVideo(callId, source)
//                                    — load/swap media into a live call
//   .hangup(callId)                  — hang up one call (or all, if no id)
//   .reject(callId, from)            — reject a ringing incoming call
//   .end()                           — hang up everything; discard adapter
//   .onIncoming(listener) / .on(event, listener) / .off(event, listener)
//   .mute(callId, value) / .silent(callId, value) / .upgradeToVideo(callId)
//   .react(callId, emoji) / .raiseHand(callId, value) / .shareScreen(callId, value)
//   .inboundStream(call, jid)        — Readable of inbound s16le PCM
//                                      (from the call's 'inbound_audio' events)
//   .startRecording(callId, opts) / .stopRecording(callId)
//   .stopAndSendRecording(callId, opts) / .isRecording(callId)
//   .getActiveRecordingIds() / .listRecordings(dir, limit)
//   .createCallLink(media)           — WhatsApp call link token
//   .getSettings() / .configure(patch) — VoIP settings (mode, resolution,
//                                      delay, loop, autorec, rec-to, media URLs)
//   .block(num) / .unblock(num) / .isBlocked(num) / .getBlocklist()
//   .getHistory(limit) / .getStats() — call log + statistics
//
// ---------------------------------------------------------------------------
// .gcall — READ THIS: Dnuz has NO group-call API (no callGroup /
// joinGroupCall / startGroupCall anywhere in @dnuzi/baileys/src/voip).
// `callGroup()` below is MULTI-DIAL, not a group call: it dials every
// group member (except the bot itself) as a SEPARATE 1:1 call via
// `voip.callMany()`. The members do NOT join one shared call and cannot
// hear each other; each member gets their own private call from the bot
// playing the same media. This is a deliberate, honest stand-in for
// `.gcall`, NOT a true WhatsApp group call. If a true group call is ever
// required, it cannot be built on this library as shipped — do not
// relabel this as one.
// ---------------------------------------------------------------------------
//
// Dnuz API facts this file relies on (verified against the INSTALLED
// 0.2.3 source, node_modules/@dnuzi/baileys/src/voip/index.js):
//   new Voip(sock, { ffprobePath, voipLogLevel, tmpDir, maxConcurrentCalls })
//   voip.call(jid, media, resolution?, options?) -> VoipCall
//     media: local path | URL (Dnuz downloads it; audio <=20 MB, video
//     <=50 MB) | { audio } | { video } | playlist array | 'silence'.
//   voip.accept(callId, media?, resolution?, options?) -> VoipCall
//   voip.reject(callId, reason) / voip.rejectCall(callId, reason)
//   voip.hangup(callId) -> coordinator.endCall(callId)
//   voip.callMany([targets], media, resolution?, options?)
//     -> [{ jid, call } | { jid, error }] (Promise.allSettled)
//   voip.listen() — connects the client; safe to call twice
//   voip.on(event, listener) — coordinator events; throws unless listen() ran
//   voip.onIncoming(listener) — normalized { callId, jid, creator, isVideo,
//     canAccept, info } for 'call_incoming'
//   voip.calls — live VoipCall array; voip.incoming — ringing CallInfo list
//   voip.coordinator — WaVoipCoordinator (loadAudio/loadVideo/
//     startVideoMidCall/stopVideoMidCall/setMute/setScreenShare/
//     sendReaction/getCall/getCalls/rejectCall/endCall)
//   voip.createController(options) -> VoipController (auto-answer modes
//     both/audio/video/reject/ignore + answer delay + blocklist + history
//     + stats + auto-record). NOT started here — see .controller above.
//   voip.end(force) — hangs up all calls (force only clears the set)
//   VoipCall events: ringing, connected, ended(reason), error, item,
//     playlist_looped, playlist_ended, downgraded, silent, peer_mute,
//     hand_raise, reaction, screen_share, peer_video, inbound_audio,
//     inbound_video, audio_finished
//   VoipCall methods: hangup(), end(), silent(value), mute(value),
//     raiseHand(), react(), shareScreen(), upgradeToVideo(),
//     .callId, .target, .isVideoDowngraded, .isSilenced, .isRecording,
//     .record(opts), .stopRecording(), .stopAndSendRecording(opts)
//   'inbound_audio' payloads are Float32Array (16 kHz mono, from the
//     Opus decoder's decodeFloat) — inboundStream() converts them to
//     s16le Buffers with the library's own float32ToPcm16, so the
//     call screener (which records s16le PCM) works unchanged.
//   The client resolves PN→LID itself (voipClient resolvePeerLid via
//     sock.signalRepository.lidMapping.getLIDForPN), so the adapter dials
//     with plain phone-number digits and does NO session migration or
//     USync pre-flight (the old adapter needed both; Dnuz does not).
//
// Dnuz quirks this adapter works around (all read from the source above):
//   1. VoipCall has NO numeric `.state`, NO `_ended`, NO `waitForEnd()`.
//      index.js reads `call.state` (watchCallState / armAutoHangup) and
//      `call._ended`, and calls `call.waitForEnd()` for incoming calls.
//      The adapter adds all three as shims on every call it returns
//      (synthetic state: 2 = ringing/dialing, 6 = connected, 0 = ended —
//      the same numbers the old adapters used).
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
//      `coordinator.loadAudio` / `loadVideo` + `startVideoMidCall`.
//   5. The adapter's own onIncoming wrapper enforces the caller blocklist
//      and the auto-answer mode (reject/ignore/audio-only/video-only) BEFORE
//      forwarding an offer to index.js — the VoipController is never
//      started, so this wrapper is the only place those filters run.
//      index.js still owns the CALL_ON master switch and the actual answer.
//
// MongoDB state (namespaced collections — never V2's existing ones):
//   zeromd_voip_settings — { key, value } (callMode, resolution,
//     answerDelaySec, loopMedia, autoRecord, recordSendTo, audioUrl,
//     videoUrl, blocklist, maxCallDurationSec)
//   zeromd_voip_calllogs — one doc per finished call (callId, direction,
//     peerJid, isVideo, status, durationSec, endReason, engine, createdAt)
// Recordings: ./recordings (gitignored), sent to the owner DM by default,
// to the peer chat only when recordSendTo is 'chat'.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import mongoose from 'mongoose';
import Voip, {
    CallMediaType,
    createVoipController,
    float32ToPcm16,
    getActiveRecordingIds,
    isRecording,
    listRecordings,
    startRecording,
    stopAndSendRecording,
    stopRecording,
} from '@dnuzi/baileys/voip';

// Synthetic call states, for the index.js code that polls `call.state`
// (watchCallState / armAutoHangup). Dnuz itself has no states.
const STATE_RINGING = 2;
const STATE_CONNECTED = 6;
const STATE_ENDED = 0;

// Media limits enforced by Dnuz when IT downloads a URL (local files are
// not capped by Dnuz; index.js resolveDialMedia() already caps converted
// files at the same 20/50 MB, so the two limits agree).
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

const SETTINGS_COLLECTION = 'zeromd_voip_settings';
const CALLLOG_COLLECTION = 'zeromd_voip_calllogs';
const RECORDINGS_DIR = './recordings';
const MAX_HISTORY = 200;
const TMP_DIR = './tmp';

const VALID_MODES = ['both', 'audio', 'video', 'reject', 'ignore'];
const VALID_RES = ['240p', '360p', '480p', '720p', '1080p'];

const isUrl = (s) => /^https?:\/\//i.test(String(s || ''));
const digitsOnly = (n) => String(n || '').replace(/\D/g, '');
const cleanNum = (n) => String(n || '').split('@')[0].split(':')[0].replace(/\D/g, '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- MongoDB models (namespaced; never V2's existing collections) ---
const VoipSetting = mongoose.models.ZeromdVoipSetting
    || mongoose.model('ZeromdVoipSetting', new mongoose.Schema({
        key: { type: String, unique: true },
        value: mongoose.Schema.Types.Mixed,
    }, { collection: SETTINGS_COLLECTION, autoIndex: false }));

const VoipCallLog = mongoose.models.ZeromdVoipCallLog
    || mongoose.model('ZeromdVoipCallLog', new mongoose.Schema({
        callId: { type: String, index: true },
        direction: String,      // 'incoming' | 'outgoing'
        peerJid: String,
        isVideo: Boolean,
        status: String,         // 'answered' | 'rejected' | 'ended' | 'failed'
        durationSec: { type: Number, default: 0 },
        endReason: String,
        engine: { type: String, default: '@dnuzi/baileys' },
        createdAt: { type: Date, default: Date.now },
    }, { collection: CALLLOG_COLLECTION, autoIndex: false }));

function defaultSettings() {
    return {
        callMode: 'both',
        resolution: '480p',
        answerDelaySec: 0,
        loopMedia: false,
        autoRecord: false,
        recordSendTo: 'owner',
        audioUrl: '',
        videoUrl: '',
        blocklist: [],
        // 0 = no adapter safety cap (V2's armAutoHangup watchdog already
        // ends calls when the media is over, up to 15 min — a 180 s cap
        // here would cut long .acall media short).
        maxCallDurationSec: 0,
    };
}

function applySetting(settings, key, value) {
    switch (key) {
        case 'callMode': if (VALID_MODES.includes(value)) settings.callMode = value; break;
        case 'resolution': if (VALID_RES.includes(String(value || '').toLowerCase())) settings.resolution = String(value).toLowerCase(); break;
        case 'answerDelaySec': settings.answerDelaySec = Math.max(0, Math.min(30, Number(value) || 0)); break;
        case 'loopMedia': settings.loopMedia = !!value; break;
        case 'autoRecord': settings.autoRecord = !!value; break;
        case 'recordSendTo': if (['owner', 'chat'].includes(value)) settings.recordSendTo = value; break;
        case 'audioUrl': if (typeof value === 'string') settings.audioUrl = value; break;
        case 'videoUrl': if (typeof value === 'string') settings.videoUrl = value; break;
        case 'blocklist': if (Array.isArray(value)) settings.blocklist = [...new Set(value.map(cleanNum).filter(Boolean))]; break;
        case 'maxCallDurationSec': settings.maxCallDurationSec = Math.max(0, Number(value) || 0); break;
        default: break;
    }
}

function dbOn() {
    return mongoose.connection.readyState === 1;
}

async function persistSetting(key, value) {
    if (!dbOn()) return;
    try {
        await VoipSetting.findOneAndUpdate({ key }, { value }, { upsert: true });
    } catch {}
}

/**
 * Compat shim for the old-adapter export. Kept so existing imports do not
 * break; index.js never calls it directly. `file` may be a single media
 * path/URL or an ARRAY of them (a playlist — Dnuz plays the items in
 * order in one call). `kind` is 'audio'|'video'.
 */
export function buildCallOptions(file, kind) {
    const isVideo = kind === 'video';
    return { media: file, kind: isVideo ? 'video' : 'audio', isVideo };
}

// Current adapter, for the VoIP plugins (they cannot reach index.js state).
let CURRENT_ADAPTER = null;
export function getVoipRuntime() {
    return CURRENT_ADAPTER;
}

function makeLogger(debug) {
    return (...args) => {
        const line = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
        if (debug || /ERROR|error|ended|rejected/i.test(line)) {
            console.log('[DNUZ-VOIP]', line.slice(0, 400));
        }
    };
}

function logDiag(...args) {
    const line = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ');
    console.log('[DNUZ-VOIP]', line.slice(0, 2000));
}

// ---------------------------------------------------------------------------
// Per-call shims: make a Dnuz VoipCall look like the call object index.js
// already handles (numeric .state, JID .target, ._ended, .waitForEnd()).
// ---------------------------------------------------------------------------
function augmentCall(call, target, log, onEnded) {
    if (!call) return call;
    // Batch 11 — inbound-media RX counter. The library recorder only sees
    // what this call object emits; when the peer's media never arrives
    // (relay/transport), audioBytes/videoBytes stay 0 and nothing else in
    // the log says why. Count inbound_audio/inbound_video emissions per
    // call and log the totals on end (logDiag = always visible, unlike the
    // library's warn-gated VOIPQ line): RX 0 = the transport delivered
    // nothing to this socket, which is a transport problem, not a recorder
    // problem. Counters attach here (not in the recorder) so they run even
    // when auto-record is off.
    let rxAudioFrames = 0;
    let rxVideoFrames = 0;
    if (typeof call.on === 'function') {
        call.on('inbound_audio', () => { rxAudioFrames++; });
        call.on('inbound_video', () => { rxVideoFrames++; });
    }
    // Dnuz VoipCall defines `target` as a getter-only property (no setter)
    // — assigning to it throws. The call already carries the dialled
    // target (voip.call()/callMany()/accept() construct the VoipCall with
    // `target: <jid>`), so only assign when the property is actually
    // writable (e.g. a plain shim).
    try {
        const targetDesc = Object.getOwnPropertyDescriptor(call, 'target')
            ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(call), 'target');
        if (!targetDesc || targetDesc.writable || typeof targetDesc.set === 'function') {
            call.target = target || call.target;
        }
    } catch {}
    // Synthetic numeric state (2 ringing, 6 connected, 0 ended).
    call.state = STATE_RINGING;
    call._ended = false;
    call._endReason = undefined;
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
    call.on('ringing', () => { if (!call._ended) call.state = STATE_RINGING; });
    call.on('connected', () => { if (!call._ended) call.state = STATE_CONNECTED; });
    // Batch 15: the library emits 'downgraded' when it drops our video
    // track mid-call (peer camera all-off). With autoDowngrade:false this
    // must never fire; if it does, log it loudly — it is the smoking gun
    // for "peer hears audio, sees no video".
    call.on('downgraded', () => {
        logDiag(`[VOIP-VIDEO] call ${call.callId || ''}: DOWNGRADED to audio — library stopped our video track mid-call (peer video all-off)`);
    });
    call.once('ended', (reason) => {
        call.state = STATE_ENDED;
        call._ended = true;
        call._endReason = reason;
        // Batch 11: RX verdict line — always visible in the run log.
        logDiag(`[VOIP-RX] call ${call.callId || ''}: inbound audio frames=${rxAudioFrames} video frames=${rxVideoFrames} (0 = no media arrived from the peer — transport/relay, not the recorder)`);
        // Batch 15: outbound-video verdict line — always visible in the
        // run log. videoDowngraded=true means the library dropped our
        // video track mid-call (peer camera off); with autoDowngrade:false
        // it must stay false. If the peer still sees no video while this
        // line says false, the failure is downstream of our track
        // (relay -> peer), not our encoder or the downgrade.
        const vd = typeof call.isVideoDowngraded === 'boolean' ? call.isVideoDowngraded : 'n/a';
        logDiag(`[VOIP-VIDEO] call ${call.callId || ''}: videoDowngraded=${vd} (false = our video track stayed up for the whole call)`);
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

// Exported for tests only (batch 11 RX-counter replay): the adapter's
// returned object does not expose augmentCall.
export { augmentCall };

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
        if (this._real) return this._real.silent(value);
        return false;
    }

    async mute(value = true) {
        if (this._real) return this._real.mute(value);
        return false;
    }

    async raiseHand(value = true) {
        if (this._real) return this._real.raiseHand(value);
        return false;
    }

    async shareScreen(value = true) {
        if (this._real) return this._real.shareScreen(value);
        return false;
    }

    react(emoji) {
        if (this._real) return this._real.react(emoji);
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
    // Dnuz default is 1. index.js passes config.voip.maxConcurrentCalls
    // (CALL_LIMIT env > config, hard cap 50) — with 1, callGroup() can only
    // dial ONE member; see callGroup() below.
    maxConcurrentCalls = 1,
    callResolution = '480p',
    tmpDir,
    logLevel,
    audioUrl = '',
    videoUrl = '',
} = {}) {
    // ffmpeg is spawned by Dnuz as bare `ffmpeg` from PATH; ffprobe is the
    // only binary path Dnuz takes as an option. index.js already puts the
    // ffmpeg-static/ffprobe-static dirs on PATH, so this is a belt-and-
    // braces fallback for a bare path.
    if (ffmpegPath && String(ffmpegPath).includes(path.sep)) {
        const dir = path.dirname(path.resolve(ffmpegPath));
        if (!process.env.PATH.split(path.delimiter).includes(dir)) {
            process.env.PATH = dir + path.delimiter + process.env.PATH;
        }
    }
    if (ffmpegPath) process.env.FFMPEG_PATH = process.env.FFMPEG_PATH || ffmpegPath;
    if (ffprobePath) process.env.FFPROBE_PATH = process.env.FFPROBE_PATH || ffprobePath;

    const log = makeLogger(debug);
    const voipLogLevel = logLevel || (debug ? 'debug' : 'warn');
    const workTmpDir = tmpDir || process.env.TMP_DIR || os.tmpdir();
    try { fs.mkdirSync(workTmpDir, { recursive: true }); } catch {}
    try { fs.mkdirSync(RECORDINGS_DIR, { recursive: true }); } catch {}

    const voip = new Voip(sock, {
        ffprobePath: ffprobePath || 'ffprobe',
        voipLogLevel,
        tmpDir: workTmpDir,
        maxConcurrentCalls: Math.max(1, Math.floor(Number(maxConcurrentCalls) || 1)),
    });
    // Connect the VoIP client now so incoming-call listening + coordinator
    // events are live before the first dial. Safe to call twice.
    await voip.listen();
    log(`Dnuz Voip ready (maxConcurrentCalls=${voip.maxConcurrentCalls}, resolution=${callResolution})`);

    // --- settings (MongoDB-persisted, namespaced) -------------------------
    const settings = defaultSettings();
    if (VALID_RES.includes(String(callResolution || '').toLowerCase())) {
        settings.resolution = String(callResolution).toLowerCase();
    }
    if (typeof audioUrl === 'string' && audioUrl) settings.audioUrl = audioUrl;
    if (typeof videoUrl === 'string' && videoUrl) settings.videoUrl = videoUrl;

    // The auto-answer engine, as a settings + blocklist store ONLY. It is
    // NEVER started: index.js owns auto-answer (CALL_ON + answerIncoming),
    // and a started controller would double-answer every incoming call.
    const controller = voip.createController({
        autoCall: false,
        mode: settings.callMode,
        resolution: settings.resolution,
        answerDelaySec: settings.answerDelaySec,
        maxCallDurationSec: settings.maxCallDurationSec,
        loopMedia: settings.loopMedia,
        autoRecord: settings.autoRecord,
        recordSendTo: settings.recordSendTo,
        recordingsDir: RECORDINGS_DIR,
        ffmpegPath: ffmpegPath || process.env.FFMPEG_PATH || 'ffmpeg',
        audioSource: settings.audioUrl || 'silence',
        videoSource: settings.videoUrl || settings.audioUrl || 'silence',
        blocklist: [],
        footer: '',
    });

    function syncController() {
        try {
            controller.configure({
                mode: settings.callMode,
                resolution: settings.resolution,
                answerDelaySec: settings.answerDelaySec,
                maxCallDurationSec: settings.maxCallDurationSec,
                loopMedia: settings.loopMedia,
                autoRecord: settings.autoRecord,
                recordSendTo: settings.recordSendTo,
                audioSource: settings.audioUrl || 'silence',
                videoSource: settings.videoUrl || settings.audioUrl || 'silence',
            });
        } catch {}
    }

    // Non-blocking load: VoIP setup must never stall on a slow/dead DB.
    // Defaults apply until the stored settings arrive. Batch 13: the
    // promise is kept (not voided) so the dial path can await it before
    // reading a WhatsApp-set default — otherwise a dial right after a
    // restart races the load and wrongly reports "no default set".
    const settingsLoadPromise = (async () => {
        if (!dbOn()) return;
        try {
            const docs = await VoipSetting.find({}).lean();
            for (const d of docs) applySetting(settings, d.key, d.value);
            for (const num of settings.blocklist) controller.block(num);
            syncController();
            log(`VoIP settings loaded | mode=${settings.callMode} | res=${settings.resolution} | loop=${settings.loopMedia ? 'ON' : 'OFF'} | rec=${settings.autoRecord ? 'ON' : 'OFF'} (${settings.recordSendTo}) | delay=${settings.answerDelaySec}s | blocked=${settings.blocklist.length}`);
        } catch (e) {
            log(`VoIP settings load failed (defaults apply): ${e?.message || e}`);
        }
    })();

    // --- live-call tracking (quirk 2: never trust voip.calls.length) -----
    const live = new Set();
    const callMeta = new Map(); // callId -> { startedAt, isVideo, direction, peerJid, safetyTimer }
    const historyRing = [];     // newest first, max MAX_HISTORY

    function recordHistory(entry) {
        const full = { ...entry, engine: '@dnuzi/baileys', timestamp: Date.now() };
        historyRing.unshift(full);
        if (historyRing.length > MAX_HISTORY) historyRing.length = MAX_HISTORY;
        if (dbOn()) {
            VoipCallLog.create({
                callId: entry.callId,
                direction: entry.direction,
                peerJid: entry.peerJid,
                isVideo: !!entry.isVideo,
                status: entry.status,
                durationSec: entry.durationSec || 0,
                endReason: entry.endReason || '',
                engine: '@dnuzi/baileys',
            }).catch(() => {});
        }
        return full;
    }

    function onCallEnded(call, reason) {
        const meta = callMeta.get(call.callId);
        if (meta?.safetyTimer) { clearTimeout(meta.safetyTimer); meta.safetyTimer = null; }
        if (meta) {
            const durationSec = Math.max(0, Math.round((Date.now() - meta.startedAt) / 1000));
            recordHistory({
                callId: call.callId,
                direction: meta.direction,
                peerJid: meta.peerJid,
                isVideo: meta.isVideo,
                status: 'ended',
                durationSec,
                endReason: String(reason?.reason || reason?.status || reason || 'ended'),
            });
            callMeta.delete(call.callId);
        }
        live.delete(call);
    }

    const track = (call) => {
        if (!call) return call;
        live.add(call);
        call.once('ended', () => live.delete(call));
        return call;
    };

    function armSafetyTimer(call, meta) {
        if (!settings.maxCallDurationSec || settings.maxCallDurationSec <= 0) return;
        meta.safetyTimer = setTimeout(() => {
            if (!call._ended) {
                log(`call ${call.callId}: max duration ${settings.maxCallDurationSec}s reached → hangup`);
                call.hangup?.().catch(() => {});
            }
        }, settings.maxCallDurationSec * 1000);
        meta.safetyTimer.unref?.();
    }

    function getRecordingTargetJid(peerJid) {
        if (settings.recordSendTo === 'chat' && peerJid) return peerJid;
        const rawId = sock.user?.id || '';
        const botNum = cleanNum(rawId.split(':')[0].split('@')[0]);
        return botNum ? `${botNum}@s.whatsapp.net` : peerJid;
    }

    function maybeAutoRecord(call, meta) {
        if (!settings.autoRecord) return;
        if (!call?.callId || isRecording(call.callId)) return;
        try {
            startRecording(call, {
                isVideo: !!meta.isVideo,
                direction: meta.direction,
                peerJid: meta.peerJid,
                targetJid: getRecordingTargetJid(meta.peerJid),
                sock,
                dir: RECORDINGS_DIR,
                ffmpegPath: ffmpegPath || process.env.FFMPEG_PATH || 'ffmpeg',
                footer: '',
            });
            log(`auto-record started on ${call.callId} → ${settings.recordSendTo}`);
        } catch (e) {
            log(`auto-record failed (${call.callId}): ${e?.message || e}`);
        }
    }

    const resolutionFor = (kind) => (kind === 'video' ? settings.resolution : undefined);

    // --- media resolving (URL → local temp file, cached) ------------------
    const fileCache = new Map();
    // Header sets for media downloads (batch 11): file.dnuz.top (Cloudflare)
    // 403s the old single stub UA 'Mozilla/5.0' from the runner, while the
    // call path (lib/media-convert.js) downloads the same host fine because
    // it rotates these 5 header sets. The preload path (.set-video /
    // .set-audio) now uses the same ladder — one attempt per set, in order.
    function downloadHeaderSets(url) {
        let origin = '';
        try { origin = new URL(url).origin; } catch {}
        const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
        return [
            { 'User-Agent': UA, Accept: '*/*', 'Accept-Language': 'en-US,en;q=0.9', Referer: origin + '/', Origin: origin },
            { 'User-Agent': 'curl/8.5.0', Accept: '*/*' },
            { 'User-Agent': UA, Accept: '*/*', Range: 'bytes=0-' },
            { 'User-Agent': 'Mozilla/5.0 (Linux; Android 13; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36', Accept: 'audio/*,video/*,*/*;q=0.8', Referer: origin + '/' },
            { 'User-Agent': 'WhatsApp/2.24.12.78 A', Accept: '*/*' },
        ];
    }

    async function downloadFile(url, file) {
        const direct = url.startsWith('https://github.com/')
            ? url.replace('https://github.com/', 'https://raw.githubusercontent.com/').replace('/raw/refs/heads/', '/refs/heads/')
            : url;
        let lastErr;
        for (const u of new Set([url, direct])) {
            const headerSets = downloadHeaderSets(u);
            for (let i = 0; i < headerSets.length; i++) {
                try {
                    const res = await fetch(u, {
                        redirect: 'follow',
                        headers: headerSets[i],
                        signal: AbortSignal.timeout(30000),
                    });
                    if (!res.ok) throw new Error('HTTP ' + res.status);
                    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
                    return;
                } catch (e) {
                    lastErr = e;
                    await sleep(800);
                }
            }
        }
        throw new Error('download failed: ' + (lastErr?.message || lastErr));
    }

    async function resolveMediaFile(urlOrPath, kind) {
        if (!urlOrPath) throw new Error('Media URL is empty');
        if (fileCache.has(urlOrPath) && fs.existsSync(fileCache.get(urlOrPath))) {
            return fileCache.get(urlOrPath);
        }
        fs.mkdirSync(TMP_DIR, { recursive: true });
        let file;
        if (isUrl(urlOrPath)) {
            const maxBytes = kind === 'video' ? MAX_VIDEO_BYTES : MAX_AUDIO_BYTES;
            const ext = path.extname(new URL(urlOrPath).pathname) || (kind === 'video' ? '.mp4' : '.audio');
            const hash = Buffer.from(urlOrPath).toString('hex').slice(-16);
            file = path.resolve(TMP_DIR, `voip_media_${hash}${ext}`);
            if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
                await downloadFile(urlOrPath, file);
            }
            if (fs.statSync(file).size > maxBytes) {
                throw new Error(`Media too large: ${fs.statSync(file).size} bytes (max ${maxBytes})`);
            }
        } else {
            file = path.resolve(urlOrPath);
            if (!fs.existsSync(file)) throw new Error('Local file not found: ' + file);
        }
        fileCache.set(urlOrPath, file);
        return file;
    }

    // --- incoming-offer wrapper (blocklist + mode filter) ------------------
    // The ONLY offer path index.js uses. The controller is never started,
    // so this wrapper is where blocklist/mode filtering runs: a filtered
    // offer is rejected (or left ringing for ignore/mode-mismatch) and
    // NEVER forwarded, so index.js cannot answer it afterwards.
    const incomingListeners = new Set();
    let incomingSubscribed = false;

    function normalizeOffer(incoming) {
        const info = incoming?.info || incoming || {};
        const jid = incoming?.jid || incoming?.peerJid || info.peerJid || null;
        return {
            callId: incoming?.callId || incoming?.id,
            id: incoming?.callId || incoming?.id,
            jid,
            from: jid,
            caller: jid,
            callerPn: info.callerPn || jid,
            creator: incoming?.creator || info.callCreator || null,
            isVideo: incoming?.isVideo === true || info.mediaType === CallMediaType.Video,
            isGroup: !!info.groupJid,
            groupJid: info.groupJid || undefined,
            canAccept: incoming?.canAccept !== false,
            info,
        };
    }

    function ensureIncomingSubscription() {
        if (incomingSubscribed) return;
        incomingSubscribed = true;
        voip.onIncoming(async (incoming) => {
            const offer = normalizeOffer(incoming);
            const callId = offer.callId;
            if (!callId) return;
            const from = offer.jid;
            try {
                // 1. Blocklist — auto-reject, never forward.
                if (from && controller.isBlocked(from)) {
                    try { await voip.reject(callId); } catch {}
                    recordHistory({ callId, direction: 'incoming', peerJid: from, isVideo: offer.isVideo, status: 'rejected', durationSec: 0, endReason: 'blocklist' });
                    log(`blocked caller rejected: ${from} (${callId})`);
                    return;
                }
                // 2. Mode filter — reject / ignore / audio-only / video-only.
                const mode = settings.callMode;
                if (mode === 'reject') {
                    try { await voip.reject(callId); } catch {}
                    recordHistory({ callId, direction: 'incoming', peerJid: from, isVideo: offer.isVideo, status: 'rejected', durationSec: 0, endReason: 'mode_reject' });
                    return;
                }
                if (mode === 'ignore') return; // leave ringing, never forward
                if (mode === 'audio' && offer.isVideo) return;
                if (mode === 'video' && !offer.isVideo) return;
                // 3. Answer delay (base semantics: wait before answering).
                if (settings.answerDelaySec > 0) {
                    await sleep(settings.answerDelaySec * 1000);
                    // The caller may have hung up during the delay — the
                    // accept will fail then, and the PendingCall unwinds.
                }
                for (const listener of [...incomingListeners]) {
                    try { await listener(offer); } catch (e) { log('onIncoming listener failed:', e?.message || e); }
                }
            } catch (e) {
                log('onIncoming wrapper failed:', e?.message || e);
            }
        });
    }

    const adapter = {
        client: voip,
        voip,
        manager: voip,
        sock,
        controller,

        get calls() {
            return [...live];
        },

        get incoming() {
            try {
                return (voip.incoming || []).map((o) => normalizeOffer(o));
            } catch {
                return [];
            }
        },

        getSettings() {
            return { ...settings, blocklist: [...settings.blocklist] };
        },

        // Batch 13: wait for the MongoDB settings load (bounded — never
        // rejects, never hangs a dial when the DB is down or slow). Lets
        // the dial path read a WhatsApp-set default right after a restart
        // instead of racing the load.
        async awaitSettingsLoaded(timeoutMs = 3000) {
            const timeout = sleep(Math.max(0, Number(timeoutMs) || 0));
            await Promise.race([settingsLoadPromise.catch(() => {}), timeout]);
        },

        // Validate + apply + persist a settings patch, then push it into
        // the controller store. Returns the new settings snapshot.
        configure(patch = {}) {
            let changed = false;
            for (const [key, value] of Object.entries(patch)) {
                const before = JSON.stringify(settings[key]);
                applySetting(settings, key, value);
                if (JSON.stringify(settings[key]) !== before) {
                    changed = true;
                    void persistSetting(key, settings[key]);
                }
            }
            if (changed) {
                if (patch.blocklist !== undefined) {
                    // Rebuild the controller blocklist from the settings.
                    for (const num of controller.getBlocklist()) controller.unblock(num);
                    for (const num of settings.blocklist) controller.block(num);
                }
                syncController();
            }
            return adapter.getSettings();
        },

        block(numberOrJid) {
            const num = cleanNum(numberOrJid);
            if (!num) return false;
            if (!settings.blocklist.includes(num)) {
                settings.blocklist.push(num);
                void persistSetting('blocklist', settings.blocklist);
            }
            controller.block(num);
            return true;
        },

        unblock(numberOrJid) {
            const num = cleanNum(numberOrJid);
            if (!num) return false;
            settings.blocklist = settings.blocklist.filter((n) => n !== num);
            void persistSetting('blocklist', settings.blocklist);
            return controller.unblock(num);
        },

        isBlocked(numberOrJid) {
            return controller.isBlocked(numberOrJid);
        },

        getBlocklist() {
            return [...settings.blocklist];
        },

        getHistory(limit = 20) {
            return historyRing.slice(0, Math.max(1, limit));
        },

        async getStats() {
            const session = {
                total: historyRing.length, incoming: 0, outgoing: 0,
                answered: 0, rejected: 0, failed: 0, video: 0, audio: 0,
                totalDurationSec: 0,
            };
            for (const h of historyRing) {
                if (h.direction === 'outgoing') session.outgoing++;
                else session.incoming++;
                if (h.status === 'answered' || h.status === 'ended') session.answered++;
                if (h.status === 'rejected') session.rejected++;
                if (h.status === 'failed') session.failed++;
                if (h.isVideo) session.video++;
                else session.audio++;
                session.totalDurationSec += Number(h.durationSec) || 0;
            }
            let totals = null;
            if (dbOn()) {
                try {
                    const [total, incoming, outgoing, video, audio, rejected] = await Promise.all([
                        VoipCallLog.countDocuments(),
                        VoipCallLog.countDocuments({ direction: 'incoming' }),
                        VoipCallLog.countDocuments({ direction: 'outgoing' }),
                        VoipCallLog.countDocuments({ isVideo: true }),
                        VoipCallLog.countDocuments({ isVideo: false }),
                        VoipCallLog.countDocuments({ status: 'rejected' }),
                    ]);
                    totals = { total, incoming, outgoing, video, audio, rejected };
                } catch {}
            }
            return {
                ...session,
                totals,
                activeCalls: adapter.activeCount(),
                blocklistCount: settings.blocklist.length,
            };
        },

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

        getActiveCalls() {
            const out = [];
            for (const call of live) {
                if (!call || call._ended) continue;
                const meta = callMeta.get(call.callId) || {};
                out.push({
                    callId: call.callId,
                    target: call.target || meta.peerJid || null,
                    peerJid: meta.peerJid || call.target || null,
                    isVideo: !!meta.isVideo,
                    direction: meta.direction || 'outgoing',
                    startedAt: meta.startedAt || null,
                    durationSec: meta.startedAt ? Math.max(0, Math.round((Date.now() - meta.startedAt) / 1000)) : 0,
                    isRecording: call.callId ? isRecording(call.callId) : false,
                    isSilenced: !!call.isSilenced,
                });
            }
            return out;
        },

        getRinging() {
            return adapter.incoming;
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
            // Batch 15 (video playback): the README usage documents an
            // `autoDowngrade` option on the call options — "drop to audio
            // when the peer turns every camera off" — and the library
            // DEFAULTS it to true when omitted (VoipCall: `opts.autoDowngrade
            // === undefined ? true : !!opts.autoDowngrade`). With the
            // default, the moment the peer's camera goes off the library
            // calls stopVideoMidCall() on our video track and the peer
            // stops seeing our video — audio keeps playing. Run #96 showed
            // exactly that: ffmpeg video stopped mid-call (tSec ~13) while
            // audio continued to user_ended. Our video must keep playing
            // regardless of the peer's camera, so pass false everywhere a
            // call is created (call/callMany/accept). Audio calls are
            // unaffected: the library only downgrades video items.
            // Batch 16 (outbound video not rendering on the peer, run #101):
            // the outgoing video path never sends the peer a video-state
            // stanza. The library's accept path arms `startVideoOnFirst`
            // (VoipCall._advance -> coordinator.startVideoMidCall ->
            // session.startVideoMidCall -> UpgradeRequestV2 stanza, dec
            // H264, voip_settings=video) whenever a call is answered with
            // video, but `voip.call()` never passes the flag, so an outgoing
            // .vcall announces video ONLY in the offer stanza. The local
            // chain is proven clean to the socket (encoder -> packetizer ->
            // SRTP -> SCTP broadcast at full rate, SACKs returning, no flush
            // signature in call 2), and the peer's client demonstrably
            // reacts to our video-state stanzas (run #96: stopVideoMidCall
            // sent Stopped and the peer's video stopped too) — so the one
            // video signal our side omits is the prime suspect for the peer
            // never opening its remote-video surface. Arm it for video
            // dials only; audio items never trigger it (the library gates
            // on next.kind === 'video'). If the live test still shows no
            // video with this stanza, the break is relay-side (host-bound).
            const call = await voip.call(target, media, resolutionFor(kind), {
                loop: settings.loopMedia,
                autoDowngrade: false,
                startVideoOnFirst: kind === 'video',
            });
            const meta = { startedAt: Date.now(), isVideo: kind === 'video', direction: 'outgoing', peerJid: `${target}@s.whatsapp.net`, safetyTimer: null };
            callMeta.set(call.callId, meta);
            track(augmentCall(call, target, log, onCallEnded));
            armSafetyTimer(call, meta);
            maybeAutoRecord(call, meta);
            log(`dialling ${target} (${kind || 'audio'}) callId=${call.callId}${Array.isArray(media) ? ` playlist(${media.length} items)` : ''}${kind === 'video' ? ' [video upgrade stanza armed]' : ''}`);
            return call;
        },

        // Dial several numbers at once (base .call-many). Returns the
        // callMany result list [{ jid, call } | { jid, error }] with the
        // successful calls tracked + augmented like call().
        async callMany(targets, file, kind) {
            const list = [...new Set((Array.isArray(targets) ? targets : [targets]).map(digitsOnly).filter(Boolean))];
            if (!list.length) throw new Error('callMany needs at least one target.');
            if (!file || (Array.isArray(file) && !file.length)) throw new Error('No media file for the call.');
            const media = buildCallOptions(file, kind).media;
            const settled = await voip.callMany(list, media, resolutionFor(kind), { loop: settings.loopMedia, autoDowngrade: false, startVideoOnFirst: kind === 'video' });
            return settled.map((entry) => {
                if (entry.call) {
                    const meta = { startedAt: Date.now(), isVideo: kind === 'video', direction: 'outgoing', peerJid: `${entry.jid}@s.whatsapp.net`, safetyTimer: null };
                    callMeta.set(entry.call.callId, meta);
                    track(augmentCall(entry.call, entry.jid, log, onCallEnded));
                    armSafetyTimer(entry.call, meta);
                    maybeAutoRecord(entry.call, meta);
                    return { jid: entry.jid, call: entry.call };
                }
                return { jid: entry.jid, error: entry.error };
            });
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
            if (!groupJid || !String(groupJid).endsWith('@g.us')) throw new Error('callGroup needs a group JID (...@g.us).');
            const metadata = await sock.groupMetadata(groupJid);
            const bare = (jid) => String(jid || '').split(':')[0].split('@')[0];
            const selfIds = new Set([
                bare(sock.authState?.creds?.me?.id || sock.user?.id),
                bare(sock.authState?.creds?.me?.lid || sock.user?.lid),
            ].filter(Boolean));
            const participants = (metadata?.participants || [])
                .map((participant) => participant.phoneNumber || participant.id)
                .filter((jid) => jid && !selfIds.has(bare(jid)));
            if (!participants.length) throw new Error('No other members to call in this group.');
            // LID-only members cannot be dialled by digits — resolve them
            // back to a PN first; skip the member when that fails.
            const numbers = [];
            for (const pid of participants) {
                if (String(pid).endsWith('@lid')) {
                    try {
                        const pn = await sock.signalRepository?.lidMapping?.getPNForLID?.(pid);
                        if (pn) numbers.push(digitsOnly(pn));
                        else log(`callGroup: skipping LID-only member ${pid} (no PN mapping)`);
                    } catch (e) {
                        log(`callGroup: skipping LID-only member ${pid}: ${e?.message || e}`);
                    }
                } else {
                    numbers.push(digitsOnly(pid));
                }
            }
            const uniqueNumbers = [...new Set(numbers.filter(Boolean))];
            if (!uniqueNumbers.length) throw new Error('No diallable phone numbers in this group.');
            const media = buildCallOptions(file, kind).media;
            console.log(`[GCALL] Multi-dial (NOT a group call): calling ${uniqueNumbers.length} member(s) of ${groupJid} as separate 1:1 calls (capacity ${voip.maxConcurrentCalls})`);
            const results = await adapter.callMany(uniqueNumbers, media, kind);
            const dialled = results.filter(r => r.call).length;
            console.log(`[GCALL] Multi-dial result: ${dialled}/${uniqueNumbers.length} member(s) dialled${dialled < uniqueNumbers.length ? ` — ${uniqueNumbers.length - dialled} not dialled (capacity ${voip.maxConcurrentCalls}; raise CALL_LIMIT / config.voip.maxConcurrentCalls to dial more)` : ''}`);
            return new GroupCallHandle(groupJid, results, log);
        },

        // Answer an incoming one-to-one offer on silence, exactly as the
        // old adapter did: the caller is answered immediately and
        // playIncoming() swaps real media in once it has been prepared.
        // SYNCHRONOUS by design (index.js calls it without await):
        // returns a PendingCall that forwards the real VoipCall once the
        // async accept resolves. Dnuz's accept with no media plays
        // 'silence', so the caller hears nothing until playIncoming().
        acceptIncoming({ id, from, isVideo = false } = {}) {
            if (!id) throw new Error('Incoming call has no call id.');
            if (adapter.activeCount() >= voip.maxConcurrentCalls) {
                throw new Error('Another call is already active.');
            }
            const pending = new PendingCall(id, from, (async () => {
                // Batch 15: autoDowngrade:false — same reason as call():
                // the peer's camera going off must never stop our video.
                // (This accept plays 'silence', so the library's video
                // downgrade cannot fire on its playlist item today; the
                // option is passed anyway so no future media swap can be
                // downgraded either.)
                const call = await voip.accept(id, undefined, undefined, { autoDowngrade: false });
                const meta = { startedAt: Date.now(), isVideo: !!isVideo, direction: 'incoming', peerJid: from || call.target || null, safetyTimer: null };
                callMeta.set(call.callId, meta);
                track(augmentCall(call, from, log, onCallEnded));
                armSafetyTimer(call, meta);
                maybeAutoRecord(call, meta);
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

        // Answer a ringing offer WITH media (the .accept plugin path).
        // `media` overrides the configured default (videoUrl/audioUrl);
        // silence when neither is set.
        async acceptOffer(callId, media) {
            const offer = callId
                ? adapter.incoming.find((o) => o.callId === callId || o.callId.startsWith(callId))
                : adapter.incoming[adapter.incoming.length - 1];
            if (!offer) throw new Error(`No ringing call${callId ? ` with ID "${callId}"` : ''}.`);
            const chosenMedia = media
                || (offer.isVideo ? settings.videoUrl : settings.audioUrl)
                || 'silence';
            const call = await voip.accept(offer.callId, chosenMedia, settings.resolution, {
                loop: settings.loopMedia,
                autoDowngrade: false,
            });
            const meta = { startedAt: Date.now(), isVideo: offer.isVideo, direction: 'incoming', peerJid: offer.jid, safetyTimer: null };
            callMeta.set(call.callId, meta);
            track(augmentCall(call, offer.jid, log, onCallEnded));
            armSafetyTimer(call, meta);
            maybeAutoRecord(call, meta);
            recordHistory({ callId: call.callId, direction: 'incoming', peerJid: offer.jid, isVideo: offer.isVideo, status: 'answered', durationSec: 0, endReason: 'manual-accept' });
            log(`offer accepted with media: ${offer.callId} from ${offer.jid}${offer.isVideo ? ' [video]' : ''}`);
            return call;
        },

        // Reject a ringing offer (the .reject plugin path).
        async rejectOffer(callId) {
            const offer = callId
                ? adapter.incoming.find((o) => o.callId === callId || o.callId.startsWith(callId))
                : adapter.incoming[adapter.incoming.length - 1];
            if (!offer) throw new Error('No ringing call found.');
            await voip.reject(offer.callId);
            recordHistory({ callId: offer.callId, direction: 'incoming', peerJid: offer.jid, isVideo: offer.isVideo, status: 'rejected', durationSec: 0, endReason: 'manual' });
            return true;
        },

        // Swap real media into an already-answered incoming call (the
        // old playIncoming() contract). Uses the Dnuz coordinator's media
        // loaders directly: for video, loadVideo + loadAudio + start the
        // video mid-call; for audio, loadAudio only. `file` may be a
        // single local path/URL or an array (only the FIRST item is
        // loaded — the screener plays prompts one at a time). Returns
        // false when the call already ended or the coordinator is
        // unavailable.
        async playIncoming(call, file, isVideo = false) {
            if (!call || call._ended) return false;
            const first = Array.isArray(file) ? file[0] : file;
            if (!first) return false;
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
            if (!coordinator) return false;
            let local;
            try {
                local = await resolveMediaFile(first, isVideo ? 'video' : 'audio');
            } catch (e) {
                log(`playIncoming: media resolve failed (${callId}):`, e?.message || e);
                return false;
            }
            try {
                if (isVideo) {
                    await coordinator.loadVideo(callId, local);
                    await coordinator.loadAudio(callId, local);
                    await coordinator.startVideoMidCall(callId);
                } else {
                    await coordinator.loadAudio(callId, local);
                }
                log(`incoming call media playing: ${callId} (${isVideo ? 'video' : 'audio'})`);
                return true;
            } catch (e) {
                log(`playIncoming failed (${callId}):`, e?.message || e);
                return false;
            }
        },

        // Load/swap audio into a live call (.play-audio plugin path).
        async playAudio(callId, source) {
            const call = [...live].find((c) => c.callId === callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            const local = await resolveMediaFile(source, 'audio');
            await voip.loadAudio(call.callId, local);
            return true;
        },

        // Load/swap video into a live call (.play-video plugin path).
        async playVideo(callId, source) {
            const call = [...live].find((c) => c.callId === callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            const local = await resolveMediaFile(source, 'video');
            await voip.loadVideo(call.callId, local);
            await voip.loadAudio(call.callId, local);
            await voip.coordinator.startVideoMidCall(call.callId);
            return true;
        },

        // Preload + verify a default media URL (.set-audio/.set-video).
        async preloadMedia(source, kind) {
            const local = await resolveMediaFile(source, kind);
            return local;
        },

        // Register a locally-held media buffer under a URL (.link upload).
        // Batch 11: .link already holds the exact bytes it just uploaded to
        // file.dnuz.top; persisting them here (same filename scheme as
        // resolveMediaFile, same fileCache key) means preloadMedia and
        // dial-time playback find the file locally and never re-download
        // it — so a bot-minted URL works even when the host 403s the
        // runner's download. The file genuinely exists locally (the same
        // bytes that were uploaded); nothing is faked. Best-effort: returns
        // the local path, or null when the buffer/kind is unusable.
        registerCachedMedia(source, buffer, kind) {
            try {
                if (!isUrl(source) || !buffer?.length) return null;
                if (kind !== 'audio' && kind !== 'video') return null;
                fs.mkdirSync(TMP_DIR, { recursive: true });
                const ext = path.extname(new URL(source).pathname) || (kind === 'video' ? '.mp4' : '.audio');
                const hash = Buffer.from(source).toString('hex').slice(-16);
                const file = path.resolve(TMP_DIR, `voip_media_${hash}${ext}`);
                fs.writeFileSync(file, buffer);
                fileCache.set(source, file);
                return file;
            } catch {
                return null;
            }
        },

        async hangup(callId) {
            if (!callId) {
                await Promise.allSettled([...live].map((call) => { try { return call.hangup?.(); } catch { return null; } }));
                return true;
            }
            const call = [...live].find((c) => c.callId === callId || c.id === callId);
            if (call) {
                await call.hangup();
                return true;
            }
            // Ringing incoming offer the adapter never tracked as live.
            try {
                await voip.hangup(callId);
                return true;
            } catch {
                return false;
            }
        },

        async reject(callId, from) {
            // Dnuz sockets expose sock.rejectCall(callId, callFrom).
            // Fall back to the Voip coordinator reject.
            if (typeof sock.rejectCall === 'function' && callId && from) {
                try {
                    await sock.rejectCall(callId, from);
                    recordHistory({ callId, direction: 'incoming', peerJid: from, isVideo: false, status: 'rejected', durationSec: 0, endReason: 'manual' });
                    return true;
                } catch (e) {
                    log(`sock.rejectCall failed (${callId}):`, e?.message || e);
                }
            }
            if (callId) {
                try {
                    await voip.rejectCall(callId);
                    recordHistory({ callId, direction: 'incoming', peerJid: from || null, isVideo: false, status: 'rejected', durationSec: 0, endReason: 'manual' });
                    return true;
                } catch (e) {
                    log(`voip.rejectCall failed (${callId}):`, e?.message || e);
                }
            }
            return adapter.hangup(callId);
        },

        // Mute the bot's mic on a live call.
        async mute(callId, value = true) {
            const call = [...live].find((c) => c.callId === callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            try {
                await call.mute(value);
                return true;
            } catch (e) {
                log(`mute failed (${call.callId}):`, e?.message || e);
                return false;
            }
        },

        // Silence media playback (mute mic + stop the video track;
        // un-silencing resumes both). Returns the new silenced state.
        async silent(callId, value) {
            const call = [...live].find((c) => c.callId === callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            try {
                return await call.silent(value);
            } catch (e) {
                log(`silent failed (${call.callId}):`, e?.message || e);
                return false;
            }
        },

        // Upgrade an audio call to video (asks the peer; the peer must accept).
        async upgradeToVideo(callId) {
            const call = [...live].find((c) => c.callId === callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            // Already a video call (dialled/accepted as video) — nothing to upgrade.
            if (callMeta.get(call.callId)?.isVideo) return true;
            try {
                await call.upgradeToVideo();
                const meta = callMeta.get(call.callId);
                if (meta) meta.isVideo = true;
                return true;
            } catch (e) {
                log(`upgradeToVideo failed (${call.callId}):`, e?.message || e);
                return false;
            }
        },

        // Send an emoji reaction on a live call.
        async react(callId, emoji = '👍') {
            const call = [...live].find((c) => c.callId === callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            try {
                const res = call.react(emoji);
                return res !== false;
            } catch (e) {
                log(`react failed (${call.callId}):`, e?.message || e);
                return false;
            }
        },

        async raiseHand(callId, value = true) {
            const call = [...live].find((c) => c.callId === callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            try {
                await call.raiseHand(value);
                return true;
            } catch (e) {
                log(`raiseHand failed (${call.callId}):`, e?.message || e);
                return false;
            }
        },

        async shareScreen(callId, value = true) {
            const call = [...live].find((c) => c.callId === callId) || adapter.activeCall();
            if (!call || call._ended) return false;
            try {
                await call.shareScreen(value);
                return true;
            } catch (e) {
                log(`shareScreen failed (${call.callId}):`, e?.message || e);
                return false;
            }
        },

        // --- recording ---------------------------------------------------
        startRecording(callId, opts = {}) {
            const call = [...live].find((c) => c.callId === callId) || adapter.activeCall();
            if (!call || call._ended) throw new Error('No active call to record.');
            const meta = callMeta.get(call.callId) || {};
            const targetJid = opts.targetJid || getRecordingTargetJid(meta.peerJid || call.target);
            return startRecording(call, {
                isVideo: opts.isVideo ?? !!meta.isVideo,
                direction: opts.direction || meta.direction || 'outgoing',
                peerJid: opts.peerJid || meta.peerJid || call.target,
                targetJid,
                sock,
                dir: opts.dir || RECORDINGS_DIR,
                ffmpegPath: ffmpegPath || process.env.FFMPEG_PATH || 'ffmpeg',
                footer: opts.footer || '',
            });
        },

        stopRecording(callId) {
            return stopRecording(callId);
        },

        async stopAndSendRecording(callId, opts = {}) {
            // No targetJid override here: the recorder sends to the
            // target the recording was started with (manual .record →
            // command chat; auto-record → owner DM / chat per setting).
            return stopAndSendRecording(callId, {
                sock,
                targetJid: opts.targetJid || undefined,
                footer: opts.footer || '',
            });
        },

        isRecording(callId) {
            return isRecording(callId);
        },

        getActiveRecordingIds() {
            return getActiveRecordingIds();
        },

        listRecordings(dir = RECORDINGS_DIR, limit = 10) {
            return listRecordings(dir, limit);
        },

        // --- call links ----------------------------------------------------
        async createCallLink(media = 'audio') {
            if (typeof sock.createCallLink !== 'function') {
                throw new Error('This Baileys build has no createCallLink.');
            }
            const type = String(media).toLowerCase() === 'video' ? 'video' : 'audio';
            const token = await sock.createCallLink(type);
            return { token, media: type, url: `https://call.whatsapp.com/${type === 'video' ? 'video' : 'voice'}/${token}` };
        },

        // --- incoming-offer listening ---------------------------------------
        // index.js registers its handler here; the adapter's wrapper above
        // (blocklist + mode filter) runs first and only forwards allowed
        // offers. Returns an unsubscribe function.
        onIncoming(listener) {
            if (typeof listener !== 'function') return () => {};
            ensureIncomingSubscription();
            incomingListeners.add(listener);
            return () => { incomingListeners.delete(listener); };
        },

        on(event, listener) {
            return voip.on(event, listener);
        },

        off(event, listener) {
            return voip.off(event, listener);
        },

        // Inbound audio for a live call: a Readable of PCM s16le mono
        // 16 kHz (the screener's recorder source), fed by the call's
        // 'inbound_audio' events. Dnuz emits Float32Array chunks — they
        // are converted to s16le with the library's own float32ToPcm16;
        // s16le Buffers pass through unchanged. `call` may be a
        // PendingCall (its _real is used once the accept resolves).
        inboundStream(call, jid) {
            const real = call?._real || call;
            if (!real || typeof real.on !== 'function') return null;
            const stream = new Readable({ read() {} });
            const onAudio = (pcm) => {
                if (call._ended || real._ended) return;
                if (!pcm || !pcm.length) return;
                try {
                    let buf;
                    if (Buffer.isBuffer(pcm)) buf = pcm;
                    else if (pcm instanceof Int16Array) buf = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
                    else buf = float32ToPcm16(pcm);
                    if (buf?.length) stream.push(buf);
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
        // creates a new socket, and each socket gets its own Voip.
        async end() {
            for (const meta of callMeta.values()) {
                if (meta?.safetyTimer) clearTimeout(meta.safetyTimer);
            }
            callMeta.clear();
            historyRing.length = 0;
            incomingListeners.clear();
            try { await voip.end(); } catch {}
            try { controller.stop(); } catch {}
            live.clear();
            if (CURRENT_ADAPTER === adapter) CURRENT_ADAPTER = null;
        },
    };

    CURRENT_ADAPTER = adapter;
    return adapter;
}

export { MAX_AUDIO_BYTES, MAX_VIDEO_BYTES };
