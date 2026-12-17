// .check — WhatsApp number status via the registration endpoint.
// The check is implemented in lib/check-status.js (registration endpoint
// only, using supunfernando-vip-baileys' exported mobileRegisterExists /
// parsePhoneNumberParts — no GraphQL lookup). This is the
// registration-endpoint ground truth: it asks WhatsApp's own registration
// service whether the number exists, is banned, or needs the official
// client. No socket is needed; the check runs standalone against the
// endpoint. No other ban-check mechanism is used. Owner-only: the result
// is the owner's own diagnostic tool, and the endpoint is rate-limited,
// so it must never be callable by strangers. NOTE: for a banned number
// the ban DATE and appeal STATUS are not available (the GraphQL lookup
// was removed) — only the banned verdict + violation type are reported.
//
// NOTE: the appealToken returned by the endpoint is NEVER sent to the chat
// (it is a credential-like token). Only the ban facts are reported.
import { checkStatusWA } from '../lib/check-status.js';

const CHECK_TIMEOUT_MS = 30000;

function cleanNumber(raw) {
    let s = String(raw || '').trim();
    // Accept a JID / LID-style suffix and strip it.
    s = s.split('@')[0].split(':')[0];
    const plus = s.startsWith('+');
    const digits = s.replace(/\D/g, '');
    return (plus ? '+' : '') + digits;
}

function formatBanDate(iso) {
    if (!iso) return null;
    try {
        const d = new Date(iso);
        if (Number.isNaN(d.getTime())) return null;
        return d.toISOString().slice(0, 10);
    } catch {
        return null;
    }
}

export default {
    name: 'check',
    aliases: ['bancheck'],
    desc: 'Check whether a WhatsApp number is active, banned, or needs the official app',
    category: 'tools',
    ownerOnly: true,
    reactEmojis: ['🔍', '✅'],

    async run({ args = [], text = '', reply }) {
        const raw = cleanNumber((args[0] || text || '').trim());
        const digits = raw.replace(/\D/g, '');
        if (!digits || digits.length < 8 || digits.length > 15) {
            return reply(
                '❌ *Give a phone number to check.*\n\n' +
                '`.check 94771234567`\n' +
                '`.check +94771234567`\n\n' +
                'The check asks WhatsApp itself whether the number is registered, banned, or needs the official app.'
            );
        }

        let result;
        try {
            result = await Promise.race([
                checkStatusWA(raw),
                new Promise((_, reject) => setTimeout(
                    () => reject(new Error('Status check timed out (30s).')),
                    CHECK_TIMEOUT_MS,
                )),
            ]);
        } catch (error) {
            return reply('⚠️ *Number check failed:* ' + (error?.message || 'unknown error') + '\n\nTry again in a moment — the status service may be rate-limited.');
        }

        const number = result?.number || raw;
        const lines = [`📋 *Number:* \`${number}\``];

        if (result?.status === 'active') {
            lines.push('', '✅ *Status: ACTIVE*', 'This number is registered on WhatsApp and is not banned.');
        } else if (result?.status === 'banned') {
            const info = result.banInfo || {};
            const rawBanType = String(info.banType || '').toLowerCase();
            const banType = rawBanType === 'permanent' ? 'PERMANENT' : rawBanType === 'temporary' ? 'TEMPORARY' : 'UNKNOWN';
            lines.push('', '🚫 *Status: BANNED*', `*Ban type:* \`${banType}\``);
            if (banType === 'UNKNOWN') lines.push('*Ban date / appeal detail:* `not available for this check`');
            if (info.violationType) lines.push(`*Violation:* \`${info.violationType}\``);
            if (info.appealStatus) lines.push(`*Appeal status:* \`${info.appealStatus}\``);
            const banDate = formatBanDate(info.banDate);
            if (banDate) lines.push(`*Banned on:* \`${banDate}\``);
            lines.push(`*Can appeal:* \`${info.canAppeal ? 'Yes' : 'No'}\``);
            if (banType === 'PERMANENT') lines.push('', 'A permanent ban cannot be appealed from here — use the official WhatsApp app to appeal.');
        } else if (result?.status === 'blocked') {
            lines.push('', '⛔ *Status: NEEDS OFFICIAL WHATSAPP*', 'This number is blocked from third-party clients — it must use the official WhatsApp app.');
        } else if (result?.status === 'rate_limited') {
            lines.push('', '⏳ *Status: RATE LIMITED*', 'WhatsApp throttled the check. Wait a few minutes and try again.');
        } else {
            lines.push('', '⚠️ *Status: UNKNOWN*', 'The status service did not return a clear answer. Try again in a moment.');
        }

        return reply(lines.join('\n'));
    },
};
