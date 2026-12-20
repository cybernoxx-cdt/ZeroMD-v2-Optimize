// .pr / .prx — Private Relay: send a message into a group that only
// some members can read, using the socket's sendPrivateRelay —
// shimmed onto the Dnuz socket by ensurePrivateRelay() from
// lib/dnuz-compat.js (a port of the previous engine's lib/Socket/spr.js; Dnuz ships
// no sendPrivateRelay natively, but exposes every primitive it needs).
// The picker/button code below is unchanged from the previous-engine era.
//
// IN A GROUP (existing behaviour, unchanged):
//   .pr <text>   — include mode: ONLY the named target can read it.
//   .prx <text>  — exclude mode: everyone EXCEPT the named target can read it.
//   Target: reply to their message, or a phone number as the first arg.
//
// FROM THE INBOX (new): the owner can relay into a group from the
// self-chat / DM. The target group is given by JID or name, the target
// member by number (or by replying to their message):
//   .pr <group> <number> <text>
//   .pr 120363012345678901@g.us 94771234567 hello, only you can read this
//   .pr All Testing 94771234567 hello, only you can read this
//   .prx All Testing 94771234567 hello, everyone but you can read this
// If the group name matches several groups, a button picker is shown
// (tap a group, or reply with its number) and the relay is sent to the
// picked group. Owner-only throughout.

import { Button } from '@dnuzi/baileys';
import { sendButton, sendReply } from '../lib/reply.js';
import { ensurePrivateRelay } from '../lib/dnuz-compat.js';

const USAGE_GROUP =
    '🔒 *Private Relay*\n\n' +
    'Send a message into this group that only some members can read.\n\n' +
    '`.pr <text>` — only the named person can read it\n' +
    '`.prx <text>` — everyone can read it EXCEPT the named person\n\n' +
    '*Target:* reply to their message, or put their number first:\n' +
    '`.pr hello, only you can read this` (as a reply)\n' +
    '`.pr 94771234567 hello, only you can read this`\n' +
    '`.prx 94771234567 hello, everyone but you can read this`\n\n' +
    'Private Relay works in groups only.';

const USAGE_INBOX =
    '🔒 *Private Relay — from your inbox*\n\n' +
    'Send a message into a GROUP that only some members can read.\n\n' +
    '`.pr <group> <number> <text>` — only that person can read it\n' +
    '`.prx <group> <number> <text>` — everyone EXCEPT that person\n\n' +
    '*Group:* the group JID, or its name (a name that matches several\n' +
    'groups opens a picker — tap a group, or reply with its number).\n' +
    '`.pr 120363012345678901@g.us 94771234567 hello`\n' +
    '`.pr All Testing 94771234567 hello`\n\n' +
    '*Target:* a phone number, or reply to that member\'s message.';

const PICK_TTL_MS = 10 * 60 * 1000;
const PICK_MAX = 100;
// Pending group picks per chat: { token, mode, targetJid, text, options: [{ jid, subject }], createdAt }.
const pendingPicks = new Map();
let pickCounter = 0;

function prunePicks(now = Date.now()) {
    for (const [key, pick] of pendingPicks) {
        if (now - pick.createdAt > PICK_TTL_MS) pendingPicks.delete(key);
    }
    while (pendingPicks.size > PICK_MAX) pendingPicks.delete(pendingPicks.keys().next().value);
}

