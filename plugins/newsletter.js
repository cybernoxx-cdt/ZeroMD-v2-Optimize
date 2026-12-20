// .nl — WhatsApp Channel (newsletter) management via Dnuz Baileys.
// Uses the socket's newsletter methods (WMEX queries). Owner-only: these
// act on the bot account's channel subscriptions.
//   .nl follow <channel-jid|invite-url>
//   .nl unfollow <channel-jid>
//   .nl mute <channel-jid> | .nl unmute <channel-jid>
//   .nl create <name> | <description>
//   .nl info <channel-jid|invite-url>
//   .nl subscribers <channel-jid>
// A channel JID looks like 1203630xxxxxxxxx@newsletter. An invite URL
// (whatsapp.com/channel/<code>) also works for follow/info.
const isNewsletterJid = (value) => typeof value === 'string' && value.endsWith('@newsletter');
const isChannelUrl = (value) => typeof value === 'string' && /whatsapp\.com\/channel\/|wa\.me\/channel\//i.test(value);

function channelIdOf(value) {
    if (isChannelUrl(value)) return value.split('/channel/')[1]?.split(/[?#\s]/)[0] || value;
    return value;
}

function summarizeMetadata(meta) {
    if (!meta || typeof meta !== 'object') return null;
    const thread = meta.thread_metadata || meta.threadMetadata || {};
    const name = thread.name?.text || thread.name || meta.name || '';
    const description = thread.description?.text || thread.description || meta.description || '';
    const subscribers = thread.subscribers_count ?? thread.subscribersCount ?? meta.subscribers ?? '';
    const state = meta.state?.type || meta.state || '';
    const invite = thread.invite || meta.invite || '';
    return [
        '📣 *Channel info*',
        '',
        name ? '📌 *Name:* ' + name : '',
        meta.id ? '🆔 *ID:* ' + meta.id : '',
        state ? '📡 *State:* ' + state : '',
        subscribers !== '' ? '👥 *Subscribers:* ' + subscribers : '',
        description ? '📝 *Description:* ' + String(description).slice(0, 500) : '',
        invite ? '🔗 *Invite:* https://whatsapp.com/channel/' + invite : '',
    ].filter(Boolean).join('\n');
}

export default {
    name: 'nl',
    aliases: ['newsletter', 'channel'],
    desc: 'Manage WhatsApp Channels (follow, mute, create, info, subscribers)',
    category: 'owner',
    ownerOnly: true,
    reactEmojis: ['📣', '✨'],

    async run({ sock, args = [], reply, prefix }) {
        const sub = String(args[0] || '').toLowerCase();
        const rest = args.slice(1).join(' ').trim();
        const usage = 'Usage:\n' +
            `▫️ ${prefix}nl follow <channel-jid|invite-url>\n` +
            `▫️ ${prefix}nl unfollow <channel-jid>\n` +
            `▫️ ${prefix}nl mute <channel-jid> | ${prefix}nl unmute <channel-jid>\n` +
            `▫️ ${prefix}nl create <name> | <description>\n` +
            `▫️ ${prefix}nl info <channel-jid|invite-url>\n` +
            `▫️ ${prefix}nl subscribers <channel-jid>`;

        try {
            if (sub === 'follow') {
                if (!rest) return reply('❌ Give a channel JID or invite URL.\n\n' + usage);
                const target = isChannelUrl(rest) ? rest : channelIdOf(rest);
                if (!isNewsletterJid(target) && !isChannelUrl(rest)) {
                    return reply('❌ That does not look like a channel JID (…@newsletter) or invite URL.');
                }
                await sock.newsletterFollow(target);
                return reply('✅ *Following channel:* ' + target);
            }
            if (sub === 'unfollow') {
                if (!isNewsletterJid(rest)) return reply('❌ Give a channel JID (…@newsletter).\n\n' + usage);
                await sock.newsletterUnfollow(rest);
                return reply('✅ *Unfollowed channel:* ' + rest);
            }
            if (sub === 'mute' || sub === 'unmute') {
                if (!isNewsletterJid(rest)) return reply('❌ Give a channel JID (…@newsletter).\n\n' + usage);
                if (sub === 'mute') await sock.newsletterMute(rest);
                else await sock.newsletterUnmute(rest);
                return reply(`✅ *Channel ${sub === 'mute' ? 'muted 🔕' : 'unmuted 🔔'}:* ` + rest);
            }
            if (sub === 'create') {
                const [name, description] = rest.split('|').map(s => s?.trim()).filter(Boolean);
                if (!name) return reply('❌ Give a channel name.\n\n' + usage);
                const created = await sock.newsletterCreate(name, description || '');
                const id = created?.id || created?.thread_metadata?.id || created?.result?.id || '';
                return reply('✅ *Channel created:* ' + (name || '') + (id ? '\n🆔 *ID:* ' + id : ''));
            }
            if (sub === 'info') {
                if (!rest) return reply('❌ Give a channel JID or invite URL.\n\n' + usage);
                let meta = null;
                if (isChannelUrl(rest)) {
                    // Dnuz has no cekIDSaluran (previous-engine-only invite resolver).
                    // newsletterMetadata forwards the type verbatim to the
                    // WMEX metadata query, which accepts 'INVITE' alongside
                    // 'JID' — the invite code is the part after /channel/.
                    meta = await sock.newsletterMetadata('INVITE', channelIdOf(rest));
                } else if (isNewsletterJid(rest)) {
                    meta = await sock.newsletterMetadata('JID', rest);
                } else {
                    return reply('❌ That does not look like a channel JID (…@newsletter) or invite URL.');
                }
                const summary = summarizeMetadata(meta);
                return reply(summary || '⚠️ No channel info returned for ' + rest);
            }
            if (sub === 'subscribers') {
                if (!isNewsletterJid(rest)) return reply('❌ Give a channel JID (…@newsletter).\n\n' + usage);
                const result = await sock.newsletterSubscribers(rest);
                const text = JSON.stringify(result || {}).slice(0, 1500);
                return reply('👥 *Subscribers for ' + rest + ':*\n' + text);
            }
            return reply(usage);
        } catch (error) {
            return reply('❌ *.nl ' + sub + '* failed: ' + (error?.message || 'Unknown error'));
        }
    },
};
