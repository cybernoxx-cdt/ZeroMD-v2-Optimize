// .screen — Sinhala AI call screener + voicemail (owner only).
// The screener itself lives in lib/call-screener.js and is wired into
// the incoming-call handler in index.js; this plugin only exposes the
// owner commands. It reads the screener instance off `state.screener`
// (set by index.js at VoIP setup). If the screener is not wired yet,
// the commands report that plainly instead of crashing.
const name = 'callscreen';
const aliases = ['screen'];
const description = 'Sinhala AI call screener + voicemail (.screen on|off|status|accept|reject|voicemail|list)';
const category = 'owner';
const ownerOnly = true;
const reactEmojis = ['📞', '🛡️', '✨'];

function usage(reply) {
    return reply(
        '📞 *Call Screener*\n\n' +
        '.screen on — answer unknown calls with a Sinhala prompt, transcribe the reply, and ask you what to do\n' +
        '.screen off — stop screening (calls go back to normal auto-answer)\n' +
        '.screen status — is screening on, and what is pending?\n' +
        '.screen list — pending screenings\n' +
        '.screen accept <id> — tell the caller you will call back, hang up\n' +
        '.screen reject <id> — hang up immediately\n' +
        '.screen voicemail <id> — record a voicemail and forward it to you'
    );
}

async function run(ctx) {
    const { args, reply, state } = ctx;
    const screener = state?.screener;
    if (!screener) {
        return reply('📞 Call screener is not wired up yet (VoIP setup has not finished). Try again after the bot reconnects.');
    }
    const sub = String(args[0] || '').toLowerCase();

    if (!sub) return usage(reply);

    if (sub === 'on') {
        await screener.setScreening(true);
        return reply('📞 *Call screener ON*\n\nUnknown callers will now hear a Sinhala prompt, their reply will be recorded and transcribed, and you will be asked what to do. Your own calls are never screened.');
    }
    if (sub === 'off') {
        await screener.setScreening(false);
        return reply('📞 *Call screener OFF*\n\nIncoming calls go back to normal auto-answer.');
    }
    if (sub === 'status') {
        const pending = screener.listPending();
        const lines = [
            `📞 *Call screener:* ${screener.isEnabled() ? 'ON ✅' : 'OFF ⏸️'}`,
            `Pending screenings: ${pending.length}`,
        ];
        for (const p of pending) {
            lines.push(`• ${p.id} — +${String(p.caller || '').split('@')[0]} — ${p.state}${p.transcript ? ' — "' + p.transcript.slice(0, 80) + '"' : ''}`);
        }
        return reply(lines.join('\n'));
    }
    if (sub === 'list') {
        const pending = screener.listPending();
        if (!pending.length) return reply('📞 No pending screenings.');
        const lines = ['📞 *Pending screenings:*'];
        for (const p of pending) {
            lines.push(`• ${p.id} — +${String(p.caller || '').split('@')[0]} — ${p.state}`);
            if (p.transcript) lines.push(`  "${p.transcript.slice(0, 120)}"`);
        }
        return reply(lines.join('\n'));
    }
    if (['accept', 'reject', 'voicemail'].includes(sub)) {
        const id = args[1];
        if (!id) return reply(`Usage: .screen ${sub} <id>\nSee pending IDs with .screen list`);
        const res = await screener.decide(id, sub);
        return reply(res.ok ? `✅ ${res.text}` : `❌ ${res.error}`);
    }
    return usage(reply);
}

export default { name, aliases, description, category, ownerOnly, reactEmojis, run };
