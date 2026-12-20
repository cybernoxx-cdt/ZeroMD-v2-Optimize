// Call recording on the Dnuz engine — ported from the WA VoIP Bot base
// (v0.0.2). Owner only. Audio records to MP3 (16 kHz PCM), video to
// H.264 MP4 (+faststart). Recordings live under ./recordings and are
// sent to the owner DM by default, or to the same chat when .rec-to
// is set to chat. A manual .record sends to the chat the command ran
// in when stopped; auto-record follows the .rec-to setting.
//   .record/.rec [id] — start recording an active call
//   .stoprec/.rec-stop [id] — stop, finalize & send the recording
//   .autorec <on|off> — toggle automatic call recording
//   .rec-to <owner|chat> — where finished recordings are sent
//   .recs/.recordings [limit] — list saved recordings on disk
import { getVoipRuntime } from '../lib/dnuz-voip.js';

const FOOTER = '> ▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱';
const shortId = (id) => String(id || '').slice(0, 10);

function needVoip(reply) {
    const adapter = getVoipRuntime();
    if (!adapter) {
        reply('⚠️ VoIP engine is still initializing. Try again in a moment.\n\n' + FOOTER);
        return null;
    }
    return adapter;
}

function resolveCallId(adapter, args) {
    if (args[0]) return args[0];
    const active = adapter.getActiveCalls();
    return active.length ? active[active.length - 1].callId : null;
}

const record = {
    name: 'record',
    aliases: ['rec'],
    category: 'call',
    desc: 'Start recording an active call (owner only)',
    ownerOnly: true,
    reactEmojis: ['🔴', '🎙️'],
    async run(ctx) {
        const { args = [], jid, prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const callId = resolveCallId(adapter, args);
        if (!callId) return reply(`ℹ️ No active call found to record.\n\n${FOOTER}`);
        if (adapter.isRecording(callId)) {
            return reply(`🔴 Already recording \`${shortId(callId)}\`. Use \`${prefix}stoprec\` to stop & send.\n\n${FOOTER}`);
        }
        try {
            // Manual record sends to the chat the command ran in.
            adapter.startRecording(callId, { targetJid: jid });
        } catch (e) {
            return reply(`❌ Could not start recording: ${e.message}\n\n${FOOTER}`);
        }
        const meta = adapter.getActiveCalls().find((c) => c.callId === callId);
        return reply(`🔴 *Recording started* on \`${shortId(callId)}\` (${meta?.isVideo ? 'VIDEO+AUDIO' : 'AUDIO'})\n📤 Will send here when stopped or when the call ends.\n\n${FOOTER}`);
    },
};

const stoprec = {
    name: 'stoprec',
    aliases: ['rec-stop'],
    category: 'call',
    desc: 'Stop, finalize & send a call recording (owner only)',
    ownerOnly: true,
    reactEmojis: ['⏹️', '🎙️'],
    async run(ctx) {
        const { args = [], reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const callId = args[0]
            || adapter.getActiveRecordingIds().find((id) => !args[0] || id.startsWith(args[0]))
            || null;
        if (!callId || !adapter.isRecording(callId)) {
            return reply(`ℹ️ No active recording found.\n\n${FOOTER}`);
        }
        await reply(`⏳ Stopping & processing recording for \`${shortId(callId)}\`...`);
        try {
            const result = await adapter.stopAndSendRecording(callId, {});
            if (!result?.filePath) {
                return reply(`⚠️ ${result?.errorReason || 'No media captured (call was silent or too short).'}\n\n${FOOTER}`);
            }
            return reply(`✅ Recording sent (${String(result.kind || '').toUpperCase()}, ${(result.sizeBytes / 1024).toFixed(1)} KB).\n\n${FOOTER}`);
        } catch (e) {
            return reply(`❌ Stop recording failed: ${e.message}\n\n${FOOTER}`);
        }
    },
};

const autorec = {
    name: 'autorec',
    aliases: [],
    category: 'call',
    desc: 'Toggle automatic call recording (owner only)',
    ownerOnly: true,
    reactEmojis: ['🔴', '🎙️'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const sub = String(args[0] || '').toLowerCase();
        if (!['on', 'off'].includes(sub)) {
            const settings = adapter.getSettings();
            return reply(
                `🎙️ *Auto Call Recording*\n\n` +
                `Status: ${settings.autoRecord ? '🔴 ON' : 'OFF'}\n` +
                `Send To: *${settings.recordSendTo}*\n` +
                `Active Recordings: ${adapter.getActiveRecordingIds().length}\n\n` +
                `Usage: \`${prefix}autorec <on|off>\`\n\n${FOOTER}`
            );
        }
        const settings = adapter.configure({ autoRecord: sub === 'on' });
        return reply(`🎙️ Auto call recording: *${settings.autoRecord ? 'ON' : 'OFF'}*\n📤 Finished recordings will be sent to: *${settings.recordSendTo}*\n\n${FOOTER}`);
    },
};

const recTo = {
    name: 'rec-to',
    aliases: [],
    category: 'call',
    desc: 'Set where finished recordings are sent (owner only)',
    ownerOnly: true,
    reactEmojis: ['📤', '🎙️'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const target = String(args[0] || '').toLowerCase();
        if (!['owner', 'chat'].includes(target)) {
            const settings = adapter.getSettings();
            return reply(`Usage: \`${prefix}rec-to <owner|chat>\`\nCurrent: *${settings.recordSendTo}*\n\n${FOOTER}`);
        }
        adapter.configure({ recordSendTo: target });
        return reply(`📤 Call recordings will be sent to: *${target === 'owner' ? 'Owner DM' : 'Same Chat'}*\n\n${FOOTER}`);
    },
};

const recs = {
    name: 'recs',
    aliases: ['recordings'],
    category: 'call',
    desc: 'List saved call recordings (owner only)',
    ownerOnly: true,
    reactEmojis: ['🎙️', '📁'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const limit = Math.max(1, Math.min(20, Number(args[0]) || 8));
        const files = adapter.listRecordings('./recordings', limit);
        if (!files.length) {
            return reply(`_No saved call recordings yet._\n\nUse \`${prefix}autorec on\` or \`${prefix}record\` during a call.\n\n${FOOTER}`);
        }
        const lines = files.map((f, i) => {
            const kind = f.name.endsWith('.mp4') ? '🎥' : '🎙️';
            return `${i + 1}. ${kind} ${f.name} (${(f.sizeBytes / 1024).toFixed(1)} KB)`;
        });
        return reply(`🎙️ *Saved Recordings (${files.length})*\n\n${lines.join('\n')}\n\n${FOOTER}`);
    },
};

export default [record, stoprec, autorec, recTo, recs];
