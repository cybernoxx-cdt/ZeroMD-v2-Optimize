// .step — demo of Dnuz's sendMetaStep (Meta AI-style progress steps).
// Sends one progress message, then edits it through 3 steps and finishes.
// Useful as the pattern for long operations (downloads, uploads, calls).
//   .step <title>
// Dnuz 0.2.3 has NO sendMetaStep, so the guard below replies that
// progress steps are unavailable — the command is kept (name/aliases
// preserved) and degrades gracefully instead of being deleted.
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export default {
    name: 'step',
    aliases: ['metastep', 'progress'],
    desc: 'Demo a Meta AI progress-steps message (.step <title>)',
    category: 'tools',
    ownerOnly: false,
    reactEmojis: ['⏳', '✨'],

    async run({ sock, jid, text = '', reply, prefix }) {
        if (typeof sock.sendMetaStep !== 'function') {
            return reply('❌ Progress steps are not available on this socket.');
        }
        const title = String(text || '').trim() || 'Zero MD task';
        try {
            const meta = await sock.sendMetaStep(jid, {
                title: title.slice(0, 100),
                body: 'Step 1 of 3 — Preparing…',
            });
            await delay(1500);
            await meta.step({ title: 'Step 2 — Processing…', body: 'Working on it…' });
            await delay(1500);
            await meta.step({ title: 'Step 3 — Finishing…', body: 'Almost done…' });
            await delay(1500);
            await meta.done('✅ ' + title.slice(0, 100) + ' — complete');
        } catch (error) {
            return reply('❌ Progress steps failed: ' + (error?.message || 'Unknown error'));
        }
    },
};
