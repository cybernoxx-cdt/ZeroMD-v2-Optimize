// AI Rich messages — Kurosaki's Meta-AI-style rich formats.
//   .table <title> | <h1,h2> | <r1c1,r1c2;;r2c1,r2c2>  (sendTableV2)
//   .code <lang> <code>                                (sendCodeBlockV2)
//   .link <text with https://links>                     (sendLinkV2)
//   .rich <text>                                        (sendRichMessage: text + table mix)
// These render as botForwardedMessage rich responses. Whether WhatsApp
// renders them richly in every chat is unproven — they are the library's
// own helpers, so a failure here is a real send error, not a guess.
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
        try {
            await sock.sendTableV2(jid, [title, headers, rows], m, { footer });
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
            await sock.sendCodeBlockV2(jid, code, m, { language });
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
            await sock.sendLinkV2(jid, body, links, m, { footer });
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
        const submessages = [
            { messageType: 2, messageText: body },
            {
                messageType: 4,
                tableMetadata: {
                    title: 'Zero MD',
                    rows: [
                        { items: ['Engine', 'Kurosaki Baileys 1.0.8'] },
                        { items: ['Tip', 'Use .table for full tables'] },
                    ],
                },
            },
        ];
        try {
            await sock.sendRichMessage(jid, submessages, m);
        } catch (error) {
            return reply('❌ Rich message send failed: ' + (error?.message || 'Unknown error'));
        }
    },
};

export default [tableCommand, codeCommand, linkCommand, richCommand];
