import { sendReply } from '../lib/reply.js';
// .ping — check bot response speed.
//
// SINGLE SEND: the old version sent "Pinging..." and then edited it into
// the Pong — two WhatsApp round-trips (plus a quoted-send retry in the
// self-chat), which is why .ping measured ~2100 ms on the GitHub Actions
// runner. Now the Pong goes out in ONE send, so the user sees it after a
// single round-trip instead of two.
//
// The ms shown is receipt → reply dispatch: `receivedAt` is stamped at
// the top of executeCommand (index.js) and passed in ctx, so this is the
// part code controls (dispatch + processing). The runner → WhatsApp
// round-trip itself is a floor code cannot remove — but it is now paid
// once, not twice.

export default {
    name: 'ping',
    aliases: ['speed'],
    desc: 'Check bot response speed',
    ownerOnly: false,
    noStickerReaction: true, // no ✅ react on .ping — the Pong message is the reply

    async run({ sock, jid, m, config, receivedAt }) {
        const start = receivedAt || Date.now();
        const ms = Date.now() - start;
        const result = `🏓 *Pong!*\n⚡ Speed: *${ms} ms*\n\n${config.texts.footer}`;
        await sendReply(sock, jid, { text: result }, m);
    },
};
