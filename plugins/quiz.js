import { sendReply } from '../lib/reply.js';
// .quiz — send a quiz poll (one correct answer).
//   .quiz <question> | <correct answer> | <wrong 1> | <wrong 2> [...]
// Kurosaki builds quiz polls as pollCreationMessageV5 (pollType 1,
// correctAnswer REQUIRED). Per the library source, quiz polls are made
// for channels/newsletters — in a normal chat or group WhatsApp may
// render it as a regular poll or reject it. The reply says so if the
// send fails.
function shuffle(values) {
    const list = [...values];
    for (let i = list.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
}

export default {
    name: 'quiz',
    aliases: ['quizpoll'],
    desc: 'Send a quiz poll (.quiz question | correct | wrong1 | wrong2)',
    category: 'fun',
    ownerOnly: false,
    reactEmojis: ['❓', '🧠'],

    async run({ sock, jid, m, args = [], text = '', reply, prefix }) {
        const raw = String(text || args.join(' ') || '').trim();
        const parts = raw.split('|').map(s => s.trim()).filter(Boolean);
        if (parts.length < 3) {
            return reply('❌ Usage: ' + prefix + 'quiz <question> | <correct answer> | <wrong 1> | <wrong 2>\nExample: ' + prefix + 'quiz Capital of France? | Paris | London | Berlin');
        }
        const [question, correct, ...wrong] = parts;
        if (wrong.length > 10) return reply('❌ Too many options — keep it to 11 or fewer answers in total.');
        const values = shuffle([correct, ...wrong]);
        try {
            await sendReply(sock, jid, {
                poll: {
                    name: question.slice(0, 300),
                    values: values.map(value => String(value).slice(0, 100)),
                    selectableCount: 1,
                    pollType: 1,
                    correctAnswer: correct,
                },
            }, m);
        } catch (error) {
            return reply('❌ Quiz poll failed: ' + (error?.message || 'Unknown error') +
                '\n\nNote: Kurosaki quiz polls are built for channels/newsletters — WhatsApp may not render them in a normal chat or group.');
        }
    },
};
