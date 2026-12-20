// .gcall — call the members of this group with a media URL (owner only).
//
// HONEST LIMIT: @dnuzi/baileys ships NO true group-call API, so .gcall is
// a MULTI-DIAL, not one shared group call: every group member (except the
// bot itself) is dialled as a separate 1:1 call, all playing the same
// media. Members do NOT hear each other. The per-member outcome is
// reported from call.results — members past the concurrent-call capacity
// (config.voip.maxConcurrentCalls, default 1) are NOT dialled, and the
// reply says so instead of pretending they were called.
// Split out of the former features plugin (v2 slimming); the .album /
// .channel / .calllink / .features commands were removed.

export default {
    name: 'gcall',
    aliases: [],
    category: 'call',
    desc: 'Call this group\'s members with a media URL, one 1:1 dial each (owner only)',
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
                return reply(`👥 *GROUP CALL (MULTI-DIAL)*\n\nUsage: \`${prefix}gcall <audio-or-video-url>\`\nDials every group member (except the bot) as a separate 1:1 call playing the same media — members do NOT hear each other, because the engine has no true group-call API. The call ends when the media finishes.`);
            }
            if (typeof ctx.state?.dialGroup !== 'function') {
                return reply('⚠️ Group calling is unavailable in this runtime. No call was started.');
            }
            await reply('📞 Starting a group multi-dial for this group…');
            const call = await ctx.state.dialGroup(jid, url);
            const results = Array.isArray(call?.results) ? call.results : [];
            const dialled = results.filter(r => r.call).length;
            const total = results.length;
            let text = `✅ Group multi-dial started — ${dialled}/${total} member(s) dialled as separate 1:1 calls.`;
            if (dialled < total) {
                text += `\n⚠️ ${total - dialled} member(s) were NOT dialled (concurrent-call capacity reached — raise CALL_LIMIT / config.voip.maxConcurrentCalls to dial more).`;
            }
            text += '\nℹ️ Members do NOT hear each other — this is a multi-dial, not a true group call.';
            return reply(text);
        } catch (error) {
            return reply('❌ Group call failed: ' + String(error?.message || error).slice(0, 240));
        }
    },
};
