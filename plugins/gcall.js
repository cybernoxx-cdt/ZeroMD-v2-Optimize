// .gcall — multi-dial in this group with a media URL (owner only).
// Dnuz has NO group-call API: the adapter dials each group member as a
// SEPARATE 1:1 call playing the same media (see lib/dnuz-voip.js). Members
// do NOT join one shared call and cannot hear each other. Split out of the
// former features plugin (v2 slimming); the .album / .channel / .calllink /
// .features commands were removed.

export default {
    name: 'gcall',
    aliases: [],
    category: 'call',
    desc: 'Dial group members (separate 1:1 calls) with a media URL (owner only)',
    ownerOnly: true,
    reactEmojis: ['📞', '🎙️'],

    async run(ctx) {
        const { jid, m, args = [], prefix, reply, isOwner } = ctx;

        try {
            if (!isOwner) return reply('🔒 Owner only.');
            if (!jid.endsWith('@g.us')) return reply('👥 Use .gcall inside a group.');
            // Multi-dial requires an explicit media URL argument for now.
            const url = args.find(value => /^https?:\/\/\S+$/i.test(value));
            if (!url) {
                return reply(`👥 *GROUP MULTI-DIAL*\n\nUsage: \`${prefix}gcall <audio-or-video-url>\`\nEach group member is dialled as a separate 1:1 call playing that media (not one shared group call — Dnuz has no group-call API). The call ends when the media finishes.`);
            }
            if (typeof ctx.state?.dialGroup !== 'function') {
                return reply('⚠️ Group multi-dial is unavailable in this runtime. No call was started.');
            }
            await reply('📞 Dialling group members (separate 1:1 calls)…');
            const call = await ctx.state.dialGroup(jid, url);
            // Report the multi-dial truth: how many members were actually
            // dialled, and who was not (capacity: only MAX_CONCURRENT_CALLS
            // members can be dialled at once — default 1).
            const results = Array.isArray(call.results) ? call.results : [];
            const dialled = results.filter(r => r.call).length;
            const missed = results.filter(r => !r.call);
            let text = `✅ Multi-dial started: ${dialled}/${results.length || '?' } member(s) dialled (separate 1:1 calls — not a shared group call).`;
            if (missed.length) {
                const shown = missed.slice(0, 5).map(r => `+${String(r.jid || '').replace(/\D/g, '')}`).join(', ');
                text += `\n⚠️ Not dialled (${missed.length}): ${shown}${missed.length > 5 ? '…' : ''} — raise CALL_LIMIT / config.voip.maxConcurrentCalls to dial more at once.`;
            }
            return reply(text);
        } catch (error) {
            return reply('❌ Group multi-dial failed: ' + String(error?.message || error).slice(0, 240));
        }
    },
};
