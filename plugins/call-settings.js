// VoIP settings, media, blocklist, stats & help — ported from the WA
// VoIP Bot base (v0.0.2). Owner only.
//
// NOTE on collisions with V2's inline commands (index.js keeps those):
//   .call [on|off] and bare .call — INLINE (auto-answer master switch,
//     setCallOn + STATUS_TEXT). There is no .call plugin here.
//   .call-menu / .callmenu — INLINE (V2 main menu). The VoIP menu lives
//     under .callhelp instead.
//   .c-ping — INLINE (ping). No plugin here.
//   .vcall / .acall — INLINE (handleDial). The base's .videocall /
//     .vidcall / .vc / .voicecall aliases are the same commands; use
//     .vcall / .acall.
//   .call-mute / .call-silence / .call-react / .call-video — INLINE.
//     The short .mute / .silent / .upgrade-video forms live in
//     plugins/call-controls.js.
// Auto-answer itself stays index.js-owned (CALL_ON + answerIncoming);
// the mode/delay/blocklist settings below are enforced by the adapter's
// incoming-offer wrapper before an offer ever reaches index.js.
// Settings persist in MongoDB collection zeromd_voip_settings; call
// history in zeromd_voip_calllogs.
import { getVoipRuntime } from '../lib/dnuz-voip.js';

const FOOTER = '> ▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱';
const clean = (n) => String(n || '').replace(/[^0-9]/g, '');
const isUrl = (s) => /^https?:\/\/\S+$/i.test(String(s || '').trim());
const VALID_MODES = ['both', 'audio', 'video', 'reject', 'ignore'];
const VALID_RES = ['240p', '360p', '480p', '720p', '1080p'];

function needVoip(reply) {
    const adapter = getVoipRuntime();
    if (!adapter) {
        reply('⚠️ VoIP engine is still initializing. Try again in a moment.\n\n' + FOOTER);
        return null;
    }
    return adapter;
}

function resolveTargetJid(ctx, arg) {
    const { m, jid } = ctx;
    if (arg) {
        if (String(arg).includes('@')) return String(arg).trim();
        const num = clean(arg);
        if (num.length >= 6) return `${num}@s.whatsapp.net`;
    }
    // Batch 10: m itself may be absent (a caller without a message) — the
    // old `m.message?.` threw TypeError on undefined m instead of falling
    // through to the usage reply.
    const ctxInfo = m?.message?.extendedTextMessage?.contextInfo;
    if (ctxInfo?.mentionedJid?.[0]) return String(ctxInfo.mentionedJid[0]);
    if (ctxInfo?.participant) return String(ctxInfo.participant);
    if (jid && !jid.endsWith('@g.us')) return jid;
    return null;
}

const callStatus = {
    name: 'call-status',
    aliases: [],
    category: 'call',
    desc: 'Show VoIP / auto-answer status (owner only)',
    ownerOnly: true,
    reactEmojis: ['📞', '📊'],
    async run(ctx) {
        const { reply, isOwner, state } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const s = adapter.getSettings();
        const active = adapter.getActiveCalls().length;
        const ringing = adapter.getRinging().length;
        return reply(
            `📞 *Call Status*\n\n` +
            `Auto Call: ${state?.callOn ? '🟢 ON' : '🔴 OFF'}\n` +
            `Mode: *${s.callMode}* | Res: *${s.resolution}*\n` +
            `Loop Media: *${s.loopMedia ? 'ON' : 'OFF'}*\n` +
            `Answer Delay: *${s.answerDelaySec}s*\n` +
            `Auto Record: *${s.autoRecord ? 'ON' : 'OFF'}* (${s.recordSendTo})\n` +
            `Active: ${active} | Ringing: ${ringing}\n` +
            `Blocked: ${s.blocklist.length} number(s)\n\n${FOOTER}`
        );
    },
};

const callMode = {
    name: 'call-mode',
    aliases: [],
    category: 'call',
    desc: 'Choose incoming call handling mode (owner only)',
    ownerOnly: true,
    reactEmojis: ['🎛️', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const mode = String(args[0] || '').toLowerCase();
        if (!VALID_MODES.includes(mode)) {
            const s = adapter.getSettings();
            return reply(
                `📞 *Call Mode*\n\nCurrent: *${s.callMode}*\n\n` +
                `Modes: ${VALID_MODES.map((m) => `\`${m}\``).join(' ')}\n` +
                `• both — answer audio & video calls\n` +
                `• audio — answer voice calls only\n` +
                `• video — answer video calls only\n` +
                `• reject — auto-reject incoming calls\n` +
                `• ignore — leave incoming calls ringing\n\n` +
                `Usage: \`${prefix}call-mode <mode>\`\n\n${FOOTER}`
            );
        }
        adapter.configure({ callMode: mode });
        return reply(`✅ Call mode set to \`${mode}\`\n\n${FOOTER}`);
    },
};

