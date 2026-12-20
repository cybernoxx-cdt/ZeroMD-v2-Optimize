// Live-call controls on the Dnuz engine — ported from the WA VoIP Bot
// base (v0.0.2). Owner only. V2's inline .call-mute/.call-silence/
// .call-react/.call-video (index.js) already cover those four short
// controls on the active call; these commands cover the rest of the
// base's control surface, acting on a call ID when given, else the
// latest active / ringing call:
//   .calls — list active & ringing calls
//   .accept/.answer [id] — answer a ringing call (with configured media)
//   .reject/.decline [id] — reject a ringing call
//   .hangup/.endcall [id|all] — hang up one call, the latest, or all
//   .mute [id] / .unmute [id] — toggle the mic
//   .silent [id] [on|off] — silence / resume call audio & video
//   .upgrade-video [id] — upgrade an active audio call to video
//   .share-screen [id] <on|off> — toggle screen-share signaling
//   .play-audio [id] <url> — load/swap audio into an active call
//   .play-video [id] <url> — load/swap video into an active call
//   .raise-hand [id] <on|off> — raise / lower hand
//   .react-call [id] <emoji> — send an in-call emoji reaction
import { getVoipRuntime } from '../lib/dnuz-voip.js';

const FOOTER = '> ▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱';
const isUrl = (s) => /^https?:\/\/\S+$/i.test(String(s || '').trim());
const shortId = (id) => String(id || '').slice(0, 10);

function needVoip(reply) {
    const adapter = getVoipRuntime();
    if (!adapter) {
        reply('⚠️ VoIP engine is still initializing. Try again in a moment.\n\n' + FOOTER);
        return null;
    }
    return adapter;
}

// Resolve a call ID from the args, else the latest active call's ID.
function resolveCallId(adapter, args) {
    const idArg = args.find((a) => !isUrl(a) && !['on', 'off'].includes(String(a).toLowerCase()));
    if (idArg) return idArg;
    const active = adapter.getActiveCalls();
    return active.length ? active[active.length - 1].callId : null;
}

function onOffArg(args, fallbackIndex = 1) {
    const v = String(args[fallbackIndex] || args[0] || '').toLowerCase();
    if (v === 'on') return true;
    if (v === 'off') return false;
    return null;
}

