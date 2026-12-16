// Zero MD - isolated multi-session process supervisor
// Supports SESSION_ID as slot 1 and SESSION_ID_1 ... SESSION_ID_10 as slots 2 ... 11.

import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';

const MAX_SESSIONS = Math.max(1, Math.min(11, Number(process.env.MAX_SESSIONS || 11)));
const baseNumber = process.env.BOT_NUMBER || process.env.OWNER_NUMBER || '94707085822';
if (!baseNumber) { console.error('❌ BOT_NUMBER (or OWNER_NUMBER) is not set. Set it as a GitHub Secret if you want to override the default.'); process.exit(1); }
const baseKey = process.env.SESSION_KEY || 'god-voip-md';
const sessions = [];
const seenSessionFingerprints = new Map();

// Explicit slot mapping:
// SESSION_ID is slot 1; SESSION_ID_1 is slot 2; SESSION_ID_2 is slot 3, etc.
// BOT_NUMBER follows the same slot numbering (BOT_NUMBER_2 for SESSION_ID_1).
const SLOT_DEFS = Array.from({ length: 11 }, (_, k) => {
    const index = k + 1;
    return {
        index,
        sessionEnv: index === 1 ? 'SESSION_ID' : `SESSION_ID_${index - 1}`,
        numberEnv: index === 1 ? 'BOT_NUMBER' : `BOT_NUMBER_${index}`,
    };
});
for (const slot of SLOT_DEFS.slice(0, MAX_SESSIONS)) {
    const i = slot.index;
    const raw = process.env[slot.sessionEnv] || '';
    if (!String(raw || '').trim()) continue;
    const normalized = String(raw).normalize('NFKC').trim();
    const fingerprint = crypto.createHash('sha256').update(normalized).digest('hex');
    if (seenSessionFingerprints.has(fingerprint)) {
        const dupSlot = seenSessionFingerprints.get(fingerprint);
        console.error(`❌ [Session ${i}] Duplicate session export detected (same as ${dupSlot === 1 ? 'SESSION_ID' : 'SESSION_ID_' + (dupSlot - 1)}). Each slot must contain a different WhatsApp account's own session export; duplicate credentials can cause decrypt/connection conflicts.`);
        continue;
    }
    seenSessionFingerprints.set(fingerprint, i);
    sessions.push({
        index: i,
        raw: normalized,
        number: process.env[slot.numberEnv] || baseNumber,
    });
}

if (!sessions.length) {
    console.error('❌ No session configured. Add SESSION_ID (and optionally SESSION_ID_1, SESSION_ID_2, etc.) GitHub Secrets.');
    process.exit(1);
}

console.log(`╭─「 Zero MD MULTI-SESSION 」─
│ Configured sessions: ${sessions.length}/${MAX_SESSIONS}
│ Session slots: ${sessions.map(s => s.index).join(', ')}
│ Process isolation: enabled
╰───────────────────────────────`);

const children = new Map();
const status = new Map(sessions.map(s => [s.index, 'starting']));
const restartCounts = new Map(sessions.map(s => [s.index, 0]));
const terminalReason = new Map();
const connectedAccounts = new Map();
const startedAt = new Map();
const lastHeartbeat = new Map();
// B2: per-session timestamps of exits with uptime <60s (pruned to 10 min).
// 5 fast crashes in 10 min = crash loop → terminal, restart disabled.
const crashHistory = new Map();
// B4: last time each worker logged a CMD_SEEN line (a command it actually
// received). Shown in reportStatus() as per-session command ages.
const lastCommandAt = new Map();
// `pluginCount` is captured from the first worker's "Plugins loaded"
// line (that per-session line is suppressed) and shown in the single
// status summary instead.
let pluginCount = 0;
const workerWatchdog = setInterval(() => {
    const now = Date.now();
    for (const [index, child] of children) {
        const last = lastHeartbeat.get(index) || startedAt.get(index) || now;
        if (now - last > 150000 && child.exitCode === null && child.signalCode === null) {
            logSession(index, '🚨 Worker heartbeat missing for 150s; killing hung worker so it can restart.');
            child.kill('SIGKILL');
            lastHeartbeat.set(index, now);
        }
    }
}, 30000);
workerWatchdog.unref();
let shuttingDown = false;