const callRes = {
    name: 'call-res',
    aliases: [],
    category: 'call',
    desc: 'Set default video call resolution (owner only)',
    ownerOnly: true,
    reactEmojis: ['🎥', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const res = String(args[0] || '').toLowerCase();
        if (!VALID_RES.includes(res)) {
            const s = adapter.getSettings();
            return reply(`Usage: \`${prefix}call-res <${VALID_RES.join('|')}>\`\nCurrent: *${s.resolution}*`);
        }
        adapter.configure({ resolution: res });
        return reply(`🎥 Default video resolution set to *${res}*\n\n${FOOTER}`);
    },
};

const callLoop = {
    name: 'call-loop',
    aliases: [],
    category: 'call',
    desc: 'Loop media playback in calls (owner only)',
    ownerOnly: true,
    reactEmojis: ['🔁', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const sub = String(args[0] || '').toLowerCase();
        if (!['on', 'off'].includes(sub)) {
            const s = adapter.getSettings();
            return reply(`Usage: \`${prefix}call-loop <on|off>\`\nCurrent: *${s.loopMedia ? 'ON' : 'OFF'}*`);
        }
        const s = adapter.configure({ loopMedia: sub === 'on' });
        return reply(`🔁 Loop media: *${s.loopMedia ? 'ON' : 'OFF'}*\n\n${FOOTER}`);
    },
};

const callDelay = {
    name: 'call-delay',
    aliases: [],
    category: 'call',
    desc: 'Set auto-answer delay in seconds (owner only)',
    ownerOnly: true,
    reactEmojis: ['⏳', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const sec = Number(args[0]);
        if (Number.isNaN(sec) || sec < 0 || sec > 30) {
            const s = adapter.getSettings();
            return reply(`Usage: \`${prefix}call-delay <0-30>\`\nCurrent: *${s.answerDelaySec}s*`);
        }
        const s = adapter.configure({ answerDelaySec: Math.round(sec) });
        return reply(`⏳ Auto-answer delay set to *${s.answerDelaySec}s*\n\n${FOOTER}`);
    },
};

const setAudio = {
    name: 'set-audio',
    aliases: [],
    category: 'call',
    desc: 'Set & preload the default audio URL (owner only)',
    ownerOnly: true,
    reactEmojis: ['🎵', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        if (!args[0] || !isUrl(args[0])) return reply(`Usage: \`${prefix}set-audio <https://...>\``);
        await reply('⏳ Downloading & verifying audio...');
        try {
            await adapter.preloadMedia(args[0], 'audio');
        } catch (e) {
            return reply(`⚠️ Preload failed, URL not saved: ${e.message}\n\n${FOOTER}`);
        }
        adapter.configure({ audioUrl: args[0] });
        return reply(`✅ Default audio updated & cached!\n🔗 ${args[0]}\n\n${FOOTER}`);
    },
};

const setVideo = {
    name: 'set-video',
    aliases: [],
    category: 'call',
    desc: 'Set & preload the default video URL (owner only)',
    ownerOnly: true,
    reactEmojis: ['🎥', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        if (!args[0] || !isUrl(args[0])) return reply(`Usage: \`${prefix}set-video <https://...>\``);
        await reply('⏳ Downloading & verifying video...');
        try {
            await adapter.preloadMedia(args[0], 'video');
        } catch (e) {
            return reply(`⚠️ Preload failed, URL not saved: ${e.message}\n\n${FOOTER}`);
        }
        adapter.configure({ videoUrl: args[0] });
        return reply(`✅ Default video updated & cached!\n🔗 ${args[0]}\n\n${FOOTER}`);
    },
};

