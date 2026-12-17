import fs from 'node:fs';
import path from 'node:path';

const DIR = path.resolve(process.env.TMP_DIR || './tmp');
const META = path.join(DIR, 'latest-call-media.json');

const EXTENSIONS = {
  'audio/ogg': '.ogg',
  'audio/opus': '.opus',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/mp4': '.m4a',
  'video/mp4': '.mp4',
  'video/3gpp': '.3gp',
  'image/jpeg': '.jpg',
  'image/png': '.png',
};

export function saveLatestCallMedia(buffer, mime = 'application/octet-stream', name = 'whatsapp-media') {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('Media buffer is empty.');
  if (buffer.length > 150 * 1024 * 1024) throw new Error('Media exceeds the 150 MB local limit.');
  fs.mkdirSync(DIR, { recursive: true });

  const cleanMime = String(mime).split(';')[0].trim().toLowerCase();
  const suppliedExt = path.extname(String(name)).toLowerCase();
  const safeExt = /^\.[a-z0-9]{1,8}$/.test(suppliedExt) ? suppliedExt : '.bin';
  const ext = EXTENSIONS[cleanMime] || safeExt;
  const file = path.join(DIR, 'latest-call-media' + ext);
  const temp = file + '.part';
  fs.writeFileSync(temp, buffer);
  fs.renameSync(temp, file);

  // Remove the previous latest media file, keeping only one active call source.
  for (const entry of fs.readdirSync(DIR)) {
    if (entry.startsWith('latest-call-media') && entry !== path.basename(file) && entry !== 'latest-call-media.json') {
      try { fs.rmSync(path.join(DIR, entry), { force: true }); } catch {}
    }
    if (entry.startsWith('latest-call-media') && entry.endsWith('.part')) {
      try { fs.rmSync(path.join(DIR, entry), { force: true }); } catch {}
    }
  }

  const metadata = {
    file,
    mime: cleanMime,
    name: String(name).slice(0, 160),
    size: buffer.length,
    savedAt: new Date().toISOString(),
  };
  const metaTemp = META + '.part';
  fs.writeFileSync(metaTemp, JSON.stringify(metadata, null, 2));
  fs.renameSync(metaTemp, META);
  return metadata;
}

export function getLatestCallMedia() {
  try {
    const metadata = JSON.parse(fs.readFileSync(META, 'utf8'));
    if (!metadata.file) return null;
    const resolved = path.resolve(metadata.file);
    if (!resolved.startsWith(DIR + path.sep)) return null;
    if (!fs.existsSync(resolved)) return null;
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size <= 0) return null;
    return { ...metadata, file: resolved, size: stat.size };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Call-media PLAYLIST — the .tourl companion to Dnuz VoIP playlists.
// saveLatestCallMedia() keeps exactly ONE file (the latest). The playlist
// keeps up to MAX_PLAYLIST_ITEMS saved items (oldest dropped) so the owner
// can stack several .tourl saves and play them back-to-back in one call
// (.acall/.vcall with no URL plays the saved playlist when it has >1
// item, else the latest file). getLatestCallMedia() is untouched, so the
// incoming-call auto-answer path keeps working exactly as before.
// ---------------------------------------------------------------------------
const PLAYLIST_META = path.join(DIR, 'call-media-playlist.json');
const MAX_PLAYLIST_ITEMS = 5;

function readPlaylistMeta() {
  try {
    const list = JSON.parse(fs.readFileSync(PLAYLIST_META, 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function writePlaylistMeta(list) {
  const tmp = PLAYLIST_META + '.part';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, PLAYLIST_META);
}

export function saveCallMediaToPlaylist(buffer, mime = 'application/octet-stream', name = 'whatsapp-media') {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('Media buffer is empty.');
  if (buffer.length > 150 * 1024 * 1024) throw new Error('Media exceeds the 150 MB local limit.');
  fs.mkdirSync(DIR, { recursive: true });

  const cleanMime = String(mime).split(';')[0].trim().toLowerCase();
  const suppliedExt = path.extname(String(name)).toLowerCase();
  const safeExt = /^\.[a-z0-9]{1,8}$/.test(suppliedExt) ? suppliedExt : '.bin';
  const ext = EXTENSIONS[cleanMime] || safeExt;
  const file = path.join(DIR, `call-media-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`);
  const temp = file + '.part';
  fs.writeFileSync(temp, buffer);
  fs.renameSync(temp, file);

  const item = {
    file,
    mime: cleanMime,
    name: String(name).slice(0, 160),
    size: buffer.length,
    savedAt: new Date().toISOString(),
  };
  const list = readPlaylistMeta().filter(entry => entry?.file && fs.existsSync(entry.file));
  list.push(item);
  // Bound the playlist: drop the oldest items (and their files) past the cap.
  while (list.length > MAX_PLAYLIST_ITEMS) {
    const dropped = list.shift();
    try { fs.rmSync(dropped.file, { force: true }); } catch {}
  }
  writePlaylistMeta(list);
  return { item, position: list.length, total: list.length };
}

export function getCallMediaPlaylist() {
  const list = readPlaylistMeta();
  const live = [];
  for (const entry of list) {
    if (!entry?.file) continue;
    const resolved = path.resolve(entry.file);
    if (!resolved.startsWith(DIR + path.sep)) continue;
    if (!fs.existsSync(resolved)) continue;
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size <= 0) continue;
    live.push({ ...entry, file: resolved, size: stat.size });
  }
  // Prune stale entries so a deleted file never comes back.
  if (live.length !== list.length) writePlaylistMeta(live);
  return live;
}

export function clearCallMediaPlaylist() {
  const list = readPlaylistMeta();
  for (const entry of list) {
    try { if (entry?.file) fs.rmSync(entry.file, { force: true }); } catch {}
  }
  try { fs.rmSync(PLAYLIST_META, { force: true }); } catch {}
  // Also drop the single "latest" file + meta: clear means start fresh.
  const latest = getLatestCallMedia();
  if (latest?.file) {
    try { fs.rmSync(latest.file, { force: true }); } catch {}
  }
  try { fs.rmSync(META, { force: true }); } catch {}
  return list.length;
}

export { MAX_PLAYLIST_ITEMS };
