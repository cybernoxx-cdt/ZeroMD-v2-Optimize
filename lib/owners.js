// Extra owners store (shared by index.js + plugins/owner.js).
// Ported from v1's lib/owners.js (batch 12, 2026-12-20) — same design,
// same MongoDB key, same local-file fallback, so the two bots share one
// owner list.
//
// The MAIN owner is the configured owner number (config.owners /
// OWNER_NUMBERS env) — it lives in config, never here. Extra owners are
// added with .addowner / removed with .delowner (MAIN owner only —
// an extra owner has full command powers but can NEVER manage owners)
// and are saved in MongoDB (settings.extraOwners) so they survive
// restarts and work on every session. When MongoDB is down the same key
// falls back to ./data/settings.json, the same file index.js
// loadSettings() uses.
// A hung MongoDB query must never block a command: every settings query
// gets a 3s timeout, and isExtraOwner() is SYNC (cache + background
// reload) so the owner gate in index.js never awaits.
//
// Canonical form: numbers are stored in ONE form so `.addowner
// 0707085822` and `.addowner 94707085822` mean the same number. A
// Sri Lankan national number (0 + 9 digits) is stored as 94 + 9
// digits; a 9-digit mobile starting with 7 is stored as 94 + it.
// Anything else is stored digits-only, as typed.
import mongoose from 'mongoose';
import fs from 'node:fs';
import path from 'node:path';
import config from '../config.js';

const clean = (v) => String(v || '').replace(/[^0-9]/g, '');

// One canonical form per number (see header). Exported for the plugin
// and the tests.
export function canonicalNumber(v) {
    const n = clean(v);
    if (n.length === 10 && n.startsWith('0')) return '94' + n.slice(1);
    if (n.length === 9 && n.startsWith('7')) return '94' + n;
    return n;
}

// Configured (main) owners — same set index.js builds as OWNERS,
// canonicalised so national/international spellings compare equal.
export const MAIN_OWNERS = [...new Set([
    ...(config.owners || []).map(canonicalNumber),
    ...String(process.env.OWNER_NUMBERS || process.env.OWNER_NUMBER || '')
        .split(/[ ,;]+/).map(canonicalNumber),
].filter(Boolean))];

export const EXTRA_OWNERS_KEY = 'extraOwners';
const SETTINGS_FILE = './data/settings.json';
const CACHE_TTL_MS = 60 * 1000;
const DB_TIMEOUT_MS = 3000;

const withTimeout = (promise, ms, label) => Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timed out after ' + ms + 'ms')), ms)),
]);

// The Setting model (same schema/collection as index.js).
// Test seam: setSettingModel() lets a mock test inject an in-memory
// model; passing null restores the real one.
let injectedModel = null;
export function setSettingModel(model) { injectedModel = model; }
function getSettingModel() {
    if (injectedModel) return injectedModel;
    return mongoose.models.Setting || mongoose.model('Setting', new mongoose.Schema({
        key: { type: String, unique: true },
        value: mongoose.Schema.Types.Mixed,
    }, { collection: 'settings', autoIndex: true }));
}

const dbOn = () => mongoose.connection.readyState === 1;

// --- local-file fallback (same file as index.js loadSettings) ---
function readLocalList() {
    try {
        if (!fs.existsSync(SETTINGS_FILE)) return [];
        const j = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf-8'));
        const v = j?.[EXTRA_OWNERS_KEY];
        return Array.isArray(v) ? v.map(canonicalNumber).filter((n) => n.length >= 10 && n.length <= 15) : [];
    } catch { return []; }
}

function writeLocalList(list) {
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    const current = fs.existsSync(SETTINGS_FILE)
        ? JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8') || '{}') : {};
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify({ ...current, [EXTRA_OWNERS_KEY]: list }, null, 2));
}

// --- in-memory cache (60s TTL) ---
let cache = { list: [], checkedAt: 0 };
let loadPromise = null;

export function normalizeNumber(v) { return canonicalNumber(v); }

export function isMainOwnerNumber(number) {
    return MAIN_OWNERS.includes(canonicalNumber(number));
}

// SYNC: checks the cache; if stale, triggers a background reload and
// returns the current (possibly stale) list — never blocks the caller.
export function isExtraOwner(number) {
    const n = canonicalNumber(number);
    if (!n) return false;
    if (Date.now() - cache.checkedAt > CACHE_TTL_MS) void loadExtraOwners();
    return cache.list.includes(n);
}

export function getExtraOwners() { return [...cache.list]; }

export async function loadExtraOwners(force = false) {
    if (!force && Date.now() - cache.checkedAt < CACHE_TTL_MS) return [...cache.list];
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
        let list = null;
        if (dbOn()) {
            try {
                const st = await withTimeout(
                    getSettingModel().findOne({ key: EXTRA_OWNERS_KEY }),
                    DB_TIMEOUT_MS, 'Extra owners load',
                );
                if (st && Array.isArray(st.value)) {
                    list = st.value.map(canonicalNumber).filter((n) => n.length >= 10 && n.length <= 15);
                }
            } catch (e) {
                console.log('[OWNERS] MongoDB load failed, using local file:', e?.message || e);
            }
        }
        if (list === null) list = readLocalList();
        cache = { list: [...new Set(list)], checkedAt: Date.now() };
        return [...cache.list];
    })();
    try { return await loadPromise; } finally { loadPromise = null; }
}

async function saveList(list) {
    const cleanList = [...new Set(list.map(canonicalNumber).filter((n) => n.length >= 10 && n.length <= 15))];
    if (dbOn()) {
        try {
            await withTimeout(
                getSettingModel().findOneAndUpdate(
                    { key: EXTRA_OWNERS_KEY }, { value: cleanList }, { upsert: true },
                ),
                DB_TIMEOUT_MS, 'Extra owners save',
            );
            cache = { list: cleanList, checkedAt: Date.now() };
            return { ok: true };
        } catch (e) {
            console.log('[OWNERS] MongoDB save failed, using local file:', e?.message || e);
        }
    }
    try {
        writeLocalList(cleanList);
        cache = { list: cleanList, checkedAt: Date.now() };
        return { ok: true };
    } catch {
        return { ok: false, reason: 'save_failed' };
    }
}

function validNumber(n) { return n.length >= 10 && n.length <= 15; }

export async function addExtraOwner(number) {
    const n = canonicalNumber(number);
    if (!validNumber(n)) return { ok: false, reason: 'invalid' };
    const list = await loadExtraOwners(true);
    if (list.includes(n)) return { ok: false, reason: 'duplicate' };
    return saveList([...list, n]);
}

export async function removeExtraOwner(number) {
    const n = canonicalNumber(number);
    if (!validNumber(n)) return { ok: false, reason: 'invalid' };
    const list = await loadExtraOwners(true);
    if (!list.includes(n)) return { ok: false, reason: 'not_owner' };
    return saveList(list.filter((x) => x !== n));
}
