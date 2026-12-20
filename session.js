// ============================================================
//  Zero MD - session loader
//  config.js / SESSION_ID එකෙන් WhatsApp session එක ./session folder එකට restore කරනවා.
//  Supported: Base64 (creds JSON) | raw creds.json content | MEGA link (url හෝ ID#KEY)
//             | MongoDB (mongo&<token>, saved by shaviya-session-generator)
// ============================================================
// DNUZ NOTE (Phase 2): this file is library-agnostic — it imports no
// Baileys package and only restores session FILES into SESSION_DIR, so
// it needs no migration. The Baileys auth-state call it feeds is
// useMultiFileAuthState() in index.js (now @dnuzi/baileys), which reads
// the same layout this file writes: creds.json plus
// <type>-<id>.json key files (identical to the previous engine's layout — same
// upstream Baileys creds shape, same BufferJSON encoding). Mega link,
// Base64 and raw-JSON loading below is UNCHANGED; the live sessions'
// lifeline is preserved exactly. (Batch 8 ported the `mongo&` branch
// from v1: a mongo&<token> SESSION_ID now resolves its creds from the
// MongoDB pair_sessions collection, same as v1. index.js connects
// mongoose BEFORE loadSession runs, so the connection is already open
// when fromMongo reads it — if MongoDB failed to connect, fromMongo
// throws the plain "MongoDB connect වෙලා නෑ" error instead.)

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import os from 'os';
import mongoose from 'mongoose';

// Refuse destructive deletes on dangerous paths (S7): SESSION_DIR comes
// from the environment, so a typo like '.' or '/' must never wipe the
// project, the home directory, or the filesystem root.
export function validateSessionDir(dir) {
    const resolved = path.resolve(dir || '');
    const home = path.resolve(os.homedir());
    const projectRoot = path.resolve(process.cwd());
    if (resolved === path.parse(resolved).root || resolved === home || resolved === projectRoot) {
        throw new Error(`Refusing to use SESSION_DIR '${resolved}': it must be a dedicated session directory, not /, the home directory, or the project root.`);
    }
    return resolved;
}

let plaintextWarningShown = false;