const calls = {
    name: 'calls',
    aliases: ['active-calls'],
    category: 'call',
    desc: 'List active & ringing calls (owner only)',
    ownerOnly: true,
    reactEmojis: ['📞', '📡'],
    async run(ctx) {
        const { reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const active = adapter.getActiveCalls();
        const ringing = adapter.getRinging();
        const activeLines = active.length
            ? active.map((c) => `\`${shortId(c.callId)}\` | ${c.isVideo ? '🎥' : '🎙️'} \`${String(c.peerJid || '').split('@')[0]}\` (${c.durationSec}s)${c.isRecording ? ' [REC]' : ''}${c.isSilenced ? ' [SILENT]' : ''}`)
            : ['No active calls'];
        const ringLines = ringing.length
            ? ringing.map((o) => `\`${shortId(o.callId)}\` | ${o.isVideo ? '🎥' : '🎙️'} \`${String(o.jid || '').split('@')[0]}\` | ringing`)
            : ['No ringing calls'];
        return reply(
            `📞 *Live Calls*\n\n*Active (${active.length})*\n${activeLines.join('\n')}\n\n*Ringing (${ringing.length})*\n${ringLines.join('\n')}\n\n${FOOTER}`
        );
    },
};

const accept = {
    name: 'accept',
    aliases: ['answer'],
    category: 'call',
    desc: 'Answer a ringing call (owner only)',
    ownerOnly: true,
    reactEmojis: ['✅', '📞'],
    async run(ctx) {
        const { args = [], reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        try {
            const call = await adapter.acceptOffer(args[0]);
            return reply(`✅ Accepted ${call ? 'call' : ''} \`${shortId(call?.callId)}\``);
        } catch (e) {
            return reply(`❌ Accept error: ${e.message}\n\n${FOOTER}`);
        }
    },
};

const reject = {
    name: 'reject',
    aliases: ['decline'],
    category: 'call',
    desc: 'Reject a ringing call (owner only)',
    ownerOnly: true,
    reactEmojis: ['🚫', '📞'],
    async run(ctx) {
        const { args = [], reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        try {
            await adapter.rejectOffer(args[0]);
            return reply('🚫 Call rejected.');
        } catch (e) {
            return reply(`❌ Reject error: ${e.message}\n\n${FOOTER}`);
        }
    },
};

const hangup = {
    name: 'hangup',
    aliases: ['endcall'],
    category: 'call',
    desc: 'Hang up one call, the latest, or all calls (owner only)',
    ownerOnly: true,
    reactEmojis: ['📴', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        if (String(args[0] || '').toLowerCase() === 'all') {
            await adapter.hangup();
            return reply(`📴 Hung up all calls.\n\n${FOOTER}`);
        }
        const callId = resolveCallId(adapter, args);
        if (!callId) return reply(`ℹ️ No active call found.\n\n${FOOTER}`);
        const ok = await adapter.hangup(callId);
        return reply(ok ? `📴 Hung up call \`${shortId(callId)}\`` : `ℹ️ No active call found.\n\n${FOOTER}`);
    },
};

const mute = {
    name: 'mute',
    aliases: [],
    category: 'call',
    desc: 'Mute the mic on a live call (owner only)',
    ownerOnly: true,
    reactEmojis: ['🔇', '📞'],
    async run(ctx) {
        const { args = [], reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const callId = resolveCallId(adapter, args);
        if (!callId) return reply(`ℹ️ No active call found.\n\n${FOOTER}`);
        const ok = await adapter.mute(callId, true);
        return reply(ok ? `🔇 Muted call \`${shortId(callId)}\`` : `ℹ️ No active call found.\n\n${FOOTER}`);
    },
};

const unmute = {
    name: 'unmute',
    aliases: [],
    category: 'call',
    desc: 'Unmute the mic on a live call (owner only)',
    ownerOnly: true,
    reactEmojis: ['🔊', '📞'],
    async run(ctx) {
        const { args = [], reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const callId = resolveCallId(adapter, args);
        if (!callId) return reply(`ℹ️ No active call found.\n\n${FOOTER}`);
        const ok = await adapter.mute(callId, false);
        return reply(ok ? `🔊 Unmuted call \`${shortId(callId)}\`` : `ℹ️ No active call found.\n\n${FOOTER}`);
    },
};

const silent = {
    name: 'silent',
    aliases: [],
    category: 'call',
    desc: 'Silence or resume call audio & video (owner only)',
    ownerOnly: true,
    reactEmojis: ['🔕', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const hasId = args[0] && !['on', 'off'].includes(String(args[0]).toLowerCase());
        const callId = hasId ? args[0] : resolveCallId(adapter, []);
        if (!callId) return reply(`ℹ️ No active call found.\n\n${FOOTER}`);
        const want = hasId ? onOffArg(args, 1) : onOffArg(args, 0);
        const result = await adapter.silent(callId, want === null ? undefined : want);
        if (result === false) return reply(`ℹ️ No active call found.\n\n${FOOTER}`);
        return reply(`${result ? '🔕 Silenced' : '🔊 Resumed'} call \`${shortId(callId)}\``);
    },
};

const upgradeVideo = {
    name: 'upgrade-video',
    aliases: [],
    category: 'call',
    desc: 'Upgrade an active audio call to video (owner only)',
    ownerOnly: true,
    reactEmojis: ['🎥', '📞'],
    async run(ctx) {
        const { args = [], reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const callId = resolveCallId(adapter, args);
        if (!callId) return reply(`ℹ️ No active call found.\n\n${FOOTER}`);
        const ok = await adapter.upgradeToVideo(callId);
        return reply(ok
            ? `🎥 Upgraded call \`${shortId(callId)}\` to video.`
            : `❌ Upgrade failed — the peer may have rejected it, or the call is already video.\n\n${FOOTER}`);
    },
};

const shareScreen = {
    name: 'share-screen',
    aliases: [],
    category: 'call',
    desc: 'Toggle screen-share signaling on a call (owner only)',
    ownerOnly: true,
    reactEmojis: ['🖥️', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const hasId = args[0] && !['on', 'off'].includes(String(args[0]).toLowerCase());
        const callId = hasId ? args[0] : resolveCallId(adapter, []);
        if (!callId) return reply(`ℹ️ No active call found.\n\n${FOOTER}`);
        const want = hasId ? onOffArg(args, 1) : onOffArg(args, 0);
        const on = want === null ? true : want;
        const ok = await adapter.shareScreen(callId, on);
        return reply(ok
            ? `🖥️ Screen share *${on ? 'ON' : 'OFF'}* on \`${shortId(callId)}\``
            : `ℹ️ No active call found.\n\n${FOOTER}`);
    },
};

const playAudio = {
    name: 'play-audio',
    aliases: [],
    category: 'call',
    desc: 'Load/swap audio into an active call (owner only)',
    ownerOnly: true,
    reactEmojis: ['▶️', '🎙️'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const url = args.find(isUrl);
        const callId = resolveCallId(adapter, args);
        if (!callId) return reply(`ℹ️ No active call found.\n\n${FOOTER}`);
        if (!url) return reply(`Usage: \`${prefix}play-audio [callId] <audioUrl>\``);
        await reply(`▶️ Loading & playing audio on \`${shortId(callId)}\`...`);
        try {
            await adapter.playAudio(callId, url);
        } catch (e) {
            return reply(`❌ Audio load failed: ${e.message}`);
        }
    },
};

const playVideo = {
    name: 'play-video',
    aliases: [],
    category: 'call',
    desc: 'Load/swap video into an active call (owner only)',
    ownerOnly: true,
    reactEmojis: ['▶️', '🎥'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const url = args.find(isUrl);
        const callId = resolveCallId(adapter, args);
        if (!callId) return reply(`ℹ️ No active call found.\n\n${FOOTER}`);
        if (!url) return reply(`Usage: \`${prefix}play-video [callId] <videoUrl>\``);
        await reply(`🎥 Loading & playing video on \`${shortId(callId)}\`...`);
        try {
            await adapter.playVideo(callId, url);
        } catch (e) {
            return reply(`❌ Video load failed: ${e.message}`);
        }
    },
};

const raiseHand = {
    name: 'raise-hand',
    aliases: [],
    category: 'call',
    desc: 'Raise or lower hand on a call (owner only)',
    ownerOnly: true,
    reactEmojis: ['✋', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const hasId = args[0] && !['on', 'off'].includes(String(args[0]).toLowerCase());
        const callId = hasId ? args[0] : resolveCallId(adapter, []);
        if (!callId) return reply(`ℹ️ No active call found.\n\n${FOOTER}`);
        const want = hasId ? onOffArg(args, 1) : onOffArg(args, 0);
        const on = want === null ? true : want;
        const ok = await adapter.raiseHand(callId, on);
        return reply(ok
            ? `✋ Hand ${on ? 'raised' : 'lowered'} on \`${shortId(callId)}\``
            : `ℹ️ No active call found.\n\n${FOOTER}`);
    },
};

const reactCall = {
    name: 'react-call',
    aliases: [],
    category: 'call',
    desc: 'Send an in-call emoji reaction (owner only)',
    ownerOnly: true,
    reactEmojis: ['👍', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const emoji = args[args.length - 1] && !/^[0-9a-f]{4,}$/i.test(args[args.length - 1]) ? args[args.length - 1] : null;
        const callId = emoji && args.length > 1 ? args[0] : resolveCallId(adapter, []);
        if (!callId) return reply(`ℹ️ No active call found.\n\n${FOOTER}`);
        if (!emoji) return reply(`Usage: \`${prefix}react-call [callId] <emoji>\``);
        const ok = await adapter.react(callId, String(emoji).slice(0, 8));
        return reply(ok
            ? `Sent reaction ${emoji} on \`${shortId(callId)}\``
            : '⚠️ Reaction not available until the call connects.');
    },
};

export default [calls, accept, reject, hangup, mute, unmute, silent, upgradeVideo, shareScreen, playAudio, playVideo, raiseHand, reactCall];
