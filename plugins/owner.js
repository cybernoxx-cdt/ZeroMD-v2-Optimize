import { sendReply } from '../lib/reply.js';
import {
    addExtraOwner,
    removeExtraOwner,
    isMainOwnerNumber,
    canonicalNumber,
} from '../lib/owners.js';
// .owner — owner contact plus advanced native-flow actions.
// .addowner / .delowner — extra-owner management (V1 rule: ANY owner
// can add/del owners). Extra owners are saved in MongoDB (lib/owners.js)
// and get the same powers as the main owner — including managing owners,
// exactly like v1. Only non-owners are dropped (silently, by the
// dispatcher's ownerOnly gate + the isOwner check below). The main owner
// number itself can never be deleted. Bot numbers can never be owners.

const digits = (v) => String(v || '').replace(/[^0-9]/g, '');
const bare = (jid) => String(jid || '').split(':')[0].split('@')[0];

function box(title, lines, config) {
    return [
        '*┏━━━━━━━━━━━━━━━━━━┓*',
        `*┃  ${title}  ┃*`,
        '*┗━━━━━━━━━━━━━━━━━━┛*',
        '',
        '*╭─「  INFO  」─*',
        '*│*',
        ...lines.map((l) => `*│*  ${l}`),
        '*│*',
        '*╰─────────────────*',
        '',
        config?.texts?.footer || '',
    ].join('\n').trim();
}

// Success is signalled with a ✅ reaction on the user's command message —
// no success reply message is sent. Errors stay as (box-styled) messages.
// Plain ✅ (not the dispatcher's random-emoji react): this plugin opts
// out of the dispatcher react with noStickerReaction below.
async function successReact(ctx) {
    try {
        await ctx.sock.sendMessage(ctx.jid, { react: { text: '✅', key: ctx.m.key } }, {});
    } catch {}
}

function errBox(title, detail, config) {
    return box('❌ ' + title, [String(detail || 'Unknown error').slice(0, 200)], config);
}

function botIds(sock, config) {
    const u = sock.user || {};
    return [u.id, u.lid, u.phoneNumber, u.jid, config?.number]
        .filter(Boolean).map((v) => canonicalNumber(bare(v)));
}

// Mentioned user, quoted sender, or a plain number — same priority as
// v1's plugins/group-management.js targets(). Only @s.whatsapp.net (PN)
// identities count: an @lid value is opaque, never a phone number.
function targetNumber({ m, args }) {
    const c = m?.message?.extendedTextMessage?.contextInfo || {};
    for (const jid of [...(c.mentionedJid || [])]) {
        if (String(jid).endsWith('@s.whatsapp.net')) return digits(bare(jid));
    }
    if (c.participant && String(c.participant).endsWith('@s.whatsapp.net')) {
        return digits(bare(c.participant));
    }
    for (const a of args || []) {
        const n = digits(a);
        if (n.length >= 10 && n.length <= 15) return n;
    }
    return digits(args?.[0] || '');
}

const ownerPlugin = {
    name: 'owner',
    aliases: ['creator'],
    desc: 'Show owner contact and quick actions',
    ownerOnly: true,
    reactEmojis: ['👑', '💎'],

    async run({ sock, jid, m, config, prefix }) {
        const number = String(config.number || '').replace(/[^0-9]/g, '');
        if (!number) {
            await sendReply(sock, jid, { text: '⚠️ Owner number is not configured.' }, m);
            return;
        }

        const waLink = config.ownerUrl || `https://wa.me/${number}`;
        const vcard = [
            'BEGIN:VCARD',
            'VERSION:3.0',
            `FN:${config.ownerName}`,
            `ORG:${config.botName};`,
            `TEL;type=CELL;type=VOICE;waid=${number}:+${number}`,
            'END:VCARD',
        ].join('\n');

        await sendReply(sock, jid, { contacts: { displayName: config.ownerName, contacts: [{ vcard }] } }, m);

        await sock.sendMessage(jid, {
            text: [
                `╭━━━〔 👑 ${config.botName} · OWNER 〕━━━╮`,
                '',
                `👤 *Owner:* ${config.ownerName}`,
                `🛠️ *Developer:* ${config.developerName || 'Shavendra Dampriya'}`,
                `📱 *Number:* +${number}`,
                '',
                '*Choose an action below:*',
                '',
                config.texts.footer,
            ].join('\n'),
            footer: `Developed By ${config.developerName || 'Shavendra Dampriya'}`,
            // One button type only (mixed kinds render unsupported).
            nativeFlow: [
                { text: '🏓 Ping Test', id: `${prefix}ping` },
                { text: '📜 Command Menu', id: `${prefix}menu` },
                { text: '✨ Zero MD Features', id: `${prefix}features` },
            ],
        }, m);
    },
};

function ownerManagePlugin(name, action, desc) {
    return {
        name,
        aliases: [],
        desc,
        ownerOnly: true,
        hidden: true,
        // Opt out of the dispatcher's random-emoji react: success here is
        // a plain ✅, sent by successReact() below.
        noStickerReaction: true,

        async run(ctx) {
            // Any owner may manage owners (V1 rule). The dispatcher
            // already gates ownerOnly commands, so a non-owner never
            // reaches here; the isOwner check below is a belt-and-braces
            // guard.
            if (!ctx.isOwner) return;
            const num = canonicalNumber(targetNumber(ctx));
            if (!num) {
                return ctx.reply(errBox('NO NUMBER', [`Usage: ${ctx.prefix}${name} <number> (or mention / reply).`], ctx.config));
            }
            if (num.length < 10 || num.length > 15) {
                return ctx.reply(errBox('INVALID NUMBER', ['Give a valid number: 10–15 digits.'], ctx.config));
            }
            if (isMainOwnerNumber(num)) {
                return ctx.reply(errBox(action === 'add' ? 'ALREADY OWNER' : 'CANNOT REMOVE',
                    [action === 'add' ? `+${num} is already the main owner.` : 'The main owner cannot be removed.'], ctx.config));
            }
            if (botIds(ctx.sock, ctx.config).includes(num)) {
                return ctx.reply(errBox('BOT NUMBER', ['The bot\'s own number cannot be an owner.'], ctx.config));
            }
            const res = action === 'add'
                ? await addExtraOwner(num)
                : await removeExtraOwner(num);
            if (!res.ok) {
                const msg = res.reason === 'duplicate' ? `+${num} is already an owner.`
                    : res.reason === 'not_owner' ? `+${num} is not an owner.`
                    : res.reason === 'invalid' ? 'Give a valid number: 10–15 digits.'
                    : 'Could not save. Try again.';
                return ctx.reply(errBox(action === 'add' ? 'ADD FAILED' : 'REMOVE FAILED', [msg], ctx.config));
            }
            await successReact(ctx);
        },
    };
}

export default [
    ownerPlugin,
    ownerManagePlugin('addowner', 'add', 'Add an owner number (full owner powers)'),
    ownerManagePlugin('delowner', 'del', 'Remove an owner number (full owner powers)'),
];
