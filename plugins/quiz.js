import { sendReply } from '../lib/reply.js';
// .quiz — send a quiz poll (one correct answer).
//   .quiz <question> | <correct answer> | <wrong 1> | <wrong 2> [...]
// Dnuz builds quiz polls as pollCreationMessageV5 (pollType 1,
// correctAnswer REQUIRED) and REJECTS them outside newsletters
// (sendMessage throws 'Quiz are only allowed for newsletter'), so in a
// normal chat or group the command replies with the failure note below.
// In a channel it sends as a real quiz poll.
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
                '\n\nNote: Dnuz only allows quiz polls in channels/newsletters — WhatsApp rejects them in a normal chat or group.');
        }
    },
};
