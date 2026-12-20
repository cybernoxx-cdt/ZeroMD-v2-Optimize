// .check helper — WhatsApp number status via the registration endpoint.
// Uses the registration-endpoint helpers ported into lib/dnuz-compat.js
// (mobileRegisterExists + parsePhoneNumberParts — faithful ports of the
// previous-engine helpers, since @dnuzi/baileys exports neither) against
// WhatsApp's own registration service (v.whatsapp.net/v2/exist), which
// is the ground truth for whether a number is active, banned, blocked
// from third-party clients, or rate-limited. No socket is needed; it
// runs standalone against the endpoint. No other ban-check mechanism
// is used.
//
// DELIBERATE: the library's own exported checkStatusWA is NOT used here.
// It internally calls getBanDetails() — a GraphQL lookup against
// graph.whatsapp.com with a hardcoded access token — whenever the number
// is banned. That GraphQL ban-appeal lookup was REMOVED at the user's
// word (Dec 17) and must not be re-added. This wrapper therefore calls
// only the registration endpoint and reports banned + violation type,
// with banType 'unknown': for a banned number the ban DATE and appeal
// STATUS are not available.
//
// NOTE: the appealToken returned by the endpoint is NEVER sent to the chat
// (it is a credential-like token). Only the ban facts are reported — the
// plugin (plugins/check.js) enforces this.
import { mobileRegisterExists, parsePhoneNumberParts } from './dnuz-compat.js';

/**
 * Check the status of a WhatsApp phone number.
 * Detects whether the number is active, banned (with appeal details), blocked, or rate limited.
 *
 * @param {string} phoneNumber
 * @returns {Promise<{ number: string, status: string, isBanned: boolean, isNeedOfficialWa: boolean, banInfo: object|null }>}
 */
export const checkStatusWA = async phoneNumber => {
    if (!phoneNumber) throw new Error('Please provide a phone number');

    let num = String(phoneNumber).trim();
    if (num.includes('@')) num = num.split('@')[0];
    if (num.includes(':')) num = num.split(':')[0];
    if (!num.startsWith('+')) num = '+' + num;

    const parsed = await parsePhoneNumberParts(num);
    if (!parsed) throw new Error('Invalid phone number format (include country code)');
    const { cc: countryCode, in: nationalNumber } = parsed;

    const build = (status, isBanned, isNeedOfficialWa, banInfo = null) => ({
        number: num,
        status,
        isBanned,
        isNeedOfficialWa,
        banInfo
    });

    let res;
    try {
        // The library's mobileRegisterExists returns the endpoint JSON
        // (it does not throw on a `reason` field).
        res = await mobileRegisterExists(countryCode, nationalNumber);
    } catch (err) {
        return build('error', false, false);
    }

    if (!res || typeof res !== 'object') return build('error', false, false);

    // Banned: the endpoint answers reason 'blocked' (with an appeal_token
    // when the number is banned). A too-recent / retry_after reply means
    // the check itself was throttled, not that the number is banned.
    if (res.reason === 'blocked') {
        if (res.too_recent || res.retry_after) return build('rate_limited', false, false);
        // Banned. Without the (removed) GraphQL lookup there is no
        // ban date or appeal status — banType is 'unknown', not a
        // guess of 'temporary'. The verdict (banned) is certain.
        return build('banned', true, false, {
            banType: 'unknown',
            violationType: res.violation_type || null,
            violationReason: res.violation_type ? `Type ${res.violation_type}` : 'Unknown',
            canAppeal: true,
            appealToken: res.appeal_token || null,
            banTime: null,
            banDate: null,
            appealStatus: null,
            appealCreatedAt: null
        });
    }
    // Blocked from third-party clients — must use the official app.
    if (res.custom_block_screen === 'custom_wa'
        || res.reason === 'incorrect_app'
        || res.reason === 'need_official_wa') {
        return build('blocked', false, true);
    }
    // Rate-limited check.
    if (res.reason === 'temporarily_unavailable') return build('rate_limited', false, false);
    // 'incorrect' means the number is not registered that way — treated
    // as active by the old helper; keep that behaviour.
    if (res.status === 'ok' || res.status === 'sent' || !res.reason || res.reason === 'incorrect') {
        return build('active', false, false);
    }
    return build('error', false, false);
};
