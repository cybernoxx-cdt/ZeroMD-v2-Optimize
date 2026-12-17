// .smention — post a STATUS that mentions users (Kurosaki
// sendStatusMention). This posts to the bot account's status, visible to
// the mentioned users — it is NOT a chat message.
//   .smention @94771234567 @94770000000 <text>
// Numbers may also be written without @. At least one number and some
// text are required.
const cleanNumber = (value) => String(value || '').replace(/[^0-9]/g, '');

export default {
    name: 'smention',
    aliases: ['statusmention'],
    desc: 'Post a status mentioning users (.smention @947... <text>)',
    category: 'media',
    ownerOnly: false,
    reactEmojis: ['📣', '✨'],

    async run({ sock, text = '', reply, prefix }) {
        if (typeof sock.sendStatusMention !== 'function') {
            return reply('❌ Status mentions are not available on this socket.');
        }
        const raw = String(text || '').trim();
        const mentionMatches = [...raw.matchAll(/@?(\d{7,15})/g)].map(match => cleanNumber(match[1]));
        const jids = [...new Set(mentionMatches)].map(number => number + '@s.whatsapp.net');
        const body = raw.replace(/@?\d{7,15}/g, ' ').replace(/\s+/g, ' ').trim();
        if (jids.length === 0 || !body) {
            return reply('❌ Usage: ' + prefix + 'smention @94771234567 <text>\nExample: ' + prefix + 'smention @94771234567 Good morning!');
        }
        try {
            await sock.sendStatusMention({ text: body }, jids);
            return reply('✅ *Status posted* mentioning ' + jids.length + ' user' + (jids.length > 1 ? 's' : '') + '.');
        } catch (error) {
            return reply('❌ Status mention failed: ' + (error?.message || 'Unknown error'));
        }
    },
};
