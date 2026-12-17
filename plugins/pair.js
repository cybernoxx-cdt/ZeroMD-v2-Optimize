import { sendReply } from '../lib/reply.js';
// Zero MD — Pair plugin (.pair)
// Get a WhatsApp pairing code for a number, via the Shaviya session
// generator (the user's own site). Modelled on the SHAVIYA-XMD bot's
// .pair plugin (cybernoxx-cdt/SHAVIYA-XMD, plugins/pair.js, 62 lines):
//   .pair <number> -> validate -> GET the pair site's code endpoint ->
//   ONE message: a `code` + **bold** card with a Copy button.
// The SHAVIYA-XMD version called the OLD pair site
// (.../pair/code?number=...). This one calls the CURRENT site
// (shaviya-session-generator):
//   GET https://shaviya-session-generator-production-a24111a5.up.railway.app/code?number=94771234567
//   -> 200 {"code": "ABCD1234"}  (8 chars, no I/L/O to avoid confusion)
//   -> 400 invalid number, 409 a pairing request for this number is
//      already running (PairingGuard, one per number at a time).
// The site's HTTP response ends as soon as the code is sent; the
// Baileys socket on the site stays alive so it can deliver the session
// ID to that WhatsApp account once the user links (up to 3 min).
// Pairing on the site uses Baileys' default browser (web-class), so it
// pairs reliably — but web-class sessions do NOT receive view-once
// media (Nov 2026, Baileys #2930), so .vv will not get view-once
// content from a session paired this way. That is the known trade-off
// of the pair site itself, not of this plugin.
// The code alone is useless without the phone: the user must enter it
// in WhatsApp -> Linked devices -> Link a device -> "Link with phone
// number instead". Owner-only: anyone else could otherwise spam
// pairing requests for arbitrary numbers through this bot and 409-block
// a real pairing for 3 minutes at a time.
// Reply shape (2026-12-15): NO pair-site link anywhere in the reply,
// everything in ONE message — the card (`` ` `` + **bold**) plus a
// Copy button using the same nativeFlow `{text, copy}` shape as
// .alive's "Copy Owner Number" button (proven live on Elaina 1.4.7).
// The old bare-code second message is gone.

const PAIR_SITE = 'https://shaviya-session-generator-production-a24111a5.up.railway.app';
const CODE_TIMEOUT_MS = 60000;

function cleanNumber(raw) {
  return String(raw || '').replace(/\D/g, '');
}

export default {
  name: 'pair',
  aliases: ['getpair', 'clonebot'],
  desc: 'Get a WhatsApp pairing code for a number (via the Shaviya session generator)',
  category: 'tools',
  ownerOnly: true,
  reactEmojis: ['🔗', '✨'],

  async run(ctx) {
    const { sock, jid, m, args, reply, isOwner, isSudo } = ctx;
    if (!isOwner && !isSudo) return;

    const raw = String(args?.[0] || '').trim();
    if (!raw) {
      return reply(
        '👾 *PAIR — GET A PAIRING CODE*\n\n' +
        '`.pair 9477xxxxxx` — get a pairing code for that number.\n\n' +
        '▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱'
      );
    }

    const number = cleanNumber(raw);
    // Same rule as the pair site itself (pair.js): 8-15 digits, first
    // digit non-zero. Rejecting here avoids a pointless round-trip.
    if (!/^[1-9]\d{7,14}$/.test(number)) {
      return reply(
        '❌ *Invalid phone number format!*\n\n' +
        '📌 *Example:*\n' +
        '`.pair 9477xxxxxx`\n' +
        '`.pair +9477xxxxxx`\n\n' +
        'Use the full number with its country code.'
      );
    }

    try {
      await sendReply(sock, jid, { react: { text: '⏳', key: m.key } }).catch(() => {});
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), CODE_TIMEOUT_MS);
      let res;
      try {
        res = await fetch(`${PAIR_SITE}/code?number=${encodeURIComponent(number)}`, { signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      let data = null;
      try { data = await res.json(); } catch { data = null; }
      // Check the HTTP status FIRST: the site's 409 error body also
      // carries a "code" field (PAIRING_ALREADY_ACTIVE), which is an
      // error code, not a pairing code — reading data.code before the
      // status would reply with that error string as if it were a code.
      if (!res.ok) {
        if (res.status === 409) {
          return reply(
            '❌ *A pairing request for this number is already running.*\n\n' +
            'Wait for it to finish (up to 3 minutes), then try again.'
          );
        }
        if (res.status === 400) {
          return reply('❌ *Invalid phone number.* Use the full number with its country code, e.g. `.pair 9477xxxxxx`.');
        }
        return reply('❌ *Could not retrieve the pairing code.*\n\nPlease try again in a moment.');
      }
      const code = data?.code ? String(data.code).trim() : '';
      if (!code) {
        return reply('❌ *Could not retrieve the pairing code.*\n\nPlease try again in a moment.');
      }

      // ONE message: the card + the Copy button (same nativeFlow
      // `{text, copy}` shape as .alive's "Copy Owner Number").
      const card =
        '👾 *SHAVIYA PAIRING CODE*\n\n' +
        `📱 *Number:* \`+${number}\`\n` +
        '🔑 *Pair Code:*\n' +
        `\`${code}\`\n\n` +
        '*How to link:*\n' +
        '1. Open WhatsApp → Linked devices → Link a device\n' +
        '2. Tap "Link with phone number instead"\n' +
        '3. Enter the code above\n\n' +
        'Your session ID will be sent to that WhatsApp account after linking. Keep it private — never share it.\n\n' +
        '▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱';
      const nativeFlow = [{ text: '📋 Copy Pair Code', copy: code }];
      try {
        await sock.sendMessage(jid, { text: card, nativeFlow }, m);
      } catch (error) {
        console.warn('[PAIR CARD] Interactive card failed; sending text fallback:', error?.message || error);
        await reply(card);
      }
    } catch (error) {
      await sock.sendMessage(jid, { react: { text: '❌', key: m.key } }).catch(() => {});
      const timedOut = error?.name === 'AbortError' || /aborted|timeout/i.test(error?.message || '');
      return reply(
        timedOut
          ? '❌ *The pair site took too long to answer (60s).*\n\nPlease try again.'
          : '❌ *Error getting the pairing code.*\n\nPlease try again.'
      );
    }
  },
};
