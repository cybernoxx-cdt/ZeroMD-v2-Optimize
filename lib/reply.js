// Quoted replies can fail on some Baileys builds when the quoted message
// is a fromMe message in the bot's own self-chat — the server rejects the
// quoted stanza and the send throws. When that happens the user gets
// NOTHING: not the command reply, not the menu, not even the error reply
// (every one of those sends quotes the same message). These helpers try
// the quoted send first, then fall back to an unquoted send so the user
// always gets the message. A fallback is logged (once per call site) so
// the run log shows whether quoting is the problem.
//
// SPEED: a fromMe quote is the slow path in the self-chat — the quoted
// attempt is rejected and the WHOLE send is done twice, which is why a
// `.ping` there measured ~2100 ms for a single message. When the quoted
// message is fromMe, skip the quoted attempt entirely and send unquoted
// straight away. The reply still arrives; it just isn't threaded under
// the command. (If quoting fromMe ever starts working on this library,
// delete the fromMe branch and the quoted path is used again.)
export async function sendReply(sock, jid, content, quoted) {
    // Always pass an options object ({}), never a bare 2-arg send:
    // the Supun library's baileys-antiban wrapper reads
    // `options.circuitBreaker` without defaulting `options`, so a
    // 2-arg sendMessage throws "Cannot read properties of undefined
    // (reading 'circuitBreaker')". The wrapper is disabled in index.js,
    // but this keeps every send safe if it is ever re-enabled.
    if (!quoted) return await sock.sendMessage(jid, content, {});
    if (quoted?.key?.fromMe === true) return await sock.sendMessage(jid, content, {});
    try {
        return await sock.sendMessage(jid, content, { quoted });
    } catch (e) {
        console.log('[REPLY] Quoted send failed, falling back to unquoted:', e?.message || e);
        return await sock.sendMessage(jid, content, {});
    }
}

export async function sendButton(btn, jid, quoted) {
    if (!quoted) return await btn.send(jid);
    if (quoted?.key?.fromMe === true) return await btn.send(jid);
    try {
        return await btn.send(jid, { quoted });
    } catch (e) {
        console.log('[REPLY] Quoted button send failed, falling back to unquoted:', e?.message || e);
        return await btn.send(jid);
    }
}
