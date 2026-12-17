// Quoted replies can fail on some Baileys builds when the quoted message
// is a fromMe message in the bot's own self-chat — the server rejects the
// quoted stanza and the send throws. When that happens the user gets
// NOTHING: not the command reply, not the menu, not even the error reply
// (every one of those sends quotes the same message). These helpers try
// the quoted send first, then fall back to an unquoted send so the user
// always gets the message. A fallback is logged (once per call site) so
// the run log shows whether quoting is the problem.
export async function sendReply(sock, jid, content, quoted) {
    if (!quoted) return await sock.sendMessage(jid, content);
    try {
        return await sock.sendMessage(jid, content, { quoted });
    } catch (e) {
        console.log('[REPLY] Quoted send failed, falling back to unquoted:', e?.message || e);
        return await sock.sendMessage(jid, content);
    }
}

export async function sendButton(btn, jid, quoted) {
    if (!quoted) return await btn.send(jid);
    try {
        return await btn.send(jid, { quoted });
    } catch (e) {
        console.log('[REPLY] Quoted button send failed, falling back to unquoted:', e?.message || e);
        return await btn.send(jid);
    }
}
