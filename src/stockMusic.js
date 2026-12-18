// Daily background music from Jamendo (https://developer.jamendo.com), restricted
// to CC0 (public-domain-equivalent) and plain CC BY tracks (credited in the
// description). Freesound is deliberately not used anywhere in this pipeline.
//
// Design notes, mirroring src/palette.js's "image of the day" integration:
//   * FULLY OPTIONAL and non-fatal: a missing JAMENDO_CLIENT_ID, a network
//     error, or no usable track today returns null and the video ships silent.
//   * Date+seed-deterministic starting point, so the pipeline stays reproducible.
//   * UNIQUE per video (2026-12-18): every track used is recorded in
//     state/music-history.json, and a track already in that list is never
//     picked again while an unused one exists. The candidate pool is pulled
//     from several genres and ordering modes, not one popularity page, which
//     is what made the same few tracks repeat before.
//   * Field names come from the Jamendo v3 track objects; anything missing is
//     logged and skipped, so a wrong guess shows up in the job log.

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HISTORY_PATH = path.join(REPO_ROOT, 'state', 'music-history.json');

async function fetchWithTimeout(url, { ms = 15000, ...opts } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Small deterministic hash, same shape as src/metadata.js's hashSeed.
function hashStr(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

async function downloadPreview(url, destPath) {
  const res = await fetchWithTimeout(url, { ms: 30000 });
  if (!res.ok) throw new Error(`preview download ${res.status} ${res.statusText}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await writeFile(destPath, buf);
  return destPath;
}

// state/music-history.json: { used: { "<jamendo id>": { date, title, artist } } }
async function readHistory() {
  try {
    const j = JSON.parse(await readFile(HISTORY_PATH, 'utf8'));
    return j && typeof j.used === 'object' && j.used ? j : { used: {} };
  } catch {
    return { used: {} };
  }
}

async function recordUse(entry) {
  if (process.env.DRY_RUN === '1') return; // dry runs must not change state
  const h = await readHistory();
  h.used[String(entry.id)] = { date: entry.date, title: entry.title, artist: entry.artist };
  await mkdir(path.dirname(HISTORY_PATH), { recursive: true });
  await writeFile(HISTORY_PATH, JSON.stringify(h, null, 2) + '\n');
}

// Genres chosen for calm background listening.
const JAMENDO_TAGS = ['ambient', 'chillout', 'relaxation', 'lounge', 'meditation', 'downtempo', 'newage', 'piano', 'deephouse'];
const JAMENDO_ORDERS = ['popularity_week', 'popularity_total', 'releasedate'];

// Accepted licences: CC0 (no attribution) and plain CC BY (attribution
// required, which the description's credit line provides). Share-alike,
// non-commercial and no-derivatives variants are rejected.
function licenseOf(t) {
  const u = typeof t.license_ccurl === 'string' ? t.license_ccurl : '';
  if (/creativecommons\.org\/publicdomain\/zero/.test(u)) return { name: 'CC0', url: u };
  const m = u.match(/creativecommons\.org\/licenses\/by\/(\d\.\d)\//);
  if (m) return { name: `CC BY ${m[1]}`, url: u };
  return null;
}

async function searchJamendo(clientId, tag, order) {
  const params = new URLSearchParams({
    client_id: clientId,
    format: 'json',
    limit: '200',
    tags: tag,
    order,
  });
  const res = await fetchWithTimeout(`https://api.jamendo.com/v3.0/tracks/?${params}`, { ms: 20000 });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`jamendo search ${res.status} ${res.statusText}: ${body.slice(0, 300)}`);
  }
  const j = await res.json();
  return Array.isArray(j.results) ? j.results : [];
}

async function jamendoTrack({ clientId, date, seed, destPath }) {
  const history = await readHistory();
  const used = new Set(Object.keys(history.used));
  const h = hashStr(`${date}:${seed}:jamendo`);

  // Gather usable tracks across genres and orderings, starting from a
  // date-dependent point, and stop as soon as an UNUSED one turns up.
  const seen = new Map(); // id -> track
  let fresh = [];
  for (let i = 0; i < JAMENDO_TAGS.length && fresh.length === 0; i++) {
    const tag = JAMENDO_TAGS[(h + i) % JAMENDO_TAGS.length];
    const order = JAMENDO_ORDERS[(h + i) % JAMENDO_ORDERS.length];
    const results = await searchJamendo(clientId, tag, order);
    console.log(`[music] jamendo tag="${tag}" order=${order}: ${results.length} tracks returned.`);
    for (const t of results) {
      if (!licenseOf(t)) continue;
      if (typeof t.audio !== 'string' || !t.audio.startsWith('http')) continue;
      if (Number(t.duration) < 90) continue;
      if (seen.has(String(t.id))) continue;
      seen.set(String(t.id), t);
      if (!used.has(String(t.id))) fresh.push(t);
    }
  }
  const usable = [...seen.values()];
  console.log(`[music] candidates: ${usable.length} usable (CC0 or CC BY, audio >= 90s), ${fresh.length} not used before, ${used.size} tracks already used.`);
  if (usable.length === 0) return null;

  // Prefer CC0 among the unused tracks, so credit lines are rare.
  let pool = fresh.filter((t) => licenseOf(t).name === 'CC0');
  if (pool.length === 0) pool = fresh;
  let repeat = false;
  if (pool.length === 0) {
    // Every usable track has been used before. Play the one used longest ago
    // rather than going silent, and say so in the log.
    repeat = true;
    const oldest = [...usable].sort((a, b) => {
      const da = history.used[String(a.id)]?.date || '';
      const db = history.used[String(b.id)]?.date || '';
      return da.localeCompare(db);
    });
    pool = oldest.slice(0, 1);
    console.warn('[music] no unused track left in the candidate pool; repeating the oldest one.');
  }
  const pick = pool[h % pool.length];
  const lic = licenseOf(pick);
  await downloadPreview(pick.audio, destPath);
  console.log(`[music] using "${pick.name}" by ${pick.artist_name} (${Math.round(pick.duration)}s, ${lic.name}, jamendo #${pick.id}${repeat ? ', REPEAT' : ', new'})`);
  await recordUse({ id: pick.id, date, title: pick.name, artist: pick.artist_name });
  return {
    path: destPath,
    title: pick.name,
    username: pick.artist_name,
    url: pick.shareurl || `https://www.jamendo.com/track/${pick.id}`,
    durationSec: Number(pick.duration),
    license: lic.name,
    licenseUrl: lic.url,
  };
}

// Public: fetch today's background track to destPath, or null. Never throws.
// Jamendo is the only source. No Freesound, ever.
export async function dailyStockTrack({ date, seed, destPath } = {}) {
  const clientId = process.env.JAMENDO_CLIENT_ID;
  if (!clientId) {
    console.warn('[music] JAMENDO_CLIENT_ID not set; skipping music.');
    return null;
  }
  try {
    const jt = await jamendoTrack({ clientId, date, seed, destPath });
    if (!jt) console.warn('[music] no usable Jamendo track today; this video is silent.');
    return jt;
  } catch (e) {
    console.warn(`[music] jamendo failed: ${e.message}; this video is silent.`);
    return null;
  }
}

// CLI: `node src/stockMusic.js [outPath]` -- fetch & print today's pick.
if (import.meta.url === `file://${process.argv[1]}`) {
  const destPath = process.argv[2] || './stock-track.mp3';
  const date = new Date().toISOString().slice(0, 10);
  dailyStockTrack({ date, seed: date, destPath }).then((r) => {
    if (!r) { console.log('no track'); process.exit(1); }
    console.log(JSON.stringify(r, null, 2));
  }).catch((e) => { console.error(e.message); process.exit(1); });
}