function cleanNumber(raw) {
    const digits = String(raw || '').replace(/\D/g, '');
    return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

function isGroupJid(value) {
    return typeof value === 'string' && value.trim().endsWith('@g.us');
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

async function listGroups(sock) {
    if (typeof sock?.groupFetchAllParticipating !== 'function') return [];
    const all = await sock.groupFetchAllParticipating();
    const entries = all instanceof Map ? [...all.entries()] : Object.entries(all || {});
    return entries.map(([jid, group]) => ({
        jid: String(jid),
        subject: String(group?.subject || jid),
    })).filter(g => g.jid.endsWith('@g.us'));
}

function matchGroups(groups, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return [];
    if (q.endsWith('@g.us')) {
        const exact = groups.filter(g => g.jid.toLowerCase() === q);
        if (exact.length) return exact;
    }
    const bySubject = groups.filter(g => g.subject.toLowerCase().includes(q));
    const byJid = groups.filter(g => g.jid.toLowerCase().includes(q));
    const seen = new Map();
    for (const g of [...bySubject, ...byJid]) if (!seen.has(g.jid)) seen.set(g.jid, g);
    return [...seen.values()];
}

async function sendRelay(sock, groupJid, mode, targetJid, messageText) {
    ensurePrivateRelay(sock);
    await sock.sendPrivateRelay(groupJid, { text: messageText }, {
        mode,
        target: [targetJid],
        deviceMode: 'all',
    });
}

function relayDoneText(mode, targetJid, groupSubject) {
    const targetNumber = String(targetJid || '').split('@')[0];
    return mode === 'include'
        ? `🔒 *Private relay sent to ${groupSubject} — only \`+${targetNumber}\` can read it.*`
        : `🔒 *Private relay sent to ${groupSubject} — everyone in ${groupSubject} can read it except \`+${targetNumber}\`.*`;
}

// Show the group picker: a Button with up to 3 groups (tap one) plus a
// numbered list for the rest. The choice is completed by the hidden
// .prpick command (button id) or by replying with a number (onMessage).
// Both paths read the same pending pick, so a long relay text is never
// stuffed into a button id.
async function showGroupPicker({ sock, jid, m, prefix, mode, targetJid, text, options }) {
    const token = 'pick' + (++pickCounter).toString(36) + Date.now().toString(36);
    prunePicks();
    pendingPicks.set(jid, { token, mode, targetJid, text, options, createdAt: Date.now() });
    const shown = options.slice(0, 3);
    const bodyLines = [
        '🔒 *Private Relay — pick a group*',
        '',
        'Your message goes to ONE of these groups:',
        ...options.map((g, i) => `${i + 1}. ${g.subject}`),
        '',
        'Tap a group below, or reply with its number.',
    ];
    try {
        const picker = new Button(sock)
            .setBody(bodyLines.join('\n'))
            .setFooter('▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱');
        for (const g of shown) picker.reply(g.subject.slice(0, 40), `${prefix}prpick ${token} ${g.jid}`);
        await sendButton(picker, jid, m);
    } catch (error) {
        console.log('[PRIVATE RELAY] Picker buttons failed, using text list:', error?.message || error);
        await sendReply(sock, jid, { text: bodyLines.join('\n') + '\n\nReply with the number (1–' + options.length + ').' }, m);
    }
}

// Numeric reply to a pending group pick (same pattern as the menu's
// onMessage). Only claims the message when this chat has a fresh pick.
async function onPickMessage({ sock, jid, m, text, reply }) {
    if (!/^\d{1,2}$/.test(String(text || '').trim())) return false;
    const pick = pendingPicks.get(jid);
    if (!pick || Date.now() - pick.createdAt > PICK_TTL_MS) {
        if (pick) pendingPicks.delete(jid);
        return false;
    }
    const n = Number(String(text).trim());
    if (n < 1 || n > pick.options.length) {
        await reply('❌ Reply with a number from the group list above (1–' + pick.options.length + ').');
        return true;
    }
    const group = pick.options[n - 1];
    pendingPicks.delete(jid);
    try {
        await sendRelay(sock, group.jid, pick.mode, pick.targetJid, pick.text);
        await reply(relayDoneText(pick.mode, pick.targetJid, group.subject));
    } catch (error) {
        console.log('[PRIVATE RELAY] send failed:', error?.message || error);
        await reply('⚠️ *Private Relay failed:* ' + (error?.message || 'unknown error'));
    }
    return true;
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
        onMessage: onPickMessage,

        async run({ sock, jid, m, args = [], text = '', reply, prefix }) {
            // Attach the sendPrivateRelay shim (lib/dnuz-compat.js) on
            // first use; the guard below still applies if the socket
            // lacks a primitive the shim needs.
            ensurePrivateRelay(sock);
            if (typeof sock?.sendPrivateRelay !== 'function') {
                return reply('⚠️ *Private Relay is not available on this connection.*\n\nThe socket has no sendPrivateRelay — restart the bot and try again.');
            }
            const ownJid = sock?.user?.id || sock?.authState?.creds?.me?.id || '';
            const isGroupChat = String(jid || '').endsWith('@g.us');

            // ---- In a group: existing behaviour, unchanged. ----
            if (isGroupChat) {
                let targetJid = quotedSenderJid(m);
                let messageText = String(text || '').trim();
                if (!targetJid) {
                    const first = cleanNumber(args[0]);
                    if (first) {
                        targetJid = first + '@s.whatsapp.net';
                        messageText = String(args.slice(1).join(' ') || '').trim();
                    }
                }
                if (!targetJid || !messageText) return reply(USAGE_GROUP);
                if (ownJid && targetJid.split(':')[0] === String(ownJid).split(':')[0]) {
                    return reply('❌ *That target is the bot itself.*\n\nReply to a member\'s message or give a member\'s number.');
                }
                try {
                    await sendRelay(sock, jid, mode, targetJid, messageText);
                } catch (error) {
                    console.log('[PRIVATE RELAY] send failed:', error?.message || error);
                    return reply('⚠️ *Private Relay failed:* ' + (error?.message || 'unknown error'));
                }
                const targetNumber = targetJid.split('@')[0];
                return reply(mode === 'include'
                    ? `🔒 *Private relay sent — only \`+${targetNumber}\` can read it in this group.*`
                    : `🔒 *Private relay sent — everyone in this group can read it except \`+${targetNumber}\`.*`);
            }

            // ---- From the inbox: relay into a group. ----
            // Parse: <group> <target-number> <text>. The group may be a
            // JID or a (possibly multi-word) name; the target is the first
            // phone-number token. Everything before it is the group query,
            // everything after it is the message text.
            let targetJid = quotedSenderJid(m);
            let groupQuery = '';
            let messageText = '';
            const phoneIdx = args.findIndex(a => cleanNumber(a));
            if (phoneIdx >= 0) {
                targetJid = cleanNumber(args[phoneIdx]) + '@s.whatsapp.net';
                groupQuery = args.slice(0, phoneIdx).join(' ').trim();
                messageText = args.slice(phoneIdx + 1).join(' ').trim();
            } else if (targetJid) {
                // No number given — target is the quoted sender; the group
                // is the first token and the rest is the text.
                groupQuery = String(args[0] || '').trim();
                messageText = args.slice(1).join(' ').trim();
            }
            if (!targetJid || !groupQuery || !messageText) return reply(USAGE_INBOX);
            if (ownJid && targetJid.split(':')[0] === String(ownJid).split(':')[0]) {
                return reply('❌ *That target is the bot itself.*\n\nGive a member\'s number.');
            }
            let groups;
            try {
                groups = await listGroups(sock);
            } catch (error) {
                console.log('[PRIVATE RELAY] Group list failed:', error?.message || error);
                return reply('⚠️ *Could not list your groups:* ' + (error?.message || 'unknown error'));
            }
            const matches = matchGroups(groups, groupQuery);
            if (!matches.length) {
                return reply('❌ *No group matches* `' + groupQuery + '`.\n\nUse the group JID (ends with `@g.us`) or check the spelling.');
            }
            if (matches.length === 1) {
                try {
                    await sendRelay(sock, matches[0].jid, mode, targetJid, messageText);
                } catch (error) {
                    console.log('[PRIVATE RELAY] send failed:', error?.message || error);
                    return reply('⚠️ *Private Relay failed:* ' + (error?.message || 'unknown error'));
                }
                return reply(relayDoneText(mode, targetJid, matches[0].subject));
            }
            // Several groups match — let the owner pick one.
            await showGroupPicker({ sock, jid, m, prefix, mode, targetJid, text: messageText, options: matches });
        },
    };
}

// Hidden completion command for the group picker buttons: .prpick <token> <group-jid>.
// Not shown in the menu (hidden: true). The pending pick holds the mode,
// target and text, so the button id stays short no matter how long the
// relay text is.
const prpickCommand = {
    name: 'prpick',
    aliases: [],
    desc: 'Complete a pending Private Relay group pick (internal)',
    category: 'tools',
    ownerOnly: true,
    hidden: true,

    async run({ sock, jid, args = [], reply }) {
        const token = String(args[0] || '').trim();
        const groupJid = String(args[1] || '').trim();
        if (!token || !isGroupJid(groupJid)) return;
        const pick = pendingPicks.get(jid);
        if (!pick || pick.token !== token || Date.now() - pick.createdAt > PICK_TTL_MS) {
            if (pick) pendingPicks.delete(jid);
            return reply('❌ *That group pick expired.*\n\nSend the `.pr` command again.');
        }
        const group = pick.options.find(g => g.jid === groupJid);
        if (!group) return reply('❌ *That group is no longer in the pick list.*\n\nSend the `.pr` command again.');
        pendingPicks.delete(jid);
        try {
            await sendRelay(sock, group.jid, pick.mode, pick.targetJid, pick.text);
            await reply(relayDoneText(pick.mode, pick.targetJid, group.subject));
        } catch (error) {
            console.log('[PRIVATE RELAY] send failed:', error?.message || error);
            await reply('⚠️ *Private Relay failed:* ' + (error?.message || 'unknown error'));
        }
    },
};

// One file, three commands: the loader registers each entry by name.
export default [makeRelay('include'), makeRelay('exclude'), prpickCommand];