// AES-256-GCM session encryption at rest (S6). Key from env only;
// without a key the session is stored in plaintext with a loud warning.
function encryptionKey() {
    const raw = process.env.SESSION_ENCRYPTION_KEY || '';
    if (!raw) return null;
    const buf = Buffer.from(raw, 'base64');
    if (buf.length !== 32) throw new Error('SESSION_ENCRYPTION_KEY must be a base64-encoded 32-byte key.');
    return buf;
}
export function encryptSessionData(data) {
    const key = encryptionKey();
    if (!key) { if (!plaintextWarningShown) { plaintextWarningShown = true; console.log('⚠️ SESSION_ENCRYPTION_KEY is not set — session data is stored unencrypted in MongoDB.'); } return { __plaintext: true, data }; }
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
    return { __encrypted: true, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ciphertext.toString('base64') };
}
export function decryptSessionData(stored) {
    if (!stored || typeof stored !== 'object') return stored;
    if (stored.__plaintext) return stored.data;
    if (!stored.__encrypted) return stored;
    const key = encryptionKey();
    if (!key) throw new Error('Session data is encrypted but SESSION_ENCRYPTION_KEY is not set.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(stored.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(stored.tag, 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(stored.data, 'base64')), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
}

const SESSION_DIR = process.env.SESSION_DIR || (fs.existsSync('./auth_baileys/creds.json') ? './auth_baileys' : './session');
const SRC_FILE = path.join(SESSION_DIR, '.session.src');

// 𝙰𝚂𝙸𝚃𝙷𝙰 වගේ fancy letters → සාමාන්‍ය letters
const normalize = (s) => String(s || '').normalize('NFKC').trim();

function stripPrefix(raw) {
    const s = normalize(raw);
    // "ASITHA-MD=xxxx" වගේ prefix එක අයින් කරනවා (base64 padding "=" එක නෙවෙයි)
    const i = s.indexOf('=');
    if (i > 0 && i <= 40) {
        const head = s.slice(0, i);
        const rest = s.slice(i + 1);
        if (/^[A-Za-z0-9 _.:-]+$/.test(head) && rest && !/^=+$/.test(rest)) return rest.trim();
    }
    return s;
}

function tryJson(text) {
    try { return JSON.parse(text); } catch { return null; }
}

function tryBase64Json(text) {
    try {
        const dec = Buffer.from(text, 'base64').toString('utf-8');
        return tryJson(dec);
    } catch { return null; }
}

function writeSessionFiles(obj) {
    validateSessionDir(SESSION_DIR);
    fs.rmSync(SESSION_DIR, { recursive: true, force: true });
    fs.mkdirSync(SESSION_DIR, { recursive: true });
    if (obj && obj.noiseKey && obj.signedIdentityKey) {
        if (obj.registered === false) throw new Error('මේ session එක WhatsApp එකට link වෙලා නෑ (registered=false).');
        // creds.json content එක විතරයි
        fs.writeFileSync(path.join(SESSION_DIR, 'creds.json'), JSON.stringify(obj));
        return 1;
    }
    // { "creds.json": "...", "app-state-sync-key-xx.json": "..." } වගේ folder map එකක්
    let n = 0;
    for (const [file, content] of Object.entries(obj || {})) {
        if (!file.endsWith('.json')) continue;
        const data = typeof content === 'string' ? content : JSON.stringify(content);
        fs.writeFileSync(path.join(SESSION_DIR, path.basename(file)), data);
        n++;
    }
    return n;
}

async function fromMega(link) {
    let File;
    try { ({ File } = await import('megajs')); }
    catch { throw new Error('megajs package එක නෑ. `npm install` run කරන්න.'); }
    let url = /^https?:/i.test(link) ? link : `https://mega.nz/file/${link}`;
    const old = url.match(/mega\.nz\/#!([\w-]+)!([\w-]+)/);   // පරණ link format: #!ID!KEY
    if (old) url = `https://mega.nz/file/${old[1]}#${old[2]}`;
    const file = File.fromURL(url);
    await file.loadAttributes();
    const buf = await file.downloadBuffer();
    return buf.toString('utf-8');
}

async function fromMongo(token) {
    const cleanToken = String(token || '').trim();
    if (!cleanToken) throw new Error('MongoDB session token එක හිස්.');
    // index.js connects mongoose BEFORE loadSession runs, so the
    // connection is already open here. If it is not, the token cannot
    // be resolved — say so plainly instead of failing on .db.
    if (mongoose.connection.readyState !== 1) {
        throw new Error('MongoDB connect වෙලා නෑ — mongo& session එක load කරන්න බෑ. MONGODB_URI check කරන්න.');
    }
    const doc = await mongoose.connection.db.collection('pair_sessions').findOne({ token: cleanToken });
    if (!doc) throw new Error('MongoDB එකේ මේ session token එක හම්බවුණේ නෑ — නැවත pair කරන්න.');
    const creds = doc.creds;
    if (!creds || typeof creds !== 'object' || !creds.noiseKey || !creds.signedIdentityKey) {
        throw new Error('MongoDB එකේ session data (creds) හරි නෑ.');
    }
    return creds;
}

// දෙන ලද session string එකෙන් JSON object එකක් හදාගන්නවා
async function resolve(raw) {
    let s = stripPrefix(raw);

    // Backward compatibility with SHAVIYA-XMD legacy session aliases:
    // "shavi&FILE_ID#FILE_KEY" and "ranu&FILE_ID#FILE_KEY".
    // These are MEGA file references, not Base64 creds.
    const legacyMega = s.match(/^(?:shavi|ranu)&(.+)$/i);
    if (legacyMega) s = legacyMega[1].trim();

    // MongoDB session: "mongo&<token>" — saved by shaviya-session-generator
    // into the pair_sessions collection. Checked before the JSON/Base64
    // attempts so a token is never misread as encoded creds.
    const mongoMatch = s.match(/^mongo&(.+)$/i);
    if (mongoMatch) return fromMongo(mongoMatch[1]);

    let obj = tryJson(s) || tryBase64Json(s);
    if (obj) return obj;

    if (/mega\.nz|^[A-Za-z0-9_-]{8}#[A-Za-z0-9_-]{20,}$/.test(s)) {
        const text = await fromMega(s);
        obj = tryJson(text) || tryBase64Json(text.trim());
        if (obj) return obj;
        throw new Error('MEGA file එකේ session data (creds) හරි නෑ.');
    }

    throw new Error(
        'Session ID එක හඳුනාගන්න බෑ. Base64 / creds.json content / MEGA link / shavi& or ranu& legacy format / mongo&<token> එකක් දාන්න.'
    );
}

export const sessionHash = (raw) => raw ? crypto.createHash('sha256').update(normalize(raw)).digest('hex') : '';

export async function loadSession(raw) {
    if (!raw) throw new Error('SESSION ID එක config.js එකේ (sessionId) දාලා නෑ.');

    const hash = sessionHash(raw);
    const same = fs.existsSync(SRC_FILE) && fs.readFileSync(SRC_FILE, 'utf-8') === hash;

    // කලින් restore කරපු session එකම නම් ./session folder එක (අලුත් keys එක්ක) ඒ විදිහටම පාවිච්චි කරනවා
    if (same && fs.existsSync(path.join(SESSION_DIR, 'creds.json'))) {
        console.log('✅ Session found (saved)');
        return;
    }

    const obj = await resolve(raw);
    const n = writeSessionFiles(obj);
    if (!n || !fs.existsSync(path.join(SESSION_DIR, 'creds.json'))) {
        throw new Error('Session එකේ creds.json නෑ - session එක වැරදියි.');
    }
    fs.writeFileSync(SRC_FILE, hash);
    console.log('✅ Session restored from config');
}