function logSession(index, message) {
    console.log(`[Session ${index}] ${message}`);
}

function launch(session) {
    if (shuttingDown || children.has(session.index) || terminalReason.has(session.index)) return;
    const dir = path.resolve('sessions', `session-${session.index}`);
    const tmpDir = path.resolve('runtime', `session-${session.index}`, 'tmp');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });

    const allSessionNumbers = [...new Set(sessions.map(item => String(item.number || '').replace(/[^0-9]/g, '')).filter(Boolean))];
    const configuredOwners = String(process.env.OWNER_NUMBERS || process.env.OWNER_NUMBER || '')
        .split(/[ ,;]+/).map(value => value.replace(/[^0-9]/g, '')).filter(Boolean);
    const ownerNumbers = [...new Set([...allSessionNumbers, ...configuredOwners])].join(',');
    const env = {
        ...process.env,
        SESSION_ID: session.raw,
        SESSION_KEY: `${baseKey}-${session.index}`,
        SESSION_DIR: dir,
        TMP_DIR: tmpDir,
        BOT_NUMBER: session.number,
        OWNER_NUMBERS: ownerNumbers,
        SESSION_INDEX: String(session.index),
        DISABLE_SERVER: session.index === sessions[0].index ? 'false' : 'true',
    };

    logSession(session.index, 'Starting worker...');
    const child = spawn(process.execPath, ['index.js'], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    children.set(session.index, child);

    // The worker must identify its linked WhatsApp account before makeWASocket().
    // Reserve identities here so two different session exports for one account
    // can never connect simultaneously and invalidate each other.
    child.on('message', message => {
        if (message?.type !== 'session-preflight') return;
        const fingerprint = String(message.fingerprint || '').toLowerCase();
        if (!/^[a-f0-9]{16}$/.test(fingerprint)) {
            child.send?.({ type: 'session-preflight-result', allowed: false });
            return;
        }
        const existing = connectedAccounts.get(fingerprint);
        if (existing && existing !== session.index) {
            authBlocked = true;
            authReason = 'Duplicate WhatsApp account is already reserved by Session ' + existing;
            status.set(session.index, 'logged_out');
            logSession(session.index, '⛔ Duplicate account identity detected before socket startup; this session will not connect.');
            child.send?.({ type: 'session-preflight-result', allowed: false, reason: authReason });
            return;
        }
        connectedAccounts.set(fingerprint, session.index);
        child.send?.({ type: 'session-preflight-result', allowed: true });
    });
    startedAt.set(session.index, Date.now());
    lastHeartbeat.set(session.index, Date.now());
    status.set(session.index, 'starting');

    let stdoutBuffer = '';
    let stderrBuffer = '';
    let authBlocked = false;
    let authReason = '';
    const consume = (chunk, isError = false) => {
        const key = isError ? 'stderr' : 'stdout';
        let buffer = key === 'stderr' ? stderrBuffer + chunk.toString() : stdoutBuffer + chunk.toString();
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        if (key === 'stderr') stderrBuffer = buffer;
        else stdoutBuffer = buffer;
        for (const line of lines) {
            if (!line.trim()) continue;
            // "Blocking on the main thread" is a harmless Emscripten
            // warning from a native layer (left over from the old wrtc
            // relay) — not an error, just log noise.
            if (/Blocking on the main thread is very dangerous/i.test(line)) continue;
            // "Plugins loaded: N (...)" is printed by EVERY worker — one
            // line per session. Capture the count once for the single
            // status summary and do not print the per-session line.
            const pluginMatch = line.match(/Plugins loaded:\s*(\d+)/);
            if (pluginMatch) {
                const n = Number(pluginMatch[1]);
                if (n > 0) pluginCount = n;
                continue;
            }
            if (line.includes('BOT_HEARTBEAT')) {
                lastHeartbeat.set(session.index, Date.now());
                continue;
            }
            // B4: real command-level liveness signal from the worker
            // (index.js logs CMD_SEEN per prefixed command / numeric reply).
            if (/CMD_SEEN/.test(line)) lastCommandAt.set(session.index, Date.now());
            if (/AUTH_CONFLICT|Logged out|loggedOut|statusCode.?401|configured session is invalid|No usable auth session found|registered=false/i.test(line)) {
                authBlocked = true;
                authReason = /AUTH_CONFLICT/i.test(line)
                    ? 'WhatsApp stream conflict; credentials preserved and worker paused'
                    : (/Logged out|loggedOut|statusCode.?401/i.test(line) ? 'WhatsApp logged this device out' : 'Session credentials are invalid or unavailable');
                status.set(session.index, 'logged_out');
            }
            // A different SESSION_ID export can still belong to the same WhatsApp
            // account. Never let two isolated workers fight over one linked account.
            const fingerprintMatch = line.match(/BOT_ACCOUNT_FINGERPRINT=([a-f0-9]{16})/i);
            if (fingerprintMatch) {
                const fingerprint = fingerprintMatch[1].toLowerCase();
                const existing = connectedAccounts.get(fingerprint);
                if (existing && existing !== session.index) {
                    authBlocked = true;
                    authReason = 'Duplicate WhatsApp account is already active in Session ' + existing;
                    status.set(session.index, 'logged_out');
                    logSession(session.index, '⛔ Duplicate WhatsApp account detected; stopping this worker to prevent socket conflicts. Keep this account configured in only one SESSION_ID slot.');
                    child.kill('SIGTERM');
                    return;
                }
                connectedAccounts.set(fingerprint, session.index);
            }
            if (line.includes('BOT_STATE=whatsapp_connected')) status.set(session.index, 'connected');
            else if (line.includes('BOT_STATE=online')) status.set(session.index, 'online');
            else if (line.includes('BOT_STATE=reconnecting')) status.set(session.index, 'reconnecting');
            else if (/\bConnected:/i.test(line)) status.set(session.index, 'connected');
            else if (/VoIP listening/i.test(line)) status.set(session.index, 'online');
            if (/connection.*close|logged out|invalid.*session|No usable auth/i.test(line)) {
                if (status.get(session.index) !== 'online') status.set(session.index, 'reconnecting');
            }
            (isError ? console.error : console.log)(`[Session ${session.index}] ${line}`);
        }
    };

    child.stdout.on('data', chunk => consume(chunk, false));
    child.stderr.on('data', chunk => consume(chunk, true));
    child.on('error', error => logSession(session.index, `Worker process error: ${error.message}`));
    child.on('exit', (code, signal) => {
        children.delete(session.index);
        lastHeartbeat.delete(session.index);
        // B4: a restarted worker shows `never` until its first command.
        lastCommandAt.delete(session.index);
        // B2: the exiting worker's account reservation is stale — prune it
        // so a later worker for the same account is not phantom-blocked.
        for (const [fp, idx] of connectedAccounts) {
            if (idx === session.index) connectedAccounts.delete(fp);
        }
        status.set(session.index, 'stopped');
        if (shuttingDown) return;
        // Exit code 78 is emitted directly by index.js for terminal WhatsApp
        // authentication failures. This is more reliable than parsing child logs,
        // which can be split across stdout chunks or lost during process shutdown.
        if (authBlocked || code === 78) {
            if (!authReason) authReason = 'WhatsApp rejected/revoked this linked session (terminal authentication failure)';
            status.set(session.index, 'logged_out');
            terminalReason.set(session.index, authReason);
            logSession(session.index, '⛔ Restart disabled: ' + authReason + '. Stop any other runner using this WhatsApp account, then manually restart this workflow. Do not relink unless WhatsApp explicitly shows the device was logged out.');
            reportStatus();
            checkAllTerminal();
            return;
        }
        const uptime = Date.now() - (startedAt.get(session.index) || Date.now());
        // B2: lifetime fast-crash cap — 5 exits with uptime <60s inside
        // 10 min = crash loop; mark terminal so it stops instead of
        // restart-looping forever. (A long network outage is NOT capped:
        // the worker stays in-process reconnecting, which is correct.)
        if (uptime < 60000) {
            const now = Date.now();
            const fresh = (crashHistory.get(session.index) || []).filter(t => now - t < 600000);
            fresh.push(now);
            crashHistory.set(session.index, fresh);
            if (fresh.length >= 5) {
                const reason = 'Crashed 5 times in 10 min (uptime <60s each) — crash loop, restart disabled';
                terminalReason.set(session.index, reason);
                status.set(session.index, 'logged_out');
                logSession(session.index, '⛔ ' + reason);
                reportStatus();
                checkAllTerminal();
                return;
            }
        }
        const previous = restartCounts.get(session.index) || 0;
        const count = uptime >= 300000 ? 1 : previous + 1;
        restartCounts.set(session.index, count);
        const delay = Math.min(60000, 5000 * (2 ** Math.min(count - 1, 4)));
        logSession(session.index, `Worker exited (code=${code}, signal=${signal || 'none'}); restart #${count} in ${Math.ceil(delay / 1000)}s`);
        setTimeout(() => launch(session), delay);
    });
}

