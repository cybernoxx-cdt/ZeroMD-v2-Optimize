import { sendReply } from '../lib/reply.js';
// .ping — check bot response speed

export default {
    name: 'ping',
    aliases: ['speed'],
    desc: 'Check bot response speed',
    ownerOnly: false,
    noStickerReaction: true, // no ✅ react on .ping — the Pong message is the reply

    async run({ sock, jid, m, config }) {
        const t = Date.now();
        const sent = await sendReply(sock, jid, { text: '🏓 Pinging...' }, m);
        const ms = Date.now() - t;
        const result = `🏓 *Pong!*\n⚡ Speed: *${ms} ms*\n\n${config.texts.footer}`;
        try {
            await sendReply(sock, jid, { text: result, edit: sent.key });
        } catch {
            await sock.sendMessage(jid, { text: result }, m);
        }
    },
};
