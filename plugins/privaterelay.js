// .pr / .prx — Private Relay: send a message into a group that only
// some members can read, using the socket's sendPrivateRelay
// (supunfernando-vip-baileys, lib/Socket/spr.js).
//
// .pr <text>   — include mode: ONLY the named target can read the message.
// .prx <text>  — exclude mode: everyone in the group can read it EXCEPT
//                the named target.
//
// The target is the sender of the message you reply to, or a phone
// number given as the first argument:
//   .pr hello, only you can read this      (reply to their message)
//   .pr 94771234567 hello, only you can read this
//   .prx 94771234567 hello, everyone but you can read this
//
// Owner-only: a relay that hides a message from (or shows it to only)
// one member is the owner's tool, never a stranger's. Group-only: there
// is nothing to hide from in a 1:1 chat.

const USAGE =
    '🔒 *Private Relay*\n\n' +
    'Send a message into this group that only some members can read.\n\n' +
    '`.pr <text>` — only the named person can read it\n' +
    '`.prx <text>` — everyone can read it EXCEPT the named person\n\n' +
    '*Target:* reply to their message, or put their number first:\n' +
    '`.pr hello, only you can read this` (as a reply)\n' +
    '`.pr 94771234567 hello, only you can read this`\n' +
    '`.prx 94771234567 hello, everyone but you can read this`\n\n' +
    'Private Relay works in groups only.';

function cleanNumber(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

// Sender of the quoted / replied-to message, if this command is a reply.
// Mirrors the contextInfo walk used by .vv (plugins/antivv.js).
function quotedSenderJid(m) {
    const msg = m?.message || {};
    const inner = msg.ephemeralMessage?.message || msg.viewOnceMessage?.message
        || msg.viewOnceMessageV2?.message || msg;
    const context =
        inner?.extendedTextMessage?.contextInfo ||
        inner?.imageMessage?.contextInfo ||
        inner?.videoMessage?.contextInfo ||
        inner?.audioMessage?.contextInfo ||
        inner?.documentMessage?.contextInfo ||
        inner?.stickerMessage?.contextInfo;
    const participant = context?.participant || null;
    return participant && String(participant).includes('@') ? String(participant) : null;
}

function makeRelay(mode) {
    return {
        name: mode === 'include' ? 'pr' : 'prx',
        desc: mode === 'include'
            ? 'Send a group message only one member can read (Private Relay)'
            : 'Send a group message everyone except one member can read (Private Relay)',
        category: 'tools',
        ownerOnly: true,
        reactEmojis: ['🔒', '✅'],

        async run({ sock, jid, m, args = [], text = '', reply }) {
            if (!String(jid || '').endsWith('@g.us')) {
                return reply('❌ *Private Relay works in groups only.*\n\nThere is nobody to hide a message from in a 1:1 chat.');
            }
            if (typeof sock?.sendPrivateRelay !== 'function') {
                return reply('⚠️ *Private Relay is not available on this connection.*\n\nThe socket has no sendPrivateRelay — restart the bot and try again.');
            }

            // Target: quoted sender first, else a number as the first arg.
            let targetJid = quotedSenderJid(m);
            let messageText = String(text || '').trim();
            if (!targetJid) {
                const first = cleanNumber(args[0]);
                if (first) {
                    targetJid = first + '@s.whatsapp.net';
                    messageText = String(args.slice(1).join(' ') || '').trim();
                }
            }
            if (!targetJid || !messageText) return reply(USAGE);

            // Never relay to the bot itself — it would be a message to nobody.
            const ownJid = sock?.user?.id || sock?.authState?.creds?.me?.id || '';
            if (ownJid && targetJid.split(':')[0] === String(ownJid).split(':')[0]) {
                return reply('❌ *That target is the bot itself.*\n\nReply to a member\'s message or give a member\'s number.');
            }

            try {
                await sock.sendPrivateRelay(jid, { text: messageText }, {
                    mode,
                    target: [targetJid],
                    deviceMode: 'all',
                });
            } catch (error) {
                console.log('[PRIVATE RELAY] send failed:', error?.message || error);
                return reply('⚠️ *Private Relay failed:* ' + (error?.message || 'unknown error'));
            }

            const targetNumber = targetJid.split('@')[0];
            return reply(mode === 'include'
                ? `🔒 *Private relay sent — only \`+${targetNumber}\` can read it in this group.*`
                : `🔒 *Private relay sent — everyone in this group can read it except \`+${targetNumber}\`.*`);
        },
    };
}

// One file, two commands: the loader registers each entry by name.
export default [makeRelay('include'), makeRelay('exclude')];
