// VoIP outbound calls on the Dnuz engine — ported from the WA VoIP Bot
// base (v0.0.2). Owner only. V2's inline .vcall/.acall (index.js
// handleDial) already cover plain voice/video dials with the converted
// .tourl media pipeline; these commands cover what inline does not:
//   .vcall-play <num> <url> — voice call playing a custom audio URL
//   .vidcall-play <num> <url> — video call playing a custom video URL
//   .call-many <n1,n2,...> [url] — dial several numbers at once
//   .call-link [audio|video] — generate a WhatsApp call link
// The -play commands hand the URL straight to Dnuz (it downloads it,
// audio <=20 MB, video <=50 MB) instead of the V2 conversion pipeline,
// exactly like the base. Dnuz ends the call when the media finishes.
import { getVoipRuntime } from '../lib/dnuz-voip.js';

const FOOTER = '> ▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱';
const clean = (n) => String(n || '').replace(/[^0-9]/g, '');
const isUrl = (s) => /^https?:\/\/\S+$/i.test(String(s || '').trim());

function needVoip(reply) {
    const adapter = getVoipRuntime();
    if (!adapter) {
        reply('⚠️ VoIP engine is still initializing. Try again in a moment.\n\n' + FOOTER);
        return null;
    }
    return adapter;
}

function parseNumberAndUrl(args) {
    const urls = args.filter(isUrl);
    const rest = args.filter((a) => !isUrl(a)).join(' ');
    const num = clean(rest);
    return { num: num.length >= 6 ? num : null, url: urls[0] || null };
}

const vcallPlay = {
    name: 'vcall-play',
    aliases: [],
    category: 'call',
    desc: 'Voice call playing a custom audio URL (owner only)',
    ownerOnly: true,
    reactEmojis: ['📞', '🎙️'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const { num, url } = parseNumberAndUrl(args);
        if (!num || !url) return reply(`Usage: \`${prefix}vcall-play <number> <audioUrl>\`\n\n${FOOTER}`);
        await reply(`📞 Placing *voice call* to \`${num}\`...`);
        try {
            const call = await adapter.call(num, url, 'audio');
            return reply(`✅ Voice call ringing!\n🆔 ID: \`${String(call.callId || '').slice(0, 12)}\`\nUse \`${prefix}hangup ${String(call.callId || '').slice(0, 8)}\` to end.`);
        } catch (e) {
            return reply(`❌ Failed to place voice call: ${e.message}\n\n${FOOTER}`);
        }
    },
};

const vidcallPlay = {
    name: 'vidcall-play',
    aliases: [],
    category: 'call',
    desc: 'Video call playing a custom video URL (owner only)',
    ownerOnly: true,
    reactEmojis: ['🎥', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const { num, url } = parseNumberAndUrl(args);
        if (!num || !url) return reply(`Usage: \`${prefix}vidcall-play <number> <videoUrl>\`\n\n${FOOTER}`);
        const settings = adapter.getSettings();
        await reply(`🎥 Placing *video call* (${settings.resolution}) to \`${num}\`...`);
        try {
            const call = await adapter.call(num, url, 'video');
            return reply(`✅ Video call ringing!\n🆔 ID: \`${String(call.callId || '').slice(0, 12)}\`\nUse \`${prefix}hangup ${String(call.callId || '').slice(0, 8)}\` to end.`);
        } catch (e) {
            return reply(`❌ Failed to place video call: ${e.message}\n\n${FOOTER}`);
        }
    },
};

const callMany = {
    name: 'call-many',
    aliases: ['callmany'],
    category: 'call',
    desc: 'Dial multiple numbers simultaneously (owner only)',
    ownerOnly: true,
    reactEmojis: ['📞', '👥'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const first = String(args[0] || '');
        if (!first) return reply(`Usage: \`${prefix}call-many <num1,num2,...> [audioUrl]\`\n\n${FOOTER}`);
        const targets = first.split(',').map(clean).filter((n) => n.length >= 6);
        if (!targets.length) return reply('Provide at least one valid phone number separated by commas.');
        const url = args.find(isUrl) || null;
        const settings = adapter.getSettings();
        const media = url || settings.audioUrl || 'silence';
        await reply(`📞 Dialing *${targets.length}* number(s)...`);
        try {
            const results = await adapter.callMany(targets, media, 'audio');
            const lines = results.map((r) => {
                if (r.error) return `❌ \`${r.jid}\` — ${r.error.message}`;
                return `✅ \`${r.jid}\` — ID \`${String(r.call.callId || '').slice(0, 8)}\``;
            });
            return reply(`📞 *Multi-Call Results*\n\n${lines.join('\n')}\n\n${FOOTER}`);
        } catch (e) {
            return reply(`❌ Multi-call failed: ${e.message}\n\n${FOOTER}`);
        }
    },
};

const callLink = {
    name: 'call-link',
    aliases: [],
    category: 'call',
    desc: 'Generate a WhatsApp call link (owner only)',
    ownerOnly: true,
    reactEmojis: ['🔗', '📞'],
    async run(ctx) {
        const { args = [], prefix, reply, isOwner } = ctx;
        if (!isOwner) return reply('🔒 Owner only.');
        const adapter = needVoip(reply);
        if (!adapter) return;
        const media = String(args[0] || 'audio').toLowerCase() === 'video' ? 'video' : 'audio';
        try {
            const { url } = await adapter.createCallLink(media);
            return reply(`📞 *${media.toUpperCase()} Call Link*\n\nLink: ${url}\nMedia: *${media}*\n\n${FOOTER}`);
        } catch (e) {
            return reply(`❌ Create call link failed: ${e.message}\n\n${FOOTER}`);
        }
    },
};

export default [vcallPlay, vidcallPlay, callMany, callLink];