const callMedia = {
    name: 'call-media',
    aliases: [],
    category: 'call',
    desc: 'Show active call media URLs (owner only)',
    ownerOnly: true,
    reactEmojis: ['🎵', '📞'],
    async run(ctx) {
        const { reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const s = adapter.getSettings();
        return reply(
            `🎵 *Call Media*\n\n` +
            `*Audio:* ${s.audioUrl || '(not set)'}\n\n` +
            `*Video:* ${s.videoUrl || '(not set)'}\n\n` +
            `🔁 Loop: *${s.loopMedia ? 'ON' : 'OFF'}* | 🎥 Res: *${s.resolution}*\n\n${FOOTER}`
        );
    },
};

const callBlock = {
    name: 'call-block',
    aliases: [],
    category: 'call',
    desc: 'Block a caller (auto-reject) (owner only)',
    ownerOnly: true,
    reactEmojis: ['🚫', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const target = resolveTargetJid(ctx, args[0]);
        const num = clean(target);
        if (!num) return reply(`Usage: \`${prefix}call-block <number>\` (or reply/mention)`);
        adapter.block(num);
        return reply(`🚫 Blocked \`${num}\` from calling.\n\n${FOOTER}`);
    },
};

const callUnblock = {
    name: 'call-unblock',
    aliases: [],
    category: 'call',
    desc: 'Unblock a caller (owner only)',
    ownerOnly: true,
    reactEmojis: ['✅', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const target = resolveTargetJid(ctx, args[0]);
        const num = clean(target);
        if (!num) return reply(`Usage: \`${prefix}call-unblock <number>\``);
        adapter.unblock(num);
        return reply(`✅ Unblocked \`${num}\`.\n\n${FOOTER}`);
    },
};

const callBlocklist = {
    name: 'call-blocklist',
    aliases: [],
    category: 'call',
    desc: 'Show all blocked numbers (owner only)',
    ownerOnly: true,
    reactEmojis: ['🚫', '📞'],
    async run(ctx) {
        const { reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const list = adapter.getBlocklist();
        return reply(
            `🚫 *Blocked Numbers (${list.length})*\n\n` +
            (list.length ? list.map((n, i) => `${i + 1}. \`${n}\``).join('\n') : '_No blocked numbers._') +
            `\n\n${FOOTER}`
        );
    },
};

const callStats = {
    name: 'call-stats',
    aliases: [],
    category: 'call',
    desc: 'View call statistics (owner only)',
    ownerOnly: true,
    reactEmojis: ['📊', '📞'],
    async run(ctx) {
        const { reply, isOwner, state } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const stats = await adapter.getStats();
        const t = stats.totals;
        return reply(
            `📊 *Call Statistics*\n\n` +
            (t
                ? `📞 Total logged: *${t.total}*\n📥 Incoming: *${t.incoming}* | 📤 Outgoing: *${t.outgoing}*\n🎙️ Audio: *${t.audio}* | 🎥 Video: *${t.video}*\n🚫 Rejected: *${t.rejected}*\n`
                : `📞 Total logged: *${stats.total}* (this session)\n📥 Incoming: *${stats.incoming}* | 📤 Outgoing: *${stats.outgoing}*\n🎙️ Audio: *${stats.audio}* | 🎥 Video: *${stats.video}*\n🚫 Rejected: *${stats.rejected}*\n`) +
            `⚡ This session: *${stats.total}* calls (${stats.totalDurationSec}s)\n` +
            `📡 Active now: *${stats.activeCalls}* | Blocked: *${stats.blocklistCount}*\n` +
            `🗄️ DB: ${state?.dbConnected ? 'connected' : 'offline (session stats only)'}\n\n${FOOTER}`
        );
    },
};

const callLog = {
    name: 'call-log',
    aliases: [],
    category: 'call',
    desc: 'View recent call history (owner only)',
    ownerOnly: true,
    reactEmojis: ['🧾', '📞'],
    async run(ctx) {
        const { args = [], reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const limit = Math.max(1, Math.min(20, Number(args[0]) || 8));
        const logs = adapter.getHistory(limit);
        if (!logs.length) return reply(`_No call logs yet._\n\n${FOOTER}`);
        const lines = logs.map((l, i) => {
            const icon = l.direction === 'outgoing' ? '📤' : '📥';
            const type = l.isVideo ? '🎥' : '🎙️';
            const num = clean(l.peerJid) || l.peerJid;
            return `${i + 1}. ${icon}${type} \`${num}\` — ${l.status} (${l.durationSec || 0}s)`;
        });
        return reply(`🧾 *Recent Calls (${logs.length})*\n\n${lines.join('\n')}\n\n${FOOTER}`);
    },
};

const callList = {
    name: 'call-list',
    aliases: ['clist', 'call-cmds'],
    category: 'call',
    desc: 'Full list of VoIP commands (owner only)',
    ownerOnly: true,
    reactEmojis: ['📋', '📞'],
    async run(ctx) {
        const { prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        return reply(
            `📋 *All Call Commands*\n\n` +
            `*Outbound Voice & Video*\n` +
            `*${prefix}vcall <number>* — Place a video call\n` +
            `*${prefix}acall <number>* — Place a voice call\n` +
            `*${prefix}vcall-play <num> <url>* — Voice call with custom audio URL\n` +
            `*${prefix}vidcall-play <num> <url>* — Video call with custom video URL\n` +
            `*${prefix}call-many <n1,n2,...> [url]* — Dial multiple numbers at once\n` +
            `*${prefix}call-link [audio|video]* — Create a WhatsApp call link\n` +
            `*${prefix}gcall <url>* — Call group members (multi-dial, in a group)\n\n` +
            `*Active Call Controls*\n` +
            `*${prefix}calls* — List active & ringing calls\n` +
            `*${prefix}accept [id]* / *${prefix}reject [id]* — Answer or decline\n` +
            `*${prefix}hangup [id|all]* — End one, latest, or all calls\n` +
            `*${prefix}mute [id]* / *${prefix}unmute [id]* — Toggle mic\n` +
            `*${prefix}silent [id] [on|off]* — Silence/resume call audio & video\n` +
            `*${prefix}upgrade-video [id]* — Upgrade audio call to video\n` +
            `*${prefix}share-screen [id] <on|off>* — Toggle screen share flag\n` +
            `*${prefix}play-audio [id] <url>* — Swap audio in active call\n` +
            `*${prefix}play-video [id] <url>* — Swap video in active call\n` +
            `*${prefix}raise-hand [id] <on|off>* — Raise/lower hand\n` +
            `*${prefix}react-call [id] <emoji>* — Send in-call emoji reaction\n\n` +
            `*Recording & Settings*\n` +
            `*${prefix}record [id]* / *${prefix}stoprec [id]* — Manual record & send\n` +
            `*${prefix}autorec <on|off>* — Auto-record calls\n` +
            `*${prefix}rec-to <owner|chat>* — Where recordings are sent\n` +
            `*${prefix}recs [limit]* — List saved recordings\n` +
            `*${prefix}call [on|off]* — Toggle auto-answer\n` +
            `*${prefix}call-mode <both|audio|video|reject|ignore>*\n` +
            `*${prefix}call-res <240p|360p|480p|720p|1080p>*\n` +
            `*${prefix}call-loop <on|off>* — Loop playback\n` +
            `*${prefix}call-delay <0-30>* — Delay before auto-answer\n\n` +
            `*Media, Stats & Blocklist*\n` +
            `*${prefix}set-audio <url>* / *${prefix}set-video <url>*\n` +
            `*${prefix}call-media* — Current media URLs\n` +
            `*${prefix}call-stats* / *${prefix}call-log [limit]*\n` +
            `*${prefix}call-block <num>* / *${prefix}call-unblock <num>* / *${prefix}call-blocklist*\n` +
            `*${prefix}call-status* — VoIP status\n` +
            `*${prefix}c-ping* — Processing speed & uptime\n\n${FOOTER}`
        );
    },
};

const callHelp = {
    name: 'callhelp',
    aliases: ['call-help'],
    category: 'call',
    desc: 'VoIP menu & status (owner only)',
    ownerOnly: true,
    reactEmojis: ['📞', '〹'],
    async run(ctx) {
        const { prefix, reply, isOwner, state } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const s = adapter.getSettings();
        const active = adapter.getActiveCalls().length;
        const ringing = adapter.getRinging().length;
        return reply(
            `📞 *Zero MD Calls*\n\n` +
            `*Status*\n` +
            `Auto Call: ${state?.callOn ? '🟢 ON' : '🔴 OFF'}\n` +
            `Mode: \`${s.callMode}\` | Res: \`${s.resolution}\`\n` +
            `Loop: ${s.loopMedia ? 'ON' : 'OFF'} | Delay: ${s.answerDelaySec}s\n` +
            `Auto Rec: ${s.autoRecord ? '🔴 ON' : 'OFF'} (${s.recordSendTo})\n` +
            `Engine: \`@dnuzi/baileys\` VoIP\n` +
            `Active: ${active} | Ringing: ${ringing}\n\n` +
            `*Voice & Video*\n` +
            `${prefix}vcall <num> — video call\n` +
            `${prefix}acall <num> — voice call\n` +
            `${prefix}call-many <n1,n2> — multi-call\n` +
            `${prefix}call-link [audio|video] — call link\n` +
            `${prefix}record / ${prefix}stoprec — call recorder\n\n` +
            `*Auto Call*\n` +
            `${prefix}call on / ${prefix}call off — auto-answer\n` +
            `${prefix}call-status — status\n` +
            `${prefix}calls — live calls\n` +
            `${prefix}call-list — all commands\n\n` +
            `*Modes*\n` +
            `${prefix}call-mode both|audio|video|reject|ignore\n\n` +
            `*Media, Recording & Logs*\n` +
            `${prefix}call-media — media URLs\n` +
            `${prefix}autorec on|off — auto-record\n` +
            `${prefix}recs — saved recordings\n` +
            `${prefix}call-stats — statistics\n` +
            `${prefix}call-log — recent calls\n` +
            `${prefix}call-blocklist — blocked numbers\n\n${FOOTER}`
        );
    },
};

export default [callStatus, callMode, callRes, callLoop, callDelay, setAudio, setVideo, callMedia, callBlock, callUnblock, callBlocklist, callStats, callLog, callList, callHelp];
