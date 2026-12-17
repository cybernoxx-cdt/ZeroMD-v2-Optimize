// Channel status — post a status update to a WhatsApp Channel, and react
// to one. Owner-only: channel posting acts as the bot account.
//   .chstatus <channel-jid> <text>
//   .chstatusreact <channel-jid> <server-id> [emoji]
// A channel JID looks like 1203630xxxxxxxxx@newsletter. The server id of
// a posted status comes back from sendNewsletterStatus (or from
// newsletterFetchMessages); without it, reactions cannot target a post.
const isNewsletterJid = (value) => typeof value === 'string' && value.endsWith('@newsletter');

const chstatus = {
    name: 'chstatus',
    aliases: ['channelstatus'],
    desc: 'Post a text status to a channel (.chstatus <channel-jid> <text>)',
    category: 'owner',
    ownerOnly: true,
    reactEmojis: ['📣', '✨'],

    async run({ sock, args = [], reply, prefix }) {
        const jid = String(args[0] || '').trim();
        const text = args.slice(1).join(' ').trim();
        if (!isNewsletterJid(jid) || !text) {
            return reply('❌ Usage: ' + prefix + 'chstatus <channel-jid> <text>\nExample: ' + prefix + 'chstatus 120363012345678901@newsletter Hello channel!');
        }
        try {
            const result = await sock.sendNewsletterStatus(jid, { text }, {});
            const serverId = result?.serverId || result?.server_id || '';
            return reply('✅ *Channel status posted*' + (serverId ? '\n🆔 *Server ID:* ' + serverId : ''));
        } catch (error) {
            return reply('❌ Channel status failed: ' + (error?.message || 'Unknown error'));
        }
    },
};

const chstatusreact = {
    name: 'chstatusreact',
    aliases: ['chreact'],
    desc: 'React to a channel status (.chstatusreact <channel-jid> <server-id> [emoji])',
    category: 'owner',
    ownerOnly: true,
    reactEmojis: ['❤️', '✨'],

    async run({ sock, args = [], reply, prefix }) {
        const jid = String(args[0] || '').trim();
        const serverId = String(args[1] || '').trim();
        const emoji = String(args[2] || '❤️').trim();
        if (!isNewsletterJid(jid) || !serverId) {
            return reply('❌ Usage: ' + prefix + 'chstatusreact <channel-jid> <server-id> [emoji]');
        }
        try {
            await sock.sendNewsletterStatusReaction(jid, serverId, emoji);
            return reply('✅ *Reaction ' + emoji + ' sent* to status ' + serverId);
        } catch (error) {
            return reply('❌ Channel status reaction failed: ' + (error?.message || 'Unknown error'));
        }
    },
};

export default [chstatus, chstatusreact];
