// .gcall — true group call in this group with a media URL (owner only).
// Kurosaki HAS a group-call API: the adapter rings every member of the
// group into ONE shared call (see lib/kurosaki-voip.js) — members hear
// each other. If the server rejects the group offer with 427, the manager
// falls back to a call link (linkFallback: true). Split out of the former
// features plugin (v2 slimming); the .album / .channel / .calllink /
// .features commands were removed.

export default {
    name: 'gcall',
    aliases: [],
    category: 'call',
    desc: 'Start a true group call in this group with a media URL (owner only)',
    ownerOnly: true,
    reactEmojis: ['📞', '🎙️'],

    async run(ctx) {
        const { jid, m, args = [], prefix, reply, isOwner } = ctx;

        try {
            if (!isOwner) return reply('🔒 Owner only.');
            if (!jid.endsWith('@g.us')) return reply('👥 Use .gcall inside a group.');
            // A group call requires an explicit media URL argument for now.
            const url = args.find(value => /^https?:\/\/\S+$/i.test(value));
            if (!url) {
                return reply(`👥 *GROUP CALL*\n\nUsage: \`${prefix}gcall <audio-or-video-url>\`\nStarts one shared group call — every member rings into the same call and members hear each other. The call ends when the media finishes.`);
            }
            if (typeof ctx.state?.dialGroup !== 'function') {
                return reply('⚠️ Group calling is unavailable in this runtime. No call was started.');
            }
            await reply('📞 Starting a group call for this group…');
            const call = await ctx.state.dialGroup(jid, url);
            let text = '✅ Group call started — every member rings into one shared call.';
            if (call?.link) text += `\n🔗 The server rejected the direct group offer, so the bot joined via a call link instead: ${call.link}`;
            return reply(text);
        } catch (error) {
            return reply('❌ Group call failed: ' + String(error?.message || error).slice(0, 240));
        }
    },
};