let lastReportedSummary = '';
// Shared by the auth-blocked path and the B2 crash-cap path: when every
// configured session is terminal, stop the supervisor instead of idling.
function checkAllTerminal() {
    if (terminalReason.size >= sessions.length) {
        console.error('⛔ All configured sessions are terminal (blocked by authentication/stream conflicts or crash loops). Exiting with code 78 so the workflow does not restart-loop.');
        clearInterval(statusTimer);
        clearInterval(workerWatchdog);
        process.exit(78);
    }
}
function reportStatus() {
    const counts = { starting: 0, connected: 0, online: 0, reconnecting: 0, stopped: 0, logged_out: 0 };
    for (const value of status.values()) counts[value] = (counts[value] || 0) + 1;
    // A worker reaches `online` only after WhatsApp's `Connected` event and
    // successful VoIP initialization. Count it in BOTH cumulative readiness
    // totals; the old mutually-exclusive counter incorrectly showed 0 connected.
    const whatsappConnected = counts.connected + counts.online;
    // B4: per-session command ages (seconds since the worker last logged
    // CMD_SEEN, or `never` if no command seen since launch/restart).
    const now = Date.now();
    const lastCmd = sessions.map(s => {
        const at = lastCommandAt.get(s.index);
        return `S${s.index}:${at ? Math.floor((now - at) / 1000) + 's' : 'never'}`;
    }).join(' ');
    const summary = `📊 Sessions: ${sessions.length} configured | ${counts.online} VoIP-ready | ${whatsappConnected} WhatsApp-connected | ${counts.reconnecting} reconnecting | ${counts.starting} starting | ${counts.logged_out} logged-out/invalid | ${counts.stopped} stopped${pluginCount ? ` | ${pluginCount} plugins` : ''} | last cmd: ${lastCmd}`;
    if (summary !== lastReportedSummary) {
        console.log(summary);
        lastReportedSummary = summary;
    }
}
const statusTimer = setInterval(reportStatus, 60000);
statusTimer.unref();

function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(statusTimer);
    clearInterval(workerWatchdog);
    console.log(`🛑 Multi-session manager received ${signal}; stopping all workers...`);
    for (const child of children.values()) child.kill(signal);
    setTimeout(() => process.exit(0), 8000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

for (const session of sessions) launch(session);
reportStatus();

