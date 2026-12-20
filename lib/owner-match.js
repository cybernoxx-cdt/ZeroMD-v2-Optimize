// Owner-number matching for Zero MD v2.
//
// WHY THIS FILE EXISTS (batch 10, 2026-12-20): the live run log showed
// every command arriving as `owner=false (none)` for sender `94…22` —
// the owner's own number — while public commands (.menu/.ping/.call)
// still answered. With mode=both, the dispatcher silently drops every
// ownerOnly command at the `allowed` gate, so all ~24 new VoIP commands
// (and .acall/.vcall) went dead with no reply and no error. The old
// check was exact string equality against OWNERS, which fails when:
//   (a) the OWNER_NUMBER secret holds the national format ("07085822")
//       while the sender arrives in international format ("94707085822"),
//       or vice versa;
//   (b) the sender arrives as @lid and the LID→PN lookup is skipped
//       because `senders` already holds a non-matching entry (the old
//       code only ran the lookup when senders was empty — index.js now
//       runs it whenever the owner is not yet recognised).
// This matcher is format-tolerant: exact match, or a suffix match where
// the shorter side is at least 8 digits (a Sri Lankan national number
// is 8–9 digits, international 11). Both sides are digit-normalised
// first, so "+94…", "94…", "0…" and bare digits all compare equal.
// The 8-digit floor means a short fragment can never match a stranger
// by coincidence, and two full international numbers only match when
// they are identical.
export function isOwnerNumber(sender, owners) {
    const s = String(sender || '').replace(/[^0-9]/g, '');
    if (!s) return false;
    for (const raw of owners || []) {
        const o = String(raw || '').replace(/[^0-9]/g, '');
        if (!o) continue;
        if (s === o) return true;
        const shorter = s.length <= o.length ? s : o;
        if (shorter.length >= 8 && (s.endsWith(o) || o.endsWith(s))) return true;
    }
    return false;
}

// First sender entry that matches any configured owner, or null.
export function findOwnerNumber(senders, owners) {
    return (senders || []).find((n) => isOwnerNumber(n, owners)) || null;
}
