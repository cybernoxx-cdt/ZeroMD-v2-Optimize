// AI Rich messages — Dnuz Meta-AI-style rich formats.
//   .table <title> | <h1,h2> | <r1c1,r1c2;;r2c1,r2c2>  (sock.sendTable)
//   .code <lang> <code>                                (sock.sendCodeBlock)
//   .link <text with https://links>                     (sock.sendLink)
//   .rich <text>                                        (sock.sendRichFromObject)
// These render as botForwardedMessage rich responses. Whether WhatsApp
// renders them richly in every chat is unproven — they are the library's
// own helpers, so a failure here is a real send error, not a guess.
// Dnuz notes: there is no sendTableV2 / sendCodeBlockV2 / sendLinkV2 —
// the V1 names above are the Dnuz methods. Dnuz's sendTable/sendLink
// ignore the opts argument, so the footer is dropped on those two.
const footer = '▰▱ 𝗭𝖾𝗋𝗈 𝗠𝖣 ▰▱';

const tableCommand = {
    name: 'table',
    aliases: ['aitable'],
    desc: 'Send an AI Rich table (.table title | h1,h2 | r1c1,r1c2;;r2c1,r2c2)',
    category: 'tools',
    ownerOnly: false,
    reactEmojis: ['📊', '✨'],

    async run({ sock, jid, m, text = '', reply, prefix }) {
        const parts = String(text || '').split('|').map(s => s.trim());
        if (parts.length < 3 || !parts[0] || !parts[1] || !parts[2]) {
            return reply('❌ Usage: ' + prefix + 'table <title> | <h1,h2> | <r1c1,r1c2;;r2c1,r2c2>\nExample: ' + prefix + 'table Prices | Item,Price | Tea,100;;Coffee,200');
        }
        const [title, headers, ...rowParts] = parts;
        const rows = rowParts.join('|').trim();
        if (!rows) return reply('❌ Give at least one data row.');
        // Dnuz sendTable(jid, title, headers[], rows[][], quoted):
        // headers are a CSV, rows are ';;'-separated CSV lines. Ragged
        // rows are padded by the library (toTableMetadata normalises).
        const headerCells = headers.split(',').map(s => s.trim());
        const rowCells = rows.split(';;').map(row => row.split(',').map(s => s.trim()));
        if (!headerCells.length || !rowCells.length) return reply('❌ Give at least one data row.');
        try {
            await sock.sendTable(jid, title, headerCells, rowCells, m);
        } catch (error) {
            return reply('❌ Table send failed: ' + (error?.message || 'Unknown error'));
        }
    },
};

const codeCommand = {
    name: 'code',
    aliases: ['aicode'],
    desc: 'Send a syntax-highlighted code block (.code <lang> <code>)',
    category: 'tools',
    ownerOnly: false,
    reactEmojis: ['💻', '✨'],

    async run({ sock, jid, m, args = [], reply, prefix }) {
        const language = String(args[0] || 'javascript').toLowerCase();
        const code = args.slice(1).join(' ').trim();
        if (!code) {
            return reply('❌ Usage: ' + prefix + 'code <lang> <code>\nExample: ' + prefix + 'code js const a = 1;');
        }
        try {
            // Dnuz sendCodeBlock(jid, code, quoted, { language }).
            await sock.sendCodeBlock(jid, code, m, { language });
        } catch (error) {
            return reply('❌ Code block send failed: ' + (error?.message || 'Unknown error'));
        }
    },
};

const linkCommand = {
    name: 'link2',
    aliases: ['ailink'],
    desc: 'Send text with rich link citations (.link2 <text with links>)',
    category: 'tools',
    ownerOnly: false,
    reactEmojis: ['🔗', '✨'],

    async run({ sock, jid, m, text = '', reply, prefix }) {
        const body = String(text || '').trim();
        const links = body.match(/https?:\/\/[^\s]+/g) || [];
        if (!body || links.length === 0) {
            return reply('❌ Usage: ' + prefix + 'link2 <text with https://links>\nExample: ' + prefix + 'link2 Read more at https://example.com');
        }
        try {
            // Dnuz sendLink(jid, text, links[], quoted) — links become
            // AI Rich sources; the footer opt is dropped (ignored).
            await sock.sendLink(jid, body, links, m);
        } catch (error) {
            return reply('❌ Link message send failed: ' + (error?.message || 'Unknown error'));
        }
    },
};

const richCommand = {
    name: 'rich',
    aliases: ['airich'],
    desc: 'Send an AI Rich message — text plus a small table (.rich <text>)',
    category: 'tools',
    ownerOnly: false,
    reactEmojis: ['✨', '🤖'],

    async run({ sock, jid, m, text = '', reply, prefix }) {
        const body = String(text || '').trim();
        if (!body) return reply('❌ Usage: ' + prefix + 'rich <text>');
        try {
            // Dnuz has no sendRichMessage(submessages[]) — the submessage
            // array shape was previous-engine-only. sendRichFromObject builds the
            // same text + table mix from a plain spec object.
            await sock.sendRichFromObject(jid, {
                title: 'Zero MD',
                text: body,
                table: [
                    ['Engine', 'Dnuz Baileys 0.2.3'],
                    ['Tip', 'Use .table for full tables'],
                ],
                footer,
            }, { quoted: m });
        } catch (error) {
            return reply('❌ Rich message send failed: ' + (error?.message || 'Unknown error'));
        }
    },
};

export default [tableCommand, codeCommand, linkCommand, richCommand];
